import { resolve } from "node:path";
import { configPath, fill } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { BRIEF_START, cliCommand, footer, leadSendArgv, originalBrief, quoteForPane } from "./launch-footer.ts";
import { AGENT_SESSION_KINDS, type SessionRef } from "../../../../src/runtime/types.ts";
import { LANE_KEY, type Lane, RESERVED_LANE_KEY, sessionFields } from "./registry.ts";
import { iso, runtimesOf } from "./run.ts";
import { Reports } from "./reports.ts";
import { doneSyntaxErrors } from "./signals.ts";
import type { BudgetLimits } from "./supervision-observe.ts";
import { Lessons, renderLessons } from "./lessons.ts";
import { laneLaunchEnv, TokenFileError } from "./slack-token.ts";
import { LaunchError } from "./launch-error.ts";
import { lastLines, startupCheck } from "./launch-startup.ts";
import {
  refuseUnready,
  remoteCli,
  remoteCwd,
  remoteLeadSend,
  remoteStartCommand,
  remoteTarget,
  sendBrief,
} from "./launch-remote.ts";
import { closedMeanwhile } from "./sessions.ts";

export type LaunchInput = {
  readonly key: string;
  readonly title: string;
  readonly brief: string;
  readonly done: string;
  readonly thread?: string;
  readonly model?: string;
  readonly cwd?: string;
  readonly budget?: BudgetLimits;
  readonly activityPaths?: readonly string[];
  /** The Doriterm machine to run the lane on (`--on`); absent = this host. */
  readonly machine?: string;
  /** Tools the lane needs on that machine besides omo, git and hc (`gh`, `glab`, `gcloud`). */
  readonly needs?: readonly string[];
};

export { LaunchError };

export const validateLaunch = async (deps: FlowDeps, input: LaunchInput): Promise<void> => {
  if (!LANE_KEY.test(input.key)) throw new LaunchError(`key must match ${LANE_KEY}`);
  if (input.key === RESERVED_LANE_KEY)
    throw new LaunchError(`lane key "${RESERVED_LANE_KEY}" is reserved for the lead`);
  if (await deps.registry.read(input.key)) throw new LaunchError(`lane ${input.key} is already registered`);
  const errors = doneSyntaxErrors(input.done);
  if (errors.length) throw new LaunchError(`Done line is not checkable: ${errors.join("; ")}`);
  for (const [name, value] of Object.entries(input.budget ?? {})) {
    if (value != null && (!Number.isFinite(value) || value < 0)) throw new LaunchError(`invalid ${name} ceiling`);
  }
};

const laneEnv = (): Record<string, string> => {
  try {
    return laneLaunchEnv(process.env, configPath());
  } catch (e) {
    throw e instanceof TokenFileError ? new LaunchError(`token file refused: ${e.message}`) : e;
  }
};
const leadEnv = (deps: FlowDeps): Record<string, string> => ({
  ...laneEnv(),
  DORI_CONFIG: resolve(configPath()),
  DORI_STATE_DIR: resolve(deps.config.stateDir),
});
// A lane in an agent session (omo-host) runs in the host's environment, not one launch gives it: its env, with this
// config's absolute path, rides in every dori command its footer names instead.
const hostedCli = (deps: FlowDeps): string | undefined =>
  deps.config.laneRuntime !== undefined && AGENT_SESSION_KINDS.has(deps.config.laneRuntime)
    ? cliCommand(undefined, leadEnv(deps))
    : undefined;

// The runtime the lead's session is on (`leadRuntime`, else the default); unknown when no runtime can be chosen (the
// footer then names no command).
export const leadKind = (deps: FlowDeps): string | undefined => {
  try {
    return runtimesOf(deps).lead.kind;
  } catch {
    return undefined;
  }
};

