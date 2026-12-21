import { expect, test } from "bun:test";

import {
  answerSummary,
  askMessage,
  askProblem,
  parseAskActionId,
  settledMessage,
} from "../src/messenger/slack-ask-blocks.ts";
import type { AskSpec } from "../src/messenger/slack-ask-types.ts";

// #8: each question kind the omo TUI asks becomes Slack controls whose ids carry the ask id.
const spec = (fields: Partial<AskSpec> = {}): AskSpec => ({
  id: "a1",
  kind: "choice",
  question: "Which branch?",
  options: ["main", "dev"],
  allowOther: false,
  ...fields,
});
type Block = { type: string; block_id?: string; optional?: boolean; elements?: Element[]; element?: Element };
type Element = { type: string; action_id?: string; style?: string; options?: unknown[]; text?: { text: string } };
const blocks = (s: AskSpec) => askMessage(s).blocks as Block[];
const controls = (s: AskSpec) =>
  blocks(s).flatMap((b) =>
    [...(b.elements ?? []), ...(b.element ? [b.element] : [])].map((e) => [e.type, e.action_id]),
  );

test("a choice of up to 10 is a radio list with Submit, more is one static_select; the question leads", () => {
  const few = blocks(spec());
  expect(few[0]).toMatchObject({ type: "section", text: { type: "mrkdwn", text: "Which branch?" } });
  expect(controls(spec())).toEqual([
    ["radio_buttons", "dori_ask:a1:choices"],
    ["button", "dori_ask:a1:submit"],
    ["button", "dori_ask:a1:cancel"],
  ]);
  const eleven = spec({ options: Array.from({ length: 11 }, (_, i) => `o${i}`) });
  expect(controls(eleven)).toEqual([
    ["static_select", "dori_ask:a1:select"],
    ["button", "dori_ask:a1:cancel"],
  ]);
  expect((blocks(eleven)[1]?.elements?.[0]?.options ?? []).length).toBe(11);
});

test("--allow-other adds an optional text input and a Send other button under the choices", () => {
  expect(controls(spec({ allowOther: true }))).toEqual([
    ["radio_buttons", "dori_ask:a1:choices"],
    ["button", "dori_ask:a1:submit"],
    ["button", "dori_ask:a1:cancel"],
    ["plain_text_input", "dori_ask:a1:other"],
    ["button", "dori_ask:a1:other"],
  ]);
  expect(blocks(spec({ allowOther: true }))[3]).toMatchObject({ type: "input", optional: true });
});

test("multi is checkboxes plus Submit, text an input plus Submit, approve Approve and Deny with an optional reason", () => {
  expect(controls(spec({ kind: "multi", options: ["x", "y", "z"] }))).toEqual([
    ["checkboxes", "dori_ask:a1:checks"],
    ["button", "dori_ask:a1:submit"],
    ["button", "dori_ask:a1:cancel"],
  ]);
  expect(controls(spec({ kind: "text", options: [] }))).toEqual([
    ["plain_text_input", "dori_ask:a1:text"],
    ["button", "dori_ask:a1:submit"],
    ["button", "dori_ask:a1:cancel"],
  ]);
  const approve = blocks(spec({ kind: "approve", options: [] }));
  expect(approve[1]).toMatchObject({ type: "input", optional: true, block_id: "dori_ask:a1:reason" });
  expect(approve[2]?.elements?.map((e) => [e.action_id, e.style])).toEqual([
    ["dori_ask:a1:approve", "primary"],
    ["dori_ask:a1:deny", "danger"],
    ["dori_ask:a1:cancel", undefined],
  ]);
});

