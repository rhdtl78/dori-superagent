# Scripts

`scripts/` is a bun + TypeScript package with one CLI, `dori`. Every external command runs as an argv array; nothing builds a shell string.

## Install and test

```sh
cd skills/dori-mode/scripts
bun install          # dev dependencies only (types, tsc)
bun link             # puts `dori` on your PATH
bun test             # behavior tests with fake herdr/hc/git/gh; nothing real is touched
bunx tsc --noEmit    # typecheck
```

Needs: bun 1.3+, herdr or hc, git, and the GitHub CLI (`gh`) for `merged`/`closed` signals (npm for `published`). The `command`, `file` and `url` signals need nothing extra. The full list of signal kinds is in `sessions.md`. The host guard reads `sysctl`, `memory_pressure` and `df` on macOS; on Linux it reads `/proc/loadavg`, `/proc/meminfo` (`MemAvailable` over `MemTotal`) and `df`. Memory counts as 100% free when neither source works, and swap reads as unknown on Linux.

## Configuration

`~/.dori/config.json` (or the path in `DORI_CONFIG`). Every field is optional; see `config.example.json`. `DORI_STATE_DIR`, `DORI_LEAD_PANE` and `DORI_RUNTIME` override the file.

| Field | Default | Used by |
|---|---|---|
| `runtime` | detected | every command that opens or reads a session: `"herdr"` or `"hc"`. Unset, the Dori picks hc inside an hc terminal (`HC_TERMINAL_ID`), herdr inside a herdr pane (`HERDR_PANE_ID`), else hc when it is on PATH, else herdr, and refuses only when neither is there. Lanes already open stay on the runtime that opened them |
| `laneRuntime` | `runtime` | `launch`: where new lanes open, `"herdr"`, `"hc"` or `"omo-host"`. `omo-host` opens each lane as a session of omo's shared engine host (one process per machine, a few MB per idle lane) instead of a TUI omo in a terminal; `runtime` never takes `omo-host`. Such a lane has no terminal: `dori attach` opens a view, and its env (`DORI_CONFIG`, the token-file variables) rides in the dori commands its footer names |
| `leadRuntime` | `runtime` | `launch`, `boot`: where the lead session lives, `"herdr"`, `"hc"` or `"omo-host"`; a lane's footer names how it reaches the lead by this kind, and `boot` prints `LEAD_RUNTIME <kind> (from config)`. `dori up` does not read it |
| `leadMachine` | none | `launch --on`: this host's name in the Doriterm mesh (`hc machine ls` on another machine shows it), so a lane there can reach the lead as `<leadMachine>/<leadPane>` |
| `machines` | none | `launch --on`: the machines a lane may run on, each `{ "home": "/Users/me", "shell": "/bin/zsh", "pathDirs": ["$HOME/.bun/bin"] }`. `home` maps a `cwd` under this host's home onto that machine (a `cwd` elsewhere is the same path there); `shell` (default `/bin/zsh`) is the terminal the lane opens, so its rc files run; `pathDirs` are put first on `PATH` for the preflight and the agent start, for tools a login `PATH` lacks |
| `stateDir` | `~/.dori/state` | registry, heavy slots |
| `laneWorkspace` | current workspace | `launch`: the herdr workspace, or on hc the `dori.group` label (default `dori`) |
| `workspaces` | all | `sync`, `dead-panes`: herdr workspaces, or `dori.group` labels on hc |
| `ignorePanes`, `leadPane` | none | sessions the sweeps skip, by id (`w1:p3` on herdr, `t7` on hc); `leadPane` is also where lanes report |
| `defaultCwd` | home | where lanes start, and the repo whose worktrees they own |
| `agentCommand`, `defaultModel`, `launchKeywords` | `omo --model {model} {prompt}` | `launch` |
| `goalMarker` | `Pursuing goal` | `launch`: the agent's status text while a goal is active, for agents without omo's goal record; empty turns the goal check off, and a value that is not a string uses the default |
| `startupWaitSeconds` | 180 | `launch`: how long after the start it waits for the agent's ready status and goal; raise it on a slow host. A value that is not a nonnegative number uses the default |
| `sessionsDir` | `~/.omo/agent/sessions` | session-id lookup |
| `nudgeAfterMin`, `postAfterMin` | 15, 20 | `freshness` |
| `closeAfterMin` | 5 | `watch` |
| `heavyMinSlots`, `heavyMaxSlots`, `heavyJobMemGb`, `heavyMaxLoad` | 1, 4, 4, 80 | `heavy` (the old `heavySlots` is read as `heavyMaxSlots`) |
| `deadPanePatterns` | `has stopped`, `no suitable jobs` | `dead-panes` |
| `guard` | load 150/80, 20% memory, 50 GB disk, 20 panes, a lane above 4 cores (`laneHeavyCores`) for 120 s (`laneHeavySeconds`) | `guard` |
| `hooks.threadReply`, `hooks.threadDone` | none | `freshness`, `close` |
| `hooks.transcribe` | none | `transcribe` (argv with `{file}`, prints the text) |
| `supervision` | no ceilings by default (set wallMinutes, tokens or costUsd to enable); hung after 20 min | `freshness`, `launch`, `close` (see Supervision below) |
| `repoIdentities` | none | `verify-pr`, `launch` footer: expected Git name and email per `owner/repo` (keys match without case) |

Hooks are argv templates for your messenger CLI. `{thread}`, `{text}` and `{key}` are filled into each argument separately, so the text stays one argument whatever it contains.

## Library modules

The CLI is a thin layer over typed modules you can import in your own scripts:

| Module | What it gives you |
|---|---|
| `src/messenger/app-hub.ts` | `AppHub` and `appInboundLoop`: post to the local dori-app hub, read owner messages and acknowledge them after printing |
| `src/messenger/slack.ts` | `Slack`: post, edit, thread replies, file upload (upload URL + complete), presence; 429 backoff |
| `src/messenger/telegram.ts` | `Telegram`: send, edit, typing, `sendMessageDraft` streaming with a `Thinking…` start, forum topics (create, rename, close, reopen), HTML tables |
| `src/messenger/discord.ts` | `Discord`: send without pings, edit, typing, threads (start, rename, archive); gateway presence |
| `src/messenger/typing.ts` | `typingWhile`: show typing while a piece of work runs, stop when it ends |
| `src/messenger/voice.ts` | `transcribe`: voice note to text through your hook |
| `src/messenger/thread-ledger.ts` | `ThreadLedger`: every thread the Dori posts in, persisted; given to `Slack`, it records each `chat.postMessage` (also raw `call`s); `hear` records a reply Socket Mode printed so the poll skips it |
| `src/messenger/slack-inbound.ts` | `pollSlackInbound`: threads view, the ledger's threads and unread counts, deduplicated, own messages filtered; an unreadable ledger thread is warned and dropped, not fatal |
| `src/messenger/slack-ask.ts` | `dori ask` state (`asks/<id>.json`, the once-only outcome file) and `answerSlackAsk`, which turns an owner's click into `INBOUND_ANSWER`; `slack-ask-blocks.ts` builds the Block Kit for each kind, `slack-ask-options.ts` the per-option notes and recommended marker; `slack-ask-elsewhere.ts` takes an answer or the owner's cancel from another surface (`dori ask answer --via`) and relays it like a click; `slack-ask-cancel.ts` settles the owner's cancel and prints `INBOUND_CANCELLED` |
| `src/messenger/slack-mrkdwn.ts` | `mrkdwnBlocks`: a multi-line text as one mrkdwn section block per paragraph (`**bold**`, `- item` and `# heading` written the Slack way, code fences kept); used by `send --body-file` and `ask --body` |
| `src/messenger/telegram-inbound.ts` | `pollTelegramInbound`: owner-gated `getUpdates` long-poll, persisted offset, DMs and the group gate |
| `src/messenger/slack-presence.ts` | `slackPresence`: hold a user account active |
| `src/routing.ts` | `canLaunch`, `idleLaneFor`: the routing checks |

Every module takes its HTTP, clock and timers as arguments. That is how the tests run without the network.

