/**
 * A lead's multi-line text as Slack mrkdwn section blocks: one block per paragraph, lists as bullets, bold as Slack
 * writes it, code fences untouched. Slack reads a section's text up to 3000 characters and a message up to 50 blocks.
 */
export type Block = Record<string, unknown>;

const MAX_SECTION = 2_900;
const MAX_PIECE = 2_890;
const MAX_FALLBACK = 3_000;
export const MAX_BODY_BLOCKS = 40;
const FENCE = "```";

/** Text shown as typed, never as Slack markup or a mention. */
export const literal = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const opensOrClosesFence = (line: string): boolean => (line.split(FENCE).length - 1) % 2 === 1;

const outsideCode = (line: string, convert: (text: string) => string): string =>
  line
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : convert(part)))
    .join("");
const bold = (text: string): string => text.replace(/\*\*(.+?)\*\*/g, "*$1*");

const lineToMrkdwn = (line: string): string => {
  const heading = /^(\s*)#{1,6}\s+(.*\S)\s*$/.exec(line);
  if (heading) {
    const title = outsideCode(heading[2] ?? "", bold);
    return `${heading[1]}${/^\*.*\*$/.test(title) ? title : `*${title}*`}`;
  }
  return outsideCode(line.replace(/^(\s*)[-*+]\s+/, "$1• "), bold);
};

/** Markdown the lead writes naturally (`**bold**`, `- item`, `# heading`) in Slack's dialect; code is kept as is. */
export const toMrkdwn = (text: string): string => {
  let fenced = false;
  return text
    .replaceAll("\r\n", "\n")
    .trim()
    .split("\n")
    .map((line) => {
      if (!fenced && !line.includes(FENCE)) return lineToMrkdwn(line).trimEnd();
      if (opensOrClosesFence(line)) fenced = !fenced;
      return line;
    })
    .join("\n");
};

export const plainFallback = (body: string): string => {
  const text = toMrkdwn(body);
  const characters = Array.from(text);
  return characters.length > MAX_FALLBACK ? `${characters.slice(0, MAX_FALLBACK - 1).join("")}…` : text;
};

const pieces = (line: string): string[] => {
  const out: string[] = [];
  let current = "";
  for (const character of line) {
    if (current.length + character.length > MAX_PIECE) {
      out.push(current);
      current = "";
    }
    current += character;
  }
  return [...out, current];
};

const paragraphs = (mrkdwn: string): string[] => {
  const found: string[][] = [[]];
  let fenced = false;
  for (const line of mrkdwn.split("\n")) {
    if (opensOrClosesFence(line)) fenced = !fenced;
    if (!fenced && line.trim() === "") {
      if (found.at(-1)?.length) found.push([]);
    } else found.at(-1)?.push(line);
  }
  return found.filter((p) => p.length).map((p) => p.join("\n"));
};

/** A paragraph over the section limit is cut at line ends, a code fence it cuts through is closed and reopened. */
const chunks = (paragraph: string): string[] => {
  if (paragraph.length <= MAX_SECTION) return [paragraph];
  const out: string[] = [];
  let current = "";
  let fenced = false;
  for (const piece of paragraph.split("\n").flatMap(pieces)) {
    if (current && current.length + piece.length + 1 + FENCE.length + 1 > MAX_SECTION) {
      out.push(fenced ? `${current}\n${FENCE}` : current);
      current = fenced ? FENCE : "";
    }
    current = current ? `${current}\n${piece}` : piece;
    if (opensOrClosesFence(piece)) fenced = !fenced;
  }
  return [...out, current];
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
