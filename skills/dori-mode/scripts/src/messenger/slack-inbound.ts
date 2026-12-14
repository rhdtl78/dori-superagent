import { MessengerError } from "./http.ts";
import type { Slack } from "./slack.ts";
import { hubThreadFilter } from "./slack-hub-thread.ts";
import { fromOtherSlackIdentity, type SlackIdentity } from "./slack-identity.ts";
import { type LedgerThread, type ThreadLedger, tsAfter } from "./thread-ledger.ts";

export type Inbound = {
  /** `dm` and `mention` come from Socket Mode (slack-socket.ts), `own-thread` from both; the rest from the poll. */
  readonly source: "threads-view" | "own-thread" | "unread" | "dm" | "mention";
  readonly channel: string;
  readonly ts: string;
  readonly threadTs?: string | undefined;
  readonly user?: string | undefined;
  /** Set when an app posted it, even under a person's user ID: such a message is not the owner typing. */
  readonly botId?: string | undefined;
  readonly text?: string | undefined;
};

/** The one INBOUND line format both the poll and Socket Mode print. */
export const slackInboundLine = (i: Inbound): string =>
  `INBOUND ${i.source} ${i.channel} ${i.threadTs ?? "-"} ${i.ts || "-"} ${i.user ?? "-"} ${JSON.stringify((i.text ?? "").slice(0, 200))}`;

/**
 * Prints INBOUND lines and starts the "eyes" read receipt on each of the owner's own messages the moment its line is
 * out, instead of after the lead has reasoned about the line (#6). A reaction runs beside the inbox, never in its way:
 * one waiting out a 429 holds back no later line, no other receipt and no next poll, so callers do not await the
 * returned promise. It settles once the batch's reactions have; a failed Slack request is warned, never rethrown.
 * Socket Mode and the poll share one announcer, so a message either one already printed (its last 500, by channel and
 * ts) is skipped: a redelivered event, an `app_mention` beside its `message`, a reply the poll walked meanwhile.
 */
export const announceSlackInbound = (slack: Slack, self: SlackIdentity, output: SlackInbox) => {
  const { ownerId, print, warn } = output;
  const isHubThread = hubThreadFilter(slack, self, warn);
  const printed = new Set<string>();
  const deliver = async (batch: readonly Inbound[], reactions: Promise<void>[]) => {
    for (const i of batch) {
      const key = `${i.channel}:${i.ts}`;
      const fromOwner = !!ownerId && i.user === ownerId && !i.botId;
      if (printed.has(key) || (fromOwner && i.threadTs && (await isHubThread(i.channel, i.threadTs)))) continue;
      print(slackInboundLine(i));
      if (i.ts) {
        printed.add(key);
        const oldest = printed.values().next();
        if (printed.size > 500 && !oldest.done) printed.delete(oldest.value);
      }
      if (!fromOwner || !i.ts) continue;
      reactions.push(
        slack.react(i.channel, i.ts, "eyes").catch((e: unknown) => {
          const reason =
            e instanceof MessengerError ? e.code || String(e.status) : e instanceof Error ? e.message : String(e);
          warn(`slack reactions.add: ${reason}; no eyes read receipt, the lead adds it by hand`);
        }),
      );
    }
  };
  // Poll and socket batches can overlap. Queue lookups and prints, but never queue behind a reaction.
  let queue = Promise.resolve();
  return async (batch: readonly Inbound[]): Promise<void> => {
    const reactions: Promise<void>[] = [];
    queue = queue.then(() => deliver(batch, reactions)).catch(() => warn("slack inbound: failed to deliver batch"));
    await queue;
    await Promise.all(reactions);
  };
};

type SlackInbox = {
  readonly ownerId: string | undefined;
  readonly print: (line: string) => void;
  readonly warn: (message: string) => void;
};

type Msg = {
  readonly ts?: string;
  readonly thread_ts?: string;
  readonly user?: string;
  readonly text?: string;
  readonly bot_id?: string;
  readonly app_id?: string;
  readonly bot_profile?: { readonly app_id?: string };
  readonly subtype?: string;
  readonly channel?: string;
};
type ThreadView = { readonly root_msg?: Msg & { readonly channel?: string }; readonly unread_replies?: readonly Msg[] };
type Counted = { readonly id: string; readonly has_unreads?: boolean; readonly mention_count?: number };

export type InboundOptions = SlackIdentity & {
  readonly threadsViewLimit?: number;
  /** Told when a call is skipped because this token cannot make it; the caller decides how often to repeat it. */
  readonly warn?: (message: string) => void;
};

/**
 * A user-token-only method (the threads view, the unread counts) answers a bot token `not_allowed_token_type` (#180).
 * That one refusal reads as an empty answer, so the ledger walk a bot token can do still runs; any other failure is
 * rethrown, because an inbox that goes quiet on a revoked token or a dead network hides exactly what must be seen.
 */
