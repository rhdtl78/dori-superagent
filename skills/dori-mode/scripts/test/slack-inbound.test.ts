import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { slackIdentity } from "../src/messenger/slack-identity.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

const SELF = "U_DORI";
const state = withState();
afterEach(() => {});

type Workspace = {
  replies: Record<
    string,
    { ts: string; user?: string; text: string; bot_id?: string; app_id?: string; subtype?: string }[]
  >;
  view: unknown[];
  counts: Record<string, unknown>;
  nextTs: number;
  /** The Slack error a method answers instead of its result. */
  refuse?: Record<string, string>;
};

// Like the live API (#180): these read only a form body and answer invalid_arguments to JSON.
const FORM_ONLY = new Set(["conversations.replies", "files.getUploadURLExternal", "bots.info"]);

const slackFake = (w: Workspace) => {
  const calls: string[] = [];
  const types: Record<string, string> = {};
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    calls.push(method);
    const type = String(req.headers?.["Content-Type"] ?? "");
    types[method] = type;
    const form = type.startsWith("application/x-www-form-urlencoded");
    const raw = String(req.body ?? "");
    const p: Record<string, unknown> = form ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || "{}");
    const answer = (error: string): HttpResponse => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ ok: false, error }),
    });
    if (FORM_ONLY.has(method) && !form) return answer("invalid_arguments");
    const refusal = w.refuse?.[method];
    if (refusal !== undefined) return answer(refusal);
    const body = (b: unknown): HttpResponse => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ ok: true, ...(b as object) }),
    });
    if (method === "chat.postMessage") {
      const ts = `${w.nextTs++}.000100`;
      const root = typeof p["thread_ts"] === "string" ? p["thread_ts"] : ts;
      const thread = `${p["channel"]}:${root}`;
      const replies = w.replies[thread] ?? [];
      w.replies[thread] = replies;
      replies.push({ ts, user: SELF, text: String(p["text"]) });
      return body({ channel: p["channel"], ts });
    }
    if (method === "conversations.replies") {
      const all = w.replies[`${p["channel"]}:${p["ts"]}`] ?? [];
      return body({ messages: all.filter((m) => Number(m.ts) > Number(p["oldest"] ?? 0)) });
    }
    if (method === "auth.test") return body({ user_id: SELF, bot_id: "B_SELF" });
    if (method === "bots.info")
      return p["bot"] === "B_SELF" ? body({ bot: { app_id: "A_SELF" } }) : answer("bot_not_found");
    if (method === "subscriptions.thread.getView") return body({ threads: w.view });
    if (method === "client.counts") return body(w.counts);
    return body({});
  };
  return { http, calls, types };
};

const setup = (name: string) => {
  const w: Workspace = { replies: {}, view: [], counts: { channels: [], ims: [], mpims: [] }, nextTs: 1000 };
  const { http, calls, types } = slackFake(w);
  const ledger = new ThreadLedger(join(state.dir, `${name}.json`));
  const slack = new Slack(http, fakeClock(0), { token: "t" }, "https://slack.test/api", ledger);
  return { w, slack, ledger, calls, types };
};

test("missing users:read warns once and still routes other agents while dropping self user and bot", async () => {
  const { w, slack, ledger } = setup("missing-scope");
  w.refuse = { "bots.info": "missing_scope" };
  const root = await slack.post("C_SCOPE", "starting");
  w.replies[`C_SCOPE:${root.ts}`]?.push(
    { ts: "2000.1", user: SELF, text: "my user" },
    { ts: "2001.1", user: "U_ALIAS", bot_id: "B_SELF", text: "my bot" },
    { ts: "2002.1", user: "U_AGENT", bot_id: "B_OTHER", text: "agent reply" },
  );
  const warned: string[] = [];

  const identity = await slackIdentity(slack, (message) => warned.push(message));
  const got = await pollSlackInbound(slack, ledger, identity);

  expect(warned).toEqual([expect.stringContaining("users:read")]);
  expect(got).toEqual([
    {
      source: "own-thread",
      channel: "C_SCOPE",
      threadTs: root.ts,
      ts: "2002.1",
      user: "U_AGENT",
      botId: "B_OTHER",
      text: "agent reply",
    },
  ]);
});

test("a guest's untagged reply in a thread the Dori started through a raw API call is still picked up", async () => {
  const { w, slack, ledger } = setup("raw-root");
  const root = (await slack.call("chat.postMessage", { channel: "C1", text: "Kicking off the release checklist" })) as {
    ts: string;
  };
  w.replies[`C1:${root.ts}`]?.push({ ts: "2000.000100", user: "U_GUEST", text: "the staging deploy is red" });
  const got = await pollSlackInbound(slack, ledger, { selfUserId: SELF });
  expect(got).toEqual([
    {
      source: "own-thread",
      channel: "C1",
      ts: "2000.000100",
      threadTs: root.ts,
      user: "U_GUEST",
      text: "the staging deploy is red",
    },
  ]);
  expect(await pollSlackInbound(slack, ledger, { selfUserId: SELF })).toEqual([]);
});

