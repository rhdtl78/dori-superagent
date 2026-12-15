import { askInput, askTarget } from "./cli-ask-input.ts";
import { type Cli, type Command, die } from "./cli-context.ts";
import { MessengerError, type RetryPolicy } from "./messenger/http.ts";
import { slackClient } from "./cli-messenger.ts";
import {
  ASK_EVENT,
  type AskPlace,
  type AskRecord,
  type AskSpec,
  askMessage,
  askPlaceholder,
  isAskId,
  ownerCancelled,
  settledMessage,
} from "./messenger/slack-ask-blocks.ts";
import { AskStore, waitForOutcome } from "./messenger/slack-ask.ts";
import { AskAnswerError, answerElsewhere } from "./messenger/slack-ask-elsewhere.ts";
import type { Slack } from "./messenger/slack.ts";
import { ThreadLedger } from "./messenger/thread-ledger.ts";
import { iso, realClock } from "./run.ts";

// Every Slack call on the ask path ends in time: a hung answer must not leave the lead's process stuck.
const ASK_CALL_MS = Number(process.env["DORI_ASK_SLACK_TIMEOUT_MS"] ?? 20_000);
const timed = (slack: Slack, method: string, params: Record<string, unknown>, retry?: RetryPolicy) =>
  slack.call(method, params, AbortSignal.timeout(ASK_CALL_MS), retry);
// A post is never retried: a 5xx or a lost answer may come after Slack already posted it (`dori ask repair` decides).
const ONCE: RetryPolicy = { attempts: 1, baseMs: 0, maxMs: 0 };
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** After the place is on disk: the thread ledger, then the controls. Without controls the ask is still answerable elsewhere. */
const finish = async (
  slack: Slack,
  stateDir: string,
  store: AskStore,
  spec: AskSpec,
  posted: AskPlace,
  threadTs?: string,
) => {
  await new ThreadLedger(`${stateDir}/slack-threads.json`)
    .record(posted.channel, threadTs ?? posted.ts, posted.ts)
    .catch((e: unknown) => console.error(`dori ask: thread ledger: ${errorText(e)}`));
  // An ask already answered or cancelled gets its settled message, never the controls again.
  const settled = store.outcome(spec.id);
  if (settled) return void (await timed(slack, "chat.update", { ...posted, ...settledMessage(spec, settled) }));
  await timed(slack, "chat.update", { ...posted, ...askMessage(spec) }).catch((e: unknown) =>
    die(
      `ask ${spec.id} was posted without its controls (${errorText(e)}); it can be answered in the app; dori ask repair ${spec.id}`,
    ),
  );
  // A cancel that settled while the controls were on their way may have updated the message first; read the outcome
  // only now, so either that cancel's own update comes after ours or this one restores its settled message.
  const early = store.outcome(spec.id);
  if (early) await timed(slack, "chat.update", { ...posted, ...settledMessage(spec, early) });
};

/** Finishes a half-posted ask: finds the question by its id when its place was never recorded, then adds the controls. */
const repair: Command = async ({ positionals, opt, config }) => {
  const id = positionals[1] ?? die("ask repair needs the ask id");
  if (!isAskId(id)) die(`not an ask id: ${id}`);
  const store = new AskStore(config.stateDir);
  const ask = store.read(id) ?? die(`no stored question ${id}`);
  if (ask.posted?.channel === "app") return console.log(`REPAIRED ${id} ${ask.posted.ts}`);
  const slack = slackClient();
  let posted = ask.posted;
  if (!posted) {
    const channel = ask.channel ?? opt("to") ?? die(`ask ${id} does not record its channel; give --to CHANNEL`);
    const found = await findQuestion(slack, ask, channel);
    if (!found) return die(`ask ${id} is not in Slack: nothing was posted; ask again with another --id`);
    posted = { channel, ts: found };
    store.markPosted(id, posted);
  }
  await finish(slack, config.stateDir, store, ask, posted, ask.threadTs);
  console.log(`REPAIRED ${id} ${posted.ts}`);
};

type Listed = {
  ts: string;
  text?: string;
  user?: string;
  metadata?: { event_type?: string; event_payload?: { ask_id?: unknown } };
};

/**
 * The question's ts in the channel (or its thread) since it was asked, every page read: by its ask id, or, for an ask
 * posted before questions carried one, by the bot's own message with the question's text.
 */
const findQuestion = async (slack: Slack, ask: AskRecord, channel: string): Promise<string | undefined> => {
  const bot = String((await timed(slack, "auth.test", {}))["user_id"] ?? "");
  const oldest = (Date.parse(ask.askedAt) / 1000 - 60).toFixed(6);
  const method = ask.threadTs ? "conversations.replies" : "conversations.history";
  const byText: string[] = [];
  let cursor: string | undefined;
  do {
    const params = {
      channel,
      oldest,
      include_all_metadata: true,
      limit: 200,
      ...(ask.threadTs ? { ts: ask.threadTs } : {}),
      ...(cursor ? { cursor } : {}),
    };
    const page = await timed(slack, method, params);
    for (const m of (page["messages"] ?? []) as Listed[]) {
      if (m.metadata?.event_type === ASK_EVENT && m.metadata.event_payload?.ask_id === ask.id) return m.ts;
      if (!m.metadata && m.user === bot && m.text === ask.question) byText.push(m.ts);
    }
    cursor = (page["response_metadata"] as { next_cursor?: string } | undefined)?.next_cursor || undefined;
  } while (cursor);
  // Only an unambiguous text match counts: two equal questions could be two asks.
  return byText.length === 1 ? byText[0] : undefined;
};

