/**
 * A lead's multi-line text as Slack mrkdwn section blocks: one block per paragraph, lists as bullets, bold as Slack
 * writes it, code fences untouched. Slack reads a section's text up to 3000 characters and a message up to 50 blocks.
 */
export type Block = Record<string, unknown>;

const MAX_SECTION = 2_900;
export const MAX_BODY_BLOCKS = 40;

const lineToMrkdwn = (line: string): string =>
  line
    .replace(/^(\s*)#{1,6}\s+(.*\S)\s*$/, "$1*$2*")
    .replace(/^(\s*)[-*+]\s+/, "$1• ")
    .replace(/\*\*(.+?)\*\*/g, "*$1*");

/** Markdown the lead writes naturally (`**bold**`, `- item`, `# heading`) in Slack's dialect; fenced code is kept as is. */
export const toMrkdwn = (text: string): string => {
  let fenced = false;
  return text
    .replaceAll("\r\n", "\n")
    .trim()
    .split("\n")
    .map((line) => {
      if (line.trimStart().startsWith("```")) fenced = !fenced;
      return fenced || line.trimStart().startsWith("```") ? line : lineToMrkdwn(line).trimEnd();
    })
    .join("\n");
};

const paragraphs = (mrkdwn: string): string[] => {
  const found: string[][] = [[]];
  let fenced = false;
  for (const line of mrkdwn.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    if (!fenced && line.trim() === "") {
      if (found.at(-1)?.length) found.push([]);
    } else found.at(-1)?.push(line);
  }
  return found.filter((p) => p.length).map((p) => p.join("\n"));
};

const chunks = (paragraph: string): string[] => {
  if (paragraph.length <= MAX_SECTION) return [paragraph];
  const out: string[] = [];
  let current = "";
  for (const line of paragraph.split("\n").flatMap((l) => l.match(/[\s\S]{1,2900}/g) ?? [""])) {
    if (current && current.length + line.length + 1 > MAX_SECTION) {
      out.push(current);
      current = line;
    } else current = current ? `${current}\n${line}` : line;
  }
  return current ? [...out, current] : out;
};

export const mrkdwnBlocks = (text: string): Block[] =>
  paragraphs(toMrkdwn(text))
    .flatMap(chunks)
    .map((section) => ({ type: "section", text: { type: "mrkdwn", text: section } }));

export const bodyProblem = (text: string): string | undefined => {
  const count = mrkdwnBlocks(text).length;
  if (count === 0) return "the body is empty";
  return count > MAX_BODY_BLOCKS ? `the body needs ${count} Slack blocks; the most is ${MAX_BODY_BLOCKS}` : undefined;
};
