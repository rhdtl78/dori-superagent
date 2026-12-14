import { expect, test } from "bun:test";

import type { Http } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { announceSlackInbound, type Inbound } from "../src/messenger/slack-inbound.ts";
import { fakeClock } from "./fakes.ts";

const SELF = { selfUserId: "U_DORI", selfBotId: "B_DORI", selfAppId: "A_DORI" };
const metadata = { event_type: "dori_app_message" };
const hub = { bot_id: SELF.selfBotId, metadata };
const reply = (ts: string, channel = "C1"): Inbound => ({ source: "threads-view", channel, threadTs: "10.1", ts });

const inbox = (roots: (object | string)[]) => {
  const lookups: string[] = [];
  const lines: string[] = [];
  const warnings: string[] = [];
  const http: Http = async (req) => {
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
    ownerId: undefined,
    print: (line) => lines.push(line),
    warn: (m) => warnings.push(m),
  });
  return { announce, lookups, lines, warnings };
};

test("ordinary Dori roots and another bot's hub metadata still deliver replies", async () => {
  const w = inbox([{ user: SELF.selfUserId }, { bot_id: "B_OTHER", app_id: SELF.selfAppId, metadata }]);
  await w.announce([reply("11.1"), reply("11.2", "C2")]);
  expect(w.lines).toEqual(['INBOUND threads-view C1 10.1 11.1 - ""', 'INBOUND threads-view C2 10.1 11.2 - ""']);
  expect(w.warnings).toEqual([]);
});

test("a failed root lookup warns and prints each time, then retries for the next reply", async () => {
  const w = inbox(["missing_scope", new Error("offline"), { ...hub, ts: "9.1" }, hub]);
  await w.announce([reply("11.1"), reply("11.2"), reply("11.3"), reply("11.4")]);
  expect(w.lines).toEqual([
    'INBOUND threads-view C1 10.1 11.1 - ""',
    'INBOUND threads-view C1 10.1 11.2 - ""',
    'INBOUND threads-view C1 10.1 11.3 - ""',
  ]);
  expect(w.warnings).toEqual([
    "slack conversations.replies: missing_scope; printing C1 11.1 anyway, a hub thread would be heard twice",
    "slack conversations.replies: offline; printing C1 11.2 anyway, a hub thread would be heard twice",
    "slack conversations.replies: root not found; printing C1 11.3 anyway, a hub thread would be heard twice",
  ]);
});

test("overlapping batches stay in order and look up both hub and ordinary roots once per channel", async () => {
  const w = inbox([{ user: SELF.selfUserId }, hub]);
  await Promise.all([
    w.announce([reply("11.1"), reply("11.2", "C2")]),
    w.announce([{ source: "dm", channel: "D1", ts: "11.3" }]),
    w.announce([reply("11.4", "C2"), reply("11.5")]),
  ]);
  expect(w.lookups).toEqual(["C1:10.1", "C2:10.1"]);
  expect(w.lines).toEqual([
    'INBOUND threads-view C1 10.1 11.1 - ""',
    'INBOUND dm D1 - 11.3 - ""',
    'INBOUND threads-view C1 10.1 11.5 - ""',
  ]);
});
