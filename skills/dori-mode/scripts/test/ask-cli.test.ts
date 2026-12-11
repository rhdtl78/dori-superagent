import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";

import { ASK, askCli, click, collect } from "./ask-cli-harness.ts";

// #8: `dori ask slack` posts the controls, `inbound slack --socket` hears the owner's click once, and --wait returns it.
const { dori, calls, file } = askCli();

test("an approve question is posted bare, stored with its place, then given its controls; a reused id is refused", async () => {
  const proc = dori(ASK);
  expect(await new Response(proc.stdout).text()).toBe("ASKED d1 500.1\n");
  expect(await proc.exited).toBe(0);
  const [posted] = calls("chat.postMessage");
  expect(posted).toMatchObject({ channel: "D1", text: "Deploy now?" });
  expect(JSON.stringify(posted?.["blocks"])).not.toContain("dori_ask:d1:deny");
  const [controls] = calls("chat.update");
  expect(controls).toMatchObject({ channel: "D1", ts: "500.1" });
  expect(JSON.stringify(controls?.["blocks"])).toContain('"action_id":"dori_ask:d1:deny"');
  expect(JSON.parse(readFileSync(file("slack-threads.json"), "utf8"))).toEqual([
    { channel: "D1", rootTs: "500.1", seenTs: "500.1" },
  ]);
  expect(JSON.parse(readFileSync(file("asks/d1.json"), "utf8"))).toMatchObject({
    kind: "approve",
    posted: { channel: "D1", ts: "500.1" },
  });
  const again = dori(ASK);
  expect(await again.exited).toBe(1);
  expect(await new Response(again.stderr).text()).toContain("ask d1 already exists");
  expect(calls("chat.postMessage")).toHaveLength(1);
});

test("inbound --socket takes only the owner's first click; --wait prints that answer", async () => {
  const ask = dori([...ASK, "--wait", "--timeout", "30"]);
  const answer = collect(ask.stdout);
  await answer.until(/^ASKED d1 500\.1$/);
  const clicks = [click("approve", "U_GUEST"), click("deny", "U_OWNER", "not on Friday"), click("approve", "U_OWNER")];
  const inbound = dori(["inbound", "slack", "--socket"], { DORI_TEST_SOCKET_CLICKS: JSON.stringify(clicks) });
  const stdout = collect(inbound.stdout);
  const notes = await collect(inbound.stderr).until(/already settled/);
  inbound.kill();
  const out = await stdout.all();
  expect(notes).toContain("ignored a click on d1 from U_GUEST");
  expect(out.split("\n").filter((l) => l.startsWith("INBOUND_ANSWER"))).toEqual([
    'INBOUND_ANSWER d1 approve {"decision":"deny","reason":"not on Friday"} D1 500.1',
  ]);
  const answered = calls("chat.update").filter((u) => String(u["text"]).includes("(answered:"));
  expect(answered).toHaveLength(1);
  expect(JSON.stringify(answered[0]?.["blocks"])).toContain("Denied: not on Friday");
  expect(await ask.exited).toBe(0);
  expect(await answer.all()).toBe('ASKED d1 500.1\n{"decision":"deny","reason":"not on Friday"}\n');
});

test("ask cancel ends a waiting ask with exit 3 and shows the question cancelled", async () => {
  const ask = dori([...ASK, "--wait"]);
  await collect(ask.stdout).until(/^ASKED d1 500\.1$/);
  const cancel = dori(["ask", "cancel", "d1"]);
  expect(await new Response(cancel.stdout).text()).toBe("CANCELLED d1\n");
  expect(await ask.exited).toBe(3);
  expect(await new Response(ask.stderr).text()).toBe("CANCELLED d1\n");
  expect(calls("chat.update").map((u) => u["text"])).toEqual(["Deploy now?", "Deploy now? (cancelled)"]);
});

test("a cancel that lands while the controls are on their way still leaves the message cancelled", async () => {
  const ask = dori([...ASK, "--wait"], { DORI_TEST_CANCEL_DURING_UPDATE: file("asks/d1.outcome.json") });
  expect(await ask.exited).toBe(3);
  expect(calls("chat.update").map((u) => u["text"])).toEqual(["Deploy now?", "Deploy now? (cancelled)"]);
  expect(JSON.stringify(calls("chat.update").at(-1)?.["blocks"])).not.toContain("dori_ask:d1:approve");
});