/** The lead's cancel; run again after a failed chat.update, it repeats only the update. */
const cancel: Command = async ({ positionals, config }) => {
  const id = positionals[1] ?? die("ask cancel needs the ask id");
  if (!isAskId(id)) die(`not an ask id: ${id}`);
  const store = new AskStore(config.stateDir);
  const ask = store.read(id) ?? die(`no stored question ${id}`);
  const posted = ask.posted ?? die(`ask ${id} is still being posted; cancel it once ASKED is printed`);
  const slack = posted.channel === "app" ? undefined : slackClient();
  if (!store.outcome(id)) store.settle(id, { cancelled: true, by: "lead", at: iso(realClock) });
  const outcome = store.outcome(id) ?? die(`ask ${id} has no outcome after cancelling`);
  if (!("cancelled" in outcome)) die(`${id} is already answered`);
  if (slack) await timed(slack, "chat.update", { ...posted, ...settledMessage(ask, outcome) });
  console.log(`CANCELLED ${id}`);
};

/** Answers, or with --cancel declines, an open ask from another surface. */
const answer: Command = async ({ positionals, strings, need, values, config }) => {
  const id = positionals[1] ?? die("ask answer needs the ask id");
  const store = new AskStore(config.stateDir);
  const kind = store.read(id)?.kind;
  const choices = strings("choice");
  const cancelling = values["cancel"] === true;
  if (cancelling && ["decision", "reason", "choice", "text"].some((f) => values[f] !== undefined))
    die("--cancel takes no answer");
  const given = cancelling
    ? ("cancel" as const)
    : kind === "approve"
      ? { decision: need("decision") as "approve" | "deny", reason: (strings("reason")[0] ?? "").trim() }
      : kind === "text"
        ? { text: need("text") }
        : kind === "choice"
          ? { choice: choices.length === 1 ? (choices[0] as string) : die("a choice ask takes exactly one --choice") }
          : { choices };
  if (given !== "cancel" && "decision" in given && given.decision !== "approve" && given.decision !== "deny")
    die("--decision must be approve or deny");
  try {
    answerElsewhere(store, id, given, need("via"), realClock);
  } catch (e) {
    if (e instanceof AskAnswerError) die(e.message);
    throw e;
  }
  console.log(cancelling ? `CANCELLED ${id}` : `ANSWERED ${id}`);
};

const post = async (cli: Cli, spec: AskSpec, store: AskStore): Promise<AskPlace> => {
  const target = await askTarget(cli);
  const { channel, threadTs } = target;
  const destination = target.posted && channel === "app" ? { local: target.posted } : { slack: slackClient() };
  if (!store.reserve({ ...spec, ...target, askedAt: iso(realClock) }))
    die(`ask ${spec.id} already exists; pick another --id`);
  if (destination.local) return destination.local;
  const { slack } = destination;
  // The question goes out without controls; they are added once its place is on disk, so no click can come first.
  let reply: Record<string, unknown>;
  try {
    reply = await timed(
      slack,
      "chat.postMessage",
      { channel, ...askPlaceholder(spec), ...(threadTs ? { thread_ts: threadTs } : {}) },
      ONCE,
    );
  } catch (e) {
    // The owner may already have answered in the app. A failed copy must never release that ask.
    if (target.posted) {
      console.error(`dori ask: ${spec.id} is in the app; Slack copy unconfirmed (${errorText(e)})`);
      return target.posted;
    }
    // Slack refused it: nothing was posted. Otherwise (no answer in time) the question may be in Slack already.
    if (e instanceof MessengerError && e.status === 200 && e.code) {
      store.release(spec.id);
      throw e;
    }
    return die(`ask ${spec.id}: no answer from Slack (${errorText(e)}); it may be posted: dori ask repair ${spec.id}`);
  }
  const posted = { channel: String(reply["channel"] ?? channel), ts: String(reply["ts"]) };
  store.markPosted(spec.id, posted);
  await finish(slack, cli.config.stateDir, store, spec, posted, threadTs);
  return posted;
};

const ask: Command = async (cli) => {
  const { key, values, config } = cli;
  if (key === "cancel") return await cancel(cli);
  if (key === "answer") return await answer(cli);
  if (key === "repair") return await repair(cli);
  if (key !== "slack" && key !== "app") die("ask needs app, slack, answer, cancel or repair");
  const { spec, timeoutS } = await askInput(cli);
  const store = new AskStore(config.stateDir);
  const posted = await post(cli, spec, store);
  console.log(`ASKED ${spec.id} ${posted.ts}`);
  if (values["wait"] !== true) return;
  const outcome = await waitForOutcome(store, spec.id, realClock, timeoutS === undefined ? undefined : timeoutS * 1000);
  if (!outcome) die(`TIMEOUT ${spec.id}`, 2);
  else if (ownerCancelled(outcome)) die(`CANCELLED_BY_OWNER ${spec.id}`, 4);
  else if ("cancelled" in outcome) die(`CANCELLED ${spec.id}`, 3);
  else console.log(JSON.stringify(outcome.answer));
};

export const askCommands: Readonly<Record<string, Command>> = { ask };
