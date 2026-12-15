import type { GuardThresholds } from "./config.ts";
import { type ChosenRuntimes, type Runner, runtimesFor } from "./run.ts";
import { listSessions } from "./sessions.ts";

export type HostSample = {
  readonly load1: number;
  readonly memFreePct: number;
  readonly diskFreeGb: number;
  readonly swapFreeGb: number;
  readonly panes: number;
};

const num = (s: string | undefined, fallback: number): number => {
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
};

/** Load, then free memory as the last read: what heavy admission decides on, with nothing slow after the memory read. */
export type LoadMemory = Pick<HostSample, "load1" | "memFreePct"> & {
  /** False when the value above is the guard's quiet fallback (0 load, 100% free) rather than a reading. */
  readonly loadKnown: boolean;
  readonly memKnown: boolean;
};

export const sampleLoadMemory = async (run: Runner): Promise<LoadMemory> => {
  const load = await run(["sysctl", "-n", "vm.loadavg"]);
  const loadLinux = load.code === 0 ? null : await run(["cat", "/proc/loadavg"]);
  const loadText =
    (load.code === 0 ? load.out.replace(/[{}]/g, "").trim() : (loadLinux?.out ?? "")).split(/\s+/)[0] ?? "";
  // Only digits are a reading: an empty or garbled output is unknown, not a load of 0.
  const loadRead = /^\d+(\.\d+)?$/.test(loadText) ? Number(loadText) : Number.NaN;
  const loadKnown = (load.code === 0 || loadLinux?.code === 0) && Number.isFinite(loadRead);
  const load1 = loadKnown ? loadRead : 0;
  const mp = await run(["memory_pressure", "-Q"]);
  const memInfo = mp.code === 0 ? null : await run(["cat", "/proc/meminfo"]);
  const kb = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(memInfo?.out ?? "");
    return m ? Number(m[1]) : null;
  };
  const total = kb("MemTotal"),
    available = kb("MemAvailable");
  const pressure = mp.code === 0 ? /free percentage: (\d+)%/.exec(mp.out)?.[1] : undefined;
  const memRead =
    mp.code === 0
      ? Number(pressure)
      : total !== null && total > 0 && available !== null
        ? (available / total) * 100
        : Number.NaN;
  const memKnown = Number.isFinite(memRead);
  return { load1, memFreePct: memKnown ? memRead : 100, loadKnown, memKnown };
};

export const sampleHost = async (
  run: Runner,
  dataPath = "/",
  rts: ChosenRuntimes = runtimesFor({}, process.env, run),
): Promise<HostSample> => {
  const { load1, memFreePct } = await sampleLoadMemory(run);
  const df = await run(["df", "-k", dataPath]);
  const diskFreeGb = num(df.out.split("\n").at(-1)?.trim().split(/\s+/)[3], 0) / 1_048_576;
  const swap = await run(["sysctl", "-n", "vm.swapusage"]);
  const swapFreeGb = num(/free = ([\d.]+)M/.exec(swap.out)?.[1], 0) / 1024;
  // A failed session list (no runtime, a refused call) is -1, never 0: an unknown count must not pass the guard.
  const panes = await listSessions(rts).then(
    (sessions) => sessions.length,
    () => -1,
  );
  return { load1, memFreePct, diskFreeGb, swapFreeGb, panes };
};

export const alertReasons = (s: HostSample, t: GuardThresholds): string[] => {
  const r: string[] = [];
  if (s.load1 > t.loadAlert) r.push(`load ${s.load1.toFixed(0)} > ${t.loadAlert}`);
  if (s.memFreePct < t.memFreeMinPct) r.push(`memory free ${+s.memFreePct.toFixed(1)}% < ${t.memFreeMinPct}%`);
  if (s.diskFreeGb < t.diskFreeMinGb) r.push(`disk free ${s.diskFreeGb.toFixed(0)} GB < ${t.diskFreeMinGb} GB`);
  if (t.panesMax > 0 && s.panes < 0) r.push("session count unknown");
  if (t.panesMax > 0 && s.panes > t.panesMax) r.push(`panes ${s.panes} > ${t.panesMax}`);
  return r;
};

export type GuardState = { alerting: boolean; computeReady?: boolean };

export const guardTick = (s: HostSample, t: GuardThresholds, state: GuardState): string[] => {
  const out: string[] = [];
  const reasons = alertReasons(s, t);
  const alerting = reasons.length > 0;
  if (alerting !== state.alerting) {
    out.push(
      alerting
        ? `HOST_GUARD ALERT ${reasons.join(" | ")}`
        : `HOST_GUARD CLEAR load ${s.load1.toFixed(0)}, memory free ${+s.memFreePct.toFixed(1)}%, disk free ${s.diskFreeGb.toFixed(0)} GB, swap free ${s.swapFreeGb.toFixed(1)} GB`,
    );
    state.alerting = alerting;
  }
  // Hysteresis: a ready host turns busy only halfway from loadOk to loadAlert, so load hovering near loadOk does not wake every subscribed session with flapping events.
  const busyAt = Math.max(t.loadOk, t.loadOk + (t.loadAlert - t.loadOk) / 2);
  const ready = s.load1 < (state.computeReady === true ? busyAt : t.loadOk);
  if (ready !== state.computeReady) {
    out.push(
      ready
        ? `HOST_GUARD COMPUTE_READY load ${s.load1.toFixed(0)} < ${t.loadOk}`
        : `HOST_GUARD COMPUTE_BUSY load ${s.load1.toFixed(0)}`,
    );
    state.computeReady = ready;
  }
  return out;
};
