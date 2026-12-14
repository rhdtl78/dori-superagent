import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { AppHub, appInboundLoop } from "../src/messenger/app-hub.ts";
import { MessengerError } from "../src/messenger/http.ts";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let unix: string;
let requests: { route: string; body: unknown; type: string | null }[];
let server: Bun.Server<undefined> | undefined;

beforeEach(() => {
  state = withState();
  unix = join(state.dir, "hub.sock");
  requests = [];
  writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir }));
});
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  state.done();
});

const serve = (reply: (route: string) => Response) => {
  server = Bun.serve({
    unix,
    async fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      const body = req.method === "POST" ? await req.json() : null;
      requests.push({ route, body, type: req.headers.get("content-type") });
      return reply(route);
    },
  });
};

const cli = (command: string, ...args: string[]) =>
  run(
    [
      "env",
      `DORI_CONFIG=${join(state.dir, "config.json")}`,
      `DORI_APP_HUB_SOCKET=${unix}`,
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      command,
      "app",
      ...args,
    ],
    { timeoutMs: 5_000 },
  );

const inbound = "GET /lead/inbound";
const ack = "POST /lead/inbound/ack";
const json = "application/json";
const first = { project: "p3", threadId: 42, id: 73, text: `한글\n"${"a".repeat(400)}"\nend` };
const second = { project: "-", threadId: 7, id: 99, text: "next" };
const lines = [
  "INBOUND_READY app",
  `INBOUND app p3 42 73 owner ${JSON.stringify(first.text)}`,
  'INBOUND app - 7 99 owner "next"',
] as const;
const batch = () => Response.json({ messages: [first, second] });

test("one shot prints full, single-line owner messages, acks just their ids and exits", async () => {
  serve((route) => (route === inbound ? batch() : Response.json({ acked: 2 })));
  expect(await cli("inbound")).toEqual({ out: lines.join("\n"), err: "", code: 0 });
  expect(requests).toEqual([
    { route: inbound, body: null, type: null },
    { route: ack, body: { ids: [73, 99] }, type: json },
  ]);
});

test("printing must finish before ack; a broken output leaves the batch available for replay", async () => {
  const events: string[] = [];
  serve((route) => {
    events.push(route);
    return route === inbound ? batch() : Response.json({ acked: 2 });
  });
  const hub = new AppHub(unix);
  await expect(
    appInboundLoop(hub, 0, async (line) => {
      if (line === lines[2]) throw new Error("broken output");
      events.push(line);
    }),
  ).rejects.toThrow("broken output");
  expect(events).toEqual([lines[0], inbound, lines[1]]);
  events.length = 0;
  await appInboundLoop(hub, 0, async (line) => {
    events.push(line);
  });
  expect(events).toEqual([lines[0], inbound, lines[1], lines[2], ack]);
});

test("empty or malformed batches never produce an owner line or an ack", async () => {
  const batches = [
    [],
    null,
    [{ ...first, text: null }],
    [{ ...first, project: "a\nINBOUND" }],
    [{ ...first, project: 7 }],
    [{ ...first, project: "notes" }],
    [{ ...first, project: "p0" }],
    [{ ...first, threadId: -1 }],
    [{ ...first, threadId: 3.5 }],
    [{ ...first, id: 0 }],
    [{ ...first, id: 1.5 }],
  ];
  serve(() => Response.json({ messages: batches[requests.length - 1] }));
  expect((await cli("inbound", "--loop", "0")).out).toBe(lines[0]);
  for (let i = 1; i < batches.length; i++)
    expect((await cli("inbound")).out).toBe(`${lines[0]}\nWARN app: invalid inbound messages`);
  expect(requests.map((r) => r.route)).toEqual(batches.map(() => inbound));
});

test("hub down warns once per error, keeps polling and delivers after recovery", async () => {
  const out: string[] = [];
  const waits: number[] = [];
  const loop = appInboundLoop(
    new AppHub(unix),
    1,
    async (line) => {
      out.push(line);
    },
    async (ms) => {
      waits.push(ms);
      if (waits.length === 2)
        serve((route) => {
          if (requests.length <= 2) return Response.json({ error: "offline" }, { status: 503 });
          return route === inbound ? batch() : Response.json({ acked: 2 });
        });
      if (waits.length === 5) throw new Error("stop");
    },
  );
  await expect(loop).rejects.toThrow("stop");
  expect(waits).toEqual([3000, 3000, 3000, 3000, 3000]);
  expect(out).toEqual([
    lines[0],
    expect.stringMatching(/^WARN app inbound: /),
    "WARN app inbound: HTTP 503 offline",
    ...lines.slice(1),
  ]);
  expect(requests.map((r) => r.route)).toEqual([inbound, inbound, inbound, ack]);
});

