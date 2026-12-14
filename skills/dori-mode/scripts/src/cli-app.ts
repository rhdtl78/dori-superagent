/** dori send app and dori app project: the lead's side of the dori-app hub (rhdtl78/dori-app DESIGN.md 5.4.1). */
import { createHash } from "node:crypto";
import { type Cli, type Command, die } from "./cli-context.ts";
import { AppHub, type Project, projectRef } from "./messenger/app-hub.ts";

const conversationId = (value: string | undefined, flag: string): number =>
  /^[1-9]\d*$/.test(value ?? "") && Number.isSafeInteger(Number(value))
    ? Number(value)
    : die(`--${flag} must be a conversation id, a whole number above 0`);

/** p<id> as INBOUND app prints it, or a project's name as `dori app project ls` shows it. */
const resolveProject = async (hub: AppHub, ref: string | undefined): Promise<number> => {
  if (!ref) return die("--project is empty: give p<id> or a project name");
  const projects = await hub.projects();
  const id = /^p([1-9]\d*)$/.test(ref) ? Number(ref.slice(1)) : undefined;
  const named = projects.find((p) => p.name === ref);
  // A name that is also another existing project's p<id> (a project called p4 while p4 is another one) is ambiguous.
  if (named && id !== undefined && named.id !== id && projects.some((p) => p.id === id))
    return die(`${ref} names project p${named.id} and is also the id of another project`);
  return named?.id ?? id ?? die(`no project named ${ref}; see dori app project ls`);
};

export const sendApp = async ({ values, opt }: Cli, text: string): Promise<void> => {
  if (values["to"] !== undefined) die("app takes --thread ID or --new [--project p<id>|NAME], not --to");
  if (values["edit"] !== undefined) die("--edit is not supported on app");
  const fresh = values["new"] === true;
  if (fresh === (values["thread"] !== undefined)) die("give exactly one of --thread ID and --new");
  if (!fresh && values["project"] !== undefined) die("--project goes with --new: a reply stays in its conversation");
  const hub = new AppHub();
  const message = fresh
    ? await hub.start(values["project"] === undefined ? null : await resolveProject(hub, opt("project")), text)
    : await hub.reply(conversationId(opt("thread"), "thread"), text);
  console.log(`SENT ${message.id} thread=${message.threadId} project=${message.project}`);
};

const projectLine = (p: Project): string =>
  [
    projectRef(p.id),
    p.name,
    p.channel,
    p.lastAt ?? "-",
    `${p.conversationCount}`,
    ...(p.archived ? ["archived"] : []),
  ].join(" ");

// Without --client-id the key follows from the request, so rerunning the same command after a lost answer finishes or
// returns the same project instead of meeting its own channel as name-taken.
const createKey = (name: string, conversation: number | null, isPublic: boolean): string =>
  `create-${createHash("sha256")
    .update(`${name}\n${conversation ?? "-"}\n${isPublic}`)
    .digest("hex")
    .slice(0, 32)}`;

type Verb = (cli: Cli, hub: AppHub) => Promise<void>;

const verbs: Readonly<Record<string, Verb>> = {
  ls: async ({ values }, hub) => {
    const projects = await hub.projects();
    if (values["json"]) console.log(JSON.stringify(projects));
    else for (const p of projects) console.log(projectLine(p));
  },
  attach: async ({ values, opt }, hub) => {
    const conversation = conversationId(opt("conversation"), "conversation");
    const none = values["none"] === true;
    if (none === (values["project"] !== undefined)) die("give exactly one of --project p<id>|NAME and --none");
    const moved = await hub.attach(conversation, none ? null : await resolveProject(hub, opt("project")));
    console.log(`ATTACHED ${moved.conversation} ${moved.project} ${moved.moved ? "moved" : "unchanged"}`);
  },
  // A rerun with the same --client-id finishes or returns the same project instead of making a second channel.
  create: async ({ values, opt }, hub) => {
    const name = opt("name") || die("--name is required: the project's Slack channel name");
    const conversation =
      values["conversation"] === undefined ? null : conversationId(opt("conversation"), "conversation");
    const made = await hub.create(
      name,
      values["public"] === true,
      conversation,
      opt("client-id") || createKey(name, conversation, values["public"] === true),
    );
    console.log(`${made.created ? "CREATED" : "EXISTS"} ${made.project} ${made.name} ${made.channel}`);
  },
  adopt: async ({ opt }, hub) => {
    const channel = opt("channel") ?? "";
    if (!/^[CG][A-Z0-9]+$/.test(channel)) die("--channel must be a Slack channel id (C... or G...)");
    const made = await hub.adopt(channel, opt("name") || undefined);
    console.log(`ADOPTED ${made.project} ${made.name} ${made.channel}`);
  },
  archive: async ({ positionals }, hub) => {
    const id = /^p([1-9]\d*)$/.exec(positionals[2] ?? "")?.[1] ?? die("archive takes the project as p<id>");
    await hub.archive(Number(id));
    console.log(`ARCHIVED p${id}`);
  },
};

const app: Command = async (cli) => {
  if (cli.key !== "project") die("app supports: app project ls|attach|create|adopt|archive");
  const name = cli.positionals[1] ?? "";
  const verb =
    (Object.hasOwn(verbs, name) ? verbs[name] : undefined) ??
    die("app project supports ls, attach, create, adopt and archive");
  await verb(cli, new AppHub());
};

export const appCommands: Readonly<Record<string, Command>> = { app };
