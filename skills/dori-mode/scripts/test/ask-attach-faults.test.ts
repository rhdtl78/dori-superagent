import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadAttachments, releaseAsk, reserveAsk } from "../src/messenger/ask-attachments.ts";
import { AskStore } from "../src/messenger/slack-ask.ts";
import { ASK, askCli } from "./ask-cli-harness.ts";

const { dori, calls, file } = askCli();

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("pixels")]);
const run = async (args: string[], env?: Record<string, string>) => {
  const proc = dori(args, env);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
};
const put = (name: string, bytes: Buffer | string = PNG) => {
  writeFileSync(file(name), bytes);
  return file(name);
};

test("a file name is refused above 120 characters, counted by code point, and never cut", async () => {
  const long = put(`${"a".repeat(117)}😀.png`);
  const refused = await run([...ASK, "--attach", long]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("--attach 1 has a file name longer than 120 characters");
  const exact = `${"b".repeat(115)}😀.png`;
  expect((await run([...ASK, "--id", "d2", "--attach", put(exact)])).code).toBe(0);
  expect(JSON.parse(readFileSync(file("asks/d2.json"), "utf8")).attachments[0].name).toBe(exact);
});

test("a named pipe is refused at once instead of blocking the command", async () => {
  const fifo = file("pipe.png");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const result = await run([...ASK, "--attach", fifo]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("--attach 1 (pipe.png) is not a regular file");
  expect(existsSync(file("asks/d1.json"))).toBe(false);
});

test("files are still sent when Slack refuses the controls of the question it accepted", async () => {
  const result = await run([...ASK, "--attach", put("a.png")], { DORI_TEST_UPDATE_ERROR: "message_not_found" });
  expect(result.err).toContain("posted without its controls");
  expect(calls("chat.postMessage")).toHaveLength(1);
  expect(calls("files.completeUploadExternal")).toHaveLength(1);
});

test("an unusable upload timeout keeps the default and never costs the ASKED receipt", async () => {
  for (const [i, timeout] of ["typo", "-1", "", "1e20"].entries()) {
    const result = await run([...ASK, "--id", `t${i}`, "--attach", put("a.png")], {
      DORI_ASK_SLACK_UPLOAD_TIMEOUT_MS: timeout,
    });
    expect(result).toEqual({ code: 0, out: `ASKED t${i} 500.1\n`, err: "" });
  }
  expect(calls("files.completeUploadExternal")).toHaveLength(4);
});

test("releasing an ask without files leaves the files another ask of that id may own", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-release-"));
  const store = new AskStore(dir);
  const own = join(dir, "asks", "x.attach");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "0"), PNG);
  writeFileSync(join(dir, "asks", "x.json"), "{}");
  releaseAsk(store, "x", []);
  expect(existsSync(join(dir, "asks", "x.json"))).toBe(false);
  expect(readdirSync(own)).toEqual(["0"]);
  const files = loadAttachments([put("a.png")]);
  releaseAsk(store, "x", typeof files === "string" ? [] : files);
  expect(existsSync(own)).toBe(false);
});

test("an ask that cannot be reserved leaves none of the files it stored", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-reserve-"));
  const store = new AskStore(dir);
  store.reserve = () => {
    throw new Error("disk full");
  };
  const files = loadAttachments([put("a.png")]);
  expect(() =>
    reserveAsk(
      store,
      { id: "y", kind: "text", question: "Q", options: [], allowOther: false, askedAt: "" },
      typeof files === "string" ? [] : files,
    ),
  ).toThrow("disk full");
  expect(readdirSync(join(dir, "asks"))).toEqual([]);
});

test("an ask published before reserve failed keeps its files", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-published-"));
  const store = new AskStore(dir);
  const reserve = store.reserve.bind(store);
  store.reserve = (ask) => {
    reserve(ask);
    throw new Error("unlink failed");
  };
  const files = loadAttachments([put("a.png")]);
  const ask = { id: "z", kind: "text" as const, question: "Q", options: [], allowOther: false, askedAt: "now" };
  expect(() => reserveAsk(store, ask, typeof files === "string" ? [] : files)).toThrow("unlink failed");
  expect(readFileSync(join(dir, "asks", "z.attach", "0"))).toEqual(PNG);
});

test("a store that cannot be read after a failed reserve still leaves nothing behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-unreadable-"));
  const store = new AskStore(dir);
  store.reserve = () => {
    throw new Error("EIO");
  };
  store.read = () => {
    throw new Error("EACCES");
  };
  const files = loadAttachments([put("a.png")]);
  const ask = { id: "u", kind: "text" as const, question: "Q", options: [], allowOther: false, askedAt: "now" };
  expect(() => reserveAsk(store, ask, typeof files === "string" ? [] : files)).toThrow("EIO");
  expect(readdirSync(join(dir, "asks"))).toEqual([]);
});
