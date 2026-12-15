import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { AppHub } from "../src/messenger/app-hub.ts";
import { askCli, collect } from "./ask-cli-harness.ts";

const { dori, calls, file } = askCli();
const slack = { channel: "C1", rootTs: "100.1" };
const thread = { id: 7, project: "p8", slack } as const;
const place = { channel: "app", ts: "7" };
const options = ["--option", "A", "--option", "B"];
const ask = ["ask", "app", "--thread", "7", "--id", "a", "--kind", "choice", "--question", "Q", ...options];
const answer = ["ask", "answer", "a", "--via", "app-qa"];
const ready = "INBOUND_READY app\n";
const stored = () => JSON.parse(readFileSync(file("asks/a.json"), "utf8"));
const requests: string[] = [];
let server: Bun.Server<undefined>;
let conversation: unknown;
let config: unknown;
let offline: boolean;

beforeEach(() => {
  requests.length = 0;
  conversation = thread;
  config = { slackCopy: false };
  offline = false;
  server = Bun.serve({
    unix: file("hub.sock"),
    fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      requests.push(route);
      if (route === "GET /lead/conversations/7") return Response.json(conversation);
      if (route === "GET /lead/conversations/0") return Response.json({ ...thread, id: 0 });
      if (route === "GET /lead/config") return Response.json(config);
      if (route === "GET /lead/inbound")
        return offline ? Response.json({ error: "offline" }, { status: 503 }) : Response.json({ messages: [] });
      return Response.json({ error: "not-found" }, { status: 404 });
    },
  });
});
afterEach(async () => {
  await server.stop(true);
});

const start = (args: string[], env: Record<string, string> = {}) =>
  dori(args, { DORI_APP_HUB_SOCKET: file("hub.sock"), DORI_SLACK_TOKEN: "", ...env });
const run = async (args: string[], env?: Record<string, string>) => {
  const proc = start(args, env);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
};
const ok = (out: string) => ({ code: 0, out, err: "" });
const token = { DORI_SLACK_TOKEN: "xoxb-test" };
const inbound = () => run(["inbound", "app"]);
const slackInbound = () => run(["inbound", "slack"], token);

test("copy off: the local question is complete, unique and answerable without a Slack token", async () => {
  const args = [...ask, "--body", "details", "--recommend", "2", "--option-note", "1=note", "--allow-other"];
  expect(await run(args)).toEqual(ok("ASKED a 7\n"));
  expect(requests).toEqual(["GET /lead/conversations/7", "GET /lead/config"]);
  expect(stored()).toMatchObject({
    app: { threadId: 7 },
    posted: place,
    askedAt: expect.any(String),
    kind: "choice",
    question: "Q",
    options: ["A", "B"],
    notes: ["note", ""],
    recommend: 1,
    allowOther: true,
    body: "details",
  });
  expect((await run(ask)).err).toContain("already exists");
  expect(await run([...answer, "--choice", "A"])).toEqual(ok("ANSWERED a\n"));
  expect(await run(["ask", "repair", "a"])).toEqual(ok("REPAIRED a 7\n"));
  expect((await run(["ask", "cancel", "a"])).err).toContain("already answered");
  expect(existsSync(file("fetch.jsonl"))).toBe(false);
  expect((await slackInbound()).out).not.toContain("INBOUND_ANSWER");
  expect(existsSync(file("asks/a.relayed"))).toBe(false);
  const polls = await Promise.all([inbound(), inbound()]);
  expect(polls).toContainEqual(ok(`${ready}INBOUND_ANSWER a choice {"choice":"A","via":"app-qa"} app 7\n`));
  expect(polls).toContainEqual(ok(ready));
  expect(existsSync(file("asks/a.relayed"))).toBe(true);
  expect(await inbound()).toEqual(ok(ready));
  expect(calls("chat.update")).toEqual([]);
});

test("copy on but no Slack thread: owner cancellation is local and relays once even with the hub down", async () => {
  conversation = { ...thread, project: "-", slack: null };
  config = { slackCopy: true };
  const waiting = start([...ask, "--wait", "--timeout", "30"]);
  await collect(waiting.stdout).until(/^ASKED a 7$/);
  expect(await run([...answer, "--cancel"])).toEqual(ok("CANCELLED a\n"));
  expect(await waiting.exited).toBe(4);
  expect(await new Response(waiting.stderr).text()).toBe("CANCELLED_BY_OWNER a\n");
  offline = true;
  const warning = "WARN app inbound: HTTP 503 offline\n";
  expect(await inbound()).toEqual(ok(`${ready}INBOUND_CANCELLED a app 7 {"by":"owner","via":"app-qa"}\n${warning}`));
  expect(await inbound()).toEqual(ok(ready + warning));
  expect(existsSync(file("fetch.jsonl"))).toBe(false);
});

