import { afterEach, beforeEach, expect, test } from "bun:test";

import type { FlowDeps } from "../src/done-flow.ts";
import { laneHeavyTick, newLaneHeavyState } from "../src/lane-heavy.ts";
import type { Lane } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { depsFor, fakeClock, fakeRunner, hcSent, newWorld, withState, type World } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const THRESHOLDS = { laneHeavyCores: 4, laneHeavySeconds: 120 };
const TICK_MS = 60_000;

const lane = (key: string, pane: string, extra: Partial<Lane> = {}): Lane => ({
  key,
  title: key,
  thread: "none",
  sessionRef: { runtime: "hc", id: pane },
  pane,
  brief: `/briefs/${key}.md`,
  done: "merged acme/app#1",
  openedAt: "2026-01-01T11:00:00.000Z",
  ...extra,
});

/** A ps table: the lane's shell (pid 900) and a build under it whose cumulative CPU is `buildSeconds`. */
const table = (buildSeconds: number, other = 0): string => {
  const clock = (s: number) =>
    `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  return [
    `  1     0 00:09:00 /sbin/init`,
    `900     1 00:00:02 -zsh`,
    `901   900 ${clock(buildSeconds)} cargo build --release --workspace`,
    `950     1 ${clock(other)} node /srv/other-owner.js`,
  ].join("\n");
};

let state: ReturnType<typeof withState>;
let world: World;
let clock: ReturnType<typeof fakeClock>;
let tables: string[];

const deps = (): FlowDeps => {
  const base = depsFor(world, clock, state.dir, {
    runtime: "hc",
    leadPane: "t96",
    machines: { "worklab-mbp": { home: "/Users/kether", shell: "/bin/zsh", pathDirs: [] } },
  });
  const inner = fakeRunner(world);
  const run: Runner = async (argv, opts) => {
    if (argv[0] !== "ps") return inner(argv, opts);
    const out = tables.shift();
    return out === undefined ? { code: 1, out: "", err: "no table" } : { code: 0, out, err: "" };
  };
  return { ...base, run };
};

const tick = async (d: FlowDeps, s: ReturnType<typeof newLaneHeavyState>, at: number): Promise<string[]> => {
  clock.at = at;
  return laneHeavyTick(d, THRESHOLDS, s);
};

beforeEach(() => {
  state = withState();
  world = newWorld();
  world.terminals = { t5: hcTerm({ pid: 900 }), t6: hcTerm({ pid: 777 }) };
  clock = fakeClock(Date.parse("2026-01-01T12:00:00.000Z"));
  tables = [];
});
afterEach(() => state.done());

const T0 = Date.parse("2026-01-01T12:00:00.000Z");

test("a lane whose tree keeps more than N cores busy for M seconds is reported once and told to move the work", async () => {
  const d = deps();
  await d.registry.write(lane("heavy-lane", "t5"));
  const s = newLaneHeavyState();
  // The build burns 300 CPU seconds in each 60 s tick: 5 cores.
  tables.push(table(10), table(310), table(610), table(910));

  expect(await tick(d, s, T0)).toEqual([]);
  expect(await tick(d, s, T0 + TICK_MS)).toEqual([]);
  const third = await tick(d, s, T0 + 2 * TICK_MS);
  expect(third[0]).toBe("HOST_GUARD LANE_HEAVY heavy-lane cargo build --release --workspace (5.0 cores for 120 s)");
  expect(third[1]).toMatch(/^HOST_GUARD LANE_NUDGE heavy-lane (delivered|unconfirmed|failed)$/);
  expect(hcSent(world).some((text) => text.includes("worklab-mbp"))).toBe(true);
  expect(await tick(d, s, T0 + 3 * TICK_MS)).toEqual([]);
  expect(world.calls.some((c) => c.includes("kill"))).toBe(false);
});

test("a burst shorter than M seconds, or a quiet lane, reports nothing", async () => {
  const d = deps();
  await d.registry.write(lane("quiet-lane", "t5"));
  const s = newLaneHeavyState();
  tables.push(table(10), table(310), table(311), table(312), table(313));

  for (let i = 0; i < 5; i++) expect(await tick(d, s, T0 + i * TICK_MS)).toEqual([]);
  expect(world.calls.some((c) => c[0] === "kill")).toBe(false);
});

test("a lane that cannot be read for a tick starts its heavy spell over, so two separate bursts are never one", async () => {
  const d = deps();
  await d.registry.write(lane("flaky-lane", "t5"));
  const s = newLaneHeavyState();
  tables.push(table(10), table(310), table(310), table(610));

  expect(await tick(d, s, T0)).toEqual([]);
  expect(await tick(d, s, T0 + TICK_MS)).toEqual([]);
  delete world.terminals["t5"];
  expect(await tick(d, s, T0 + 2 * TICK_MS)).toEqual([]);
  world.terminals["t5"] = hcTerm({ pid: 900 });
  expect(await tick(d, s, T0 + 3 * TICK_MS)).toEqual([]);
});

test("CPU of processes outside the lane's tree is not charged to it", async () => {
  const d = deps();
  await d.registry.write(lane("busy-neighbour", "t5"));
  const s = newLaneHeavyState();
  tables.push(table(10, 0), table(11, 600), table(12, 1200), table(13, 1800));

  for (let i = 0; i < 4; i++) expect(await tick(d, s, T0 + i * TICK_MS)).toEqual([]);
});

test("a lane on another machine is not judged by this host's processes, even when its pid matches a busy local tree", async () => {
  world.terminals = { "worklab-mbp/t7": hcTerm({ pid: 900 }) };
  const d = deps();
  await d.registry.write(lane("far-lane", "worklab-mbp/t7", { machine: "worklab-mbp" }));
  const s = newLaneHeavyState();
  tables.push(table(10), table(310), table(610), table(910));

  for (let i = 0; i < 4; i++) expect(await tick(d, s, T0 + i * TICK_MS)).toEqual([]);
});
