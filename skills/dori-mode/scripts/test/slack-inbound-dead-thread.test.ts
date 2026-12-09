import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";

import { type Http, type HttpRequest, type HttpResponse, MessengerError } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

// #10: one ledger thread the bot can no longer read must not stop the walk over the threads after it.
const SELF = "U_DORI";
const state = withState();
afterAll(state.done);

type Refusal = { readonly error: string; readonly status?: number; readonly meanwhile?: () => Promise<void> };

/** C_GONE answers the refusal (after running `meanwhile`, a write racing the poll); C1 holds one owner reply. */
async function world(name: string, refusal: Refusal) {
  const asked: string[] = [];
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const p = Object.fromEntries(new URLSearchParams(String(req.body ?? "")));
    const reply = (value: object, status = 200) => ({ status, headers: {}, body: JSON.stringify(value) });
    if (method !== "conversations.replies") return reply({ ok: false, error: "not_allowed_token_type" });
    asked.push(`${p["channel"]} ${p["ts"]}`);
    if (p["channel"] !== "C_GONE")
      return reply({ ok: true, messages: [{ ts: "2000.000100", user: "U_OWNER", text: "go ahead" }] });
    await refusal.meanwhile?.();
    return reply({ ok: false, error: refusal.error }, refusal.status);
  };
  const ledger = new ThreadLedger(join(state.dir, `${name}.json`));
  await ledger.record("C_GONE", "1000.000100", "1000.000100");
  await ledger.record("C1", "1001.000100", "1001.000100");
  const slack = new Slack(http, fakeClock(0), { token: "xoxb-t" }, "https://slack.test/api", ledger);
  const warned: string[] = [];
  const poll = () => pollSlackInbound(slack, ledger, { selfUserId: SELF, warn: (m) => warned.push(m) });
  return { asked, ledger, poll, warned: () => warned.filter((m) => m.startsWith("slack conversations.replies")) };
}

const LIVE_REPLY = {
  source: "own-thread",
  channel: "C1",
  ts: "2000.000100",
  threadTs: "1001.000100",
  user: "U_OWNER",
  text: "go ahead",
} as const;

for (const gone of ["not_in_channel", "channel_not_found", "thread_not_found"])
  test(`a ${gone} thread first is warned once and dropped; the live thread after it still delivers`, async () => {
    const { asked, ledger, poll, warned } = await world(gone, { error: gone });

    expect(await poll()).toEqual([LIVE_REPLY]);
    expect(warned()).toHaveLength(1);
    for (const part of [gone, "C_GONE", "1000.000100"]) expect(warned()[0]).toContain(part);
    expect(await ledger.list()).toEqual([{ channel: "C1", rootTs: "1001.000100", seenTs: "2000.000100" }]);

    asked.length = 0;
    expect(await poll()).toEqual([]);
    expect(asked).toEqual(["C1 1001.000100"]);
    expect(warned()).toHaveLength(1);
  });

test("a send into the thread while its refusal is on the way keeps the thread, with no drop warning", async () => {
  const ref: { ledger?: ThreadLedger } = {};
  const w = await world("raced", {
    error: "not_in_channel",
    meanwhile: async () => ref.ledger?.record("C_GONE", "1000.000100", "1500.000100"),
  });
  ref.ledger = w.ledger;
  expect(await w.poll()).toEqual([LIVE_REPLY]);
  expect(w.warned()).toEqual([]);
  expect(await w.ledger.list()).toContainEqual({
    channel: "C_GONE",
    rootTs: "1000.000100",
    seenTs: "1000.000100",
    postedTs: "1500.000100",
  });
});

for (const refusal of [
  { error: "invalid_auth" },
  { error: "missing_scope" },
  { error: "is_archived" },
  { error: "channel_not_found", status: 429 },
])
  test(`${refusal.error} at HTTP ${refusal.status ?? 200} still fails the poll and keeps the ledger`, async () => {
    const { ledger, poll, warned } = await world(`fatal-${refusal.error}-${refusal.status ?? 200}`, refusal);
    const before = await ledger.list();
    const failure = await poll().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MessengerError);
    expect((failure as MessengerError).code).toBe(refusal.error);
    expect(warned()).toEqual([]);
    expect(await ledger.list()).toEqual(before);
  });
