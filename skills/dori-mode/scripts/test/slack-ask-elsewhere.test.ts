import { afterEach, beforeEach, expect, test } from "bun:test";

import type { AskAnswer, AskRecord } from "../src/messenger/slack-ask-types.ts";
import { AskStore } from "../src/messenger/slack-ask.ts";
import { AskAnswerError, answerElsewhere, relayAnswersElsewhere } from "../src/messenger/slack-ask-elsewhere.ts";
import { fakeClock, withState } from "./fakes.ts";

// #17: an answer given on another surface settles once, records that surface, and inbound relays it like a click.
const AT = Date.parse("2026-12-11T13:00:00.000Z");
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const ask = (patch: Partial<AskRecord> = {}): AskRecord => ({
  id: "m1",
  kind: "multi",
  question: "Which fixes?",
  options: ["H1", "H2", "H3"],
  allowOther: false,
  posted: { channel: "D1", ts: "500.1" },
  askedAt: "2026-12-11T12:00:00.000Z",
  ...patch,
});

const relayer = (store: AskStore) => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const lines: string[] = [];
  const relay = relayAnswersElsewhere({
    slack: {
      call: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
    },
    store,
    clock: fakeClock(AT),
    print: (l) => lines.push(l),
    note: () => {},
  });
  return { calls, lines, relay };
};

test("an answer from another surface is stored with via, in option order, and relayed once across inbounds", async () => {
  const store = new AskStore(state.dir);
  store.reserve(ask());
  const outcome = answerElsewhere(store, "m1", { choices: ["H3", "H1"] }, "toss-front", fakeClock(AT));
  expect(outcome).toEqual({
    answer: { choices: ["H1", "H3"] },
    user: "toss-front",
    via: "toss-front",
    at: "2026-12-11T13:00:00.000Z",
  });
  expect(store.outcome("m1")).toEqual(outcome);
  const first = relayer(store);
  // A second inbound that listed the ask before the first one marked it: the marker alone must stop it.
  const stale = new AskStore(state.dir);
  stale.unrelayed = () => ["m1"];
  const second = relayer(stale);
  await first.relay();
  await second.relay();
  await first.relay();
  expect(first.lines).toEqual(['INBOUND_ANSWER m1 multi {"choices":["H1","H3"],"via":"toss-front"} D1 500.1']);
  expect(second.lines).toEqual([]);
  expect(first.calls).toHaveLength(1);
  expect(first.calls[0]).toMatchObject({ method: "chat.update", params: { channel: "D1", ts: "500.1" } });
  expect(JSON.stringify(first.calls[0]?.params["blocks"])).toContain("toss-front에서 응답");
  expect(JSON.stringify(first.calls[0]?.params["blocks"])).not.toContain("<@");
});

test("app inbound rechecks a stale fallback place when repair promoted the ask to Slack", async () => {
  const store = new AskStore(state.dir);
  const stale = ask({ app: { threadId: 7 }, posted: { channel: "app", ts: "7" }, copyPending: "unconfirmed" });
  store.reserve(stale);
  store.markPosted("m1", { channel: "D1", ts: "500.1" });
  answerElsewhere(store, "m1", "cancel", "app-qa", fakeClock(AT));
  const reader = new AskStore(state.dir);
  reader.read = () => {
    reader.read = store.read.bind(store);
    return stale;
  };
  const lines: string[] = [];
  await relayAnswersElsewhere({
    store: reader,
    clock: fakeClock(AT),
    print: async (line) => {
      lines.push(line);
    },
  })();
  expect(lines).toEqual([]);
  const owner = relayer(store);
  await owner.relay();
  expect(owner.lines).toEqual(['INBOUND_CANCELLED m1 D1 500.1 {"by":"owner","via":"app-qa"}']);
});

test("a settled, unposted or unknown ask and an answer outside the ask's options are refused without settling", () => {
  const store = new AskStore(state.dir);
  const clock = fakeClock(AT);
  store.reserve(ask());
  store.reserve(ask({ id: "c1", kind: "choice", options: ["main", "dev"] }));
  store.reserve(ask({ id: "a1", kind: "approve", options: [] }));
  const { posted: _, ...unposted } = ask({ id: "u1" });
  store.reserve(unposted);
  const refused = (id: string, answer: Parameters<typeof answerElsewhere>[2], via = "toss-front") => {
    expect(() => answerElsewhere(store, id, answer, via, clock)).toThrow(AskAnswerError);
  };
  refused("m1", { choices: ["H4"] });
  refused("m1", { choices: [] });
  refused("m1", { choices: ["H1", "H1"] });
  refused("c1", { choice: "qa" });
  refused("c1", { choice: "qa", other: true });
  refused("a1", { choice: "main" });
  refused("m1", { choices: ["H1"] }, "U_OWNER");
  refused("u1", { choices: ["H1"] });
  refused("nope", { choices: ["H1"] });
  expect(["m1", "c1", "a1", "u1"].map((id) => store.outcome(id))).toEqual([undefined, undefined, undefined, undefined]);
  store.settle("a1", { answer: { decision: "deny", reason: "" }, user: "U_OWNER", at: "2026-12-11T12:30:00.000Z" });
  refused("a1", { decision: "approve", reason: "" });
  expect(store.outcome("a1")).toMatchObject({ user: "U_OWNER", answer: { decision: "deny" } });
});

