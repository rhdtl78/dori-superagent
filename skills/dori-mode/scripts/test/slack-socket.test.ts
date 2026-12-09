import { expect, test } from "bun:test";

import type { Inbound } from "../src/messenger/slack-inbound.ts";
import { IDLE_MS, readSocketFrame, runSlackSocket, type SocketDeps } from "../src/messenger/slack-socket.ts";

// #1: Socket Mode hears what a bot token's poll cannot, a DM's main line and an @mention.
const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI", selfAppId: "A_DORI" };
const envelope = (id: string, event: object): string =>
  JSON.stringify({ type: "events_api", envelope_id: id, payload: { event } });
const dm = (fields: object = {}) => ({
  type: "message",
  channel: "D1",
  channel_type: "im",
  ts: "100.1",
  user: "U_OWNER",
  text: "how is the server?",
  ...fields,
});
const mention = (fields: object = {}) => ({
  type: "app_mention",
  channel: "C1",
  ts: "200.1",
  user: "U_OWNER",
  text: "<@U_DORI> look",
  ...fields,
});
const HELLO = JSON.stringify({ type: "hello" });
const DISCONNECT = JSON.stringify({ type: "disconnect", reason: "refresh_requested" });

test("a DM's main line from someone else is an INBOUND dm, and its envelope is acked", () => {
  expect(readSocketFrame(envelope("e1", dm()), SELF)).toEqual({
    ack: "e1",
    inbound: { source: "dm", channel: "D1", ts: "100.1", user: "U_OWNER", text: "how is the server?" },
  });
  expect(readSocketFrame(envelope("e2", dm({ channel: "G1", channel_type: "mpim" })), SELF).inbound?.source).toBe("dm");
});

test("an @mention is an INBOUND mention that keeps its thread; a plain channel message is only acked", () => {
  expect(readSocketFrame(envelope("e3", mention({ thread_ts: "150.1" })), SELF).inbound).toEqual({
    source: "mention",
    channel: "C1",
    ts: "200.1",
    threadTs: "150.1",
    user: "U_OWNER",
    text: "<@U_DORI> look",
  });
  expect(readSocketFrame(envelope("e4", dm({ channel: "C1", channel_type: "channel" })), SELF)).toEqual({ ack: "e4" });
});

test("the Dori's own user, bot and app, and housekeeping events, are acked and never delivered", () => {
  for (const own of [{ user: "U_DORI" }, { bot_id: "B_DORI" }, { bot_profile: { app_id: "A_DORI" } }])
    expect(readSocketFrame(envelope("e5", dm(own)), SELF)).toEqual({ ack: "e5" });
  expect(readSocketFrame(envelope("e6", dm({ subtype: "message_changed", user: undefined })), SELF)).toEqual({
    ack: "e6",
  });
});

test("hello and disconnect are told apart; a frame that is not a JSON object asks nothing", () => {
  expect(readSocketFrame(HELLO, SELF)).toEqual({ hello: true });
  expect(readSocketFrame(DISCONNECT, SELF)).toEqual({ disconnect: true });
  for (const raw of ["not json", "null", "42"]) expect(readSocketFrame(raw, SELF)).toEqual({});
});

type Fake = {
  deps: SocketDeps;
  sent: string[];
  emitted: Inbound[];
  sleeps: number[];
  warned: string[];
  idle: Array<() => void>;
  closed: number;
  ready: number;
  connected: Promise<void>;
};

/** Connection n plays scripts[n] and then closes when `close` is set; one more open aborts the run. */
const fake = (scripts: { frames: string[]; close: boolean }[], abort: AbortController, own = new Set<string>()) => {
  let opens = 0;
  let markConnected = () => {};
  const f: Fake = {
    sent: [],
    emitted: [],
    sleeps: [],
    warned: [],
    idle: [],
    closed: 0,
    ready: 0,
    connected: new Promise((resolve) => {
      markConnected = resolve;
    }),
    deps: {
      open: async () => {
        if (opens === scripts.length) {
          abort.abort();
          throw new Error("no more connections");
        }
        return `wss://socket.test/${opens++}`;
      },
      connect: (url, on) => {
        const script = scripts[Number(url.split("/").pop())];
        for (const raw of script?.frames ?? []) on.message(raw);
        if (script?.close) on.closed();
        markConnected();
        return { send: (data) => f.sent.push(data), close: () => f.closed++ };
      },
      ownThreads: async () => own,
      sleep: async (ms) => {
        f.sleeps.push(ms);
      },
      after: (ms, callback) => {
        expect(ms).toBe(IDLE_MS);
        f.idle.push(callback);
        return () => {};
      },
      ready: () => f.ready++,
      emit: (i) => f.emitted.push(i),
      warn: (m) => f.warned.push(m),
    },
  };
  return f;
};

test("every envelope is acked, a disconnect reconnects, a hello resets the backoff and ready is told once", async () => {
  const abort = new AbortController();
  const f = fake(
    [
      { frames: [HELLO, envelope("e1", dm()), DISCONNECT], close: false },
      { frames: [], close: true },
      { frames: [HELLO, envelope("e2", mention())], close: true },
    ],
    abort,
  );
  await runSlackSocket(SELF, f.deps, abort.signal);
  expect(f.emitted.map((i) => `${i.source}:${i.ts}`)).toEqual(["dm:100.1", "mention:200.1"]);
  expect(f.sent).toEqual([JSON.stringify({ envelope_id: "e1" }), JSON.stringify({ envelope_id: "e2" })]);
  expect(f.sleeps).toEqual([1_000, 2_000, 1_000]);
  expect(f.ready).toBe(1);
  expect(f.warned).toEqual(["slack socket: no more connections"]);
});

test("a reply in a thread the Dori posted in is left to the poll; a reply elsewhere is delivered", async () => {
  const abort = new AbortController();
  const f = fake(
    [
      {
        frames: [envelope("e1", dm({ thread_ts: "50.1" })), envelope("e2", dm({ ts: "101.1", thread_ts: "60.1" }))],
        close: true,
      },
    ],
    abort,
    new Set(["D1:50.1"]),
  );
  await runSlackSocket(SELF, f.deps, abort.signal);
  expect(f.emitted).toEqual([
    { source: "dm", channel: "D1", ts: "101.1", threadTs: "60.1", user: "U_OWNER", text: "how is the server?" },
  ]);
  expect(f.sent).toHaveLength(2);
});

test("a connection that goes quiet for IDLE_MS is closed and reopened", async () => {
  const abort = new AbortController();
  const f = fake([{ frames: [HELLO], close: false }], abort);
  const run = runSlackSocket(SELF, f.deps, abort.signal);
  await f.connected;
  f.idle.at(-1)?.();
  await run;
  expect(f.closed).toBe(1);
  expect(f.sleeps).toEqual([1_000]);
});
