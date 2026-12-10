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
  expect(texts("y".repeat(6_000)).map((p) => p.length)).toEqual([2_890, 2_890, 220]);
});

test("bold is not rewritten inside code, a heading keeps one pair of asterisks, a one-line fence converts what follows", () => {
  expect(toMrkdwn("use `x ** 2` and **bold**")).toBe("use `x ** 2` and *bold*");
  expect(toMrkdwn("# **Title**\n## Plain")).toBe("*Title*\n*Plain*");
  expect(toMrkdwn("```code```\n- item")).toBe("```code```\n• item");
});

test("a code fence cut by the section limit is closed and reopened, and a cut never splits an emoji", () => {
  const code = `\`\`\`\n${Array.from({ length: 60 }, (_, i) => `${i} ${"c".repeat(96)}`).join("\n")}\n\`\`\``;
  const cut = texts(code);
  expect(cut.length).toBeGreaterThan(1);
  for (const part of cut) expect(part.split("```").length % 2).toBe(1);
  const emoji = texts("\u{1F600}".repeat(4_000));
  expect(emoji.length).toBeGreaterThan(1);
  for (const part of emoji) expect(part.isWellFormed()).toBe(true);
  expect(emoji.join("")).toBe("\u{1F600}".repeat(4_000));
});

test("an empty body, or one needing more blocks than a message holds, is a problem before posting", () => {
  expect(bodyProblem("  \n\n ")).toBe("the body is empty");
  expect(bodyProblem(Array.from({ length: 41 }, (_, i) => `p${i}`).join("\n\n"))).toContain("41 Slack blocks");
  expect(bodyProblem(Array.from({ length: 40 }, (_, i) => `p${i}`).join("\n\n"))).toBeUndefined();
});
