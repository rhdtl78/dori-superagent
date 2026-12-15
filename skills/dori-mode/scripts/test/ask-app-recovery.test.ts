import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { AskStore } from "../src/messenger/slack-ask.ts";
import { relayAnswersElsewhere } from "../src/messenger/slack-ask-elsewhere.ts";
import { realClock } from "../src/run.ts";
import { askCli, collect } from "./ask-cli-harness.ts";

const { dori, calls, file } = askCli();
const ask = ["ask", "app", "--thread", "7", "--id", "a", "--kind", "text", "--question", "Q"];
const answer = ["ask", "answer", "a", "--via", "app-qa"];
const inbound = ["inbound", "app"];
const slack = ["inbound", "slack"];
const ready = "INBOUND_READY app\n";
const line = 'INBOUND_ANSWER a text {"text":"A","via":"app-qa"}';
const local = { channel: "app", ts: "7" };
const copy = { channel: "C1", ts: "500.1" };
const noToken = { DORI_SLACK_TOKEN: "" };
let destination: { channel: string; rootTs: string } | null;
let server: Bun.Server<undefined>;
let store: AskStore;

beforeEach(() => {
  store = new AskStore(file("."));
  destination = { channel: "C1", rootTs: "100.1" };
  server = Bun.serve({
    unix: file("hub.sock"),
    fetch(req) {
      switch (new URL(req.url).pathname) {
        case "/lead/conversations/7":
          return Response.json({ id: 7, project: "-", slack: destination });
        case "/lead/config":
          return Response.json({ slackCopy: true });
        case "/lead/inbound":
          return Response.json({ messages: [] });
        default:
          return Response.json({ error: "not-found" }, { status: 404 });
      }
    },
  });
});
afterEach(async () => {
  await server.stop(true);
});

const start = (args: string[], env?: Record<string, string>) =>
  dori(args, { DORI_APP_HUB_SOCKET: file("hub.sock"), ...env });
const run = async (args: string[], env?: Record<string, string>) => {
  const proc = start(args, env);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
};
const held = async () => {
  const proc = start(ask, { DORI_TEST_HOLD_POST: "1" });
  await collect(proc.stderr).until(/^STUB_POST_ACCEPTED$/);
  return proc;
};
const marker = () => existsSync(file("asks/a.relayed"));

test("a held copy accepts the app answer but neither watcher can claim it until Slack confirms", async () => {
  const proc = await held();
  expect(store.read("a")?.posted).toEqual(local);
  expect((await run([...answer, "--text", "A"])).code).toBe(0);
  expect((await run(inbound)).out).toBe(ready);
  expect((await run(slack)).out).not.toContain(line);
  expect(marker()).toBe(false);
  await proc.stdin.end();
  expect(await new Response(proc.stdout).text()).toBe("ASKED a 500.1\n");
  expect(await proc.exited).toBe(0);
  expect(store.read("a")?.posted).toEqual(copy);
  expect((await run(inbound)).out).toBe(ready);
  expect((await run(slack)).out).toContain(`${line} C1 500.1\n`);
  expect((await run(slack)).out).not.toContain(line);
  expect(calls("chat.update")[0]?.["text"]).toBe("Q (answered: A)");
});

test("repair recovers an accepted copy after the poster dies and renders a pending owner cancellation", async () => {
  const proc = await held();
  proc.kill(9);
  await proc.exited;
  expect((await run([...answer, "--cancel"])).code).toBe(0);
  const repair = await run(["ask", "repair", "a"], { DORI_TEST_HISTORY_PAGED: "1" });
  expect(repair).toEqual({ code: 0, out: "REPAIRED a 500.1\n", err: "" });
  expect(calls("auth.test")).toEqual([]);
  expect(calls("conversations.replies").map((p) => p["cursor"])).toEqual([undefined, "p2"]);
  expect(calls("chat.postMessage")).toHaveLength(1);
  expect(calls("chat.update")).toMatchObject([{ ...copy, text: "Q (오너가 답하지 않기로 함)" }]);
  expect((await run(inbound)).out).toBe(ready);
  expect((await run(slack)).out).toContain('INBOUND_CANCELLED a C1 500.1 {"by":"owner","via":"app-qa"}');
});

test("repair never adopts an unrelated message with the same text", async () => {
  const proc = await held();
  proc.kill(9);
  await proc.exited;
  const repaired = await run(["ask", "repair", "a"], { DORI_TEST_HISTORY_UNRELATED: "1" });
  expect(repaired.err).toContain("no Slack copy found");
  expect(repaired).toMatchObject({ code: 1, out: "" });
  expect(store.read("a")?.copyPending).toBe("unconfirmed");
  expect(calls("auth.test")).toEqual([]);
  expect(calls("chat.update")).toEqual([]);
  expect((await run([...answer, "--text", "A"])).code).toBe(0);
  expect((await run(inbound)).out).toBe(`${ready}${line} app 7\n`);
  const repair = ["ask", "repair", "a"];
  expect((await run(repair, { DORI_TEST_UPDATE_ERROR: "failed" })).code).toBe(1);
  expect(store.read("a")).toMatchObject({ posted: local, settledCopy: copy, copyPending: "unconfirmed" });
  expect((await run(repair)).out).toBe("REPAIRED a 500.1\n");
  expect(store.read("a")?.copyPending).toBeUndefined();
  expect(calls("conversations.replies")).toHaveLength(2);
  expect(calls("chat.update").at(-1)).toMatchObject({ ...copy, text: "Q (answered: A)" });
});

