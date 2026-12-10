import { afterEach, beforeEach, expect, test } from "bun:test";

import type { AskRecord, AskSpec } from "../src/messenger/slack-ask-blocks.ts";
import { AskStore, answerSlackAsk, waitForOutcome } from "../src/messenger/slack-ask.ts";
import { fakeClock, withState } from "./fakes.ts";

// #8: an owner's click on an open ask is answered once, printed as INBOUND_ANSWER and shown answered in Slack.
const AT = Date.parse("2026-12-09T08:00:00.000Z");
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const world = (spec: Partial<AskSpec> & Partial<AskRecord> = {}, unposted = false) => {
  const store = new AskStore(state.dir);
  const base: AskRecord = {
    id: "a1",
    kind: "choice",
    question: "Which branch?",
    options: ["main", "dev", "qa"],
    allowOther: false,
    posted: { channel: "D1", ts: "500.1" },
    askedAt: "2026-12-09T07:59:00.000Z",
    ...spec,
  };
  const { posted: _, ...reserved } = base;
  const ask: AskRecord = unposted ? reserved : base;
  store.reserve(ask);
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const lines: string[] = [];
  const notes: string[] = [];
  const handle = answerSlackAsk({
    slack: {
      call: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
    },
    store,
    ownerId: "U_OWNER",
    clock: fakeClock(AT),
    print: (l) => lines.push(l),
    note: (n) => notes.push(n),
  });
  return { store, ask, calls, lines, notes, handle };
};
const click = (actionId: string, fields: object = {}, user = "U_OWNER") => ({
  type: "block_actions",
  user: { id: user },
  container: { type: "message", channel_id: "D1", message_ts: "500.1" },
  actions: [{ action_id: actionId }],
  ...fields,
});
const state_ = (id: string, part: string, value: object) => ({
  state: { values: { [`dori_ask:${id}:${part}`]: { [`dori_ask:${id}:${part}`]: value } } },
});

test("an owner's button settles the ask once: one line, one chat.update to the answered message", async () => {
  const w = world();
  await w.handle(click("dori_ask:a1:choice:1"));
  expect(w.lines).toEqual(['INBOUND_ANSWER a1 choice {"choice":"dev"} D1 500.1']);
  expect(w.store.outcome("a1")).toEqual({ answer: { choice: "dev" }, user: "U_OWNER", at: new Date(AT).toISOString() });
  expect(w.calls.map((c) => [c.method, c.params["channel"], c.params["ts"]])).toEqual([["chat.update", "D1", "500.1"]]);
  const update = JSON.stringify(w.calls[0]?.params["blocks"]);
  expect(update).toContain("*Answered:* dev");
  expect(update).not.toContain("dori_ask:a1:choice:0");
  // A double click or a redelivered envelope finds the outcome and changes nothing.
  await w.handle(click("dori_ask:a1:choice:2"));
  expect(w.lines).toHaveLength(1);
  expect(w.calls).toHaveLength(1);
  expect(w.notes).toEqual(["dori ask: a1 is already settled; click ignored"]);
});

test("anyone but the owner is told on stderr and settles nothing; other apps' actions are not ours", async () => {
  const w = world();
  await w.handle(click("dori_ask:a1:choice:0", {}, "U_GUEST"));
  await w.handle(click("other_app:button"));
  await w.handle({ type: "view_submission" });
  await w.handle("not an object");
  expect(w.notes).toEqual(["dori ask: ignored a click on a1 from U_GUEST: only DORI_SLACK_OWNER_ID answers"]);
  expect(w.store.outcome("a1")).toBeUndefined();
  expect([w.lines, w.calls]).toEqual([[], []]);
});

test("a static_select pick and an other answer map to their choice", async () => {
  const w = world({ allowOther: true });
  await w.handle(
    click("dori_ask:a1:select", { actions: [{ action_id: "dori_ask:a1:select", selected_option: { value: "2" } }] }),
  );
  expect(w.lines).toEqual(['INBOUND_ANSWER a1 choice {"choice":"qa"} D1 500.1']);
  const o = world({ id: "a2", allowOther: true });
  await o.handle(click("dori_ask:a2:other", state_("a2", "other", { value: "  hotfix  " })));
  expect(o.lines).toEqual(['INBOUND_ANSWER a2 choice {"choice":"hotfix","other":true} D1 500.1']);
});

test("a Submit on a choice reads the radio's selected option; none selected gets a hint, not an answer", async () => {
  const w = world({ threadTs: "400.1" });
  await w.handle(click("dori_ask:a1:submit", state_("a1", "choices", { selected_option: null })));
  expect(w.calls.map((c) => [c.method, c.params["text"]])).toEqual([
    ["chat.postEphemeral", "Pick an option and press Submit, or type the other answer and press Send other."],
  ]);
  expect([w.lines, w.store.outcome("a1")]).toEqual([[], undefined]);
  await w.handle(click("dori_ask:a1:submit", state_("a1", "choices", { selected_option: { value: "2" } })));
  expect(w.lines).toEqual(['INBOUND_ANSWER a1 choice {"choice":"qa"} D1 500.1']);
});

