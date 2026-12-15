import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type PreflightInput, preflightScript } from "../src/remote-preflight.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let home: string;
let bin: string;

const stub = (name: string, body: string): void => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
const leadTerminals = (...addresses: string[]): void =>
  writeFileSync(join(state.dir, "ls.json"), JSON.stringify({ terminals: addresses.map((address) => ({ address })) }));

beforeEach(() => {
  state = withState();
  home = join(state.dir, "home");
  bin = join(state.dir, "bin");
  for (const dir of [bin, join(home, ".omo/agent"), join(home, ".ssh"), join(state.dir, "repo")])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".omo/agent/auth.json"), "{}");
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = A\n\temail = a@b.c\n");
  writeFileSync(join(home, ".ssh/id_ed25519"), "private");
  stub("omo", "exit 0");
  stub("hc", `case "$1" in ls) cat "${join(state.dir, "ls.json")}";; exec) exit 0;; esac`);
  leadTerminals("lead/t1");
});
afterEach(() => state.done());

const verdicts = (over: Partial<PreflightInput> = {}): Record<string, string> => {
  const input: PreflightInput = {
    machine: "box",
    config: { home, shell: "/bin/sh", pathDirs: [] },
    cwd: join(state.dir, "repo"),
    needs: [],
    leadMachine: "lead",
    leadPane: "t1",
    leadCli: ["/usr/bin/true"],
    ...over,
  };
  const ran = Bun.spawnSync(["/bin/sh", "-c", preflightScript(input)], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return Object.fromEntries(
    ran.stdout
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").reverse() as [string, string]),
  );
};

test("a machine with everything a lane needs reports every check ok", () => {
  expect(Object.values(verdicts())).not.toContain("missing");
  expect(Object.keys(verdicts())).toEqual([
    "tool:omo",
    "tool:git",
    "tool:hc",
    "cwd",
    "login",
    "git-identity",
    "git-push",
    "lead",
    "lead-cli",
  ]);
});

test("a lead terminal that only shares a prefix with the configured one is missing", () => {
  leadTerminals("lead/t10");
  expect(verdicts()["lead"]).toBe("missing");
});

test("a public ssh key alone is not push credentials", () => {
  unlinkSync(join(home, ".ssh/id_ed25519"));
  writeFileSync(join(home, ".ssh/id_ed25519.pub"), "public");
  expect(verdicts()["git-push"]).toBe("missing");
});

test("an empty private key file is not push credentials", () => {
  writeFileSync(join(home, ".ssh/id_ed25519"), "");
  expect(verdicts()["git-push"]).toBe("missing");
});

test("a directory named like a key is not push credentials", () => {
  unlinkSync(join(home, ".ssh/id_ed25519"));
  mkdirSync(join(home, ".ssh/id_ed25519"));
  expect(verdicts()["git-push"]).toBe("missing");
});

test("a symlinked private key counts, and a link that points nowhere does not", () => {
  const target = join(state.dir, "elsewhere-key");
  writeFileSync(target, "private");
  unlinkSync(join(home, ".ssh/id_ed25519"));
  symlinkSync(target, join(home, ".ssh/id_rsa"));
  expect(verdicts()["git-push"]).toBe("ok");
  unlinkSync(target);
  expect(verdicts()["git-push"]).toBe("missing");
});

test("a credential helper that is configured but empty is not push credentials, a named one is", () => {
  unlinkSync(join(home, ".ssh/id_ed25519"));
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = A\n\temail = a@b.c\n[credential]\n\thelper =\n");
  expect(verdicts()["git-push"]).toBe("missing");
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = A\n\temail = a@b.c\n[credential]\n\thelper = store\n");
  expect(verdicts()["git-push"]).toBe("ok");
});

test("a private key the lane cannot read is not push credentials", () => {
  if (process.getuid?.() === 0) return;
  chmodSync(join(home, ".ssh/id_ed25519"), 0o000);
  expect(verdicts()["git-push"]).toBe("missing");
});

test("a tool the lane asks for that is not installed is missing", () => {
  expect(verdicts({ needs: ["no-such-tool-xyz"] })["tool:no-such-tool-xyz"]).toBe("missing");
});
