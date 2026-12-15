import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

// Preloaded into a CLI process by inbound-eyes-cli.test.ts: a bot token's Slack. Every Web API call is appended to
// $DORI_TEST_FETCH_LOG; a watched thread holds the owner, a guest and an app posting under the owner's ID; Socket Mode
// is a loopback WebSocket that says hello and pushes one DM from the owner. $DORI_TEST_REACTIONS_ERROR makes
// reactions.add answer that error; $DORI_TEST_REACTIONS_429 makes the first one a 429 with a 30 s Retry-After.
// "STUB_POLL <n>" goes to stderr from the second poll on. $DORI_TEST_SOCKET_CLICKS, a JSON array of block_actions
// payloads, is pushed as interactive envelopes after the DM; chat.postMessage answers ts 500.1 in the asked channel.
// $DORI_TEST_UPDATE_ERROR makes chat.update answer that error. $DORI_TEST_CANCEL_DURING_UPDATE names an outcome file the
// first chat.update writes as cancelled before it answers: a cancel that lands while the controls are on their way.
// $DORI_TEST_HANG names Web API methods (comma-separated) that take the call but never answer until it is aborted.
// conversations.history lists the chat.postMessage calls already logged for that channel, as message 500.1.
// $DORI_TEST_UPLOAD_ERROR makes files.getUploadURLExternal answer that error; uploads are logged as upload.put.
// $DORI_TEST_POST_500 accepts the post into history before responding with HTTP 500.
const log = process.env["DORI_TEST_FETCH_LOG"] ?? "";
const refusal = process.env["DORI_TEST_REACTIONS_ERROR"];
let limited = process.env["DORI_TEST_REACTIONS_429"] !== undefined;
let polls = 0;

const socketUrl = (): string => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("upgrade required", { status: 426 })),
    websocket: {
      open: (ws) => {
        ws.send(JSON.stringify({ type: "hello" }));
        ws.send(
          JSON.stringify({
            type: "events_api",
            envelope_id: "e1",
            payload: {
              event_id: "Ev1",
              event: { type: "message", channel: "D1", channel_type: "im", ts: "300.1", user: "U_OWNER", text: "dm" },
            },
          }),
        );
        const clicks = JSON.parse(process.env["DORI_TEST_SOCKET_CLICKS"] ?? "[]") as unknown[];
        for (const [i, payload] of clicks.entries())
          ws.send(JSON.stringify({ type: "interactive", envelope_id: `i${i}`, payload }));
      },
      message: () => {},
    },
  });
  return `ws://127.0.0.1:${server.port}`;
};

const localFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input).startsWith("http://hub/lead/") && init && "unix" in init) return localFetch(input, init);
  const method = String(input).split("/").pop() ?? "";
  const raw = typeof init?.body === "string" ? init.body : "";
  const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
  appendFileSync(log, `${JSON.stringify({ method, body })}\n`);
  if ((process.env["DORI_TEST_HANG"] ?? "").split(",").includes(method))
    return await new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
    );
  const answer = (value: object) => new Response(JSON.stringify(value), { status: 200 });
  if (method === "files.getUploadURLExternal" && process.env["DORI_TEST_UPLOAD_ERROR"])
    return answer({ ok: false, error: process.env["DORI_TEST_UPLOAD_ERROR"] });
  if (method === "files.getUploadURLExternal")
    return answer({
      ok: true,
      upload_url: `https://upload.slack.test/put/${body.filename}`,
      file_id: `F${body.filename}`,
    });
  if (input.toString().startsWith("https://upload.slack.test/put/")) {
    appendFileSync(
      log,
      `${JSON.stringify({ method: "upload.put", body: { name: method, bytes: (init?.body as Uint8Array | undefined)?.byteLength ?? 0 } })}\n`,
    );
    return new Response("OK", { status: 200 });
  }
  if (method === "files.completeUploadExternal") return answer({ ok: true });
  if (method === "auth.test") return answer({ ok: true, user_id: "U_DORI", bot_id: "B_DORI" });
  if (method === "bots.info") return answer({ ok: true, bot: { app_id: "A_DORI" } });
  if (method === "apps.connections.open") return answer({ ok: true, url: socketUrl() });
  const threadHistory =
    method === "conversations.replies" && body.include_all_metadata === "true" && body.oldest !== undefined;
  if (method === "conversations.replies" && !threadHistory) {
    if (body.include_all_metadata === "true") {
      const error = process.env["DORI_TEST_ROOT_ERROR"];
      if (error) return answer({ ok: false, error });
      const metadata = process.env["DORI_TEST_HUB_ROOT"] ? { event_type: "dori_app_message" } : undefined;
      return answer({ ok: true, messages: [{ ts: "100.1", user: "U_DORI", metadata }] });
    }
    if (++polls > 1) console.error(`STUB_POLL ${polls}`);
    return answer({
      ok: true,
      messages: [
        { ts: "100.1", user: "U_DORI", text: "root" },
        { ts: "101.1", user: "U_OWNER", text: "first" },
        { ts: "102.1", user: "U_GUEST", text: "guest" },
        { ts: "103.1", user: "U_OWNER", bot_id: "B_OTHER", text: "an app as the owner" },
        { ts: "104.1", user: "U_OWNER", text: "second" },
      ],
    });
  }
  if (method === "conversations.history" || threadHistory) {
    const posts = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string; body: Record<string, unknown> });
    const mine = posts.filter(
      (p) =>
        p.method === "chat.postMessage" &&
        p.body["channel"] === body.channel &&
        (!threadHistory || p.body["thread_ts"] === body.ts),
    );
    const found = mine.map((p) => ({
      ts: "500.1",
      user: "U_DORI",
      text: p.body["text"],
      metadata: p.body["metadata"],
    }));
    // $DORI_TEST_HISTORY_PAGED: the channel's other messages fill the first page; the posts come on the second.
    if (process.env["DORI_TEST_HISTORY_PAGED"] && body.cursor === undefined)
      return answer({
        ok: true,
        messages: [{ ts: "490.1", user: "U_GUEST", text: "chatter" }],
        response_metadata: { next_cursor: "p2" },
      });
    if (process.env["DORI_TEST_HISTORY_UNRELATED"])
      return answer({ ok: true, messages: [{ ts: "490.1", user: "U_DORI", text: "Q" }] });
    return answer({ ok: true, messages: found });
  }
  if (method === "chat.postMessage" && process.env["DORI_TEST_POST_500"]) return new Response("{}", { status: 500 });
  if (method === "chat.postMessage") {
    if (process.env["DORI_TEST_HOLD_POST"]) {
      console.error("STUB_POST_ACCEPTED");
      await Bun.stdin.text();
    }
    const receipt = process.env["DORI_TEST_POST_RECEIPT"];
    return answer(receipt ? JSON.parse(receipt) : { ok: true, channel: body.channel, ts: "500.1" });
  }
  const cancelFile = process.env["DORI_TEST_CANCEL_DURING_UPDATE"];
  if (method === "chat.update" && cancelFile && !existsSync(cancelFile))
    writeFileSync(cancelFile, JSON.stringify({ cancelled: true, at: "2026-12-09T08:00:00.000Z" }));
  const updateError = process.env["DORI_TEST_UPDATE_ERROR"];
  if (method === "chat.update" && updateError) return answer({ ok: false, error: updateError });
  if (method === "chat.update" || method === "chat.postEphemeral") return answer({ ok: true });
  if (method === "reactions.add") {
    if (limited) {
      limited = false;
      return new Response("{}", { status: 429, headers: { "retry-after": "30" } });
    }
    return answer(refusal ? { ok: false, error: refusal } : { ok: true });
  }
  return answer({ ok: false, error: "not_allowed_token_type" });
}) as typeof fetch;
