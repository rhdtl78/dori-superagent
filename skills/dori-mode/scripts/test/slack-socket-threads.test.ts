import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound, pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { runSlackSocket } from "../src/messenger/slack-socket.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

// #13: an owner reply in a channel thread the Dori posted in arrives over Socket Mode at once, and the poll stays quiet.
const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI", selfAppId: "A_DORI" };
const OWNER = "U_OWNER";
const ROOT = "300.1";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const envelope = (id: string, event: object): string =>
  JSON.stringify({ type: "events_api", envelope_id: id, payload: { event_id: `Ev${id}`, event } });
const reply = (ts: string, fields: object = {}) => ({
  type: "message",
  channel: "C1",
  channel_type: "channel",
  ts,
  thread_ts: ROOT,
  user: OWNER,
  text: "go",
  ...fields,
});
const mention = (ts: string, fields: object = {}) => ({
  type: "app_mention",
  channel: "C1",
  ts,
  thread_ts: ROOT,
  user: OWNER,
  text: "<@U_DORI> go",
  ...fields,
});

/** One inbound process: a real ledger and announcer, Slack answering `replies` for C1/ROOT and taking reactions. */
const inbound = (replies: readonly object[] = [], slackAnswers: Promise<void> = Promise.resolve(), refused = "") => {
  const lines: string[] = [];
  const reacted: string[] = [];
  const roots = new Map<string, object>();
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const answer = (value: object) => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method === "reactions.add") {
      const p = JSON.parse(String(req.body)) as Record<string, string>;
      reacted.push(`${p["channel"]}:${p["timestamp"]}:${p["name"]}`);
      return answer({ ok: true });
    }
    if (method !== "conversations.replies") return answer({ ok: false, error: "not_allowed_token_type" });
    const p = Object.fromEntries(new URLSearchParams(String(req.body ?? "")));
    if (p["include_all_metadata"] === "true" && p["limit"] === "1") {
      const root = roots.get(`${p["channel"]}:${p["ts"]}`) ?? { user: SELF.selfUserId };
      return answer({ ok: true, messages: [{ ts: p["ts"], ...root }] });
    }
    await slackAnswers;
    if (p["channel"] === refused) return answer({ ok: false, error: "invalid_auth" });
    const all = p["channel"] === "C1" && p["ts"] === ROOT ? replies : [];
    return answer({ ok: true, messages: all.filter((m) => Number((m as { ts: string }).ts) > Number(p["oldest"])) });
  };
  const ledger = new ThreadLedger(join(state.dir, "slack-threads.json"));
  const slack = new Slack(http, fakeClock(0), { token: "xoxb-t" }, "https://slack.test/api", ledger);
  const announce = announceSlackInbound(slack, SELF, {
    ownerId: OWNER,
    print: (line) => lines.push(line),
    warn: (m) => lines.push(`WARN ${m}`),
  });
  const settled: Promise<void>[] = [];
  const socket = async (frames: readonly string[]) => {
    const abort = new AbortController();
    let opened = false;
    await runSlackSocket(
      SELF,
      {
        open: async () => {
          if (opened) abort.abort();
          opened = true;
          return "wss://socket.test";
        },
        connect: (_url, on) => {
          queueMicrotask(() => {
            for (const raw of frames) on.message(raw);
            on.closed();
          });
          return { send: () => {}, close: () => {} };
        },
        classify: announce.classify,
        hear: (channel, rootTs, ts) => ledger.hear(channel, rootTs, ts),
        sleep: async () => {},
        after: () => () => {},
        ready: () => {},
        emit: (i) => settled.push(announce([i])),
        interact: async () => {},
        warn: (m) => lines.push(`WARN ${m}`),
      },
      abort.signal,
    );
    await Promise.all(settled);
  };
  const polled = () => pollSlackInbound(slack, ledger, { ...SELF, classify: announce.classify });
  const poll = async () => announce(await polled());
  return { lines, reacted, roots, ledger, socket, poll, polled };
};

test("Socket Mode leaves hub replies to the app, even untracked mentions and DMs (#23)", async () => {
  const w = inbound();
  const metadata = { event_type: "dori_app_message" };
  w.roots.set(`C1:${ROOT}`, { metadata, bot_id: SELF.selfBotId });
  w.roots.set(`C2:${ROOT}`, { metadata, user: SELF.selfUserId });
  w.roots.set(`D1:${ROOT}`, { metadata, bot_id: SELF.selfBotId });
  await w.ledger.record("C1", ROOT, ROOT);
  await w.socket([
    envelope("e1", reply("300.2")),
    envelope("e2", mention("300.3", { channel: "C2" })),
    envelope("e3", reply("300.4", { channel: "D1", channel_type: "im" })),
  ]);
  expect(w.lines).toEqual([]);
  expect(w.reacted).toEqual([]);
});

test("an owner reply in an own channel thread prints once over the socket, with eyes, and the poll stays quiet", async () => {
  const first = inbound([reply("300.5")]);
  await first.ledger.record("C1", ROOT, ROOT);
  await first.socket([envelope("e1", reply("300.5")), envelope("e2", reply("300.5"))]);
  expect(first.lines).toEqual([`INBOUND own-thread C1 ${ROOT} 300.5 ${OWNER} "go"`]);
  expect(first.reacted).toEqual(["C1:300.5:eyes"]);
  // A restarted watch has an empty announcer: the ledger alone keeps its poll from printing the reply again.
  const restarted = inbound([reply("300.5")]);
  await restarted.poll();
  expect(restarted.lines).toEqual([]);
  expect(await restarted.ledger.list()).toEqual([{ channel: "C1", rootTs: ROOT, seenTs: "300.5" }]);
});

