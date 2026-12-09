/**
 * The Block Kit side of `dori ask`: the question message for each kind the omo TUI asks (one choice, several, free
 * text, approve or deny) and the message it becomes once answered or cancelled. Every block and action id carries the
 * ask id (`dori_ask:<id>:<part>`), so a click maps back to its question without guessing.
 */
export const ASK_KINDS = ["choice", "multi", "text", "approve"] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export type AskSpec = {
  readonly id: string;
  readonly kind: AskKind;
  readonly question: string;
  readonly options: readonly string[];
  readonly allowOther: boolean;
};
export type AskPlace = { readonly channel: string; readonly ts: string };
/** Stored before the message is posted, so the id is taken once; `posted` is where Slack put the message. */
export type AskRecord = AskSpec & {
  readonly threadTs?: string | undefined;
  readonly askedAt: string;
  readonly posted?: AskPlace;
};

export type AskAnswer =
  | { readonly choice: string; readonly other?: true }
  | { readonly choices: readonly string[] }
  | { readonly text: string }
  | { readonly decision: "approve" | "deny"; readonly reason: string };
export type AskOutcome =
  | { readonly answer: AskAnswer; readonly user: string; readonly at: string }
  | { readonly cancelled: true; readonly at: string };

type Block = Record<string, unknown>;

const PREFIX = "dori_ask";
/** Slack's limits: 5 buttons read well in a row, a static_select holds 100 options, checkboxes 10, a label 75 chars. */
const MAX_BUTTONS = 5;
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
  if (spec.question.length > MAX_QUESTION) return `--question is longer than ${MAX_QUESTION} characters`;
  if (spec.allowOther && kind !== "choice") return "--allow-other is for --kind choice only";
  if (kind === "text" || kind === "approve") return options.length ? `--kind ${kind} takes no --option` : undefined;
  const [min, max] = kind === "choice" ? [2, MAX_SELECT] : [1, MAX_CHECKBOXES];
  if (options.length < min || options.length > max) return `--kind ${kind} needs ${min} to ${max} --option values`;
  if (options.some((o) => !o.trim() || o.length > MAX_LABEL)) return `each --option needs 1 to ${MAX_LABEL} characters`;
  if (new Set(options).size !== options.length) return "--option values must differ";
  return undefined;
};

const plain = (text: string) => ({ type: "plain_text", text, emoji: true });
const optionsOf = (labels: readonly string[]) => labels.map((label, i) => ({ text: plain(label), value: String(i) }));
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
  text: { type: "mrkdwn", text: spec.question },
});

const controls = (spec: AskSpec): Block[] => {
  const { id, options } = spec;
  if (spec.kind === "multi")
    return [
      input(id, "checks", "Pick one or more", { type: "checkboxes", options: optionsOf(options) }),
      actions(id, "submit-row", [button(id, "submit", "Submit", "primary")]),
    ];
  if (spec.kind === "text")
    return [
      input(id, "text", "Your answer", { type: "plain_text_input", multiline: true }),
      actions(id, "submit-row", [button(id, "submit", "Submit", "primary")]),
    ];
  if (spec.kind === "approve")
    return [
      input(id, "reason", "Reason (optional)", { type: "plain_text_input" }, true),
      actions(id, "decision", [button(id, "approve", "Approve", "primary"), button(id, "deny", "Deny", "danger")]),
    ];
  const pick =
    options.length <= MAX_BUTTONS
      ? options.map((label, i) => button(id, `choice:${i}`, label))
      : [
          {
            type: "static_select",
            action_id: askActionId(id, "select"),
            placeholder: plain("Choose one"),
            options: optionsOf(options),
          },
        ];
  const other = spec.allowOther
    ? [
        input(id, "other", "Other answer", { type: "plain_text_input" }, true),
        actions(id, "other-row", [button(id, "other", "Send other")]),
      ]
    : [];
  return [actions(id, "choices", pick), ...other];
};

/** The question alone, posted first: its controls are added once the message's place is recorded. */
export const askPlaceholder = (spec: AskSpec): { readonly text: string; readonly blocks: readonly Block[] } => ({
  text: spec.question,
  blocks: [questionBlock(spec)],
});

export const askMessage = (spec: AskSpec): { readonly text: string; readonly blocks: readonly Block[] } => ({
  text: spec.question,
  blocks: [questionBlock(spec), ...controls(spec)],
});

/** Owner text and labels are shown as typed, never as Slack markup or a mention. */
const literal = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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
  const shown =
    "answer" in outcome
      ? `*Answered:* ${literal(answerSummary(outcome.answer)).slice(0, MAX_SHOWN)}`
      : "*Cancelled*: no answer is needed any more.";
  const by = "answer" in outcome ? `<@${outcome.user}> · ${when(outcome.at)}` : when(outcome.at);
  return {
    text:
      "answer" in outcome
        ? `${ask.question} (answered: ${answerSummary(outcome.answer)})`
        : `${ask.question} (cancelled)`,
    blocks: [
      questionBlock(ask),
      { type: "section", block_id: askActionId(ask.id, "outcome"), text: { type: "mrkdwn", text: shown } },
      { type: "context", elements: [{ type: "mrkdwn", text: by }] },
    ],
  };
};

export const EMPTY_HINT: Readonly<Record<string, string>> = {
  multi: "Pick at least one option, then press Submit.",
  text: "Type an answer, then press Submit.",
  choice: "Type the other answer first, then press Send other.",
};
