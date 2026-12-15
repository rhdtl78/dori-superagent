import { laneGoalActive } from "./goal-record.ts";
import type { Runtimes } from "../../../../src/runtime/registry.ts";
import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { launchFinished, launchScreen, launchStatus } from "./launch-finished.ts";
import { closedMeanwhile } from "./sessions.ts";
import { startupFailure } from "./startup-screen.ts";

// The first check is 20 s after start, then the screen and status are re-read every 10 s until `startupWaitSeconds`.
const FIRST_CHECK_MS = 20_000;
const RECHECK_MS = 10_000;
const ready = (s: string | undefined): boolean => s === "idle" || s === "working";
const unreported = (s: string | undefined): boolean => s === undefined || s === "unknown";
// `goalMarker` is the agent's status text while a goal is active (omo: `Pursuing goal`). A lane that starts but never
// sets its goal stops after its first turn, so a ready status alone is not a good start. The status line shares its row
// with other extensions' status text, so the marker is matched in the footer (the last lines), never in agent output
// that quotes it. An empty marker turns the check off. The footer is cut to the pane's width (a narrow pane shows
// "Pur..."), so omo's own goal record for the lane's session counts too, whatever the width (#122).
const goalShown = (screen: string, marker: string): boolean =>
  screen
    .split("\n")
    .filter((s) => s.trim())
    .slice(-3)
    .join("\n")
    .includes(marker);

export const startupCheck = async (
  deps: FlowDeps,
  rts: Runtimes,
  ref: SessionRef,
  key: string,
  cwd: string,
): Promise<string> => {
  const pane = ref.id;
  const started = deps.clock.now();
  await deps.clock.sleep(FIRST_CHECK_MS);
  if (await closedMeanwhile(deps, rts, ref, key)) return `STARTUP_DONE ${key}`;
  const screen = await launchScreen(deps, rts, ref, key);
  if (screen === null) return `STARTUP_DONE ${key}`;
  const bad = startupFailure(screen);
  if (bad) return `STARTUP_ERROR ${key} ${pane}: ${bad}`;
  const { status, error } = await launchStatus(rts, ref);
  if (status === "gone" && (await launchFinished(deps, key))) return `STARTUP_DONE ${key}`;
  // No status and no lookup error is an agent still starting (a slow host can take minutes, #202): it is waited for in
  // the goal wait. A lookup error, a `shell` or any other status ends the launch below at once.
  if (ready(status) || (unreported(status) && !error)) {
    const marker = deps.config.goalMarker;
    const hasGoal = (shown: string): boolean =>
      goalShown(shown, marker) || laneGoalActive(deps.config.sessionsDir, cwd, key, started);
    const rechecks = Math.max(0, Math.ceil((deps.config.startupWaitSeconds * 1000 - FIRST_CHECK_MS) / RECHECK_MS));
    let shown = screen;
    let current = status;
    for (let check = 0; !ready(current) || (marker && !hasGoal(shown)); check++) {
      if (check >= rechecks) {
        const waited = Math.round((deps.clock.now() - started) / 1000);
        return ready(current)
          ? `STARTUP_NO_GOAL ${key} ${pane}: the agent is running but shows no goal after ${waited} s; last lines: ${lastLines(shown)}`
          : `STARTUP_UNCONFIRMED ${key} ${pane}: no ready agent status (${current ?? "none"}) after ${waited} s; last lines: ${lastLines(shown)}`;
      }
      await deps.clock.sleep(RECHECK_MS);
      if (await closedMeanwhile(deps, rts, ref, key)) return `STARTUP_DONE ${key}`;
      const nextScreen = await launchScreen(deps, rts, ref, key);
      if (nextScreen === null) return `STARTUP_DONE ${key}`;
      shown = nextScreen;
      // The goal is only good news while the agent is still running: re-check the status on every re-read.
      const again = await launchStatus(rts, ref);
      current = again.status;
      if (current === "gone" && (await launchFinished(deps, key))) return `STARTUP_DONE ${key}`;
      if (again.error || !(ready(current) || unreported(current))) {
        const lost = again.error
          ? `status lookup failed: ${again.error}`
          : `agent status became ${again.status ?? "none"}`;
        return `STARTUP_UNCONFIRMED ${key} ${pane}: ${lost} while waiting for its goal; last lines: ${lastLines(shown)}`;
      }
      // A late failure stops the agent. A working agent's own output may quote these phrases (a file or log it reads),
      // so only an idle agent with no goal is checked for one.
      const failed = current !== "working" && !hasGoal(shown) ? startupFailure(shown) : null;
      if (failed) return `STARTUP_ERROR ${key} ${pane}: ${failed}`;
    }
    return `STARTUP_OK ${key} ${pane}`;
  }
  const why = error ? `status lookup failed: ${error}` : `no ready agent status (${status ?? "none"})`;
  return `STARTUP_UNCONFIRMED ${key} ${pane}: ${why}; last lines: ${lastLines(screen)}`;
};

export const lastLines = (screen: string): string =>
  screen
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" / ")
    .replace(/\/(Users|home|Volumes|private)\/\S+/g, "(local path)")
    .slice(0, 240) || "(blank)";