export const prepareLaunch = async (
  deps: FlowDeps,
  input: LaunchInput,
): Promise<{ readonly lane: Lane; readonly preamble: string; readonly warnings: string[] }> => {
  await validateLaunch(deps, input);
  const model = input.model ?? deps.config.defaultModel;
  const cwd = input.cwd ?? deps.config.defaultCwd;
  const briefFile = Bun.file(input.brief);
  if (!(await briefFile.exists())) throw new LaunchError(`brief not found: ${input.brief}`);
  const remote =
    input.machine === undefined ? undefined : remoteTarget(deps.config, runtimesOf(deps).lane.kind, input.machine);
  const laneCwd = remote ? remoteCwd(remote, cwd) : cwd;
  if (remote) await refuseUnready(deps.run, remote, laneCwd, input.needs ?? []);
  const device = input.machine ?? deps.config.leadMachine;
  const draft: Lane = {
    key: input.key,
    title: input.title,
    thread: input.thread ?? "none",
    brief: input.brief,
    done: input.done,
    cwd: laneCwd,
    ...(device === undefined ? {} : { device }),
    model,
    openedAt: iso(deps.clock),
    reportProtocol: "jsonl-v1",
    budget: {
      ...deps.config.supervision.defaults,
      ...deps.config.supervision.lanes?.[input.key],
      // An undefined field is absent, so it keeps the configured ceiling; only null turns one off.
      ...Object.fromEntries(Object.entries(input.budget ?? {}).filter(([, value]) => value !== undefined)),
    },
    activityPaths: input.activityPaths ?? [],
  };
  // A damaged journal line is a warning: it must not keep a lane from starting or hide the lessons around it.
  const { lessons, problems } = new Lessons(deps.config.stateDir).forRepo(cwd);
  return {
    lane: draft,
    warnings: problems.map((problem) => `LESSON_WARNING ${problem}`),
    preamble: `${renderLessons(lessons)}${BRIEF_START}\n${originalBrief(await briefFile.text())}\n${footer(draft, deps.config.leadPane, deps.config.repoIdentities, remote ? remoteCli(remote, leadEnv(deps)) : hostedCli(deps), remote ? remoteLeadSend(remote) : leadSendArgv(leadKind(deps), deps.config.leadPane))}`,
  };
};

export const launchLane = async (
  deps: FlowDeps,
  input: LaunchInput,
): Promise<{ readonly lane: Lane; readonly startup: string; readonly warnings: string[] }> => {
  const prepared = await prepareLaunch(deps, input);
  return { ...(await startLane(deps, input, prepared.lane, prepared.preamble)), warnings: prepared.warnings };
};

const startLane = async (
  deps: FlowDeps,
  input: LaunchInput,
  draft: Lane,
  preamble: string,
): Promise<{ readonly lane: Lane; readonly startup: string }> => {
  const model = input.model ?? deps.config.defaultModel;
  const cwd = draft.cwd ?? deps.config.defaultCwd;
  const remote =
    input.machine === undefined ? undefined : remoteTarget(deps.config, runtimesOf(deps).lane.kind, input.machine);
  await Bun.write(input.brief, preamble);
  const rts = runtimesOf(deps);
  const group = deps.config.laneWorkspace || undefined;
  let hosted: boolean;
  let ref: SessionRef;
  try {
    hosted = AGENT_SESSION_KINDS.has(rts.lane.kind);
    // #197: the state dir may come from the config file, so the lane gets it absolute (DORI_CONFIG: laneLaunchEnv).
    // A lane on another machine gets no env: its dori commands run on this host (remoteCli), whose footer names this host's
    // token-file path (never a token) for the lead-side process to read.
    const env = hosted || remote ? {} : { ...laneEnv(), DORI_STATE_DIR: resolve(deps.config.stateDir) };
    const placed = remote ? { machine: remote.machine, shell: remote.config.shell } : {};
    const spec = { name: input.key, role: "lane", container: "tab", cwd, env, model, ...placed } as const;
    ref = await rts.lane.create(group === undefined ? spec : { ...spec, group });
  } catch (e) {
    if (e instanceof LaunchError) throw e;
    throw new LaunchError(`session create failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  const pane = ref.id;
  const briefPath = remote ? await sendBrief(deps.run, rts.lane, ref, input.brief) : input.brief;
  // Registered before the agent starts: dori report refuses an unknown key, so a fast lane's first report would be lost.
  const lane: Lane = { ...draft, ...sessionFields(ref) };
  await deps.registry.write(lane);
  // The launch is an activity record, not a report: it starts the journal (so the screen is watched for a stall) but is
  // never posted to the thread as if the agent had reported.
  new Reports(deps.config.stateDir).append({
    type: "activity",
    key: lane.key,
    at: iso(deps.clock),
    state: "running",
    text: `lane launched in ${pane}`,
  });
  const prompt = `${deps.config.launchKeywords}. Read and execute the lane brief at ${briefPath} in full. You are the ${input.key} lane; report as the brief's footer says.`;
  const typed = fill(deps.config.agentCommand, { model, prompt }).map(quoteForPane).join(" ");
  try {
    await rts.for(ref).start(ref, hosted ? prompt : remote ? remoteStartCommand(remote, typed) : typed);
  } catch (e) {
    return { lane, startup: `STARTUP_ERROR ${input.key} ${pane}: start failed: ${lastLines(String(e))}` };
  }
  const startup = await startupCheck(deps, rts, ref, input.key, cwd);
  return { lane, startup: (await closedMeanwhile(deps, rts, ref, input.key)) ? `STARTUP_DONE ${input.key}` : startup };
};
