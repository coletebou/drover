<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
  <img alt="Drover" src="docs/brand/lockup-light.svg" height="96">
</picture>

# Drover

A control plane for every coding agent you run, on every machine you run them on. Drover sees the Claude Code
sessions, Codex threads, Hermes Agent sessions, Grok bots and its own OpenClaw fleet manager on all your hosts, shows what each one is doing
and which ones are waiting on you, and lets you answer them, message them and launch new ones from a browser, a
terminal, a Mac, an iPhone, a watch or a browser extension. It also keeps one append-only truth file of features,
notes, messages and launches. One daemon per machine, zero npm dependencies, Node 24. Machines reach each other over
ssh, with no open ports.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/web-board-dark.png">
  <img alt="The Drover board: agents on two hosts in the lanes Waiting on you, Working and Idle, with dialog buttons on the waiting cards and the fleet manager's answer beside them" src="docs/screenshots/web-board-light.png">
</picture>

## The agents it drives

| Agent | How Drover reaches it | What you can do |
|---|---|---|
| **Claude Code** | Interactive sessions in tmux (the session registry, the transcript, the pane) and headless `claude -p` runs it holds open | Read the chat with every tool call and result, answer a permission dialog or a question with one key, message the session's inbox, launch a new one under any profile and effort |
| **Codex** | Threads through `codex app-server`, transcripts from the rollout files | Read the thread, message a TUI thread (`codex queue`) or a headless one, launch new ones at any reasoning effort |
| **Hermes Agent** | Each profile's Hermes gateway, through its private control socket and loopback WebSocket, for live state, turns and answers; `~/.hermes/state.db`, read-only, for lists and transcripts | Read the chat with every tool call and result, answer an approval or a question from any client (numbered as the Hermes TUI numbers it), message a session (a turn, or the answer to the question it waits on), launch the TUI in tmux or headless one-shot turns at any reasoning effort |
| **Grok bots** | Grok Bot agents on xAI's hosted VMs connect through Drover's bot gateway (OAuth and MCP); each bot is a session, `grok:<name>` | Send a bot work through its Routine webhook, read its replies and status reports, see it in the waiting lane when it needs you |
| **OpenClaw** | Drover installs an OpenClaw agent as the fleet manager (`drover manager setup`) | Ask it about the whole fleet ("who is waiting on me?") from any client, have it sweep every host, float it over any tmux window |
| **Any tmux pane** | `tmux` on each host | Read the screen, send keys and text; a paste into a pane that shows a dialog is refused unless you force it. An agent that only runs in a tmux window is still an agent (below) |

Drover lists the Hermes conversations people have at their own terminals, editors and Desktop, never those of Hermes'
messaging platforms (Telegram, Slack and the like). It reaches a Hermes gateway's WebSocket only while a Hermes client
is running or a turn is in flight, so a gateway that Hermes started on its own still exits when idle. Other harnesses
are not supported yet.

## One agent

Whatever it is and wherever it runs, an agent is one thing in Drover, with one state, one send and one list. Name it by
its id, its name, or the tmux window it runs in.

| State | | Means |
|---|---|---|
| `blocked` | `◉` | It needs you: a dialog, a question, a plan, an approval |
| `error` | `✗` | Its last turn failed |
| `done` | `✓` | It finished and nobody has looked since |
| `working` | `●` | A turn is running |
| `idle` | `○` | At its prompt |
| `unknown` | `·` | Nothing says |

The same word and glyph on the board, in the terminal UI, on the phone, in the CLI and over MCP. Agents say what they
are doing (the `drover-hooks` plugin for Claude Code, `drover agent report` for anything else), the engine says what it
waits for, and the transcript holds the questions nobody answered. Drover reads a terminal only as a fallback and as the
check on a block, so the panes of a busy fleet are no longer captured on every pass of the board.

One send, `agents.send`, for every agent:

| You send | What happens |
|---|---|
| A message | Through the agent's inbox when its engine has one, else typed into its terminal |
| A slash command (`/compact`) | Typed into its terminal, the only place a command runs. `//x` sends the words `/x` |
| A message, while a dialog is on its screen | Delivered to its inbox to be read once the dialog is answered, and the result shows what it asks and the keys that answer it |
| What would be typed over a dialog (a slash command, an agent with no inbox, `--via pane`) | Refused with what it asks and the keys that answer it, nothing delivered (exit 3). `--force` types it anyway |
| The same `--key` twice | Delivered once |

```
drover agents                                    # who needs you, who failed, who finished, who is working
drover agent start "fix the login test" --wait    # a new agent in a tmux window here (--host box-a, --host auto, --headless)
drover agent send api-refactor "run the tests" --wait   # send, then wait for its reply or its question
drover agent answer api-refactor 1 --expect <hash>      # one key for the dialog it shows, only if it is still that dialog
drover agent explain api-refactor                # why it is in its state, who decided, how a send would travel
drover agent read | wait | attach | keys | seen <agent>
drover integration install claude                # Claude Code reports its state (or: /plugin install drover-hooks)
drover tmux status                               # ◉2 ✓1 ●5 for a tmux status line
drover tmux menu                                 # a tmux menu of the agents that want you: pick one to jump to its window
```

Over MCP the same are `drover_agents`, `drover_agent`, `drover_send`, `drover_answer`, `drover_read`, `drover_wait` and
`drover_keys`. `drover agent send` exits 3 when the agent is blocked. Details, the evidence order and the compatibility
rules: [docs/specs/2026-12-20-one-agent.md](docs/specs/2026-12-20-one-agent.md) and `web/README.md`, "Agents: one state,
one send". The hooks: [integrations/claude-code/drover-hooks](integrations/claude-code/drover-hooks/README.md).

Around those agents:

- **The board**: every live agent on every host in three lanes (waiting on you, working, idle: the lane follows the
  agent's state), with the dialog an agent shows as buttons you can press, and alerts in the browser, on the Mac, on the
  phone and on the watch.
- **Launch**: start Claude Code, Codex or Hermes on any host, in a tmux window or headless, with a profile, a model, an
  effort level and a prompt; folders are trusted for you so Claude Code and Codex do not stop at their first-run question.
- **Asks**: an agent that needs you texts you the question (Telegram, iMessage or SMS), you answer with a tap or `K7 b`,
  and the answer comes back into that agent's session, marked as yours and verified by the channel
  ([docs/ask.md](docs/ask.md)).
- **The truth file**: features, notes, pins, handoffs, messages and launches, appended by people and agents alike, synced
  with your dotfiles. The board, the Features view and the manager read it.
- **MCP**: `drover mcp` gives Claude Code and Codex the same powers as the UI (the `drover_*` tools, led by the agent
  tools above), so one agent can read, message, wait for and launch the others.
- **Search**: what was said in every session on every machine, by meaning and by exact words (`drover search`,
  `drover grep`), with a local embedding model.
- **Docker stacks**: every compose stack on every host, which services are failing and why, and the code each one runs
  (branch, commit, dirty files, images older than the source).
- **Vitals and placement**: memory, swap, disk and CPU per host, with alerts, and a placement op that says which host
  has room for one more agent.

## The clients

### Web UI

The daemon serves it. The board above; a session's drawer with its chat, screen and info; the manager in a dock or a
window of its own; and views for sessions, tmux, launches, features, memory, files, events, the fleet, stacks,
terminals and search.

<p>
  <img alt="A Claude Code session's chat: grouped tool calls, a failing test, a code block and the permission dialog with its answer buttons" src="docs/screenshots/web-session-dark.png" width="49%">
  <img alt="Docker compose stacks on two hosts: a degraded stack with its unhealthy service and why, the code each stack runs" src="docs/screenshots/web-stacks-dark.png" width="49%">
</p>
<p>
  <img alt="A Codex thread in the drawer: its shell calls and replies" src="docs/screenshots/web-codex-dark.png" width="49%">
  <img alt="A Grok bot in the drawer: the message it was sent, its status reports and its reply asking for approval" src="docs/screenshots/web-grok-dark.png" width="49%">
</p>
<p>
  <img alt="A Hermes Agent session in the drawer: its terminal and file calls, its reply, and the approval it waits on with the choices numbered as the Hermes TUI numbers them" src="docs/screenshots/web-hermes-dark.png" width="49%">
</p>

### Terminal UI and CLI

`drover tui` opens on the agents: a sidebar of who needs you and every agent by project, host or tmux session, and
beside it the selected agent with its chat, its terminal and one composer. When the agent is blocked, the composer
is what it asks, and its keys answer it.

```
 drover   1 Manager  2 Agents  3 Prompts  4 Work  5 Fleet  6 Find  7 Settings              live  ◉1 needs you · ✓1 done
  Herd  Lanes  List  Windows  Wall  Space                    What is every agent doing, and who waits on me?
 ◉1 ✓1 ●2 ○3                  │ ◉ needs you  demo-build  claude · box-a · work:1 · demo
 ◆ manager                  up│   a permission dialog is on its screen  (decided by its screen)
                              │  chat   term   info
 ATTENTION                   2│  you  01:50
▌ ◉ demo-build              1m│  Make the demo parser keep line numbers in its errors.
  ✓ api-migrate          box-a│
                              │  claude  01:51
 PROJECTS                    7│  I will read the parser first.
 ▾ ◉ demo             ◉1 ●1 ○1│  ▸ Read 1 file, ran 1 command  1 error  npm test
   ◉ demo-build             1m│
   ● demo-work           box-a│ ┌ needs a decision · 1m
   ○ demo-idle           box-a│ │ Do you want to proceed?
 ▾ ✓ api                    ✓1│ │ ❯ 1 Yes
   ✓ api-migrate         box-a│ │   2 Yes, and don't ask again for npm test
 ▾ ● web                 ●1 ○2│ │   3 No
   ● web-lint           devbox│ └ 1-3 pick · Enter approve (1) · Esc deny · m write a message instead
  BLOCKED   1-3 pick  Enter approve (1)  Esc deny  m message  h list
```

`Ctrl-G` goes to any agent on any machine, `a` jumps to its real tmux pane, and the other workspaces (the manager,
prompts, work, fleet, find, settings) are one key away: [web/tui/README.md](web/tui/README.md). `drover` itself runs
any op (`drover op sessions.list`), searches every transcript, and lists the docker stacks on every host.

<p>
  <img alt="The terminal UI's board: lanes on the left, the selected agent's dialog with its keys on the right" src="docs/screenshots/tui-board.png" width="49%">
  <img alt="The terminal UI's manager view: two questions and the manager's answers" src="docs/screenshots/tui-manager.png" width="49%">
</p>
<p>
  <img alt="A session in the terminal UI: the chat with grouped tool calls and the question it is waiting on" src="docs/screenshots/tui-session.png" width="49%">
  <img alt="drover stacks and drover grep in a terminal" src="docs/screenshots/cli.png" width="49%">
</p>

### Mac app, menu bar and widgets

A native Mac app (board, chat, screen, the manager, a command palette), a menu bar app that answers dialogs from the
menu bar, and widgets for the Mac desktop and the iPhone home screen (plus lock screen and watch complications). The
apps pair with the daemon by a six-digit code.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mac-board-dark.png">
  <img alt="Drover for Mac: the sidebar with views and hosts, the lanes, and demo-build's chat with its permission dialog" src="docs/screenshots/mac-board-light.png">
</picture>

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/menubar-dark.png">
    <img alt="The menu bar popover: the manager, the agents waiting on you with their dialog keys, the hosts" src="docs/screenshots/menubar-light.png" width="30%">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/widgets-dark.png">
    <img alt="The widgets: a medium and two small widgets beside a large one, with the waiting agents and the counts per lane" src="docs/screenshots/widgets-light.png" width="68%">
  </picture>
</p>

### iPhone and Apple Watch

The iPhone app has the board, every session's chat and screen with the dialog's keys, the manager, and notifications
you can reply to from the lock screen. The watch app lists what is waiting on you, buzzes when something new is, and
answers with a canned reply (yes, no, continue, go ahead, status?) or by dictation. Both work over a tailnet.

<p>
  <img alt="The iPhone board: totals, the agents waiting on you, the working ones" src="docs/screenshots/ios-board-dark.png" width="24%">
  <img alt="A session on the iPhone: its chat and the dialog's keys" src="docs/screenshots/ios-session-dark.png" width="24%">
  <img alt="The manager on the iPhone: status and a conversation" src="docs/screenshots/ios-manager-dark.png" width="24%">
  <img alt="The watch: the agents waiting on you" src="docs/screenshots/watch-list-dark.png" width="12%">
  <img alt="The watch: one waiting agent and its question" src="docs/screenshots/watch-session-dark.png" width="12%">
</p>

### Chrome and Safari extensions

The toolbar popup asks the manager and answers waiting agents; the side panel follows one session's chat. The Safari
extension is the same code (built from the Chrome extension with a small shim), embedded in the Mac and iPhone apps,
so the pictures below stand for both.

<p>
  <img alt="The extension popup: the manager, then the agents waiting on you with their dialog keys, then the working ones" src="docs/screenshots/chrome-popup-light.png" width="32%">
  <img alt="The extension popup in dark mode" src="docs/screenshots/chrome-popup-dark.png" width="32%">
  <img alt="The extension side panel: a session's chat and the dialog it waits on" src="docs/screenshots/chrome-panel-dark.png" width="32%">
</p>

### Claude Code mod

Drover Deck puts the fleet inside Claude Code itself, so the session you are typing in shows what every other agent
needs: `/fleet` opens a pane beside the conversation (what needs you, what is working, every host and session), one row
above the prompt appears while an agent waits on you, and `/tell` and `/peek` message a session or bring its last reply
into the conversation. A row opens to its dialog keys, its last reply, a reply field and a jump to its tmux window.

```
▌DROVER  ◆ 1  ● 3  ○ 12                           ▂▃▅▇▅
3/3 hosts · manager up · 127.0.0.1:7337

1: Needs you 3  2: Working 3  3: Fleet 16
────────────────────────────────────────────────────────
WAITING ON YOU 1
◆ demo-deploy
  claude · box-a · needs a decision · 3m
  Allow the deploy to staging?
STALLED 1
◇ demo-review
  claude · devbox · asked you · 2h
  Say go and I merge it.
DECISIONS 1
◈ pick A or B for the cache key
  demo · decision · 5m

r: refresh  g: manager  q: close
```

Install it with `/plugin install drover-deck --marketplace coletebou/drover`. More in
[integrations/claude-code/drover-deck](integrations/claude-code/drover-deck/README.md).

Every picture is of synthetic data: the showcase world (`web/test/devworld.js --showcase`), three pretend hosts and
every engine on this machine alone, for the web UI, the terminal and the extensions, and each Apple app's own mock
data. How to make them again: [docs/screenshots/README.md](docs/screenshots/README.md).

## Repository

| path | what |
|---|---|
| `web/` | Drover: the per-machine daemon (`drover`), its op table, the browser UI, the terminal UI, the `drover_*` MCP server, the bot gateway, the OpenClaw fleet manager. Tests: `cd web && node --test test/*.test.js` |
| `native/` | Native clients over the daemon's HTTP API (`native/CONTRACT.md`): macOS app, menu bar app, iOS, watchOS, widgets, Chrome and Safari extensions |
| `skills/` | Agent skills: `drover` (the tools and how to use them) and `drover-manager` (the manager popup) |
| `integrations/` | The skill a Grok bot uses through the bot gateway, Drover Deck, the Claude Code mod (`integrations/claude-code/drover-deck`), and `drover-hooks`, the Claude Code plugin that makes a session report its state (`integrations/claude-code/drover-hooks`) |
| `docs/` | Specs (`docs/specs/`), the brand marks and the screenshots |

## Install

On each machine (macOS or Linux, Node 24 on PATH, tmux):

```
git clone https://github.com/coletebou/drover ~/code/drover
ln -s ~/code/drover/web/bin/drover ~/.local/bin/drover
drover serve                       # foreground; then keep it running under launchd (Mac) or a systemd user unit (Linux)
drover open                        # the browser UI, through a one-time sign-in link
claude mcp add --scope user drover -- node ~/code/drover/web/bin/drover mcp   # the drover_* tools (web/mcp/REGISTER.md)
```

Other machines are ssh-config aliases with Drover at `~/.local/bin/drover`: the ones listed in
`$DROVER_DOTFILES/claude/fleet-hosts.txt` (one name a line) are the fleet the UI shows, and any other alias in
`~/.ssh/config` is a target you can name (`drover op host.list`). `DROVER_DOTFILES` (default `~/.dotfiles`) is a git
repository you sync between machines: it also holds the truth file, `claude/drover-events.jsonl` (append-only, mark it
`merge=union` in `.gitattributes`). Once a `claude/drover-events/` directory exists next to it, appends go to one
file per UTC day there (`claude/drover-events/<YYYY-MM-DD>.jsonl`, also `merge=union`) and the old file is read as
the base; see `docs/wal-retention.md`. The fleet manager is `drover manager setup --scope local` on the host that should
run it (`web/openclaw-manager/README.md`), the Grok bot gateway is `web/README.md`, "Grok bots", and the native apps
build from `native/` (`native/README.md`). Everything else, from the HTTPS front for phones to pairing devices, is in
`web/README.md`.

## Plugins and settings

Integrations only one fleet needs (a private forge, a deploy pipeline, a memory service, hosts reached some other way
than ssh) are plugins: directories with a `plugin.js` that add ops, MCP tools, UI views and TUI tables, loaded from
`DROVER_PLUGINS` or `~/.config/drover/plugins/`. A fleet's non-secret settings (the owner's name, a default repo,
launch profiles, docker labels) are `KEY=value` lines in `~/.config/drover/*.env`. Both usually live in that fleet's
own private repository, linked in. See `web/README.md`, "Plugins" and "Settings files".

