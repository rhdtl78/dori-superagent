import { homedir } from "node:os";
import { join } from "node:path";

import {
  confirmedKey,
  type DeviceKey,
  type DeviceKeyId,
  deviceError,
  deviceKey,
  normalizeFingerprint,
} from "./app-device.ts";
import { guardText, MessengerError } from "./http.ts";
import { isSlackTs } from "./slack.ts";

/** A conversation's project as the lead names it: p<id>, or - for a project-less conversation. */
export type ProjectRef = `p${number}` | "-";
type Receipt = { id: number; threadId: number; project: ProjectRef };
type OwnerMessage = Receipt & { text: string };
export type Project = {
  id: number;
  name: string;
  channel: string;
  archived: boolean;
  lastAt: string | null;
  conversationCount: number;
};
type Moved = { conversation: number; project: ProjectRef; moved: boolean };
type Conversation = { id: number; project: ProjectRef; slack: { channel: string; rootTs: string } | null };
type HubReply = {
  message?: Receipt;
  messages?: OwnerMessage[];
  acked?: number;
  projects?: Project[];
  keys?: unknown[];
  keyId?: string;
  status?: string;
  error?: string;
  name?: string;
  created?: boolean;
  archived?: boolean;
  slackCopy?: boolean;
} & Partial<Moved & Conversation>;
const ACK_LIMIT = 100;

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
export const projectRef = (id: number | null): ProjectRef => (id === null ? "-" : `p${id}`);
const isRef = (s: unknown): s is ProjectRef => typeof s === "string" && /^(p[1-9]\d*|-)$/.test(s);
const validIds = (m: Receipt): boolean => positive(m?.id) && positive(m.threadId) && isRef(m.project);
const isProject = (p: Project): boolean =>
  positive(p?.id) &&
  typeof p.name === "string" &&
  /^\S+$/.test(p.name) &&
  typeof p.channel === "string" &&
  typeof p.archived === "boolean" &&
  Number.isInteger(p.conversationCount);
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
      const reason = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : String(e);
      throw new MessengerError(
        `app ${path}: socket ${oneLine(this.unix)}: ${oneLine(reason)}; check that the hub is running and DORI_APP_HUB_SOCKET is correct`,
        0,
      );
    }
    // Once the hub has answered, even a truncated body must not cause a second POST.
    let reply: HubReply;
    try {
      reply = JSON.parse(await response.text());
    } catch {
      throw new MessengerError(`app ${path}: HTTP ${response.status} invalid JSON`, response.status);
    }
    if (!response.ok) {
      if (path === "devices" || path.startsWith("devices/")) {
        const reason = path === "devices" ? "cannot list device keys" : deviceError(response.status);
        throw new MessengerError(`app ${path}: HTTP ${response.status} ${reason}`, response.status);
      }
      const code = typeof reply?.error === "string" ? oneLine(reply.error) : "unknown error";
      throw new MessengerError(`app ${path}: HTTP ${response.status} ${code}`, response.status, code);
    }
    return { reply, status: response.status };
  }

  /**
   * A reply in a conversation; the hub knows its project. The receipt names the conversation the reply is in now, which
   * differs from the requested id when that conversation was folded into another, so it is reported, not refused.
   */
  async reply(threadId: number, text: string, slackText?: string): Promise<Receipt> {
    return this.post({ threadId }, text, slackText);
  }

  /**
   * A conversation the lead opens: in a project, or project-less (the owner's DM) without one. A retry the hub answers
   * with the stored conversation reports that conversation's project now, which a move may have changed.
   */
  async start(project: number | null, text: string, slackText?: string): Promise<Receipt> {
    return this.post({ new: true, ...(project === null ? {} : { project }) }, text, slackText);
  }

  /** `slackText` is the wording of the Slack copy; the app shows `text`. A hub without that field ignores it. */
  private async post(target: object, text: string, slackText?: string): Promise<Receipt> {
    const draft = {
      ...target,
      text: guardText(text),
      ...(slackText === undefined ? {} : { slackText: guardText(slackText) }),
      clientId: crypto.randomUUID(),
    };
    const { reply, status } = await this.request("messages", draft, true);
    const message = reply?.message;
    if (!message || !validIds(message)) throw new MessengerError("app: invalid message receipt", status);
    return message;
  }

  async projects(): Promise<Project[]> {
    const { reply, status } = await this.request("projects");
    if (!Array.isArray(reply?.projects) || !reply.projects.every(isProject))
      throw new MessengerError("app: invalid project list", status);
    return reply.projects;
  }

  async devices(): Promise<readonly DeviceKey[]> {
    const { reply, status } = await this.request("devices");
    if (!Array.isArray(reply?.keys)) throw new MessengerError("app: invalid device list", status);
    return reply.keys.map(deviceKey);
  }

  async approveDevice(id: DeviceKeyId, fingerprint: string): Promise<DeviceKey> {
    const confirmation = normalizeFingerprint(fingerprint);
    const key = confirmedKey(await this.devices(), id, confirmation);
    const { reply, status } = await this.request(`devices/${id}/approve`, {});
    if (reply?.keyId !== id || reply.status !== "active")
      throw new MessengerError("app: invalid device approval receipt", status);
    return key;
  }

  async revokeDevice(id: DeviceKeyId): Promise<void> {
    const { reply, status } = await this.request(`devices/${id}/revoke`, {});
    if (reply?.keyId !== id || reply.status !== "revoked")
      throw new MessengerError("app: invalid device revocation receipt", status);
  }

  async conversation(id: number): Promise<Conversation> {
    const { reply, status } = await this.request(`conversations/${id}`);
    const slack = reply?.slack;
    if (
      reply?.id !== id ||
      !positive(id) ||
      !isRef(reply.project) ||
      (slack !== null &&
        (typeof slack?.channel !== "string" || !/^[CDG][A-Z0-9]+$/.test(slack.channel) || !isSlackTs(slack.rootTs)))
    )
      throw new MessengerError("app: invalid conversation", status);
    return { id, project: reply.project, slack };
  }

  async config(): Promise<{ slackCopy: boolean }> {
    const { reply, status } = await this.request("config");
    if (typeof reply?.slackCopy !== "boolean") throw new MessengerError("app: invalid config", status);
    return { slackCopy: reply.slackCopy };
  }

  /** Makes a project that lives only in the hub; the same `clientId` again returns it. */
  async create(name: string, clientId: string): Promise<{ project: ProjectRef; name: string; created: boolean }> {
    const { reply, status } = await this.request("projects", { name, clientId }, true);
    if (!isRef(reply?.project) || reply.project === "-" || reply.name !== name || typeof reply.created !== "boolean")
      throw new MessengerError("app: invalid project receipt", status);
    return { project: reply.project, name: reply.name, created: reply.created };
  }

  async archive(id: number): Promise<void> {
    const { reply, status } = await this.request(`projects/${id}/archive`, {});
    if (reply?.project !== projectRef(id) || reply.archived !== true)
      throw new MessengerError("app: invalid archive receipt", status);
  }

  /** Moves a conversation into a project, or out of every project with null. Only the lead decides this. */
  async attach(conversation: number, project: number | null): Promise<Moved> {
    const { reply, status } = await this.request(`conversations/${conversation}/project`, { project });
    if (reply?.project !== projectRef(project) || !positive(reply.conversation) || typeof reply.moved !== "boolean")
      throw new MessengerError("app: invalid move receipt", status);
    return { conversation: reply.conversation, project: reply.project, moved: reply.moved };
  }

  async inbound(): Promise<OwnerMessage[]> {
    const { reply, status } = await this.request("inbound");
    if (!Array.isArray(reply?.messages) || !reply.messages.every((m) => validIds(m) && typeof m.text === "string"))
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
  relay?: () => Promise<void>,
): Promise<void> => {
  const told = new Set<string>();
  await print("INBOUND_READY app");
  for (;;) {
    await relay?.();
    try {
      // Deduplicate only within this poll: a later poll may legitimately replay an unacknowledged id.
      const printed = new Set<number>();
      for (const m of await hub.inbound()) {
        if (printed.has(m.id)) continue;
        await print(`INBOUND app ${m.project} ${m.threadId} ${m.id} owner ${JSON.stringify(m.text)}`);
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
