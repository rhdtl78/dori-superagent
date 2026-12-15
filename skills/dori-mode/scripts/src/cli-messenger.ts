/** dori send, presence, inbound and transcribe: the messengers. */
import { sendContent } from "./cli-body.ts";
import { type Command, die, envSlackToken, every, slackAuth } from "./cli-context.ts";
import { sendApp } from "./cli-app.ts";
import { AppHub, appInboundLoop } from "./messenger/app-hub.ts";
import { Discord, discordPresence } from "./messenger/discord.ts";
import { fetchHttp, MessengerError, UnsafeMessageError } from "./messenger/http.ts";
import { Slack } from "./messenger/slack.ts";
import { AskStore, answerSlackAsk } from "./messenger/slack-ask.ts";
import { relayAnswersElsewhere } from "./messenger/slack-ask-elsewhere.ts";
import { type SlackIdentity, slackIdentity } from "./messenger/slack-identity.ts";
import { announceSlackInbound, pollSlackInbound } from "./messenger/slack-inbound.ts";
import { slackPresence } from "./messenger/slack-presence.ts";
import { runSlackSocket } from "./messenger/slack-socket.ts";
import { Telegram } from "./messenger/telegram.ts";
import { envInt, fileTgInboundStore, telegramInboundLoop } from "./messenger/telegram-inbound.ts";
import { formatTelegramInbound } from "./messenger/telegram-line.ts";
import { ThreadLedger } from "./messenger/thread-ledger.ts";
import { realTimers } from "./messenger/typing.ts";
import { transcribe, TranscriptionError } from "./messenger/voice.ts";
import { realClock, run } from "./run.ts";
import { slackAppToken, TokenFileError } from "./slack-token.ts";

/** Messenger errors are one line, never a stack. */
export const messengerErrors = [MessengerError, UnsafeMessageError, TranscriptionError, TokenFileError] as const;

/** The Slack client; given a state dir, its posts are recorded in the thread ledger, so replies there reach inbound. */
export const slackClient = (ledgerDir?: string): Slack =>
  new Slack(
    fetchHttp,
    realClock,
    slackAuth(envSlackToken()),
    undefined,
    ledgerDir === undefined ? undefined : new ThreadLedger(`${ledgerDir}/slack-threads.json`),
  );

const send: Command = async (cli) => {
  const { key, need, opt, values, config } = cli;
  const platform = key ?? die("send needs slack, telegram, discord or app");
  if (values["slack-text"] !== undefined && platform !== "app") die("--slack-text is for send app");
  const { text, blocks } = await sendContent(cli, platform);
  if (platform === "app") return await sendApp(cli, text);
  const to = need("to");
  const token = (name: string) => process.env[name] ?? die(`${name} is not set`);
  // An empty --thread or --edit ("$UNSET") would post a new top-level message instead of replying or editing.
  const present = (flag: string): string | undefined =>
    values[flag] === undefined ? undefined : opt(flag) || die(`--${flag} is empty: leave it out to post a new message`);
  // Only an omitted id means a new message. A bad --thread must not fall back to a new thread or General.
  const id = (flag: string, what: string): number | undefined => {
    if (values[flag] === undefined) return undefined;
    const value = opt(flag) ?? "";
    return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
      ? Number(value)
      : die(`--${flag} must be a ${what} id, a whole number above 0`);
  };
  if (platform === "slack") {
    const ts = present("edit");
    const threadTs = present("thread");
    const slack = slackClient(config.stateDir);
    if (ts !== undefined) await slack.edit(to, ts, text, blocks);
    else console.log(`SENT ${(await slack.post(to, text, threadTs, blocks)).ts}`);
  } else if (platform === "telegram") {
    const threadId = id("thread", "Telegram topic");
    const target = { chatId: to, ...(threadId !== undefined ? { threadId } : {}) };
    const messageId = id("edit", "Telegram message");
    const tg = new Telegram(fetchHttp, realClock, token("DORI_TELEGRAM_TOKEN"));
    if (messageId !== undefined) await tg.edit(target, messageId, text);
    else console.log(`SENT ${await tg.send(target, text)}`);
  } else if (platform === "discord") {
    const messageId = present("edit");
    const thread = present("thread");
    const dc = new Discord(fetchHttp, realClock, token("DORI_DISCORD_TOKEN"));
    if (messageId !== undefined) await dc.edit(to, messageId, text);
    else console.log(`SENT ${await dc.send(thread ?? to, text)}`);
  } else die(`unknown platform ${platform}`);
};