// #19: every kind offers the owner a cancel button that Slack confirms before sending, and an owner's cancel reads as his.
test("every kind has one confirmed cancel button; the owner's cancel is shown as his, the lead's as before", () => {
  for (const kind of ["choice", "multi", "text", "approve"] as const) {
    const s = spec({ kind, options: kind === "text" || kind === "approve" ? [] : ["x", "y"] });
    const cancels = blocks(s).flatMap((b) => (b.elements ?? []).filter((e) => e.action_id === "dori_ask:a1:cancel"));
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({ text: { text: "취소(답 안 함)" }, confirm: { confirm: { text: "답 안 함" } } });
  }
  const at = "2026-12-11T08:00:00.000Z";
  const owner = settledMessage(spec(), { cancelled: true, by: "owner", user: "U_OWNER", at });
  expect(owner.text).toBe("Which branch? (오너가 답하지 않기로 함)");
  expect(JSON.stringify(owner.blocks)).toContain("<@U_OWNER> · <!date^");
  expect(JSON.stringify(owner.blocks)).not.toContain("dori_ask:a1:cancel");
  const device = settledMessage(spec(), { cancelled: true, by: "owner", via: "toss-front", at });
  expect(JSON.stringify(device.blocks)).toContain("toss-front에서 취소");
  expect(settledMessage(spec(), { cancelled: true, by: "lead", at }).text).toBe("Which branch? (cancelled)");
});

test("a question Slack cannot show, or one whose options do not fit its kind, is refused before posting", () => {
  expect(askProblem(spec())).toBeUndefined();
  expect(askProblem(spec({ kind: "multi", options: ["only"] }))).toBeUndefined();
  for (const bad of [
    spec({ id: "a:1" }),
    spec({ question: "  " }),
    spec({ options: ["one"] }),
    spec({ options: ["same", "same"] }),
    spec({ options: ["ok", "x".repeat(76)] }),
    spec({ kind: "multi", options: Array.from({ length: 11 }, (_, i) => `o${i}`) }),
    spec({ kind: "text" }),
    spec({ kind: "approve", options: [], allowOther: true }),
  ])
    expect(askProblem(bad)).toBeString();
});

// #52: the owner's own words read as his, never as one more option he picked.
test("the owner's own words show as Other after the options he picked, in the answered message too", () => {
  expect(answerSummary({ choice: "hotfix", other: true })).toBe("Other: hotfix");
  expect(answerSummary({ choices: ["H1", "H3", "H4, too"], other: true })).toBe("H1, H3, Other: H4, too");
  expect(answerSummary({ choices: ["none of them"], other: true })).toBe("Other: none of them");
  expect(answerSummary({ choices: ["H1", "H3"] })).toBe("H1, H3");
  const multi = spec({ kind: "multi", question: "Which fixes?", options: ["H1", "H2", "H3"] });
  const at = "2026-12-21T10:00:00.000Z";
  const msg = settledMessage(multi, {
    answer: { choices: ["H1", "<!here>"], other: true },
    user: "app-qa",
    via: "app-qa",
    at,
  });
  expect(msg.text).toBe("Which fixes? (answered: H1, Other: <!here>)");
  expect((msg.blocks as Block[])[1]).toMatchObject({ text: { text: "*Answered:* H1, Other: &lt;!here&gt;" } });
});

test("only a dori_ask action id with a safe ask id maps back to an ask", () => {
  expect(parseAskActionId("dori_ask:a1:choice:3")).toEqual({ id: "a1", part: "choice:3" });
  for (const other of ["dori_ask:a1", "other:a1:submit", "dori_ask:../x:submit", "dori_ask::submit"])
    expect(parseAskActionId(other)).toBeUndefined();
});

test("the answered message keeps the question, drops every control and shows the answer literally with who and when", () => {
  const at = "2026-12-09T08:00:00.000Z";
  const msg = settledMessage(spec(), { answer: { text: "<!channel> & go" }, user: "U_OWNER", at });
  const shown = msg.blocks as Block[];
  expect(shown.map((b) => b.type)).toEqual(["section", "section", "context"]);
  expect(JSON.stringify(shown)).not.toContain("dori_ask:a1:choice");
  expect(shown[1]).toMatchObject({ text: { text: "*Answered:* &lt;!channel&gt; &amp; go" } });
  expect(JSON.stringify(shown[2])).toContain(`<@U_OWNER> · <!date^${Date.parse(at) / 1000}^`);
  const approve = { decision: "deny" as const, reason: "too risky" };
  expect(settledMessage(spec(), { answer: approve, user: "U_OWNER", at }).text).toBe(
    "Which branch? (answered: Denied: too risky)",
  );
  expect(settledMessage(spec(), { cancelled: true, at }).text).toBe("Which branch? (cancelled)");
});