test("watched threads deliver other agents and exclude self identities and housekeeping", async () => {
  const { w, slack, ledger } = setup("reply");
  const identity = await slackIdentity(slack, (message) => {
    throw new Error(message);
  });
  w.replies["C2:500.000100"] = [{ ts: "500.000100", user: "U_OWNER", text: "can you check this?" }];
  await slack.post("C2", "on it", "500.000100");
  w.replies["C2:500.000100"]?.push(
    { ts: "3000.000100", user: "U_OWNER", text: "thanks, also the logs" },
    { ts: "3001.000100", bot_id: "B1", user: "U_BOT", text: "agent reply" },
    { ts: "3002.000100", bot_id: "B1", user: "U_BOT", subtype: "bot_message", text: "agent subtype" },
    { ts: "3003.000100", user: SELF, text: "mine" },
    { ts: "3004.000100", bot_id: "B_SELF", user: "U_ALIAS", text: "my bot" },
    { ts: "3005.000100", app_id: "A_SELF", user: "U_ALIAS", text: "my app" },
    { ts: "3006.000100", user: "U_OWNER", subtype: "message_changed", text: "edit" },
    { ts: "3007.000100", user: "U_OWNER", subtype: "channel_join", text: "join" },
    { ts: "3008.000100", bot_id: "B1", subtype: "bot_message", text: "no user" },
    { ts: "3009.000100", user: "U_OWNER", subtype: "thread_broadcast", text: "broadcast reply" },
    { ts: "3010.000100", user: "U_OWNER", subtype: "file_share", text: "screenshot" },
    { ts: "3011.000100", user: "U_OWNER", subtype: "me_message", text: "action" },
  );
  const got = await pollSlackInbound(slack, ledger, identity);
  expect(got.map((g) => [g.source, g.ts, g.user])).toEqual([
    ["own-thread", "3000.000100", "U_OWNER"],
    ["own-thread", "3001.000100", "U_BOT"],
    ["own-thread", "3002.000100", "U_BOT"],
    ["own-thread", "3009.000100", "U_OWNER"],
    ["own-thread", "3010.000100", "U_OWNER"],
    ["own-thread", "3011.000100", "U_OWNER"],
  ]);
  expect(await pollSlackInbound(slack, ledger, identity)).toEqual([]);
});

test("unread replies from the threads view and DMs with unreads are surfaced, each message once", async () => {
  const { w, slack, ledger } = setup("view");
  const identity = await slackIdentity(slack, (message) => {
    throw new Error(message);
  });
  w.view = [
    {
      root_msg: { channel: "C3", ts: "10.1", user: "U_OWNER" },
      unread_replies: [
        { ts: "11.1", thread_ts: "10.1", user: "U_TEAM", text: "ping" },
        { ts: "12.1", thread_ts: "10.1", user: SELF, text: "mine" },
        { ts: "13.1", thread_ts: "10.1", user: "U_AGENT", bot_id: "B_OTHER", text: "agent" },
        { ts: "14.1", thread_ts: "10.1", user: "U_AGENT", subtype: "bot_message", text: "agent subtype" },
        { ts: "15.1", thread_ts: "10.1", user: "U_ALIAS", bot_id: "B_SELF", text: "my bot" },
        { ts: "16.1", thread_ts: "10.1", user: "U_ALIAS", app_id: "A_SELF", text: "my app" },
        { ts: "17.1", thread_ts: "10.1", user: "U_TEAM", subtype: "message_deleted", text: "deleted" },
        { ts: "18.1", thread_ts: "10.1", user: "U_TEAM", subtype: "thread_broadcast", text: "broadcast" },
        { ts: "19.1", thread_ts: "10.1", user: "U_TEAM", subtype: "file_share", text: "file" },
        { ts: "20.1", thread_ts: "10.1", user: "U_TEAM", subtype: "me_message", text: "action" },
      ],
    },
  ];
  w.counts = {
    channels: [
      { id: "C9", has_unreads: true, mention_count: 0 },
      { id: "C8", has_unreads: true, mention_count: 2 },
    ],
    ims: [{ id: "D1", has_unreads: true, mention_count: 1 }],
    mpims: [],
  };
  const got = await pollSlackInbound(slack, ledger, identity);
  expect(got.map((g) => `${g.source}:${g.channel}:${g.ts}`)).toEqual([
    "threads-view:C3:11.1",
    "threads-view:C3:13.1",
    "threads-view:C3:14.1",
    "threads-view:C3:18.1",
    "threads-view:C3:19.1",
    "threads-view:C3:20.1",
    "unread:D1:",
    "unread:C8:",
  ]);
});

test("the thread ledger survives a restart: a new process still watches threads posted before it", async () => {
  const a = setup("restart");
  const root = (await a.slack.post("C4", "starting the migration")).ts;
  const fresh = new ThreadLedger(join(state.dir, "restart.json"));
  expect((await fresh.list()).map((t) => `${t.channel}:${t.rootTs}`)).toEqual([`C4:${root}`]);
});
