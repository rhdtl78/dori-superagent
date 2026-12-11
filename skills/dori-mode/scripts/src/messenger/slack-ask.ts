/**
 * `dori ask` state and answers. A question is `asks/<id>.json` in the state dir; its outcome (answer or cancel) is
 * `asks/<id>.outcome.json`, created once by a hard link, so a double click, a redelivered envelope or a cancel racing
 * an answer settles it exactly once, across processes too. `--wait` and the inbound watch meet at that file. The
 * question file is reserved the same way before the message is posted, so two asks never share an id.
 */
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type Clock, iso } from "../run.ts";
import {
  type AskAnswer,
  type AskOutcome,
  type AskPlace,
  type AskRecord,
  askActionId,
  EMPTY_HINT,
  isAskId,
  parseAskActionId,
  settledMessage,
} from "./slack-ask-blocks.ts";
import { cancelByOwner } from "./slack-ask-cancel.ts";
import type { Slack } from "./slack.ts";

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

/** Writes the whole file under a temporary name, then links it in: the name appears complete, and only once. */
const createOnce = (file: string, value: unknown): boolean => {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 1));
  try {
    linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    unlinkSync(tmp);
  }
};

export class AskStore {
  private readonly dir: string;

  constructor(stateDir: string) {
    this.dir = join(stateDir, "asks");
  }

  private file(id: string, suffix: string): string {
    if (!isAskId(id)) throw new Error(`not an ask id: ${JSON.stringify(id)}`);
    return join(this.dir, `${id}${suffix}`);
  }

  reserve(ask: AskRecord): boolean {
    return createOnce(this.file(ask.id, ".json"), ask);
  }

  /** Records where the reserved question was posted; replaced whole by rename, so a reader never sees half. */
  markPosted(id: string, posted: AskPlace): void {
    const file = this.file(id, ".json");
    const ask = readJson<AskRecord>(file);
    if (!ask) throw new Error(`ask ${id} is not reserved`);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...ask, posted }, null, 1));
    renameSync(tmp, file);
  }

  /** Frees a reservation whose message never got posted. */
  release(id: string): void {
    rmSync(this.file(id, ".json"), { force: true });
  }

  read(id: string): AskRecord | undefined {
    return readJson<AskRecord>(this.file(id, ".json"));
  }

  settle(id: string, outcome: AskOutcome): boolean {
    return createOnce(this.file(id, ".outcome.json"), outcome);
  }

  outcome(id: string): AskOutcome | undefined {
    return readJson<AskOutcome>(this.file(id, ".outcome.json"));
  }

  /** True for the one caller that first marks an answer given outside Slack as relayed, across processes too. */
  markRelayed(id: string, at: string): boolean {
    return createOnce(this.file(id, ".relayed"), { at });
  }

  /** Taken before an answer from another surface settles, so the relay lists only these and never a click's outcome. */
  markVia(id: string, via: string): void {
    createOnce(this.file(id, ".via"), { via });
  }

  /** Asks marked as answered outside Slack that no inbound has relayed yet; outcome files are not read here. */
  unrelayed(): string[] {
    let files: string[];
    try {
      files = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const relayed = new Set(files.filter((f) => f.endsWith(".relayed")).map((f) => f.slice(0, -".relayed".length)));
    return files
      .filter((f) => f.endsWith(".via"))
      .map((f) => f.slice(0, -".via".length))
      .filter((id) => isAskId(id) && !relayed.has(id));
  }
}

type StateValue = {
  readonly value?: string | null;
  readonly selected_options?: readonly { readonly value?: string }[];
  readonly selected_option?: { readonly value?: string };
};
type Action = { readonly action_id?: string; readonly selected_option?: { readonly value?: string } };
type BlockActions = {
  readonly type?: string;
  readonly user?: { readonly id?: string };
  readonly container?: { readonly channel_id?: string; readonly message_ts?: string; readonly thread_ts?: string };
  readonly actions?: readonly Action[];
  readonly state?: { readonly values?: Readonly<Record<string, Readonly<Record<string, StateValue>>>> };
};

