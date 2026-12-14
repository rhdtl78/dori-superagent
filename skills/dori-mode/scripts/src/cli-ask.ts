/** dori ask: a question with Slack controls; `dori inbound slack --socket` hears the answer. */
import { bodyOf } from "./cli-body.ts";
import { type Command, die } from "./cli-context.ts";
import { guardText, MessengerError, type RetryPolicy } from "./messenger/http.ts";
import { slackClient } from "./cli-messenger.ts";
import {
  ASK_EVENT,
  ASK_KINDS,
  type AskKind,
  type AskPlace,
  type AskRecord,
  type AskSpec,
  askMessage,
  askPlaceholder,
  askProblem,
  isAskId,
  ownerCancelled,
  settledMessage,
} from "./messenger/slack-ask-blocks.ts";
import { AskStore, waitForOutcome } from "./messenger/slack-ask.ts";
import { AskAnswerError, answerElsewhere } from "./messenger/slack-ask-elsewhere.ts";
import type { Slack } from "./messenger/slack.ts";
import { ThreadLedger } from "./messenger/thread-ledger.ts";
import { iso, realClock } from "./run.ts";

const isKind = (kind: string): kind is AskKind => (ASK_KINDS as readonly string[]).includes(kind);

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
  const slack = slackClient();
  if (!store.outcome(id)) store.settle(id, { cancelled: true, by: "lead", at: iso(realClock) });
  const outcome = store.outcome(id) ?? die(`ask ${id} has no outcome after cancelling`);
  if (!("cancelled" in outcome)) die(`${id} is already answered`);
  await timed(slack, "chat.update", { ...posted, ...settledMessage(ask, outcome) });
  console.log(`CANCELLED ${id}`);
};

/** Answers, or with --cancel declines, an open ask from another surface; `dori inbound slack` relays it like a click. */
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

/** `--option-note N=TEXT`: a one-line note shown with option N (1-based); the option's label stays what is answered. */
const optionNotes = (entries: readonly string[], count: number): string[] | undefined => {
  const notes = Array.from({ length: count }, () => "");
  const seen = new Set<number>();
  for (const entry of entries) {
    const at = entry.indexOf("=");
    const number = Number(entry.slice(0, at));
    if (at < 1 || !Number.isInteger(number) || number < 1 || number > count || seen.has(number))
      die(`--option-note must be N=TEXT, once per option number from 1 to ${count}`);
    seen.add(number);
    notes[number - 1] = entry.slice(at + 1).trim();
  }
  return notes.some(Boolean) ? notes : undefined;
};

const ask: Command = async (cli) => {
  const { key, need, opt, strings, values, config } = cli;
  if (key === "cancel") return await cancel(cli);
  if (key === "answer") return await answer(cli);
  if (key === "repair") return await repair(cli);
  if (key !== "slack") die("ask needs slack, answer, cancel or repair");
  const kind = need("kind");
  if (!isKind(kind)) die(`--kind must be one of ${ASK_KINDS.join(", ")}`);
  const options = strings("option").map((o) => o.trim());
  const recommend = opt("recommend");
  const spec: AskSpec = {
    id: opt("id") || `ask-${realClock.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    kind: kind as AskKind,
    question: need("question"),
    options,
    allowOther: values["allow-other"] === true,
    body: await bodyOf(cli, true),
    notes: optionNotes(strings("option-note"), options.length),
    recommend: values["recommend"] === undefined ? undefined : Number(recommend) - 1,
  };
  const timeout = opt("timeout");
  const timeoutS = timeout === undefined ? undefined : Number(timeout);
  if (timeoutS !== undefined && !(timeoutS > 0)) die("--timeout must be a number of seconds above 0");
  if (timeoutS !== undefined && values["wait"] !== true) die("--timeout is for --wait");
  const problem = askProblem(spec);
  if (problem) die(problem);
  for (const text of [spec.body, ...(spec.notes ?? [])]) if (text) guardText(text);
  const channel = need("to");
  const threadTs = values["thread"] === undefined ? undefined : opt("thread") || die("--thread is empty: leave it out");
  const slack = slackClient();
  const store = new AskStore(config.stateDir);
  if (!store.reserve({ ...spec, channel, threadTs, askedAt: iso(realClock) }))
    die(`ask ${spec.id} already exists; pick another --id`);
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
    // Slack refused it: nothing was posted. Otherwise (no answer in time) the question may be in Slack already.
    if (e instanceof MessengerError && e.status === 200 && e.code) {
      store.release(spec.id);
      throw e;
    }
    return die(`ask ${spec.id}: no answer from Slack (${errorText(e)}); it may be posted: dori ask repair ${spec.id}`);
  }
  const posted = { channel: String(reply["channel"] ?? channel), ts: String(reply["ts"]) };
  store.markPosted(spec.id, posted);
  await finish(slack, config.stateDir, store, spec, posted, threadTs);
  console.log(`ASKED ${spec.id} ${posted.ts}`);
  if (values["wait"] !== true) return;
  const outcome = await waitForOutcome(store, spec.id, realClock, timeoutS === undefined ? undefined : timeoutS * 1000);
  if (!outcome) die(`TIMEOUT ${spec.id}`, 2);
  else if (ownerCancelled(outcome)) die(`CANCELLED_BY_OWNER ${spec.id}`, 4);
  else if ("cancelled" in outcome) die(`CANCELLED ${spec.id}`, 3);
  else console.log(JSON.stringify(outcome.answer));
};

export const askCommands: Readonly<Record<string, Command>> = { ask };
