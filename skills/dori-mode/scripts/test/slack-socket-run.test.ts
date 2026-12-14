import { expect, test } from "bun:test";

import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound } from "../src/messenger/slack-inbound.ts";
import { IDLE_MS, runSlackSocket, type SocketDeps } from "../src/messenger/slack-socket.ts";
import { fakeClock } from "./fakes.ts";

// #1: the Socket Mode loop acks on arrival, prints each event once, reconnects with backoff and leaves no timer behind.
const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI" };
const HELLO = JSON.stringify({ type: "hello" });
const DISCONNECT = JSON.stringify({ type: "disconnect", reason: "refresh_requested" });
const event = (envelopeId: string, eventId: string, fields: object) =>
  JSON.stringify({ type: "events_api", envelope_id: envelopeId, payload: { event_id: eventId, event: fields } });
const dm = (envelopeId: string, eventId: string, fields: object = {}) =>
  event(envelopeId, eventId, {
    type: "message",
    channel: "D1",
    channel_type: "im",
    ts: "100.1",
    user: "U_OWNER",
    text: "hi",
    ...fields,
  });
const mention = (envelopeId: string, eventId: string) =>
  event(envelopeId, eventId, { type: "app_mention", channel: "C1", ts: "200.1", user: "U_OWNER", text: "look" });

type Script = { readonly frames: readonly string[]; readonly close?: boolean; readonly closeBeforeReturn?: boolean };

/** Connection n plays scripts[n] once connect has returned, as a WebSocket does; one open too many aborts the run. */
const world = (scripts: Script[], hear: SocketDeps["hear"] = async () => "untracked") => {
  const abort = new AbortController();
  const log: string[] = [];
  const waiters: Array<{ entry: string; done: () => void }> = [];
  const note = (entry: string) => {
    log.push(entry);
    for (const w of waiters.filter((w) => w.entry === entry)) w.done();
  };
  const logged = (entry: string) =>
    log.includes(entry) ? Promise.resolve() : new Promise<void>((done) => waiters.push({ entry, done }));
  const live = new Set<number>();
  const idle: Array<() => void> = [];
  let opens = 0;
  const deps: SocketDeps = {
    open: async () => {
      if (opens === scripts.length) {
        abort.abort();
        throw new Error("no more connections");
      }
      return String(opens++);
    },
    connect: (url, on) => {
      const script = scripts[Number(url)] ?? { frames: [] };
      if (script.closeBeforeReturn) on.closed();
      queueMicrotask(() => {
        for (const raw of script.frames) on.message(raw);
        if (script.close) on.closed();
      });
      return { send: (data) => note(`ack:${JSON.parse(data).envelope_id}`), close: () => note(`close:${url}`) };
    },
    hear,
    sleep: async (ms) => note(`sleep:${ms}`),
    after: (ms, callback) => {
      expect(ms).toBe(IDLE_MS);
      const id = idle.push(callback);
      live.add(id);
      return () => live.delete(id);
    },
    ready: () => note("ready"),
    emit: (i) => note(`emit:${i.source}:${i.ts}`),
    interact: async (payload) => note(`interact:${(payload as { action?: string }).action}`),
    warn: (m) => note(`warn:${m}`),
  };
  return { deps, abort, log, logged, live, idle };
};
const NO_MORE = "warn:slack socket: no more connections";

test("acks come first, a disconnect reconnects, a hello resets the backoff and ready is told once", async () => {
  const w = world([
    { frames: [HELLO, dm("e1", "Ev1"), DISCONNECT] },
    { frames: [], close: true },
    { frames: [HELLO, mention("e2", "Ev2")], close: true },
  ]);
  await runSlackSocket(SELF, w.deps, w.abort.signal);
  expect(w.log).toEqual([
    "ack:e1",
    "ready",
    "emit:dm:100.1",
    "close:0",
    "sleep:1000",
    "close:1",
    "sleep:2000",
    "ack:e2",
    "close:2",
    "emit:mention:200.1",
    "sleep:1000",
    NO_MORE,
  ]);
  expect(w.live.size).toBe(0);
});

test("a frame still being handled never holds back the next frame's ack; a reply in a ledger thread is own-thread", async () => {
  let release = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const w = world(
    [{ frames: [dm("e1", "Ev1", { ts: "101.1", thread_ts: "50.1" }), dm("e2", "Ev2")], close: true }],
    async (channel, rootTs) => {
      await gate;
      return channel === "D1" && rootTs === "50.1" ? "heard" : "untracked";
    },
  );
  const run = runSlackSocket(SELF, w.deps, w.abort.signal);
  await w.logged("close:0");
  // Both acks went out and the remote close was taken while the first frame still waits on the ledger.
  expect(w.log).toEqual(["ack:e1", "ack:e2", "close:0"]);
  release();
  await run;
  // An acked event is still printed after the close: Slack will not send it again.
  expect(w.log).toEqual([
    "ack:e1",
    "ack:e2",
    "close:0",
    "emit:own-thread:101.1",
    "emit:dm:100.1",
    "sleep:1000",
    NO_MORE,
  ]);
});

