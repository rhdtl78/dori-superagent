import { AGENT_SESSION_KINDS } from "../../../../src/runtime/types.ts";
import type { LaneHeavyThresholds } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { runtimesOf } from "./run.ts";
import { descendants, type Proc } from "./session-id.ts";
import { sendVerified } from "./sessions.ts";

type CpuProc = Proc & { readonly cpuSeconds: number };

const PS_CPU = ["ps", "-A", "-o", "pid=,ppid=,cputime=,command="] as const;
const COMMAND_CHARS = 120;

/** ps prints cumulative CPU time as `[[dd-]hh:]mm:ss`. */
const cpuSeconds = (text: string): number => {
  const [days, clock] = text.includes("-") ? text.split("-") : ["0", text];
  const [s = 0, m = 0, h = 0] = (clock ?? "").split(":").map(Number).reverse();
  return Number(days) * 86_400 + h * 3_600 + m * 60 + s;
};

export const parseCpuTable = (out: string): CpuProc[] =>
  out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), cpuSeconds: cpuSeconds(m[3] ?? ""), cmd: m[4] ?? "" }] : [];
  });

export type LaneHeavyState = {
  prev?: { readonly at: number; readonly cpu: ReadonlyMap<number, number> };
  readonly since: Map<string, number>;
  readonly reported: Set<string>;
};
export const newLaneHeavyState = (): LaneHeavyState => ({ since: new Map(), reported: new Set() });

const nudge = (cores: number, seconds: number, command: string, machines: readonly string[]): string =>
  `HOST_GUARD: your processes have used ${cores.toFixed(1)} cores for ${seconds} s (${command}). This host runs the lead and every lane: move heavy builds and tests to ${machines.join(" or ") || "another machine"} (hc exec --on <machine>). Nothing was stopped.`;

/**
 * One guard tick over the lanes that run on this host. A lane's cores are the CPU its process tree used since the last
 * tick, per second. Above `laneHeavyCores` for `laneHeavySeconds`, the lane is reported once per spell and told to move
 * the work; its processes are never signalled. The first tick only takes a reading.
 */
export const laneHeavyTick = async (
  deps: FlowDeps,
  thresholds: LaneHeavyThresholds,
  state: LaneHeavyState,
): Promise<string[]> => {
  const ps = await deps.run(PS_CPU);
  if (ps.code !== 0) throw new Error(`lane CPU not read: ps exited ${ps.code} ${ps.err.slice(0, 120)}`);
  const table = parseCpuTable(ps.out);
  const now = deps.clock.now();
  const prev = state.prev;
  state.prev = { at: now, cpu: new Map(table.map((p) => [p.pid, p.cpuSeconds])) };
  if (!prev || now <= prev.at) return [];
  const rts = runtimesOf(deps);
  const out: string[] = [];
  for (const lane of await deps.registry.open()) {
    const ref = lane.sessionRef;
    if (!ref || lane.machine !== undefined || AGENT_SESSION_KINDS.has(ref.runtime)) continue;
    const root = await rts
      .for(ref)
      .probe(ref)
      .then(
        (p) => p.rootPid,
        () => undefined,
      );
    if (root === undefined) {
      state.since.delete(lane.key);
      state.reported.delete(lane.key);
      continue;
    }
    const used = [...table.filter((p) => p.pid === root), ...descendants(table, root)].map((p) => ({
      cmd: p.cmd,
      cpu: Math.max(0, p.cpuSeconds - (prev.cpu.get(p.pid) ?? 0)),
    }));
    const cores = used.reduce((sum, p) => sum + p.cpu, 0) / ((now - prev.at) / 1000);
    if (cores <= thresholds.laneHeavyCores) {
      state.since.delete(lane.key);
      state.reported.delete(lane.key);
      continue;
    }
    const since = state.since.get(lane.key) ?? prev.at;
    state.since.set(lane.key, since);
    const seconds = Math.round((now - since) / 1000);
    if (seconds < thresholds.laneHeavySeconds || state.reported.has(lane.key)) continue;
    state.reported.add(lane.key);
    const heaviest = used.reduce((a, b) => (b.cpu > a.cpu ? b : a));
    const command = heaviest.cmd.replace(/\s+/g, " ").slice(0, COMMAND_CHARS);
    out.push(`HOST_GUARD LANE_HEAVY ${lane.key} ${command} (${cores.toFixed(1)} cores for ${seconds} s)`);
    const text = nudge(cores, seconds, command.replace(/[`$]/g, ""), Object.keys(deps.config.machines));
    out.push(`HOST_GUARD LANE_NUDGE ${lane.key} ${await sendVerified(rts, deps.clock, ref, text)}`);
  }
  return out;
};
