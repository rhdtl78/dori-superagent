import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

const keyId = "v2eab3h_-x-iQr08xVgPdxuzeQ9TuCri203-q95j_qM";
const fingerprint = "BF67-9A6F-787F-FB1F-A242";
const pending = {
  keyId,
  device: "phone",
  fingerprint,
  label: "new phone",
  status: "pending",
  createdAt: "2026-12-15T01:00:00.000Z",
  approvedAt: null,
  approvedBy: null,
  revokedAt: null,
  lastUsedAt: null,
};
const old = {
  ...pending,
  keyId: `-${"a".repeat(41)}A`,
  fingerprint: "F9A6-9A69-A69A-69A6-9A69",
  label: "old",
  status: "revoked",
  approvedAt: "2026-12-15T02:00:00.000Z",
  approvedBy: "lead",
  revokedAt: "2026-12-15T04:00:00.000Z",
  lastUsedAt: "2026-12-15T03:00:00.000Z",
};
const list = "GET /lead/devices";
const approve = `POST /lead/devices/${keyId}/approve`;
const approved = { keyId, status: "active" };
let state: ReturnType<typeof withState>;
let unix: string;
let server: Bun.Server<undefined>;
let routes: string[];
let keys: readonly unknown[];
let receipt: unknown;
let status: number;

beforeEach(() => {
  state = withState();
  unix = join(state.dir, "lead.sock");
  routes = [];
  keys = [old, pending];
  receipt = approved;
  status = 200;
  server = Bun.serve({
    unix,
    fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      routes.push(route);
      return route === list ? Response.json({ keys }) : Response.json(receipt, { status });
    },
  });
});
afterEach(async () => {
  await server.stop(true);
  state.done();
});

const device = (...args: string[]) =>
  run(
    [
      "env",
      `DORI_CONFIG=${join(state.dir, "config.json")}`,
      `DORI_APP_HUB_SOCKET=${unix}`,
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      "app",
      "device",
      ...args,
    ],
    { timeoutMs: 5000 },
  );

test("device ls names the missing lead socket rather than suggesting a URL or port", async () => {
  unix = join(state.dir, "missing.sock");
  const result = await device("ls");
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.err).toContain(`${unix}: ENOENT`);
  expect(result.err).toContain("DORI_APP_HUB_SOCKET");
  expect(result.err).not.toMatch(/url or port/i);
});

test("device ls prints one line per key with creation, approval, revocation and last use in order", async () => {
  expect(await device("ls")).toEqual({
    code: 0,
    out: [
      `${old.keyId} phone ${old.fingerprint} "old" revoked ${old.createdAt} ${old.approvedAt} ${old.revokedAt} ${old.lastUsedAt}`,
      `${keyId} phone ${fingerprint} "new phone" pending ${pending.createdAt} - - -`,
    ].join("\n"),
    err: "",
  });
  expect(routes).toEqual([list]);
});

test("device ls --json returns only public key metadata", async () => {
  keys = [{ ...pending, privateKey: "not public" }];
  const result = await device("ls", "--json");
  expect(JSON.parse(result.out)).toEqual([pending]);
  expect(result.err).toBe("");
});

test("approve checks the selected key ignoring case, spaces and hyphens, then identifies what it approved", async () => {
  expect(await device("approve", keyId, "--fingerprint", "bf67 9A6F\t787f-fb1fa242")).toEqual({
    code: 0,
    out: `APPROVED ${keyId} phone ${fingerprint} "new phone"`,
    err: "",
  });
  expect(routes).toEqual([list, approve]);
});

test.each([
  { args: [] },
  { args: ["--fingerprint"] },
  { args: ["--fingerprint", ""] },
  { args: ["--fingerprint", "   "] },
  { args: ["--fingerprint", "--fingerprint"] },
  { args: ["--fingerprint", fingerprint, "--fingerprint", fingerprint] },
])("approve requires one nonempty fingerprint before contacting the hub: %j", async ({ args }) => {
  const result = await device("approve", keyId, ...args);
  expect(result.code).toBe(1);
  expect(result.err).toContain("--fingerprint");
  expect(routes).toEqual([]);
});

test.each([
  keyId.slice(1),
  `${keyId}A`,
  keyId.replace("_", "/"),
  keyId.replace("_-", ".."),
  keyId.replace("_", " "),
  keyId.replace("_", "+"),
])("revoke refuses invalid key ID %j before any request", async (id) => {
  const result = await device("revoke", id);
  expect(routes).toEqual([]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("keyId");
});

test.each([
  fingerprint.replace("F-F", "\uFB00"),
  fingerprint.replace("A", "Ａ"),
  fingerprint.replace("A", "A\u0301"),
  fingerprint.replace("A", "ı"),
  fingerprint.replace("A", "İ"),
  fingerprint.replace("-", "\u200B"),
  fingerprint.replace("-", "\u00A0"),
  fingerprint.replace("-", "\uFEFF"),
  `${fingerprint}.`,
  fingerprint.slice(0, -1),
])("invalid fingerprint %j is a usage error before any request", async (words) => {
  const result = await device("approve", keyId, "--fingerprint", words);
  expect(routes).toEqual([]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("--fingerprint");
});

test.each([old.fingerprint, fingerprint.replace("2", "3")])(
  "a mismatched fingerprint %s never sends approval",
  async (words) => {
    const result = await device("approve", keyId, "--fingerprint", words);
    expect(routes).toEqual([list]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("fingerprint mismatch");
  },
);

test.each(["active", "revoked"])("%s is not pending even with the right fingerprint", async (state) => {
  keys = [{ ...pending, status: state }];
  const result = await device("approve", keyId, "--fingerprint", fingerprint);
  expect(routes).toEqual([list]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("not pending");
});

test("an unknown ID cannot approve another key by fingerprint", async () => {
  const result = await device("approve", "A".repeat(43), "--fingerprint", fingerprint);
  expect(routes).toEqual([list]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("unknown device key");
});

test("revoke takes a literal key ID even when it starts with a dash", async () => {
  receipt = { keyId: old.keyId, status: "revoked" };
  expect(await device("revoke", old.keyId)).toEqual({ code: 0, out: `REVOKED ${old.keyId}`, err: "" });
  expect(routes).toEqual([`POST /lead/devices/${old.keyId}/revoke`]);
});

test.each([
  [404, "not-found", "unknown device key"],
  [409, "key-state", "check the device key status"],
  [429, "active-limit", "two active keys"],
] as const)("approval HTTP %i is explained without retry or a success line", async (code, error, hint) => {
  status = code;
  receipt = { error };
  const result = await device("approve", keyId, "--fingerprint", fingerprint);
  expect(result.code).toBe(1);
  expect(result.out).toBe("");
  expect(result.err).toContain(`HTTP ${code} ${error}:`);
  expect(result.err).toContain(hint);
  expect(routes).toEqual([list, approve]);
});

test.each([
  { ...approved, keyId: old.keyId },
  { keyId, status: "revoked" },
])("a wrong approval receipt %j never prints APPROVED", async (wrong) => {
  receipt = wrong;
  expect(await device("approve", keyId, "--fingerprint", fingerprint)).toEqual({
    code: 1,
    out: "",
    err: "app: invalid device approval receipt",
  });
});