async function userTokenOnly(
  slack: Slack,
  method: string,
  params: Record<string, unknown>,
  skipped: string,
  warn: InboundOptions["warn"],
): Promise<Record<string, unknown>> {
  try {
    return await slack.call(method, params);
  } catch (e) {
    if (!(e instanceof MessengerError) || e.code !== "not_allowed_token_type") throw e;
    warn?.(
      `slack ${method}: not_allowed_token_type (a bot token); skipping ${skipped}, replies in own threads still arrive`,
    );
    return {};
  }
}

/**
 * What `conversations.replies` answers for a thread this token can no longer read: the conversation was deleted or
 * is out of reach (`channel_not_found`), the bot was removed from it (`not_in_channel`, seen live though not in the
 * method's documented list), or the root message is gone (`thread_not_found`). None of these heals by waiting, so the
 * thread leaves the ledger; a later `dori send` into it records it again. `missing_scope` is not here: it fails every
 * thread of a kind at once, a setup fault that must stay loud. Only a plain HTTP 200 refusal counts: a 429 or 5xx that
 * outlasted the retries says nothing about the thread, whatever its body names.
 */
const UNREADABLE_THREAD = new Set(["channel_not_found", "not_in_channel", "thread_not_found"]);

async function threadReplies(
  slack: Slack,
  ledger: ThreadLedger,
  t: LedgerThread,
  warn: InboundOptions["warn"],
): Promise<readonly Msg[]> {
  try {
    const r = (await slack.call("conversations.replies", {
      channel: t.channel,
      ts: t.rootTs,
      oldest: t.seenTs,
      inclusive: false,
      limit: 50,
    })) as { messages?: readonly Msg[] };
    return r.messages ?? [];
  } catch (e) {
    if (!(e instanceof MessengerError) || e.status !== 200 || !UNREADABLE_THREAD.has(e.code ?? "")) throw e;
    if (await ledger.forget(t))
      warn?.(
        `slack conversations.replies: ${e.code} for thread ${t.channel} ${t.rootTs}; dropped from the ledger, other threads still read`,
      );
    return [];
  }
}

export const pollSlackInbound = async (
  slack: Slack,
  ledger: ThreadLedger,
  opts: InboundOptions,
): Promise<Inbound[]> => {
  const out: Inbound[] = [];
  const seen = new Set<string>();
  const add = (i: Inbound) => {
    const k = `${i.channel}:${i.ts}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(i);
  };
  const fromOthers = (m: Msg) => fromOtherSlackIdentity(m, opts);

  const limit = opts.threadsViewLimit ?? 20;
  const view = (await userTokenOnly(
    slack,
    "subscriptions.thread.getView",
    { limit },
    "the threads view",
    opts.warn,
  )) as {
    threads?: readonly ThreadView[];
  };
  const walks: { readonly t: LedgerThread; readonly messages: readonly Msg[] }[] = [];
  for (const t of await ledger.list()) walks.push({ t, messages: await threadReplies(slack, ledger, t, opts.warn) });
  const counts = (await userTokenOnly(slack, "client.counts", {}, "the unread counts", opts.warn)) as {
    channels?: readonly Counted[];
    ims?: readonly Counted[];
    mpims?: readonly Counted[];
  };

  // Every Slack request is above and nothing is marked seen until all have answered: a poll that fails part way
  // leaves the ledger as it was, so neither the next poll nor Socket Mode skips a reply this one never printed.
  for (const t of view.threads ?? []) {
    const channel = t.root_msg?.channel;
    if (!channel) continue;
    for (const m of t.unread_replies ?? []) {
      if (!m.ts || !fromOthers(m)) continue;
      add({
        source: "threads-view",
        channel,
        ts: m.ts,
        threadTs: m.thread_ts,
        user: m.user,
        botId: m.bot_id,
        text: m.text,
      });
      if (m.thread_ts) await ledger.markSeen(channel, m.thread_ts, m.ts);
    }
  }

  const walked = walks.map(({ t, messages }) => {
    let newest = t.seenTs;
    const replies: (Msg & { readonly ts: string })[] = [];
    for (const m of messages) {
      if (!m.ts || !tsAfter(m.ts, t.seenTs)) continue;
      if (tsAfter(m.ts, newest)) newest = m.ts;
      if (fromOthers(m)) replies.push({ ...m, ts: m.ts });
    }
    return { t, newest, replies };
  });
  // Settled against the ledger as it is now, not as listed: Socket Mode may have heard a reply while Slack answered.
  const fresh = await ledger.walk(
    walked.map(({ t, newest, replies }) => ({ t, newest, ts: replies.map((m) => m.ts) })),
  );
  for (const [n, { t, replies }] of walked.entries())
    for (const m of replies.filter((m) => fresh[n]?.includes(m.ts)))
      add({
        source: "own-thread",
        channel: t.channel,
        ts: m.ts,
        threadTs: t.rootTs,
        user: m.user,
        botId: m.bot_id,
        text: m.text,
      });

  for (const c of [
    ...(counts.ims ?? []),
    ...(counts.mpims ?? []),
    ...(counts.channels ?? []).filter((c) => (c.mention_count ?? 0) > 0),
  ]) {
    if (c.has_unreads || (c.mention_count ?? 0) > 0)
      add({ source: "unread", channel: c.id, ts: "", text: `${c.mention_count ?? 0} mention(s), unread` });
  }
  return out;
};
