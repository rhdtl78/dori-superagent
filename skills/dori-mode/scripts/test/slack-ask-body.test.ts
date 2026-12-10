import { expect, test } from "bun:test";

import {
  type AskSpec,
  askMessage,
  askPlaceholder,
  askProblem,
  settledMessage,
} from "../src/messenger/slack-ask-blocks.ts";

// #15: an ask carries its context above the controls, a note and a recommended marker per option.
const spec = (fields: Partial<AskSpec> = {}): AskSpec => ({
  id: "a1",
  kind: "choice",
  question: "Apply the change?",
  options: ["Apply", "Wait"],
  allowOther: false,
  ...fields,
});
type Block = {
  type: string;
  style?: string;
  text?: { text: string };
  elements?: Block[];
  element?: Block;
  options?: Opt[];
};
type Opt = { text: { text: string }; description?: { text: string } };
const blocks = (s: AskSpec) => askMessage(s).blocks as Block[];
const shown = (s: AskSpec) => blocks(s).map((b) => b.text?.text ?? b.type);

test("a body sits between the bold question and the controls, one block per paragraph", () => {
  const withBody = spec({ body: "Scope: 3 files\n\n- risk: low\n- rollback: revert" });
  expect(shown(withBody)).toEqual([
    "*Apply the change?*",
    "Scope: 3 files",
    "• risk: low\n• rollback: revert",
    "actions",
  ]);
  expect(askMessage(withBody).text).toBe("Apply the change?");
  expect((askPlaceholder(withBody).blocks as Block[]).length).toBe(3);
  expect(shown(spec())).toEqual(["Apply the change?", "actions"]);
});

test("a choice of up to 5 lists its options with notes and the recommended one, which also gets the primary button", () => {
  const noted = spec({ notes: ["merge now", ""], recommend: 0 });
  expect(shown(noted)[1]).toBe("*1. Apply* (recommended)\nmerge now\n\n*2. Wait*");
  const row = blocks(noted)[2]?.elements ?? [];
  expect(row.map((b) => b.style)).toEqual(["primary", undefined]);
  expect(JSON.stringify(row)).not.toContain("recommended");
});

test("checkboxes and a long choice carry the note and marker as Slack option descriptions", () => {
  const multi = spec({ kind: "multi", options: ["a", "b"], notes: ["first", ""], recommend: 1 });
  const checks = (blocks(multi)[1]?.element?.options ?? []) as Opt[];
  expect(checks.map((o) => o.description?.text)).toEqual(["first", "Recommended"]);
  const select = spec({ options: ["a", "b", "c", "d", "e", "f"], notes: ["", "", "", "", "", "why"], recommend: 5 });
  const menu = blocks(select)[1]?.elements?.[0];
  expect(menu?.options?.at(-1)?.description?.text).toBe("Recommended - why");
});

test("notes that do not fit, a --recommend out of range and a body Slack cannot show are refused", () => {
  expect(askProblem(spec({ notes: ["x".repeat(300), ""] }))).toBeUndefined();
  expect(askProblem(spec({ question: "x".repeat(3_000) }))).toBeUndefined();
  expect(askProblem(spec({ body: "context", question: "x".repeat(2_998) }))).toBeUndefined();
  for (const bad of [
    spec({ notes: ["x".repeat(301), ""] }),
    spec({ kind: "multi", options: ["a", "b"], notes: ["x".repeat(76), ""] }),
    spec({ kind: "multi", options: ["a", "b"], notes: ["x".repeat(70), ""], recommend: 0 }),
    spec({ body: "context", question: "x".repeat(2_999) }),
    spec({ recommend: 2 }),
    spec({ recommend: -1 }),
    spec({ kind: "approve", options: [], recommend: 0 }),
    spec({ body: "  " }),
  ])
    expect(askProblem(bad)).toBeString();
});

test("the answered message keeps the question and its context, and drops the option list and controls", () => {
  const at = "2026-12-10T08:00:00.000Z";
  const noted = spec({ body: "Scope: 3 files", notes: ["merge now", ""], recommend: 0 });
  const msg = settledMessage(noted, { answer: { choice: "Apply" }, user: "U_OWNER", at });
  expect((msg.blocks as Block[]).map((b) => b.text?.text ?? b.type)).toEqual([
    "*Apply the change?*",
    "Scope: 3 files",
    "*Answered:* Apply",
    "context",
  ]);
});
