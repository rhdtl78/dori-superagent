/**
 * The owner declining to answer: his "취소(답 안 함)" click in Slack, or `dori ask answer --cancel --via` from another
 * surface, settles the ask as cancelled by the owner and prints INBOUND_CANCELLED, so the lead learns that the work
 * waiting on the answer is not to be done. The lead's own `dori ask cancel` prints nothing: the lead already knows.
 */
import { iso } from "../run.ts";
import { settledMessage } from "./slack-ask-blocks.ts";
import type { AskOutcome, AskPlace, AskRecord } from "./slack-ask-types.ts";
import type { AskDeps } from "./slack-ask.ts";

export const askCancelledLine = (ask: AskRecord, at: AskPlace, via: string): string =>
  `INBOUND_CANCELLED ${ask.id} ${at.channel} ${at.ts} ${JSON.stringify({ by: "owner", via })}`;

/** The owner's cancel click on an open ask, already checked to come from the owner and from the ask's own message. */
export const cancelByOwner = async (deps: AskDeps, ask: AskRecord, at: AskPlace, user: string): Promise<void> => {
  const outcome: AskOutcome = { cancelled: true, by: "owner", user, at: iso(deps.clock) };
  if (!deps.store.settle(ask.id, outcome)) return deps.note(`dori ask: ${ask.id} is already settled; click ignored`);
  deps.print(askCancelledLine(ask, at, "slack"));
  await deps.slack.call("chat.update", { ...at, ...settledMessage(ask, outcome) });
};
