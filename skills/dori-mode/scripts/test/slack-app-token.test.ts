import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { slackAppToken, TokenFileError } from "../src/slack-token.ts";
import { withState } from "./fakes.ts";

// #1: Socket Mode's app-level token is read from an owner-only file like the bot token's, never from a raw variable.
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const home = (): string => realpathSync(state.dir);
const read = (env: Record<string, string> = {}, platform = "linux"): string =>
  slackAppToken(env, platform, process.getuid?.(), join(home(), "config.json"));
const tokenFile = (dir: string, mode: number, name = "slack-app-token"): string => {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, " xapp-1-token\n");
  chmodSync(file, mode);
  return file;
};

test("the home's own slack-app-token is read when DORI_SLACK_APP_TOKEN_FILE is unset; a named file inside wins", () => {
  tokenFile(home(), 0o600);
  expect(read()).toBe("xapp-1-token");
  const named = tokenFile(join(home(), "keys"), 0o600, "app");
  writeFileSync(named, "xapp-1-named\n");
  expect(read({ DORI_SLACK_APP_TOKEN_FILE: named })).toBe("xapp-1-named");
});

test("an app token file open to group or others is refused, naming the variable", () => {
  tokenFile(home(), 0o644);
  expect(() => read()).toThrow(/^DORI_SLACK_APP_TOKEN_FILE .* is open to group or others/);
});

test("a missing app token file is refused, never read as no token", () => {
  expect(() => read()).toThrow(TokenFileError);
  expect(() => read()).toThrow(/^DORI_SLACK_APP_TOKEN_FILE .*slack-app-token cannot be read/);
});

test("an app token file outside the home is refused unless DORI_SLACK_TOKEN_FILE_OUTSIDE_HOME=1", () => {
  const elsewhere = join(home(), "..", `elsewhere-${process.pid}`);
  const outside = tokenFile(elsewhere, 0o600);
  try {
    expect(() => read({ DORI_SLACK_APP_TOKEN_FILE: outside })).toThrow(/^DORI_SLACK_APP_TOKEN_FILE .* is outside/);
    expect(read({ DORI_SLACK_APP_TOKEN_FILE: outside, DORI_SLACK_TOKEN_FILE_OUTSIDE_HOME: "1" })).toBe("xapp-1-token");
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