test("lead cancellation needs no Slack, is repeatable and ends the wait without an inbound line", async () => {
  const waiting = start([...ask, "--wait", "--timeout", "30"]);
  await collect(waiting.stdout).until(/^ASKED a 7$/);
  expect(await run(["ask", "cancel", "a"])).toEqual(ok("CANCELLED a\n"));
  expect(await run(["ask", "cancel", "a"], token)).toEqual(ok("CANCELLED a\n"));
  expect(await waiting.exited).toBe(3);
  expect(await inbound()).toEqual(ok(ready));
  expect(existsSync(file("fetch.jsonl"))).toBe(false);
});

test("timeout leaves the app ask open; a running app inbound picks up a later answer", async () => {
  expect(await run([...ask, "--wait", "--timeout", "0.01"])).toEqual({
    code: 2,
    out: "ASKED a 7\n",
    err: "TIMEOUT a\n",
  });
  const watch = start(["inbound", "app", "--loop", "0.001"]);
  const output = collect(watch.stdout);
  await output.until(/^INBOUND_READY app$/);
  expect(await run([...answer, "--choice", "B"])).toEqual(ok("ANSWERED a\n"));
  await output.until(/^INBOUND_ANSWER a choice /);
  watch.kill();
  expect(await output.all()).toBe(`${ready}INBOUND_ANSWER a choice {"choice":"B","via":"app-qa"} app 7\n`);
});

test("copy on: Slack gets the real thread, controls and sole relay even for an answer from the app", async () => {
  config = { slackCopy: true };
  const waiting = start([...ask, "--wait", "--timeout", "30"], token);
  const out = collect(waiting.stdout);
  await out.until(/^ASKED a 500\.1$/);
  expect(stored()).toMatchObject({ app: { threadId: 7 }, posted: { channel: "C1", ts: "500.1" }, threadTs: "100.1" });
  expect(calls("chat.postMessage")).toMatchObject([{ channel: "C1", thread_ts: "100.1", text: "Q" }]);
  expect(JSON.stringify(calls("chat.update"))).toContain("dori_ask:a:cancel");
  expect(await run([...answer, "--choice", "A"])).toEqual(ok("ANSWERED a\n"));
  expect(await waiting.exited).toBe(0);
  expect(await out.all()).toBe('ASKED a 500.1\n{"choice":"A"}\n');
  expect(await inbound()).toEqual(ok(ready));
  expect(existsSync(file("asks/a.relayed"))).toBe(false);
  expect((await slackInbound()).out).toContain('INBOUND_ANSWER a choice {"choice":"A","via":"app-qa"} C1 500.1\n');
  expect((await slackInbound()).out).not.toContain("INBOUND_ANSWER");
  expect(calls("chat.update").map((c) => c["text"])).toEqual(["Q", "Q (answered: A)"]);
});

test("an unconfirmed copy never deletes or reposts the already published app ask", async () => {
  config = { slackCopy: true };
  const result = await run(ask, { ...token, DORI_TEST_POST_500: "1" });
  expect(result.out).toBe("ASKED a 7\n");
  expect(result.err).toContain("Slack copy unconfirmed");
  expect(stored().posted).toEqual(place);
  expect(await run([...answer, "--choice", "A"])).toEqual(ok("ANSWERED a\n"));
  expect((await slackInbound()).out).not.toContain("INBOUND_ANSWER");
  expect(await inbound()).toEqual(ok(`${ready}INBOUND_ANSWER a choice {"choice":"A","via":"app-qa"} app 7\n`));
  expect(await inbound()).toEqual(ok(ready));
  expect((await slackInbound()).out).not.toContain("INBOUND_ANSWER");
  expect(calls("chat.postMessage")).toHaveLength(1);
  expect(calls("chat.update")).toEqual([]);
  expect(await run(["ask", "repair", "a"], token)).toEqual(ok("REPAIRED a 500.1\n"));
  expect(stored()).toMatchObject({ posted: place, settledCopy: { channel: "C1", ts: "500.1" } });
  expect(stored().copyPending).toBeUndefined();
  expect(calls("chat.update")).toMatchObject([{ channel: "C1", ts: "500.1", text: "Q (answered: A)" }]);
  expect(await inbound()).toEqual(ok(ready));
  expect((await slackInbound()).out).not.toContain("INBOUND_ANSWER");
  expect(calls("chat.postMessage")).toHaveLength(1);
});

