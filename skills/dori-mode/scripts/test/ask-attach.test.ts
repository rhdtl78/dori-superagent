import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";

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
const put = (name: string, bytes: Buffer | string) => {
  writeFileSync(file(name), bytes);
  return file(name);
};
const stored = () => JSON.parse(readFileSync(file("asks/d1.json"), "utf8"));
const posted = () => existsSync(file("fetch.jsonl")) && calls("chat.postMessage").length > 0;

test("the files are stored with the ask and sent to the same Slack thread right after the question", async () => {
  const photo = put("shot one.png", PNG);
  const notes = put("notes.txt", "plain notes");
  const result = await run([...ASK, "--attach", photo, "--attach", notes]);
  expect(result).toEqual({ code: 0, out: "ASKED d1 500.1\n", err: "" });
  expect(stored().attachments).toEqual([
    { name: "shot one.png", mimetype: "image/png", size: PNG.length },
    { name: "notes.txt", mimetype: "application/octet-stream", size: 11 },
  ]);
  expect(readFileSync(file("asks/d1.attach/0"))).toEqual(PNG);
  expect(readFileSync(file("asks/d1.attach/1"), "utf8")).toBe("plain notes");
  expect(statSync(file("asks/d1.attach/0")).mode & 0o777).toBe(0o600);
  expect(statSync(file("asks/d1.attach")).mode & 0o777).toBe(0o700);
  expect(calls("files.getUploadURLExternal").map((c) => c["filename"])).toEqual(["shot one.png", "notes.txt"]);
  expect(calls("upload.put").map((c) => c["bytes"])).toEqual([PNG.length, 11]);
  expect(calls("files.completeUploadExternal")).toEqual([
    { files: [{ id: "Fshot one.png", title: "shot one.png" }], channel_id: "D1", thread_ts: "500.1" },
    { files: [{ id: "Fnotes.txt", title: "notes.txt" }], channel_id: "D1", thread_ts: "500.1" },
  ]);
  expect(readdirSync(file("asks")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("an ask in a Slack thread sends its files into that thread", async () => {
  const photo = put("a.png", PNG);
  expect((await run([...ASK, "--thread", "100.1", "--attach", photo])).code).toBe(0);
  expect(calls("files.completeUploadExternal")[0]?.["thread_ts"]).toBe("100.1");
});

test("a file Slack refuses does not fail the ask, and the warning names its position and name, not its path", async () => {
  const photo = put("a.png", PNG);
  const result = await run([...ASK, "--attach", photo], { DORI_TEST_UPLOAD_ERROR: "missing_scope" });
  expect(result.code).toBe(0);
  expect(result.out).toBe("ASKED d1 500.1\n");
  expect(result.err).toContain("upload of attachment 1 (a.png) failed");
  expect(result.err).not.toContain(file("a.png"));
  expect(stored().attachments).toHaveLength(1);
});

test("a file beyond the limits stops the command before anything is stored or posted", async () => {
  const big = put("big.png", PNG);
  truncateSync(big, 10 * 1024 * 1024 + 1);
  const empty = put("empty.png", "");
  const many = Array.from({ length: 11 }, (_, i) => put(`f${i}.png`, PNG));
  const cases: [string[], string][] = [
    [[big], "--attach 1 (big.png) is larger than 10 MiB"],
    [[empty], "--attach 1 (empty.png) is empty"],
    [[file("missing.png")], "--attach 1 (missing.png) cannot be read"],
    [[file(".")], "is not a regular file"],
    [many, "at most 10 --attach files"],
  ];
  for (const [paths, problem] of cases) {
    const result = await run([...ASK, ...paths.flatMap((p) => ["--attach", p])]);
    expect(result.code).toBe(1);
    expect(result.err).toContain(problem);
  }
  const wide = ["a", "b", "c"].map((n) => put(`${n}.png`, PNG));
  for (const p of wide) truncateSync(p, 9 * 1024 * 1024);
  expect((await run([...ASK, ...wide.flatMap((p) => ["--attach", p])])).err).toContain(
    "together are larger than 25 MiB",
  );
  expect(existsSync(file("asks/d1.json"))).toBe(false);
  expect(existsSync(file("asks/d1.attach"))).toBe(false);
  expect(posted()).toBe(false);
});

test("reusing an id keeps the first ask's files and leaves no half-stored directory", async () => {
  const first = put("first.png", PNG);
  const second = put("second.png", Buffer.concat([PNG, Buffer.from("more")]));
  expect((await run([...ASK, "--attach", first])).code).toBe(0);
  const again = await run([...ASK, "--attach", second]);
  expect(again.code).toBe(1);
  expect(again.err).toContain("already exists");
  expect(readFileSync(file("asks/d1.attach/0"))).toEqual(PNG);
  expect(stored().attachments).toEqual([{ name: "first.png", mimetype: "image/png", size: PNG.length }]);
  expect(readdirSync(file("asks")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("an id taken by an ask without files refuses the new files and leaves none behind", async () => {
  expect((await run(ASK)).code).toBe(0);
  const result = await run([...ASK, "--attach", put("late.png", PNG)]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("already exists");
  expect(existsSync(file("asks/d1.attach"))).toBe(false);
  expect(stored().attachments).toBeUndefined();
});

test("an ask without --attach stores no attachments", async () => {
  expect((await run(ASK)).code).toBe(0);
  expect(stored().attachments).toBeUndefined();
  expect(existsSync(file("asks/d1.attach"))).toBe(false);
  expect(calls("files.getUploadURLExternal")).toEqual([]);
});

const hub = async (slackCopy: boolean, test: (env: Record<string, string>) => Promise<void>) => {
  const server = Bun.serve({
    unix: file("hub.sock"),
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/lead/config") return Response.json({ slackCopy });
      return Response.json({ id: 7, project: "p8", slack: { channel: "C1", rootTs: "100.1" } });
    },
  });
  try {
    await test({ DORI_APP_HUB_SOCKET: file("hub.sock"), ...(slackCopy ? {} : { DORI_SLACK_TOKEN: "" }) });
  } finally {
    await server.stop(true);
  }
};
const APP = ["ask", "app", "--thread", "7", "--id", "a", "--kind", "approve", "--question", "Look?"];

test("an app ask with its Slack copy off stores the files and posts nothing to Slack", async () => {
  await hub(false, async (env) => {
    expect(await run([...APP, "--attach", put("p.png", PNG)], env)).toEqual({ code: 0, out: "ASKED a 7\n", err: "" });
    expect(JSON.parse(readFileSync(file("asks/a.json"), "utf8")).attachments).toEqual([
      { name: "p.png", mimetype: "image/png", size: PNG.length },
    ]);
    expect(readFileSync(file("asks/a.attach/0"))).toEqual(PNG);
    expect(existsSync(file("fetch.jsonl"))).toBe(false);
  });
});

test("an app ask with its Slack copy on sends the same files into the conversation's Slack thread", async () => {
  await hub(true, async (env) => {
    expect((await run([...APP, "--attach", put("p.png", PNG)], env)).out).toBe("ASKED a 500.1\n");
    expect(calls("files.completeUploadExternal")).toEqual([
      { files: [{ id: "Fp.png", title: "p.png" }], channel_id: "C1", thread_ts: "100.1" },
    ]);
  });
});
