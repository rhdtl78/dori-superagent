import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";

import type { Http, HttpRequest, HttpResponse } from "../src/messenger/http.ts";
import { Slack } from "../src/messenger/slack.ts";
import { pollSlackInbound } from "../src/messenger/slack-inbound.ts";
import { ThreadLedger } from "../src/messenger/thread-ledger.ts";
import { fakeClock, withState } from "./fakes.ts";

// #3: the inbound watch lives for days while each `dori send` records threads from its own process.
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const file = (): string => join(state.dir, "slack-threads.json");

test("a thread another process records after the first read is listed", async () => {
  const watch = new ThreadLedger(file());
  expect(await watch.list()).toEqual([]);
  await new ThreadLedger(file()).record("C1", "100.1", "100.2");
  expect(await watch.list()).toEqual([{ channel: "C1", rootTs: "100.1", seenTs: "100.2" }]);
});

test("a markSeen keeps the threads another instance recorded since this one last read the file", async () => {
  const watch = new ThreadLedger(file());
  await watch.record("C1", "100.1", "100.1");
  await new ThreadLedger(file()).record("C2", "200.1", "200.1");
  await watch.markSeen("C1", "100.1", "100.5");
  expect(await new ThreadLedger(file()).list()).toEqual([
    { channel: "C1", rootTs: "100.1", seenTs: "100.5" },
    { channel: "C2", rootTs: "200.1", seenTs: "200.1" },
  ]);
});

test("a socket reply heard while the poll marks the thread seen keeps both changes (#13)", async () => {
  const ledger = new ThreadLedger(file());
  await ledger.record("C1", "100.1", "100.1");
  await Promise.all([ledger.hear("C1", "100.1", "100.5"), ledger.markSeen("C1", "100.1", "100.3")]);
  expect(await ledger.list()).toEqual([{ channel: "C1", rootTs: "100.1", seenTs: "100.3", heard: ["100.5"] }]);
});

test("a walk over a thread forgotten meanwhile prints none of its replies and does not write it back", async () => {
  const ledger = new ThreadLedger(file());
  await ledger.record("C1", "100.1", "100.1");
  await ledger.record("C2", "200.1", "200.1");
  const [polled, other] = await ledger.list();
  if (!polled || !other) throw new Error("threads not listed");
  await ledger.hear("C1", "100.1", "100.5");
  const [heard] = await ledger.list();
  if (!heard) throw new Error("no thread listed");
  expect(await ledger.forget(heard)).toBe(true);
  const walks = [
    { t: polled, newest: "100.5", ts: ["100.3", "100.5"] },
    { t: other, newest: "200.2", ts: ["200.2"] },
  ];
  expect(await ledger.walk(walks)).toEqual([[], ["200.2"]]);
  expect(await ledger.list()).toEqual([{ channel: "C2", rootTs: "200.1", seenTs: "200.2" }]);
});

test("a walk whose write fails marks no thread seen, so the next walk still returns every reply", async () => {
  const ledger = new ThreadLedger(file());
  await ledger.record("C1", "100.1", "100.1");
  await ledger.record("C2", "200.1", "200.1");
  const before = await ledger.list();
  const walks = before.map((t) => ({ t, newest: `${t.rootTs.split(".")[0]}.5`, ts: [`${t.rootTs.split(".")[0]}.5`] }));
  const tmp = `${file()}.${process.pid}.tmp`;
  mkdirSync(tmp);
  await expect(ledger.walk(walks)).rejects.toThrow();
  expect(await ledger.list()).toEqual(before);
  rmdirSync(tmp);
  expect(await ledger.walk(walks)).toEqual([["100.5"], ["200.5"]]);
});

test("a walk that moves no thread writes nothing, so it cannot overwrite another process's send", async () => {
  const ledger = new ThreadLedger(file());
  await ledger.record("C1", "100.1", "100.1");
  const [t] = await ledger.list();
  if (!t) throw new Error("no thread listed");
  const tmp = `${file()}.${process.pid}.tmp`;
  mkdirSync(tmp);
  expect(await ledger.walk([{ t, newest: t.seenTs, ts: [] }])).toEqual([[]]);
  rmdirSync(tmp);
});

test("the watch polls a thread the lead posted in after it started, and delivers the reply once", async () => {
  const replies: Record<string, { ts: string; user: string; text: string }[]> = {};
  const http: Http = async (req: HttpRequest): Promise<HttpResponse> => {
    const method = req.url.split("/").pop() ?? "";
    const p = Object.fromEntries(new URLSearchParams(String(req.body ?? "")));
    const reply = (value: object) => ({ status: 200, headers: {}, body: JSON.stringify(value) });
    if (method !== "conversations.replies") return reply({ ok: false, error: "not_allowed_token_type" });
    const all = replies[`${p["channel"]}:${p["ts"]}`] ?? [];
    return reply({ ok: true, messages: all.filter((m) => Number(m.ts) > Number(p["oldest"] ?? 0)) });
  };
  const watchLedger = new ThreadLedger(file());
  const watch = new Slack(http, fakeClock(0), { token: "xoxb-t" }, "https://slack.test/api", watchLedger);
  const self = { selfUserId: "U_DORI", selfBotId: "B_DORI" };
  expect(await pollSlackInbound(watch, watchLedger, self)).toEqual([]);

  await new ThreadLedger(file()).record("C1", "300.1", "300.2");
  replies["C1:300.1"] = [{ ts: "300.3", user: "U_OWNER", text: "go ahead" }];

  expect(await pollSlackInbound(watch, watchLedger, self)).toEqual([
    { source: "own-thread", channel: "C1", ts: "300.3", threadTs: "300.1", user: "U_OWNER", text: "go ahead" },
  ]);
  expect(await pollSlackInbound(watch, watchLedger, self)).toEqual([]);
});
