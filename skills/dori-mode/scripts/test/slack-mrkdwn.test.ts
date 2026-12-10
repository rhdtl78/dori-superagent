import { expect, test } from "bun:test";

import { bodyProblem, mrkdwnBlocks, toMrkdwn } from "../src/messenger/slack-mrkdwn.ts";

// #15: a lead's multi-line text becomes one section block per paragraph, in Slack's dialect.
const texts = (text: string): string[] => (mrkdwnBlocks(text) as { text: { text: string } }[]).map((b) => b.text.text);

test("each blank-line separated paragraph is its own section block, lists stay inside their paragraph", () => {
  expect(texts("First paragraph.\n\nChoices:\n- one\n- two\n\n\nLast.")).toEqual([
    "First paragraph.",
    "Choices:\n• one\n• two",
    "Last.",
  ]);
});

test("markdown bold, headings and bullets are written the way Slack reads them; numbered lists are kept", () => {
  expect(toMrkdwn("# Plan\n**Scope**: 3 files\n* a\n  - nested\n1. first\r\n2. second")).toBe(
    "*Plan*\n*Scope*: 3 files\n• a\n  • nested\n1. first\n2. second",
  );
});

test("a code fence is kept verbatim, blank lines included, and is never split into paragraphs", () => {
  const fenced = "Run:\n```\n- not a bullet\n**not bold**\n\nsecond line\n```\nDone.";
  expect(texts(fenced)).toEqual([fenced]);
});

test("a paragraph over the section limit is cut at line ends, a single long line at the limit", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `${String(i).padStart(2, "0")} ${"x".repeat(97)}`).join("\n");
  const cut = texts(lines);
  expect(cut.length).toBe(2);
  expect(cut.join("\n")).toBe(lines);
  for (const part of cut) expect(part.length).toBeLessThanOrEqual(2_900);
  expect(texts("y".repeat(6_000)).map((p) => p.length)).toEqual([2_900, 2_900, 200]);
});

test("an empty body, or one needing more blocks than a message holds, is a problem before posting", () => {
  expect(bodyProblem("  \n\n ")).toBe("the body is empty");
  expect(bodyProblem(Array.from({ length: 41 }, (_, i) => `p${i}`).join("\n\n"))).toContain("41 Slack blocks");
  expect(bodyProblem(Array.from({ length: 40 }, (_, i) => `p${i}`).join("\n\n"))).toBeUndefined();
});
