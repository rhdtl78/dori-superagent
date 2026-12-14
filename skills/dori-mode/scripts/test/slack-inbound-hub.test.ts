import { expect, test } from "bun:test";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound, type Inbound } from "../src/messenger/slack-inbound.ts";
import { fakeClock } from "./fakes.ts";

const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI", selfAppId: "A_DORI" };
const metadata = { event_type: "dori_app_message" };
const hub = { bot_id: SELF.selfBotId, metadata };
const OWNER = "U_OWNER";
const reply = (ts: string, channel = "C1"): Inbound => ({
  source: "threads-view",
  channel,
  threadTs: "10.1",
  user: OWNER,
  ts,
});

const inbox = (roots: (object | string)[], ownerId: string | undefined) => {
  const lookups: string[] = [];
  const lines: string[] = [];
  const warnings: string[] = [];
  const http: Http = async (req) => {
    if (req.url.endsWith("/reactions.add")) return { status: 200, headers: {}, body: '{"ok":true}' };
    const params = new URLSearchParams(String(req.body));
    const ts = params.get("ts");
    lookups.push(`${params.get("channel")}:${ts}`);
    const root = roots.shift() ?? "unexpected_lookup";
    if (root instanceof Error) throw root;
    const body = typeof root === "string" ? { ok: false, error: root } : { ok: true, messages: [{ ts, ...root }] };
    return { status: 200, headers: {}, body: JSON.stringify(body) };
  };
  const slack = new Slack(http, fakeClock(0), { token: "xoxb-test" });
  const announce = announceSlackInbound(slack, SELF, {
    ownerId,
    print: (line) => lines.push(line),
    warn: (m) => warnings.push(m),
  });
  return { announce, lookups, lines, warnings };
};

test("guests, bots and an unset owner bypass root lookups even on a hub thread", async () => {
  const w = inbox([hub], OWNER);
  const unset = inbox([hub], undefined);
  await w.announce([
    { ...reply("11.1"), source: "mention", user: "U_GUEST" },
    { ...reply("11.2"), botId: "B_OTHER" },
  ]);
  await unset.announce([reply("11.3")]);
  expect(w.lines).toEqual(['INBOUND mention C1 10.1 11.1 U_GUEST ""', 'INBOUND threads-view C1 10.1 11.2 U_OWNER ""']);
  expect(unset.lines).toEqual(['INBOUND threads-view C1 10.1 11.3 U_OWNER ""']);
  expect([...w.lookups, ...unset.lookups]).toEqual([]);
});

test("ordinary Dori roots and another bot's hub metadata still deliver replies", async () => {
  const w = inbox([{ user: SELF.selfUserId }, { bot_id: "B_OTHER", app_id: SELF.selfAppId, metadata }], OWNER);
  await w.announce([reply("11.1"), reply("11.2", "C2")]);
  expect(w.lines).toEqual([
    'INBOUND threads-view C1 10.1 11.1 U_OWNER ""',
    'INBOUND threads-view C2 10.1 11.2 U_OWNER ""',
  ]);
  expect(w.warnings).toEqual([]);
});

test("failed root lookups retry without leaking exception or Slack response text", async () => {
  const secret = "xoxb-fake-do-not-log";
  const w = inbox(["missing_scope", new Error(secret), secret, { ...hub, ts: "9.1" }, hub], OWNER);
  await w.announce([reply("11.1"), reply("11.2"), reply("11.3"), reply("11.4"), reply("11.5")]);
  expect(w.lines).toEqual([
    'INBOUND threads-view C1 10.1 11.1 U_OWNER ""',
    'INBOUND threads-view C1 10.1 11.2 U_OWNER ""',
    'INBOUND threads-view C1 10.1 11.3 U_OWNER ""',
    'INBOUND threads-view C1 10.1 11.4 U_OWNER ""',
  ]);
  expect(w.warnings.join("\n")).not.toContain(secret);
  expect(w.warnings.map((m) => m.split(";")[0])).toEqual([
    "slack conversations.replies: missing_scope",
    "slack conversations.replies: transport_error",
    "slack conversations.replies: 200",
    "slack conversations.replies: root_not_found",
  ]);
});

test("a failed print warns once and the next queued batch still prints", async () => {
  const lines: string[] = [];
  const warnings: string[] = [];
  let first = true;
  const slack = new Slack(async () => Promise.reject(new Error("unexpected lookup")), fakeClock(0), { token: "t" });
  const announce = announceSlackInbound(slack, SELF, {
    ownerId: undefined,
    print: (line) => {
      if (first) {
        first = false;
        throw new Error("output failed");
      }
      lines.push(line);
    },
    warn: (m) => warnings.push(m),
  });
  const dm = { source: "dm", channel: "D1" } as const;
  const batches = await Promise.allSettled([announce([{ ...dm, ts: "11.1" }]), announce([{ ...dm, ts: "11.2" }])]);
  expect(lines).toEqual(['INBOUND dm D1 - 11.2 - ""']);
  expect(warnings).toHaveLength(1);
  expect(batches.map((batch) => batch.status)).toEqual(["fulfilled", "fulfilled"]);
});

test("overlapping batches stay in order and look up both hub and ordinary roots once per channel", async () => {
  const w = inbox([{ user: SELF.selfUserId }, hub], OWNER);
  await Promise.all([
    w.announce([reply("11.1"), reply("11.2", "C2")]),
    w.announce([{ source: "dm", channel: "D1", ts: "11.3", user: OWNER }]),
    w.announce([reply("11.4", "C2"), reply("11.5")]),
  ]);
  expect(w.lookups).toEqual(["C1:10.1", "C2:10.1"]);
  expect(w.lines).toEqual([
    'INBOUND threads-view C1 10.1 11.1 U_OWNER ""',
    'INBOUND dm D1 - 11.3 U_OWNER ""',
    'INBOUND threads-view C1 10.1 11.5 U_OWNER ""',
  ]);
});
