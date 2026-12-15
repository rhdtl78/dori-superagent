import { shellQuote } from "./launch-footer.ts";
import type { MachineConfig } from "./remote-config.ts";
import type { Runner } from "./run.ts";

export type PreflightInput = {
  readonly machine: string;
  readonly config: MachineConfig;
  readonly cwd: string;
  /** Extra tools this lane needs on the machine (`gh`, `glab`, `gcloud`). */
  readonly needs: readonly string[];
  readonly leadMachine: string;
  readonly leadPane: string;
  /** The lead's bun and CLI: how a lane on the machine runs dori commands on the lead. */
  readonly leadCli: readonly string[];
};

const REQUIRED_TOOLS = ["omo", "git", "hc"] as const;

/**
 * One read-only script on the machine. It prints `ok <check>` or `missing <check>` and reads no secret: the omo login
 * and the push credentials are only checked for existing, never opened.
 */
export const preflightScript = (p: PreflightInput): string =>
  [
    `PATH="${p.config.pathDirs.join(":")}:$PATH"; export PATH`,
    `for t in ${[...REQUIRED_TOOLS, ...p.needs].map(shellQuote).join(" ")}; do command -v "$t" >/dev/null && echo "ok tool:$t" || echo "missing tool:$t"; done`,
    `[ -d ${shellQuote(p.cwd)} ] && echo "ok cwd" || echo "missing cwd"`,
    `[ -s "$HOME/.omo/agent/auth.json" ] && echo "ok login" || echo "missing login"`,
    `{ git config --global user.name >/dev/null && git config --global user.email >/dev/null; } && echo "ok git-identity" || echo "missing git-identity"`,
    `{ [ -n "$(git config --get credential.helper 2>/dev/null)" ] || { found=; for k in "$HOME"/.ssh/id_*; do case "$k" in *.pub) ;; *) [ -f "$k" ] && [ -s "$k" ] && [ -r "$k" ] && found=1;; esac; done; [ -n "$found" ]; }; } && echo "ok git-push" || echo "missing git-push"`,
    p.leadPane
      ? `hc ls --json 2>/dev/null | grep -Fq ${shellQuote(`"address":"${p.leadMachine}/${p.leadPane}"`)} && echo "ok lead" || echo "missing lead"`
      : `echo "missing lead-pane"`,
    `hc exec --on ${shellQuote(p.leadMachine)} --timeout 30 -- ${p.leadCli.map(shellQuote).join(" ")} >/dev/null 2>&1 && echo "ok lead-cli" || echo "missing lead-cli"`,
  ].join("\n");

const expectedChecks = (p: PreflightInput): string[] => [
  ...[...REQUIRED_TOOLS, ...p.needs].map((t) => `tool:${t}`),
  "cwd",
  "login",
  "git-identity",
  "git-push",
  p.leadPane ? "lead" : "lead-pane",
  "lead-cli",
];

const advice = (m: string, p: PreflightInput, check: string): string => {
  if (check.startsWith("tool:")) {
    const tool = check.slice(5);
    return `${tool} is not on PATH on ${m} (searched ${p.config.pathDirs.join(", ") || "the default PATH"}): install it there, or add its directory to machines.${m}.pathDirs`;
  }
  const byCheck: Readonly<Record<string, string>> = {
    cwd: `${p.cwd} does not exist on ${m}: clone the repository there at the same path under that home`,
    login: `omo has no login on ${m}: run omo there once and sign in with that machine's own subscription (nothing is copied from this host)`,
    "git-identity": `git has no global user.name and user.email on ${m}: set them there`,
    "git-push": `${m} has neither a git credential helper nor a non-empty ssh private key: set up push credentials there (nothing is copied from this host)`,
    lead: `${m} does not see the lead terminal ${p.leadMachine}/${p.leadPane} in its mesh: join the machines or fix leadMachine and leadPane`,
    "lead-pane": "leadPane is not set in the config, so a lane has no terminal to report to",
    "lead-cli": `${m} cannot run the dori CLI on ${p.leadMachine} through hc exec: check the mesh link and that ${p.leadCli.join(" ")} runs there`,
  };
  return byCheck[check] ?? `${check} failed on ${m}`;
};

/** What is missing on the machine for a lane to run there, one sentence per problem; empty when it is ready. */
export const preflightRemote = async (run: Runner, p: PreflightInput): Promise<string[]> => {
  const probe = await run([
    "hc",
    "exec",
    "--on",
    p.machine,
    "--timeout",
    "60",
    "--",
    "/bin/sh",
    "-c",
    preflightScript(p),
  ]);
  if (probe.code !== 0)
    return [`cannot run commands on ${p.machine} (hc exec): ${(probe.err || probe.out).slice(0, 200)}`];
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const line of probe.out.split("\n")) {
    const [verdict, check] = line.trim().split(" ");
    if (!check) continue;
    seen.add(check);
    if (verdict === "missing") problems.push(advice(p.machine, p, check));
  }
  const silent = expectedChecks(p).filter((c) => !seen.has(c));
  return [...problems, ...silent.map((c) => `${c} was not reported by ${p.machine}: the probe did not finish`)];
};
