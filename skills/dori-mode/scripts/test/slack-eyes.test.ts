import { expect, test } from "bun:test";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound, type Inbound } from "../src/messenger/slack-inbound.ts";

// Inbound puts the "eyes" read receipt on the owner's messages itself, right after it prints their INBOUND lines.
const OWNER = "U_OWNER";
const owner = (ts: string): Inbound => ({ source: "dm", channel: "D1", ts, user: OWNER, text: "please look" });

/** Each call is logged and answered with the next scripted reply, `ok` once the script runs out. */
const world = (replies: Array<{ status: number; error?: string }> = []) => {
  const log: string[] = [];
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const p = JSON.parse(String(req.body)) as Record<string, string>;
    log.push(`${req.url.split("/").pop()}:${p["channel"]}:${p["timestamp"]}:${p["name"]}`);
    const r = replies.shift() ?? { status: 200 };
    const body = r.status === 200 ? { ok: r.error === undefined, error: r.error } : {};
    return { status: r.status, headers: r.status === 429 ? { "retry-after": "2" } : {}, body: JSON.stringify(body) };
  };
  const sleeps: number[] = [];
  const clock = {
    now: () => 0,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  };
  const slack = new Slack(http, clock, { token: "xoxb-t" }, "https://slack.test/api");
  const warned: string[] = [];
  const announce = (ownerId: string | undefined) =>
    announceSlackInbound(
      slack,
      ownerId,
      (line) => log.push(line.split(" ").slice(0, 5).join(" ")),
      (m) => warned.push(m),
    );
  return { log, warned, sleeps, announce };
};

test("every line prints first, then only the owner's own messages get eyes", async () => {
  const w = world();
  await w.announce(OWNER)([
    owner("1.1"),
    { source: "own-thread", channel: "C1", ts: "2.1", threadTs: "0.1", user: "U_GUEST", text: "me too" },
    { source: "unread", channel: "D1", ts: "", text: "1 mention(s), unread" },
    { source: "mention", channel: "C2", ts: "3.1", user: OWNER, text: "look" },
  ]);
  expect(w.log).toEqual([
    "INBOUND dm D1 - 1.1",
    "INBOUND own-thread C1 0.1 2.1",
    "INBOUND unread D1 - -",
    "INBOUND mention C2 - 3.1",
    "reactions.add:D1:1.1:eyes",
    "reactions.add:C2:3.1:eyes",
  ]);
  expect(w.warned).toEqual([]);
});

test("with no owner configured nothing is reacted", async () => {
  const w = world();
  await w.announce(undefined)([owner("1.1")]);
  expect(w.log).toEqual(["INBOUND dm D1 - 1.1"]);
});

test("already_reacted, the lead having added eyes first, is a success and warns nothing", async () => {
  const w = world([{ status: 200, error: "already_reacted" }]);
  await w.announce(OWNER)([owner("1.1"), owner("1.2")]);
  expect(w.log.filter((l) => l.startsWith("reactions.add"))).toEqual([
    "reactions.add:D1:1.1:eyes",
    "reactions.add:D1:1.2:eyes",
  ]);
  expect(w.warned).toEqual([]);
});

test("a failed reaction keeps the line, warns, and the next message is still reacted", async () => {
  const w = world([{ status: 200, error: "missing_scope" }]);
  await w.announce(OWNER)([owner("1.1"), owner("1.2")]);
  expect(w.log).toEqual([
    "INBOUND dm D1 - 1.1",
    "INBOUND dm D1 - 1.2",
    "reactions.add:D1:1.1:eyes",
    "reactions.add:D1:1.2:eyes",
  ]);
  expect(w.warned).toEqual(["slack reactions.add: missing_scope; no eyes read receipt, the lead adds it by hand"]);
});

test("a rate-limited reaction waits out Retry-After through the Slack client's backoff, then lands", async () => {
  const w = world([{ status: 429 }]);
  await w.announce(OWNER)([owner("1.1")]);
  expect(w.sleeps).toEqual([2000]);
  expect(w.log.filter((l) => l.startsWith("reactions.add"))).toEqual([
    "reactions.add:D1:1.1:eyes",
    "reactions.add:D1:1.1:eyes",
  ]);
  expect(w.warned).toEqual([]);
});
