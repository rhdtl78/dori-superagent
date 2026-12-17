import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { LANE_KEY } from "./registry.ts";

export type ReportKind = "milestone" | "blocker" | "question" | "halted" | "done";
export type ProgressState = "running" | "blocked" | "halted" | "done" | "stalled";
/** Where a milestone sits in the lane's own plan: `--step 2/4` is step 2 of 4. */
export type Step = { readonly index: number; readonly total: number };
export type Report = {
  readonly type: "report";
  readonly key: string;
  readonly at: string;
  readonly kind: ReportKind;
  readonly text: string;
  readonly step?: Step;
};
export type Activity = {
  readonly type: "activity";
  readonly key: string;
  readonly at: string;
  readonly state: "running" | "stalled";
  readonly text: string;
};
export type LaneEvent = Report | Activity;
export type Progress = {
  readonly state: ProgressState;
  readonly lastReport: Report | null;
  readonly lastEvent: LaneEvent;
};

export class ReportError extends Error {}

// An omo-host lane's screen ends with the footer render.ts draws: its open questions as `? <title> [options]` lines
// directly above the status line (`Working (`, `Running (` or the bare prompt). A `? ` line anywhere else is transcript.
const STATUS_LINE = /^(?:(?:Working|Running) \(|❯\s*$)/;
export const footerQuestion = (screen: string): string | undefined => {
  const rows = Bun.stripANSI(screen).split("\n");
  const asked: string[] = [];
  for (let i = rows.findLastIndex((row) => STATUS_LINE.test(row)) - 1; i >= 0; i--) {
    const row = rows[i] ?? "";
    if (!row.startsWith("? ")) break;
    asked.unshift(row.slice(2));
  }
  return asked.length ? asked.join("\n") : undefined;
};

export const isReportKind = (value: unknown): value is ReportKind =>
  value === "milestone" || value === "blocker" || value === "question" || value === "halted" || value === "done";

// A question waits on the owner's answer, so it is blocked like a blocker: posted, never nudged.
export const reportState = (kind: ReportKind): ProgressState => {
  switch (kind) {
    case "milestone":
      return "running";
    case "blocker":
      return "blocked";
    case "question":
      return "blocked";
    case "halted":
      return "halted";
    case "done":
      return "done";
  }
};

// The printed line goes to terminals, so escape sequences and other control characters are dropped from it (a CR or
// newline becomes one space); the journal keeps the raw text.
export const reportLine = (report: Report): string =>
  `[REPORT] ${report.key} | ${report.kind} | ${Bun.stripANSI(report.text)
    .replace(/\s*[\r\n]+\s*/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the pattern deliberately matches control characters to reject or strip them
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")}`;

const isStep = (value: unknown): value is Step =>
  typeof value === "object" &&
  value !== null &&
  "index" in value &&
  "total" in value &&
  Number.isSafeInteger(value.index) &&
  Number.isSafeInteger(value.total) &&
  (value.index as number) >= 1 &&
  (value.index as number) <= (value.total as number);

/** `i/n` from `dori report --step`: 1 <= i <= n. */
export const parseStep = (text: string): Step => {
  const match = /^(\d{1,6})\/(\d{1,6})$/.exec(text);
  const step = { index: Number(match?.[1]), total: Number(match?.[2]) };
  if (!isStep(step)) throw new ReportError(`--step must be i/n with 1 <= i <= n, got "${text}"`);
  return step;
};

export const parseEvent = (line: string, key: string): LaneEvent => {
  const value: unknown = JSON.parse(line);
  if (
    typeof value !== "object" ||
    value === null ||
    !("key" in value) ||
    value.key !== key ||
    !("at" in value) ||
    typeof value.at !== "string" ||
    !Number.isFinite(Date.parse(value.at)) ||
    !("text" in value) ||
    typeof value.text !== "string" ||
    !value.text.trim() ||
    !("type" in value)
  ) {
    throw new ReportError(`invalid report record for ${key}`);
  }
  const common = { key, at: value.at, text: value.text };
  if (value.type === "report" && "kind" in value && isReportKind(value.kind)) {
    if ("step" in value && value.step !== undefined) {
      if (!isStep(value.step)) throw new ReportError(`invalid report step for ${key}`);
      return {
        ...common,
        type: "report",
        kind: value.kind,
        step: { index: value.step.index, total: value.step.total },
      };
    }
    return { ...common, type: "report", kind: value.kind };
  }
  if (value.type === "activity" && "state" in value && (value.state === "running" || value.state === "stalled")) {
    return { ...common, type: "activity", state: value.state };
  }
  throw new ReportError(`invalid report kind or activity state for ${key}`);
};

// One O_APPEND write per event: concurrent lane/lead writers cannot overwrite
// each other's state. The last event is the persisted progress state; no
// second mutable snapshot can race with this journal or registry done claims.
export class Reports {
  constructor(readonly stateDir: string) {}

  path(key: string): string {
    if (!LANE_KEY.test(key)) throw new ReportError(`invalid lane key: ${key}`);
    return join(this.stateDir, "lanes", key, "reports.jsonl");
  }

  read(key: string): Progress | null {
    const path = this.path(key);
    if (!existsSync(path)) return null;
    let progress: Progress | null = null;
    let lastReport: Report | null = null;
    for (const [index, line] of readFileSync(path, "utf8").split("\n").entries()) {
      if (!line.trim()) continue;
      let event: LaneEvent;
      try {
        event = parseEvent(line, key);
      } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof ReportError)) throw error;
        throw new ReportError(`${path}:${index + 1}: ${error.message}`);
      }
      if (event.type === "report") {
        lastReport = event;
        progress = { state: reportState(event.kind), lastReport: event, lastEvent: event };
      } else if (!progress || progress.state === "running" || progress.state === "stalled") {
        progress = { state: event.state, lastReport, lastEvent: event };
      }
    }
    return progress;
  }

  append(event: LaneEvent): void {
    const path = this.path(event.key);
    parseEvent(JSON.stringify(event), event.key);
    const dir = join(this.stateDir, "lanes", event.key);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode applies only on creation; a directory made earlier with wider permissions is narrowed here.
    chmodSync(dir, 0o700);
    appendFileSync(path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  report(key: string, kind: ReportKind, text: string, now: number, step?: Step): Report {
    const report: Report = {
      type: "report",
      key,
      kind,
      text: text.trim(),
      at: new Date(now).toISOString(),
      ...(step === undefined ? {} : { step }),
    };
    this.append(report);
    return report;
  }

  // The question a lane's footer shows, journaled once as a question report (blocked: never nudged or called stalled)
  // while it differs from the one last seen; the caller stores the returned text as the lane's lastQuestion.
  question(
    lane: { readonly key: string; readonly lastQuestion?: string | undefined },
    screen: string,
    now: number,
  ): string | undefined {
    const asked = footerQuestion(screen);
    if (asked !== undefined && asked !== lane.lastQuestion) this.report(lane.key, "question", asked, now);
    return asked;
  }

  observe(key: string, screen: string, now: number, staleAfterMs: number, resumeOnWorking = true): Progress | null {
    const progress = this.read(key);
    if (!progress || (progress.state !== "running" && progress.state !== "stalled")) return progress;
    const visible = Bun.stripANSI(screen);
    const lastAt = (pattern: RegExp): number => {
      let at = -1;
      for (const match of visible.matchAll(pattern)) at = match.index;
      return at;
    };
    const workingAt = lastAt(/^\s*[^\w\n]*(?:Working|Running)\b/gim);
    const working = workingAt >= 0;
    // A failure counts only when no Working line follows it: an old error left on screen above a recovered lane is history.
    const failed =
      lastAt(
        /compaction (?:failed|failure|error)|failed to compact|error (?:during|in) compaction|auto-?compaction failed/gi,
      ) > workingAt;
    const idle = /^\s*[❯>]\s*$/m.test(visible);
    const stale = now - Date.parse(progress.lastReport?.at ?? progress.lastEvent.at) >= staleAfterMs;
    const state =
      failed || (idle && !working && stale) ? "stalled" : working && resumeOnWorking ? "running" : progress.state;
    if (state === progress.state) return progress;
    const event: Activity = {
      type: "activity",
      key,
      at: new Date(now).toISOString(),
      state,
      text: failed
        ? "compaction failed"
        : state === "stalled"
          ? "idle prompt without Working or a fresh report"
          : "Working activity resumed",
    };
    this.append(event);
    return this.read(key);
  }
}
