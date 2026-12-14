import { homedir } from "node:os";
import { join } from "node:path";

import { guardText, MessengerError } from "./http.ts";

type Receipt = { id: number; threadId: number; projectId: string };
type OwnerMessage = Receipt & { text: string };
type HubReply = { message?: Receipt; messages?: OwnerMessage[]; acked?: number; error?: string };
const ACK_LIMIT = 100;

const validIds = (m: Receipt): boolean =>
  Number.isSafeInteger(m?.id) && m.id > 0 && Number.isSafeInteger(m.threadId) && m.threadId > 0;
const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");

/** The hub's lead API is local only. Never follow a redirect off the socket. */
export class AppHub {
  constructor(
    private readonly unix = process.env["DORI_APP_HUB_SOCKET"] || join(homedir(), ".dori/app/lead.sock"),
    private readonly http: (url: string, init: BunFetchRequestInit) => Promise<Response> = fetch,
  ) {}

  private async request(path: string, body?: object, retry = false): Promise<{ reply: HubReply; status: number }> {
    let response: Response;
    try {
      response = await this.http(`http://hub/lead/${path}`, {
        unix: this.unix,
        proxy: false,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
    } catch (e) {
      // A lost response may already have committed the send. Retry that exact draft, never an HTTP refusal.
      if (retry) return this.request(path, body);
      throw new MessengerError(`app ${path}: ${oneLine(e instanceof Error ? e.message : String(e))}`, 0);
    }
    // Once the hub has answered, even a truncated body must not cause a second POST.
    let reply: HubReply;
    try {
      reply = JSON.parse(await response.text());
    } catch {
      throw new MessengerError(`app ${path}: HTTP ${response.status} invalid JSON`, response.status);
    }
    if (!response.ok) {
      const code = typeof reply?.error === "string" ? oneLine(reply.error) : "unknown error";
      throw new MessengerError(`app ${path}: HTTP ${response.status} ${code}`, response.status, code);
    }
    return { reply, status: response.status };
  }

  async send(projectId: string, threadId: number | undefined, text: string): Promise<Receipt> {
    const draft = { projectId, threadId, text: guardText(text), clientId: crypto.randomUUID() };
    const { reply, status } = await this.request("messages", draft, true);
    const message = reply?.message;
    if (
      !message ||
      !validIds(message) ||
      message.projectId !== projectId ||
      (threadId !== undefined && message.threadId !== threadId)
    )
      throw new MessengerError("app: invalid message receipt", status);
    return message;
  }

  async inbound(): Promise<OwnerMessage[]> {
    const { reply, status } = await this.request("inbound");
    if (
      !Array.isArray(reply?.messages) ||
      !reply.messages.every(
        (m) =>
          validIds(m) && typeof m.projectId === "string" && /^\S+$/.test(m.projectId) && typeof m.text === "string",
      )
    )
      throw new MessengerError("app: invalid inbound messages", status);
    return reply.messages;
  }

  async ack(ids: number[]): Promise<void> {
    for (let i = 0; i < ids.length; i += ACK_LIMIT) {
      const chunk = ids.slice(i, i + ACK_LIMIT);
      const { reply, status } = await this.request("inbound/ack", { ids: chunk });
      // Another reader may already have acknowledged some or all of these ids.
      const acked = reply?.acked ?? Number.NaN;
      if (!Number.isInteger(acked) || acked < 0 || acked > chunk.length)
        throw new MessengerError("app: invalid acknowledgment count", status);
    }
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
      // Deduplicate only within this poll: a later poll may legitimately replay an unacknowledged id.
      const printed = new Set<number>();
      for (const m of await hub.inbound()) {
        if (printed.has(m.id)) continue;
        await print(`INBOUND app ${m.projectId} ${m.threadId} ${m.id} owner ${JSON.stringify(m.text)}`);
        printed.add(m.id);
      }
      await hub.ack([...printed]);
    } catch (e) {
      if (!(e instanceof MessengerError)) throw e;
      if (!told.has(e.message)) await print(`WARN ${e.message}`.slice(0, 300));
      told.add(e.message);
    }
    if (minutes <= 0) return;
    await sleep(Math.min(minutes * 60_000, 3_000));
  }
};
