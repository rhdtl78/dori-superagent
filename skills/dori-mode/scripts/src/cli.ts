#!/usr/bin/env bun
import { parseArgs } from "node:util";

import { appCommands } from "./cli-app.ts";
import { askCommands } from "./cli-ask.ts";
import { type Command, die, makeCli } from "./cli-context.ts";
import { journalCommands, journalErrors } from "./cli-journal.ts";
import { laneCommands } from "./cli-lanes.ts";
import { messengerCommands, messengerErrors } from "./cli-messenger.ts";
import { opsCommands } from "./cli-ops.ts";
import { ConfigError, loadConfig } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { HeavyAdmissionError } from "./heavy-lock.ts";
import { LaunchError } from "./launch.ts";
import { Registry } from "./registry.ts";
import { realClock, run } from "./run.ts";

const USAGE = `dori <command> [options]

  launch <key> --title T --brief FILE --done "merged o/r#N; closed o/r#M" [--thread REF] [--model M] [--cwd DIR]
         [--on MACHINE [--needs TOOL ...]]
         [--wall-minutes N|none] [--token-limit N|none] [--cost-limit N|none] [--activity-path FILE ...] [--dry-run]
  adopt  <key> --pane ID --title T --brief FILE --done "..." [--thread REF]
  attach <key> [--print]               watch an omo-host lane: an hc terminal running omo's attached TUI client (--print: the command only)
  sync   [--write]                     registry vs live panes; read-only unless --write
  boot                                 read-only check after a restart: Slack auth, vanished panes, journals, open worklog items, stale watches
  report <key> --kind milestone|blocker|question|halted|done --text TEXT [--step I/N]
                                       append a durable progress report and print its [REPORT] line
  checkpoint <key> --step ID --result TEXT --evidence PATH [--remote-effect RECEIPT]...
                                       record a completed step once; a conflicting rewrite is refused
  checkpoints <key>                    read completed steps before resuming remote work
  verify-pr <owner/repo> <num> [--loop N] [--cwd DIR]
                                       check every commit's author/committer email and PR-level tests; print the UI test loop (not run)
  claim-done [<key>] --evidence TEXT  key defaults to the lane registered for your own session (HC_TERMINAL_ID or HERDR_PANE_ID)
  object-done <key> --reason TEXT [--reason TEXT ...]
  lesson add <key> --rule TEXT --evidence PATH [--cwd DIR]
  lesson add --global --rule TEXT --evidence REF
                                       the lead's lesson for every lane, whatever its repo
  lesson list [--cwd DIR]             show current lessons (global ones included), newest first
  lesson mark <id> --outcome pending|helped|no-effect|harmful|encoded
  worklog add <title> --source REF     record an owner request when it arrives
  worklog next|note <id> <text>        set the item's next step, or add a note (a decision, an owner)
  worklog close <id> --result TEXT     close the item with what came of it
  worklog list [--open]                items as JSON; <stateDir>/worklog.md holds the same for reading
  close  <key> [--note TEXT] [--lesson TEXT] [--evidence PATH]
                                       close now (Done signals must read back live); an optional lesson never blocks it
  pause  <key> [--note TEXT]           the owner said wait: goal paused (read back), running turn stopped, no nudges; exit 3 if unconfirmed
  resume <key> [--note TEXT]           undo pause: goal resumed (read back), lane back to its earlier status
  watch                                long-running: emits LANE_* lines every 30 s
  freshness [--loop MIN]               nudge silent lanes, post their last report via hooks.threadReply
  dead-panes [--loop MIN]              print DEAD_PANE <id> for stopped agent panes
  guard [--loop MIN]                   host load, memory, disk and pane-count alerts; with --loop also LANE_HEAVY (a lane's processes above guard.laneHeavyCores for guard.laneHeavySeconds)
  heavy <label> -- <command ...>       run a heavy command when free memory and load allow one more
  heavy --status                       the current dynamic heavy limit, why, and the held slots
  can-launch                           exit 0 if the host has room for a new lane, else print why and exit 4
  send <slack|telegram|discord> --to TARGET (--text TEXT | --body-file FILE|-) [--thread ID] [--edit ID]
                                       --body-file: multi-line text from a file or stdin (-); Slack shows its paragraphs and lists as blocks, --text is then the fallback
                                       post or edit a message (tokens from DORI_SLACK_TOKEN or the file DORI_SLACK_TOKEN_FILE names, DORI_TELEGRAM_TOKEN, DORI_DISCORD_TOKEN)
  send app (--thread ID | --new [--project p<id>|NAME]) (--text TEXT | --body-file FILE|-) [--slack-text TEXT]
                                       --slack-text: the wording of the Slack copy only; the app shows the text (an older hub ignores it)
                                       reply in a dori-app conversation, or start one in a project or project-less
  app project ls [--json]              dori-app projects: p<id> name channel last-activity conversations [archived]
  app project attach --conversation ID (--project p<id>|NAME | --none)
                                       move a conversation into a project, or out of every project
  app project create --name SLUG [--client-id ID]
                                       a project that lives in the hub (no Slack channel)
  app project archive p<id>            off the app's list and read-only
  app device ls [--json]               list device keys, nodes, fingerprints, labels, states and times
  app device approve <keyId> --fingerprint <words>
                                       approve a pending key with the fingerprint confirmed by the owner
  app device revoke <keyId>            permanently revoke a pending or active key
  ask app --thread ID --kind choice|multi|text|approve --question TEXT [same question and wait flags as ask slack]
            [--slack-body TEXT]  context for the Slack copy only; the app card shows --body
                                       ask in a dori-app conversation; copy to its Slack thread only when the hub enables it
  ask slack --to CHANNEL --kind choice|multi|text|approve --question TEXT [--option LABEL ...] [--allow-other]
            [--body TEXT | --body-file FILE|-] [--option-note N=TEXT ...] [--recommend N] [--thread TS] [--id ID] [--attach FILE ...] [--wait [--timeout S]]
                                       --body: context under the question; --option-note: one line shown with option N; --recommend: option number
                                       --attach: a file the question is about (png, jpeg and webp show in the app; at most 10 files, 10 MiB each, 25 MiB in all),
                                       stored with the question, and sent to the Slack thread right after it while a Slack copy is posted (both ask app and ask slack)
                                       post a question with Slack controls, print ASKED <id> <ts> (--wait: then the answer JSON)
  ask answer <id> --via NAME (--decision approve|deny [--reason TEXT] | [--choice LABEL ...] [--other TEXT] | --text TEXT | --cancel)
                                       answer an open question from another surface (e.g. a kiosk), or --cancel: the owner
                                       will not answer; inbound app or slack relays it like a click
                                       --other: the owner's own words, for a choice (instead of --choice) or multi ask that allows them
  ask cancel <id>                      (the lead) cancel an open question and update any Slack message
  ask repair <id> [--to CHANNEL]       restore Slack controls or settled text; no change for an app-only question
  presence <slack|discord>             keep the account shown as online until stopped
  transcribe <audio-file>              run hooks.transcribe and print the text
  inbound app [--loop MIN]             relay app-only ask outcomes; print and acknowledge owner messages from the local hub
  inbound slack|telegram [--loop MIN] [--socket]
                                      print INBOUND lines: Slack unread thread replies (--socket: also DMs and @mentions over
                                      Socket Mode) / Telegram owner DMs, edits and media + configured topic
                                       the Dori posted in (any helper), DMs and channels with unread mentions`;