## Commands

### `dori launch <key> --title T --brief FILE --done "..." [--thread REF] [--model M] [--cwd DIR] [--on MACHINE [--needs TOOL ...]] [--dry-run]`
Opens a lane: puts the current lessons (below), global and the repo's, above the brief, appends the footer, opens a tab, starts the agent, and after 20 seconds checks it: `STARTUP_ERROR` on a known failure in the pane, not counting a line that is omo's warning about an extension it cannot load (the screen is read unwrapped, so the warning counts as one line however narrow the pane; at that check, or on an idle agent with no goal during the goal wait), `STARTUP_OK` only when the runtime reports the agent idle or working and it has a goal (unless `goalMarker` is empty): omo's goal record for the session this launch started (`sessionsDir`, matched by the launch prompt naming the lane) is active, which holds at any pane width, or `goalMarker` shows in the pane's footer, its last three non-empty lines, so agent output above it does not count, `STARTUP_NO_GOAL` when the agent runs but still shows no goal `startupWaitSeconds` after the start (an agent that has not reported a status yet is waited for the same way, while a `shell`, a failed status lookup or a known failure ends the wait at once), and `STARTUP_DONE <key>` (exit 0) when the session is gone or can no longer be read and the lane is already closed, verified-done or reported done, `STARTUP_UNCONFIRMED` (with the last lines) otherwise. Exit 3 on anything but `STARTUP_OK` or `STARTUP_DONE`.

The lane never gets the Slack token itself: on hc every env value is a command-line argument, which `ps`, `hc get` and logs show. When the launcher has `DORI_SLACK_TOKEN_FILE`, or a `slack-token` file sits next to its config, the lane gets that path as `DORI_SLACK_TOKEN_FILE` and an empty `DORI_SLACK_TOKEN`, so a token inherited from another home's core cannot win. The path is passed absolute. A `DORI_SLACK_TOKEN_FILE` outside the launcher's home (its config's directory) is most likely inherited from another home, so the launch refuses it (`token file refused: ...`) unless `DORI_SLACK_TOKEN_FILE_OUTSIDE_HOME=1` says it is meant; links are resolved first, and the flag is passed to the lane empty. `dori boot` refuses such a path the same way. With neither, the lane env is unchanged.

`--dry-run` prints the brief as the lane would get it, lessons and footer included, and changes nothing.

**`--on MACHINE`** opens the lane's terminal on another machine of the Doriterm mesh (`hc run --on`). The default stays this host. The lane's id is the mesh address `<machine>/<tN>` and its record gets `machine`; `watch`, `freshness`, `dead-panes`, `sync`, `close` and `adopt` read and act on it through that address, and a terminal of another machine is listed only when a registered lane owns it. The machine must be under `machines`, `leadMachine` must be set, and lanes must open on hc. Before anything starts, a preflight runs one read-only script on the machine and refuses with each gap named. It never opens a secret and copies nothing between machines. What the machine needs:

| Check | Set it up on the machine |
|---|---|
| `omo`, `git`, `hc` on `PATH` (plus each `--needs` tool: `gh`, `glab`, `gcloud`) | install them, or add their directory to `machines.<name>.pathDirs` |
| omo login (`~/.omo/agent/auth.json` exists) | run omo there once and sign in with that machine's own subscription |
| git `user.name` and `user.email`, and push credentials (a credential helper or a readable, non-empty ssh private key (a symlink to one counts); a `.pub` file, an empty or unreadable file, a directory, a dangling link or a helper set to the empty string does not) | set them there; the footer's `repoIdentities` still apply per commit |
| the lane's `cwd` | clone the repository at the mapped path |
| the lead terminal `<leadMachine>/<leadPane>` (that exact address) visible in the machine's `hc ls`, and `hc exec --on <leadMachine>` able to run this CLI | join the machines in one mesh |

No dori CLI, state directory or token is needed there: the footer names `hc exec --on <leadMachine> ... bun <cli.ts>` as the dori command, so the registry, journals and Slack token files stay on this host, and the lane reports with `hc send <leadMachine>/<leadPane>`. The lane gets no environment variables. Heavy builds and tests are the reason to use it: the lane's processes run on that machine, so `dori guard` does not judge them (the machine's own load is its own).

### `dori adopt <key> --pane ID --title T --brief FILE --done "..." [--thread REF]`
Registers a lane that is already running. A `--pane` id without a runtime prefix (`hc:`, `herdr:`) or the herdr `w1:p3` shape is recorded on the runtime new lanes open on, the one `dori boot` prints as `RUNTIME`. A terminal on another machine is `hc:<machine>/<tN>` (or the bare mesh address on hc); its `machine` is recorded.

### `dori attach <key> [--print]`

A view of an `omo-host` lane: an hc terminal (labelled `dori.view=<key>`, removed when the client quits) running omo's TUI client attached to the lane's host session, `omo --attach unix://<socket> --session <id>`. Quitting the client leaves the lane running. `--print` prints that command instead, for any terminal. Refused for a lane on herdr or hc, whose own pane is the view. While a view is attached the host keeps the session: `close` stops its turn and its receipt says `not closed`; quit the view, then `omo host session close <id>`. A view whose client exits on its own (the host re-opened the session under a new handle) is simply attached again.

### `dori sync [--write]`
Prints `key | thread | pane | session | status` for every open lane and every unregistered agent pane, followed by drift. Read-only unless `--write`, which stores session ids.

