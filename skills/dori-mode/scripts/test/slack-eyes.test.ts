import { expect, test } from "bun:test";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound, type Inbound } from "../src/messenger/slack-inbound.ts";

// #6: inbound starts the "eyes" read receipt on each of the owner's own messages right after printing its line.
const OWNER = "U_OWNER";
const SELF = { selfUserId: "U_DORI" };
const owner = (ts: string): Inbound => ({ source: "dm", channel: "D1", ts, user: OWNER, text: "please look" });
const WARNING = "slack reactions.add: ";

type Reply = { status: number; error?: string } | Error;

/** Each call is logged and answered with the next scripted reply, `ok` once the script runs out. */
const world = (replies: Reply[] = []) => {
  const log: string[] = [];
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    if (req.url.endsWith("/conversations.replies"))
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true, messages: [{ ts: "0.1" }] }) };
    const p = JSON.parse(String(req.body)) as Record<string, string>;
    log.push(`react:${p["channel"]}:${p["timestamp"]}:${p["name"]}`);
    const r = replies.shift() ?? { status: 200 };
    if (r instanceof Error) throw r;
    const body = r.status === 200 ? { ok: r.error === undefined, error: r.error } : {};
    return { status: r.status, headers: r.status === 429 ? { "retry-after": "2" } : {}, body: JSON.stringify(body) };
  };
  let release = () => {};
  const held = new Promise<void>((done) => {
    release = done;
  });
  let slept = () => {};
  const backingOff = new Promise<void>((done) => {
    slept = done;
  });
  const sleeps: number[] = [];
  const clock = {
    now: () => 0,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      slept();
      await held;
    },
  };
  const slack = new Slack(http, clock, { token: "xoxb-t" }, "https://slack.test/api");
  const warned: string[] = [];
  const announce = (ownerId: string | undefined) =>
    announceSlackInbound(slack, SELF, {
      ownerId,
      print: (line) => log.push(line.split(" ").slice(0, 5).join(" ")),
      warn: (m) => warned.push(m),
    });
  return { log, warned, sleeps, backingOff, release, announce };
};

test("each owner message is reacted right after its own line; guests, bots, counts and no owner are not", async () => {
  const w = world();
  await w.announce(OWNER)([
    owner("1.1"),
    { source: "own-thread", channel: "C1", ts: "2.1", threadTs: "0.1", user: "U_GUEST", text: "me too" },
    { source: "own-thread", channel: "C1", ts: "3.1", threadTs: "0.1", user: OWNER, botId: "B_OTHER", text: "bot" },
    { source: "unread", channel: "D1", ts: "", text: "1 mention(s), unread" },
    { source: "mention", channel: "C2", ts: "4.1", user: OWNER, text: "look" },
  ]);
  await w.announce(undefined)([owner("5.1")]);
  expect(w.log).toEqual([
    "INBOUND dm D1 - 1.1",
    "react:D1:1.1:eyes",
    "INBOUND own-thread C1 0.1 2.1",
    "INBOUND own-thread C1 0.1 3.1",
    "INBOUND unread D1 - -",
    "INBOUND mention C2 - 4.1",
    "react:C2:4.1:eyes",
    "INBOUND dm D1 - 5.1",
  ]);
  expect(w.warned).toEqual([]);
});

test("already_reacted, the lead having added eyes first, is a success and warns nothing", async () => {
  const w = world([{ status: 200, error: "already_reacted" }]);
  await w.announce(OWNER)([owner("1.1")]);
  expect(w.log).toEqual(["INBOUND dm D1 - 1.1", "react:D1:1.1:eyes"]);
  expect(w.warned).toEqual([]);
});

test("a refused or unreachable reaction keeps every line, warns with one prefix and the next is still reacted", async () => {
  const w = world([{ status: 200, error: "missing_scope" }, new Error("Unable to connect")]);
  await w.announce(OWNER)([owner("1.1"), owner("1.2"), owner("1.3")]);
  expect(w.log.filter((l) => l.startsWith("INBOUND"))).toHaveLength(3);
  expect(w.log.filter((l) => l.startsWith("react:"))).toEqual([
    "react:D1:1.1:eyes",
    "react:D1:1.2:eyes",
    "react:D1:1.3:eyes",
  ]);
  expect(w.warned).toHaveLength(2);
  expect(w.warned[0]).toStartWith(`${WARNING}missing_scope;`);
  expect(w.warned[1]).toStartWith(`${WARNING}Unable to connect;`);
});

test("a reaction waiting out a 429 holds back no later line or receipt; its promise settles after the retry", async () => {
  const w = world([{ status: 429 }]);
  const announce = w.announce(OWNER);
  let settled = false;
  const first = announce([owner("1.1")]).then(() => {
    settled = true;
  });
  await announce([owner("1.2")]);
  await w.backingOff;
  expect(w.log).toEqual(["INBOUND dm D1 - 1.1", "react:D1:1.1:eyes", "INBOUND dm D1 - 1.2", "react:D1:1.2:eyes"]);
  expect(w.sleeps).toEqual([2000]);
  expect(settled).toBe(false);
  w.release();
  await first;
  expect(w.log.at(-1)).toBe("react:D1:1.1:eyes");
  expect(w.warned).toEqual([]);
});