test("an event Slack redelivers under a new envelope is acked again but printed once, across connections", async () => {
  const w = world([
    { frames: [HELLO, dm("e1", "Ev1")], close: true },
    { frames: [HELLO, dm("e9", "Ev1")], close: true },
  ]);
  const slack = new Slack(async () => Promise.reject(new Error("no reactions without an owner")), fakeClock(0), {
    token: "xoxb-t",
  });
  const announce = announceSlackInbound(slack, SELF, {
    ownerId: undefined,
    print: (line) => w.log.push(line),
    warn: w.deps.warn,
  });
  await runSlackSocket(SELF, { ...w.deps, emit: (i) => void announce([i]) }, w.abort.signal);
  expect(w.log.filter((e) => e.startsWith("ack:"))).toEqual(["ack:e1", "ack:e9"]);
  expect(w.log.filter((e) => e.startsWith("INBOUND"))).toEqual(['INBOUND dm D1 - 100.1 U_OWNER "hi"']);
});

test("an interactive envelope is acked on arrival and its payload handed over once per delivery, in order", async () => {
  const click = (envelopeId: string, action: string) =>
    JSON.stringify({ type: "interactive", envelope_id: envelopeId, payload: { type: "block_actions", action } });
  const w = world([{ frames: [HELLO, click("i1", "a"), dm("e1", "Ev1"), click("i2", "b")], close: true }]);
  await runSlackSocket(SELF, w.deps, w.abort.signal);
  expect(w.log.slice(0, 4)).toEqual(["ack:i1", "ack:e1", "ack:i2", "close:0"]);
  expect(w.log.filter((e) => e.startsWith("interact:") || e.startsWith("emit:"))).toEqual([
    "interact:a",
    "emit:dm:100.1",
    "interact:b",
  ]);
});

test("every frame restarts the idle timer; IDLE_MS of quiet closes the connection and leaves no timer", async () => {
  const w = world([{ frames: [HELLO, dm("e1", "Ev1")] }]);
  const run = runSlackSocket(SELF, w.deps, w.abort.signal);
  await w.logged("emit:dm:100.1");
  expect(w.idle).toHaveLength(3);
  expect([...w.live]).toEqual([3]);
  w.idle.at(-1)?.();
  await run;
  expect(w.log.slice(-3)).toEqual(["close:0", "sleep:1000", NO_MORE]);
  expect(w.live.size).toBe(0);
});

test("a close before connect returns still closes the socket, and frames after the end are ignored", async () => {
  const w = world([{ frames: [dm("e1", "Ev1")], closeBeforeReturn: true }]);
  await runSlackSocket(SELF, w.deps, w.abort.signal);
  expect(w.log).toEqual(["close:0", "sleep:1000", NO_MORE]);
  expect(w.live.size).toBe(0);
});

test("an abort while a connection is open closes it and ends the run without a retry", async () => {
  const w = world([{ frames: [HELLO] }]);
  const run = runSlackSocket(SELF, w.deps, w.abort.signal);
  await w.logged("ready");
  w.abort.abort();
  await run;
  expect(w.log).toEqual(["ready", "close:0"]);
  expect(w.live.size).toBe(0);
});

test("an abort while the socket URL is being fetched opens no connection", async () => {
  const w = world([{ frames: [HELLO] }]);
  let release = () => {};
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const deps: SocketDeps = {
    ...w.deps,
    open: async () => {
      await gate;
      return w.deps.open();
    },
  };
  const run = runSlackSocket(SELF, deps, w.abort.signal);
  w.abort.abort();
  release();
  await run;
  expect(w.log).toEqual([]);
  expect(w.live.size).toBe(0);
});

test("a connect that throws is retried and leaves no abort listener on the signal", async () => {
  const w = world([{ frames: [] }, { frames: [] }, { frames: [] }]);
  const signal = w.abort.signal;
  let listeners = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...args: Parameters<typeof add>) => {
    listeners++;
    add(...args);
  };
  signal.removeEventListener = (...args: Parameters<typeof remove>) => {
    listeners--;
    remove(...args);
  };
  // Counted at each open, before the final abort runs the leftover listeners and so removes them.
  const atOpen: number[] = [];
  const deps: SocketDeps = {
    ...w.deps,
    open: async () => {
      atOpen.push(listeners);
      return w.deps.open();
    },
    connect: () => {
      throw new Error("bad url");
    },
  };
  await runSlackSocket(SELF, deps, signal);
  expect(atOpen).toEqual([0, 0, 0, 0]);
  expect(listeners).toBe(0);
  expect(w.log.filter((e) => e.startsWith("warn:"))).toEqual([
    "warn:slack socket: bad url",
    "warn:slack socket: bad url",
    "warn:slack socket: bad url",
    NO_MORE,
  ]);
});