### `dori report <key> --kind milestone|blocker|question|halted|done --text TEXT [--step I/N]`
Run by a lane. `--step 2/4` (1 <= I <= N) optionally records where the report sits in the lane's own plan, as `step: {index, total}` in the journal record; reports without it are unchanged, and the hub task API (`hub-tasks.md`) reads it. Appends one record to `<stateDir>/lanes/<key>/reports.jsonl` and prints the `[REPORT] <key> | <kind> | <text>` line the lane then sends to the lead pane. Each record is a single append, so the lane and the lead can write at the same time without losing one. The last record is the lane's progress state: `milestone` is running, `blocker` and `question` blocked (a question waits on the owner's answer), `halted` halted, `done` done. The screen grammar takes the same five kinds. Text stays data: newlines are folded into the printed line, never into the journal. A corrupt journal is an error with its line number, never an empty state. Lanes opened by `dori launch` are told to report this way and are marked `reportProtocol: "jsonl-v1"`; launch starts their journal with a `running` activity record, which is not a report and is never posted.

### `dori boot`
Run by the lead after a restart or a compaction, before it trusts what it remembers. It is read-only: it writes no registry record, relaunches nothing and stops no watch. It prints:
- `RUNTIME <kind> (from <source>)` first: the runtime new lanes open on and why (`env`, `config`, `detect:HC_TERMINAL_ID`, `detect:HERDR_PANE_ID`, `detect:path`). `RUNTIME unavailable: <fix>` when none can be chosen, and boot then exits non-zero.
- `SLACK authenticated user=... team=...` from `auth.test` when `DORI_SLACK_TOKEN` is set or `DORI_SLACK_TOKEN_FILE` names a token file (`SLACK skipped` otherwise). A token file that is missing, unreadable, not a regular file, owned by another user, empty or open to group or others is `SLACK token-file: <reason>`, naming only the path, and fails the boot. This proves the token, not that messages arrive. It runs last, after the local checks below, and gives up after 10 seconds (`SLACK auth.test timed out after 10000 ms`). A response without a user or team id is `SLACK auth failed`.
- `PANES` with the lead pane's state, then `VANISHED <key> pane=...` for each open lane whose pane is gone (a `verified-done` lane is not flagged), and `UNREGISTERED <panes>` for panes no lane owns. Sessions are listed on every runtime a lane lives on (`herdr pane list` / `hc ls`); if that list fails, no lane is called vanished.
- `DRIFT n=<count> <keys>`: lanes not finished (`closed`, `verified-done`, or a `done` report, the lanes `VANISHED` skips too) whose session the runtime's own probe reports gone (`herdr pane get`, `hc get`). Only lanes missing from the session list are probed. Any drift fails the boot; a probe that errors is `DRIFT probe-failed <key> (...)` and also fails it.
- `CONFIG_WARN workspaces=[...] does not include laneWorkspace=...` when `config.workspaces` is set and leaves out `laneWorkspace`, or `CONFIG_WARN workspaces=[...] match none of the <n> live agent sessions ...` when live agent sessions (in `laneWorkspace` when it is set, the lead and `ignorePanes` aside) exist and none is in `config.workspaces`: `dead-panes` and `sync` filter on that list and would watch nothing. Checked only on a runtime with workspaces (herdr; hc has none). It fails the boot.
- `REPORT <key> kind=... at=... state=...` for each launched (`jsonl-v1`) lane's last report, next to its registry status, since the two can disagree after a crash. A journal that holds only records dori wrote itself (the launch, a screen-detected stall) is `NO-REPORT <key>`, never a report, and a launched lane with no `reports.jsonl` yet is `NO-REPORT <key> ... (no journal)`. An adopted lane's journal is not read, as in `freshness`. An unreadable journal is `JOURNAL-ERROR <key>: ...` for that lane only; the other lanes are still checked.
- `WORKLOG open=<n>` and an `OPEN <id> "<title>" source="<ref>" next="..."` line for each open worklog item (see `dori worklog` below).
- `CLEANUP <keys> match=<key>:<field>:<pane|key> ...` and `STOP in the owner session only: kill_bash(...)` for persistent watches tied only to finished lanes (closed, verified done, or a `done` report). A watch is tied to a lane only by the lane's pane id, or its key, as a whole argv token of the watch's `command` or `target`; a description is prose and a path segment is not the lane, so a lane keyed `docs` never claims `CI for the docs site` or `tail -F build/docs/out.log`. `match=` names the field that tied it. A watch that mentions an open lane anywhere (description and paths included) is kept. It reads the terminal metadata in `<sessionsDir>/*/extensions/terminal` and the current session's (`PI_SESSION_DIR`, `PI_SESSION_FILE`). Only the session that owns a watch can stop it. Live watches are listed first, then delivery-paused ones (`deliveryPaused=true`, still running, so they still get a stop call). A watch past its `expiresAt` has ended on its own and is listed as `EXPIRED <keys> ... ; nothing to stop`. The metadata path is shell-quoted. A metadata file that cannot be read or parsed is printed as `MONITORS unreadable <path>` and skipped; the other files are still read.

Exit 0 ends with `BOOT checked`. A lane file that cannot be read or parsed, or a lanes path that cannot be listed, is `REGISTRY unreadable <path>`; the other lanes are still checked. Any input that could not be read (Slack, the registry, panes, a journal, the worklog, metadata) is printed and gives `BOOT incomplete`, exit 1.

### `dori checkpoint <key> --step ID --result TEXT --evidence PATH [--remote-effect RECEIPT]...` / `dori checkpoints <key>`
Run by a lane after each completed step, and on resume before doing work. Each step is one line in `<stateDir>/lanes/<key>/checkpoints.jsonl` with its result, evidence and the receipts of remote effects it completed (a push, a merge, a deploy). Recording the same step again with the same data returns the original, unchanged; different data for a recorded step is refused, and so is a receipt another step already recorded. Writes fsync the journal (and its directory when they create it) under a lock file, `checkpoints.jsonl.lock`, that records the writer's pid, host and time. A live writer's lock is refused with its pid and age. A lock whose pid is dead on this host, or that is two minutes old, is taken over, so a writer killed mid-write never locks the lane.

A lane reads its checkpoints before resuming and never repeats a recorded remote effect. A crash between a remote action and its checkpoint is not covered by the journal: read the live remote state first, and use the service's idempotency key where it has one.

### `dori verify-pr <owner/repo> <num> [--loop N] [--cwd DIR]`
Run before a lane claims PR work done. It reads the PR through `gh api` (the PR, every commit with all of its files, the PR's files, then the PR again) and checks:
- every commit's author and committer email is the one in `repoIdentities` for that repo, ignoring case. The name may differ. `noreply@github.com` is accepted only as the committer of a merge commit, even if it is the configured email. A repo with no configured identity fails before anything is read; `loadConfig` drops an entry whose `name` or `email` is not a nonempty string, so such a repo counts as unconfigured;
- a PR with `fix:` or `fix(<scope>):` commits (with or without `!`) that touch source changes at least one test. A test file counts when GitHub lists it as added, modified, renamed, copied or changed (not removed) and it is named as a test (`*.test.*`, `*.spec.*`, `test_*.py`, `*_test.go`, `*_test.py`) or sits in a `test`, `tests` or `__tests__` directory. Nothing under a `fixtures`, `__fixtures__`, `__snapshots__`, `helpers`, `fakes` or `mocks` directory counts. In a test directory, a file that is not named as a test does not count when its name is `setup`, `conftest`, `test-utils`, `fixture(s)`, `helper(s)`, `fake(s)` or `mock(s)`, or when it sits in a `setup`, `conftest` or `test-utils` directory; a file named as a test (`test/setup.test.ts`, `test/helpers.test.ts`) counts. A body line `No test: <reason>` waives this. A fix commit without its own test is a warning, since its test may be in a later commit.

If the head, body or commit count changed between the two reads, or GitHub's answer is incomplete, the result is `FAIL`. Each `gh api` call is killed after 120 seconds, which is also a `FAIL`. Changed UI tests (`.tsx`/`.jsx`, a `ui`, `component(s)`, `feature(s)`, `e2e`, `browser` or `playwright` directory, or DOM calls in the patch) are listed with a shell loop that runs them `--loop` times (default 20) at the reported head. dori never runs the loop. `PASS` exits 0, `FAIL` exits 2.

### `dori claim-done [<key>] --evidence TEXT` / `dori object-done <key> --reason TEXT ...`
The two halves of the done flow. Both message the lane's pane and check that Enter registered.

### `dori close <key> [--note TEXT]`
Closes a lane now. Refuses (exit 2) unless every `Done =` signal reads back live. On success it marks the thread done through `hooks.threadDone`, closes the tab, and removes the lane's worktrees with a plain `git worktree remove`, which refuses a dirty worktree.

### `dori lesson add <key> --rule TEXT --evidence PATH [--cwd DIR]` / `lesson add --global --rule TEXT --evidence REF` / `lesson list [--cwd DIR]` / `lesson mark <id> --outcome ...`
A lesson is one rule learned in a lane, tied to the evidence that taught it and to the lane's repo (its `cwd`, resolved to a real path). A `--global` lesson is the lead's standing rule for every lane, whatever its repo: it has no `cwd` and is recorded as `lane: "lead"`. Since it reaches every future brief, it is the lead's: `--global` with a lane key is refused and writes nothing. So are `--global` and `lesson mark` on a global lesson when run from a pane that a registered open lane owns (your own session, from `HC_TERMINAL_ID`, else `HERDR_PANE_ID`, found as `claim-done` finds its lane); repo lessons stay markable from lanes. The pane check is a convenience check that stops a lane from adding or reviving a global lesson by accident or on routine instruction. It is not a security boundary: it reads only the session variables (`HC_TERMINAL_ID` first, then `HERDR_PANE_ID`), so unsetting them gets past it, and anything that can write files can append to `lessons.jsonl` directly. `dori launch` puts the newest `pending` or `helped` lessons for the new lane above its brief: up to 4 global ones under "Lessons for every lane", then up to 8 for its `cwd` under "Lessons for this repo". Each kind has its own cap, so global rules never push repo lessons out. `lesson list --cwd DIR` shows the global lessons too. `mark` records whether a lesson `helped`, had `no-effect`, was `harmful`, or is now `encoded` in a test, lint or doc; only `pending` and `helped` reach new briefs. Lessons live in `<stateDir>/lessons.jsonl`, one record per change: a mark appends, it never rewrites history. A rule is one line of at most 400 characters. A damaged line (not JSON, an unknown field, a malformed field, or a change to a lesson's fixed fields) is skipped and named: `lesson list` and `launch` print `LESSON_WARNING <path>:<line>: <reason>` on stderr and go on with the other lessons. The reason names the field for a malformed, unknown or changed field; a line that is not JSON, or not a JSON object, has no field to name and is reported as such. Each record starts on its own line, so a write cut off halfway damages only its own line.

`dori close <key> --lesson TEXT [--evidence PATH]` adds a lesson as part of the close (evidence defaults to the `Done =` line). It never blocks the close: a failure prints `LESSON_WARNING`.

### `dori worklog add <title> --source REF` / `next <id> <text>` / `note <id> <text>` / `close <id> --result TEXT` / `list [--open]`
The lead's record of owner requests, so an open request survives a restart, a compaction or a handoff. `add` records a request when it arrives, with its source (`slack:<channel>/<ts>` or any reference to the message) and prints the item with its 8-hex-digit id. `next` replaces the item's next step, `note` adds a dated note (a decision, who owns it), `close` records the result and ends the item; a closed or unknown item is refused. Each text is one line, without control characters (C0, DEL, C1) or the Unicode line and paragraph separators. `list` prints the items as JSON (`--open` only the open ones), oldest first.

The record is `<stateDir>/worklog.jsonl`, one append per change, so the lead and a lane can write at the same time without losing one; a write cut off halfway damages only its own line, which every reader skips quietly as a normal result of the design (a line that does not parse but begins like a record, `{"op":"`). Any other bad line is real damage: `list` names it as `WORKLOG_WARNING <path>:<line>: <reason>` and skips it. If two writers close the same item at once, the first close in the record wins and a later `close` is a no-op; a `next` or `note` after the close lost the same race: it is skipped and `list` still names it as a `WORKLOG_WARNING`. After every change `<stateDir>/worklog.md` is rendered from the whole record (temp file and rename) for the lead to read: one heading per item with Source, Opened, Next, Notes and, once closed, Closed and Result, open items first. A render that raced another writer's append renders again, so the file always ends up holding every item. Edit through the command, not the file: a `worklog.md` that the command did not write (no marker on its first line) is never replaced (the marker is checked before the append and again right before the rename, and a publish that finds it gone is skipped), and every change is refused until it is moved aside.

`dori boot` prints `WORKLOG open=<n>` and one `OPEN <id> "<title>" source="<ref>" next="<next step>"` line per open item, so the lead continues each from its Next line. A damaged line (not a torn write, a duplicate close, or a `next`/`note` after a close) is `WORKLOG damaged <path>:<line>: <reason>` and makes the boot incomplete. A `next` or `note` after a close prints as `WORKLOG warning <path>:<line>: <reason>` and does not fail the boot.

### `dori pause <key> [--note TEXT]` / `dori resume <key> [--note TEXT]`
`pause` is for when the owner said wait. It works on a `working` or `not-done` lane. It sends `/goal pause` to the lane's pane, then reads the screen back until the goal command's own line appears on a line of its own: `Goal paused`, or `cannot update goal: no goal exists`, since a lane with no goal has nothing to continue. Only then does it mark the lane `paused` (recorded in its history) and send Escape if a turn is running. The goal is paused first, so stopping the turn cannot hand off to a goal continuation. If the line does not appear, or the send fails, the lane is left as it was and the command prints `PAUSE_UNVERIFIED` and exits 3.

A paused lane is skipped by `freshness`: no nudge, no post. Only `dori resume` ends a pause, on the owner's word. Activity never does, because a paused lane can still be woken by a background result, a queued message or a turn after Escape. If its pane reads `working` on two ticks in a row, `freshness` prints `WORKING-WHILE-PAUSED` once per working stretch (again after it goes idle and is woken, or after a new pause), so the lead can ask the owner, and the lane stays paused.

`resume` sends `/goal resume` and reads back `Goal active` the same way, then restores the status the lane had before the pause (`pausedFrom`) and restarts its quiet time, so a long pause does not turn into an instant nudge. Unconfirmed: `RESUME_UNVERIFIED`, exit 3.

Both print `PAUSED` / `RESUMED` and exit 0 on success. A lane in any other state is refused (`NOT_PAUSED` / `NOT_RESUMED`, exit 2), and a second `pause` is a no-op. `claim-done` and `object-done` on a paused lane move it out of `paused` in the registry while its goal stays paused.

### `dori watch`
Runs forever. Every 30 seconds it prints each new claim once (`LANE_DONE_CLAIMED`). Claims older than `closeAfterMin` are settled: unpushed or uncommitted work and failing signals turn into objections (`LANE_NOT_DONE`); otherwise the lane is closed (`LANE_CLOSED`). The deadline lives in the registry, so a restart picks up where it left off.

### `dori freshness [--loop MIN]`
For working lanes that have gone quiet: a nudge in the pane after `nudgeAfterMin`, then the lane's last `[REPORT]` line posted to its thread after `postAfterMin`, with home paths and pane ids scrubbed. Each happens once per silence. The line is posted only once it is still the last `[REPORT]` line on the next tick (`PENDING-REPORT` the first time) and differs from the line posted last time (`STALE-REPORT` otherwise). A `[REPORT]` line counts when it starts the row or is a whole quoted element of an argv array, the shape lanes send it in (`["herdr", "pane", "run", "<lead pane>", "[REPORT] key | kind | text"]`, or `["hc", "send", "<lead terminal>", "--", "[REPORT] key | kind | text"]` on hc). Prose that quotes the grammar mid-sentence, and a report whose text is one unfilled placeholder, are not reports. A held-back outcome is printed once per change, not on every tick. A nudge reports its delivery as `delivered` (the agent status moved to working) or `unconfirmed`.

A lane with a `reports.jsonl` journal is read from the journal first. Its last report skips the two-tick `PENDING-REPORT` wait, since it cannot scroll off, and is posted once the thread has had no update for `postAfterMin`, so a lane that reports often still has its latest report posted, at most once per `postAfterMin`. Its time counts as the lane last being heard from, so a fresh report suppresses the nudge. A `blocker`, `question`, `halted` or `done` lane is not nudged, but its report is still posted. A `stalled` lane is neither nudged nor posted: it stopped on a failed compaction or at an idle prompt, so a typed nudge cannot restart it and a person has to look. `STALLED` is printed once per stall for the monitor (see the filter in `setup.md`), and `Working` on the screen returns the lane to running, after which nudges and posts resume. A `jsonl-v1` lane never falls back to scraping the screen. `launch` starts its journal with a `running` activity record, which is not a report, so a lane with no report of its own is `NO-REPORT` and is still watched for a stall; a `jsonl-v1` lane with no journal at all is `NO-REPORT` and is not watched. The screen is still read for activity: a compaction failure with no `Working` line below it, or an idle prompt with no `Working` line and no report for `nudgeAfterMin`, marks the lane `stalled` and prints `STALLED` once; `Working` on the screen moves it back to running. A journal that does not parse skips its lane and prints `JOURNAL-ERROR` with the file and line, once per error; the other lanes are still swept. Adopted lanes ignore the journal and keep the screen path. On the screen, a report is a line that starts with `[REPORT]` (after indentation) or the last quoted element of an argv row such as `["herdr", "pane", "run", "lead:p1", "[REPORT] ..."]`, optionally inside one spawn call. Prose, an instruction or a prompt that quotes the grammar mid-sentence is dropped.

#### Supervision
For launched (`jsonl-v1`) lanes whose `reports.jsonl` journal exists, each `freshness` tick also checks the items below. An adopted lane is not supervised: it has no ceilings and no hung-call check, even if a journal exists for its key.
- **Ceilings.** `wallMinutes` since the lane opened, and `tokens` and `costUsd` from `supervision.usageArgv`. Reaching one appends a `blocker` report and prints `BLOCKED`. The lane is never killed, closed or sent anything; it waits for the lead, and raising a ceiling alone does not resume it. Limits come from `supervision.defaults`, then `supervision.lanes.<key>`, then `launch --wall-minutes N|none --token-limit N|none --cost-limit N|none`, and are saved on the lane. `null` (`none`) disables one. A malformed `supervision` entry (a ceiling that is not a nonnegative number or `null`, a ceiling or setting name that does not exist, such as `toknes`, a `lanes` entry that is not an object, an argv or path list that is not strings) stops every command with `invalid supervision <name>`, so a typo never turns a ceiling off.
- **Hung calls.** A `Working` or `Running` timer on the screen that keeps growing from the same start for `hungAfterMinutes`, with no new report, checkpoint or file change for `staleAfterMinutes`, marks the lane stalled (`STALLED`). File changes are git's changed-file list in the lane's `cwd` (`gitActivity`), leaving out `node_modules` and paths outside `cwd`, plus `activityPaths` and `launch --activity-path FILE`; directories are not walked.
- **Usage.** `supervision.usageArgv` is an argv template (`{key}`, `{session}`, `{cwd}`) that prints `{"tokens": N, "costUsd": N}` cumulative totals. Missing or malformed values are unknown, never zero, and a ceiling that cannot be checked prints `WARNING` once. With `usageArgv` set, each reading is appended to the lane's `cost.jsonl`; without it, sweeps record nothing.

Each alert prints once per change. `close` takes one more usage reading, prints `COST <key> tokens=... costUsd=...`, and, when either is known, runs `supervision.recordCostArgv` (`{key}`, `{session}`, `{tokens}`, `{costUsd}`, `{at}`, and `{closeKey}`, `<key>@<openedAt>`, the same on every attempt; unknown values are the literal `null`). Once the hook succeeds the reading is marked final in `cost.jsonl`, and a later close of the same lane returns it without running the hook again. If that hook fails, close prints `COST <key> not recorded: <reason>` and still closes the lane. A supervision step that fails (an unreadable `supervision.json` or checkpoint journal) prints `SUPERVISION-ERROR <key> <reason>` once per reason; that lane's reports are still read and posted, and the other lanes are still checked. Both hooks run without a shell and time out after 10 seconds. Run one `freshness` sweeper for all lanes: each tick covers every open lane, so a second sweeper would repeat nudges, thread posts and supervision alerts.

### `dori dead-panes [--loop MIN]`
Prints `DEAD_PANE <id>` once per hour for a pane with no running agent status whose last lines match `deadPanePatterns` on two ticks in a row with the same text. A pane the runtime reports as idle, working, blocked or done (on hc: the agent's own report, which can also be error) is never dead. A pane that is neither is unrecognised; three unrecognised ticks in a row print `UNRECOGNISED_PANE <id> ...` once (list non-agent panes in `ignorePanes`).

### `dori guard [--loop MIN]`
Prints `HOST_GUARD ALERT <reasons>` when load, free memory, free disk or the pane count crosses its threshold, and `HOST_GUARD CLEAR` when it recovers. It also prints `COMPUTE_READY` when load drops below `loadOk` and `COMPUTE_BUSY` once load reaches halfway from `loadOk` to `loadAlert`, so load hovering near `loadOk` stays quiet. Only changes are printed.

With `--loop` it also watches the lanes on this host: when the processes under a lane's terminal use more than `guard.laneHeavyCores` cores (CPU time over wall time since the last tick) for `guard.laneHeavySeconds` seconds, it prints `HOST_GUARD LANE_HEAVY <key> <command> (<n> cores for <s> s)`, naming the heaviest process, and types a note into that lane telling it to move heavy builds and tests to another machine (`HOST_GUARD LANE_NUDGE <key> delivered|unconfirmed|failed`). Each spell is reported once; it ends when the lane drops under the threshold. Nothing is stopped or signalled. A lane on another machine (`--on`) and an `omo-host` lane are skipped, since this host's `ps` does not show their processes. A single run without `--loop` has no earlier reading to compare with and reports no lane.

### `dori can-launch`
Prints `CAN_LAUNCH` and exits 0 when the host has room for another lane. Otherwise it prints `HOLD <reasons>` and exits 4. The reasons come from the guard's memory, disk and pane-count thresholds. CPU load alone never holds a launch, because it moves too fast to plan around.

### `dori send <slack|telegram|discord> --to TARGET (--text TEXT | --body-file FILE|-) [--thread ID] [--edit ID]`
Posts a message, or edits one with `--edit`. `--body-file` takes multi-line text from a file, or from stdin with `-`, so it never passes through a shell string. On Slack each paragraph (blank-line separated) becomes its own section block, lists stay lists and `--text`, when given, is the plain-text fallback (else the converted body, cut at 3000 characters); at most 40 paragraphs. Telegram and Discord post the body as it is as the text, and refuse `--text` beside it. Text containing `$(` is refused as for `--text`; `--body` belongs to `ask` only. How to write such a message: `writing.md`. Tokens come from `DORI_SLACK_TOKEN`, or when that is unset or empty from the file `DORI_SLACK_TOKEN_FILE` names (plus `DORI_SLACK_COOKIE` for a user token). The file must be a regular file you own and owner-only (`chmod 600`), checked and read through one open descriptor; a file open to group or others, owned by someone else, not a regular file (a FIFO never blocks the read), missing or empty is refused. Windows has no mode bits or uid to check, so there the file's ACL is the owner's to set, and `dori boot` prints `SLACK token-file: the token file's NTFS ACL is not checked on Windows; ...` as a reminder. Other tokens come from `DORI_TELEGRAM_TOKEN` or `DORI_DISCORD_TOKEN`. Text containing `$(` is refused, since it can only come from a shell string. Rate limits are retried with the server's wait time; other errors fail at once.

### `dori send app (--thread ID | --new [--project p<id>|NAME]) (--text TEXT | --body-file FILE|-) [--slack-text TEXT]`
`--thread` replies in the conversation with that id (the second field of `INBOUND app`); the conversation already knows its project. `--new` starts a conversation: in the project given by `p<id>` or by its name from `dori app project ls`, else project-less in the owner's DM. Give exactly one of `--thread` and `--new`; `--project` goes with `--new` only, and `--to` is refused (it named a Slack channel before projects). A conversation id must be a positive decimal integer; an empty `--thread` and any `--edit` are refused. An unknown project name, or an archived project (`HTTP 409 project-archived`), posts nothing. Use either `--text` or a multi-line body from a file (`-` for stdin), not both. `--text` is what the app shows; write it for the app. `--slack-text TEXT` is the wording of the message's Slack copy only (used while the Slack copy is on; the hub copies `--text` when it is left out). It needs a hub with `messages.slack_text` (rhdtl78/dori-app#67): an older hub ignores the field and the copy carries `--text`. It is refused when empty and for any platform but `app`.

### `dori app project ls [--json]` / `dori app project attach --conversation ID (--project p<id>|NAME | --none)`
`ls` prints one line per project, archived ones included: `p<id> <name> <channel> <last activity|-> <conversations> [archived]`; `--json` prints the hub's list. `attach` moves a conversation into a project, or with `--none` out of every project, and prints `ATTACHED <conversation> <p<id>|-> moved|unchanged`. Moving is the lead's decision: the app has no such control, and the app shows the move as a notice row in the conversation.

### `dori app project create --name SLUG [--client-id ID]` / `dori app project archive p<id>`
`create` makes a project that lives only in the hub (the app is the source of truth; no Slack channel) and prints `CREATED p<id> <name>`, or `EXISTS ...` when the same key already made it. Without `--client-id` the key follows from the name, so rerunning the same command returns the same project. Names are lowercase letters, digits, `-` and `_` (at most 80) and may not look like `p<digits>`; a name another project has prints `HTTP 409 name-taken`. Attach the asking conversation with `app project attach`. `archive` takes the project off the app's list and makes it read-only (`ARCHIVED p<id>`).

Both app commands use the hub's local Unix socket (`DORI_APP_HUB_SOCKET`, default `~/.dori/app/lead.sock`). A send prints `SENT <messageId> thread=<conversation> project=<p<id>|->` only if the receipt matches the requested conversation, or for `--new` the requested project. It retries once with the same client id if no HTTP response arrives. Once the hub returns a status, even an unreadable body does not trigger a retry. Running the command again makes a **new** client id. A hub refusal prints its HTTP status and error and exits non-zero.

### `dori app device ls [--json]` / `dori app device approve <keyId> --fingerprint <words>` / `dori app device revoke <keyId>`
Use the same local lead socket to manage keys for owner project creation.

**Prerequisite:** Enroll with a proof-v1 client that displays the fingerprint computed on the new device, such as the desktop app's enrollment screen. If the device cannot show its own fingerprint, **stop**. The live device enrollment flow has not yet been verified.

1. Have the owner confirm the fingerprint shown on that device and the tailnet node name in the lead conversation.
2. Run `dori app device ls`. Each line shows the key ID, node, fingerprint, quoted label, status (`pending`, `active` or `revoked`), then creation, approval, revocation and last-use times (`-` if absent). `--json` prints the key array. Find the pending key matching **both** the node and the fingerprint.
3. Run `dori app device approve <keyId> --fingerprint "<words>"` with the fingerprint **from the owner**, not copied from the list. Supply all 20 ASCII hex digits. Only ASCII letter case, ASCII whitespace and hyphens are ignored. A mismatch, unknown key or non-pending state stops approval without a POST. Check the `APPROVED` line for the key ID, node, fingerprint and label.

`dori app device revoke <keyId>` permanently revokes a pending or active key. For rotation, approve the replacement before revoking the old key. A node can have two active keys (HTTP 429 at the limit). On HTTP 404 (unknown key) or 409 (wrong state), list again and check the ID and status.

### `dori inbound app [--loop MIN]`
After `INBOUND_READY app`, each poll also relays local outcomes for app-only asks, even if the hub is offline. Watch `^INBOUND` to include these lines:

```
INBOUND_ANSWER build choice {"choice":"A","via":"app-qa"} app 7
INBOUND_CANCELLED deploy app 7 {"by":"owner","via":"app-qa"}
```

Here `7` is the conversation id. An owner cancellation stops the work waiting for the answer. App outcome notices are **at-least-once**, not exactly-once: a lost notice is worse than a duplicate. If inbound exits after writing the line but before recording `.relayed`, the next run prints it again. Once that receipt is recorded, later polls and restarts skip it.

The lead treats both `INBOUND_ANSWER` and `INBOUND_CANCELLED` as idempotent by ask id. Read the single settled `<stateDir>/asks/<id>.outcome.json` and check whether that decision has already been applied before acting, including after a restart. A repeated line is not a second decision or authorization. A Slack-posted ask belongs to `inbound slack` even when answered from the app.

Prints `INBOUND_READY app`, then one line per unacknowledged owner message, oldest first. The hub also delivers replies the owner types in Slack under an app copy. When this Dori posted the root with `dori_app_message` metadata, `dori inbound slack` skips only those human owner replies, without adding eyes. Guests and bots still print. With `DORI_SLACK_OWNER_ID` unset, Slack skips nothing for the hub. Slack checks the root before recording the reply in the ledger. If the check fails or takes more than five seconds, it warns, prints the reply and retries the check on the next reply. The last field is the full text as a JSON string, including escaped newlines:

```
INBOUND app <p<id>|-> <conversation> <id> owner <json text>
INBOUND app p8 42 73 owner "First line\nSecond line"
INBOUND app - 57 74 owner "no project yet"
```

The CLI prints each id once per poll, then acknowledges the printed ids in groups of at most 100, which marks them read in the app. An invalid acknowledgment count triggers a warning. A crash before acknowledgment can replay the same ids. Without `--loop` (or with `--loop 0`) it polls once and exits. A positive interval polls every `MIN` minutes, capped at three seconds (`--loop 0.05` for three seconds). If the hub is down, it prints `WARN` once per distinct error and keeps polling in loop mode.

### `dori presence <slack|discord>`
Keeps the account shown as online until stopped.
- **Discord:** the bot connects to the gateway and identifies as online.
- **Slack, user token:** it opens one web-client-type socket and tickles it every minute. Slack shows a user active only while such a socket is open, and auto-aways an idle one after about 30 minutes.
- Run one instance per account. Two writers flip each other's presence.

### `dori inbound slack [--loop MIN] [--socket]`
For bot-token inbound, `users:read` is recommended for full self-app exclusion through `bots.info`; see `setup.md`. A missing scope prints one startup warning and inbound continues excluding its own user and bot IDs. App ID exclusion applies when the lookup succeeds.

Prints `INBOUND <source> <channel> <thread> <ts> <user> <text>`. It reads from three places, each message once:
- `threads-view`: unread replies in threads the account follows (Slack's own Threads view);
- `own-thread`: new replies in any thread the Dori posted in, tagged or not;
- `unread`: DMs, group DMs and channels with unread mentions.

The moment a line whose user is `DORI_SLACK_OWNER_ID` is printed, inbound starts the "eyes" reaction on that message (`reactions.add`, scope `reactions:write`), so the read receipt lands within a second instead of after the lead has read the line. Reactions run beside the inbox: one waiting out a 429 (the client's usual backoff) holds back no later line, no other reaction and no next poll, and a one-shot run waits for its reactions before it exits. Other people's messages, the Dori's own, messages an app posted under the owner's ID (`bot_id` set) and `unread` lines are never reacted. A reaction already there (`already_reacted`, the lead added it too) counts as done; any other failure (a missing scope, a rate limit past the retries, the network) prints `WARN slack reactions.add: <error>; no eyes read receipt, the lead adds it by hand` once per distinct error and inbound carries on, the line already printed. Without `DORI_SLACK_OWNER_ID`, or when it is the token's own user (whose messages inbound skips as its own), it prints one startup `WARN DORI_SLACK_OWNER_ID ...`; watch with `^(INBOUND|WARN (slack reactions\.add|slack conversations\.replies|DORI_SLACK_OWNER_ID))` so those warnings reach you. Removing the reaction when the work is done stays with the lead.

Messages from other people and agents with a user ID are delivered; the Dori's own user, bot and app identities and housekeeping events are skipped. Every message the Dori posts records its thread in `<stateDir>/slack-threads.json`, whichever helper sends it, so a guest's untagged reply under a root posted with a raw API call is still found. A ledger thread this token can no longer read (`conversations.replies` answers `channel_not_found`, `not_in_channel` or `thread_not_found`) prints one `WARN` naming its channel and root ts and leaves the ledger, so it neither stops the walk over the other threads nor warns again every poll; a later send into it records it again. Any other failure of that call (auth, network, a rate limit past the retries, `missing_scope`) still fails the poll.

A bot token is refused the threads view and the unread counts (`not_allowed_token_type`, one WARN each), so on the poll alone it hears only `own-thread`. `--socket` adds Slack Socket Mode beside the poll, with the app-level token (`xapp-`, `connections:write`) read from the file `DORI_SLACK_APP_TOKEN_FILE` names, else `slack-app-token` next to the config. That file gets the same checks as `slack-token` (owner-only, a regular file, inside this home); there is no raw-token variable. It prints `INBOUND_READY slack socket` on the first `hello`, then two more sources, and `own-thread` replies the moment they are posted:
- `dm`: a message in a DM or group DM;
- `mention`: an @mention of the Dori in a channel;
- `own-thread`: a reply in a thread the Dori posted in (a ledger thread), in a public or private channel (`message.channels`, `message.groups`), a DM, or as an @mention. Channel messages that are not a reply in a ledger thread are ignored, and so are edits, joins, deletes and other housekeeping subtypes; another app's post (`bot_message`) in a channel thread is left to the poll.

Every envelope is acked on arrival, before any earlier frame's work. The same identity filter applies. A socket `own-thread` reply is recorded in the ledger (`heard`) before its line is printed, so the poll skips it, also after a restart; the poll's `seenTs` does not move, and neither does a later post of the Dori's into the thread, so an earlier reply the socket missed (a reconnect, a dropped event) is still printed by the next poll. The poll settles each thread against the ledger as it is when Slack has answered, so a reply the socket heard meanwhile is not printed twice, and it marks nothing seen until every request of the poll has answered, then marks every thread in one write, so a poll that fails part way skips no reply. A thread that leaves the ledger while a poll waits (another poll found it unreadable) prints nothing from that poll. The poll and the socket print through one announcer that keeps the last 500 messages it printed (channel and ts), so a redelivered event, an @mention's `app_mention` beside its `message`, or a reply both paths saw prints once. With the channel events subscribed the poll is only the safety net for own-thread replies. A `disconnect`, a close or an error reopens the socket with backoff (1 s doubling to 60 s, reset by a `hello`), and 10 minutes with no frame reopens it, since a half-open connection never closes. With `--socket` the command stays up even without `--loop`. It needs a bot token (a user token's poll already reads DMs) and a Slack app with Socket Mode on, the bot events `message.im`, `message.mpim`, `message.channels`, `message.groups` and `app_mention`, and their Bot Token Scopes `im:history`, `mpim:history`, `channels:history`, `groups:history` and `app_mentions:read` (reinstall the app after adding them; without them Slack sends no events).

With Interactivity on, `--socket` also hears the controls `dori ask slack` posts. Each `interactive` envelope is acked like any other; a click from anyone but `DORI_SLACK_OWNER_ID` (or any click while it is unset) is ignored with a `dori ask: ignored ...` line on stderr. The owner's first answer to an open ask prints one line and turns the question into its answered state (`chat.update`: controls gone, the answer, who and when shown):

```
INBOUND_ANSWER <id> <kind> <json answer> <channel> <ts>
```

The JSON is one line: `{"choice":"..."}` (`"other":true` added for a typed other answer), `{"choices":[...]}` in option order (an answer with the owner's own words, from `dori ask answer --other`, puts them last and adds `"other":true`), `{"text":"..."}`, or `{"decision":"approve"|"deny","reason":"..."}` (`reason` is `""` when none was typed). An answer is recorded once, by creating `<stateDir>/asks/<id>.outcome.json`: a double click, a redelivered envelope, or a click after `dori ask cancel` prints nothing more (stderr says it is already settled). A click is taken only from the message the ask was posted as (`container.channel_id` and `message_ts`), so a stray message carrying the same id settles nothing. A Submit with no box ticked or no text gets an ephemeral hint (`chat.postEphemeral`) and the ask stays open. A failed `chat.update` is a `WARN slack socket: ...` line; the answer is already recorded and printed. The lead's `^INBOUND` filter already matches these lines.

Every ask also carries a **취소(답 안 함)** button for when the owner cannot or will not answer. Slack asks him to confirm first; then, owner-only like every other control and from the ask's own message only, it settles the ask as cancelled by the owner (`{"cancelled":true,"by":"owner","user":"<owner id>","at":"..."}`), turns the question into `답 안 함: 오너가 답하지 않기로 함` and prints:

```
INBOUND_CANCELLED <id> <channel> <ts> {"by":"owner","via":"slack"}
```

It means the work waiting on that answer is not to be done. A cancel from another surface (`dori ask answer --cancel --via NAME`) is relayed as the same line with `"via":"<NAME>"`. The lead's own `dori ask cancel` prints no line.

### `dori ask app --thread ID --kind choice|multi|text|approve --question TEXT [--option LABEL ...] [--option-note N=TEXT ...] [--allow-other] [--body TEXT | --body-file FILE|-] [--slack-body TEXT] [--recommend N] [--id ID] [--wait [--timeout S]]`
Ask in an existing dori-app conversation, not a Slack channel. Use its positive decimal id, not `--to`. For example:

```sh
dori ask app --thread 7 --id build --kind choice --question "Which build?" --option A --option B
dori ask answer build --via app-qa --choice A
```

The CLI reads `GET /lead/conversations/7` and `GET /lead/config` over the local hub socket. An unknown conversation or invalid reply reserves nothing. The question goes into `<stateDir>/asks/<id>.json` with `app.threadId` set to `7`, `posted` set to `{"channel":"app","ts":"7"}` and its original `askedAt` time. The app reads that record directly. With copies off or no Slack thread, no Slack credentials are needed and the CLI prints `ASKED build 7`.

`--body` is what the app card shows; write it for the app, with no Slack-only wording. `--slack-body TEXT` is the context of the Slack copy only (it replaces `--body` there, is stored as `slackBody` and used again by `ask repair`); leave it out and the copy carries `--body`. It is refused for `ask slack` and when empty.

Only when `slackCopy` is true and the conversation has a valid Slack thread does the CLI also post there with the same controls as `ask slack`. A malformed hub destination fails before reservation. During the copy, the owner can already answer or decline in the app, but neither watcher relays the outcome until the place is final. A valid Slack receipt replaces `posted` with the Slack place, preserves `app.threadId` and prints `ASKED <id> <Slack ts>`. Missing Slack credentials, a failed post or an invalid receipt warn and leave the question in the app (`ASKED <id> <conversation>`); do not post again. All kinds, options, `--wait` results and timeout codes are as below.

### `dori ask slack --to CHANNEL --kind choice|multi|text|approve --question TEXT [--option LABEL ...] [--option-note N=TEXT ...] [--allow-other] [--body TEXT | --body-file FILE|-] [--recommend N] [--thread TS] [--id ID] [--wait [--timeout S]]`
Posts a question with real controls, the kinds the omo TUI asks, and prints `ASKED <id> <ts>`. `--body` (or `--body-file`, `-` for stdin) is the question's context, shown under the question, which is then bold, as paragraph and list blocks, and it stays in the answered and cancelled message. `--option-note N=TEXT` (repeatable, N the 1-based option number) adds a one-line note to option N (the answer stays its label): it is shown as the option's description under its text, in the radio buttons, checkboxes or dropdown (at most 75 characters). `--recommend N` (1-based) marks that option as recommended, with no emoji: `(recommended)` follows its text.

The kinds:
- `choice`: 2 to 100 `--option` values, up to 10 as radio buttons with one **Submit** (no buttons per option), more as one dropdown that answers at once. `--allow-other` adds an optional text box and a **Send other** button.
- `multi`: 1 to 10 `--option` values as checkboxes, then **Submit**.
- `text`: a text box, then **Submit**.
- `approve`: **Approve** and **Deny**, with an optional reason box.

Every kind also gets **취소(답 안 함)** beside its Submit (or Approve / Deny, or the dropdown), which the owner presses to decline; see `dori inbound slack` above.

Labels are 1 to 75 characters and distinct. Slack wraps an option's text and note in full but cuts each at 75 characters, so a label with its `(recommended)` marker and a note must fit in 75, and longer detail belongs in `--body`; the question is Slack mrkdwn up to 3000 characters. `--id` (letters, digits, `-`, `_`) defaults to a fresh one. The question is reserved in `<stateDir>/asks/<id>.json` before it is posted, so an id already taken is refused before anything reaches Slack (missing credentials reserve nothing, a failed post frees it again). The question is posted without controls, its channel and ts are recorded, and only then does a `chat.update` add the controls, so no click can arrive before the ask knows its message. If that update fails the command exits 1 naming the ask, which `dori ask cancel` then closes. The question's thread is recorded like any `dori send` (a ledger error is a stderr line, never a lost ask), so replies under it still reach inbound. The answer arrives as an `INBOUND_ANSWER` line from `dori inbound slack --socket` (see above), which must be running for anyone to answer.

`--wait` blocks until the ask is settled and then prints the answer JSON on stdout (exit 0), so a lane or script can ask synchronously. An ask the lead cancelled (`dori ask cancel`, or a cancel recorded before cancels named who) prints `CANCELLED <id>` on stderr and exits 3; one the owner declined prints `CANCELLED_BY_OWNER <id>` and exits 4; `--timeout S` gives up after S seconds with `TIMEOUT <id>` on stderr and exit 2, leaving the ask open.

### `dori ask repair <id> [--to CHANNEL]`
For an app-only ask there are no Slack controls to repair. Prints `REPAIRED <id> <conversation>` without changing the record or calling Slack.

Run `dori ask repair <id>` with Slack credentials if the poster died during a copy (`copyPending: true`) or the receipt was ambiguous (`copyPending: "unconfirmed"`, for example an HTTP 500, timeout or malformed receipt). In the first case both watchers defer until placement finishes. In the second the app can already relay the outcome. Missing credentials before a post leave no pending copy.

Repair waits for a live poster and looks up the ask id in the thread's message metadata, never by question text. Slack history can lag acceptance. If no match is visible yet, repair exits 1 with `no Slack copy found yet`, not `REPAIRED`. The copy stays `unconfirmed`, and the app question and relay remain available. Run `dori ask repair <id>` again later to search the thread again. Do not repost the question.

When found, the copy gets its controls or settled text back. An open recovered ask moves to Slack. If the app outcome settled during the unconfirmed fallback, `posted` stays in the app for delivery and replay, and `settledCopy` records the recovered Slack message. If the update fails, the next repair uses the recorded Slack place directly. Repair clears the pending state only after a successful update.

For `dori ask slack`, a lost post receipt exits 1 with `dori ask repair <id>` instead of falling back to the app. Every Slack call of `dori ask` times out (`DORI_ASK_SLACK_TIMEOUT_MS`, default 20 s). When the controls fail the ask is still posted and answerable from another surface. `repair` finds a question with no recorded place by its ask id in the channel or thread history, records it, adds the controls or settled message and prints `REPAIRED <id> <ts>`. A question Slack never got is reported and nothing is posted. `--to` names the channel for older Slack questions stored without one. Only legacy text matching needs `auth.test`: exactly one of the bot's own messages must match. A post is never retried. Repair reads every page of `conversations.history` or `conversations.replies`, so the bot needs the read scope of that conversation type (`channels:history`, `groups:history`, `im:history`).

### `dori ask cancel <id>`
The lead's cancel: settles an open ask as cancelled with `"by":"lead"`, updates the Slack message if present (controls removed) and prints `CANCELLED <id>`; inbound prints no line for it. If that `chat.update` fails the ask stays cancelled; running the command again repeats only the update. An ask already answered is refused (exit 1), and so is an id outside the allowlist.

### `dori ask answer <id> --via NAME (--decision approve|deny [--reason TEXT] | [--choice LABEL ...] [--other TEXT] | --text TEXT | --cancel)`
Answers a posted ask from a trusted surface, never as a Slack user. The hub uses `--via app-<device>`. The name is 1–32 lowercase letters, digits or `-`. The answer must fit the question and use its own labels (one `--choice` for choice, one or more for multi, stored in option order). An unknown, unposted or already settled ask exits 1. An answer prints `ANSWERED <id>` and records the surface in `via` and `user`.

`--other TEXT` is the owner's own words, for an ask that allows them (`allowOther`). For a choice ask it replaces `--choice` (both are refused); for a multi ask it comes beside the `--choice` values or alone. It is stored as the hub stores it (dori-app #180): `{"choice":"<words>","other":true}`, or `{"choices":[<picked options in option order>,"<words>"],"other":true}`. With `other` the `choice`, or the last of `choices`, is never an option of the ask; words that name an option are stored as that option, without `other`. The words are trimmed; they are refused when empty or longer than 8000 characters (the hub's cap), for an approve or text ask, and for an ask without `allowOther`. No refusal repeats them. The answered Slack message shows them as `Other: <words>` after the picked options.

`dori ask app|slack --allow-other` makes only a choice ask allow them; a multi ask that allows them is one the hub's MCP made. The hub answers an ask made by this CLI through this command. Until the hub's follow-up (dori-app `replyArgs` sending `--other`, and `takesOther` taking asks made here too), it serves such an ask with `allowOther: false`, refuses `other` for it, and the app offers no box for the owner's own words. A `dori` without this flag ignores `--other` (its flags are not strict): it refuses a choice answer, but stores a multi answer with the picked options alone. So the hub must not send `--other` before every `dori` it runs has the flag.

`--cancel` takes no answer flag. The owner is declining: the outcome records `{"cancelled":true,"by":"owner","via":"<via>","at":"..."}`, the command prints `CANCELLED <id>`, and `--wait` exits 4. Do not proceed with the work. A click or lead cancellation that wins the race produces no extra relay.

Both watchers poll `<id>.via` markers and skip completed `<id>.relayed` deliveries. The line is `INBOUND_ANSWER <id> <kind> <answer JSON including via> <channel> <ts>` or `INBOUND_CANCELLED <id> <channel> <ts> {"by":"owner","via":"<via>"}`. The final `posted.channel`, not the answering device, decides who prints it:

- `app`: `inbound app` prints `app <conversation>` as the place, without Slack calls. A per-ask lock excludes competing writers. A failed write leaves the outcome for the next run. A crash after printing but before recording delivery can replay the line; deduplicate by ask id.
- Slack channel: `inbound slack` prints the Slack place and calls `chat.update` to show `<via>에서 응답` or `<via>에서 취소`.

### `dori inbound telegram [--loop MIN]`
Prints `INBOUND <source> <chat> <thread> <update-id> mid=<message_id> <from> <text>[ file=<kind>:<file_id>]`, keeping Slack's field order — `source` is `dm`, `topic`, `edit:dm` or `edit:topic`. `mid=<message_id>` is always present (never optional, so later fields never shift; `-` when unknown) and names the Telegram message behind the line: a new message and the edits that replace it share the same `mid=`, so a consumer can pair an edit with the original line. A media message appends ` file=<kind>:<file_id>` (voice, audio, video, video_note, animation, document, photo); the line carries the `file_id`, which a caller can pass to Telegram's `getFile`. Live-location shares arrive as a stream of edits carrying only coordinates — those are dropped, not one line each. The corrupt-offset WARN prints to stdout, like every other inbound WARN. Without `--loop` the command is exactly one poll and returns, productive or not. Long-polls `getUpdates`:
- only the configured owner's messages pass (`DORI_TELEGRAM_OWNER_ID`); bot messages never do;
- DMs from the owner always pass; in a group (`DORI_TELEGRAM_GROUP_ID`) only the configured topic (`DORI_TELEGRAM_TOPIC_ID`) does — with a group but no topic, every owner message in the group passes — with no group configured, DMs only;
- delivery is at-least-once: the offset in `<stateDir>/telegram-offset` advances past a message only after its `INBOUND` line is out (dropped updates advance immediately), so a crash replays at worst the unprinted lines — duplicates carry the same update id;
- the full text is printed, JSON-escaped on one line: `getUpdates` cannot fetch a message again;
- edits arrive too: `edited_message` updates are polled and printed as their own `edit` kind, carrying the edited text;
- env ids are validated at start — `DORI_TELEGRAM_OWNER_ID`, `DORI_TELEGRAM_GROUP_ID` and `DORI_TELEGRAM_TOPIC_ID` must match `/^-?\d+$/` after trimming; empty, whitespace-only, `1e3` and `0x10` are refused with an error naming the variable;
- reuses the bot token the skill already stores (`DORI_TELEGRAM_TOKEN`).

### `dori transcribe <audio-file>`
Runs `hooks.transcribe` and prints the transcript. A failed or empty transcription is an error, never an empty message.

### `dori heavy <label> -- <command ...>`
Waits for a slot under the dynamic limit, then runs the command and frees the slot when it exits. The limit is the running jobs plus as many `heavyJobMemGb` jobs as fit in free memory above `guard.memFreeMinPct` (jobs started in the last 2 minutes are reserved at that estimate), no new job while load is at or over `heavyMaxLoad`, and always between `heavyMinSlots` and `heavyMaxSlots`: the floor runs even under high load or low memory (set `heavyMinSlots: 0` to gate every job on load). A lower limit never stops a running job; it only holds new ones. While waiting it prints `HEAVY_WAIT <label> limit N of MIN-MAX (memory|load|floor|ceiling), ...` to stderr each time the decision changes, and `HEAVY_START` when it runs. `dori heavy --status` prints the current limit, its reason and the held slots. A slot held by a process that no longer exists (or a zombie) is taken over. Use it for full builds and test suites. Installs, focused tests and git do not need it.
