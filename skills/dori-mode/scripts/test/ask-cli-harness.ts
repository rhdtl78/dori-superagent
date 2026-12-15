/** The real `dori` CLI over slack-stub.ts in a fresh state dir per test, shared by the `dori ask` CLI tests. */
import { afterEach, beforeEach } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";

export const askCli = () => {
  const cli = join(import.meta.dir, "../src/cli.ts");
  const stub = join(import.meta.dir, "slack-stub.ts");
  let state: ReturnType<typeof withState>;
  const spawned: Bun.Subprocess[] = [];
  beforeEach(() => {
    state = withState();
    const config = join(state.dir, "config.json");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    writeFileSync(join(state.dir, "slack-threads.json"), "[]");
    writeFileSync(join(state.dir, "slack-app-token"), "xapp-1-test\n");
    chmodSync(join(state.dir, "slack-app-token"), 0o600);
  });
  afterEach(async () => {
    for (const proc of spawned.splice(0)) {
      proc.kill();
      await proc.exited;
    }
    state.done();
  });

  const dori = (args: string[], extra: Record<string, string> = {}) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DORI_")));
    const proc = Bun.spawn([process.execPath, "--preload", stub, cli, ...args], {
      env: {
        ...env,
        DORI_CONFIG: join(state.dir, "config.json"),
        DORI_STATE_DIR: state.dir,
        DORI_SLACK_TOKEN: "xoxb-test",
        DORI_SLACK_OWNER_ID: "U_OWNER",
        DORI_TEST_FETCH_LOG: join(state.dir, "fetch.jsonl"),
        ...extra,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    spawned.push(proc);
    return proc;
  };

  const calls = (method: string): Record<string, unknown>[] => {
    const log = join(state.dir, "fetch.jsonl");
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; body: Record<string, unknown> })
      .filter((r) => r.method === method)
      .map((r) => r.body);
  };

  const file = (name: string) => join(state.dir, name);
  return { dori, calls, file };
};

/** Reads a stream to its end in the background, so a test can wait for one line and still read the rest later. */
export const collect = (stream: ReadableStream<Uint8Array>) => {
  let out = "";
  let ended = false;
  const wake: Array<() => void> = [];
  const done = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      out += decoder.decode(chunk, { stream: true });
      for (const w of wake.splice(0)) w();
    }
    ended = true;
    for (const w of wake.splice(0)) w();
  })();
  const until = async (line: RegExp): Promise<string> => {
    for (;;) {
      if (out.split("\n").some((l) => line.test(l))) return out;
      if (ended) throw new Error(`the stream closed without ${line}:\n${out}`);
      await new Promise<void>((resolve) => wake.push(resolve));
    }
  };
  return {
    until,
    all: async () => {
      await done;
      return out;
    },
  };
};

export const ASK = ["ask", "slack", "--to", "D1", "--kind", "approve", "--question", "Deploy now?", "--id", "d1"];
export const click = (action: string, user: string, reason?: string) => ({
  type: "block_actions",
  user: { id: user },
  container: { type: "message", channel_id: "D1", message_ts: "500.1" },
  actions: [{ action_id: `dori_ask:d1:${action}` }],
  state: { values: { "dori_ask:d1:reason": { "dori_ask:d1:reason": { value: reason ?? null } } } },
});
