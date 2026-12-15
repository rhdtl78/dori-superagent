/** The machines a lane may run on (`dori launch --on`) and how paths on this host read on each of them. */
import { homedir } from "node:os";
import { join } from "node:path";

export type MachineConfig = {
  /** The machine's home directory: a lane cwd under this host's home is mapped onto it. */
  readonly home: string;
  /** The interactive shell the lane's terminal opens there, so its rc files put omo on PATH. */
  readonly shell: string;
  /** Directories added to PATH for the probe and the agent start (`$HOME/.bun/bin`): tools outside a login PATH. */
  readonly pathDirs: readonly string[];
};

export const MACHINE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const PATH_DIR = /^[\w$./~-]+$/;
const DEFAULT_SHELL = "/bin/zsh";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why `machines` cannot be used, or undefined. The file is untrusted JSON: a bad entry stops the load with its name. */
export const machinesProblem = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return "invalid machines: expected an object keyed by machine name";
  for (const [name, entry] of Object.entries(value)) {
    if (!MACHINE_NAME.test(name)) return `invalid machines.${name}: not a Doriterm machine name`;
    if (!isRecord(entry) || typeof entry["home"] !== "string" || !entry["home"].startsWith("/"))
      return `invalid machines.${name}.home: expected an absolute path`;
    const shell = entry["shell"];
    if (shell !== undefined && !(typeof shell === "string" && shell.startsWith("/")))
      return `invalid machines.${name}.shell: expected an absolute path`;
    const dirs = entry["pathDirs"];
    if (dirs !== undefined && !(Array.isArray(dirs) && dirs.every((d) => typeof d === "string" && PATH_DIR.test(d))))
      return `invalid machines.${name}.pathDirs: expected plain directory paths (\`$HOME\` allowed)`;
  }
  return undefined;
};

export const readMachines = (value: unknown): Readonly<Record<string, MachineConfig>> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([name, entry]) => {
          const e = entry as Record<string, unknown>;
          return [
            name,
            {
              home: e["home"] as string,
              shell: typeof e["shell"] === "string" ? e["shell"] : DEFAULT_SHELL,
              pathDirs: Array.isArray(e["pathDirs"]) ? (e["pathDirs"] as string[]) : [],
            },
          ];
        }),
      )
    : {};

/** A path under this host's home moved onto the machine's home; any other path is the same path there. */
export const machinePath = (path: string, machine: MachineConfig, leadHome = homedir()): string =>
  path === leadHome || path.startsWith(`${leadHome}/`) ? join(machine.home, path.slice(leadHome.length)) : path;
