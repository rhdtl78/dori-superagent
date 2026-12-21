import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { ASK, askCli, collect } from "./ask-cli-harness.ts";

// #52: `dori ask answer --other` carries the owner's own words for an ask that allows them, in the form the hub stores
// (dori-app #180): the words are the `choice`, or the last of `choices`, flagged `other: true`.
const { dori, file } = askCli();
const CHOICE = ["ask", "slack", "--to", "D1", "--kind", "choice", "--question", "Which branch?", "--id", "c1"];
const OPTIONS = ["--option", "main", "--option", "dev"];
const answer = (id: string, ...flags: string[]) => dori(["ask", "answer", id, "--via", "app-qa", ...flags]);
const outcome = (id: string) => JSON.parse(readFileSync(file(`asks/${id}.outcome.json`), "utf8")) as unknown;
const refused = async (proc: ReturnType<typeof dori>, message: string) => {
  expect(await proc.exited).toBe(1);
  expect(await new Response(proc.stderr).text()).toBe(`${message}\n`);
};
// A multi ask that allows other is one the hub's MCP made (`ask slack|app --allow-other` is for choice only).
const mcpMulti = (id: string) => {
  mkdirSync(file("asks"), { recursive: true });
  const record = { id, kind: "multi", question: "Which fixes?", options: ["H1", "H2", "H3"], allowOther: true };
  const place = { source: "mcp", app: { threadId: 7 }, posted: { channel: "app", ts: "7" } };
  writeFileSync(file(`asks/${id}.json`), JSON.stringify({ ...record, ...place, askedAt: "2026-12-21T10:00:00.000Z" }));
};

test("a choice ask that allows other takes --other alone and trimmed; --wait prints it flagged other", async () => {
  const ask = dori([...CHOICE, ...OPTIONS, "--allow-other", "--wait", "--timeout", "30"]);
  const printed = collect(ask.stdout);
  await printed.until(/^ASKED c1 500\.1$/);
  await refused(
    answer("c1", "--choice", "main", "--other", "hotfix"),
    "a choice ask takes --choice or --other, not both",
  );
  await refused(answer("c1", "--other", "   "), "--other is empty");
  await refused(answer("c1", "--other", "x".repeat(8001)), "--other is longer than 8000 characters");
  await refused(answer("c1", "--cancel", "--other", "hotfix"), "--cancel takes no answer");
  expect(existsSync(file("asks/c1.outcome.json"))).toBe(false);
  const given = answer("c1", "--other", "  hotfix  ");
  expect(await new Response(given.stdout).text()).toBe("ANSWERED c1\n");
  expect(await given.exited).toBe(0);
  expect(await ask.exited).toBe(0);
  expect(await printed.all()).toBe('ASKED c1 500.1\n{"choice":"hotfix","other":true}\n');
  expect(outcome("c1")).toMatchObject({ answer: { choice: "hotfix", other: true }, via: "app-qa", user: "app-qa" });
});

test("an ask that cannot take other refuses --other by name, never echoing the words, and settles nothing", async () => {
  expect(await dori([...CHOICE, ...OPTIONS]).exited).toBe(0);
  await refused(answer("c1", "--other", "xoxb-secret"), "ask c1 does not take --other");
  expect(await dori(ASK).exited).toBe(0);
  await refused(answer("d1", "--other", "xoxb-secret"), "--other answers a choice or multi ask only");
  expect(existsSync(file("asks/c1.outcome.json")) || existsSync(file("asks/d1.outcome.json"))).toBe(false);
});

test("a multi ask that allows other takes --other beside --choice or alone: options in order, the words last", async () => {
  mcpMulti("m1");
  mcpMulti("m2");
  await refused(answer("m1", "--choice", "H1", "--choice", "H1", "--other", "x"), "--choice values must differ");
  await refused(answer("m1", "--choice", "H9", "--other", "x"), "every --choice must be one of the ask's options");
  const both = answer("m1", "--choice", "H3", "--choice", "H1", "--other", " the H4 fix too ");
  expect(await new Response(both.stdout).text()).toBe("ANSWERED m1\n");
  expect(outcome("m1")).toMatchObject({ answer: { choices: ["H1", "H3", "the H4 fix too"], other: true } });
  expect(await answer("m2", "--other", "none of them").exited).toBe(0);
  expect(outcome("m2")).toMatchObject({ answer: { choices: ["none of them"], other: true }, via: "app-qa" });
});
