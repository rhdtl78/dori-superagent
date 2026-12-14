import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";

// #6: `dori inbound slack`, poll and --socket, puts eyes on the owner's own messages through the real CLI wiring.
const cli = join(import.meta.dir, "../src/cli.ts");
const stub = join(import.meta.dir, "slack-stub.ts");
let state: ReturnType<typeof withState>;
const spawned: Bun.Subprocess[] = [];
beforeEach(() => {
  state = withState();
});
afterEach(async () => {
  for (const proc of spawned.splice(0)) {
    proc.kill();
    await proc.exited;
  }
  state.done();
});

const inbound = (flags: string[], extra: Record<string, string> = {}, watchesThread = true) => {
  const config = join(state.dir, "config.json");
  writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
  const threads = watchesThread ? [{ channel: "C1", rootTs: "100.1", seenTs: "100.1" }] : [];
  writeFileSync(join(state.dir, "slack-threads.json"), JSON.stringify(threads));
  const appToken = join(state.dir, "slack-app-token");
  writeFileSync(appToken, "xapp-1-test\n");
  chmodSync(appToken, 0o600);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DORI_")));
  const proc = Bun.spawn([process.execPath, "--preload", stub, cli, "inbound", "slack", ...flags], {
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
  spawned.push(proc);
  return proc;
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

/** Reads a stream until a line matches, then stops the process (--socket and --loop stay up for good; afterEach reaps it). */
const readUntil = async (
  proc: ReturnType<typeof inbound>,
  stream: ReadableStream<Uint8Array>,
  line: RegExp,
): Promise<string> => {
  const decoder = new TextDecoder();
  let out = "";
  for await (const chunk of stream) {
    out += decoder.decode(chunk);
    if (out.split("\n").some((l) => line.test(l))) {
      proc.kill();
      return out;
    }
  }
  throw new Error(`the CLI closed the stream without printing ${line}:\n${out}`);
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

test("a ledger poll leaves only human owner replies to the hub, keeping guests and bots without eyes (#23)", async () => {
  const proc = inbound([], { DORI_TEST_HUB_ROOT: "1" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out.split("\n").filter((l) => l.startsWith("INBOUND own-thread"))).toEqual([
    'INBOUND own-thread C1 100.1 102.1 U_GUEST "guest"',
    'INBOUND own-thread C1 100.1 103.1 U_OWNER "an app as the owner"',
  ]);
  expect(reactions()).toEqual([]);
});

test("repeated root refusals in a thread warn once and still deliver every reply", async () => {
  const proc = inbound([], { DORI_TEST_ROOT_ERROR: "missing_scope" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  const lines = out.split("\n");
  expect(lines.filter((l) => l.startsWith("INBOUND own-thread"))).toHaveLength(4);
  expect(lines.filter((l) => l.startsWith("WARN slack conversations.replies: missing_scope;"))).toHaveLength(1);
  expect(reactions()).toHaveLength(2);
});

test("refused reactions keep every line and print one WARN for the repeated error", async () => {
  const proc = inbound([], { DORI_TEST_REACTIONS_ERROR: "missing_scope" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out.split("\n").filter((l) => l.startsWith("INBOUND own-thread"))).toHaveLength(4);
  expect(reactions()).toHaveLength(2);
  expect(out.split("\n").filter((l) => l.startsWith("WARN slack reactions.add: missing_scope;"))).toHaveLength(1);
});

test("a reaction held in a 429 backoff does not hold back the next poll", async () => {
  const proc = inbound(["--loop", "0.0005"], { DORI_TEST_REACTIONS_429: "1" });
  await readUntil(proc, proc.stderr, /^STUB_POLL 2$/);
  expect(reactions()).toContainEqual({ channel: "C1", timestamp: "101.1", name: "eyes" });
});

test("--socket reacts to the owner's DM as it prints the line", async () => {
  const proc = inbound(["--socket"], { DORI_TEST_REACTIONS_ERROR: "socket_seen" }, false);
  const out = await readUntil(proc, proc.stdout, /^WARN slack reactions\.add: socket_seen;/);
  expect(out).toContain('INBOUND dm D1 - 300.1 U_OWNER "dm"');
  expect(reactions()).toContainEqual({ channel: "D1", timestamp: "300.1", name: "eyes" });
});