const send = (...args: string[]) => cli("send", ...args);
const receipt = { id: 81, threadId: 42, project: "-" as const };

test("send starts a project-less conversation or replies from a file with a fresh UUID for each invocation", async () => {
  serve(() => Response.json({ message: receipt }, { status: 201 }));
  const file = join(state.dir, "message");
  writeFileSync(file, "line one\nline two\n");
  const sent = { code: 0, out: "SENT 81 thread=42 project=-", err: "" };
  expect(await send("--new", "--text", "hello")).toEqual(sent);
  expect(await send("--thread", "42", "--body-file", file)).toEqual(sent);
  const route = "POST /lead/messages";
  const clientId = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(requests).toEqual([
    { route, type: json, body: { new: true, text: "hello", clientId } },
    { route, type: json, body: { threadId: 42, text: "line one\nline two", clientId } },
  ]);
  expect(new Set(requests.map((r) => (r.body as { clientId: string }).clientId)).size).toBe(2);
});

test("send refuses a bad thread, edits and unsafe text without posting", async () => {
  serve(() => Response.json({ message: receipt }));
  for (const value of ["", " ", "0", "-1", "2.5", "1e2", "abc", "9007199254740992", undefined]) {
    const flags = value === undefined ? ["--thread"] : ["--thread", value];
    expect(await send("--text", "hello", ...flags)).toEqual({
      code: 1,
      out: "",
      err: "--thread must be a conversation id, a whole number above 0",
    });
  }
  for (const flags of [["--edit", "81"], ["--edit", ""], ["--edit"]])
    expect(await send("--new", "--text", "hello", ...flags)).toEqual({
      code: 1,
      out: "",
      err: "--edit is not supported on app",
    });
  expect((await send("--new", "--text", "$(x)")).err).toContain("message text contains $(");
  expect(requests).toEqual([]);
});

test("HTTP refusals are one-line messenger errors and never retried", async () => {
  const errors = [
    [400, "bad-request"],
    [404, "not-found"],
    [409, "client-id-reused"],
    [503, "hub\noffline"],
  ] as const;
  serve(() => {
    const [status, error] = errors[requests.length - 1]!;
    return Response.json({ error }, { status });
  });
  for (const [status, error] of errors)
    expect(await send("--new", "--text", "hello")).toEqual({
      code: 1,
      out: "",
      err: `app messages: HTTP ${status} ${error.replace("\n", " ")}`,
    });
  expect(requests).toHaveLength(errors.length);
});

test("a lost response retries the same draft once, including its clientId", async () => {
  serve(() => Response.json({ message: receipt }, { status: requests.length === 1 ? 201 : 200 }));
  const hub = new AppHub(unix, async (url, init) => {
    const response = await fetch(url, init);
    if (requests.length === 2) return response;
    await response.text();
    throw new Error("lost response");
  });
  expect(await hub.reply(42, "reply")).toEqual(receipt);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  await expect(hub.reply(42, "another")).rejects.toBeInstanceOf(MessengerError);
  expect(requests).toHaveLength(4);
});

test("malformed receipts never print SENT", async () => {
  serve(() => (requests.length === 1 ? new Response("not JSON") : Response.json({ message: { id: 81 } })));
  for (const err of ["app messages: HTTP 200 invalid JSON", "app: invalid message receipt"])
    expect(await send("--new", "--text", "hello")).toEqual({ code: 1, out: "", err });
  expect(requests).toHaveLength(2);
});

test("a reply into a folded conversation and a retried start report where the message is now, once, without a resend", async () => {
  const now = [
    { ...receipt, project: "p9" },
    { ...receipt, threadId: 999 },
  ];
  serve(() => Response.json({ message: now[requests.length - 1] }));
  expect(await send("--new", "--text", "hello")).toEqual({ code: 0, out: "SENT 81 thread=42 project=p9", err: "" });
  expect(await send("--thread", "42", "--text", "reply")).toEqual({
    code: 0,
    out: "SENT 81 thread=999 project=-",
    err: "",
  });
  expect(requests).toHaveLength(2);
});

test("the lead client refuses to follow redirects", async () => {
  serve(() => Response.json({ error: "moved" }, { status: 307, headers: { location: "/other" } }));
  expect(await send("--new", "--text", "hello")).toEqual({ code: 1, out: "", err: "app messages: HTTP 307 moved" });
  expect(requests).toHaveLength(1);
});