const presence: Command = async ({ key }) => {
  if (key === "slack") {
    const auth = {
      token: envSlackToken(),
      cookie:
        process.env["DORI_SLACK_COOKIE"] ??
        die("DORI_SLACK_COOKIE is not set (user-token presence needs the d cookie)"),
    };
    const p = slackPresence(
      new Slack(fetchHttp, realClock, auth),
      (url, headers) => {
        const options: Bun.WebSocketOptions = { headers: { ...headers } };
        const ws = new WebSocket(url, options);
        return { isOpen: () => ws.readyState === WebSocket.OPEN, send: (f) => ws.send(f), close: () => ws.close() };
      },
      auth,
    );
    console.log("PRESENCE_READY slack");
    await every(1, async () => console.log(`PRESENCE slack ${await p.hold()}`));
  } else if (key === "discord") {
    const token = process.env["DORI_DISCORD_TOKEN"] ?? die("DORI_DISCORD_TOKEN is not set");
    discordPresence(
      () => {
        const ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
        let handler: (d: string) => void = () => {};
        ws.addEventListener("message", (e) => handler(String(e.data)));
        return {
          send: (d) => ws.send(d),
          close: () => ws.close(),
          onMessage: (cb) => {
            handler = cb;
          },
        };
      },
      token,
      realTimers,
    );
    console.log("PRESENCE_READY discord");
    await new Promise(() => {});
  } else die("presence needs slack or discord");
};

const telegramInbound = async (stateDir: string, minutes: number): Promise<void> => {
  const tg = new Telegram(
    fetchHttp,
    realClock,
    process.env["DORI_TELEGRAM_TOKEN"] ?? die("DORI_TELEGRAM_TOKEN is not set"),
  );
  const store = fileTgInboundStore(`${stateDir}/telegram-offset`);
  const num = (name: string): number => {
    try {
      return envInt(name, process.env[name]);
    } catch (e) {
      return die(e instanceof Error ? e.message : String(e));
    }
  };
  const ownerId = num("DORI_TELEGRAM_OWNER_ID");
  const groupChatId = process.env["DORI_TELEGRAM_GROUP_ID"] === undefined ? undefined : num("DORI_TELEGRAM_GROUP_ID");
  const topicId = process.env["DORI_TELEGRAM_TOPIC_ID"] === undefined ? undefined : num("DORI_TELEGRAM_TOPIC_ID");
  console.log(`INBOUND_READY telegram owner=${ownerId} group=${groupChatId ?? "-"} topic=${topicId ?? "-"}`);
  await telegramInboundLoop(
    tg,
    store,
    {
      ownerId,
      ...(groupChatId !== undefined ? { groupChatId } : {}),
      ...(topicId !== undefined ? { topicId } : {}),
    },
    minutes,
    (i) => console.log(formatTelegramInbound(i)),
    (m) => console.log(`WARN ${m}`.slice(0, 300)),
  );
};

