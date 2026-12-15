/** Files sent with an ask (`dori ask ... --attach PATH`): checked and read here, stored by `AskStore.attach`. */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { Slack } from "./slack.ts";
import type { AskPlace, AskRecord } from "./slack-ask-blocks.ts";
import type { AskStore } from "./slack-ask.ts";

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL = 25 * 1024 * 1024;
const MAX_NAME = 120;
const UPLOAD_MS = Number(process.env["DORI_ASK_SLACK_UPLOAD_TIMEOUT_MS"] ?? 60_000);

/** What the ask record keeps; the bytes are stored beside it as `<id>.attach/<position>`. */
export type AskAttachment = { readonly name: string; readonly mimetype: string; readonly size: number };
export type AskFile = AskAttachment & { readonly bytes: Uint8Array<ArrayBuffer> };

/** The hub draws png, jpeg and webp; the type comes from the bytes, never from the file name. */
export const mimetypeOf = (bytes: Uint8Array): string => {
  const at = (offset: number, ...signature: number[]) => signature.every((b, i) => bytes[offset + i] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return "application/octet-stream";
};

/** Every file is read, or the first problem comes back as a message that names the file's position, never its path. */
export const loadAttachments = (paths: readonly string[]): AskFile[] | string => {
  if (paths.length > MAX_ATTACHMENTS) return `at most ${MAX_ATTACHMENTS} --attach files`;
  const files: AskFile[] = [];
  let total = 0;
  for (const [i, path] of paths.entries()) {
    const label = `--attach ${i + 1}`;
    const name = [...basename(path)]
      .filter((c) => c >= " " && c !== "\x7f")
      .join("")
      .slice(0, MAX_NAME);
    if (!name) return `${label} has no file name`;
    let size: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) return `${label} (${name}) is not a regular file`;
      size = stat.size;
    } catch {
      return `${label} (${name}) cannot be read`;
    }
    if (size === 0) return `${label} (${name}) is empty`;
    if (size > MAX_ATTACHMENT_BYTES)
      return `${label} (${name}) is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB`;
    total += size;
    if (total > MAX_ATTACHMENTS_TOTAL)
      return `the --attach files together are larger than ${MAX_ATTACHMENTS_TOTAL / 1024 / 1024} MiB`;
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(readFileSync(path));
    } catch {
      return `${label} (${name}) cannot be read`;
    }
    files.push({ name, mimetype: mimetypeOf(bytes), size: bytes.byteLength, bytes });
  }
  return files;
};

/** The directory appears complete and only once; undefined when it exists already, i.e. the ask does. */
const storeFiles = (dir: string, files: readonly AskFile[]): AskAttachment[] | undefined => {
  const staging = `${dir}.${process.pid}.tmp`;
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(staging, { mode: 0o700 });
  for (const [i, f] of files.entries()) writeFileSync(join(staging, String(i)), f.bytes, { mode: 0o600 });
  try {
    renameSync(staging, dir);
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    if (["EEXIST", "ENOTEMPTY"].includes((e as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw e;
  }
  return files.map(({ name, mimetype, size }) => ({ name, mimetype, size }));
};

/** Stores the files as `<id>.attach/<position>` and reserves the ask listing them; false when the id is taken, with nothing left behind. */
export const reserveAsk = (store: AskStore, ask: AskRecord, files: readonly AskFile[]): boolean => {
  if (!files.length) return store.reserve(ask);
  const dir = store.file(ask.id, ".attach");
  const attachments = storeFiles(dir, files);
  if (!attachments) return false;
  const record: AskRecord & { readonly attachments: readonly AskAttachment[] } = { ...ask, attachments };
  if (store.reserve(record)) return true;
  rmSync(dir, { recursive: true, force: true });
  return false;
};

/** Into the question's thread right after it: Slack cannot add a file to a message that exists. A failure never fails the ask, which is answerable in the app already. */
export const uploadAttachments = async (
  slack: Slack,
  id: string,
  posted: AskPlace,
  threadTs: string | undefined,
  files: readonly AskFile[],
): Promise<void> => {
  for (const [i, f] of files.entries())
    await slack
      .upload(posted.channel, f.name, f.bytes, threadTs ?? posted.ts, undefined, AbortSignal.timeout(UPLOAD_MS))
      .catch((e: unknown) =>
        console.error(
          `dori ask: ${id}: Slack upload of attachment ${i + 1} (${f.name}) failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
};
