import { MessengerError } from "./http.ts";
import type { Slack } from "./slack.ts";
import type { SlackIdentity } from "./slack-identity.ts";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

// Slack.call takes the error code from the response body. Never print arbitrary response or exception text.
const SAFE_CODES = new Set([
  "channel_not_found",
  "invalid_auth",
  "missing_scope",
  "not_allowed_token_type",
  "not_in_channel",
  "ratelimited",
  "root_not_found",
  "thread_not_found",
  "timeout",
  "token_revoked",
]);

const lookupReason = (error: MessengerError): string =>
  error.code && SAFE_CODES.has(error.code) ? error.code : String(error.status);

type Lookup = {
  readonly warn: (message: string) => void;
  readonly deadline?: (ms: number) => AbortSignal;
};

/** One budget covers transport and retries, even if a stalled transport ignores cancellation. */
const readRoot = async (slack: Slack, params: Record<string, unknown>, signal: AbortSignal) => {
  const expired = Promise.withResolvers<never>();
  const timeout = () => expired.reject(new MessengerError("root lookup timed out", 408, "timeout"));
  signal.addEventListener("abort", timeout, { once: true });
  try {
    if (signal.aborted) timeout();
    return await Promise.race([expired.promise, slack.call("conversations.replies", params, signal)]);
  } finally {
    signal.removeEventListener("abort", timeout);
  }
};

/** Only a copy posted by this Dori belongs to the app inbox. Poll and socket can ask about the same root. */
export const hubThreadFilter = (slack: Slack, self: SlackIdentity, lookup: Lookup) => {
  const verdicts = new Map<string, Promise<boolean>>();
  const classify = async (channel: string, threadTs: string): Promise<boolean> => {
    const signal = (lookup.deadline ?? AbortSignal.timeout)(5_000);
    const params = { channel, ts: threadTs, limit: 1, include_all_metadata: true };
    const response = await readRoot(slack, params, signal);
    const messages = response["messages"];
    const root = Array.isArray(messages)
      ? messages.find((m: unknown): m is Record<string, unknown> => record(m) && m["ts"] === threadTs)
      : undefined;
    if (!root) throw new MessengerError("root not found", 200, "root_not_found");
    const metadata = root["metadata"];
    const ours = root["user"] === self.selfUserId || (!!self.selfBotId && root["bot_id"] === self.selfBotId);
    return ours && record(metadata) && metadata["event_type"] === "dori_app_message";
  };
  return (channel: string, threadTs: string): Promise<boolean> => {
    const key = `${channel}:${threadTs}`;
    const cached = verdicts.get(key);
    if (cached) return cached;
    const verdict = classify(channel, threadTs).catch((e: unknown) => {
      if (verdicts.get(key) === verdict) verdicts.delete(key);
      const code = e instanceof MessengerError ? lookupReason(e) : "transport_error";
      lookup.warn(
        `slack conversations.replies: ${code}; printing replies in ${channel} ${threadTs} anyway, a hub thread would be heard twice`,
      );
      return false;
    });
    verdicts.set(key, verdict);
    if (verdicts.size > 1_000) {
      const oldest = verdicts.keys().next();
      if (!oldest.done) verdicts.delete(oldest.value);
    }
    return verdict;
  };
};