const config = await loadConfig().catch((e: unknown) =>
  e instanceof ConfigError ? die(e.message) : Promise.reject(e),
);
const deps: FlowDeps = { run, clock: realClock, registry: new Registry(config.stateDir), config };
const [command = "", ...rest] = process.argv.slice(2);

const flags = parseArgs({
  args: rest,
  allowPositionals: true,
  strict: false,
  options: {
    title: { type: "string" },
    brief: { type: "string" },
    done: { type: "string" },
    thread: { type: "string" },
    model: { type: "string" },
    cwd: { type: "string" },
    on: { type: "string" },
    needs: { type: "string", multiple: true },
    pane: { type: "string" },
    evidence: { type: "string" },
    reason: { type: "string", multiple: true },
    note: { type: "string" },
    write: { type: "boolean" },
    loop: { type: "string" },
    to: { type: "string" },
    text: { type: "string" },
    edit: { type: "string" },
    kind: { type: "string" },
    step: { type: "string" },
    result: { type: "string" },
    "remote-effect": { type: "string", multiple: true },
    "wall-minutes": { type: "string" },
    "token-limit": { type: "string" },
    "cost-limit": { type: "string" },
    "activity-path": { type: "string", multiple: true },
    rule: { type: "string" },
    outcome: { type: "string" },
    lesson: { type: "string" },
    "dry-run": { type: "boolean" },
    print: { type: "boolean" },
    global: { type: "boolean" },
    source: { type: "string" },
    open: { type: "boolean" },
    socket: { type: "boolean" },
    question: { type: "string" },
    body: { type: "string" },
    "slack-body": { type: "string" },
    "slack-text": { type: "string" },
    "body-file": { type: "string" },
    recommend: { type: "string" },
    "option-note": { type: "string", multiple: true },
    option: { type: "string", multiple: true },
    "allow-other": { type: "boolean" },
    attach: { type: "string", multiple: true },
    via: { type: "string" },
    decision: { type: "string" },
    choice: { type: "string", multiple: true },
    other: { type: "string" },
    id: { type: "string" },
    wait: { type: "boolean" },
    cancel: { type: "boolean" },
    timeout: { type: "string" },
    new: { type: "boolean" },
    project: { type: "string" },
    conversation: { type: "string" },
    none: { type: "boolean" },
    json: { type: "boolean" },
    name: { type: "string" },
    "client-id": { type: "string" },
  },
});

const commands: Readonly<Record<string, Command>> = {
  ...journalCommands,
  ...laneCommands,
  ...opsCommands,
  ...messengerCommands,
  ...askCommands,
  ...appCommands,
};
const handler = Object.hasOwn(commands, command) ? commands[command] : undefined;

try {
  if (handler) await handler(makeCli(command, rest, flags, config, deps));
  else {
    console.log(USAGE);
    process.exit(command ? 1 : 0);
  }
} catch (e) {
  if (
    e instanceof LaunchError ||
    e instanceof HeavyAdmissionError ||
    [...messengerErrors, ...journalErrors].some((type) => e instanceof type)
  )
    die((e as Error).message);
  throw e;
}
