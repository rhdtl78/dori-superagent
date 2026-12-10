import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withState } from "./fakes.ts";

// #15: `dori send slack --body-file` and `dori ask slack --body` post paragraphs and lists as blocks.
const cli = join(import.meta.dir, "../src/cli.ts");
const stub = join(import.meta.dir, "slack-stub.ts");
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
  writeFileSync(
    join(state.dir, "config.json"),
    JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }),
  );
  writeFileSync(join(state.dir, "slack-threads.json"), "[]");
});
afterEach(() => state.done());

const recorder = join(import.meta.dir, "record-fetch.ts");
const dori = async (args: string[], stdin?: string, preload = stub, extraEnv: Record<string, string> = {}) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DORI_")));
  const proc = Bun.spawn([process.execPath, "--preload", preload, cli, ...args], {
    env: {
      ...env,
      DORI_CONFIG: join(state.dir, "config.json"),
      DORI_STATE_DIR: state.dir,
      DORI_SLACK_TOKEN: "xoxb-test",
      DORI_TEST_FETCH_LOG: join(state.dir, "fetch.jsonl"),
      ...extraEnv,
    },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = [
    await new Response(proc.stdout).text(),
    await new Response(proc.stderr).text(),
    await proc.exited,
  ];
  return { out: out.trim(), err: err.trim(), code };
};

const posted = (method: string): Record<string, unknown>[] => {
  const log = join(state.dir, "fetch.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { method: string; body: Record<string, unknown> })
    .filter((r) => r.method === method)
    .map((r) => r.body);
};
const sections = (body: Record<string, unknown> | undefined) =>
  ((body?.["blocks"] ?? []) as { text?: { text: string } }[]).map((b) => b.text?.text);

test("send --body-file posts its paragraphs as section blocks, with the converted text as the fallback", async () => {
  const file = join(state.dir, "body.md");
  writeFileSync(file, "**Result**: 2 findings\n\n- one\n- two\n");
  const r = await dori(["send", "slack", "--to", "C1", "--body-file", file]);
  expect(r).toMatchObject({ out: "SENT 500.1", code: 0 });
  const [message] = posted("chat.postMessage");
  expect(sections(message)).toEqual(["*Result*: 2 findings", "• one\n• two"]);
  expect(message?.["text"]).toBe("*Result*: 2 findings\n\n• one\n• two");
});

test("send --body-file - reads stdin, --text stays the fallback and --edit updates the blocks", async () => {
  const r = await dori(
    ["send", "slack", "--to", "C1", "--body-file", "-", "--text", "short", "--edit", "9.9"],
    "A\n\nB",
  );
  expect(r.code).toBe(0);
  const [update] = posted("chat.update");
  expect(sections(update)).toEqual(["A", "B"]);
  expect(update).toMatchObject({ ts: "9.9", text: "short" });
});

test("send without --body-file still posts the --text alone, and refuses an empty or missing body before any call", async () => {
  expect((await dori(["send", "slack", "--to", "C1", "--text", "hello"])).out).toBe("SENT 500.1");
  expect(posted("chat.postMessage")[0]).toEqual({ channel: "C1", text: "hello" });
  const empty = await dori(["send", "slack", "--to", "C1", "--body-file", "-"], "  \n");
  expect(empty).toMatchObject({ code: 1, err: "--body-file (stdin) is empty" });
  const missing = await dori(["send", "slack", "--to", "C1", "--body-file", join(state.dir, "none.md")]);
  expect(missing.code).toBe(1);
  expect((await dori(["send", "slack", "--to", "C1"])).err).toBe("--text is required");
  expect(posted("chat.postMessage").length).toBe(1);
});

test("ask posts the body, notes and recommended option in one message, and refuses a bad --recommend unposted", async () => {
  const r = await dori([
    "ask",
    "slack",
    "--to",
    "C1",
    "--kind",
    "choice",
    "--id",
    "q1",
    "--question",
    "Apply?",
    "--body",
    "Scope: 3 files\n\n- risk: low",
    "--option",
    "Apply",
    "--option",
    "Wait",
    "--option-note",
    "1=merge now",
    "--recommend",
    "1",
  ]);
  expect(r).toMatchObject({ out: "ASKED q1 500.1", code: 0 });
  const [update] = posted("chat.update");
  expect(sections(update).slice(0, 3)).toEqual(["*Apply?*", "Scope: 3 files", "• risk: low"]);
  const radio = JSON.stringify(((update?.["blocks"] ?? []) as unknown[])[3]);
  expect(radio).toContain('"radio_buttons"');
  expect(radio).toContain('"Apply (recommended)"');
  expect(radio).toContain('"merge now"');
  const bad = await dori([
    "ask",
    "slack",
    "--to",
    "C1",
    "--kind",
    "choice",
    "--question",
    "Q",
    "--option",
    "a",
    "--option",
    "b",
    "--recommend",
    "3",
  ]);
  expect(bad).toMatchObject({ code: 1, err: "--recommend must be an option number from 1 to 2" });
  expect(posted("chat.postMessage").length).toBe(1);
});

const askArgs = (...more: string[]) => ["ask", "slack", "--to", "C1", "--kind", "choice", "--question", "Q", ...more];

test("an option label with :: is only a label, and a note for an option that is not there is refused", async () => {
  const r = await dori(askArgs("--id", "q2", "--option", "std::vector", "--option", "std::map"));
  expect(r).toMatchObject({ out: "ASKED q2 500.1", code: 0 });
  expect(JSON.stringify(posted("chat.update")[0])).toContain('"std::vector"');
  const bad = await dori(askArgs("--option", "a", "--option", "b", "--option-note", "3=x"));
  expect(bad.err).toStartWith("--option-note must be N=TEXT");
  expect(posted("chat.postMessage").length).toBe(1);
});

test("a $( in an ask body or note, or in a send body beside --text, is refused before anything is posted", async () => {
  const options = ["--option", "a", "--option", "b"];
  for (const flags of [
    ["--body", "run $(pwd)"],
    ["--option-note", "1=$(id)"],
  ]) {
    const r = await dori(askArgs(...options, ...flags));
    expect({ code: r.code, err: r.err }).toMatchObject({ code: 1, err: expect.stringContaining("$(") });
  }
  const send = await dori(["send", "slack", "--to", "C1", "--text", "hi", "--body-file", "-"], "x $(y)");
  expect(send.code).toBe(1);
  const inline = await dori(["send", "slack", "--to", "C1", "--text", "hi", "--body", "x"]);
  expect(inline).toMatchObject({ code: 1, err: "send takes --text or --body-file, not --body" });
  expect(posted("chat.postMessage").length).toBe(0);
});

test("on telegram the body is posted as it is, and --text beside --body-file is refused", async () => {
  const env = { DORI_TELEGRAM_TOKEN: "123:not-a-real-token" };
  const send = (...more: string[]) =>
    dori(["send", "telegram", "--to", "-1001", ...more], "alpha\n\nbeta", recorder, env);
  expect((await send("--body-file", "-")).out).toBe("SENT 99");
  const requests = readFileSync(join(state.dir, "fetch.jsonl"), "utf8").trim().split("\n");
  expect(requests.length).toBe(1);
  expect(requests[0]).toContain("beta");
  const both = await send("--body-file", "-", "--text", "short");
  expect(both).toMatchObject({ code: 1, err: "--body-file replaces --text on telegram" });
  expect(readFileSync(join(state.dir, "fetch.jsonl"), "utf8").trim().split("\n").length).toBe(1);
});
