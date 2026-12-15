/** dori send app and dori app: the lead's side of the dori-app hub. */
import { createHash } from "node:crypto";
import { type Cli, type Command, die } from "./cli-context.ts";
import { type DeviceKey, isDeviceKeyId } from "./messenger/app-device.ts";
import { AppHub, type Project, projectRef } from "./messenger/app-hub.ts";

export const conversationId = (value: string | undefined, flag: string): number =>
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

/** `--slack-text`, checked before any body is read: only `send app` takes it, and it is not empty. */
export const slackTextOf = ({ values, opt }: Cli, platform: string): string | undefined => {
  if (values["slack-text"] === undefined) return undefined;
  if (platform !== "app") return die("--slack-text is for send app");
  return opt("slack-text") || die("--slack-text is empty");
};

export const sendApp = async ({ values, opt }: Cli, text: string, slackText: string | undefined): Promise<void> => {
  if (values["to"] !== undefined) die("app takes --thread ID or --new [--project p<id>|NAME], not --to");
  if (values["edit"] !== undefined) die("--edit is not supported on app");
  const fresh = values["new"] === true;
  if (fresh === (values["thread"] !== undefined)) die("give exactly one of --thread ID and --new");
  if (!fresh && values["project"] !== undefined) die("--project goes with --new: a reply stays in its conversation");
  const hub = new AppHub();
  const message = fresh
    ? await hub.start(
        values["project"] === undefined ? null : await resolveProject(hub, opt("project")),
        text,
        slackText,
      )
    : await hub.reply(conversationId(opt("thread"), "thread"), text, slackText);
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

const identity = (key: DeviceKey) => `${key.keyId} ${key.device} ${key.fingerprint} ${JSON.stringify(key.label)}`;

// A base64url key ID can start with "-" or "--". Read the literal argument, not a parsed option.
const device = async (hub: AppHub, args: readonly string[]): Promise<void> => {
  const [, verb, id, flag, fingerprint] = args;
  if (verb === "ls") {
    if (args.length > 3 || (id !== undefined && id !== "--json")) die("usage: dori app device ls [--json]");
    const keys = await hub.devices();
    if (id === "--json") console.log(JSON.stringify(keys));
    else {
      for (const key of keys) {
        const times = [key.createdAt, key.approvedAt, key.revokedAt, key.lastUsedAt];
        console.log(`${identity(key)} ${key.status} ${times.map((time) => time ?? "-").join(" ")}`);
      }
    }
    return;
  }
  if (verb !== "approve" && verb !== "revoke") return die("app device supports ls, approve and revoke");
  if (!isDeviceKeyId(id)) return die("give a device keyId from dori app device ls");
  if (verb === "approve") {
    if (args.length !== 5 || flag !== "--fingerprint" || !fingerprint || fingerprint === flag)
      return die("approve requires exactly one --fingerprint <words> confirmed by the owner");
    const key = await hub.approveDevice(id, fingerprint);
    console.log(`APPROVED ${identity(key)}`);
  } else {
    if (args.length !== 3) die("usage: dori app device revoke <keyId>");
    await hub.revokeDevice(id);
    console.log(`REVOKED ${id}`);
  }
};

const app: Command = async ({ key, positionals, values, opt, rest }) => {
  const hub = new AppHub();
  if (key === "device") return device(hub, rest);
  if (key !== "project") die("app supports: app project ls|attach|create|archive or app device ls|approve|revoke");
  const verb = positionals[1];
  if (verb === "ls") {
    const projects = await hub.projects();
    if (values["json"]) console.log(JSON.stringify(projects));
    else for (const p of projects) console.log(projectLine(p));
  } else if (verb === "attach") {
    const conversation = conversationId(opt("conversation"), "conversation");
    const none = values["none"] === true;
    if (none === (values["project"] !== undefined)) die("give exactly one of --project p<id>|NAME and --none");
    const moved = await hub.attach(conversation, none ? null : await resolveProject(hub, opt("project")));
    console.log(`ATTACHED ${moved.conversation} ${moved.project} ${moved.moved ? "moved" : "unchanged"}`);
  } else if (verb === "create") {
    const name = opt("name") || die("--name is required: the project's name (lowercase, digits, - and _)");
    // Without --client-id the key follows from the name, so rerunning the same command returns the same project.
    if (values["client-id"] !== undefined && !opt("client-id")) die("--client-id is empty");
    const key = opt("client-id") || `create-${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
    const made = await hub.create(name, key);
    console.log(`${made.created ? "CREATED" : "EXISTS"} ${made.project} ${made.name}`);
  } else if (verb === "archive") {
    const id = /^p([1-9]\d*)$/.exec(positionals[2] ?? "")?.[1] ?? die("archive takes the project as p<id>");
    await hub.archive(Number(id));
    console.log(`ARCHIVED p${id}`);
  } else die("app project supports ls, attach, create and archive");
};

export const appCommands: Readonly<Record<string, Command>> = { app };
