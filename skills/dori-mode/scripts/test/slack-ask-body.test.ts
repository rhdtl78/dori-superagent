import { expect, test } from "bun:test";

import { askMessage, askPlaceholder, askProblem, settledMessage } from "../src/messenger/slack-ask-blocks.ts";
import type { AskSpec } from "../src/messenger/slack-ask-types.ts";

// #15: an ask carries its context above the controls, a note and a recommended marker per option.
const spec = (fields: Partial<AskSpec> = {}): AskSpec => ({
  id: "a1",
  kind: "choice",
  question: "Apply the change?",
  options: ["Apply", "Wait"],
  allowOther: false,
  ...fields,
});
type Opt = { text: { text: string }; description?: { text: string } };
type Block = { type: string; text?: { text: string }; element?: { type: string; options?: Opt[] }; elements?: Block[] };
type Selector = Block & { options?: Opt[] };
const blocks = (s: AskSpec) => askMessage(s).blocks as Block[];
const shown = (s: AskSpec) => blocks(s).map((b) => b.text?.text ?? b.type);

test("a body sits between the bold question and the controls, one block per paragraph", () => {
  const withBody = spec({ body: "Scope: 3 files\n\n- risk: low\n- rollback: revert" });
  expect(shown(withBody)).toEqual([
    "*Apply the change?*",
    "Scope: 3 files",
    "• risk: low\n• rollback: revert",
    "input",
    "actions",
  ]);
  expect(askMessage(withBody).text).toBe("Apply the change?");
  expect((askPlaceholder(withBody).blocks as Block[]).length).toBe(3);
  expect(shown(spec())).toEqual(["Apply the change?", "input", "actions"]);
});

test("radio buttons and checkboxes show each option's text with the recommended marker and its note as description", () => {
  const radio = spec({ notes: ["merge now", ""], recommend: 0 });
  const choices = blocks(radio)[1]?.element;
  expect(choices?.type).toBe("radio_buttons");
  expect(choices?.options?.map((o) => [o.text.text, o.description?.text])).toEqual([
    ["Apply (recommended)", "merge now"],
    ["Wait", undefined],
  ]);
  const multi = spec({ kind: "multi", options: ["a", "b"], notes: ["first", ""], recommend: 1 });
  expect(blocks(multi)[1]?.element?.options?.map((o) => [o.text.text, o.description?.text])).toEqual([
    ["a", "first"],
    ["b (recommended)", undefined],
  ]);
  const long = spec({
    options: Array.from({ length: 11 }, (_, i) => `o${i}`),
    notes: ["", "", "", "", "", "", "", "", "", "", "why"],
    recommend: 10,
  });
  const menu = blocks(long)[1]?.elements?.[0] as Selector;
  expect(menu.options?.at(-1)).toMatchObject({ text: { text: "o10 (recommended)" }, description: { text: "why" } });
});

test("text that Slack would cut, a --recommend out of range, a body or question that cannot be shown are refused", () => {
  expect(askProblem(spec({ options: ["x".repeat(75), "y"], notes: ["n".repeat(75), ""] }))).toBeUndefined();
  expect(askProblem(spec({ question: "x".repeat(3_000) }))).toBeUndefined();
  expect(askProblem(spec({ body: "context", question: "x".repeat(2_998) }))).toBeUndefined();
  for (const bad of [
    spec({ notes: ["n".repeat(76), ""] }),
    spec({ options: ["x".repeat(70), "y"], recommend: 0 }),
    spec({ recommend: 2 }),
    spec({ recommend: -1 }),
    spec({ kind: "approve", options: [], recommend: 0 }),
    spec({ body: "  " }),
    spec({ body: "context", question: "x".repeat(2_999) }),
  ])
    expect(askProblem(bad)).toBeString();
});

test("the answered message keeps the question and its context, and drops every control", () => {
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