test("a rejected app stdout write leaves no receipt and a healthy restart delivers once", async () => {
  destination = null;
  expect((await run(ask)).code).toBe(0);
  expect((await run([...answer, "--text", "A"])).code).toBe(0);
  const broken = relayAnswersElsewhere({
    store,
    clock: realClock,
    print: async () => {
      throw new Error("broken stdout");
    },
  });
  await expect(broken()).rejects.toThrow("broken stdout");
  expect(marker()).toBe(false);
  expect((await run(inbound)).out).toBe(`${ready}${line} app 7\n`);
  expect(marker()).toBe(true);
  expect((await run(inbound)).out).toBe(ready);
});

test("concurrent stale app reads recheck delivery after taking the writer lock", async () => {
  destination = null;
  expect((await run(ask)).code).toBe(0);
  expect((await run([...answer, "--text", "A"])).code).toBe(0);
  const lines: string[] = [];
  store.unrelayed = () => ["a"];
  const relay = relayAnswersElsewhere({
    store,
    clock: realClock,
    print: async (value) => {
      lines.push(value);
    },
  });
  await Promise.all([relay(), relay()]);
  expect(lines).toEqual([`${line} app 7`]);
});

const killWriter = async (afterWrite: boolean) => {
  const script = `
    import { AskStore } from "./src/messenger/slack-ask.ts";
    import { relayAnswersElsewhere } from "./src/messenger/slack-ask-elsewhere.ts";
    import { realClock } from "./src/run.ts";
    await relayAnswersElsewhere({
      store: new AskStore(process.argv[1]),
      clock: realClock,
      print: async (line) => {
        if (${afterWrite}) await Bun.write(Bun.stdout, line + "\\n");
        console.error("CLAIMED");
        await Bun.stdin.text();
      },
    })();
  `;
  const proc = Bun.spawn([process.execPath, "-e", script, file(".")], {
    cwd: `${import.meta.dir}/..`,
    env: process.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await collect(proc.stderr).until(/^CLAIMED$/);
  } finally {
    proc.kill(9);
    await proc.exited;
  }
  return new Response(proc.stdout).text();
};

test("a writer killed before stdout releases its claim for a healthy app inbound", async () => {
  destination = null;
  expect((await run(ask)).code).toBe(0);
  expect((await run([...answer, "--text", "A"])).code).toBe(0);
  expect(await killWriter(false)).toBe("");
  expect(marker()).toBe(false);
  expect((await run(inbound)).out).toBe(`${ready}${line} app 7\n`);
  expect((await run(inbound)).out).toBe(ready);
});

test("a printed but unrecorded app cancellation replays once on restart even across late Slack repair", async () => {
  expect((await run(ask, { DORI_TEST_POST_500: "1" })).out).toBe("ASKED a 7\n");
  expect((await run([...answer, "--cancel"])).code).toBe(0);
  const settled = store.outcome("a");
  const printed = await killWriter(true);
  expect(printed).toBe('INBOUND_CANCELLED a app 7 {"by":"owner","via":"app-qa"}\n');
  expect(marker()).toBe(false);
  const repair = await run(["ask", "repair", "a"]);
  expect((await run(inbound)).out).toBe(ready + printed);
  expect(marker()).toBe(true);
  expect((await run(inbound)).out).toBe(ready);
  expect((await run(slack)).out).not.toContain("INBOUND_CANCELLED");
  expect(store.outcome("a")).toEqual(settled);
  expect(repair.out).toBe("REPAIRED a 500.1\n");
  expect(store.read("a")?.settledCopy).toEqual(copy);
  expect(calls("chat.update")).toMatchObject([{ ...copy, text: "Q (오너가 답하지 않기로 함)" }]);
});

test("malformed Slack destinations are refused before reservation or posting", async () => {
  for (destination of [
    { channel: "banana", rootTs: "100.1" },
    { channel: "C1", rootTs: "not-a-timestamp" },
  ]) {
    const result = await run(ask);
    expect(result.code).toBe(1);
    expect(result.err).toContain("invalid conversation");
    expect(store.read("a")).toBeUndefined();
    expect(calls("chat.postMessage")).toEqual([]);
  }
});

test("a missing timestamp or wrong Slack channel never replaces the app place", async () => {
  for (const [id, receipt] of [
    ["a", { ok: true, channel: "C1" }],
    ["b", { ok: true, channel: "C2", ts: "500.1" }],
  ] as const) {
    const result = await run(ask.with(5, id), { DORI_TEST_POST_RECEIPT: JSON.stringify(receipt) });
    expect(result.out).toBe(`ASKED ${id} 7\n`);
    expect(result.err).toContain("invalid Slack copy receipt");
    expect(store.read(id)?.posted).toEqual(local);
    expect((await run([...answer.with(2, id), "--text", "A"])).code).toBe(0);
    expect((await run(inbound)).out).toBe(`${ready}${line.replace(" a ", ` ${id} `)} app 7\n`);
  }
  expect(calls("chat.update")).toEqual([]);
});

test("missing optional Slack credentials warn but publish a working app ask", async () => {
  const result = await run(ask, noToken);
  expect(result.code).toBe(0);
  expect(result.out).toBe("ASKED a 7\n");
  expect(result.err).toContain("Slack copy unconfirmed");
  expect(result.err).toContain("DORI_SLACK_TOKEN is not set");
  expect(store.read("a")?.copyPending).toBeUndefined();
  expect((await run(["ask", "repair", "a"], noToken)).out).toBe("REPAIRED a 7\n");
  expect(store.read("a")?.posted).toEqual(local);
  expect((await run([...answer, "--text", "A"], noToken)).code).toBe(0);
  expect((await run(inbound, noToken)).out).toBe(`${ready}${line} app 7\n`);
  expect(existsSync(file("fetch.jsonl"))).toBe(false);
});
