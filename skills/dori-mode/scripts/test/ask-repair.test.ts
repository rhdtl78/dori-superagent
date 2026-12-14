import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ASK, askCli } from "./ask-cli-harness.ts";

// A Slack that took the question but never answered left `dori ask` hanging with no recorded place: no buttons, and a
// kiosk answer refused as "still being posted". Every call now ends in time, and `dori ask repair` finishes the ask.
const { dori, calls, file } = askCli();
const HANG = (methods: string) => ({ DORI_TEST_HANG: methods, DORI_ASK_SLACK_TIMEOUT_MS: "300" });
const run = async (args: string[], env: Record<string, string> = {}) => {
  const proc = dori(args, env);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
};
const stored = () => JSON.parse(readFileSync(file("asks/d1.json"), "utf8")) as Record<string, unknown>;

test("a post Slack took but never answered ends in time and points to repair, which finds it by its id and adds the controls", async () => {
  const hung = await run(ASK, HANG("chat.postMessage"));
  expect(hung.code).toBe(1);
  expect(hung.err).toContain("dori ask repair d1");
  expect(stored()["posted"]).toBeUndefined();
  expect(calls("chat.postMessage")[0]).toMatchObject({
    metadata: { event_type: "dori_ask", event_payload: { ask_id: "d1" } },
  });
  expect(await run(["ask", "repair", "d1"])).toEqual({ out: "REPAIRED d1 500.1\n", err: "", code: 0 });
  expect(stored()["posted"]).toEqual({ channel: "D1", ts: "500.1" });
  expect(JSON.stringify(calls("chat.update")[0]?.["blocks"])).toContain('"action_id":"dori_ask:d1:deny"');
});

test("controls that never come leave the ask posted and answerable from another surface", async () => {
  const hung = await run(ASK, HANG("chat.update"));
  expect(hung.code).toBe(1);
  expect(hung.err).toContain("posted without its controls");
  expect(stored()["posted"]).toEqual({ channel: "D1", ts: "500.1" });
  expect((await run(["ask", "answer", "d1", "--decision", "approve", "--via", "kiosk"])).out).toBe("ANSWERED d1\n");
});

test("repair of a question Slack never got says so and posts nothing", async () => {
  const refused = await run(ASK, HANG("chat.postMessage"));
  expect(refused.code).toBe(1);
  const before = calls("chat.postMessage").length;
  const log = file("fetch.jsonl");
  const lines = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => !l.includes('"chat.postMessage"'));
  await Bun.write(log, lines.join("\n"));
  const repair = await run(["ask", "repair", "d1"]);
  expect([repair.code, repair.err.trim()]).toEqual([
    1,
    "ask d1 is not in Slack: nothing was posted; ask again with another --id",
  ]);
  expect(calls("chat.postMessage").length).toBeLessThan(before);
  expect(calls("chat.update")).toEqual([]);
});
