import { afterEach, beforeEach, expect, test } from "bun:test";

import type { AskRecord } from "../src/messenger/slack-ask-blocks.ts";
import { AskStore, answerSlackAsk } from "../src/messenger/slack-ask.ts";
import { fakeClock, withState } from "./fakes.ts";

// #19: the owner's cancel click settles an open ask once, as his, and only from the ask's own message.
const AT = Date.parse("2026-12-11T08:00:00.000Z");
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const world = () => {
  const store = new AskStore(state.dir);
  const ask: AskRecord = {
    id: "a1",
    kind: "text",
    question: "Why?",
    options: [],
    allowOther: false,
    posted: { channel: "D1", ts: "500.1" },
    askedAt: "2026-12-11T07:59:00.000Z",
  };
  store.reserve(ask);
  const calls: string[] = [];
  const lines: string[] = [];
  const notes: string[] = [];
  const handle = answerSlackAsk({
    slack: {
      call: async (method, params) => {
        calls.push(`${method} ${String(params["text"])}`);
        return { ok: true };
      },
    },
    store,
    ownerId: "U_OWNER",
    clock: fakeClock(AT),
    print: (l) => lines.push(l),
    note: (n) => notes.push(n),
  });
  return { store, calls, lines, notes, handle };
};
const cancel = (user = "U_OWNER", ts = "500.1") => ({
  type: "block_actions",
  user: { id: user },
  container: { type: "message", channel_id: "D1", message_ts: ts },
  actions: [{ action_id: "dori_ask:a1:cancel" }],
});

test("an owner's cancel prints INBOUND_CANCELLED once and shows the ask declined; a guest or another message settles nothing", async () => {
  const w = world();
  await w.handle(cancel("U_GUEST"));
  await w.handle(cancel("U_OWNER", "999.9"));
  expect(w.store.outcome("a1")).toBeUndefined();
  await w.handle(cancel());
  await w.handle(cancel());
  expect(w.lines).toEqual(['INBOUND_CANCELLED a1 D1 500.1 {"by":"owner","via":"slack"}']);
  expect(w.store.outcome("a1")).toEqual({
    cancelled: true,
    by: "owner",
    user: "U_OWNER",
    at: new Date(AT).toISOString(),
  });
  expect(w.calls).toEqual(["chat.update Why? (오너가 답하지 않기로 함)"]);
  expect(w.notes.at(-1)).toBe("dori ask: a1 is already settled; click ignored");
});

test("a cancel that loses to an answer settled by another process after the open check prints nothing", async () => {
  const w = world();
  const outcome = w.store.outcome.bind(w.store);
  let checks = 0;
  w.store.outcome = (id) => {
    if (checks++ === 0)
      w.store.settle(id, { answer: { text: "because" }, user: "U_OWNER", at: "2026-12-11T07:59:30.000Z" });
    return checks === 1 ? undefined : outcome(id);
  };
  await w.handle(cancel());
  expect(w.lines).toEqual([]);
  expect(w.calls).toEqual([]);
  expect(outcome("a1")).toMatchObject({ answer: { text: "because" } });
});
