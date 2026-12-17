import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { formatRef, parseMeshRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "../src/done-flow.ts";
import { adoptLane } from "../src/launch-adopt.ts";
import { laneProcesses } from "../src/lane-processes.ts";
import { launchStatus } from "../src/launch-finished.ts";
import { LaunchError, launchLane } from "../src/launch.ts";
import type { Lane } from "../src/registry.ts";
import type { Runner } from "../src/run.ts";
import { runtimesOf } from "../src/run.ts";
import { resolveSession } from "../src/session-id.ts";
import { agentStatus, listSessions } from "../src/sessions.ts";
import { depsFor, fakeClock, fakeRunner, hcSent, newWorld, withState, type World } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";

const CHECKS = ["tool:omo", "tool:git", "tool:hc", "cwd", "login", "git-identity", "git-push", "lead", "lead-cli"];
const probe = (missing: readonly string[] = []): string =>
  CHECKS.map((c) => `${missing.includes(c) ? "missing" : "ok"} ${c}`).join("\n");

let state: ReturnType<typeof withState>;
let world: World;
let brief: string;
beforeEach(() => {
  state = withState();
  world = newWorld();
  brief = join(state.dir, "brief.md");
  writeFileSync(brief, "# brief\n");
});
afterEach(() => state.done());

const deps = (probeOut = probe()): FlowDeps => {
  const base = depsFor(world, fakeClock(Date.parse("2026-01-01T12:00:00.000Z")), state.dir, {
    runtime: "hc",
    laneRuntime: "hc",
    leadPane: "t96",
    leadMachine: "worklab-pve",
    defaultCwd: join(homedir(), "projects/app"),
    machines: { "worklab-mbp": { home: "/Users/kether", shell: "/bin/zsh", pathDirs: ["$HOME/.bun/bin"] } },
  });
  const inner = fakeRunner(world);
  const run: Runner = async (argv, opts) => {
    if (argv[0] === "hc" && argv[1] === "exec") {
      world.calls.push([...argv]);
      return { code: 0, out: probeOut, err: "" };
    }
    return inner(argv, opts);
  };
  return { ...base, run };
};

const input = () => ({ key: "remote-lane", title: "t", brief, done: "closed acme/app#3" });
const created = () => world.calls.find((c) => c[0] === "hc" && c[2] === "run");

test("a lane launched --on a machine opens its terminal there, records the machine and ships no secret", async () => {
  const d = deps();
  const { lane } = await launchLane(d, { ...input(), machine: "worklab-mbp" });

  expect(lane.machine).toBe("worklab-mbp");
  expect(lane.pane).toBe("worklab-mbp/t1");
  expect((await d.registry.read("remote-lane"))?.machine).toBe("worklab-mbp");
  const run = created() ?? [];
  expect(run[run.indexOf("--on") + 1]).toBe("worklab-mbp");
  expect(run[run.indexOf("--cwd") + 1]).toBe("/Users/kether/projects/app");
  expect(run.slice(run.indexOf("--") + 1)).toEqual(["env", "/bin/zsh"]);
  expect(hcSent(world)[0]).toContain('env PATH="$HOME/.bun/bin:$PATH" omo');
  expect(hcSent(world)[0]).toContain("/remote-files/worklab-mbp/t1/brief.md");
  expect(hcSent(world)[0]).not.toContain(brief);
});

test("a lane records the machine it runs on as device: its --on machine, or this host's leadMachine", async () => {
  const d = deps();
  const { lane: remote } = await launchLane(d, { ...input(), machine: "worklab-mbp" });
  expect((await d.registry.read(remote.key))?.device).toBe("worklab-mbp");
  const { lane: local } = await launchLane(d, { ...input(), key: "local-lane" });
  expect((await d.registry.read(local.key))?.device).toBe("worklab-pve");
});

test("a brief that cannot be sent to the machine closes the terminal just opened and starts nothing", async () => {
  const d = deps();
  const failing: Runner = async (argv, opts) =>
    argv[2] === "put" ? { code: 1, out: "", err: "no space" } : d.run(argv, opts);

  await expect(launchLane({ ...d, run: failing }, { ...input(), machine: "worklab-mbp" })).rejects.toBeInstanceOf(
    LaunchError,
  );
  expect(world.terminals).toEqual({});
  expect(hcSent(world)).toEqual([]);
  expect(await d.registry.read("remote-lane")).toBeNull();
});

test("a remote lane's footer runs dori on the lead and reports to the lead's mesh address", async () => {
  await launchLane(deps(), { ...input(), machine: "worklab-mbp" });

  const text = await Bun.file(brief).text();
  expect(text).toContain("hc exec --on worklab-pve");
  expect(text).toContain('["hc","send","worklab-pve/t96","--","[REPORT] ..."]');
});

test("a machine missing what a lane needs is refused with each gap, and nothing starts", async () => {
  const d = deps(probe(["tool:omo", "login"]));
  const refusal = await launchLane(d, { ...input(), machine: "worklab-mbp" }).catch((e: unknown) => e);

  expect(refusal).toBeInstanceOf(LaunchError);
  const message = (refusal as LaunchError).message;
  expect(message).toContain("omo is not on PATH on worklab-mbp");
  expect(message).toContain("omo has no login on worklab-mbp");
  expect(created()).toBeUndefined();
  expect(await d.registry.read("remote-lane")).toBeNull();
});

test("a machine that is not configured is refused before anything runs", async () => {
  const d = deps();
  await expect(launchLane(d, { ...input(), machine: "homelab-mba" })).rejects.toBeInstanceOf(LaunchError);
  expect(world.calls).toEqual([]);
});

test("a launch without --on stays on this host", async () => {
  const { lane } = await launchLane(deps(), input());

  expect(lane.machine).toBeUndefined();
  expect(created()).not.toContain("--on");
  expect(world.calls.some((c) => c[1] === "exec")).toBe(false);
});

test("a lane already running on another machine is adopted with its machine recorded", async () => {
  const d = deps();
  await adoptLane(d, { ...input(), key: "adopted-remote", pane: "hc:worklab-mbp/t9" });

  const lane = await d.registry.read("adopted-remote");
  expect(lane?.sessionRef).toEqual({ runtime: "hc", id: "worklab-mbp/t9" });
  expect(lane?.machine).toBe("worklab-mbp");
});

test("an agent running on another machine reads as working, never gone", async () => {
  world.terminals = { "worklab-mbp/t2": hcTerm({ status: { state: "working", app: "omo" } }) };
  const rts = runtimesOf(deps());
  const ref = { runtime: "hc", id: "worklab-mbp/t2" } as const;

  expect(await agentStatus(rts, ref)).toBe("working");
  expect(await launchStatus(rts, ref)).toEqual({ status: "working" });
  expect(await launchStatus(rts, { ...ref, id: "worklab-mbp/t9" })).toEqual({ status: "gone" });
});

test("the processes of a lane on another machine are never read from this host's table", async () => {
  const d = deps();
  const ref = { runtime: "hc", id: "worklab-mbp/t2" } as const;

  expect(await laneProcesses(runtimesOf(d), d.run, ref)).toContain("worklab-mbp");
  expect(world.calls.some((c) => c[0] === "ps")).toBe(false);
});

test("a terminal on another machine is never matched to an omo session through this host's process table", async () => {
  world.terminals = { "worklab-mbp/t7": hcTerm({ pid: 900 }) };
  const d = deps();
  const table = [
    { pid: 900, ppid: 1, cmd: "-bash" },
    { pid: 901, ppid: 900, cmd: "omo --session local-lane-session" },
  ];
  const ref = { runtime: "hc", id: "worklab-mbp/t7" } as const;

  const hit = await resolveSession(ref, "/repo", table, { run: d.run, sessionsDir: state.dir, rts: runtimesOf(d) });
  expect(hit).toEqual({ id: "", via: "none" });
});

test("the brief sent to the machine carries no Slack token", async () => {
  const before = process.env["DORI_SLACK_TOKEN"];
  process.env["DORI_SLACK_TOKEN"] = "xoxb-canary-secret-value";
  try {
    await launchLane(deps(), { ...input(), machine: "worklab-mbp" });
  } finally {
    if (before === undefined) delete process.env["DORI_SLACK_TOKEN"];
    else process.env["DORI_SLACK_TOKEN"] = before;
  }

  expect(await Bun.file(brief).text()).not.toContain("xoxb-canary-secret-value");
});

test("sessions on another machine are listed only when a lane owns them", async () => {
  world.terminals = {
    t1: hcTerm(),
    "worklab-mbp/t2": hcTerm({ labels: { "dori.group": "dori" } }),
    "worklab-mbp/t3": hcTerm(),
  };
  const d = deps();
  const owned: Pick<Lane, "sessionRef"> = {
    sessionRef: parseMeshRef("hc:worklab-mbp/t2") ?? { runtime: "hc", id: "" },
  };

  const ids = async (lanes: (typeof owned)[]) =>
    (await listSessions(runtimesOf(d), { lanes })).map((s) => formatRef(s.ref));

  expect(await ids([owned])).toEqual(["hc:t1", "hc:worklab-mbp/t2"]);
  expect(await ids([])).toEqual(["hc:t1"]);
});
