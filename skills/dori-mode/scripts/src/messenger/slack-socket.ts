/**
 * Slack Socket Mode inbound (#1). A bot token cannot read the threads view or the unread counts, so on the poll alone a
 * DM's main line and an @mention never arrive. Socket Mode pushes them: the app-level token opens a WebSocket, Slack
 * sends each event in an envelope, and every envelope is acked by its id. Replies in threads the Dori posted in stay
 * with the poll (`own-thread`), so a message never arrives twice.
 */
import type { Inbound } from "./slack-inbound.ts";
import { fromOtherSlackIdentity, type SlackIdentity } from "./slack-identity.ts";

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
  readonly payload?: { readonly event_id?: string; readonly event?: SocketEvent };
};

/** A button, select or Submit pressed in a message (`dori ask`): the payload goes to `SocketDeps.interact` as sent. */
type Interactive = { readonly type: "interactive"; readonly envelope_id?: string; readonly payload?: unknown };

export type SocketFrame = {
  readonly ack?: string;
  readonly inbound?: Inbound;
  readonly eventId?: string;
  readonly interactive?: unknown;
  readonly hello?: true;
  readonly disconnect?: true;
};

const DIRECT: ReadonlySet<string> = new Set(["im", "mpim"]);

const inboundOf = (e: SocketEvent, self: SlackIdentity): Inbound | undefined => {
  if (!e.channel || !e.ts || !fromOtherSlackIdentity(e, self)) return undefined;
  const source =
    e.type === "app_mention" ? "mention" : e.type === "message" && DIRECT.has(e.channel_type ?? "") ? "dm" : undefined;
  if (!source) return undefined;
  const threadTs = e.thread_ts !== undefined && e.thread_ts !== e.ts ? e.thread_ts : undefined;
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
  const eventId = inbound ? env.payload?.event_id : undefined;
  return {
    ...(env.envelope_id ? { ack: env.envelope_id } : {}),
    ...(inbound ? { inbound } : {}),
    ...(eventId ? { eventId } : {}),
  };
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
  /** The thread ledger's `channel:rootTs` keys, read fresh so threads other processes recorded count too. */
  readonly ownThreads: () => Promise<ReadonlySet<string>>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly after: (ms: number, callback: () => void) => () => void;
  /** Told once, on the first hello, so a reconnect does not wake a watcher. */
  readonly ready: () => void;
  readonly emit: (inbound: Inbound) => void;
  /** Each interactive payload, in arrival order; the next frame's work waits for it, its ack never does. */
  readonly interact: (payload: unknown) => Promise<void>;
  readonly warn: (message: string) => void;
};

const FIRST_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
/** A half-open connection never closes on its own, so this long with no frame reopens it. */
export const IDLE_MS = 10 * 60_000;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Slack redelivers an envelope whose ack it missed, so events already printed are remembered across connections. */
const SEEN_LIMIT = 500;
const seenEvents = () => {
  const keys = new Set<string>();
  return (key: string): boolean => {
    if (keys.has(key)) return false;
    keys.add(key);
    if (keys.size > SEEN_LIMIT) keys.delete(keys.values().next().value as string);
    return true;
  };
};

type Run = {
  readonly self: SlackIdentity;
  readonly deps: SocketDeps;
  readonly hello: () => void;
  readonly firstSight: (key: string) => boolean;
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
      const i = frame.inbound;
      const fresh = i !== undefined && run.firstSight(frame.eventId ?? `${i.source}:${i.channel}:${i.ts}`);
      if (fresh && !(i.threadTs && (await deps.ownThreads()).has(`${i.channel}:${i.threadTs}`))) deps.emit(i);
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
        queue = queue.then(() => handle(frame)).catch((e: unknown) => deps.warn(`slack socket: ${message(e)}`));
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
  const run: Run = { self, deps, hello, firstSight: seenEvents(), signal };
  while (!signal?.aborted) {
    try {
      if (await connection(await deps.open(), run)) backoff = FIRST_BACKOFF_MS;
    } catch (e) {
      deps.warn(`slack socket: ${message(e)}`);
    }
    if (signal?.aborted) return;
    await deps.sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
};
