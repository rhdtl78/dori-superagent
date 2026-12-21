/** The ask record's types: what `dori ask` stores for a question and how it was answered or cancelled. */

export const ASK_KINDS = ["choice", "multi", "text", "approve"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export type AskSpec = {
  readonly id: string;
  readonly kind: AskKind;
  readonly question: string;
  readonly options: readonly string[];
  readonly allowOther: boolean;
  readonly body?: string | undefined;
  /** Context for the Slack copy only; the app card shows `body`. */
  readonly slackBody?: string | undefined;
  readonly notes?: readonly string[] | undefined;
  readonly recommend?: number | undefined;
};
export type AskPlace = { readonly channel: string; readonly ts: string };
/** `posted` decides which inbound relays the outcome; an app ask may also have a Slack copy. */
export type AskRecord = AskSpec & {
  readonly app?: { readonly threadId: number };
  readonly copyPending?: true | "unconfirmed";
  readonly settledCopy?: AskPlace;
  readonly threadTs?: string | undefined;
  /** Where the question is asked; asks stored before it existed have none (`dori ask repair --to` names it). */
  readonly channel?: string | undefined;
  readonly askedAt: string;
  readonly posted?: AskPlace;
};

/**
 * `other: true` marks the owner's own words (Slack's "Send other", `dori ask answer --other`, the hub's `other`): they are
 * the `choice`, or the last of `choices` after the options he picked, never an option of the ask.
 */
export type AskAnswer =
  | { readonly choice: string; readonly other?: true }
  | { readonly choices: readonly string[]; readonly other?: true }
  | { readonly text: string }
  | { readonly decision: "approve" | "deny"; readonly reason: string };
/**
 * `via` names the surface that answered or cancelled outside Slack (`dori ask answer --via`); a Slack click leaves it
 * out. `by` is who cancelled: the owner (his Slack click or a surface) or the lead (`dori ask cancel`). A cancel written
 * before `by` existed has none and was the lead's.
 */
export type AskOutcome =
  | { readonly answer: AskAnswer; readonly user: string; readonly at: string; readonly via?: string }
  | {
      readonly cancelled: true;
      readonly at: string;
      readonly by?: "owner" | "lead";
      readonly user?: string;
      readonly via?: string;
    };

export const ownerCancelled = (outcome: AskOutcome): boolean => "cancelled" in outcome && outcome.by === "owner";
