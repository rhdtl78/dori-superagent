import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { askCli, collect } from "./ask-cli-harness.ts";

const { dori, calls, file } = askCli();
const options = ["--option", "A", "--option", "B"];
const ask = ["ask", "app", "--thread", "7", "--id", "a", "--kind", "choice", "--question", "Q", ...options];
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
const run = async (args: string[]) => {
  const proc = start(args);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
};

test("copy on: --slack-body is the Slack copy's context while the stored app body stays --body", async () => {
  const waiting = start([...ask, "--body", "app context", "--slack-body", "slack context", "--wait"], {
    DORI_SLACK_TOKEN: "xoxb-test",
  });
  const out = collect(waiting.stdout);
  await out.until(/^ASKED a 500\.1$/);
  expect(JSON.parse(readFileSync(file("asks/a.json"), "utf8"))).toMatchObject({
    body: "app context",
    slackBody: "slack context",
  });
  const slackText = JSON.stringify([...calls("chat.postMessage"), ...calls("chat.update")]);
  expect(slackText).toContain("slack context");
  expect(slackText).not.toContain("app context");
  expect(await run(["ask", "answer", "a", "--via", "app-qa", "--choice", "A"])).toMatchObject({ code: 0 });
  expect(await waiting.exited).toBe(0);
});

test("--slack-body is refused for ask slack and when empty, before anything is reserved or posted", async () => {
  const slackAsk = ["ask", "slack", "--to", "C1", "--kind", "text", "--question", "Q", "--slack-body", "x"];
  expect((await run(slackAsk)).err).toContain("--slack-body is for ask app");
  expect((await run([...ask, "--slack-body", ""])).err).toContain("--slack-body is empty");
  expect(existsSync(file("asks/a.json"))).toBe(false);
  expect(calls("chat.postMessage")).toEqual([]);
});