test.each(["HTTP 500", "timeout"])("repair retries a history miss after %s and restores controls", async (mode) => {
  config = { slackCopy: true };
  const failure = mode === "HTTP 500" ? { DORI_TEST_POST_500: "1" } : { DORI_TEST_HANG: "chat.postMessage" };
  const result = await run(ask, { ...token, ...failure, DORI_ASK_SLACK_TIMEOUT_MS: "300" });
  expect(result.out).toBe("ASKED a 7\n");
  expect(result.err).toContain("dori ask repair a");
  const repair = ["ask", "repair", "a"];
  expect((await run(repair)).code).toBe(1);
  const miss = await run(repair, { ...token, DORI_TEST_HISTORY_UNRELATED: "1" });
  expect(stored()).toMatchObject({ posted: place, copyPending: "unconfirmed" });
  expect(miss).toMatchObject({ code: 1, out: "" });
  expect(miss.err).toContain("no Slack copy found yet");
  expect(miss.err).toContain("retry dori ask repair a");
  expect(calls("chat.update")).toEqual([]);
  expect(await run(repair, token)).toEqual(ok("REPAIRED a 500.1\n"));
  expect(calls("auth.test")).toEqual([]);
  const lookup = { channel: "C1", ts: "100.1", include_all_metadata: "true" };
  expect(calls("conversations.replies")).toMatchObject([lookup, lookup]);
  expect(calls("chat.postMessage")).toHaveLength(1);
  expect(calls("chat.update")).toMatchObject([{ channel: "C1", ts: "500.1" }]);
  expect(JSON.stringify(calls("chat.update"))).toContain("dori_ask:a:cancel");
  expect(stored().posted).toEqual({ channel: "C1", ts: "500.1" });
  expect(stored().copyPending).toBeUndefined();
  expect((await run([...answer, "--choice", "A"])).code).toBe(0);
  expect(await inbound()).toEqual(ok(ready));
  expect((await slackInbound()).out).toContain('INBOUND_ANSWER a choice {"choice":"A","via":"app-qa"} C1 500.1');
});

test("failed controls on a recovered open copy retry the recorded place without a new lookup", async () => {
  config = { slackCopy: true };
  expect((await run(ask, { ...token, DORI_TEST_POST_500: "1" })).out).toBe("ASKED a 7\n");
  const repair = ["ask", "repair", "a"];
  expect((await run(repair, { ...token, DORI_TEST_UPDATE_ERROR: "failed" })).code).toBe(1);
  expect(stored()).toMatchObject({ posted: { channel: "C1", ts: "500.1" }, copyPending: "unconfirmed" });
  expect(await run(repair, token)).toEqual(ok("REPAIRED a 500.1\n"));
  expect(stored().copyPending).toBeUndefined();
  expect(calls("conversations.replies")).toHaveLength(1);
});

test("repair and lead cancellation still update a copied ask at its Slack place", async () => {
  config = { slackCopy: true };
  const failed = await run(ask, { ...token, DORI_TEST_UPDATE_ERROR: "message_not_found" });
  expect(failed.err).toContain("dori ask repair a");
  expect(await run(["ask", "repair", "a"], token)).toEqual(ok("REPAIRED a 500.1\n"));
  expect(await run(["ask", "cancel", "a"], token)).toEqual(ok("CANCELLED a\n"));
  expect(calls("chat.postMessage")).toHaveLength(1);
  expect(calls("chat.update").map((c) => c["text"])).toEqual(["Q", "Q", "Q (cancelled)"]);
});

test("invalid app destinations and hub refusals reserve nothing", async () => {
  for (const value of ["0", "7.1", "1e2", "9007199254740992"])
    expect((await run(ask.with(3, value))).err).toContain("--thread must be a conversation id");
  expect((await run([...ask, "--to", "C1"])).err).toContain("not --to");
  expect(requests).toEqual([]);
  expect((await run(ask.with(3, "8"))).err).toContain("HTTP 404 not-found");
  config = { slackCopy: "false" };
  expect((await run(ask)).err).toContain("invalid config");
  expect(existsSync(file("asks/a.json"))).toBe(false);
});

test("the lead client rejects malformed conversations before they can route a copy", async () => {
  const hub = new AppHub(file("hub.sock"));
  expect(await hub.conversation(7)).toEqual(thread);
  await expect(hub.conversation(0)).rejects.toThrow("invalid conversation");
  expect(await hub.config()).toEqual({ slackCopy: false });
  for (const patch of [
    { id: 8 },
    { project: "other" },
    { slack: undefined },
    { slack: { ...slack, channel: 1 } },
    { slack: { ...slack, channel: " " } },
    { slack: { ...slack, channel: "app" } },
    { slack: { ...slack, rootTs: 42 } },
    { slack: { ...slack, rootTs: "" } },
  ]) {
    conversation = { ...thread, ...patch };
    await expect(hub.conversation(7)).rejects.toThrow("invalid conversation");
  }
});
