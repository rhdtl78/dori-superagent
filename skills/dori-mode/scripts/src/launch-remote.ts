import { fileURLToPath } from "node:url";

import type { SessionRuntime, SessionRef } from "../../../../src/runtime/types.ts";
import { configPath, type DoriConfig } from "./config.ts";
import { LaunchError } from "./launch-error.ts";
import { shellQuote } from "./launch-footer.ts";
import { type MachineConfig, machinePath } from "./remote-config.ts";
import { type PreflightInput, preflightRemote } from "./remote-preflight.ts";
import type { Runner } from "./run.ts";

export type RemoteTarget = {
  readonly machine: string;
  readonly config: MachineConfig;
  readonly leadMachine: string;
  readonly leadPane: string;
};

const LEAD_CLI = [process.execPath, fileURLToPath(new URL("./cli.ts", import.meta.url))] as const;
// `hc exec` ends a command after 60 s unless told otherwise; a verify-pr or a claim-done read-back takes longer.
const LEAD_CALL_SECONDS = 300;

export const remoteTarget = (config: DoriConfig, laneKind: string, machine: string): RemoteTarget => {
  const entry = config.machines[machine];
  if (!entry) {
    const known = Object.keys(config.machines).join(", ") || "none";
    throw new LaunchError(
      `machine ${machine} is not configured (configured: ${known}): add it under "machines" in ${configPath()} with its home directory`,
    );
  }
  if (laneKind !== "hc")
    throw new LaunchError(`--on needs lanes on the hc runtime, this host opens lanes on ${laneKind}`);
  if (!config.leadMachine)
    throw new LaunchError(
      `leadMachine is not set in ${configPath()}: a lane on ${machine} needs this host's mesh name`,
    );
  return { machine, config: entry, leadMachine: config.leadMachine, leadPane: config.leadPane };
};

export const remoteCwd = (target: RemoteTarget, cwd: string): string => machinePath(cwd, target.config);

/**
 * The dori command a remote lane's footer names. Every dori command runs on the lead through `hc exec`, so the
 * registry, the journals and the Slack token files stay on this host and no credential is copied to the machine.
 */
export const remoteCli = (target: RemoteTarget, env: Readonly<Record<string, string>>): string =>
  [
    "hc",
    "exec",
    "--on",
    target.leadMachine,
    "--timeout",
    String(LEAD_CALL_SECONDS),
    ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
    "--",
    ...LEAD_CLI,
  ]
    .map(shellQuote)
    .join(" ");

export const remoteLeadSend = (target: RemoteTarget): readonly string[] => [
  "hc",
  "send",
  `${target.leadMachine}/${target.leadPane}`,
  "--",
];

export const remoteStartCommand = (target: RemoteTarget, command: string): string =>
  target.config.pathDirs.length ? `env PATH="${target.config.pathDirs.join(":")}:$PATH" ${command}` : command;

/**
 * The brief a lane reads is a file, and a file on this host is not on the machine: it is sent beside the lane's terminal
 * and the path it landed at is what the lane's prompt names. A brief that cannot be sent closes the terminal just opened.
 */
export const sendBrief = async (
  run: Runner,
  runtime: SessionRuntime,
  ref: SessionRef,
  briefFile: string,
): Promise<string> => {
  const r = await run(["hc", "--json", "put", ref.id, briefFile]);
  const path = r.code === 0 ? (JSON.parse(r.out) as { path?: unknown }).path : undefined;
  if (typeof path === "string") return path;
  await runtime.close(ref).catch(() => undefined);
  throw new LaunchError(
    `the brief could not be sent to ${ref.id} (nothing was started): ${(r.err || r.out).slice(0, 200)}`,
  );
};

export const refuseUnready = async (
  run: Runner,
  target: RemoteTarget,
  cwd: string,
  needs: readonly string[],
): Promise<void> => {
  const input: PreflightInput = { ...target, cwd, needs, leadCli: LEAD_CLI };
  const problems = await preflightRemote(run, input);
  if (problems.length)
    throw new LaunchError(
      `${target.machine} is not ready for a lane (nothing was started, nothing was copied):\n${problems.map((p) => `- ${p}`).join("\n")}`,
    );
};
