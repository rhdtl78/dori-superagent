/**
 * The Block Kit side of `dori ask`: the question message for each kind the omo TUI asks (one choice, several, free
 * text, approve or deny) and the message it becomes once answered or cancelled. Every block and action id carries the
 * ask id (`dori_ask:<id>:<part>`), so a click maps back to its question without guessing.
 */
import { optionDescription, optionInfoProblem, optionText } from "./slack-ask-options.ts";
import { type Block, bodyProblem, literal, mrkdwnBlocks } from "./slack-mrkdwn.ts";

export const ASK_KINDS = ["choice", "multi", "text", "approve"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export type AskSpec = {
  readonly id: string;
  readonly kind: AskKind;
  readonly question: string;
  readonly options: readonly string[];
  readonly allowOther: boolean;
  readonly body?: string | undefined;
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

export type AskAnswer =
  | { readonly choice: string; readonly other?: true }
  | { readonly choices: readonly string[] }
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

const PREFIX = "dori_ask";
/** Slack's limits: radio buttons and checkboxes hold 10 options, a static_select 100; an option's text is 75 chars. */
const MAX_RADIOS = 10;
const MAX_SELECT = 100;
const MAX_CHECKBOXES = 10;
const MAX_LABEL = 75;
const MAX_QUESTION = 3000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export const askActionId = (id: string, part: string): string => `${PREFIX}:${id}:${part}`;
export const isAskId = (id: string): boolean => ID.test(id);

export const parseAskActionId = (actionId: string): { readonly id: string; readonly part: string } | undefined => {
  const [prefix, id, ...part] = actionId.split(":");
  return prefix === PREFIX && id && ID.test(id) && part.length ? { id, part: part.join(":") } : undefined;
};

export const askProblem = (spec: AskSpec): string | undefined => {
  const { kind, options } = spec;
  if (!ID.test(spec.id)) return "--id must be 1-64 letters, digits, - or _";
  if (!spec.question.trim()) return "--question is empty";
  const questionMax = spec.body === undefined ? MAX_QUESTION : MAX_QUESTION - 2;
  if (spec.question.length > questionMax) return `--question is longer than ${questionMax} characters`;
  if (spec.allowOther && kind !== "choice") return "--allow-other is for --kind choice only";
  const body = spec.body === undefined ? undefined : bodyProblem(spec.body);
  if (body) return `--body: ${body}`;
  if (kind === "text" || kind === "approve") {
    if (options.length) return `--kind ${kind} takes no --option`;
    return spec.recommend === undefined ? undefined : `--kind ${kind} takes no --recommend`;
  }
  const [min, max] = kind === "choice" ? [2, MAX_SELECT] : [1, MAX_CHECKBOXES];
  if (options.length < min || options.length > max) return `--kind ${kind} needs ${min} to ${max} --option values`;
  if (options.some((o) => !o.trim() || o.length > MAX_LABEL)) return `each --option needs 1 to ${MAX_LABEL} characters`;
  if (new Set(options).size !== options.length) return "--option values must differ";
  return optionInfoProblem(spec);
};

const plain = (text: string) => ({ type: "plain_text", text, emoji: true });
const optionsOf = (spec: AskSpec) =>
  spec.options.map((_, i) => {
    const description = optionDescription(spec, i);
    return {
      text: plain(optionText(spec, i)),
      value: String(i),
      ...(description ? { description: plain(description) } : {}),
    };
  });
const button = (id: string, part: string, label: string, style?: "primary" | "danger"): Block => ({
  type: "button",
  action_id: askActionId(id, part),
  text: plain(label),
  value: part,
  ...(style ? { style } : {}),
});
const actions = (id: string, part: string, elements: readonly Block[]): Block => ({
  type: "actions",
  block_id: askActionId(id, part),
  elements,
});
/** An input block in a message: its value arrives in `state.values` when a button in the message is pressed. */
const input = (id: string, part: string, label: string, element: Block, optional = false): Block => ({
  type: "input",
  block_id: askActionId(id, part),
  optional,
  dispatch_action: false,
  label: plain(label),
  element: { ...element, action_id: askActionId(id, part) },
});
const questionBlock = (spec: AskSpec): Block => ({
  type: "section",
  block_id: askActionId(spec.id, "question"),
  text: { type: "mrkdwn", text: spec.body === undefined ? spec.question : `*${spec.question}*` },
});
const headBlocks = (spec: AskSpec): Block[] => [
  questionBlock(spec),
  ...(spec.body === undefined ? [] : mrkdwnBlocks(spec.body)),
];

/** Owner-only like every control; Slack shows the confirm dialog before the click is sent, so a slip settles nothing. */
const cancelButton = (id: string): Block => ({
  ...button(id, "cancel", "취소(답 안 함)"),
  confirm: {
    title: plain("이 질문에 답하지 않을까요?"),
    text: plain("질문을 닫고, 이 답을 기다리던 작업은 진행하지 않습니다."),
    confirm: plain("답 안 함"),
    deny: plain("돌아가기"),
    style: "danger",
  },
});

const controls = (spec: AskSpec): Block[] => {
  const { id, options } = spec;
  const cancel = cancelButton(id);
  const submit = actions(id, "submit-row", [button(id, "submit", "Submit", "primary"), cancel]);
  if (spec.kind === "multi")
    return [input(id, "checks", "Pick one or more", { type: "checkboxes", options: optionsOf(spec) }), submit];
  if (spec.kind === "text")
    return [input(id, "text", "Your answer", { type: "plain_text_input", multiline: true }), submit];
  if (spec.kind === "approve")
    return [
      input(id, "reason", "Reason (optional)", { type: "plain_text_input" }, true),
      actions(id, "decision", [
        button(id, "approve", "Approve", "primary"),
        button(id, "deny", "Deny", "danger"),
        cancel,
      ]),
    ];
  const other = spec.allowOther
    ? [
        input(id, "other", "Other answer", { type: "plain_text_input" }, true),
        actions(id, "other-row", [button(id, "other", "Send other")]),
      ]
    : [];
  if (options.length <= MAX_RADIOS)
    return [input(id, "choices", "Pick one", { type: "radio_buttons", options: optionsOf(spec) }), submit, ...other];
  const select = {
    type: "static_select",
    action_id: askActionId(id, "select"),
    placeholder: plain("Choose one"),
    options: optionsOf(spec),
  };
  return [actions(id, "choices", [select, cancel]), ...other];
};

/** The question alone, posted first: its controls are added once the message's place is recorded. */
/** Metadata on the posted question: `dori ask repair` finds a question whose post answer was lost by its id. */
export const ASK_EVENT = "dori_ask";

export const askPlaceholder = (spec: AskSpec) => ({
  text: spec.question,
  blocks: headBlocks(spec),
  metadata: { event_type: ASK_EVENT, event_payload: { ask_id: spec.id } },
});

export const askMessage = (spec: AskSpec): { readonly text: string; readonly blocks: readonly Block[] } => ({
  text: spec.question,
  blocks: [...headBlocks(spec), ...controls(spec)],
});

const MAX_SHOWN = 2_900;

export const answerSummary = (answer: AskAnswer): string => {
  if ("choice" in answer) return answer.other ? `Other: ${answer.choice}` : answer.choice;
  if ("choices" in answer) return answer.choices.join(", ");
  if ("text" in answer) return answer.text;
  const verdict = answer.decision === "approve" ? "Approved" : "Denied";
  return answer.reason ? `${verdict}: ${answer.reason}` : verdict;
};

const when = (at: string): string => `<!date^${Math.floor(Date.parse(at) / 1000)}^{date_short_pretty} {time}|${at}>`;

export const settledMessage = (
  ask: AskSpec,
  outcome: AskOutcome,
): { readonly text: string; readonly blocks: readonly Block[] } => {
  const byOwner = ownerCancelled(outcome);
  const shown =
    "answer" in outcome
      ? `*Answered:* ${literal(answerSummary(outcome.answer)).slice(0, MAX_SHOWN)}`
      : byOwner
        ? "*답 안 함*: 오너가 답하지 않기로 함"
        : "*Cancelled*: no answer is needed any more.";
  const surface = outcome.via ? literal(outcome.via) : undefined;
  const who =
    "answer" in outcome
      ? surface
        ? `${surface}에서 응답`
        : `<@${outcome.user}>`
      : surface
        ? `${surface}에서 취소`
        : outcome.user
          ? `<@${outcome.user}>`
          : undefined;
  const by = who ? `${who} · ${when(outcome.at)}` : when(outcome.at);
  return {
    text:
      "answer" in outcome
        ? `${ask.question} (answered: ${answerSummary(outcome.answer)})`
        : byOwner
          ? `${ask.question} (오너가 답하지 않기로 함)`
          : `${ask.question} (cancelled)`,
    blocks: [
      ...headBlocks(ask),
      { type: "section", block_id: askActionId(ask.id, "outcome"), text: { type: "mrkdwn", text: shown } },
      { type: "context", elements: [{ type: "mrkdwn", text: by }] },
    ],
  };
};

export const EMPTY_HINT: Readonly<Record<string, string>> = {
  multi: "Pick at least one option, then press Submit.",
  text: "Type an answer, then press Submit.",
  choice: "Pick an option and press Submit, or type the other answer and press Send other.",
};