test("a reply the socket missed before a heard one is still printed by the poll, and only that one", async () => {
  const w = inbound([reply("300.3", { text: "missed" }), reply("300.5")]);
  await w.ledger.record("C1", ROOT, ROOT);
  await w.socket([envelope("e1", reply("300.5"))]);
  await w.poll();
  expect(w.lines).toEqual([
    `INBOUND own-thread C1 ${ROOT} 300.5 ${OWNER} "go"`,
    `INBOUND own-thread C1 ${ROOT} 300.3 ${OWNER} "missed"`,
  ]);
  await w.poll();
  expect(w.lines).toHaveLength(2);
});

test("the Dori posting in the thread before the poll does not skip an earlier reply the socket missed", async () => {
  const w = inbound([reply("300.3", { text: "missed" }), reply("300.5"), reply("300.6", { user: "U_DORI" })]);
  await w.ledger.record("C1", ROOT, ROOT);
  await w.socket([envelope("e1", reply("300.5"))]);
  await w.ledger.record("C1", ROOT, "300.6");
  await w.poll();
  expect(w.lines).toEqual([
    `INBOUND own-thread C1 ${ROOT} 300.5 ${OWNER} "go"`,
    `INBOUND own-thread C1 ${ROOT} 300.3 ${OWNER} "missed"`,
  ]);
});

test("a reply the socket hears while the poll waits on Slack is left out of that poll's answer", async () => {
  let release = () => {};
  const w = inbound(
    [reply("300.5")],
    new Promise<void>((done) => {
      release = done;
    }),
  );
  await w.ledger.record("C1", ROOT, ROOT);
  const polled = w.polled();
  await w.socket([envelope("e1", reply("300.5"))]);
  release();
  expect(await polled).toEqual([]);
  expect(w.lines).toEqual([`INBOUND own-thread C1 ${ROOT} 300.5 ${OWNER} "go"`]);
});

test("a poll that fails on a later thread marks nothing seen, so the socket still prints the earlier thread's reply", async () => {
  const w = inbound([reply("300.5")], Promise.resolve(), "C9");
  await w.ledger.record("C1", ROOT, ROOT);
  await w.ledger.record("C9", "900.1", "900.1");
  expect(await w.poll().catch((e: Error) => e.message)).toContain("invalid_auth");
  expect(w.lines).toEqual([]);
  await w.socket([envelope("e1", reply("300.5"))]);
  expect(w.lines).toEqual([`INBOUND own-thread C1 ${ROOT} 300.5 ${OWNER} "go"`]);
});

test("after a restart, an event for a reply already polled or already heard is not printed again", async () => {
  const before = inbound([reply("300.5")]);
  await before.ledger.record("C1", ROOT, ROOT);
  await before.poll();
  await before.socket([envelope("e1", reply("300.6"))]);
  expect(before.lines).toHaveLength(2);
  const after = inbound([reply("300.5")]);
  await after.socket([envelope("e2", reply("300.5")), envelope("e1", reply("300.6"))]);
  expect(after.lines).toEqual([]);
});

for (const [first, frames] of [
  ["app_mention", [envelope("e1", mention("300.5")), envelope("e2", reply("300.5", { text: "<@U_DORI> go" }))]],
  ["message", [envelope("e1", reply("300.5", { text: "<@U_DORI> go" })), envelope("e2", mention("300.5"))]],
] as const)
  test(`a mention inside an own thread prints once as own-thread when its ${first} event comes first`, async () => {
    const w = inbound();
    await w.ledger.record("C1", ROOT, ROOT);
    await w.socket(frames);
    expect(w.lines).toEqual([`INBOUND own-thread C1 ${ROOT} 300.5 ${OWNER} "<@U_DORI> go"`]);
  });

test("channel chatter is ignored: other threads, top-level messages, a group outside the ledger; mentions still print", async () => {
  const w = inbound();
  await w.ledger.record("C1", ROOT, ROOT);
  await w.socket([
    envelope("e1", reply("900.2", { thread_ts: "900.1" })),
    envelope("e2", reply("300.7", { thread_ts: undefined })),
    envelope("e3", reply("300.8", { thread_ts: "300.8" })),
    envelope("e4", reply("300.9", { channel: "G1", channel_type: "group" })),
    envelope("e5", mention("900.3", { thread_ts: "900.1" })),
  ]);
  expect(w.lines).toEqual([`INBOUND mention C1 900.1 900.3 ${OWNER} "<@U_DORI> go"`]);
  expect(await w.ledger.list()).toEqual([{ channel: "C1", rootTs: ROOT, seenTs: ROOT }]);
});

test("a private channel's own thread is heard too; edits, joins, deletes, other apps and the Dori's own posts are not", async () => {
  const w = inbound();
  await w.ledger.record("C1", ROOT, ROOT);
  await w.ledger.record("G1", ROOT, ROOT);
  await w.socket([
    envelope("e1", reply("300.2", { subtype: "message_changed", user: undefined, message: { user: OWNER } })),
    envelope("e2", reply("300.3", { subtype: "channel_join" })),
    envelope("e3", reply("300.4", { subtype: "message_deleted", user: undefined })),
    envelope("e4", reply("300.5", { user: "U_DORI" })),
    envelope("e5", reply("300.6", { bot_id: "B_DORI", subtype: "bot_message" })),
    envelope("e6", reply("300.7", { channel: "G1", channel_type: "group" })),
    envelope("e7", reply("300.8", { user: "U_BOT", bot_id: "B_OTHER", subtype: "bot_message" })),
  ]);
  expect(w.lines).toEqual([`INBOUND own-thread G1 ${ROOT} 300.7 ${OWNER} "go"`]);
});
