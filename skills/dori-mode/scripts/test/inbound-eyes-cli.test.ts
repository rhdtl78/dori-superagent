import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";

// #6: `dori inbound slack`, poll and --socket, puts eyes on the owner's own messages through the real CLI wiring.
const cli = join(import.meta.dir, "../src/cli.ts");
const stub = join(import.meta.dir, "slack-stub.ts");
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const inbound = (flags: string[], extra: Record<string, string> = {}) => {
  const config = join(state.dir, "config.json");
  writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
  writeFileSync(
    join(state.dir, "slack-threads.json"),
    JSON.stringify([{ channel: "C1", rootTs: "100.1", seenTs: "100.1" }]),
  );
  const appToken = join(state.dir, "slack-app-token");
  writeFileSync(appToken, "xapp-1-test\n");
  chmodSync(appToken, 0o600);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DORI_")));
  return Bun.spawn([process.execPath, "--preload", stub, cli, "inbound", "slack", ...flags], {
    env: {
      ...env,
      DORI_CONFIG: config,
      DORI_STATE_DIR: state.dir,
      DORI_SLACK_TOKEN: "xoxb-test",
      DORI_SLACK_OWNER_ID: "U_OWNER",
      DORI_TEST_FETCH_LOG: join(state.dir, "fetch.jsonl"),
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
};

const reactions = (): unknown[] => {
  const log = join(state.dir, "fetch.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { method: string; body: unknown })
    .filter((r) => r.method === "reactions.add")
    .map((r) => r.body);
};

/** Reads stdout until a line matches, then stops the process: --socket stays up for good. */
const readUntil = async (proc: ReturnType<typeof inbound>, line: RegExp): Promise<string> => {
  const decoder = new TextDecoder();
  let out = "";
  for await (const chunk of proc.stdout) {
    out += decoder.decode(chunk);
    if (out.split("\n").some((l) => line.test(l))) break;
  }
  proc.kill();
  await proc.exited;
  return out;
};

test("a one-shot poll prints every reply and reacts only to the owner's own messages before it exits", async () => {
  const proc = inbound([]);
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out.split("\n").filter((l) => l.startsWith("INBOUND own-thread"))).toHaveLength(4);
  expect(reactions()).toEqual([
    { channel: "C1", timestamp: "101.1", name: "eyes" },
    { channel: "C1", timestamp: "104.1", name: "eyes" },
  ]);
  expect(out).not.toContain("reactions.add");
});

test("refused reactions keep every line and print one WARN for the repeated error", async () => {
  const proc = inbound([], { DORI_TEST_REACTIONS_ERROR: "missing_scope" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out.split("\n").filter((l) => l.startsWith("INBOUND own-thread"))).toHaveLength(4);
  expect(reactions()).toHaveLength(2);
  expect(out.split("\n").filter((l) => l.startsWith("WARN slack reactions.add: missing_scope;"))).toHaveLength(1);
});

test("--socket reacts to the owner's DM as it prints the line", async () => {
  const proc = inbound(["--socket"], { DORI_TEST_REACTIONS_ERROR: "socket_seen" });
  const out = await readUntil(proc, /^WARN slack reactions\.add: socket_seen;/);
  expect(out).toContain('INBOUND dm D1 - 300.1 U_OWNER "dm"');
  expect(reactions()).toContainEqual({ channel: "D1", timestamp: "300.1", name: "eyes" });
});
