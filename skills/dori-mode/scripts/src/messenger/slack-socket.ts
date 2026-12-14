/**
 * Slack Socket Mode inbound (#1). A bot token cannot read the threads view or the unread counts, so on the poll alone a
 * DM's main line and an @mention never arrive. Socket Mode pushes them: the app-level token opens a WebSocket, Slack
 * sends each event in an envelope, and every envelope is acked by its id. A reply in a thread the Dori posted in
 * (`message.channels`, `message.groups`, or a DM or mention inside such a thread) is printed at once as `own-thread` and
 * recorded in the thread ledger, so the poll, kept as the safety net for missed events, does not print it again.
 */
import type { Inbound } from "./slack-inbound.ts";
import { fromOtherSlackIdentity, type SlackIdentity } from "./slack-identity.ts";
import type { Hearing } from "./thread-ledger.ts";

type SocketEvent = {
  readonly type?: string;
  readonly channel?: string;
  readonly channel_type?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly user?: string;
  readonly text?: string;
  readonly bot_id?: string;
  readonly app_id?: string;
  readonly bot_profile?: { readonly app_id?: string };
  readonly subtype?: string;
};
type Envelope = {
  readonly type?: string;
  readonly envelope_id?: string;
  readonly payload?: { readonly event?: SocketEvent };
};

/** A button, select or Submit pressed in a message (`dori ask`): the payload goes to `SocketDeps.interact` as sent. */
type Interactive = { readonly type: "interactive"; readonly envelope_id?: string; readonly payload?: unknown };

export type SocketFrame = {
  readonly ack?: string;
  readonly inbound?: Inbound;
  readonly interactive?: unknown;
  readonly hello?: true;
  readonly disconnect?: true;
};

const DIRECT: ReadonlySet<string> = new Set(["im", "mpim"]);
const CHANNEL: ReadonlySet<string> = new Set(["channel", "group"]);

/**
 * A channel or group message counts only as a thread reply, and not from another app (`bot_message`, left to the poll):
 * `own-thread` until the ledger says the thread is not.
 */
const sourceOf = (e: SocketEvent, threadTs: string | undefined): Inbound["source"] | undefined => {
  if (e.type === "app_mention") return "mention";
  if (e.type !== "message") return undefined;
  if (DIRECT.has(e.channel_type ?? "")) return "dm";
  return CHANNEL.has(e.channel_type ?? "") && threadTs && e.subtype !== "bot_message" ? "own-thread" : undefined;
};

const inboundOf = (e: SocketEvent, self: SlackIdentity): Inbound | undefined => {
  if (!e.channel || !e.ts || !fromOtherSlackIdentity(e, self)) return undefined;
  const threadTs = e.thread_ts !== undefined && e.thread_ts !== e.ts ? e.thread_ts : undefined;
  const source = sourceOf(e, threadTs);
  if (!source) return undefined;
  return { source, channel: e.channel, ts: e.ts, threadTs, user: e.user, botId: e.bot_id, text: e.text };
};

export const readSocketFrame = (raw: string, self: SlackIdentity): SocketFrame => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const env = parsed as Envelope;
  if (env.type === "hello") return { hello: true };
  if (env.type === "disconnect") return { disconnect: true };
  if (env.type === "interactive") {
    const { envelope_id, payload } = parsed as Interactive;
    return { ...(envelope_id ? { ack: envelope_id } : {}), ...(payload !== undefined ? { interactive: payload } : {}) };
  }
  const event = env.type === "events_api" ? env.payload?.event : undefined;
  const inbound = event ? inboundOf(event, self) : undefined;
  return { ...(env.envelope_id ? { ack: env.envelope_id } : {}), ...(inbound ? { inbound } : {}) };
};

export type SocketConnection = { readonly send: (data: string) => void; readonly close: () => void };

