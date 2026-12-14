import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
let unix: string;
let requests: { route: string; body: Record<string, unknown> | null }[];
let server: Bun.Server<undefined> | undefined;
let listed: typeof projects;

beforeEach(() => {
  listed = projects;
  state = withState();
  unix = join(state.dir, "hub.sock");
  requests = [];
  writeFileSync(join(state.dir, "config.json"), JSON.stringify({ stateDir: state.dir }));
});
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  state.done();
});

const projects = [
  { id: 4, name: "ai-nas", channel: "C2", archived: false, lastAt: "2026-12-14T01:00:00.000Z", conversationCount: 11 },
  { id: 5, name: "old", channel: "C3", archived: true, lastAt: null, conversationCount: 0 },
];

const serve = (reply: (route: string, body: Record<string, unknown> | null) => Response) => {
  server = Bun.serve({
    unix,
    async fetch(req) {
      const route = `${req.method} ${new URL(req.url).pathname}`;
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : null;
      requests.push({ route, body });
      return route === "GET /lead/projects" ? Response.json({ projects: listed }) : reply(route, body);
    },
  });
};

const cli = (...args: string[]) =>
  run(
    [
      "env",
      `DORI_CONFIG=${join(state.dir, "config.json")}`,
      `DORI_APP_HUB_SOCKET=${unix}`,
      process.execPath,
      join(import.meta.dir, "../src/cli.ts"),
      ...args,
    ],
    { timeoutMs: 5_000 },
  );

const posted = (): Record<string, unknown>[] =>
  requests.filter((r) => r.route.startsWith("POST")).map((r) => ({ ...(r.body ?? {}), clientId: undefined }));

test("send --new opens a conversation in the project named by p<id> or by name, and only there", async () => {
  serve((_, body) =>
    Response.json({ message: { id: 9, threadId: 30, project: `p${body?.["project"]}` } }, { status: 201 }),
  );
  const sent = { code: 0, out: "SENT 9 thread=30 project=p4", err: "" };
  expect(await cli("send", "app", "--new", "--project", "p4", "--text", "hi")).toEqual(sent);
  expect(await cli("send", "app", "--new", "--project", "ai-nas", "--text", "hi")).toEqual(sent);
  expect(posted()).toEqual([
    { new: true, project: 4, text: "hi", clientId: undefined },
    { new: true, project: 4, text: "hi", clientId: undefined },
  ]);
  expect(requests.map((r) => r.route)).toEqual([
    "GET /lead/projects",
    "POST /lead/messages",
    "GET /lead/projects",
    "POST /lead/messages",
  ]);
});

test.each([
  [["--to", "C1", "--new"], "app takes --thread ID or --new [--project p<id>|NAME], not --to"],
  [[], "give exactly one of --thread ID and --new"],
  [["--new", "--thread", "3"], "give exactly one of --thread ID and --new"],
  [["--thread", "3", "--project", "p4"], "--project goes with --new: a reply stays in its conversation"],
  [["--new", "--project", "nope"], "no project named nope; see dori app project ls"],
])("send app %j is refused without posting", async (flags, err) => {
  serve(() => Response.json({ error: "unexpected" }, { status: 500 }));
  expect(await cli("send", "app", ...flags, "--text", "hi")).toEqual({ code: 1, out: "", err });
  expect(posted()).toEqual([]);
});

test("project ls prints one line per project, or the list as JSON", async () => {
  serve(() => Response.json({ error: "unexpected" }, { status: 500 }));
  expect(await cli("app", "project", "ls")).toEqual({
    code: 0,
    out: "p4 ai-nas C2 2026-12-14T01:00:00.000Z 11\np5 old C3 - 0 archived",
    err: "",
  });
  expect(JSON.parse((await cli("app", "project", "ls", "--json")).out)).toEqual(projects);
});

test("attach moves a conversation into a project by name or out of every project, and says whether it moved", async () => {
  serve((_, body) =>
    Response.json({
      conversation: 12,
      project: body?.["project"] === null ? "-" : "p4",
      moved: body?.["project"] !== null,
    }),
  );
  expect(await cli("app", "project", "attach", "--conversation", "12", "--project", "ai-nas")).toEqual({
    code: 0,
    out: "ATTACHED 12 p4 moved",
    err: "",
  });
  expect(await cli("app", "project", "attach", "--conversation", "12", "--none")).toEqual({
    code: 0,
    out: "ATTACHED 12 - unchanged",
    err: "",
  });
  expect(requests.filter((r) => r.route.startsWith("POST"))).toEqual([
    { route: "POST /lead/conversations/12/project", body: { project: 4 } },
    { route: "POST /lead/conversations/12/project", body: { project: null } },
  ]);
});

test.each([
  [["--conversation", "12"], "give exactly one of --project p<id>|NAME and --none"],
  [["--conversation", "12", "--none", "--project", "p4"], "give exactly one of --project p<id>|NAME and --none"],
  [["--conversation", "0", "--none"], "--conversation must be a conversation id, a whole number above 0"],
  [["--none"], "--conversation must be a conversation id, a whole number above 0"],
])("attach %j is refused without posting", async (flags, err) => {
  serve(() => Response.json({ error: "unexpected" }, { status: 500 }));
  expect(await cli("app", "project", "attach", ...flags)).toEqual({ code: 1, out: "", err });
  expect(posted()).toEqual([]);
});

