import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let unix: string;
beforeEach(() => {
  state = withState();
  unix = join(state.dir, "lead.sock");
});
afterEach(() => state.done());

const cli = (command: string, ...args: string[]) =>
  run([
    "env",
    `DORI_CONFIG=${join(state.dir, "config.json")}`,
    `DORI_APP_HUB_SOCKET=${unix}`,
    process.execPath,
    join(import.meta.dir, "../src/cli.ts"),
    command,
    "app",
    ...args,
  ]);

test("a truncated 409 body is a refusal, not a reason to POST again", async () => {
  const requests: string[] = [];
  const listener = Bun.listen<string>({
    unix,
    socket: {
      open(socket) {
        socket.data = "";
      },
      data(socket, bytes) {
        socket.data += bytes.toString();
        if (!socket.data.endsWith("}")) return;
        requests.push(socket.data.split("\r\n")[0]!);
        socket.end('HTTP/1.1 409 Conflict\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{"error":"client-id');
      },
    },
  });
  try {
    const result = await cli("send", "--to", "CQA1", "--text", "hello");
    expect(requests).toEqual(["POST /lead/messages HTTP/1.1"]);
    expect(result).toEqual({ code: 1, out: "", err: "app messages: HTTP 409 invalid JSON" });
  } finally {
    listener.stop(true);
  }
});

const message = { projectId: "CQA1", threadId: 42, id: 1, text: "first" };
const line = (id: number) => `INBOUND app CQA1 42 ${id} owner "first"`;

test("an oversized poll prints each id once and acknowledges in chunks of at most 100", async () => {
  const ids = Array.from({ length: 201 }, (_, i) => i + 1);
  const messages = ids.map((id) => ({ ...message, id }));
  messages.push({ ...message, text: "duplicate" });
  const chunks: number[][] = [];
  const server = Bun.serve({
    unix,
    async fetch(req) {
      if (req.method === "GET") return Response.json({ messages });
      const body = (await req.json()) as { ids: number[] };
      chunks.push(body.ids);
      return Response.json({ acked: body.ids.length });
    },
  });
  try {
    const result = await cli("inbound");
    expect(result).toEqual({ code: 0, out: ["INBOUND_READY app", ...ids.map(line)].join("\n"), err: "" });
    expect(chunks).toEqual([ids.slice(0, 100), ids.slice(100, 200), [201]]);
  } finally {
    await server.stop(true);
  }
});

test("invalid ack counts warn instead of silently confirming a read, but zero is valid", async () => {
  const replies = [{ error: "no ack" }, { acked: 0.5 }, { acked: -1 }, { acked: 2 }, { acked: "1" }, { acked: 0 }];
  let posts = 0;
  const server = Bun.serve({
    unix,
    fetch: (req) => Response.json(req.method === "GET" ? { messages: [message] } : replies[posts++]),
  });
  try {
    const out = `INBOUND_READY app\n${line(1)}`;
    for (let i = 0; i < replies.length - 1; i++)
      expect(await cli("inbound")).toEqual({ code: 0, out: `${out}\nWARN app: invalid acknowledgment count`, err: "" });
    expect(await cli("inbound")).toEqual({ code: 0, out, err: "" });
    expect(posts).toBe(replies.length);
  } finally {
    await server.stop(true);
  }
});