test("missing credentials reserve nothing, and a broken thread ledger never costs a posted ask its record", async () => {
  const noToken = dori(ASK, { DORI_SLACK_TOKEN: "" });
  expect(await noToken.exited).toBe(1);
  expect(existsSync(file("asks/d1.json"))).toBe(false);
  rmSync(file("slack-threads.json"));
  mkdirSync(file("slack-threads.json"));
  const proc = dori(ASK);
  expect(await new Response(proc.stdout).text()).toBe("ASKED d1 500.1\n");
  expect(await new Response(proc.stderr).text()).toContain("dori ask: thread ledger:");
  expect(JSON.parse(readFileSync(file("asks/d1.json"), "utf8"))).toMatchObject({
    posted: { channel: "D1", ts: "500.1" },
  });
  expect(calls("chat.postMessage")).toHaveLength(1);
});

test("a cancel whose chat.update failed is finished by running it again; a bad id never reaches the disk", async () => {
  expect(await dori(ASK).exited).toBe(0);
  const failed = dori(["ask", "cancel", "d1"], { DORI_TEST_UPDATE_ERROR: "message_not_found" });
  expect(await failed.exited).toBe(1);
  expect(await new Response(failed.stderr).text()).toContain("message_not_found");
  expect(JSON.parse(readFileSync(file("asks/d1.outcome.json"), "utf8"))).toMatchObject({ cancelled: true });
  const retry = dori(["ask", "cancel", "d1"]);
  expect(await new Response(retry.stdout).text()).toBe("CANCELLED d1\n");
  expect(await retry.exited).toBe(0);
  expect(calls("chat.update").map((u) => u["text"])).toEqual([
    "Deploy now?",
    "Deploy now? (cancelled)",
    "Deploy now? (cancelled)",
  ]);
  const bad = dori(["ask", "cancel", "../d1"]);
  expect(await bad.exited).toBe(1);
  expect(await new Response(bad.stderr).text()).toBe("not an ask id: ../d1\n");
});

test("ask answer settles a waiting ask from another surface; inbound relays it once and a later click is ignored (#17)", async () => {
  const ask = dori([...ASK, "--wait", "--timeout", "30"]);
  const answer = collect(ask.stdout);
  await answer.until(/^ASKED d1 500\.1$/);
  const wrong = dori(["ask", "answer", "d1", "--via", "toss-front", "--choice", "main"]);
  expect(await wrong.exited).toBe(1);
  expect(await new Response(wrong.stderr).text()).toContain("--decision is required");
  const device = dori([
    "ask",
    "answer",
    "d1",
    "--via",
    "toss-front",
    "--decision",
    "deny",
    "--reason",
    "not on Friday",
  ]);
  expect(await new Response(device.stdout).text()).toBe("ANSWERED d1\n");
  expect(await device.exited).toBe(0);
  expect(await ask.exited).toBe(0);
  expect(await answer.all()).toBe('ASKED d1 500.1\n{"decision":"deny","reason":"not on Friday"}\n');
  const again = dori(["ask", "answer", "d1", "--via", "toss-front", "--decision", "approve"]);
  expect(await again.exited).toBe(1);
  expect(await new Response(again.stderr).text()).toContain("d1 is already settled");
  const inbound = dori(["inbound", "slack", "--socket"], {
    DORI_TEST_SOCKET_CLICKS: JSON.stringify([click("approve", "U_OWNER")]),
  });
  const stdout = collect(inbound.stdout);
  await collect(inbound.stderr).until(/already settled/);
  await stdout.until(/^INBOUND_ANSWER d1/);
  inbound.kill();
  const out = await stdout.all();
  expect(out.split("\n").filter((l) => l.startsWith("INBOUND_ANSWER"))).toEqual([
    'INBOUND_ANSWER d1 approve {"decision":"deny","reason":"not on Friday","via":"toss-front"} D1 500.1',
  ]);
  const answered = calls("chat.update").filter((u) => String(u["text"]).includes("(answered:"));
  expect(answered).toHaveLength(1);
  expect(JSON.stringify(answered[0]?.["blocks"])).toContain("toss-front에서 응답");
  expect(JSON.parse(readFileSync(file("asks/d1.outcome.json"), "utf8"))).toMatchObject({
    via: "toss-front",
    user: "toss-front",
  });
});
