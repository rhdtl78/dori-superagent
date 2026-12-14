import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound, pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { runSlackSocket } from "../src/messenger/slack-socket.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI" };
const reply = { type: "message", channel: "C1", channel_type: "channel", thread_ts: "1.0", ts: "2.0", user: "U_OWNER" };
const dm = { type: "message", channel: "D1", channel_type: "im", ts: "3.0", user: "U_OWNER" };
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const inbox = async (mode: "poll" | "threads-view" | "socket" | "backoff" = "socket") => {
  const file = join(state.dir, "slack-threads.json");
  const ledger = new ThreadLedger(file);
  await ledger.record("C1", "1.0", "1.0");
  const requested = Promise.withResolvers<void>();
  const root = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const budgets: number[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  let lookups = 0;
  const http: Http = async (req) => {
    const ok = (result: object) => ({ status: 200, headers: {}, body: JSON.stringify({ ok: true, ...result }) });
    if (mode === "threads-view" && req.url.endsWith("/subscriptions.thread.getView"))
      return ok({ threads: [{ root_msg: { channel: "C1" }, unread_replies: [reply] }] });
    if (!req.url.endsWith("/conversations.replies")) return ok({});
    const params = new URLSearchParams(String(req.body));
    if (params.has("oldest")) return ok({ messages: [reply] });
    if (++lookups === 1) {
      if (mode === "backoff") return { status: 429, headers: { "retry-after": "60" }, body: "{}" };
      requested.resolve();
      await root.promise;
      return ok({ messages: [{ ts: "1.0", user: SELF.selfUserId }] });
    }
    return ok({ messages: [{ ts: "1.0", user: SELF.selfUserId, metadata: { event_type: "dori_app_message" } }] });
  };
  const sleeps: number[] = [];
  const slack = new Slack(
    http,
    {
      ...fakeClock(0),
      sleep: async (ms, signal) => {
        sleeps.push(ms);
        requested.resolve();
        await root.promise;
        signal?.throwIfAborted();
      },
    },
    { token: "xoxb-test" },
  );
  const announce = announceSlackInbound(slack, SELF, {
    ownerId: "U_OWNER",
    print: (line) => lines.push(line),
    warn: (message) => warnings.push(message),
    deadline: (ms) => {
      budgets.push(ms);
      return budgets.length === 1 ? deadline.signal : new AbortController().signal;
    },
  });
  const socketLookup = Promise.withResolvers<void>();
  const socket = async (events: readonly object[]) => {
    const abort = new AbortController();
    const settled: Promise<void>[] = [];
    await runSlackSocket(
      SELF,
      {
        open: async () => "wss://socket.test",
        connect: (_, on) => {
          queueMicrotask(() => {
            for (const event of events) on.message(JSON.stringify({ type: "events_api", payload: { event } }));
            abort.abort();
          });
          return { send: () => {}, close: () => {} };
        },
        after: () => () => {},
        sleep: async () => abort.abort(),
        ready: () => {},
        classify: (i) => {
          const result = announce.classify(i);
          socketLookup.resolve();
          return result;
        },
        hear: (channel, thread, ts) => ledger.hear(channel, thread, ts),
        emit: (i) => settled.push(announce([i])),
        interact: async () => {},
        warn: (m) => warnings.push(m),
      },
      abort.signal,
    );
    await Promise.all(settled);
  };
  const poll = async () => announce(await pollSlackInbound(slack, ledger, { ...SELF, classify: announce.classify }));
  return {
    socket,
    poll,
    requested: requested.promise,
    socketLookup: socketLookup.promise,
    release: root.resolve,
    expire: () => deadline.abort(),
    budgets,
    sleeps,
    warnings,
    lines,
    lookups: () => lookups,
    saved: () => new ThreadLedger(file).list(),
  };
};

test("a socket event racing the poll shares its pending lookup and prints the reply only once", async () => {
  const w = await inbox();
  const poll = w.poll();
  await w.requested;
  const socket = w.socket([reply]);
  await w.socketLookup;
  w.release();
  await Promise.all([poll, socket]);
  expect(w.lines).toEqual(['INBOUND own-thread C1 1.0 2.0 U_OWNER ""']);
  expect(w.lookups()).toBe(1);
});

for (const mode of ["socket", "backoff"] as const)
  test(`the five-second deadline releases a stuck ${mode} lookup and the next DM in order without caching`, async () => {
    const w = await inbox(mode);
    const delivered = w.socket([reply, dm, { ...reply, ts: "4.0" }]);
    await w.requested;
    expect(w.lines).toEqual([]);
    w.expire();
    await delivered;
    expect(w.budgets).toEqual([5000, 5000]);
    expect(w.lines).toEqual(['INBOUND own-thread C1 1.0 2.0 U_OWNER ""', 'INBOUND dm D1 - 3.0 U_OWNER ""']);
    expect(w.warnings).toEqual([expect.stringContaining("slack conversations.replies: timeout;")]);
    expect(w.sleeps).toEqual(mode === "backoff" ? [60_000] : []);
    expect(w.lookups()).toBe(2);
  });

for (const path of ["socket", "poll", "threads-view"] as const)
  test(`${path} leaves the ledger replayable while the root lookup is pending, then records and prints`, async () => {
    const w = await inbox(path);
    const delivered = path === "socket" ? w.socket([reply]) : w.poll();
    await w.requested;
    const pending = await w.saved();
    expect(w.lines).toEqual([]);
    w.release();
    await delivered;
    expect(pending).toEqual([{ channel: "C1", rootTs: "1.0", seenTs: "1.0" }]);
    const heard = path === "socket" ? { seenTs: "1.0", heard: ["2.0"] } : { seenTs: "2.0" };
    expect(await w.saved()).toEqual([{ channel: "C1", rootTs: "1.0", ...heard }]);
    const source = path === "threads-view" ? path : "own-thread";
    expect(w.lines).toEqual([`INBOUND ${source} C1 1.0 2.0 U_OWNER ""`]);
    expect(w.lookups()).toBe(1);
  });
