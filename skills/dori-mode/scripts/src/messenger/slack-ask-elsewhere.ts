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

/** Why `answer` cannot answer `ask`: it must be of the ask's kind and use only the ask's own options. */
const answerProblem = (ask: AskRecord, answer: AskAnswer): string | undefined => {
  if (ask.kind === "approve") return "decision" in answer ? undefined : "an approve ask takes --decision approve|deny";
  if (ask.kind === "text") return "text" in answer && answer.text.trim() ? undefined : "a text ask takes --text";
  if (ask.kind === "choice") {
    if (!("choice" in answer) || answer.other) return "a choice ask takes one --choice";
    return ask.options.includes(answer.choice) ? undefined : `--choice must be one of the ask's options`;
  }
  if (!("choices" in answer) || !answer.choices.length) return "a multi ask takes one or more --choice";
  if (new Set(answer.choices).size !== answer.choices.length) return "--choice values must differ";
  return answer.choices.every((c) => ask.options.includes(c))
    ? undefined
    : "every --choice must be one of the ask's options";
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
    const ordered = "choices" in answer ? { choices: ask.options.filter((o) => answer.choices.includes(o)) } : answer;
    outcome = { answer: ordered, user: via, via, at: iso(clock) };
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
