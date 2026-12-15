import type { Clock } from "../run.ts";
import { guardText, type Http, MessengerError, type RetryPolicy, withBackoff } from "./http.ts";
import type { Block } from "./slack-mrkdwn.ts";
import type { ThreadLedger } from "./thread-ledger.ts";

export type SlackAuth = { readonly token: string; readonly cookie?: string };
export type Posted = { readonly channel: string; readonly ts: string };
export const isSlackTs = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*\.\d{1,6}$/.test(value);

/**
 * Methods the Web API reads only from a form body: given JSON they answer `invalid_arguments` whatever the arguments
 * (#180, measured against the live API both ways). Their parameters are flat strings and numbers, which a form can carry.
 */
const FORM_METHODS: ReadonlySet<string> = new Set(["conversations.replies", "files.getUploadURLExternal", "bots.info"]);

const asForm = (params: Record<string, unknown>): string =>
  new URLSearchParams(
    Object.entries(params).flatMap(([k, v]): [string, string][] =>
      v === undefined || v === null ? [] : [[k, String(v)]],
    ),
  ).toString();

export class Slack {
  constructor(
    private readonly http: Http,
    private readonly clock: Clock,
    private readonly auth: SlackAuth,
    private readonly base = "https://slack.com/api",
    private readonly ledger?: ThreadLedger,
  ) {}

  private headers(json: boolean): Record<string, string> {
    return {
      Authorization: `Bearer ${this.auth.token}`,
      ...(json ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      ...(this.auth.cookie ? { Cookie: `d=${this.auth.cookie}` } : {}),
    };
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    retry?: RetryPolicy,
  ): Promise<Record<string, unknown>> {
    const form = FORM_METHODS.has(method);
    const res = await withBackoff(
      this.http,
      this.clock,
      {
        method: "POST",
        url: `${this.base}/${method}`,
        ...(signal && { signal }),
        headers: form
          ? { ...this.headers(false), "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" }
          : this.headers(true),
        body: form ? asForm(params) : JSON.stringify(params),
      },
      retry,
    );
    const body = JSON.parse(res.body || "{}") as Record<string, unknown>;
    if (res.status !== 200 || body["ok"] !== true)
      throw new MessengerError(
        `slack ${method}: ${String(body["error"] ?? res.status)}`,
        res.status,
        String(body["error"] ?? ""),
      );
    if (this.ledger && method === "chat.postMessage" && typeof body["ts"] === "string") {
      const channel = String(body["channel"] ?? params["channel"]);
      await this.ledger.record(
        channel,
        typeof params["thread_ts"] === "string" ? params["thread_ts"] : body["ts"],
        body["ts"],
      );
    }
    return body;
  }

  async post(channel: string, text: string, threadTs?: string, blocks?: readonly Block[]): Promise<Posted> {
    const r = await this.call("chat.postMessage", {
      channel,
      text: guardText(text),
      ...(blocks ? { blocks } : {}),
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    return { channel: String(r["channel"]), ts: String(r["ts"]) };
  }

  async edit(channel: string, ts: string, text: string, blocks?: readonly Block[]): Promise<void> {
    await this.call("chat.update", { channel, ts, text: guardText(text), ...(blocks ? { blocks } : {}) });
  }

  async upload(
    channel: string,
    filename: string,
    bytes: Uint8Array<ArrayBuffer>,
    threadTs?: string,
    title?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const slot = await this.call("files.getUploadURLExternal", { filename, length: bytes.byteLength }, signal);
    const put = await withBackoff(this.http, this.clock, {
      method: "POST",
      url: String(slot["upload_url"]),
      body: bytes,
      ...(signal && { signal }),
    });
    if (put.status !== 200) throw new MessengerError(`slack upload: ${put.status}`, put.status);
    await this.call(
      "files.completeUploadExternal",
      {
        files: [{ id: slot["file_id"], title: title ?? filename }],
        channel_id: channel,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      },
      signal,
    );
    return String(slot["file_id"]);
  }

  /** Adds a reaction; one already there (`already_reacted`, e.g. the lead added it too) counts as added. */
  async react(channel: string, ts: string, name: string): Promise<void> {
    try {
      await this.call("reactions.add", { channel, timestamp: ts, name });
    } catch (e) {
      if (!(e instanceof MessengerError) || e.code !== "already_reacted") throw e;
    }
  }

  async setPresence(presence: "auto" | "away"): Promise<void> {
    await this.call("users.setPresence", { presence });
  }
}