test("a move receipt for another project is not reported as attached", async () => {
  serve(() => Response.json({ conversation: 12, project: "p9", moved: true }));
  expect(await cli("app", "project", "attach", "--conversation", "12", "--project", "p4")).toEqual({
    code: 1,
    out: "",
    err: "app: invalid move receipt",
  });
});

test("a hub refusal of a move is one line, as for messages", async () => {
  serve(() => Response.json({ error: "project-archived" }, { status: 409 }));
  expect((await cli("app", "project", "attach", "--conversation", "12", "--project", "p5")).err).toBe(
    "app conversations/12/project: HTTP 409 project-archived",
  );
});

test("a project named like another project's id is refused instead of picking one", async () => {
  serve(() => Response.json({ error: "unexpected" }, { status: 500 }));
  listed = [...projects, { id: 7, name: "p4", channel: "C7", archived: false, lastAt: null, conversationCount: 0 }];
  expect(await cli("send", "app", "--new", "--project", "p4", "--text", "hi")).toEqual({
    code: 1,
    out: "",
    err: "p4 names project p7 and is also the id of another project",
  });
  expect(posted()).toEqual([]);
});

test("a name shaped like p<id> picks the project of that name when no project has that id", async () => {
  serve((_, body) =>
    Response.json({ message: { id: 9, threadId: 30, project: `p${body?.["project"]}` } }, { status: 201 }),
  );
  listed = [...projects, { id: 7, name: "p9", channel: "C7", archived: false, lastAt: null, conversationCount: 0 }];
  expect((await cli("send", "app", "--new", "--project", "p9", "--text", "hi")).out).toBe(
    "SENT 9 thread=30 project=p7",
  );
});

test("project create posts once with a client id and prints CREATED, or EXISTS when the hub already made it", async () => {
  serve((_, body) =>
    Response.json(
      { project: "p9", name: body?.["name"], channel: "C9", created: body?.["clientId"] !== "lead-create-0001" },
      { status: 201 },
    ),
  );
  expect(await cli("app", "project", "create", "--name", "budget-app", "--conversation", "12")).toEqual({
    code: 0,
    out: "CREATED p9 budget-app C9",
    err: "",
  });
  expect(
    await cli("app", "project", "create", "--name", "budget-app", "--client-id", "lead-create-0001", "--public"),
  ).toEqual({
    code: 0,
    out: "EXISTS p9 budget-app C9",
    err: "",
  });
  expect(posted()).toEqual([
    { name: "budget-app", conversation: 12, clientId: undefined },
    { name: "budget-app", public: true, clientId: undefined },
  ]);
});

test("a project receipt for another name, or a refusal, prints no CREATED line", async () => {
  serve(() =>
    requests.length === 1
      ? Response.json({ project: "p9", name: "other", channel: "C9" })
      : Response.json({ error: "name-taken" }, { status: 409 }),
  );
  expect((await cli("app", "project", "create", "--name", "budget-app")).err).toBe("app: invalid project receipt");
  expect(await cli("app", "project", "create", "--name", "budget-app")).toEqual({
    code: 1,
    out: "",
    err: "app projects: HTTP 409 name-taken",
  });
});

test("adopt and archive name their project; bad arguments post nothing", async () => {
  serve((route) =>
    Response.json(
      route.endsWith("/archive")
        ? { project: "p4", name: "ai-nas", archived: true }
        : { project: "p8", name: "ops", channel: "CHID" },
    ),
  );
  expect((await cli("app", "project", "adopt", "--channel", "CHID")).out).toBe("ADOPTED p8 ops CHID");
  expect((await cli("app", "project", "archive", "p4")).out).toBe("ARCHIVED p4");
  expect((await cli("app", "project", "adopt", "--channel", "general")).err).toBe(
    "--channel must be a Slack channel id (C... or G...)",
  );
  expect((await cli("app", "project", "archive", "ai-nas")).err).toBe("archive takes the project as p<id>");
  expect((await cli("app", "project", "create")).err).toBe("--name is required: the project's Slack channel name");
  expect(requests.map((r) => r.route)).toEqual(["POST /lead/projects/adopt", "POST /lead/projects/4/archive"]);
});

test("rerunning the same create without --client-id sends the same key, another request a different one", async () => {
  serve((_, body) =>
    Response.json({ project: "p9", name: body?.["name"], channel: "C9", created: true }, { status: 201 }),
  );
  await cli("app", "project", "create", "--name", "budget-app", "--conversation", "12");
  await cli("app", "project", "create", "--name", "budget-app", "--conversation", "12");
  await cli("app", "project", "create", "--name", "budget-app");
  await cli("app", "project", "create", "--name", "budget-app", "--conversation", "12", "--public");
  const keys = requests.map((r) => (r.body as Record<string, unknown> | undefined)?.["clientId"]);
  expect(keys[0]).toMatch(/^create-[0-9a-f]{32}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});

test("an archive receipt that does not say archived, and an inherited verb name, print no success", async () => {
  serve(() => Response.json({ project: "p4", name: "ai-nas" }));
  expect((await cli("app", "project", "archive", "p4")).err).toBe("app: invalid archive receipt");
  expect((await cli("app", "project", "constructor")).code).toBe(1);
});