/** Socket Mode beside the poll (#1): DMs and @mentions a bot token's poll cannot read, and own-thread replies at once. */
const slackSocket = (
  ledger: ThreadLedger,
  self: SlackIdentity,
  announce: ReturnType<typeof announceSlackInbound>,
  interact: (payload: unknown) => Promise<void>,
  warn: (message: string) => void,
): Promise<void> => {
  let appToken: string;
  try {
    appToken = slackAppToken();
  } catch (e) {
    return die(e instanceof Error ? e.message : String(e));
  }
  const app = new Slack(fetchHttp, realClock, { token: appToken });
  return runSlackSocket(self, {
    open: async () => String((await app.call("apps.connections.open", {}))["url"]),
    connect: (url, on) => {
      const ws = new WebSocket(url);
      ws.addEventListener("message", (e) => on.message(String(e.data)));
      ws.addEventListener("close", () => on.closed());
      ws.addEventListener("error", () => ws.close());
      return { send: (data) => ws.send(data), close: () => ws.close() };
    },
    classify: announce.classify,
    hear: (channel, rootTs, ts) => ledger.hear(channel, rootTs, ts),
    sleep: (ms) => Bun.sleep(ms),
    after: (ms, callback) => {
      const timer = setTimeout(callback, ms);
      return () => clearTimeout(timer);
    },
    ready: () => console.log("INBOUND_READY slack socket"),
    emit: (i) => void announce([i]),
    interact,
    warn,
  });
};

const inbound: Command = async ({ key, loopMinutes, values, config }) => {
  const minutes = loopMinutes();
  if (values["socket"] && key !== "slack") die("--socket is for slack only");
  if (key === "app") {
    const print = async (line: string) => {
      const text = `${line}\n`;
      if ((await Bun.write(Bun.stdout, text)) !== Buffer.byteLength(text)) throw new Error("short app stdout write");
    };
    const relay = relayAnswersElsewhere({ store: new AskStore(config.stateDir), clock: realClock, print });
    return await appInboundLoop(new AppHub(), minutes, print, undefined, relay);
  }
  if (key === "telegram") return await telegramInbound(config.stateDir, minutes);
  if (key !== "slack") die("inbound supports slack, telegram or app");
  const ledger = new ThreadLedger(`${config.stateDir}/slack-threads.json`);
  const slack = slackClient(config.stateDir);
  const told = new Set<string>();
  const warn = (message: string) => {
    if (!told.has(message)) console.log(`WARN ${message}`.slice(0, 300));
    told.add(message);
  };
  const self = await slackIdentity(slack, warn);
  // On a user token the poll already reads DMs and mentions, so Socket Mode would deliver them twice.
  if (values["socket"] && !self.selfBotId)
    die("--socket needs a bot token: a user token's poll already reads DM replies and unread DMs");
  const ownerId = process.env["DORI_SLACK_OWNER_ID"] || undefined;
  if (!ownerId) warn("DORI_SLACK_OWNER_ID is not set; inbound adds no eyes read receipt");
  else if (ownerId === self.selfUserId)
    warn(
      "DORI_SLACK_OWNER_ID is this token's own user, skipped as the Dori's own: no line, no eyes; use another account",
    );
  const announce = announceSlackInbound(slack, self, { ownerId, print: (line) => console.log(line), warn });
  const askDeps = {
    slack,
    store: new AskStore(config.stateDir),
    clock: realClock,
    print: (line: string) => console.log(line),
    note: (message: string) => console.error(message),
  };
  const interact = answerSlackAsk({ ...askDeps, ownerId });
  const socket = values["socket"] ? slackSocket(ledger, self, announce, interact, warn) : undefined;
  console.log("INBOUND_READY slack");
  // Reactions are not awaited, so none delays the next poll; the process still lives until they land.
  const pollOptions = { ...self, warn, classify: announce.classify };
  const poll = every(minutes, async () => void announce(await pollSlackInbound(slack, ledger, pollOptions)));
  // A one-shot run (no loop, no socket) relays once and exits like the poll; a staying inbound keeps relaying.
  const relay = every(minutes > 0 || socket ? RELAY_EVERY_MIN : 0, relayAnswersElsewhere(askDeps));
  await Promise.all([poll, socket, relay]);
};

/** An answer given outside Slack reaches the lead within seconds, as a click over Socket Mode does. */
const RELAY_EVERY_MIN = 3 / 60;

export const messengerCommands: Readonly<Record<string, Command>> = {
  send,
  presence,
  inbound,
  transcribe: async ({ key, config }) => {
    console.log(await transcribe(run, config.hooks.transcribe, key ?? die("transcribe needs an audio file path")));
  },
};
