# Setup

Run these once, in order. Stop and ask the owner wherever a step needs their choice or their hand.

## 1. herdr or hc

The Dori runs its sessions on one of two runtimes. herdr is a terminal multiplexer: every lane is a herdr tab, and herdr lets you read a pane, type into it and see which process runs there. hc (herdr-core) keeps each lane in its own terminal, labelled with the lane key, and learns the agent's status only from the agent's own OSC 7501 report (recent omo builds send it).

herdr:

```sh
curl -fsSL https://herdr.dev/install.sh | sh
herdr integration install pi        # or the integration for the agent you run in
herdr --skill                       # load its skill unless it is already in your context
```

hc:

```sh
curl -fsSL https://releases.herdr.dev/core/install.sh | sh
mkdir -p ~/.config/herdr-core && echo 'notes = false' >> ~/.config/herdr-core/config.toml
hc --skill                          # load its skill unless it is already in your context
```

`notes = false` stops hc from typing notes into a parent agent on its own, so the Dori's own sends are the only text that reaches a lane. With both installed, the Dori runs on hc unless `"runtime": "herdr"` is set in step 4; with only one on PATH, it uses that one.

## 2. Messenger

Install agent-messenger (github.com/agent-messenger/agent-messenger) and read which platforms it supports. Ask the owner which one to use and wait for the answer.

agent-messenger wraps part of each platform. Read the platform's current bot API changelog and call the API directly for the rest:

- Telegram: stream a reply as it grows and show "Thinking…" with message drafts, send rich messages for tables and headings, and use topics in the private chat (turn on threaded mode in BotFather's mini app; there is no API for that switch).
- Discord: edit your own messages to grow them, and use threads.

### If the owner picks Slack: user token or bot token

Ask which mode, give the trade-off as a short list, and wait for the choice:

- **User token**: the Dori acts as a real member of the workspace.
  - It needs a paid seat, which the owner pays for.
  - It reads everything that member can see.
  - It can keep a green online dot (`dori presence slack`).
- **Bot token**: the Dori is a Slack app.
  - There's no seat cost.
  - It only sees channels it is invited to, within the scopes the app was granted.
  - It shows as an app, not a person.

For bot-token inbound, `users:read` is recommended for `bots.info` to resolve the app ID and enable full self-app exclusion. To grant it, add `users:read` under Bot Token Scopes on the Slack app's OAuth & Permissions page and reinstall the app. Without the scope, inbound prints one warning naming `users:read` and continues excluding its own user and bot IDs. Other identity lookup errors still stop startup.

A bot token's poll hears only replies in threads the Dori posted in, once a minute: Slack refuses it the threads view and the unread counts. For DMs, @mentions and instant replies in the Dori's own threads, turn on Socket Mode in the app settings, subscribe to the bot events `message.im`, `message.mpim`, `message.channels`, `message.groups` and `app_mention` (the two channel events are required for own-thread replies to arrive at once; without them the poll still finds those replies, up to a minute late), add the Bot Token Scopes they need (`im:history`, `mpim:history`, `channels:history`, `groups:history`, `app_mentions:read`) under OAuth & Permissions and reinstall the app (without the scopes Slack sends no events), create an app-level token with `connections:write`, write it to `slack-app-token` next to `config.json` (`chmod 600`), and run the inbound monitor with `--socket`.

For questions with buttons (`dori ask slack`), also turn on **Interactivity & Shortcuts** in the app settings. Under Socket Mode no Request URL is needed: the clicks arrive over the same socket. No extra scope is needed beyond `chat:write`, except for `--attach`: copying its files into the Slack thread also needs `files:write` (add it, then reinstall the app); without it the ask still works, the app shows the files, and `dori ask` warns once per file. The answered state is a `chat.update` of the bot's own message and an empty Submit gets a `chat.postEphemeral` hint.

Record the choice. With a user token, set `DORI_SLACK_TOKEN` and `DORI_SLACK_COOKIE` (the `d` cookie from that member's browser session). With a bot token, set `DORI_SLACK_TOKEN` to the `xoxb-` token. Either way set `DORI_SLACK_OWNER_ID` to the owner's Slack user ID and grant `reactions:write`: the inbound watch then puts the "eyes" read receipt on the owner's messages itself. The token must belong to another account than the owner's: inbound skips its own user's messages, so an owner's own token hears nothing from them (inbound warns at startup). If you run a second Dori home on the same machine, also write that home's token to `slack-token` next to its `config.json` (`chmod 600`): `dori launch` then hands its lanes the file's path, never the token (see `dori launch` in `scripts.md`).

## 3. Bot

Finish every login in the browser. Create the bot with agent-messenger and finish its setup. Then give it its avatar: the default is `assets/dori-avatar.png` in this skill, and the owner can swap in any image.

- **Telegram**: @BotFather → `/setuserpic` → pick the bot → send the image.
- **Discord**: Developer Portal → your application → **General Information** → App Icon, and **Bot** → Icon.
- **Slack**:
  - bot token: the app's **Basic Information** → Display Information → App icon;
  - user token: the member's profile photo (`users.setPhoto`, or the profile page).

Greet the owner through the bot before doing anything else.

## 4. Scripts

```sh
cd skills/dori-mode/scripts && bun install && bun link    # puts `dori` on PATH
mkdir -p ~/.dori && cp ../references/config.example.json ~/.dori/config.json
```

Then edit `~/.dori/config.json`: at least `runtime` (`"herdr"` or `"hc"`), `leadPane` (your own session: `herdr pane current` on herdr, `echo $HC_TERMINAL_ID` on hc), `laneWorkspace` (a herdr workspace; on hc, the `dori.group` label the lane terminals get), `defaultCwd`, and the two hooks if you want lane threads updated automatically. `references/scripts.md` explains every field.

## 5. Monitors

Arm these as persistent monitors in your own session:

| Monitor | Command | Filter |
|---|---|---|
| inbound messages | your messenger's watch command | new owner messages |
| done flow | `dori watch` | `^LANE_` |
| dead panes | `dori dead-panes --loop 3` | `^(DEAD_PANE\|UNRECOGNISED_PANE)` |
| host guard | `dori guard --loop 1` | `^HOST_GUARD` |
| freshness | `dori freshness --loop 5` | `^(NUDGED\|POSTED\|NO-REPORT\|PENDING-REPORT\|STALE-REPORT\|STALLED\|JOURNAL-ERROR\|WORKING-WHILE-PAUSED)` |
| Slack inbound (Slack only) | `DORI_SLACK_OWNER_ID=… dori inbound slack --loop 1`, plus `--socket` on a bot token with an app-level token | `^(INBOUND\|WARN (slack reactions\.add\|slack conversations\.replies\|DORI_SLACK_OWNER_ID))` |
| Telegram inbound (Telegram only) | `DORI_TELEGRAM_TOKEN=… DORI_TELEGRAM_OWNER_ID=… dori inbound telegram --loop 1` | `^INBOUND` |
| presence (optional) | `dori presence slack` or `dori presence discord` | `^PRESENCE_READY` |

## 6. First look around

Once the bot is live, explore the machine: running coding-agent sessions, the tools in use, recent logs. Write what you find into memory, and adopt any running lanes with `dori adopt`.
