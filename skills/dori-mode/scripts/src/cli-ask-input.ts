import { conversationId } from "./cli-app.ts";
import { bodyOf } from "./cli-body.ts";
import { type Cli, die } from "./cli-context.ts";
import { AppHub } from "./messenger/app-hub.ts";
import { type AskFile, loadAttachments } from "./messenger/ask-attachments.ts";
import { guardText } from "./messenger/http.ts";
import { askProblem } from "./messenger/slack-ask-blocks.ts";
import { ASK_KINDS, type AskKind, type AskRecord, type AskSpec } from "./messenger/slack-ask-types.ts";
import { realClock } from "./run.ts";

const isKind = (kind: string): kind is AskKind => (ASK_KINDS as readonly string[]).includes(kind);

/** `--option-note N=TEXT`: a one-line note shown with option N (1-based); the option's label stays what is answered. */
const optionNotes = (entries: readonly string[], count: number): string[] | undefined => {
  const notes = Array.from({ length: count }, () => "");
  const seen = new Set<number>();
  for (const entry of entries) {
    const at = entry.indexOf("=");
    const number = Number(entry.slice(0, at));
    if (at < 1 || !Number.isInteger(number) || number < 1 || number > count || seen.has(number))
      die(`--option-note must be N=TEXT, once per option number from 1 to ${count}`);
    seen.add(number);
    notes[number - 1] = entry.slice(at + 1).trim();
  }
  return notes.some(Boolean) ? notes : undefined;
};

export const askInput = async (cli: Cli) => {
  const { need, opt, strings, values } = cli;
  const kind = need("kind");
  if (!isKind(kind)) die(`--kind must be one of ${ASK_KINDS.join(", ")}`);
  const options = strings("option").map((o) => o.trim());
  const recommend = opt("recommend");
  if (values["slack-body"] !== undefined && cli.key !== "app")
    die("--slack-body is for ask app; ask slack takes --body");
  const slackBody = values["slack-body"] === undefined ? undefined : opt("slack-body") || die("--slack-body is empty");
  const spec: AskSpec = {
    id: opt("id") || `ask-${realClock.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    kind: kind as AskKind,
    question: need("question"),
    options,
    allowOther: values["allow-other"] === true,
    body: await bodyOf(cli, true),
    slackBody,
    notes: optionNotes(strings("option-note"), options.length),
    recommend: values["recommend"] === undefined ? undefined : Number(recommend) - 1,
  };
  const timeout = opt("timeout");
  const timeoutS = timeout === undefined ? undefined : Number(timeout);
  if (timeoutS !== undefined && !(timeoutS > 0)) die("--timeout must be a number of seconds above 0");
  if (timeoutS !== undefined && values["wait"] !== true) die("--timeout is for --wait");
  const problem = askProblem(spec);
  if (problem) die(problem);
  for (const text of [spec.body, spec.slackBody, ...(spec.notes ?? [])]) if (text) guardText(text);
  return { spec, timeoutS };
};

export type AskTarget = Pick<AskRecord, "threadTs" | "app" | "posted" | "copyPending"> & {
  channel: string;
  files: readonly AskFile[];
};

export const askTarget = async (cli: Cli): Promise<AskTarget> => {
  const loaded = loadAttachments(cli.strings("attach"));
  const files = typeof loaded === "string" ? die(loaded) : loaded;
  return { ...(await placeOf(cli)), files };
};

const placeOf = async ({ key, need, opt, values }: Cli): Promise<Omit<AskTarget, "files">> => {
  if (key === "slack") {
    const channel = need("to");
    const threadTs =
      values["thread"] === undefined ? undefined : opt("thread") || die("--thread is empty: leave it out");
    return { channel, threadTs };
  }
  if (values["to"] !== undefined) die("ask app takes --thread ID, not --to");
  const threadId = conversationId(opt("thread"), "thread");
  const hub = new AppHub();
  const { slack } = await hub.conversation(threadId);
  const { slackCopy } = await hub.config();
  const app = { threadId };
  const posted = { channel: "app", ts: String(threadId) };
  return slackCopy && slack
    ? { app, posted, channel: slack.channel, threadTs: slack.rootTs, copyPending: true }
    : { app, posted, channel: "app" };
};
