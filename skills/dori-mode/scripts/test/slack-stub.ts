import { appendFileSync } from "node:fs";

// Preloaded into a CLI process by inbound-eyes-cli.test.ts: a bot token's Slack. Every Web API call is appended to
// $DORI_TEST_FETCH_LOG; the one watched thread holds the owner, a guest and an app posting under the owner's ID; Socket
// Mode says hello and pushes one DM from the owner. $DORI_TEST_REACTIONS_ERROR makes reactions.add answer that error.
const log = process.env["DORI_TEST_FETCH_LOG"] ?? "";
const refusal = process.env["DORI_TEST_REACTIONS_ERROR"];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const method = String(input).split("/").pop() ?? "";
  const raw = typeof init?.body === "string" ? init.body : "";
  const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
  appendFileSync(log, `${JSON.stringify({ method, body })}\n`);
  const answer = (value: object) => new Response(JSON.stringify(value), { status: 200 });
  if (method === "auth.test") return answer({ ok: true, user_id: "U_DORI", bot_id: "B_DORI" });
  if (method === "bots.info") return answer({ ok: true, bot: { app_id: "A_DORI" } });
  if (method === "apps.connections.open") return answer({ ok: true, url: "wss://socket.test" });
  if (method === "conversations.replies")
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
  if (method === "reactions.add") return answer(refusal ? { ok: false, error: refusal } : { ok: true });
  return answer({ ok: false, error: "not_allowed_token_type" });
}) as typeof fetch;

class SocketStub extends EventTarget {
  readonly readyState = 1;
  constructor(_url: string) {
    super();
    const frame = (data: object) => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
    queueMicrotask(() => {
      frame({ type: "hello" });
      frame({
        type: "events_api",
        envelope_id: "e1",
        payload: {
          event_id: "Ev1",
          event: { type: "message", channel: "D1", channel_type: "im", ts: "300.1", user: "U_OWNER", text: "dm" },
        },
      });
    });
  }
  send(_data: string): void {}
  close(): void {}
}
globalThis.WebSocket = SocketStub as unknown as typeof WebSocket;
