import { MessengerError } from "./http.ts";
import type { Slack } from "./slack.ts";
import type { SlackIdentity } from "./slack-identity.ts";
import type { Inbound } from "./slack-inbound.ts";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Only a copy posted by this Dori belongs to the app inbox. The announcer checks one reply at a time. */
export const hubThreadFilter = (slack: Slack, self: SlackIdentity, warn: (message: string) => void) => {
  const verdicts = new Map<string, boolean>();
  return async ({ channel, threadTs, ts }: Inbound): Promise<boolean> => {
    if (!threadTs) return false;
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
      if (!root) throw new MessengerError("root not found", 200, "root not found");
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
      const reason =
        e instanceof MessengerError ? e.code || String(e.status) : e instanceof Error ? e.message : String(e);
      const code = reason.replace(/[\r\n]+/g, " ").slice(0, 100);
      warn(`slack conversations.replies: ${code}; printing ${channel} ${ts} anyway, a hub thread would be heard twice`);
      return false;
    }
  };
};
