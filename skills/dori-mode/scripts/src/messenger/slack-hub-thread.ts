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
  "token_revoked",
]);

const lookupReason = (error: MessengerError): string =>
  error.code && SAFE_CODES.has(error.code) ? error.code : String(error.status);

/** Only a copy posted by this Dori belongs to the app inbox. The announcer checks one reply at a time. */
export const hubThreadFilter = (slack: Slack, self: SlackIdentity, warn: (message: string) => void) => {
  const verdicts = new Map<string, boolean>();
  return async (channel: string, threadTs: string): Promise<boolean> => {
    const key = `${channel}:${threadTs}`;
    const cached = verdicts.get(key);
    if (cached !== undefined) return cached;

    try {
      const response = await slack.call("conversations.replies", {
        channel,
        ts: threadTs,
        limit: 1,
        include_all_metadata: true,
      });
      const messages = response["messages"];
      const root = Array.isArray(messages)
        ? messages.find((m: unknown): m is Record<string, unknown> => record(m) && m["ts"] === threadTs)
        : undefined;
      if (!root) throw new MessengerError("root not found", 200, "root_not_found");
      const metadata = root["metadata"];
      const ours = root["user"] === self.selfUserId || (!!self.selfBotId && root["bot_id"] === self.selfBotId);
      const hub = ours && record(metadata) && metadata["event_type"] === "dori_app_message";
      verdicts.set(key, hub);
      if (verdicts.size > 1_000) {
        const oldest = verdicts.keys().next();
        if (!oldest.done) verdicts.delete(oldest.value);
      }
      return hub;
    } catch (e) {
      const code = e instanceof MessengerError ? lookupReason(e) : "transport_error";
      warn(
        `slack conversations.replies: ${code}; printing replies in ${channel} ${threadTs} anyway, a hub thread would be heard twice`,
      );
      return false;
    }
  };
};