test("multi reads the ticked boxes from state.values in option order; none ticked gets a hint, not an answer", async () => {
  const w = world({ kind: "multi", threadTs: "400.1" });
  await w.handle(click("dori_ask:a1:submit", state_("a1", "checks", { selected_options: [] })));
  expect(w.calls).toEqual([
    {
      method: "chat.postEphemeral",
      params: {
        channel: "D1",
        user: "U_OWNER",
        text: "Pick at least one option, then press Submit.",
        thread_ts: "400.1",
      },
    },
  ]);
  expect([w.lines, w.store.outcome("a1")]).toEqual([[], undefined]);
  const ticked = { selected_options: [{ value: "2" }, { value: "0" }] };
  await w.handle(click("dori_ask:a1:submit", state_("a1", "checks", ticked)));
  expect(w.lines).toEqual(['INBOUND_ANSWER a1 multi {"choices":["main","qa"]} D1 500.1']);
});

test("text reads its input from state.values and a blank one gets a hint", async () => {
  const w = world({ kind: "text", options: [] });
  await w.handle(click("dori_ask:a1:submit", state_("a1", "text", { value: "   " })));
  expect(w.calls.map((c) => c.method)).toEqual(["chat.postEphemeral"]);
  await w.handle(click("dori_ask:a1:submit", state_("a1", "text", { value: "ship it\ntoday" })));
  expect(w.lines).toEqual(['INBOUND_ANSWER a1 text {"text":"ship it\\ntoday"} D1 500.1']);
});

test("approve and deny carry the optional reason, empty when none was typed", async () => {
  const a = world({ kind: "approve", options: [] });
  await a.handle(click("dori_ask:a1:approve"));
  expect(a.lines).toEqual(['INBOUND_ANSWER a1 approve {"decision":"approve","reason":""} D1 500.1']);
  const d = world({ id: "a2", kind: "approve", options: [] });
  await d.handle(click("dori_ask:a2:deny", state_("a2", "reason", { value: "not on Friday" })));
  expect(d.lines).toEqual(['INBOUND_ANSWER a2 approve {"decision":"deny","reason":"not on Friday"} D1 500.1']);
});

test("a click on an unknown ask or a control the ask does not have settles nothing", async () => {
  const w = world();
  await w.handle(click("dori_ask:zz:choice:0"));
  await w.handle(click("dori_ask:a1:choice:9"));
  await w.handle(click("dori_ask:a1:decision"));
  expect(w.notes).toEqual([
    "dori ask: no stored question zz; click ignored",
    "dori ask: a1 has no control choice:9; click ignored",
    "dori ask: a1 has no control decision; click ignored",
  ]);
  expect(w.store.outcome("a1")).toBeUndefined();
});

test("a click on another message with the same ask id, or naming no message, settles nothing", async () => {
  const w = world();
  await w.handle(click("dori_ask:a1:choice:0", { container: { channel_id: "D1", message_ts: "999.9" } }));
  await w.handle(click("dori_ask:a1:choice:0", { container: undefined }));
  expect(w.notes).toEqual([
    "dori ask: a click on a1 came from another message (D1 999.9); ignored",
    "dori ask: a click on a1 names no message; ignored",
  ]);
  expect([w.lines, w.calls, w.store.outcome("a1")]).toEqual([[], [], undefined]);
});

test("before its place is recorded an ask has no controls, so any click claiming it settles nothing", async () => {
  const w = world({}, true);
  await w.handle(click("dori_ask:a1:choice:2"));
  expect(w.notes).toEqual(["dori ask: a click on a1 came from another message (D1 500.1); ignored"]);
  expect([w.lines, w.calls, w.store.outcome("a1")]).toEqual([[], [], undefined]);
});

test("an id is reserved once, a reservation can be released, and no store path takes an id outside the allowlist", () => {
  const w = world();
  expect(w.store.reserve(w.ask)).toBe(false);
  w.store.release("a1");
  expect(w.store.read("a1")).toBeUndefined();
  expect(w.store.reserve(w.ask)).toBe(true);
  for (const bad of ["../x", "a/b", ""]) {
    expect(() => w.store.read(bad)).toThrow("not an ask id");
    expect(() => w.store.settle(bad, { cancelled: true, at: "t" })).toThrow("not an ask id");
  }
});

test("the outcome is created once: a cancel after an answer, or a second answer, is refused", () => {
  const w = world();
  expect(w.store.settle("a1", { answer: { choice: "main" }, user: "U_OWNER", at: "t" })).toBe(true);
  expect(w.store.settle("a1", { cancelled: true, at: "t2" })).toBe(false);
  expect(w.store.outcome("a1")).toEqual({ answer: { choice: "main" }, user: "U_OWNER", at: "t" });
});

test("waiting returns the outcome as soon as it is written, and undefined at the timeout", async () => {
  const w = world();
  let sleeps = 0;
  const clock = {
    at: AT,
    now: () => clock.at,
    sleep: async (ms: number) => {
      clock.at += ms;
      if (++sleeps === 3) w.store.settle("a1", { cancelled: true, at: "t" });
    },
  };
  expect(await waitForOutcome(w.store, "a1", clock)).toEqual({ cancelled: true, at: "t" });
  expect(sleeps).toBe(3);
  const open = world({ id: "a2" });
  expect(await waitForOutcome(open.store, "a2", clock, 2_500)).toBeUndefined();
  expect(clock.at).toBe(AT + 3_000 + 2_500);
});