test("a Slack click's outcome is never read by the relay, and a click that wins the race is closed silently", async () => {
  const store = new AskStore(state.dir);
  store.reserve(ask({ id: "a1", kind: "approve", options: [] }));
  store.reserve(ask({ id: "a2", kind: "approve", options: [] }));
  store.settle("a1", { answer: { decision: "approve", reason: "" }, user: "U_OWNER", at: "2026-12-11T12:30:00.000Z" });
  const read: string[] = [];
  const outcome = store.outcome.bind(store);
  store.outcome = (id) => {
    read.push(id);
    return outcome(id);
  };
  store.markVia("a2", "toss-front");
  store.settle("a2", { answer: { decision: "deny", reason: "" }, user: "U_OWNER", at: "2026-12-11T12:31:00.000Z" });
  const { lines, calls, relay } = relayer(store);
  expect(store.unrelayed()).toEqual(["a2"]);
  await relay();
  await relay();
  expect(read).toEqual(["a2"]);
  expect(store.unrelayed()).toEqual([]);
  expect(lines).toEqual([]);
  expect(calls).toEqual([]);
});

// #52: the owner's own words settle an ask that allows them as the hub stores them (dori-app #180), and are relayed so.
test("his own words are flagged other and last, options in their order; words naming an option are that option", async () => {
  const store = new AskStore(state.dir);
  for (const id of ["c1", "c2"]) store.reserve(ask({ id, kind: "choice", options: ["main", "dev"], allowOther: true }));
  for (const id of ["m1", "m2", "m3", "m4"]) store.reserve(ask({ id, allowOther: true }));
  const settled = (id: string, given: AskAnswer) => {
    const outcome = answerElsewhere(store, id, given, "app-qa", fakeClock(AT));
    return "answer" in outcome ? outcome.answer : outcome;
  };
  expect(settled("c1", { choice: " hotfix ", other: true })).toEqual({ choice: "hotfix", other: true });
  expect(settled("c2", { choice: "dev", other: true })).toEqual({ choice: "dev" });
  expect(settled("m1", { choices: ["H3", "H1", "H4, too"], other: true })).toEqual({
    choices: ["H1", "H3", "H4, too"],
    other: true,
  });
  expect(settled("m2", { choices: ["H3", "H1"], other: true })).toEqual({ choices: ["H1", "H3"] });
  expect(settled("m3", { choices: ["H2", "H2"], other: true })).toEqual({ choices: ["H2"] });
  expect(settled("m4", { choices: ["x".repeat(8000)], other: true })).toEqual({
    choices: ["x".repeat(8000)],
    other: true,
  });
  const { lines, relay } = relayer(store);
  await relay();
  expect(lines).toContain(
    'INBOUND_ANSWER m1 multi {"choices":["H1","H3","H4, too"],"other":true,"via":"app-qa"} D1 500.1',
  );
  expect(lines).toContain('INBOUND_ANSWER c1 choice {"choice":"hotfix","other":true,"via":"app-qa"} D1 500.1');
});

test("other is refused where the ask does not allow it, empty, too long or beside a wrong option, never echoing it", () => {
  const store = new AskStore(state.dir);
  store.reserve(ask({ id: "c1", kind: "choice", options: ["main", "dev"] }));
  store.reserve(ask({ id: "m1", allowOther: true }));
  store.reserve(ask({ id: "m2" }));
  const problem = (id: string, given: AskAnswer) => {
    try {
      answerElsewhere(store, id, given, "app-qa", fakeClock(AT));
    } catch (e) {
      return e instanceof AskAnswerError ? e.message : `not an AskAnswerError: ${e}`;
    }
    return "settled";
  };
  const secret = "xoxb-not-for-logs";
  expect(problem("c1", { choice: secret, other: true })).toBe("ask c1 does not take --other");
  expect(problem("c1", { choice: "main", other: true })).toBe("ask c1 does not take --other");
  expect(problem("m2", { choices: ["H1", secret], other: true })).toBe("ask m2 does not take --other");
  expect(problem("m1", { choices: ["  "], other: true })).toBe("--other is empty");
  expect(problem("m1", { choices: [], other: true })).toBe("--other is empty");
  expect(problem("m1", { choices: [`${secret}${"x".repeat(8000)}`], other: true })).toBe(
    "--other is longer than 8000 characters",
  );
  expect(problem("m1", { choices: ["H1", "H1", secret], other: true })).toBe("--choice values must differ");
  expect(problem("m1", { choices: ["H4", secret], other: true })).toBe(
    "every --choice must be one of the ask's options",
  );
  expect(["c1", "m1", "m2"].map((id) => store.outcome(id))).toEqual([undefined, undefined, undefined]);
});

// #19: the lead's cancel winning against the owner's cancel from a surface leaves the lead nothing to hear.
test("a lead cancel that settles between a surface's mark and its cancel is closed silently, and the surface refused", async () => {
  const store = new AskStore(state.dir);
  store.reserve(ask());
  store.markVia("m1", "toss-front");
  store.settle("m1", { cancelled: true, by: "lead", at: "2026-12-11T12:31:00.000Z" });
  expect(() => answerElsewhere(store, "m1", "cancel", "toss-front", fakeClock(AT))).toThrow("m1 is already settled");
  const { lines, calls, relay } = relayer(store);
  await relay();
  expect(lines).toEqual([]);
  expect(calls).toEqual([]);
  expect(store.outcome("m1")).toMatchObject({ by: "lead" });
});