/** The answer a control gives, "empty" for a Submit with nothing filled in, undefined for a control this ask lacks. */
const answerOf = (
  ask: AskRecord,
  part: string,
  action: Action,
  payload: BlockActions,
): AskAnswer | "empty" | undefined => {
  const field = (p: string) => payload.state?.values?.[askActionId(ask.id, p)]?.[askActionId(ask.id, p)];
  const typed = (p: string) => (field(p)?.value ?? "").trim();
  const index = (value: string | undefined) =>
    value !== undefined && /^\d+$/.test(value) && Number(value) < ask.options.length ? Number(value) : undefined;
  const option = (value: string | undefined) => {
    const i = index(value);
    return i === undefined ? undefined : ask.options[i];
  };
  if (ask.kind === "choice") {
    const picked = part.startsWith("choice:")
      ? option(part.slice("choice:".length))
      : part === "select"
        ? option(action.selected_option?.value)
        : part === "submit"
          ? option(field("choices")?.selected_option?.value)
          : undefined;
    if (picked !== undefined) return { choice: picked };
    if (part === "submit") return "empty";
    if (part !== "other" || !ask.allowOther) return undefined;
    const other = typed("other");
    return other ? { choice: other, other: true } : "empty";
  }
  if (ask.kind === "approve")
    return part === "approve" || part === "deny" ? { decision: part, reason: typed("reason") } : undefined;
  if (part !== "submit") return undefined;
  if (ask.kind === "text") return typed("text") ? { text: typed("text") } : "empty";
  const picked = [...new Set((field("checks")?.selected_options ?? []).map((o) => index(o.value)))]
    .filter((i) => i !== undefined)
    .sort((a, b) => a - b);
  return picked.length ? { choices: picked.map((i) => ask.options[i] as string) } : "empty";
};

export const askAnswerLine = (ask: AskRecord, at: AskPlace, answer: AskAnswer & { readonly via?: string }): string =>
  `INBOUND_ANSWER ${ask.id} ${ask.kind} ${JSON.stringify(answer)} ${at.channel} ${at.ts}`;

export type AskDeps = {
  readonly slack: Pick<Slack, "call">;
  readonly store: AskStore;
  readonly ownerId: string | undefined;
  readonly clock: Clock;
  readonly print: (line: string) => void;
  readonly note: (message: string) => void;
};

/**
 * Handles one `interactive` Socket Mode payload. Only an owner's click on an open ask, in the message it was posted
 * as, settles it (an answer, or his cancel button): the line is printed once the outcome file exists, then the message is updated, so a failed
 * chat.update never loses the answer. `dori ask` adds the controls only after recording where the message landed, so
 * an ask with no `posted` place has nothing to click yet.
 */
export const answerSlackAsk =
  (deps: AskDeps) =>
  async (raw: unknown): Promise<void> => {
    const payload = (typeof raw === "object" && raw !== null ? raw : {}) as BlockActions;
    if (payload.type !== "block_actions") return;
    const action = payload.actions?.[0];
    const ref = action?.action_id ? parseAskActionId(action.action_id) : undefined;
    if (!action || !ref) return;
    const user = payload.user?.id;
    if (!deps.ownerId || user !== deps.ownerId)
      return deps.note(`dori ask: ignored a click on ${ref.id} from ${user ?? "-"}: only DORI_SLACK_OWNER_ID answers`);
    const ask = deps.store.read(ref.id);
    if (!ask) return deps.note(`dori ask: no stored question ${ref.id}; click ignored`);
    const { channel_id: channel, message_ts: ts, thread_ts: threadTs } = payload.container ?? {};
    if (!channel || !ts) return deps.note(`dori ask: a click on ${ref.id} names no message; ignored`);
    if (ask.posted?.channel !== channel || ask.posted.ts !== ts)
      return deps.note(`dori ask: a click on ${ref.id} came from another message (${channel} ${ts}); ignored`);
    const at: AskPlace = ask.posted;
    if (deps.store.outcome(ref.id)) return deps.note(`dori ask: ${ref.id} is already settled; click ignored`);
    if (ref.part === "cancel") return await cancelByOwner(deps, ask, at, user);
    const answer = answerOf(ask, ref.part, action, payload);
    if (answer === undefined) return deps.note(`dori ask: ${ref.id} has no control ${ref.part}; click ignored`);
    if (answer === "empty") {
      const thread = threadTs ?? ask.threadTs;
      await deps.slack.call("chat.postEphemeral", {
        channel,
        user,
        text: EMPTY_HINT[ask.kind],
        ...(thread ? { thread_ts: thread } : {}),
      });
      return;
    }
    const outcome: AskOutcome = { answer, user, at: iso(deps.clock) };
    if (!deps.store.settle(ref.id, outcome)) return deps.note(`dori ask: ${ref.id} is already settled; click ignored`);
    deps.print(askAnswerLine(ask, at, answer));
    await deps.slack.call("chat.update", { ...at, ...settledMessage(ask, outcome) });
  };

const WAIT_STEP_MS = 1_000;

export const waitForOutcome = async (
  store: AskStore,
  id: string,
  clock: Clock,
  timeoutMs?: number,
): Promise<AskOutcome | undefined> => {
  const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : clock.now() + timeoutMs;
  for (;;) {
    const outcome = store.outcome(id);
    if (outcome) return outcome;
    if (clock.now() >= deadline) return undefined;
    await clock.sleep(Math.min(WAIT_STEP_MS, deadline - clock.now()));
  }
};
