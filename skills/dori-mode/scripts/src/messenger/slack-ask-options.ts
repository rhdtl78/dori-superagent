/**
 * What `dori ask` shows beside each option: a one-line note and a recommended marker. Buttons carry no description, so
 * up to five of them get a numbered list above the row; checkboxes and a static_select take Slack's own description,
 * which Slack cuts at 75 characters.
 */
import type { Block } from "./slack-mrkdwn.ts";

export type OptionInfo = {
  readonly options: readonly string[];
  readonly notes?: readonly string[] | undefined;
  readonly recommend?: number | undefined;
};

export const MAX_LISTED_NOTE = 300;
export const MAX_DESCRIPTION = 75;
const RECOMMENDED = "Recommended";

export const hasOptionInfo = (info: OptionInfo): boolean =>
  Boolean(info.notes?.some(Boolean)) || info.recommend !== undefined;

export const describeOption = (info: OptionInfo, i: number): string | undefined => {
  const note = info.notes?.[i];
  const marked = info.recommend === i;
  return marked ? (note ? `${RECOMMENDED} - ${note}` : RECOMMENDED) : note || undefined;
};

export const optionListBlock = (info: OptionInfo): Block => ({
  type: "section",
  text: {
    type: "mrkdwn",
    text: info.options
      .map((label, i) => {
        const note = info.notes?.[i];
        const marker = info.recommend === i ? ` (${RECOMMENDED.toLowerCase()})` : "";
        return `*${i + 1}. ${label}*${marker}${note ? `\n${note}` : ""}`;
      })
      .join("\n\n"),
  },
});

export const optionInfoProblem = (info: OptionInfo, listed: boolean): string | undefined => {
  const { options, notes, recommend } = info;
  if (notes && notes.length !== options.length) return "each --option takes at most one note, written LABEL::NOTE";
  if (recommend !== undefined && !(Number.isInteger(recommend) && recommend >= 0 && recommend < options.length))
    return `--recommend must be an option number from 1 to ${options.length}`;
  const longest = Math.max(
    0,
    ...options.map((_, i) => (listed ? (notes?.[i] ?? "") : (describeOption(info, i) ?? "")).length),
  );
  const cap = listed ? MAX_LISTED_NOTE : MAX_DESCRIPTION;
  return longest > cap ? `an option note, with its recommended marker, is at most ${cap} characters here` : undefined;
};
