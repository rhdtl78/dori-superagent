import { expect, test } from "bun:test";
import { join } from "node:path";

import { type Http, type HttpRequest, type HttpResponse, MessengerError } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

// #10: one ledger thread the bot can no longer read must not stop the walk over the threads after it.
const SELF = "U_DORI";
const state = withState();

/** C_GONE answers `gone` to conversations.replies; C1's thread holds one owner reply. */
function world(name: string, gone: string) {
  const asked: string[] = [];
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const p = Object.fromEntries(new URLSearchParams(String(req.body ?? "")));
    const reply = (value: object) => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method !== "conversations.replies") return reply({ ok: false, error: "not_allowed_token_type" });
    asked.push(`${p["channel"]} ${p["ts"]}`);
    if (p["channel"] === "C_GONE") return reply({ ok: false, error: gone });
    return reply({ ok: true, messages: [{ ts: "2000.000100", user: "U_OWNER", text: "go ahead" }] });
  };
  const ledger = new ThreadLedger(join(state.dir, `${name}.json`));
  const slack = new Slack(http, fakeClock(0), { token: "xoxb-t" }, "https://slack.test/api", ledger);
  return { asked, ledger, slack };
}

for (const gone of ["not_in_channel", "channel_not_found", "thread_not_found"])
  test(`a ${gone} thread first is warned once and dropped; the live thread after it still delivers`, async () => {
    const { asked, ledger, slack } = world(gone, gone);
    await ledger.record("C_GONE", "1000.000100", "1000.000100");
    await ledger.record("C1", "1001.000100", "1001.000100");
    const warned: string[] = [];
    const poll = () => pollSlackInbound(slack, ledger, { selfUserId: SELF, warn: (m) => warned.push(m) });

    expect(await poll()).toEqual([
      {
        source: "own-thread",
        channel: "C1",
        ts: "2000.000100",
        threadTs: "1001.000100",
        user: "U_OWNER",
        text: "go ahead",
      },
    ]);
    expect(warned.filter((m) => m.startsWith("slack conversations.replies"))).toEqual([
      `slack conversations.replies: ${gone} for thread C_GONE 1000.000100; dropped from the ledger, other threads still read`,
    ]);
    expect(await ledger.list()).toEqual([{ channel: "C1", rootTs: "1001.000100", seenTs: "2000.000100" }]);

    warned.length = 0;
    asked.length = 0;
    expect(await poll()).toEqual([]);
    expect(asked).toEqual(["C1 1001.000100"]);
    expect(warned.filter((m) => m.startsWith("slack conversations.replies"))).toEqual([]);
  });

test("any other refusal of a thread still fails the poll and keeps the ledger as it was", async () => {
  const { ledger, slack } = world("auth", "invalid_auth");
  await ledger.record("C_GONE", "1000.000100", "1000.000100");
  await ledger.record("C1", "1001.000100", "1001.000100");
  const before = await ledger.list();
  const failure = await pollSlackInbound(slack, ledger, { selfUserId: SELF, warn: () => {} }).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(MessengerError);
  expect((failure as MessengerError).code).toBe("invalid_auth");
  expect(await ledger.list()).toEqual(before);
});
