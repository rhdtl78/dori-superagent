/**
 * Answers and owner cancels given outside Slack (`dori ask answer --via`, e.g. the owner's kiosk): settled once with the
 * surface recorded, never as a Slack user, then relayed by the inbound for the posted place with the line a click prints plus `via`.
 */
import { type Clock, iso } from "../run.ts";
import { isAskId, settledMessage } from "./slack-ask-blocks.ts";
import type { AskAnswer, AskOutcome, AskRecord } from "./slack-ask-types.ts";
import { type AskDeps, type AskStore, askAnswerLine } from "./slack-ask.ts";
import { askCancelledLine } from "./slack-ask-cancel.ts";

export class AskAnswerError extends Error {}

const VIA = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The hub's cap on the owner's own words (dori-app `MAX_TEXT`), so whatever the hub takes is taken here too. */
const MAX_OTHER = 8_000;

/** His own words only where the ask allows them, and never echoed: they may hold anything he typed. */
const otherProblem = (ask: AskRecord, words: string): string | undefined => {
  if (!ask.allowOther) return `ask ${ask.id} does not take --other`;
  if (!words.trim()) return "--other is empty";
  return words.length > MAX_OTHER ? `--other is longer than ${MAX_OTHER} characters` : undefined;
};

/** Why `answer` cannot answer `ask`: it must be of the ask's kind and use only the ask's own options. */
const answerProblem = (ask: AskRecord, answer: AskAnswer): string | undefined => {
  if (ask.kind === "approve") return "decision" in answer ? undefined : "an approve ask takes --decision approve|deny";
  if (ask.kind === "text") return "text" in answer && answer.text.trim() ? undefined : "a text ask takes --text";
  if (ask.kind === "choice") {
    if (!("choice" in answer)) return "a choice ask takes one --choice";
    if (answer.other) return otherProblem(ask, answer.choice);
    return ask.options.includes(answer.choice) ? undefined : `--choice must be one of the ask's options`;
  }
  if (!("choices" in answer) || (!answer.choices.length && !answer.other))
    return "a multi ask takes one or more --choice";
  const picked = answer.other ? answer.choices.slice(0, -1) : answer.choices;
  if (new Set(picked).size !== picked.length) return "--choice values must differ";
  if (!picked.every((c) => ask.options.includes(c))) return "every --choice must be one of the ask's options";
  return answer.other ? otherProblem(ask, answer.choices.at(-1) ?? "") : undefined;
};

/**
 * The answer as the hub stores it (dori-app #180): options in the ask's order, his own words trimmed and last with
 * `other: true`; words that name an option are that option.
 */
const settledAnswer = (ask: AskRecord, answer: AskAnswer): AskAnswer => {
  if ("choices" in answer) {
    const words = answer.other ? answer.choices.at(-1)?.trim() : undefined;
    const picked = answer.other ? answer.choices.slice(0, -1) : answer.choices;
    const choices = ask.options.filter((o) => picked.includes(o) || o === words);
    return words === undefined || ask.options.includes(words)
      ? { choices }
      : { choices: [...choices, words], other: true };
  }
  if (!("choice" in answer) || !answer.other) return answer;
  const words = answer.choice.trim();
  return ask.options.includes(words) ? { choice: words } : { choice: words, other: true };
};

/**
 * Settles an open, posted ask with an answer, or the owner's "cancel", given on another surface (`via`, e.g. a kiosk),
 * never as a Slack user: the outcome records the surface, and inbound relays it like a click. Throws
 * AskAnswerError when the ask is unknown, not posted yet, already settled, or the answer does not fit it.
 */
export const answerElsewhere = (
  store: AskStore,
  id: string,
  answer: AskAnswer | "cancel",
  via: string,
  clock: Clock,
): AskOutcome => {
  if (!VIA.test(via)) throw new AskAnswerError("--via must be 1-32 lowercase letters, digits or -");
  if (!isAskId(id)) throw new AskAnswerError(`not an ask id: ${id}`);
  const ask = store.read(id);
  if (!ask) throw new AskAnswerError(`no stored question ${id}`);
  if (!ask.posted) throw new AskAnswerError(`ask ${id} is still being posted`);
  if (store.outcome(id)) throw new AskAnswerError(`${id} is already settled`);
  let outcome: AskOutcome;
  if (answer === "cancel") outcome = { cancelled: true, by: "owner", via, at: iso(clock) };
  else {
    const problem = answerProblem(ask, answer);
    if (problem) throw new AskAnswerError(problem);
    outcome = { answer: settledAnswer(ask, answer), user: via, via, at: iso(clock) };
  }
  // Marked first: a crash after the settle still leaves it for the relay; a click that settles first is skipped there.
  store.markVia(id, via);
  if (!store.settle(id, outcome)) throw new AskAnswerError(`${id} is already settled`);
  return outcome;
};

type AppRelay = Pick<AskDeps, "store" | "clock"> & { print: (line: string) => Promise<void> };

/** App relay is at-least-once: a crash after stdout but before the receipt replays the same ask id on restart.
 * The lead reads its settled outcome and applies that decision once, even when it sees the notice twice. */
export const relayAnswersElsewhere = (deps: Omit<AskDeps, "ownerId"> | AppRelay) => async (): Promise<void> => {
  const appInbound = !("slack" in deps);
  for (const id of deps.store.unrelayed()) {
    const ask = deps.store.read(id);
    if (!ask?.posted || ask.copyPending === true || (ask.posted.channel === "app") !== appInbound) continue;
    const outcome = deps.store.outcome(id);
    if (!outcome) continue;
    if (outcome.via === undefined) {
      deps.store.markRelayed(id, iso(deps.clock));
      continue;
    }
    const line =
      "answer" in outcome
        ? askAnswerLine(ask, ask.posted, { ...outcome.answer, via: outcome.via })
        : askCancelledLine(ask, ask.posted, outcome.via);
    if (appInbound) {
      await deps.store.withLock(id, async () => {
        if (deps.store.relayed(id) || deps.store.read(id)?.posted?.channel !== "app") return;
        await deps.print(line);
        deps.store.markRelayed(id, iso(deps.clock));
      });
      continue;
    }
    if (!deps.store.markRelayed(id, iso(deps.clock))) continue;
    deps.print(line);
    await deps.slack
      .call("chat.update", { ...ask.posted, ...settledMessage(ask, outcome) })
      .catch((e: unknown) =>
        deps.note(`dori ask: ${id} relayed, but chat.update failed: ${e instanceof Error ? e.message : String(e)}`),
      );
  }
};
