/**
 * What `dori ask` shows for each option of a radio, checkbox or dropdown list: its label with a recommended marker as the option
 * text and a one-line note as its description. Slack wraps both but cuts each at 75 characters, so a longer one is
 * refused instead of being cut off.
 */
export type OptionInfo = {
  readonly options: readonly string[];
  readonly notes?: readonly string[] | undefined;
  readonly recommend?: number | undefined;
};

export const MAX_OPTION_TEXT = 75;
const RECOMMENDED = "recommended";

export const optionText = (info: OptionInfo, i: number): string =>
  `${info.options[i]}${info.recommend === i ? ` (${RECOMMENDED})` : ""}`;

export const optionDescription = (info: OptionInfo, i: number): string | undefined => info.notes?.[i] || undefined;

export const optionInfoProblem = (info: OptionInfo): string | undefined => {
  const { options, notes, recommend } = info;
  if (recommend !== undefined && !(Number.isInteger(recommend) && recommend >= 0 && recommend < options.length))
    return `--recommend must be an option number from 1 to ${options.length}`;
  if (options.some((_, i) => optionText(info, i).length > MAX_OPTION_TEXT))
    return `an --option, with its recommended marker, is at most ${MAX_OPTION_TEXT} characters`;
  return notes?.some((note) => note.length > MAX_OPTION_TEXT)
    ? `an --option-note is at most ${MAX_OPTION_TEXT} characters`
    : undefined;
};
