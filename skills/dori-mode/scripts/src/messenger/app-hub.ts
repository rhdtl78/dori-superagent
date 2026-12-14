import { homedir } from "node:os";
import { join } from "node:path";

import { guardText, MessengerError } from "./http.ts";

type Receipt = { id: number; threadId: number };
type OwnerMessage = Receipt & { projectId: string; text: string };
type HubReply = { message?: Receipt; messages?: OwnerMessage[]; error?: string };

const validIds = (m: Receipt): boolean =>
  Number.isSafeInteger(m?.id) && m.id > 0 && Number.isSafeInteger(m.threadId) && m.threadId > 0;
const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");

/** The hub's lead API is local only. Never follow a redirect off the socket. */
export class AppHub {
  constructor(
    private readonly unix = process.env["DORI_APP_HUB_SOCKET"] || join(homedir(), ".dori/app/lead.sock"),
    private readonly http: (url: string, init: BunFetchRequestInit) => Promise<Response> = fetch,
  ) {}

  private async request(path: string, body?: object, retry = false): Promise<HubReply> {
    let response: Response;
    let raw: string;
    try {
      response = await this.http(`http://hub/lead/${path}`, {
        unix: this.unix,
        proxy: false,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      raw = await response.text();
    } catch (e) {
      // A lost response may already have committed the send. Retry that exact draft, never an HTTP refusal.
      if (retry) return this.request(path, body);
      throw new MessengerError(`app ${path}: ${oneLine(e instanceof Error ? e.message : String(e))}`, 0);
    }
    let reply: HubReply;
    try {
      reply = JSON.parse(raw);
    } catch {
      throw new MessengerError(`app ${path}: HTTP ${response.status} invalid JSON`, response.status);
    }
    if (!response.ok) {
      const code = typeof reply?.error === "string" ? oneLine(reply.error) : "unknown error";
      throw new MessengerError(`app ${path}: HTTP ${response.status} ${code}`, response.status, code);
    }
    return reply;
  }

  async send(projectId: string, threadId: number | undefined, text: string): Promise<Receipt> {
    const draft = { projectId, threadId, text: guardText(text), clientId: crypto.randomUUID() };
    const reply = await this.request("messages", draft, true);
    if (!reply?.message || !validIds(reply.message)) throw new MessengerError("app: invalid message receipt", 200);
    return reply.message;
  }

  async inbound(): Promise<OwnerMessage[]> {
    const reply = await this.request("inbound");
    if (
      !Array.isArray(reply?.messages) ||
      !reply.messages.every(
        (m) =>
          validIds(m) && typeof m.projectId === "string" && /^\S+$/.test(m.projectId) && typeof m.text === "string",
      )
    )
      throw new MessengerError("app: invalid inbound messages", 200);
    return reply.messages;
  }

  async ack(ids: number[]): Promise<void> {
    await this.request("inbound/ack", { ids });
  }
}

/** A failed print leaves the batch unread. A failed ack can replay it, with the same message ids. */
export const appInboundLoop = async (
  hub: AppHub,
  minutes: number,
  print: (line: string) => Promise<void>,
  sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
): Promise<void> => {
  const told = new Set<string>();
  await print("INBOUND_READY app");
  for (;;) {
    try {
      const messages = await hub.inbound();
      for (const m of messages)
        await print(`INBOUND app ${m.projectId} ${m.threadId} ${m.id} owner ${JSON.stringify(m.text)}`);
      if (messages.length) await hub.ack(messages.map((m) => m.id));
    } catch (e) {
      if (!(e instanceof MessengerError)) throw e;
      if (!told.has(e.message)) await print(`WARN ${e.message}`.slice(0, 300));
      told.add(e.message);
    }
    if (minutes <= 0) return;
    await sleep(Math.min(minutes * 60_000, 3_000));
  }
};