export type SocketDeps = {
  /** apps.connections.open with the app-level token: a fresh wss URL for each connection. */
  readonly open: () => Promise<string>;
  /** Frames arrive only after this returns, as WebSocket events do; an ack sent before that would be lost. */
  readonly connect: (
    url: string,
    on: { readonly message: (raw: string) => void; readonly closed: () => void },
  ) => SocketConnection;
  /** `ThreadLedger.hear`: read fresh, so threads other processes recorded count too. */
  readonly hear: (channel: string, rootTs: string, ts: string) => Promise<Hearing>;
  readonly classify?: (i: Inbound) => Promise<Inbound>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly after: (ms: number, callback: () => void) => () => void;
  /** Told once, on the first hello, so a reconnect does not wake a watcher. */
  readonly ready: () => void;
  /** Each message may come more than once (a redelivery, an `app_mention` beside its `message`); the printer dedupes. */
  readonly emit: (inbound: Inbound) => void;
  /** Each interactive payload, in arrival order; the next frame's work waits for it, its ack never does. */
  readonly interact: (payload: unknown) => Promise<void>;
  readonly warn: (message: string) => void;
};

const FIRST_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
/** A half-open connection never closes on its own, so this long with no frame reopens it. */
export const IDLE_MS = 10 * 60_000;

/**
 * A message in a ledger thread is recorded before it is printed: a ledger that cannot be written leaves it to the
 * poll rather than printing it twice. One already seen or heard, and a channel reply outside the ledger, is dropped.
 */
const deliver = async (candidate: Inbound, deps: SocketDeps): Promise<void> => {
  const i = deps.classify ? await deps.classify(candidate) : candidate;
  const hearing = i.threadTs ? await deps.hear(i.channel, i.threadTs, i.ts) : "untracked";
  if (hearing === "heard") deps.emit({ ...i, source: "own-thread" });
  else if (hearing === "untracked" && i.source !== "own-thread") deps.emit(i);
};

type Run = {
  readonly self: SlackIdentity;
  readonly deps: SocketDeps;
  readonly hello: () => void;
  readonly signal: AbortSignal | undefined;
};

/** One connection: settles when it closes, says disconnect, goes quiet or is aborted, with whether it said hello. */
const connection = (url: string, run: Run): Promise<boolean> =>
  new Promise((resolve) => {
    const { self, deps, signal } = run;
    let greeted = false;
    let ended = false;
    let cancelIdle = () => {};
    let queue = Promise.resolve();
    let conn: SocketConnection | undefined;
    const end = () => {
      if (ended) return;
      ended = true;
      cancelIdle();
      signal?.removeEventListener("abort", end);
      conn?.close();
      // Frames already queued are handled first, so a hello just before the close still counts.
      void queue.then(() => resolve(greeted));
    };
    const watchIdle = () => {
      cancelIdle();
      cancelIdle = deps.after(IDLE_MS, end);
    };
    const handle = async (frame: SocketFrame) => {
      if (frame.hello) {
        greeted = true;
        run.hello();
      }
      if (frame.inbound) await deliver(frame.inbound, deps);
      if (frame.interactive !== undefined) await deps.interact(frame.interactive);
      if (frame.disconnect) end();
    };
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    conn = deps.connect(url, {
      message: (raw) => {
        if (ended) return;
        watchIdle();
        const frame = readSocketFrame(raw, self);
        // Acked on arrival, never behind earlier frames' work: Slack redelivers what it does not see acked in 3 s.
        if (frame.ack) conn?.send(JSON.stringify({ envelope_id: frame.ack }));
        queue = queue
          .then(() => handle(frame))
          .catch((e: unknown) => deps.warn(`slack socket: ${e instanceof Error ? e.message : String(e)}`));
      },
      closed: end,
    });
    if (ended) {
      conn.close();
      return;
    }
    // Only once connect has returned: a connect that throws would leave the listener on the signal.
    signal?.addEventListener("abort", end, { once: true });
    watchIdle();
  });

/** Keeps a Socket Mode connection open until `signal` aborts, reopening with backoff that a hello resets. */
export const runSlackSocket = async (self: SlackIdentity, deps: SocketDeps, signal?: AbortSignal): Promise<void> => {
  let backoff = FIRST_BACKOFF_MS;
  let announced = false;
  const hello = () => {
    if (!announced) deps.ready();
    announced = true;
  };
  const run: Run = { self, deps, hello, signal };
  while (!signal?.aborted) {
    try {
      if (await connection(await deps.open(), run)) backoff = FIRST_BACKOFF_MS;
    } catch (e) {
      deps.warn(`slack socket: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (signal?.aborted) return;
    await deps.sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
};