Drover was named apx / apx-web (CLI `apxw`) until 2026-10-15. The removal written for 2026-11-15 has not landed:
the `apxw` shim, the `APXW_*` variable fallbacks and the import from `claude/apx-events.jsonl` are still in the
tree. See `web/README.md` for what moved where, and for what still answers to the old name.

## CI

`.github/workflows/build.yml`, on every push and pull request: the web and extension tests (Node 24, with tmux for the
real-tmux tests) and the portable DroverKit tests (Swift 6.4), plus unsigned Xcode builds of every scheme. On a public
repository the Linux jobs run on hosted Ubuntu (DroverKit in the `swift:6.4.1-noble` container); on a private one, on
the self-hosted ARM Linux runners labelled `drover` (Swift in `/opt/swift`, tmux installed), because hosted minutes are
billed there. `signed.yml` (manual): Developer ID + notarized Mac apps as an
artifact, and TestFlight uploads, in the environment `signing`; needs variable `DROVER_TEAM_ID`, secrets `ASC_KEY_ID`,
`ASC_ISSUER_ID`, `ASC_KEY_P8` and the `.p12` certificates listed in the workflow (environment values override
repository ones). `screenshots.yml` (manual, and on pushes to `screenshots/**`): the iPhone and watch pictures from
the simulators, as an artifact.

Hosted macOS is free on a public repository and billed at 10x on a private one. On a public repository both macOS jobs
run on `macos-15` (give `signing` a required reviewer and limit it to master). On a private one they run only on a
self-hosted Mac with the label `drover-mac` once the repository variable `DROVER_MAC_RUNNER` is `on`
(`gh variable set DROVER_MAC_RUNNER --body on`), unsigned builds on `master` and manual runs only;
until then they are skipped, not queued. A self-hosted runner is never used on a public repository, so a pull request
from a fork never runs on one of our machines. Actions are pinned by commit SHA and kept current by Dependabot.

## License

Copyright 2026 Cole Tebou. Licensed under the [Apache License, Version 2.0](LICENSE); see also [NOTICE](NOTICE).
Contributions are accepted under the same license (section 5).
