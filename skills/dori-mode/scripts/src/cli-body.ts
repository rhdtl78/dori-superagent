/** The multi-line text of a message: from a file or stdin, never through a shell string. */
import { type Cli, die } from "./cli-context.ts";
import { guardText } from "./messenger/http.ts";
import { type Block, bodyProblem, mrkdwnBlocks, plainFallback } from "./messenger/slack-mrkdwn.ts";

const readBodyFile = async (path: string): Promise<string> => {
  const text = path === "-" ? await Bun.stdin.text() : await Bun.file(path).text();
  return text.trim() || die(`--body-file ${path === "-" ? "(stdin)" : path} is empty`);
};

/** `--body-file PATH` (`-` is stdin); with `--body TEXT` allowed where the command takes one. */
export const bodyOf = async ({ opt, values }: Cli, inline: boolean): Promise<string | undefined> => {
  const file = values["body-file"] === undefined ? undefined : opt("body-file") || die("--body-file needs a path or -");
  const text = inline && values["body"] !== undefined ? opt("body") || die("--body is empty") : undefined;
  if (file !== undefined && text !== undefined) die("--body and --body-file are alternatives");
  if (file === undefined) return text;
  return await readBodyFile(file).catch((e: unknown) =>
    die(`--body-file ${file}: ${e instanceof Error ? e.message : String(e)}`),
  );
};

/**
 * What `dori send` posts: `--text` as given, or `--body-file`. On Slack the body is section blocks, `--text` its
 * fallback; Telegram and Discord post the body as it is, so `--text` has no place beside it there.
 */
export const sendContent = async (
  cli: Cli,
  platform: string,
): Promise<{ readonly text: string; readonly blocks?: Block[] }> => {
  if (cli.values["body"] !== undefined) die("send takes --text or --body-file, not --body");
  const body = await bodyOf(cli, false);
  if (body === undefined) return { text: cli.need("text") };
  guardText(body);
  if (platform !== "slack") {
    if (cli.values["text"] !== undefined) die(`--body-file replaces --text on ${platform}`);
    return { text: body };
  }
  const problem = bodyProblem(body);
  if (problem) die(`--body-file: ${problem}`);
  return { text: cli.opt("text") || plainFallback(body), blocks: mrkdwnBlocks(body) };
};
