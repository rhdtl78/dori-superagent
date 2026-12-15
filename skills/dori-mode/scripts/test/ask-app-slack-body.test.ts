import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { askCli, collect } from "./ask-cli-harness.ts";

const { dori, calls, file } = askCli();
const options = ["--option", "A", "--option", "B"];
const ask = ["ask", "app", "--thread", "7", "--id", "a", "--kind", "choice", "--question", "Q", ...options];
const token = { DORI_SLACK_TOKEN: "xoxb-test" };
let server: Bun.Server<undefined>;

beforeEach(() => {
  server = Bun.serve({
    unix: file("hub.sock"),
    fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      if (route === "GET /lead/conversations/7")
        return Response.json({ id: 7, project: "p8", slack: { channel: "C1", rootTs: "100.1" } });
      if (route === "GET /lead/config") return Response.json({ slackCopy: true });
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
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
};
const slackCalls = () => [...calls("chat.postMessage"), ...calls("chat.update")];

test("copy on: every Slack message of the ask, from its post to its settlement and repair, carries --slack-body and never --body", async () => {
  const waiting = start([...ask, "--body", "app context", "--slack-body", "slack context", "--wait"], token);
  const out = collect(waiting.stdout);
  await out.until(/^ASKED a 500\.1$/);
  expect(JSON.parse(readFileSync(file("asks/a.json"), "utf8"))).toMatchObject({
    body: "app context",
    slackBody: "slack context",
  });
  expect(await run(["ask", "answer", "a", "--via", "app-qa", "--choice", "A"])).toMatchObject({ code: 0 });
  expect(await waiting.exited).toBe(0);
  expect(await run(["inbound", "slack"], token)).toMatchObject({ code: 0 });
  expect(await run(["ask", "repair", "a"], token)).toMatchObject({ code: 0 });
  expect(calls("chat.postMessage")).toHaveLength(1);
  expect(calls("chat.update").length).toBeGreaterThanOrEqual(3);
  for (const call of slackCalls()) {
    expect(JSON.stringify(call)).toContain("slack context");
    expect(JSON.stringify(call)).not.toContain("app context");
  }
});

test("--slack-body is refused for ask slack, when empty and with $(, before anything is reserved or posted", async () => {
  const slackAsk = [
    "ask",
    "slack",
    "--to",
    "C1",
    "--kind",
    "text",
    "--question",
    "Q",
    "--id",
    "s1",
    "--slack-body",
    "x",
  ];
  expect((await run(slackAsk, token)).err).toContain("--slack-body is for ask app");
  expect((await run([...ask, "--slack-body", ""], token)).err).toContain("--slack-body is empty");
  expect((await run([...ask, "--slack-body", "x $(pwd)"], token)).code).not.toBe(0);
  expect(existsSync(file("asks/s1.json"))).toBe(false);
  expect(existsSync(file("asks/a.json"))).toBe(false);
  expect(calls("chat.postMessage")).toEqual([]);
});

test("an app body longer than Slack's block limit is accepted when --slack-body words the Slack copy, and refused otherwise", async () => {
  const long = Array.from({ length: 41 }, (_, i) => `paragraph ${i}`).join("\n\n");
  expect((await run([...ask, "--body", long])).err).toContain("the most is");
  expect(await run([...ask, "--body", long, "--slack-body", "short"])).toMatchObject({ code: 0 });
  expect(JSON.parse(readFileSync(file("asks/a.json"), "utf8"))).toMatchObject({ body: long, slackBody: "short" });
});
