import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ASK, askCli, click, collect } from "./ask-cli-harness.ts";

// #19: the owner can decline any ask, by its Slack button or from another surface; the lead hears it, --wait exits 4.
const { dori, calls, file } = askCli();
const outcome = () => JSON.parse(readFileSync(file("asks/d1.outcome.json"), "utf8")) as Record<string, unknown>;
const relayOnce = async () => {
  const inbound = dori(["inbound", "slack"]);
  const out = await new Response(inbound.stdout).text();
  expect(await inbound.exited).toBe(0);
  return out.split("\n").filter((l) => l.startsWith("INBOUND_CANCELLED"));
};

test("the owner's cancel button settles the ask once, prints INBOUND_CANCELLED and ends --wait with exit 4", async () => {
  const ask = dori([...ASK, "--wait", "--timeout", "30"]);
  await collect(ask.stdout).until(/^ASKED d1 500\.1$/);
  const clicks = [click("cancel", "U_GUEST"), click("cancel", "U_OWNER"), click("approve", "U_OWNER")];
  const inbound = dori(["inbound", "slack", "--socket"], { DORI_TEST_SOCKET_CLICKS: JSON.stringify(clicks) });
  const stdout = collect(inbound.stdout);
  const notes = await collect(inbound.stderr).until(/already settled/);
  inbound.kill();
  expect(notes).toContain("ignored a click on d1 from U_GUEST");
  expect((await stdout.all()).split("\n").filter((l) => /^INBOUND_(ANSWER|CANCELLED) /.test(l))).toEqual([
    'INBOUND_CANCELLED d1 D1 500.1 {"by":"owner","via":"slack"}',
  ]);
  expect(await ask.exited).toBe(4);
  expect(await new Response(ask.stderr).text()).toBe("CANCELLED_BY_OWNER d1\n");
  expect(outcome()).toMatchObject({ cancelled: true, by: "owner", user: "U_OWNER" });
  expect(calls("chat.update").map((u) => u["text"])).toEqual(["Deploy now?", "Deploy now? (오너가 답하지 않기로 함)"]);
});

test("ask answer --cancel declines from another surface; inbound relays it once with via", async () => {
  const ask = dori([...ASK, "--wait", "--timeout", "30"]);
  await collect(ask.stdout).until(/^ASKED d1 500\.1$/);
  const mixed = dori(["ask", "answer", "d1", "--via", "toss-front", "--cancel", "--decision", "approve"]);
  expect(await mixed.exited).toBe(1);
  expect(await new Response(mixed.stderr).text()).toContain("--cancel takes no answer");
  const device = dori(["ask", "answer", "d1", "--via", "toss-front", "--cancel"]);
  expect(await new Response(device.stdout).text()).toBe("CANCELLED d1\n");
  expect(await device.exited).toBe(0);
  expect(await ask.exited).toBe(4);
  expect(outcome()).toEqual({ cancelled: true, by: "owner", via: "toss-front", at: expect.any(String) });
  const again = dori(["ask", "answer", "d1", "--via", "toss-front", "--cancel"]);
  expect(await again.exited).toBe(1);
  expect(await new Response(again.stderr).text()).toContain("d1 is already settled");
  expect(await relayOnce()).toEqual(['INBOUND_CANCELLED d1 D1 500.1 {"by":"owner","via":"toss-front"}']);
  expect(await relayOnce()).toEqual([]);
  const shown = calls("chat.update").filter((u) => String(u["text"]).includes("오너가 답하지 않기로 함"));
  expect(shown).toHaveLength(1);
  expect(JSON.stringify(shown[0]?.["blocks"])).toContain("toss-front에서 취소");
});

test("the lead's ask cancel is recorded as the lead's, keeps exit 3 and wakes nobody", async () => {
  const ask = dori([...ASK, "--wait", "--timeout", "30"]);
  await collect(ask.stdout).until(/^ASKED d1 500\.1$/);
  expect(await dori(["ask", "cancel", "d1"]).exited).toBe(0);
  expect(await ask.exited).toBe(3);
  expect(outcome()).toMatchObject({ cancelled: true, by: "lead" });
  expect(await relayOnce()).toEqual([]);
});
