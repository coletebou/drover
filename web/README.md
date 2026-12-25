# Drover

Browser control plane for the agent fleet: see every tmux window, Claude Code
session, Codex thread and Grok bot on every machine, and the OpenClaw fleet
manager, chat with any of them, launch new agents (in tmux or headless) under
any profile, and keep one tracked file as the record of features, notes,
messages and launches. A built-in MCP server
gives Claude Code and Codex the same powers. Integrations that only one fleet needs live in plugins (see Plugins).

Zero npm dependencies. Node 24 (already on every box via node-tools).

## Run

```
drover serve                   # foreground daemon, http://127.0.0.1:7337
drover open                    # open the browser UI with a one-time sign-in link (60 s, one use; the token is never printed)
drover status                  # is the daemon up, which commit did it load, does it need a restart to load the checkout?
drover version                 # the commit this CLI runs and the daemon's (--json: host.version); also --version, -V
drover op fleet.versions '{"commit":"1a2b3c4"}'   # what each host runs; everywhere: true when the whole fleet has 1a2b3c4
drover clients                 # apps that authenticated to this daemon in the last day
drover op sessions.list        # any op from the CLI, JSON out
drover op sessions.list '{"host":"box-a","cwd":"~/code/webapp","engine":"claude","live":true,"compact":true,"limit":10}'
drover op files.wait '{"host":"box-a","path":"~/runs/status","glob":"WS-*.md"}'   # blocks until one changes (see Waiting on files)
drover op tmux.capture '{"target":"agents:3","lines":40}'
drover op sessions.message '{"id":"webapp-f8","text":"status?"}'
drover agents                  # every agent on the fleet, one state word each, most urgent first (blocked, failed, done, working)
drover agent send webapp-f8 "status?" --wait   # one send: inbox first, terminal otherwise; waits for its reply or its question
drover agent answer webapp-f8 1 --expect <hash>   # one key for the dialog it shows, only if that is still its screen
drover agent explain webapp-f8 # why it is in its state, who decided, how a send would travel (see Agents: one state, one send)
drover op features.list '{"titlePrefix":"needs-owner:","state":"in-progress"}'   # features alone, filtered on the host (no jq)
drover op features.upsert '{"fid":"feat-1","appendNotes":"step 2 done","addLinks":["#42"]}'   # adds to notes and links, no read first
drover op tmux.windows '{"host":"box-a","agentOnly":true,"compact":true}'   # agent windows only, small rows
drover op sessions.message '{"host":"devbox","id":"manager","text":"who is waiting on me?"}'   # the OpenClaw fleet manager; reply in the result
drover op launch.start '{"engine":"claude","mode":"tmux","profile":"claude-default","cwd":"~/code/webapp","prompt":"hi","name":"demo"}'
drover op launch.start '{"engine":"codex","mode":"tmux","profile":"codex-workspace","effort":"xhigh","cwd":"~/code/webapp","prompt":"hi"}'   # one session at that reasoning effort
drover op launch.start '{"engine":"cursor","mode":"tmux","profile":"cursor-default","cwd":"~/code/webapp","prompt":"hi","name":"demo"}'   # Cursor CLI, tmux only, billed to that host's Cursor login
drover op launch.start '{"engine":"antigravity","mode":"tmux","profile":"antigravity-default","cwd":"~/code/webapp","prompt":"hi","name":"demo"}'   # Antigravity CLI (agy), tmux only, billed to that host's Google AI plan
drover op launch.efforts       # effort levels launch.start accepts, per engine
drover import-survey ~/survey/state-survey
drover mcp                     # MCP server on stdio (Claude Code: mcp.base.json, Codex: config.toml, both wired by install.sh)
drover tui                     # the terminal UI: the manager first, the board, sessions, and the web UI's other views
drover manager popup           # float the manager over this tmux window (--independent: this window's own conversation)
drover manager keys --install  # prefix + g toggles the shared manager, prefix + G this window's own
```

The TUI, the popup and their keys: `tui/README.md`; the agent skill for the popup: `../skills/drover-manager/SKILL.md`.

`drover op` runs the op in its own process: reads are live (no cache), and a write is recorded in the truth file
the way the daemon records one, as actor `cli` unless the args name one. Every front logs a write's args with
secrets redacted at any depth (argv items, nested objects, text before it is trimmed).

install.sh links `drover` into `~/.local/bin`, installs the launchd agent
(`dev.drover.daemon`, always on) on Macs and `drover.service` on Linux boxes.
To reach it from a phone or watch, keep it on loopback and publish it on the tailnet over HTTPS:
`tailscale serve --bg --https=8446 http://127.0.0.1:7337` (any free port), then use
`https://<machine>.<tailnet>.ts.net:8446` in the clients. The watch app only allows plain http on the local
network, and the browser UI needs HTTPS for its service worker, so prefer this over binding the daemon to
the tailnet with `DROVER_BIND=100.x.y.z` in `~/.local/state/drover/env` (which also drops 127.0.0.1).

## Renamed from apx-web (shim still in the tree)

Drover was called apx-web (CLI `apxw`) until 2026-10-15. The compatibility shim was scheduled to go on 2026-11-15. That date has passed and, as of 2026-11-16, the shim is still what the code does. Do not treat the old name as removed, and do not delete the fallbacks until a change actually removes them.

- `apxw` is a symlink to `drover`. Invoked under that name it prints one deprecation line on stderr (`apxw is deprecated and will be removed on 2026-11-15; use drover`, `web/bin/drover`) and otherwise behaves the same. The help text still says the old name works until that date.
- Every `DROVER_<NAME>` variable falls back to the old `APXW_<NAME>` (`core/envvars.js`).
- The first `drover` command on a box moves `~/.local/state/apx-web`, `~/.cache/apx-web` and `~/.local/share/apx-web` (the search embedder) to their `drover` names
  and leaves a symlink at the old path (`core/paths.js`), so the browser keeps its token and an old daemon keeps working.
- The truth file moves from `claude/apx-events.jsonl` to `claude/drover-events.jsonl`: the first read copies it, and
  lines that boxes still on the old code append to the legacy file are imported by id (`core/events.js`
  `syncLegacyEvents`, which still runs). The legacy file is never written by Drover; it is removed from dotfiles
  together with the shim. A comment in `core/events.js` still says that import ends on 2026-11-15.
- Remote rpc over ssh runs `~/.local/bin/drover`, else `~/.local/bin/apxw`, so a box that has not synced still answers.
- The browser copies its `apxw.*` localStorage keys to `drover.*` once (`ui/legacy-storage.js`).
- MCP: server `drover`, tools `drover_*`, resources `drover://` (were `apx`, `apx_*`, `apx://`).

## How it talks to agents

One agent, one state word and one send sit on top of the adapters below ([Agents: one state, one send](#agents-one-state-one-send)).
This section is what each adapter does underneath.

- Claude Code: `~/.claude/sessions/<pid>.json` is the live registry; messages go
  into `/tmp/cc-socks/<pid>.sock` as `{"type":"auth",...}` then
  `{"type":"user","message":{...}}` (verified on 2.1.296). Replies are read from
  the session transcript JSONL. Headless sessions run `claude -p` with
  stream-json in both directions and are held open by the daemon.
  Two `claude` calls run in their own process group and, on timeout, kill the
  whole group with SIGKILL (`core/proc.js` `run`, `group: true`): `claude agents
  --json --all` (15 s, `core/claude.js` `listAgentsCli`) and the survey
  summarizer (`core/survey.js`, 180 s). `claude` reads its credentials through
  a `security` child. Killing only the `claude` pid leaves that child behind
  when `securityd` is wedged; on 2026-11-10 one orphan per 10 s poll filled a
  Mac's process table (`kern.maxproc`) and the host could not fork for hours.
  `group` is off by default. A detached child has no controlling terminal, so
  an `ssh` that still needs a passphrase could no longer ask for one.
  `runCapped` always kills the group, for the same reason: `docker compose` is
  a child of the docker CLI, and a shell's commands are its children.
  After one timed-out `claude agents`, `listAgentsCli` skips the CLI for a
  doubling pause, from 1 minute up to 15 minutes. The registry files still
  list sessions during the pause. A call that returns clears the pause, so
  the next timeout starts again at one minute. Any other error does not
  start a pause.
  The poll never touches the Claude login. `claude agents` runs with
  `CLAUDE_CODE_SIMPLE=1` (what `--bare` sets: no keychain or OAuth reads). Without
  it, an access token that is expired or within about five minutes of expiry
  makes the CLI start an OAuth refresh and exit after ~90 ms without waiting
  for the answer. Refresh tokens are single use, so a reply nobody saves can
  kill the machine's login, and every run leaks a `.oauth_refresh.lock.owner.tmp.*`
  file in the config dir. The listing is the same with it (checked on Claude
  Code 2.1.358). Callers also share one run: concurrent `sessions.list` calls
  use the same one, and its answer (an empty one after a failure too) is kept
  for a minute, so background sessions can show up a minute late. `fresh: true`
  on `sessions.list` runs it again. The sharing is per process: each `drover rpc`
  and the daemon keep their own.
- Codex: the daemon owns the one read-only `codex app-server` for the host.
  `drover rpc`, `drover op` and the MCP server read threads through it
  (`codex.threads`, `codex.thread` in `core/api.js` `preferDaemon`) and share
  its list cache. A local reader starts only when the daemon is unreachable or
  too old to know the op. A slow or failing daemon read is reported; it does
  not start a second reader. Listings are stale-while-revalidate
  (`core/codex.js`): under 30 seconds old, the list is reused; up to 10 minutes
  old, it returns at once while one refresh per key runs behind it; older than
  that, the caller waits. A failed refresh keeps the last good list and waits
  one TTL before the next try. `DROVER_CODEX_LIST_TTL_MS` (default 30000) and
  `DROVER_CODEX_LIST_MAX_STALE_MS` (default 600000) change those windows.
  Messages to a TUI thread go through `codex queue --thread`. Headless threads
  still run on the shared server the daemon holds.
  A session lookup by id (`sessionById`: `sessions.get`, `lastReply`, `transcript`)
  asks Codex's thread list last of the live backends, after Claude, the OpenClaw
  manager, Hermes and Antigravity, and gives it `DROVER_CODEX_LOOKUP_MS` (default
  5000) before treating it as empty; after a miss or a timeout it is skipped for
  15 seconds, so a hung `thread/list` costs an unknown id one short wait and an
  Antigravity or Hermes session none.
- OpenClaw manager (`core/openclaw.js`): on the host whose `~/.openclaw-manager/`
  holds an `openclaw.json`, one session `manager` (engine `openclaw`) is listed;
  `sessions.message` POSTs to the gateway's loopback `/v1/chat/completions` (streaming) with
  the token from `~/.openclaw-manager/.env` (never returned) and a stable
  `user: drover:<actor>` (`drover:<actor>:<thread>` for a `thread` other than main: its own
  conversation). The message is recorded in the WAL at once, the reply streams to SSE
  (`manager` events: start, delta, done, error) and is recorded as a `chat` event (with `error`
  when the delivery failed). `wait: false` returns before the reply. `sessions.transcript` for
  the manager is rebuilt from those events, so it survives restarts and is the same in every
  client; `openclaw.threads` lists the conversations.
  **Model and effort.** `openclaw.settings` shows, for one conversation (actor + thread), the DEFAULT model and
  effort, the EFFECTIVE ones the next message runs with, whether an override is active, and the model catalog
  (from the manager's own config: each model's allowed efforts, never an endpoint or key).
  `openclaw.settings.set` / `.reset` change either: scope `session` (default) overrides one conversation
  (the model rides the request as `x-openclaw-model`, the effort is the gateway session's thinking level through
  `sessions.patch`, re-applied before each message; the owner's clients share main, a named thread, an agent or
  another actor each have their own), scope `default` changes the manager's defaults (only the owner's clients: an
  agent is refused; from the CLI pass `"actor":"owner"`, which `drover op` takes only from a person at an interactive
  terminal) through `openclaw config set`, saved in
  `~/.openclaw-manager/drover-settings.json` so `drover manager setup` keeps them. Values are checked against the
  catalog and the model/effort pair before anything is written. In a composer: `/model`, `/effort` (`/think`,
  `/thinking`), `/settings` (`web/tui/README.md`); the Manager view has a Model and effort card.
  Installed and refreshed only by `drover manager setup --scope local|all` from `openclaw-manager/`
  (`core/openclaw-install.js`: pinned lockfile, one role with a scope per install, profiles as data, launchd
  or systemd, a manifest the console reads); see `openclaw-manager/README.md`.
- tmux: the raw terminal (`tmux.*`), for any window, agent or not. Agents are reached through `agents.send`, which uses
  this when an agent has no inbox, or when a slash command has to be typed. Text goes in through a tmux paste buffer with
  a dialog guard (never Enter into a selector unless `force`). Launches hand tmux an argv, never a shell string; an argument that
  ends in ";" is escaped (`core/tmux.js` tmuxArg), because tmux would otherwise
  read it as the end of the command and run the next argument as a tmux command.
  A new window is opened at `=session:` (`core/tmux.js` `newWindow`). The `=` names that session exactly, and the
  empty index is no window in it, so the window takes the next free index. A bare session name is a window first:
  tmux prefix-matches it against the current session's window names, so a session `work` once hit its window
  `work-notes` and the launch failed with "index 1 in use". Without `=`, another session can match the name too.
  `tmux.new` and a tmux `launch.start` return the target as `session:@id` (the window id), not `session:index`.
  With `renumber-windows` on, dropping a new session's placeholder, or any window closing later, renumbers the
  rest, and the index the launch had can name another window or none. The id stays this window until it closes.
  A command that exits with a code it was not expected to (`core/proc.js` `ProcError`), and a spawn failure, redacts
  argv and stderr before the message reaches an MCP caller, a remote relay, the WAL or a log. A tmux launch passes
  the agent's credential as `-e NAME=value`, and the message once returned that value in clear. Every `-e` value on
  that command is replaced, not only the credential. The error keeps the first 4096 characters of stderr and the
  message the first 500 of those, each cut on a word so a secret is not left in half.
  Window, pane and session lists split `-F` output on `<|>` (`core/tmux.js`
  `SEP`). tmux 3.4 (Ubuntu 24.04) escapes control characters in format output,
  so the old U+001F separator came back as the four characters `\037`, no line
  split, and every window lost its pane, pid and cwd. tmux 3.8 prints control
  characters raw, which is why a Mac on 3.8 never showed the bug. A field that
  itself contains `<|>` would still shift the split; session names, commands
  and paths do not.
  No request value can become an agent option either: the prompt follows `--`
  (`claude ... -- <prompt>`, `codex ... -- <prompt>`), a Claude resume id is bound
  as `--resume=<id>` (that option's value is optional, so a separate "-..." id would
  be read as the next flag), a Codex one goes after `resume --`, and a message to a
  Codex thread is `--message=<text>`.
  Other hosts: `ssh <alias> drover rpc`, newline JSON, no open ports.
- Op names are dot-separated words (`sessions.list`, `tmux.capture`):
  `core/daemon-client.js` `OP_NAME`, `/^[a-zA-Z]+(?:\.[a-zA-Z]+)*$/`.
  `callDaemon` and the browser client refuse anything else before a request is
  built. The error is flagged `badOp`, not unreachable, so the daemon is not
  forgotten and MCP does not re-run the call in-process. The resolved URL must
  also stay on the daemon origin with pathname `<base>api/op/<op>`. URL
  resolution treats `..`, `%2e%2e` and `\` as path segments, so an op such as
  `../pair/approve` would otherwise POST `/api/pair/approve` with the main
  token. That route is deliberately not an op: approving a pending pairing
  request hands the token to the client that asked. MCP `drover_op` passes
  model-chosen names through this check. Approving a device stays
  `drover pair approve <code>`.
- Rollouts (`core/remote.js`): a `drover rpc` started before its host pulled new code
  answers new ops with "unknown op". The daemon then retires it, so it finishes what it
  owes and gets EOF only after its last reply, and retries on a fresh one, at most once
  per 10 minutes per host. A retired child that hangs is killed after 150 s. A `drover rpc`
  whose checkout has moved, or whose settings files (`~/.config/drover/*.env`) or secrets file
  changed since it started, marks every reply `stale` (checked every minute,
  `DROVER_RPC_STALE_CHECK_MS`), and the caller retires it the same way. So a host setting added
  later, or a rotated key, reaches remote calls without restarting anything; the files are
  compared by time and size, never by content.
- Hermes Agent (`core/hermes.js`, checked against Hermes 2026.9.24): every Hermes surface is a client of one gateway
  per profile home (`HERMES_HOME`, default `~/.hermes`; named profiles under `profiles/<name>`), the only writer of
  `state.db`. Lists, transcripts and last replies are read-only reads of that database (a reset lineage or a compression
  chain is one conversation; rewound rows are left out; the policy rows' client environment is never read). Live state,
  turns and answers go to the gateway: one JSON line on its private control socket (`gateway.sock`, owner-only, as
  Hermes requires) gives the loopback WebSocket and a single-use ticket, then JSON-RPC (`session.active_list`,
  `session.resume` with `omit_messages`, `prompt.submit`, `approval.respond`, `clarify.respond`), one connection per
  operation. Any WebSocket traffic holds off the idle exit of a gateway Hermes started on its own, so a listing dials it
  only when a Hermes client is running, a turn is in flight (`session_admissions`), or the gateway is not
  `--idle-exit`; otherwise nothing is live and the database answers. A pending approval or question is the session's
  own dialog (`dialog`, `hash` = the prompt id, `keys`, `reported: true`), numbered as the Hermes TUI numbers it, and
  `sessions.answer` sends the choice; a message to a session waiting on a question answers it. A tmux launch runs
  `hermes chat --tui` with a unique title (`-c <name>-<tail> --create-if-missing`) and remembers its window
  (`hermes-panes.json` in the state dir); a headless session runs each turn as one `hermes chat --oneshot --format
  stream-json`, resuming the session the first reported. A one-shot never stops for an approval: Hermes'
  `approvals.single_query_mode` decides (`deny`, the default, refuses a dangerous command; `approve`, or the
  `hermes-yolo` profile, runs it). One that cannot go on without a person (exit 3) leaves its prompt to the gateway,
  and the headless entry waits with it. `hermes` on the PATH, or `DROVER_HERMES_BIN`;
  `hermes.status` says what Drover sees.
- Cursor CLI (`core/cursor.js`, `cursor-agent`): a tmux launch only. Headless is refused before anything starts
  (`cursor launches run in a tmux window only`). The binary is `cursor-agent` on the host's PATH, or
  `DROVER_CURSOR_BIN` (an absolute path must exist). A host without it is refused with nothing started; the
  install line in that error is `curl https://cursor.com/install -fsS | bash`. The window's argv is the binary,
  the profile's argv, `--model` when the launch names one, `--workspace` set to `cwd`, `--trust` unless the
  launch passed `trust: false` or the profile argv already contains `--trust`, then `--resume <id>` (which
  replaces the prompt) or `--` and the prompt so a prompt that starts with a dash stays a prompt. Shipped
  profiles are `cursor-default` (asks before it runs commands) and `cursor-yolo` (`--force`). It bills the
  Cursor login already on that host. Drover passes no API key. The shipped credential pool applies to
  Claude only, so a cursor launch inherits the daemon environment and no pool entry. On macOS the keychain
  that login reads must be unlocked in the session the window runs in. Whether the login is live is
  `cursor-agent status` on that host. There is no
  reasoning-effort flag: `effort` is refused, and a model's own bracket goes in the model name (`--model`
  `x[effort=high]`). Cursor records no folder trust in a file Drover writes. With trust left on, the launch
  result's `trust` is `{ engine: "cursor", skipped: "Cursor is trusted with --trust on its command line" }`.
  `trust: false` omits `--trust` and reports no `trust`. A Cursor window is
  not a `sessions.list` engine and `sessions.message` does not find it. Read and type with `tmux.capture` and
  `tmux.send`.
- Antigravity CLI (`core/antigravity.js`, `agy`): Google's CLI for personal Google AI plans (Free, Pro, Ultra), which
  replaced the Gemini CLI for them. A tmux launch only, like Cursor: headless is refused before anything starts
  (`antigravity launches run in a tmux window only`). The binary is `agy` on the host's PATH, or `DROVER_AGY_BIN` (an
  absolute path must exist); a host without it is refused with nothing started, and that error names the install
  (`curl -fsSL https://antigravity.google/cli/install.sh | bash`, or `brew install --cask antigravity-cli`). agy
  parses Go-style flags, so every value goes as `--flag=value`: the window's argv is the binary, the profile's argv,
  `--model=` and `--effort=` when the launch names them, then `--conversation=<id>` (which replaces the prompt) or
  `--prompt-interactive=<prompt>`, which keeps a prompt that starts with a dash a prompt. agy runs in the window's
  cwd. Shipped profiles are `antigravity-default` (its auto mode: edits and safe commands run without asking),
  `antigravity-plan` (`--mode=plan`) and `antigravity-yolo` (`--dangerously-skip-permissions`). It bills the Google
  login on that host, which agy keeps in the OS keyring; sign in once interactively with `agy`. `agy usage` there shows
  the plan's quota. Drover passes no API key and no credential-pool entry. A tmux launch first adds `cwd` to agy's
  `trustedWorkspaces` (see the folder trust table).
- Antigravity sessions (`core/antigravity.js`) are a `sessions.list` engine (engine `antigravity`), read from agy's own
  state. The app data dir is `$DROVER_ANTIGRAVITY_CLI_HOME`, else agy's own `$ANTIGRAVITY_CLI_HOME`, else
  `~/.gemini/antigravity-cli`. Conversations come from `conversation_summaries.db` (the `conversation_summaries` table;
  a subagent conversation, a non-empty `parent_conversation_id`, is not listed on its own). A conversation is **live**
  while its `presence/<id>.lock` is held under an OS lock — read in one bounded, coalesced pass: the kernel's own lock
  table on Linux (`/proc/locks`, a single read) or, elsewhere, parallel non-blocking `flock` probes under a deadline,
  never one process per file and never "the file is open" (an open fd is not a lock). The holder's pid is used to match
  the tmux window. A conversation is **busy** while its status is `CASCADE_RUN_STATUS_RUNNING` or `not_fully_idle` is set
  (a background command can still be running inside an otherwise idle turn), **idle** while live and not busy, and
  `stored` or `ended` once the process is gone. Its tmux window is the pane whose own process is that pid (agy started
  as the window's command, as `launch.start` does), or the pane that pid runs under as its terminal's foreground job
  while the pane shows agy (agy typed into the pane's shell, or started by a launcher), else a lone `agy` pane in its
  cwd. A stopped or background agy job, or an agy started under another program's pane (a coding agent's tool, a
  daemon started from tmux), is in no pane. Its
  transcript is `brain/<id>/.system_generated/logs/transcript.jsonl`, read as turns, or as messages/calls/full/raw like
  any other engine; `sessions.lastReply` reads it too. `sessions.message` pastes into the tmux pane the session's
  process runs in — a live session only, resolved by that process's pid to a pane id (the same two rules, so the pane's
  keystrokes reach that agy) so a focus change cannot redirect it,
  never by cwd — guarded so an on-screen dialog is not answered by accident; `sessions.answer` presses a key on the
  pane's dialog. Both say so cleanly when the session is not running or in no pane. Everything fails soft: a missing or locked database, an unknown schema or a
  missing presence dir lists nothing and never breaks the rest of the list. The binary is `agy` on the PATH, or
  `DROVER_AGY_BIN`.
- While a call is in flight, `drover rpc` writes a blank line every 30 s (`DROVER_RPC_BEAT_MS`); callers skip blank
  lines. It keeps an hour-long `files.wait` from looking idle, and when the write fails (the caller's ssh session is
  gone) the waits it left end at once instead of polling for nobody. Everything else in flight still runs to its end.

## Agents: one state, one send

Every surface used to show two things for one running agent: a session (an id, a transcript, an inbox) and a tmux
pane (a target, a screen, a paste), with two sets of status words and two sends that behaved differently. Now there
is one thing, the agent, with one state word and one send. The design and its reasons are in
[docs/specs/2026-12-20-one-agent.md](../docs/specs/2026-12-20-one-agent.md); this section is the reference.

The model is one pure file, `ui/agents.js`, shared by the daemon, the browser, the terminal UI and the MCP server. The
ops are `core/agents.js`; the CLI over them is `core/agent-cli.js`. `sessions.*` and `tmux.*` stay as the engine-level
and terminal-level ops the agent ops are built from, and every older client keeps working against them.

An agent is named by its id, an id prefix (4 or more characters), its name, or the tmux window or pane it runs in
(`work:3`, `work:@12`, `%40`): every agent op takes any of them as `id`. A host that holds the agent is found for you:
with no `host`, an agent that is not on this machine is reached on the one host whose board shows it (`routedTo`).

### The state word

| State | Glyph (ASCII) | Meaning |
|---|---|---|
| `blocked` | `◉` (`!`) | It needs its owner: a dialog, a question, a plan to approve, an approval |
| `error` | `✗` (`x`) | Its last turn failed |
| `done` | `✓` (`v`) | It finished and nobody has looked since |
| `working` | `●` (`*`) | A turn is running |
| `idle` | `○` (`o`) | At its prompt, nothing new to see |
| `unknown` | `·` (`.`) | Nothing says |
| `ended` | `▪` (`_`) | A session that no longer runs |

The same word and glyph on every surface; a group (a workspace, a host) shows the most urgent state of its agents, in
the order above. `native.board` and `fleet.summary` strips carry `state`, `stateSource`, `stateWhy`, `channels`, `pane`
and `project` beside the fields they had. The old `lane` follows from the state (blocked is `wait`, working is `work`,
the rest `idle`), so a client that only knows lanes shows what it always did.

### Who decides the state

Structured evidence first, the screen last (`ui/agents.js` `resolveState`). `stateSource` on a row says which row of
this table decided:

| Evidence | Says | `stateSource` |
|---|---|---|
| A prompt the engine holds (a Hermes approval), a bot's approval request | blocked | `engine` |
| The engine says what it waits for (a Claude Code session's own `waitingFor`, such as "permission prompt") | blocked | `engine` |
| A question or plan in the transcript nobody answered (`AskUserQuestion`, `ExitPlanMode` with no result) | blocked | `transcript` |
| The agent's own report (its hooks) | blocked, working, idle or error, while it is not older than the engine's last status change | `report` |
| A window option with no time (`@drover_state`, or another tool's `@ai_state`) | a hint only: the engine's status outranks it | `report` |
| The engine's status (busy, idle, active ...) | working, or at rest | `engine` |
| The pane | a dialog or a held message is a block whoever else saw it (`verified: true`); a reported block whose pane shows no dialog was answered; working or idle only when nothing above says | `screen` |

`agents.explain <id>` prints every row of that table for one agent, which one decided, and how a send would travel. It
is the first thing to read when a state looks wrong.

### The ops

All by the same `id`. Writes (marked) are recorded in the truth file with the caller as actor.

| Op | What it does | Key arguments | Result |
|---|---|---|---|
| `agents.list` | The fleet, most urgent first | `host`, `state` (comma list), `engine`, `project`, `q` (words), `limit`, `fresh`, `full` | `{ generatedAt, summary, counts, total, matched, agents[], hosts[{ name, up }], truncated? }`; a row has `id, name, host, engine, state, stateSource, kind, headline, project, tmux, pane, channels, ask, answer, keys, hash` |
| `agents.get` | One agent, read now | `id`, `read` (`true`, `auto`, `false`: whether its pane is read) | the row, plus `stateWhy`, `activity`, `cwd`, `ask { kind, text, options }`, `dialog`, `hash`, `keys` |
| `agents.send` (write) | One message, by the best channel (below) | `id`, `text`, `via` (`auto`, `inbox`, `pane`), `queue`, `force`, `key`, `waitFor`, `enter` | `{ ok, via: "inbox" \| "pane", agent, queued?, command?, fallback?, routedTo?, waited? }`; refused: `{ ok: false, refused: true, blocked: true, ask, keys, hash, hint }` |
| `agents.answer` (write) | One key for the dialog it shows | `id`, `key` (Enter, Escape, 1..9, y, n, Space, Tab, Up, Down), `expect` (the ask's `hash`) | `{ ok, agent }`; `{ ok: false, refused: true, reason }` when the screen is no longer the one `expect` names, or shows no dialog |
| `agents.keys` (write) | Raw keys to its terminal (Escape interrupts a turn) | `id`, `keys` (tmux key names) | `{ ok, agent }` |
| `agents.interrupt` (write) | Stop the turn it is running, only while it is working: through its engine where Drover reaches it, else Escape in its terminal (below) | `id`, `force` (whatever its state) | `{ ok, interrupted, via: "engine" \| "pane", how?, fallback?, agent }`; refused: `{ ok: false, refused: true, interrupted: false, reason, ask? }` |
| `agents.read` | What it last said, or what its terminal shows | `id`, `source` (`auto`, `chat`, `screen`), `limit` (its last turns), `lines`, `mark` | the row plus `source` and `reply { text, line, ts }`, `turns`, or `text` and `screen` |
| `agents.wait` | Until it is idle, done, blocked or failed | `id`, `until` (states, default `idle,done,blocked,error`), `since`, `timeoutSec` (default 60, at most 600) | `{ done, state, reply, replied?, ask?, keys?, hash?, waitedMs }`; at the timeout `done: false`, `timeoutSec`, `since`, `note?` |
| `agents.explain` | The evidence behind its state | `id` | `{ agent, decided { state, by, why }, evidence { engine, report, transcript, screen }, boardReadsItsScreen { yes, why }, reach { channels, aMessage, aCommand }, scrape }` |
| `agents.seen` (write) | Mark its finished turn looked at | `id` | `{ ok, id, marked }` |
| `agents.attach` | Where its terminal is | `id` | `{ ok, id, name, host, session, window, pane?, target }` |
| `agents.report` (write) | An agent says what it is doing | `state` (blocked, working, idle, error), `session` or `pane`, `event`, `message`, `agent` | `{ ok, report }` |
| `agents.release` (write) | Stop reporting for it | `session` or `pane` | `{ ok, removed }` |

`agents.wait` returns at once for a block, which a wait for a reply alone sat through until the timeout. `idle` and
`done` count only once the agent has said something after `since` (default: when the call began; pass `0` to take
whatever it last said, or the time a message was sent). `waitFor` on `agents.send` is the same wait in one call and
adds `waited`.

`agents.interrupt` stops a turn through the engine that runs it when there is a way this host reaches, and says which
(`via: "engine"`, `how` the call): a headless Claude session gets a stream-json `control_request` with subtype
`interrupt` on its stdin (`HeadlessClaude.interrupt`, as the Agent SDK sends it), a headless Codex thread or one this
host's app-server started gets `turn/interrupt`, a Hermes session its gateway's `session.interrupt` (headless ones
through `headless.interrupt`, which also takes a headless id directly), and a Claude Code session forced off a dialog
its hook holds as a request has that request denied with `interrupt`, which ends the turn, no key pressed. Everything
else that runs in tmux (an interactive Claude Code session, a Codex or Cursor TUI, a window Drover only knows as one)
gets Escape in its pane (`via: "pane"`). A request no hook holds any more is denied with its dialog's own key, checked
on the screen first (`via: "pane"`, `how: "keys"`); a dialog on screen that is not that request is refused as it is,
never pressed (Escape would deny the other one). An engine call that fails before anything reached or judged it (no
Hermes gateway running, no daemon here holding requests) falls back to Escape in the pane when there is one, with
`fallback { from: "engine", how, why }`; one that may have reached it is reported as the error, never followed by a
second stop.
An agent with neither (a Codex thread another process runs, outside tmux) is an error. Either way the turn is stopped
only while the agent is `working`: at its prompt Escape would clear what is typed there, and on a dialog it would
answer it (`agents.answer`'s to do); `force` stops it whatever its state. `drover agent interrupt` prints the path
taken. A host whose Drover predates `agents.interrupt` is sent Escape for a named terminal only (`legacy`).

### One send

`agents.send` runs one plan for every channel (`ui/agents.js` `sendPlan`):

| Case | What happens |
|---|---|
| A message | Through the inbox when the engine has one, else typed into its terminal. The inbox is a Claude Code session's messaging socket, a Codex thread, a Hermes gateway, a headless agent's stdin, a bot's inbox or the manager's gateway |
| A slash command (`/compact`) | Typed into its terminal, the only place a command runs; the result says `command`. `//x` sends the words `/x`. `via: "inbox"` sends it as words on purpose |
| A dialog on its screen (or a held message, an open request) | A message to an agent with an inbox is delivered there and waits, read once the dialog is answered: `{ ok: true, via: "inbox", queued: true, blocked: true, ask, keys, hash, answer, dialog }`. What would be typed over the dialog is refused, nothing delivered: `{ ok: false, refused: true, blocked: true, ask, keys, hash }` for a slash command, an agent with no inbox and `via: "pane"`; `force: true` types it anyway (Enter would answer the dialog). `queue: true` is accepted and changes nothing |
| The inbox cannot be written to | When nothing was written and its terminal shows the agent at its prompt, the message is typed there and `fallback` says so. Never when the caller asked for the inbox by name, and never into a pane that does not look like an agent |
| `key` | The same key within ten minutes is delivered once (`duplicate: true`): a retry after a timeout does not say it twice |
| A host that cannot be reached | The message waits in the mailbox, as `sessions.message` does ([Mailbox](#mailbox)); the result is `queued: true` with a `mailbox` id |
| A host that predates `agents.*` | The same act through `sessions.message`, `sessions.answer` or the `tmux.*` ops; the result carries `legacy`. A message there cannot say whether the agent was blocked (`legacy` says that too) |

`sessions.message` is unchanged: a slash command sent to a session's inbox still arrives as words, with a `warning`
(see [Messages that miss](#messages-that-miss)). `agents.send` is the op that types it into the terminal. Over MCP,
`drover_send` is `agents.send`, so a slash command now runs instead of arriving as words, and a message to a blocked
agent queues in its inbox as before but says so (`blocked`, with what it asks) instead of queueing unseen.

### When a pane is read

The board used to capture every agent pane on every pass and run regular expressions over the text. Now the pane is the
fallback and the check on a block, and `tmux.windows` reads it only when something has to be learned from it
(`ui/agents.js` `screenNeeded`). Each window row says what happened: `scrape: "read" | "memo" | "skip"`, and with the
default mode `scrapeWhy` names the reason.

| `scrapeWhy` | When | Read? |
|---|---|---|
| `verify` | Something structured says blocked (the engine, the transcript or a report). The pane gives the dialog's options and the hash an answer must match | read |
| `unknown` | The engine reports no status | read |
| `unreported` | A running turn that nothing reports on | read |
| `quiet` | A running turn that reports, whose transcript has not been written for 8 s: it may sit on a dialog no hook covers | read |
| `at-rest` | Not working. The screen is read once and remembered until the window's activity time moves (`tmux.readScreenOnce`) | `read`, then `memo` |
| none | A running turn that reports and writes its transcript: most of a busy fleet, and exactly the panes that redraw every second | `skip` |

A skipped window carries `screen: { state: "busy", inferred: true }`, so a client that only reads `screen.state` still
sees a running agent. `classify: "all"` on `tmux.windows` reads every agent pane as before; `classify: false` reads
none. A window's agent is read at its own pane, not the window's active one, and answered there (a split window has
more than one). `agents.explain` shows `scrape` totals (read, memo, skip) since the daemon started.

### Agents that report

An agent that can tell Drover its state does, and its pane is then read only as above. A report is one small file per
agent in `<state dir>/reports/` (`$DROVER_STATE`, default `~/.local/state/drover`), replaced on every change:

```
<session id>.json   {"v":1,"session":"<id>","state":"blocked","event":"permission","at":1766200000,"message":"Bash","pane":"%40","agent":"claude"}
pane-<n>.json       the same, for an agent that names no session: filed under its tmux pane (%<n>)
```

`state` is `blocked`, `working`, `idle` or `error`; `at` is epoch seconds or milliseconds; `message` is at most 200
characters; `source` (not written by the hook script) says how it got there (`hook`, `cli`, `op`). Nothing but a state
word, an event name, a tool name and a pane id is kept: no prompt, no command, no path. A report nobody replaced for
7 days is dropped and its file removed. `core/agent-reports.js` reads the directory (a file is parsed again only when
it changed). A report is trusted only while it is not older than the engine's last status change.

- **Claude Code**: the `drover-hooks` plugin ([integrations/claude-code/drover-hooks](../integrations/claude-code/drover-hooks/README.md))
  runs one POSIX shell script on nine hooks, async and never blocking a turn. `/plugin install drover-hooks`, or
  `drover integration install claude` to write the same hooks into a settings file (`--print` shows them,
  `uninstall claude` removes them, `status` says what is installed and how many agents report).
  `drover integration answers on` (per machine, off by default) makes a permission dialog or a question answerable by
  its id from any client: its hook hands it to the daemon through the daemon's own socket (`<state dir>/hook.sock`,
  mode 0600, which takes `POST /api/hook/claude` only and needs no token), `agents.answer {id, request, decision |
  answers}` answers it, and the dialog closes in the pane with no key typed; `requests.list` shows what is held. It
  fails open (no daemon, a daemon that goes quiet, no decision) and prints only a decision; the delegate hold applies.
  The rules are in the spec, docs/specs/2026-12-20-one-agent.md "Answers by request id".
  Every client draws such a request as a **request card** in place of the dialog's keys: an approval's tool, summary
  and detail with Allow and Deny (Deny may carry a note), a question's options (and, on the owner's own clients, an
  answer in their own words), answered by the request's id. The board strip and the waiting window answer in one tap
  only what they show whole (an approval of at most six lines, one question with options to pick); anything else has
  "Review and answer", which opens the drawer's card. A refusal (the delegate holds it, it was answered in the pane,
  it is gone) is shown on the card, which reads the board again. An agent with no request (answers off, an older
  daemon, another engine) keeps its key buttons as before.
- **Anything else**: `drover agent report --state blocked --message "wants to push"` from its own hook or notify
  program (inside tmux, `$TMUX_PANE` names the agent; outside, pass `--session <id>`), `drover agent release` when it
  exits. It writes the report file directly, so it works with no daemon. `drover integration help` prints the
  one-liners, including the Codex `notify` line for `~/.codex/config.toml`. The `agents.report` and `agents.release`
  ops do the same.
- **tmux**: the hooks also set the window option `@drover_state`, for a status line (`#{@drover_state}`). A window
  option with no time is a hint only: the engine's status outranks it.

### Seen marks

`done` is a turn that ended and has not been looked at. Looking marks it seen: `agents.read` (unless `mark: false`),
`agents.send`, `agents.answer` and `agents.attach`, `agents.seen` for a client that opens an agent, and having its
tmux window in front of an attached client. Marks are kept in `<state dir>/agents-seen.json` (`{ "<agent id>": <ms> }`),
per machine, not per client. `done` ages out after a day, and the first run on a machine counts everything before it as
seen.

### Compatibility

- Every new field on a strip is an addition; `lane` keeps its meaning.
- `tmux.windows` classifies by default as described above. A client that sets `classify: "all"` gets every agent pane
  read, as before.
- `sessions.answer` still answers by the session's window in its result; the key now goes to the session's own pane.
- A host whose Drover predates `agents.*` gets the same act through the older ops (`legacy` in the result); `agents.wait`
  there waits for a reply only and does not see a dialog.
- Codex, Hermes and Antigravity report nothing yet beyond their engine status; `drover agent report` is the hook for
  their notify programs.

## Mailbox

Some machines take no inbound ssh (a work laptop whose policy forbids Remote Login). A `sessions.message`
to one of them used to fail at the connection. When the failure is the connection itself, the sender keeps
the message and the call returns instead of throwing (`core/api.js` `messageOrQueue`, `core/mailbox.js`):

```json
{ "ok": false, "queued": true, "mailbox": "<mid>", "host": "macbook", "why": "macbook is not reachable from here (...); the message waits in this host's mailbox until macbook collects it (it must set DROVER_MAILBOX_PULL)" }
```

The truth file records the same send with `delivery.queued: true` and `delivery.via: "mailbox"`.

Queued only when `isUnreachable` matches: `drover rpc exited 255`, `drover rpc is not running`, or the
ssh write failed before the request was sent (`: write failed (`). A remote that answered, including
"session not found", and a call that timed out, are returned as they are. Queueing those could deliver
twice or hide a refusal. Messages to a Grok bot and to the OpenClaw manager are not queued; those paths
return the call's own result.

The unreachable host can still dial out. It sets `DROVER_MAILBOX_PULL` to every alias other hosts use for
it (`macbook,laptop`), comma-separated. Its daemon then asks each known fleet host (`mailbox.take`),
delivers each message with `sessions.message` on itself, and acks it (`mailbox.ack`) on the host that kept
it. The first pull is 15 seconds after start, then every `DROVER_MAILBOX_EVERY_MS` (default 60 seconds,
never under 10). Unset, the puller does not run. A host whose Drover has no `mailbox.take` ("unknown op")
is skipped quietly; any other take error is logged and that host is skipped for this pass.

`take` returns messages addressed to one of the names given, not yet acked, oldest first, at most 50, and
drops anything older than 7 days. `mailbox.status` has no age cutoff: a week-old row can still show in
`waiting` and will never be collected. `waiting` is `{ mid, to, id, ts }`. `delivered` is the last 20
closed messages, each with `ok` and `error`. `pull` is the names this host collects for.

A delivery is tried once. The puller writes every id it attempted to `mailbox-delivered.jsonl` in its state
dir, success or failure, and a later pull acks a repeat without delivering it again. A failed delivery shows
`ok: false` and the error (cut at 300 characters) on the sender's `mailbox.status`; it is not retried. An ack
that fails to reach the sender is logged. The puller still will not deliver that id again; the next pass
sends the same ack. The sender's box is `$DROVER_STATE/mailbox.jsonl` (append-only, mode 0600): one `msg`
line per queued message, one `ack` line when it is closed.

Ops, all local to the host that holds the box: `mailbox.take` `{ for: ["macbook"] }`, `mailbox.ack`
`{ acks: [{ mid, ok, error }] }`, `mailbox.status`. The puller is the caller. `drover op mailbox.status`
on the sender shows what is still waiting.

## Messages that miss

`sessions.message` (`drover_send`) failed 5 to 7% of the time, mostly on a session that was somewhere else or not
yet visible. Three things now say or settle what happened:

- **Another host.** A session not found on the host asked whose id, name or id prefix (4+ characters) the board's
  cached rows show live on another host fails with an error that names that host and session and says to resend
  with `host` (`elsewhere: [{ host, route, id, name, engine, status, seenAgoS }]`). Only the daemon's in-memory board
  is read: no ssh is opened to find it. A message forwarded to a host that does not have the session gets the same
  hint from the front.
- **A session that just started.** A pid file read half written was skipped, so a name or id prefix missed a session
  started seconds earlier until someone retried. When the registry read skipped a pid file written in the last 10 s,
  the lookup reads the registry once more (250 ms later) before it says not found. The daemon also no longer serves
  a cached "not found" for `sessions.get`: a cached `null` is read again.
- **A slash command.** Text that starts with `/` sent to a Claude Code session through its inbox arrives as a user
  message, not as a command (`/goal`, `/compact` and `/model` are read as words). It is still delivered; the result's
  `warning` says so, and that slash commands are typed into the pane with `tmux.send` (`drover_tmux_send`). That is
  still true of `sessions.message`. `agents.send` (`drover_send`, `drover agent send`) does it for you: it types a
  slash command into the agent's terminal, and `//x` sends the words `/x`.

## Handoff successors

A long-running Claude Code session can hand its work to a fresh one, which then hands off again: generation 3 of a
chain continues generation 2 under a new session id and a new name, and peers still hold the old ones.
`sessions.message` (`drover_send`) follows the chain when the session it is given is not live (not found, no
messaging socket, or its process ended), so a message to an earlier generation reaches the one that carries the work
now. It reads the handoff tool's own record of the chain (`core/lineage.js`), never a name:

```
<markers>/<session id>.json      {"gen": 3, "chain": "<name>", "dir": "<chain dir>"}, one per session in a chain
<chain dir>/chain.json           {"name": "<name>", ...}
<chain dir>/gen-NN/session.json  {"session_id", "name", "ssh_alias", "started_at", "first_response_at", ...}
```

`<markers>` is `DROVER_HANDOFF_CHAINS`, else `HANDOFF_CHAIN_STATE_DIR`, else `~/.claude/state/handoff-chain`. A
full session id is matched to that session's own chain. A name, or an id prefix of 8 hex digits or more, is looked up
in every chain, as the name a generation's record keeps or as the name an ended session is listed under now (a
session renamed after its handoff: its own marker finds its chain). It must name generations of one chain and no other
session Drover lists under it; a shorter prefix is never followed.

| The target | What happens |
|---|---|
| live (its process runs) | delivered to it, as before, even when a newer generation is live too |
| a name the chain record keeps for a generation that was renamed and still runs | fails as before, naming that session's id to send to; never sent on to its successor |
| not live, in no chain | fails as before (`session not found`, `no messaging socket`, `not alive`) |
| not live, in one chain whose newest started generation after it is live here | delivered there, through any number of handoffs; `resolvedFrom`, `resolvedTo` and `resolvedWhy` in the result and in the `message` event, whose `to` is the session that got it |
| not live, its chain's newest generation after it ended, has no messaging socket, or was started on another host | fails as before, and the error lists those generations (`candidates` on the error in process): an `elsewhere` one names the host to resend with |
| not live, and the newest generation of its chain | fails as before, saying nothing continues it |
| a name or id prefix found in more than one chain, or that also names a session in no chain | fails as before and lists each chain's later generations: nothing is sent, even when only one chain has a live successor |
| a marker or chain record that cannot be read (anything but absent: no permission, not JSON), or a generation directory whose record names no session | fails as before, saying so: a chain that could not be read might have named the target too |

A later generation whose launch never started (no `started_at`, never seen here) is passed over. A generation that
handed off but is still open (its window is kept while its jobs finish) is not a successor while a newer one is live.
A successor on another host is reported, not reached: Drover asks only this host's registry.

## Launch effort

`launch.start` (and `drover_launch`, and the Effort field in the Launch view) takes an
optional `effort`: the reasoning effort of that one session, set at launch so nobody
has to type `/effort` or `/model` inside it (in Claude Code those overwrite the global
default in `~/.claude/settings.json`; a launch flag does not).

| engine | passed as | levels |
|---|---|---|
| claude | `--effort <level>` (tmux and headless) | low, medium, high, xhigh, max |
| codex | `-c model_reasoning_effort="<level>"`; a headless thread gets the same key in thread/start `config` | low, medium, high, xhigh, max, ultra |
| cursor | refused. The CLI has no effort flag; a bracket belongs in `--model` (for example `x[effort=high]`) | none |
| antigravity | `--effort=<level>` (tmux) | low, medium, high, xhigh, max (agy 1.5.22 `--help`) |

- The lists live in `core/effort.js` and were checked against Claude Code 2.1.301
  (`claude --help`) and Codex 0.162.1 (`codex debug models`). Anything else is refused
  before anything starts, picks a credential or is recorded: Claude Code would only warn
  and fall back to its default, and Codex sends any string to the model.
- Codex per model: when the launch names a `model`, the level must be one that model
  lists in this host's `codex debug models` (Luna stops at max, gpt-5.5 at xhigh), or the
  launch is refused; Codex itself would send it anyway. Without a model (the profile or
  config picks it), for a model the catalog does not know, or when the catalog cannot be
  read, the engine list applies. The catalog is read only for such a launch, and cached
  for 10 minutes.
- Omitted, the launch is exactly what it was before (same argv, env, event, result).
  With a profile and a model the order is profile argv, model, effort, then resume and
  `--` with the prompt. Codex's `-c` wins over a `-p` profile's own effort. Resuming a Codex
  session with an effort takes the model from the profile or `model`, not from the thread.
- The launch event, the result and `headless.list` carry `effort` when one was set.
- Rollouts: a Drover from before efforts would ignore the field and start the agent at its
  default. `launch.efforts` is the probe: the daemon asks a remote host (retiring a peer
  that predates the host's update) and refuses with nothing started when the host is
  older; `drover_launch` asks its own daemon the same way; the Launch view disables the field
  for such a host. Restart a daemon onto the new code before launching with an effort there.

## Launch trust

Claude Code and Codex ask once per folder whether to trust it, before the session starts. Claude Code's dialog
("Accessing workspace: ... Is this a project you created or one you trust?") opens with "No, exit" focused, and
`--dangerously-skip-permissions` does not skip it, so on 2026-10-16 every worker `launch.start` opened in a fresh
worktree sat at it until someone sent Down and Enter. A tmux launch now records its `cwd` as trusted first, the way
accepting the dialog would (`core/trust.js`), and the agent starts at its prompt. `trust: false` (launch.start,
`drover_launch`) leaves the config alone. Headless launches skip it: `claude -p` never shows the dialog, and a
headless Codex thread runs on the app-server.

A Claude Code config that never finished first-run onboarding (a new host, a fresh `CLAUDE_CONFIG_DIR`) shows two
more screens before that dialog, a theme picker and a security notice, and on 2026-11-07 the first fan-out on a new
Linux host sat at them. A tmux Claude launch therefore also sets top-level `hasCompletedOnboarding: true`, the key
finishing onboarding writes (`onboardClaude`; in 2.1.319 that key alone skips both screens), under the same lock and
with the same rules as trust: nothing else changes, a file that does not parse is left as it is. The result and the
launch event carry `onboarding` only when it wrote something. `trust: false` skips this too.

A third screen appears when the agent's environment holds `ANTHROPIC_API_KEY` and Claude Code has no recorded answer for
that key: "Detected a custom API key in your environment. Do you want to use this API key?", with "No (recommended)"
focused (a launched implementer on hz-forge sat at it on 2026-11-07). A tmux Claude launch answers it ahead
(`answerClaudeApiKey`), the way the host already answers, by writing the key's last 20 characters to
`customApiKeyResponses.approved` or `.rejected` in the global config, exactly as Claude Code does. The key is the launch's
own `ANTHROPIC_API_KEY`, else the tmux server's global environment, else the daemon's. Policy: an approved key on the host
means approve (a rotated key); else a rejected key means reject (the host uses its subscription); on a host with no answers,
reject when it has a subscription login and approve otherwise. It never approves on a subscription host, because that would
move every session there to API billing. `apiKey: approve|reject|ask` (launch.start, `drover_launch`) overrides this; `ask`
leaves the dialog. The result and event carry `apiKey: { file, answer, changed, reason }` only when it wrote, and never the
key or any part of it.

| engine | written | key |
|---|---|---|
| claude | `projects[<key>].hasTrustDialogAccepted = true` in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`, or the legacy `.config.json` while in use) | the folder's real path (Claude Code keys its physical cwd: a symlinked cwd counts as its target), NFC; inside git the checkout root, and for a linked worktree its main checkout, plus the worktree's own root |
| codex | `[projects."<root>"]` with `trust_level = "trusted"` in `$CODEX_HOME/config.toml` (`~/.codex`) | the repository root, a worktree's main checkout, real path; outside git Codex does not ask, so nothing is written |
| cursor | nothing. `--trust` is added to the tmux argv unless `trust: false` or the profile argv already has it | Cursor keeps workspace trust where Drover does not write |
| antigravity | appended to `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json` (two-space JSON, mode 0600; the file and its folder are made when missing) | the folder as given and, for a symlinked one, its real path too: agy 1.5.22 matches its cwd exactly, so a trusted parent or git root does not cover a folder below it |

- Checked against Claude Code 2.1.308 (its bundle, then accepting the dialog in scratch folders: in a worktree it
  wrote the main checkout's key, and through a symlink the real path) and Codex 0.163.0 ("Trusting will apply to the
  repository root", the table it appended). Claude Code also trusts a folder when any folder from it up to its git
  root is trusted, and outside git any folder up to `/`. Drover writes the key the dialog writes; for a worktree
  also the worktree's own root, the key a release that keeps worktrees apart looks up. In 2.1.308 that is the last
  folder of the walk, so it trusts nothing more.
- Only `hasTrustDialogAccepted` changes: the rest of the file, the rest of each project's entry and the file's mode stay. The
  file is written to a temp file beside its real path and renamed over it (a symlinked config stays a link). A
  missing file is created 0600; an empty one starts from `{}`. A file that does not parse is never rewritten: the
  launch goes ahead, its `trust` says why nothing was written, and the daemon log says so too.
- Claude Code's writers hold `<the config path they use>.lock`, `~/.claude.json.lock` (proper-lockfile: a directory
  made with mkdir, abandoned after 10 s), and re-read under it. Claude Code hands proper-lockfile that `lockfilePath`,
  so a symlinked config is locked by its link's name, not its target's. Drover takes the same lock for the few
  milliseconds of its edit, so neither side drops the other's change, and the lock of the file behind it too
  (`<realpath>.lock`): two config paths that lead to one file (two `CLAUDE_CONFIG_DIR`s, say) queue on that one.
  The lock, the read and the replacement all follow that one file; a link to a missing file is left as it is. What
  is left: a writer that skips the lock (Claude Code when it cannot get it, older versions) can drop the key before
  the agent starts (the cost: the old dialog). Concurrent launches from Drover queue on those locks too, and on
  `<realpath of config.toml>.drover-lock` for Codex, so a fan-out keeps every entry. Codex itself keeps no lock, so a
  Codex write in the same few milliseconds drops one of the two changes (ours: the old prompt; theirs, say another
  folder's answer: it is asked again). Either way the file stays whole.
- The home folder is never written: Claude Code itself trusts it for one session only.
- A Codex table already there is only read, never edited: its decision is kept, `untrusted` included (any quoting
  of `trust_level`). A `config.toml` that names the root anywhere but the exact header Codex writes
  (`["projects"."<root>"]`, a `[projects]` entry, dotted keys, any other key), or holds `projects` as an inline
  table, is left alone, because a second definition of a table or key stops Codex.
- It runs where the launch runs: a launch on another host writes that host's files. A host on older Drover code
  ignores `trust`, starts the agent at the dialog as before, and its result has no `trust`.
- The launch result and its `launch` event carry `trust`: `{ engine, key, also, file, changed }`, or `{ engine, skipped }`.

## Credential routes

A pool entry works only on the endpoint it was issued for (one cloud partition, one provider account).
`profiles.json` `credentials.pool[]` may set `route` on an entry, and a Claude launch profile may set
`route` for the endpoint its settings authenticate on (`core/credpool.js`). A launch on a routed profile
then only gets entries on that route, or entries that name no route. That holds for `auto`, for an
explicit credential id, and for the headless failover that picks the next entry after a 429. An explicit
id on another route is refused before anything starts. An entry or a profile with no route matches
everything, which is how the pool behaved before routes existed.

A profile route may be read from the daemon environment, for a profile whose endpoint differs by host:
`$NAME`, or `${NAME:-default}` when the variable is unset. A `$NAME` with no default that is unset means
no route, so every entry fits. Anything else that starts with `$` is refused. A route is letters, digits,
`_` or `-`, at most 40 characters, the same shape as a credential id.

A route no entry serves (a subscription login, or a name nobody claimed) gets no pool credential at all.
The launch then inherits the daemon environment, the same as `credential: "none"`.

`credentials.status` returns `recommendationByRoute` (what `auto` would pick now for a launch on each
route) and `profileRoutes` (the route each Claude profile resolves to on this host). It still returns no
secret values. State (counters, the round-robin cursor, throttle history) stays in
`$DROVER_STATE/credentials.json`. Active handles are in memory and are lost on a daemon restart.

## Launch commands and host defaults

A Claude launch profile may set `command`, the program (and its leading arguments) to run instead of `claude`:
a wrapper that starts Claude Code itself, for example a launcher that points it at another endpoint and adds its
own `--settings`. Claude's argv follows it unchanged (profile `argv`, `--model`, `--effort`, `--resume=`,
`--name=`, then `--` and the prompt), in tmux windows and headless sessions alike, and the launch event, the
result and the launch view's preview show the real command. A leading `~` is the user's home. It must be a
non-empty array of non-empty strings; anything else, or a `command` on a Codex, Hermes, Cursor or Antigravity profile, is refused
before anything starts. A wrapper that reads options of its own should take `--` as "the rest is Claude's", and
the profile then ends its command with `--`, so Claude's own `--` before the prompt survives:

```json
{ "id": "claude-gateway", "label": "through the gateway launcher", "command": ["~/bin/gateway-claude", "--"],
  "argv": ["--dangerously-skip-permissions"], "env": {}, "route": "gateway" }
```

Give such a profile a `route` no pool entry serves when the wrapper brings its own credentials, so no pool value
is set in its environment (Credential routes).

One profiles file usually serves every host, but hosts want different defaults (a work box whose Claude goes
through a wrapper, a personal box that runs plain `claude`). `DROVER_CLAUDE_PROFILE` (likewise
`DROVER_CODEX_PROFILE`, `DROVER_HERMES_PROFILE`, `DROVER_CURSOR_PROFILE`, `DROVER_ANTIGRAVITY_PROFILE`), read from the daemon environment on every call, names this
host's default: that profile becomes the only one marked `default` in `launch.profiles`, the launch view and a
launch that names no profile. Set it in a host-local file under `~/.config/drover/` (for example `50-host.env`, next to a shared settings file): every drover process reads those, the daemon, `drover rpc` peers that remote launches go through, and MCP servers. An env file that only the daemon's service sources never reaches an rpc peer, so a launch dispatched from another host would keep the file default. A name the file does not
have is reported as `hostDefaultMissing` on that engine's section, and a launch that names no profile is refused
rather than silently falling back; a launch that names a profile is unaffected. The file on disk is never changed.

## Budget launch profile (subscriptions first)

The shipped default Claude profile, `claude-budget`, carries `"budget": "important"`: it is not launched as written. A
launch on it first runs `agent-budget pick --class important --engines claude,codex,cursor,antigravity --repo <cwd> --json` on the
host that starts the agent (`DROVER_AGENT_BUDGET_BIN`, default `~/.dotfiles/scripts/agent-budget`; 60 s at most) and
launches the route it picks: the owner's consumer subscriptions first (Claude, Codex, Cursor, Google AI through Antigravity), rotated by each one's
remaining limits, and Bedrock Mantle only as the last resort. A work repo (the launch's `cwd`) is Bedrock only; that
rule lives in `agent-budget`, not here. Hosts that name their own default with `DROVER_CLAUDE_PROFILE` never reach it.

| The check says | The launch |
|---|---|
| a Claude route (`claude-sub`, `claude-yub`, `claude-openrouter`) | Claude with that route's profile; `credential: auto` reaches the pool only for the Bedrock route, every other pick launches with `none`, so no Bedrock key is handed to a subscription launch |
| a Codex, Cursor or Antigravity route | that engine and the pick's profile, with the same prompt, cwd, name, mode and tmux session; `model`, `effort` and `apiKey` are Claude-only and are dropped, and the result says so (`budget.dropped`) |
| nothing fits (exit 3) | refused, nothing started, with the reason; it is never moved to Bedrock quietly |
| it failed (no script, error, timeout, unreadable or unusable answer) | the profile's `fallbackProfile` (a Claude profile without a budget), and `budget.reason` says why |

A request that names a profile other than the budget one (`profile: "claude-yub"` still launches Mantle), or a credential
id or `none`, is launched as asked and skips the check; naming `credential: auto` or nothing defers to it. A resumed
session, or one with a `done` text, stays on Claude, and a headless launch is never sent to Cursor or Antigravity (tmux only). The result
and the `launch` event carry `budget`: `{ class, route, engine, profile, reason, credential, engineSwitched?, dropped? }`, or
`{ class, check: "failed", reason, profile }`, or `{ class, skipped, profile }` when the request bypassed it. To use this in
your own profiles file, copy the `claude-budget` profile and name an existing profile as its `fallbackProfile`.

## Finding the session a launch named

A tmux launch's `name` is always the window name (`core/launch.js` `newWindow`). For an
interactive Claude launch that was given a name, it is also `--name=<name>` on the argv
(`core/claude.js` `interactiveArgv`, bound with `=`, the same way as `--resume=`). Claude
Code records that as the session name, which is what the registry stores and what
`sessions.message` matches. Without `--name`, Claude names the session after its cwd
(`<dir>-<suffix>`). Before 2026-11-07 the launch name reached only the window, so a
message to the name the launch returned failed with `session not found`.

`--name` is added only when the request named the session (`req.name`). A launch that
omits `name` still gets a generated window name (`claude-` plus a slice of the prompt,
or `claude-new`) and does not pass `--name`. Headless Claude does not take `--name`;
its argv uses `--session-id` (`headlessArgv`). Hermes keeps its own title
(`hermes.launchTitle`), not this flag.

`findSession` (`core/claude.js`), which a message uses, looks in this order:

| Match | Result |
| --- | --- |
| A running session whose id equals the query, whose name equals it, or whose id starts with it | That session. A running one wins over an ended session of the same name. |
| The same match among sessions that have ended | The newest (registry order is `startedAt` descending). |
| Else one running session whose registry `tmux` field is in a window of that exact name | That session. The field is `<tmux session>:@<window id>` or `<tmux session>:<index>`. |
| Two running sessions in windows of that name | No match. A message must not guess. An ended session is not found by its old window. |
| No tmux server (`listWindows` throws) | No match. The lookup does not fail the call. |

## Session lists

`sessions.list` (and `drover_sessions`) takes optional filters, applied on the host that holds the sessions, so only
what passes travels: `cwd` (that folder or inside it, on path boundaries; `~` is that host's home, a trailing slash
is ignored), `name` (substring, any case), `engine` (`claude`, `codex`, `hermes`, `antigravity`, `openclaw`, `grok`; comma-separated for
several; the filter matches the session's `engine` string, `core/session-filter.js`), `status` (one or several,
comma-separated, any case: `busy,waiting`), `live` (true or false), and `limit` (that many, the most recently active
first). A row whose status says it ended (`exited`, `stopped`, `dead`, `done`, `failed`, `error`, `crashed`, `killed`,
`ended` and the like, `ENDED_STATUSES`) is never live, whatever its engine reported: a headless agent is live until its
status says it ended, and `live: true` (with `compact` or not) never lists one that did. Add `compact` for what a
board reads (live sessions and dead Claude or headless ones, previews cut to 200 characters): a busy host's whole
list ran to about 300 KB, mostly Codex first prompts, and overflowed the context of the agent that asked. With any
filter the answer carries `matched`, the count before `limit`. A host on Drover code from before the filters
ignores them and answers without `matched`; `drover_sessions` then applies them itself and adds a `note` (except a
`~` cwd for another host, whose home it cannot know: pass it absolute). `status` and `live` are applied again by
`drover_sessions` over any answer, so a host on code from before them cannot leak an ended row either.

A Claude Code session whose registry says `busy` while it sits at its prompt (a turn that ended without the registry
being written again) is listed `idle` once both its registry status and its transcript have been still for an hour and
its pane shows an idle screen; `statusReconciled: { from: "busy", why }` says so (`core/claude.js`
`reconcileStaleBusy`). A busy screen (a long tool shows "esc to interrupt"), a dialog, or no pane to read leaves it
busy, marked `statusStale: true`. Each pane is read at most once a minute.

`tmux.windows` (and `drover_tmux_windows`) answered every window of every tmux session, with each agent pane's last
lines: 50 KB and more on a busy host. It takes `session` (exact, comma-separated), `name` (substring, any case),
`agentOnly` and `limit` (the most recently active first), applied on that host before any pane is captured, and
`compact`, which cuts each row to `target`, `session`, `index`, `windowId`, `name`, `cmd`, `cwd`, `activityTs`,
`agent`, `screen: { state }`, `aiGist`, `aiState` and a dialog with its `hash`, a held message or typed input when
there is one. The answer is a list either way; with none of them it is exactly what it was.

The screen of each agent pane is read only when something has to be learned from it, not on every call. A row says
`scrape: read | memo | skip` (and `scrapeWhy`), and a skipped one carries `screen: { state: "busy", inferred: true }`;
`classify: "all"` reads every agent pane, `classify: false` none ([When a pane is read](#when-a-pane-is-read)).

A window may carry a summary the session wrote on itself. `listWindows` (`core/tmux.js`) reads the tmux window options
`@ai_gist` (one line; a value that contains the `<|>` field separator is joined back together) and `@ai_state`
(whatever string is set). Absent options leave the fields off the row. `compact` keeps both and drops the pane tail.
On a work strip the headline is `aiGist` when the window has one, otherwise the last pane line. On a finished strip it
is the finished text, then the gist. A waiting strip still leads with the ask (`ui/lanes.js`). A native board strip
copies `aiGist` to 120 characters and `aiState` to 32 (`core/native.js`). When a host is down, `tmuxInventoryFallback`
(`core/cache.js`) reads the same summary from
`<dotfiles>/claude/tmux-tails-<host>/<session>__<index>.summary.txt` (`DROVER_DOTFILES`, default `~/.dotfiles`; `/` and
`:` in the session name become `_`): the first non-empty line that is not an `<!-- src:… -->` comment. If that line
ends with ` · ` and one of `working`, `waiting-on-input`, `error`, `done` or `idle`, the tail is `aiState` and the
rest is `aiGist`; any other line is `aiGist` alone. A live tmux option is not limited to those five words.

## Feature queries

Agents asked the whole truth-file state for one feature and filtered it with jq (`drover op events.state | jq
'.features[] | select(...)'`, 163 times in two weeks), and a whole state over MCP is tens of MB. `features.list`
(`drover_features_list`) answers `{ features, total, matched }` with only the features that pass: `fid` (exact,
comma-separated), `state` (comma-separated), `repo` (any case; `drover` also matches `owner/drover`), `titlePrefix`
(any case: `needs-owner:` finds the decisions waiting on the owner), `q` (every word found in the fid, title, repo,
notes or links), `limit` (newest update first) and `compact` (notes cut to 200 characters, `notesChars` the full
length). `features.get` (`drover_features_get`) reads one by fid, or by the one fid that starts with what is given;
none, or a prefix of several, is an error that names them. `events.state` takes the same filters: they narrow
`features` and add `featuresTotal` and `featuresMatched`, and without `keys` they mean `keys: ["features"]`. Without
any of them `events.state` answers exactly as before. A bad state or limit is an error, never an empty answer.

`features.upsert` (`drover_feature_upsert`) replaced the notes whenever it was given them, so adding a line meant
reading the feature first. `appendNotes` adds a line under the current notes (after `notes`, when one call gives
both); `addLinks` joins links like `links` does (links were always joined, never replaced). Both are new fields of
the feature event, so every older event folds exactly as it did.

## Stalled work

The board's wait lane (the agents whose state is `blocked`: a dialog or a held peer message on a screen, a question the
engine or the transcript holds, an agent's own report) also holds, for 20 minutes, a reply that ended on a question. Three other ways for work to wait on the owner showed no dialog at all, so nothing
flagged them: an instruction pasted into an agent's input box whose Enter never landed; a final reply that handed the
owner a decision ("Decision for you", "say go") in a session that then sat idle for days; a launched worker that died
(a lost credential, a reboot) with its task half done. `fleet.summary` now reports these per answering host as
`stalls`, judged from the board data the host already sends (`ui/stalls.js`, pure). It only reads: what to do about
an item stays with the owner, or with the agent reading the summary.

| kind | signal | default |
|---|---|---|
| `unsent-input` | a Claude Code input box (the 2.1.3xx box between two rules at the bottom, or the older `│ > │` box) holds plain text, not the faint predicted prompt or placeholder Claude Code draws there (`tmux.windows` reads the box again with escapes, `capture-pane -e`, only when it holds text); the agent is not working; its window has not changed since | 5 min |
| `owner-ask` | an idle Claude session's final reply ends on a question, or one of its last 8 lines hands over (opens with "Decision(s) for you", "Question(s) for you", "Needs you", "Waiting on you", or the owner's name, `DROVER_OWNER_NAME`, in place of "you"; or asks for a go in the imperative: "say go", "reply yes", "your call", "need your OK"). `text` is the asking line; a heading that ends in a colon brings its first item. "Needs you: none" and "you said go" are not asks | 10 min |
| `unfinished` | a session launched with `done` (below) that died, or has been idle since, and whose final reply's last 300 characters do not hold that text | 30 min |

Each item: `kind, host, id, sessionId, name, engine, tmux, since, minutes, text`, and `why` (owner-ask: question,
handoff or go), `done`, `ended`, `launchedAt` (unfinished). `fleet.summary({ stalls: { inputMinutes, askMinutes,
unfinishedMinutes } })` changes the thresholds for that call. An item counts for 3 days after it began (`since`);
past that the session is only left open, and nobody is waiting on an answer from it. `native.summary({ stalled: true })` lists them without
windows or paths, and `survey.run` items carry theirs.

- **The completion text.** `launch.start` takes `done`: the text the session's final reply holds when its work is
  finished (Claude only, not with `resume`, at most 200 characters). The launch event records it, and a tmux launch
  fixes the session id with `--session-id`, so the session is found again by id, alive or dead. The agent is not told
  the text: put it in the prompt ("end your final message with STATE: DONE"). A launch that a front forwards is
  matched through that front's record of it (the `op` event), once the host echoed `done` back; a host whose Drover
  predates `done` starts the session anyway, and the result says, in `doneIgnored`, that it is not tracked.
- **What the hosts send.** `tmux.windows` adds `input: { text }`; `sessions.list` with `compact` (the board's call)
  adds `reply: { ts, end, ask }` to a Claude session that is not working, read from its transcript tail once per
  change of the file. No new op travels between hosts: a host that answered "unknown op" would have its ssh peer
  restarted (`core/remote.js`). A host on older code sends neither field, and nothing is judged for it.
- **Not covered.** Codex: its `›` prompt has no frame that tells the live input from the scrollback, and its rollouts
  are not read for asks. A launched session is judged only on a final reply its host could read: one that exited
  cleanly (`/exit`, a parked session) is no longer listed, and one whose transcript is not found sends no reply. Hand-overs phrased any other way ("this part is still open on your side", "once you have
  decided") are missed on purpose: a few clear signals over a long list of phrases.

## Waiting on files

`files.wait` (`core/filewait.js`) blocks until a file, or the direct entries of a directory, are added, removed or
modified, then answers `{ changed: true, changes: [{ path, kind }], waitedMs, ts, exists }` (kind added, removed or
modified); after `timeoutSec` with nothing changed, `{ changed: false, waitedMs, ts, exists }`. It replaces a coordinator's
`sleep N; ssh host cat ...` loop, whose every tick woke the model (tokens, context, a prompt-cache miss) and which saw
changes a tick late.

```
drover op files.wait '{"host":"box-a","path":"~/runs/status","glob":"WS-*.md"}'
drover op files.wait '{"host":"box-a","path":"~/runs/status","glob":"WS-*.md","since":"<ts>","existed":true}'   # ts and exists of the last answer
```

- `path`: a file or a directory, absolute or `~/` (that host's home). A missing path is waited for until it
  appears. `glob` (a directory only) watches the entries whose names match `*`, `?`, `[abc]`, `[!abc]`.
- `timeoutSec` default 1800, 1 to 3600; `intervalMs` default 2000, 100 to 60000. The answer shows both as used.
- `since` and `existed`: the `ts` and `exists` of the previous answer, so a change made while the coordinator handled
  the last one is not lost. Anything modified after `since` counts at once (its mtime or ctime, so a file renamed in
  counts), and so does a directory whose own mtime moved: an entry was added or removed. That holds with a glob too,
  because a matching file deleted between two waits leaves only the directory's mtime behind; churn among entries
  the glob does not match can therefore wake it. A false wake costs one look, a missed one the whole timeout. A
  watched path that was there (`existed: true`) and is gone counts as `removed`, one that was not and is there as
  `added`. Same host clock: mtimes on a network mount come from the server.
- A stat poll (mtime, size, inode), not fs.watch: fs.watch misses changes on WSL (9p mounts such as `/mnt/c`),
  network mounts and some container bind mounts, and on Linux follows an inode, so a file replaced by an atomic save
  leaves it watching the old one. Metadata only, never content. At most 10,000 matching entries, counted before any
  is statted on every scan: a directory over it is refused, and one that grows past it ends the wait with that
  error. At most 500 changes listed (`more` counts the rest).
- Design: one read-only op whose wait lives in the process that asked (`drover op`, the daemon, or the `drover rpc`
  serving a remote caller); no daemon state, lock or new channel. A forwarded call gets `timeoutSec` plus a minute
  (`api.js` `hostTimeoutMs`); the rpc's blank-line heartbeat keeps the ssh link active and ends the wait when the
  caller is gone. A host on older code answers "runs Drover code from before files.wait".
- Over MCP (`drover_files_wait`, or `drover_op`) a call waits at most 110 s, since a tool call holds its session
  and the daemon call behind it gives up at 130 s. A long wait is `drover op files.wait` under Claude Code's
  background Bash, which tells the session when the command exits (`../skills/drover/SKILL.md`).
- One MCP reply carries at most 8 MB (`DROVER_MCP_MAX_REPLY_BYTES`). Claude Code disconnects a stdio server that
  writes 16 MB without a line break, and the session then has no `drover_*` tool until it restarts; a whole
  `events.state` is tens of MB on a busy fleet. A bigger answer is an error for that one call, naming its size and
  its largest top-level keys; `drover_state` / `events.state` take `keys` (`["features"]`) and the feature filters to
  ask for less, and `drover_features_list` answers features alone (see Feature queries).
- A fleet search over MCP (`drover_search_fleet`) asks for compact hits with 240-character snippets unless the call
  passes `compact: false` or its own `maxSnippetChars`: a third of fleet answers ran past 30 KB (see Search).

## Alerts, sounds and the browser

- The daemon detects transitions from its snapshot warmers (`core/notify.js`), which run every 15 s and at once
  when a Claude Code session's registry status or an agent's report changes state (`core/agent-watch.js`; a
  permission dialog reaches the board in under a second):
  a dialog or held peer message appearing ("needs a decision"), a session that
  stops on a question or an unanswered AskUserQuestion ("asked you a question"),
  busy to idle ("finished", with an excerpt of the reply), a session dying, a
  host going dark, launches, manager messages, a Grok bot asking for approval
  (kind `approval`, answered from the alert: Grok bots, Approvals), and what a plugin watches
  (a merge request watch, say, while a browser is open). Each lands in the WAL as a `notify` event and goes out as the
  `alerts` SSE event. Claude's Notification hook events are enriched with the
  same context before they are written. A front daemon pulls other hosts'
  alerts with `notify.recent` instead of detecting them twice.
- Settings are fleet-wide `settings` events (`settings.get/set/reset`,
  `notify.mute/unmute`, `notify.test`, `notify.send` for agents). The policy
  (categories, sounds, quiet hours, away rule, coalescing) is
  `ui/notify-policy.js`, shared by daemon and browser.
- Browser: one leader tab rings (Web Locks); sounds are synthesized with
  WebAudio; speech uses local voices only; the service worker (`ui/sw.js`)
  gives notifications Approve / Deny / Reply / Open and never touches `/api/`.
  Title, favicon and app badge show the waiting count.
- Composer: paste, drop or attach files (`uploads.put` writes them to
  `~/.cache/drover/uploads/<session>/` on the session's host, 20 MB cap, and the
  message names the paths); dictate with the Dictate button or by holding
  Option+Space (Alt+Space off a Mac; the composer's placeholder says which).
  Recognition is on-device when Chrome's language pack is installed; the cloud
  recognizer (which sends the audio to Google) is used only when the pack is
  missing and Settings, Dictation allows it. The line under the composer says
  what dictation will do: it names the engine while listening, and when
  dictation is off it says why and links to Settings. Errors say what to change
  (microphone refused, no microphone, cloud service unreachable), and a silence
  reports that nothing was heard. On a phone-width screen the Dictate button
  leads the composer's row.
- Read last reply (Settings, Spoken summaries, "Show Read last reply buttons";
  `speech.readReplies`, off by default): a button in a session's chat and on a
  zoomed Wall tile reads the session's last reply aloud, only when pressed,
  and becomes Stop while it speaks. It uses the alerts' own voice, rate, pitch
  and Local voices only setting (`ui/speech.js`), so a reply, which can hold
  private text, never reaches a network voice unless network voices were
  already allowed for alerts; with no allowed voice the button is disabled and
  says why, and without speech synthesis it is hidden. What is read is
  `ui/speakable.js`'s plain-words version of the Markdown: code blocks and
  tables become "Code block omitted." and "Table omitted.", links read as
  their text or "link", long paths as their file name, hashes as "an
  identifier", and HTML, SSML and embedded speech commands are removed (text
  from a Grok bot or an untrusted page is only ever words). A reply is cut at
  1,500 characters (about 250 words, a minute and a half), at a sentence end
  when one is near, and the voice says the rest is on screen; alerts stay at
  300. One voice speaks at a time and the newest wins: pressing the button
  replaces an alert being spoken, and an alert replaces a reply (its button
  comes back). Closing the drawer, opening another session or leaving the zoom
  stops a reply. The daemon must run this build to accept the new setting
  (`drover status` says when it needs a restart).
- Views: Settings, Files (editor over `files.*`, allowlisted to ~/.dotfiles,
  ~/.claude, ~/.codex, ~/code/*/CLAUDE.md and AGENTS.md, secrets refused),
  Manager (OpenClaw console: `openclaw.status/check/sweep/feed`, and the model and effort card: `openclaw.settings`). `w` opens the
  waiting board in Document Picture-in-Picture; `p` pops a drawer out; `?`
  lists every shortcut. Direct peers (Settings) let the browser call another
  daemon over a forwarded port or the tailnet instead of ssh rpc.

## The browser UI: seven workspaces

The web UI (`ui/`, vanilla ES modules) answers seven questions, one workspace each, with a row of sub-views under
the workspace tabs (`docs/specs/2026-11-21-cohesion-overhaul.md` is the contract every client follows). The table,
the aliases and plugin placement are one pure module, `ui/routes.js` (tests: `test/ui-routes.test.js`).

| Key | Workspace | Sub-views |
|---|---|---|
| 1 | Manager | the manager console |
| 2 | Agents | Lanes (the board) · List (sessions; the Survey button shows the survey below) · Windows (tmux; terminals open in a panel there or in the drawer's Terminal tab) · Wall · Space |
| 3 | Prompts | Mine · All |
| 4 | Work | Pulls · Features, then plugin views (merge requests) |
| 5 | Fleet | Hosts · Stacks · Launch |
| 6 | Find | Search · Memory · Skills · Events · Files |
| 7 | Settings | |

- **Addresses** are `#/<workspace>/<sub-view>[/params]` (`#/agents/windows/work%3A3`). Every old hash still works:
  `#/tmux`, `#/board`, `#/sessions/<id>`, `#/terminals/<id>`, `#/survey`, `#/launch/<prompt>`, `#/stacks/<host>` and
  the rest are replaced by their new address with their params kept (`routes.js` `ALIASES`, the spec's alias
  table). A workspace alone (`#/agents`) opens the sub-view last used there (kept in localStorage).
- **Keys**: `1`-`7` pick a workspace, `[` `]` (or `<` `>`, or Alt+← →) the previous or next sub-view; `/`, `g`,
  `,`, `?`, `w`, `m` and ⌘K as before. The palette lists every workspace and sub-view ("Agents › Wall"), finds them
  by their old names too ("tmux"), and `prompts <words>` opens Prompts searching for them.
- **Counts** on a sub-tab roll up to its workspace's tab: Agents shows who waits on you wherever you are; a
  sub-view's informational total (live sessions, dialogs on screen, events) stays on its own tab (`rollup: false`).
- **Plugin views** (`ui.views`) join the workspace their `workspace` field names (after the sub-view `after`
  names, when given), else the one their `after` belongs to (an older plugin's `after: 'prs'` puts it in Work),
  else Work. A sub-view's view module exposes `{ id, label, topics?, mount(root, ctx, params) }`; `mount` returns a
  controller (`{ destroy, search, params, sse, key, probe }`, all optional) or an unmount function.
- **One composer, one badge.** An agent's drawer has one composer (it sends through `agents.send`; there is no
  "to session" or "to pane" pick) and the tabs Chat, Terminal and Info, and every list shows the same state badge
  (glyph, colour and word).
- **One selected agent** across Lanes, List, Windows, Wall and Space, held by its board strip key, so `j`/`k` in
  Lanes then `]` to Wall keeps it. A view reads it through `ctx`: `ctx.board()` (the normalized strips Lanes renders),
  `ctx.onBoard(fn)` (after every board change; returns unsubscribe), `ctx.selected()`, `ctx.select(key)`,
  `ctx.onSelect(fn)`, `ctx.stripKey(strip)`; `ctx.open(target)` opens the drawer (and selects the strip it is). A
  selection carried in from another view is marked, never acted on: answering a dialog takes a click on the strip's
  own buttons, or the drawer.
- **Hover is information, click is action.** Rows, strips, tiles and tabs get a light highlight under the pointer
  (`--hover`, `--hover-line`, in both schemes) and the same look under keyboard focus; an element with a
  `data-peek` preview (a strip's last line, a prompt's text, a tile's last pane line) shows it in a quiet panel at
  the foot of the page while the pointer rests there or it has focus. Hover never selects. Motion (the hover fade,
  the waiting pulse) is off under `prefers-reduced-motion`.

### Prompts

Every prompt you typed into Claude Code, Codex or Hermes on any machine, verbatim and newest first, over
`prompts.list` on the front daemon (it fans out to every host). The search box is its `q` (every word must match;
the daemons search, debounced), the selects its `host`, `engine` and `label`; Mine is the daemon's default set
(typed, queued, sent through Drover, launch prompts), All adds `peer` messages between agents. Scrolling to the end
reads older pages with `before`. A click shows the whole prompt beside the list as plain text, with Copy (`y`), Open
session (when its session is on the board) and Launch with this prompt (`n`: Fleet › Launch with the prompt, its
folder and host filled in, `#/fleet/launch/<prompt>/<folder>/<host>`). New user turns and writes refresh the top at
most every 4 s. The status line is `prompts.status` (records, newest, each sink's last sync or error); Sync now runs
`prompts.sync`. A daemon without the ops says so.

### Wall

A grid of live tiles, one per agent, in the board's own order: waiting, then working, then idle, the newest first.
A tile is a header (lane dot, name, host, working directory, state and age) over what its pane says, in color,
bordered in its lane's color (waiting tiles pulse). Panes come from `tmux.captureMany`, one call per host per
refresh, only for the tiles on screen (IntersectionObserver), every 2 s (1 s zoomed), paused while the page is
hidden; the escapes are parsed by `ui/ansi.js` into spans, text only as textContent and colors only as validated
`#rrggbb` inline styles, on a terminal's dark ground in both schemes.

**A tile is what the agent said, not its status line.** The bottom rows of a Claude Code or Codex pane are always
the same furniture (the input box, the status line, the mode line, a notice), so the bottom of the pane is the one
part that says nothing. `ui/pane-content.js` (shared with the TUI) leaves those rows out, keeps what was typed and
not sent, drops tips, and joins the prose the agent wrapped at the pane's width back into lines, which then wrap
to the tile; a rule, a box or a table row keeps its shape and is clipped. A dialog is never cut, and a pane it does
not recognise (a shell) is shown whole. A tile shows its text from the top when it fits, else its end.

**Scopes.** Active (the default) is what waits, what works, and what went idle within a day; Live is waiting and
working; All is the board. A program's run with no pane (`claude -p`, the Agent SDK: it lives for seconds) is only
in All, and what waits on you is in every scope. The choice is kept in localStorage; `f` steps through them.

A tile with no pane (a headless session, one in a terminal outside tmux) shows its agent's last reply as Markdown
(`sessions.lastReply`, asked for the tiles on screen only: every 8 s while it works, every minute otherwise), else
its board tail. `sessions.lastReply` reads the transcript from the tail (`core/claude.js` `lastAssistantText`):
the last 384 KB, then four times further back, up to 8 MB, when that tail holds no assistant text (a working
session's last words can sit behind tool output and request records). A read never starts on a cut line.
Past 8 MB with no assistant text, the call returns nothing and the tile uses the board tail. A host whose daemon has no `tmux.captureMany` is read with `tmux.capture`, a few panes at a time,
without color. Click selects, a second click or `z` zooms the tile to the whole view, Enter or a double click opens
the drawer, Esc unzooms, arrows or `h j k l` move, `+` `-` (or the slider) set the density, 1x1 up to 6x5. Pure
halves: `ui/wall-model.js` and `ui/pane-content.js` (tests: `test/ui-wall.test.js`, `test/pane-content.test.js`).

## Asks: questions by text

An agent blocked on the owner asks with `drover_ask` (or `drover ask "Ship it?" --options yes,no`) instead of waiting
in chat. The **hub**, the daemon on the host `DROVER_ASK_HUB` names, texts the question by Telegram, iMessage or SMS
with a code (`K7`), reads the reply, and delivers it to the asking session through `sessions.message` (a handoff
chain's live successor included): `[Owner via telegram, verified] K7 → b (no)`. While a delegate is active the hub
holds a new ask for that delegate first (see [Delegates](#delegates)). Asks made on other hosts are recorded
there; the hub pulls them every 15 s from the fleet hosts of its own identity (`DROVER_ASK_HOSTS` to name them), so
an asking host never needs to reach the hub. Design, events and failure modes: [docs/ask.md](../docs/ask.md).

Set `DROVER_ASK_HUB` in a settings file every host reads, then, once the hub's daemon has run, `DROVER_ASK_HUB_KEY` in
the same file: the public key `drover ask status` prints on the hub, without which no other host takes the hub's
deliveries. Set each channel on the hub (secrets in `~/.env_secrets`, the rest in a settings file; `drover ask
status` names what is missing, `--probe` asks each provider):

- **Telegram**: a bot of your own from @BotFather (`DROVER_ASK_TELEGRAM_TOKEN`) and your numeric user id
  (`DROVER_ASK_TELEGRAM_CHAT`); open the bot and press Start once. The hub long-polls for replies (no inbound port),
  unless the bot gateway's public origin (`DROVER_BOTS_URL`) is on a port Telegram calls (443, 80, 88 or 8443): then
  it sets the webhook `<public origin>/hooks/telegram` itself, with a secret header (a Funnel on :10000 is not one;
  `DROVER_ASK_TELEGRAM_INBOUND=poll` or `webhook` decides). Options become buttons.
- **SMS** (Twilio): `DROVER_ASK_TWILIO_ACCOUNT_SID`, `DROVER_ASK_TWILIO_AUTH_TOKEN`, `DROVER_ASK_SMS_FROM` (a number in
  an approved US A2P 10DLC campaign), `DROVER_ASK_SMS_TO` (your phone). By default the hub reads your replies from the
  account's message log every 15 s, asking Twilio only for messages from your number to that one, with nothing to
  configure. `DROVER_ASK_SMS_INBOUND=webhook` takes them by webhook instead: point the number's incoming-message
  webhook at `<public origin>/hooks/twilio/sms` (POST); every request's `X-Twilio-Signature` is checked against that
  URL. Twilio signs webhooks with the auth token, so webhook mode trusts whoever holds it: keep the default where
  agents' environments carry the token (the hook is then not served).
- **iMessage** (a Mac): `DROVER_ASK_IMESSAGE_TO` (your handle) and the [imsg](https://github.com/steipete/imsg) CLI
  (`DROVER_ASK_IMSG`, default `/opt/homebrew/bin/imsg`), as the macOS user the daemon runs as. That user's Messages
  must be signed into an Apple ID that is not yours (a text to yourself raises no alert; the hub checks this at start
  and keeps the channel off); the daemon needs the Automation permission for Messages, and nothing else may run
  `imsg rpc` as that user. Only the one-to-one chat with your handle is read; no other chat is passed on or recorded.
  An ask with one question and options also goes out as a native Messages poll right after its text, when imsg can
  send one (`imsg launch`, the injected bridge); your vote answers it like a button. Without that, or with
  `DROVER_ASK_IMESSAGE_POLLS=off`, asks are text only, and a text reply always works either way.

Policy: channels in `DROVER_ASK_CHANNELS` order (default `telegram,imessage,sms`), quiet hours `DROVER_ASK_QUIET`
(default `22:00-08:00`, `off` for none) in `DROVER_ASK_TZ` (default `America/New_York`), at most `DROVER_ASK_RATE`
texts an hour (default 6); held asks go out together when they may. Urgent asks skip quiet hours, a pause and the
rate limit, and escalate to the next channel after `DROVER_ASK_ESCALATE_MINUTES` (5). Asks expire after
`DROVER_ASK_TTL_HOURS` (24) unless they say otherwise, with one reminder first. The owner can reply `status`,
`pause asks 2h`, `stop` (nothing until `resume`) and `resume`.

Pages: a Grok bot's `needs-owner` or `blocked` status and its urgent alert are also texted (by SMS unless
`DROVER_ASK_PAGE_CHANNELS` says otherwise) under the same quiet hours, pause and hourly limit, once per same status per
`DROVER_ASK_PAGE_COOLDOWN_MINUTES` (60), at most one text per bot per `DROVER_ASK_PAGE_GAP_MINUTES` (10); a later status
that needs nobody withdraws what has not gone out. `DROVER_ASK_PAGES=off` turns them off. See docs/ask.md, "Pages".
`ask.page` (on the hub) texts the owner a message of its own with up to four pictures or PDFs, by Telegram or
iMessage (SMS names the files instead); work-looking words go only with `DROVER_ASK_WORK_PAGES=on`. See docs/ask.md,
"Direct pages".

Only a reply its channel authenticated (the webhook's secret or signature, or the Messages database) and that comes
from the owner's own id counts as an answer; anything else is recorded as an untrusted `inbound` and never delivered
or acknowledged. `ask.get` returns the answer with its source, provider message id and sender. `events.append`
refuses `ask` events, and the hub's own calls to the asking host (`ask.deliver`, `ask.mark`) are served only with the
hub's signature: the hub signs them with a key that never leaves it, and every other host checks it against
`DROVER_ASK_HUB_KEY`, the public key `drover ask status` prints on the hub (no setting, no relayed answer; see
`docs/ask.md`, trust). Questions that look like work (`DROVER_WORK_CONTEXT`) and machines of the work identity are refused.

## Delegates

A delegate is another identity that may answer for the owner, under its own credential (`core/delegates.js`,
`core/delegate-items.js`). It is not the owner and not another agent holding the main token: the main token is 403 on
`/api/delegate/*`, and a delegate token reaches those routes and nothing else. Actions are recorded as `delegate`
events in the truth file, under the principal `delegate:<id>`. `DROVER_DELEGATES=off` (or `0`, `false`, `no`) turns
the whole feature off. Delegates act only on the ask hub; any other daemon answers 409.

One delegate holds new work. `holdFor` uses the first active delegate in `delegates.json` (the order `drover delegate
list` prints). Later ones do nothing until that one is suspended or revoked.

**Owner commands.** Adding, resuming and rotating give a delegate power, so they refuse unless stdin and stdout are a
terminal. Suspending and revoking do not.

```sh
drover delegate list
drover delegate add <id> [--label L] [--hold-minutes 10] [--urgent-hold-minutes 3]
drover delegate suspend <id|all> [reason]
drover delegate resume <id|all>
drover delegate revoke <id>
drover delegate rotate <id>
```

An id is lowercase letters, digits and dashes, starting with a letter, at most 31 characters. The token is written to
`<state>/delegates/<id>.token` (0600). The daemon stores only its SHA-256 in `<state>/delegates.json` (0600). The CLI
does not print the token. `rotate` replaces it; the old bearer stops working. `revoke` is permanent for that record
until `add` is used again.

From a verified ask channel the owner can text `<id> off`, `<id> on`, `delegates off` or `delegates on`. `off`
suspends and sends everything currently held. `undo` puts back the delegate's last policy change from the last 24
hours. A word that is not a real delegate id stays an answer to an ask (`b off` is not a command).

**What it is handed.** While that delegate is active, each new ask waits `holdMinutes` (default 10, urgent
`urgentHoldMinutes`, default 3; a policy may set 0–120 and 0–60) before it is texted. An escalation, a suspended or
revoked delegate, or the end of the hold sends it on as before. The same hold covers pages and the needs-you alerts
the hub sees: a session stopped on a question, a dialog, a permission prompt or a plan approval; a manager or bot
notice; a session that died. Categories are `needs-you`, `error`, `held` and `manager`. Finished turns, launches,
merge requests, host-resource alerts and `test` alerts are not handed over, and neither is an alert the delegate's
own action caused. Open notices live in `<state>/delegate-items.json`; closed ones older than a day are dropped
there (the truth file keeps the record). Sweep is every 30 seconds. If the pane's screen moved on, or the pane is
gone, the item closes without paging the owner.

**What the owner still sees.** With a delegate active, the owner's devices (native banners, the browser's alerts)
show only that delegate's escalations. The alert ring and the truth file keep everything.
`DROVER_DELEGATE_QUIET_DEVICES=off` restores every alert on the devices.

**How the delegate calls.** `drover delegate rpc <id>` reads one JSON object from stdin and calls the hub with that
delegate's token. It is the forced command of the delegate's ssh key, so the delegate never gets a shell that holds
the main token. Actions: `whoami`, `items`, `decisions` (`since`, default the last hour), `policy`, `policy-set`,
`pane`, `answer`, `key`, `reply`, `done`, `escalate`. The same routes are `GET` or `POST /api/delegate/<action>`
with `Authorization: Bearer <token>`.

| Action | What it does |
|---|---|
| `items` | Open asks (by code, such as `K7`), unsent pages, and notices (`dn_` plus 10 hex digits) |
| `answer` | An ask's text, or a notice (a key when the notice's `answer` is `keys`, otherwise a reply) |
| `key` / `reply` | A notice only. `key` is what the screen's option shows (`1`, `Enter`, `y`, `Escape`, …) |
| `done` | A notice or a page the delegate handled. The owner is not told. An ask needs `answer` or `escalate` |
| `escalate` | Send it to the owner now, with a reason. Raises a device alert |
| `pane` | Open a dialog the delegate can see on `{host, target}`, when the hub has not already made an item |
| `decisions` | One record per item since `since`: what came in, and whether it was answered, handled, escalated, refused or timed out |
| `policy` / `policy-set` | Read the rules, or change them |

A policy patch may set only `holdMinutes`, `urgentHoldMinutes`, `loosen` (`owner` or `delegate`), `destructive`
(`owner` or `delegate`) and `categories` (a subset of the four above). Unknown keys are refused. The delegate may
change policy only by citing `{channel, messageId}` of the owner's own verified message to it: an instruction item
under 30 minutes old, used once. Text inside a notice, from a bot, or from an agent does not count. The change is
texted to the owner (`Reply undo to put it back`) and kept in `policyHistory` (the last 50).

**What it may not press.** Rules are checked on the screen Drover captured, not on anything the delegate or the
session says (`dialogRule` in `core/delegate-items.js`). A key whose label loosens later prompts (`don't ask again`,
`always`, bypass, auto-accept, and the rest of `LOOSENS`) is refused unless `loosen` is `delegate`. A yes on a
screen that shows a destructive or shipping command (force-push, `reset --hard`, `rm -rf`, terraform apply or
destroy, a deploy script, a publish, and the rest of `DESTRUCTIVE`) is refused unless `destructive` is `delegate`.
No, cancel, reject and Escape are allowed. A refused answer goes to the owner at once. Text an agent or a bot wrote
is wrapped in an untrusted fence; strings shaped like Drover's own verified headers are defused inside it.

**What no one else may press.** While the delegate holds a notice for a dialog, and once that dialog went to the owner
(the delegate sent it on, or did not act in time) until its pane has shown it no more at two sweeps in a row (30 s
apart) or six hours pass, every caller but the owner's own clients and the delegate is refused on it (`answerBlock`):
a key (`agents.answer`, `sessions.answer`, `tmux.answer`), an answer by request id, raw keys (`agents.keys`,
`tmux.keys`, a forced `agents.interrupt`, also through the agent's engine, where the hold is found under its session)
and a forced paste (`tmux.send` with `force`) while a dialog shows. A prompt a Hermes session's gateway holds is drawn
in no pane: its hold is filed and found under the session, and a key on it is refused the same way. A message to a
Hermes session answers the question it waits on, so an agent's message to one whose prompt is held goes in as a turn of
its own instead (`prompt.submit`, queued behind the question; the result says `held`); the owner's still answers it.
A hold on a prompt a session reported (no pane) holds only while its host says the prompt is still asked (a request
until it is settled, a Hermes prompt while its gateway holds it), whether the delegate has it or sent it on; the sweep
then lets it go, and an interrupt of an agent with no pane is held only while the agent waits on a prompt. Only a
notice about a dialog holds (a dialog, a question, a held peer message, a session waiting on an answer), never one
about anything else. The hold is found under every spelling of the pane (by window index or id, with or without the
pane, the pane alone) and under the session: the one answered, or the one the registry places in the pane a key goes
to. A pane that cannot be read is held as if it showed the dialog. Sent on to the owner, it covers that dialog only:
what it is about (its command, file or call), its question and its options, drawn again at another width too; the
next Bash prompt on the pane asks the same question with the same options about another command, and is not held. When a session's pane cannot be found, an
agent's answer by request id is refused only while the delegate holds a dialog on a pane no session was tied to.
Over MCP a caller cannot name the owner's or the delegate's actor: the server writes those as itself, and every tool
that types into a pane or presses its keys carries it. The holds live on the hub, filed under the host of the pane each
is about. Before the hub sends any of these acts to another host it asks that host where the act would land and what
that pane shows now (`delegates.holdFacts`, read only), and applies its holds for that machine: the ones filed under
the alias it used, the names the host gives itself in its reply, or any name the fleet catalog ties to those (a hold
filed under `box-a` holds a key sent through `box-a-public`). A host is not asked while every hold is on a machine the
fleet's lists place elsewhere; a host that cannot say (Drover there predates the op) is refused while a hold may be on
it. A message the hub sends there that would answer a held Hermes question goes as a turn of its own (`turn`); a host
too old to say so gets the message as before. An agent that calls the daemon on the pane's own
host directly is not checked against the hub's holds.

The hold guards what agents do through Drover's tools; it is not a sandbox. A process running as the same account can
read the daemon's token file (mode 0600, the account's own) and act as the owner over HTTP, as it can type into tmux
itself, or run `drover rpc` (the ssh peer's entry point), which takes each op's arguments as given, an actor left out
being the owner.

**Limits.** Per delegate, sliding windows. Passing one refuses that call. Twenty refusals in an hour, or two
different limits passed within an hour, suspends the delegate until the owner resumes it.

| Class | Cap |
|---|---|
| `read` (`GET`, including `whoami`, `items`, `decisions`, `policy`) | 60 per minute |
| `answer` (every other POST, including a policy change) | 6 per minute, 30 per hour |
| `escalate` | 10 per minute, 30 per hour |
| `policy` | 3 per hour, on top of the answer cap |
| `refused` | 20 per hour, then suspended |

## Browser terminals

`terminals.open` (`core/terminals.js`) starts one ttyd per tmux target on
`127.0.0.1` and an ephemeral port, and returns `{ id, url }`. A second open of
the same target, while that ttyd is still running, returns the one already
open. `readOnly: true` omits ttyd's `-W`, so the session is view-only. In the
browser, Agents › Windows has a Terminals panel (where `#/terminals/<id>` lands)
and a Terminal button on each window row; both embed `url` in an iframe that can
pop out into its own tab. The drawer's Terminal button opens it in the drawer's
own Terminal tab when the window is on this machine, in a tab of its own
otherwise. All of them load ttyd's own page.

ttyd is started with `-O`. Its websocket then accepts only a request whose
`Origin` is that page. Browsers allow any site to open a websocket to
loopback, so a page other than the ttyd page could otherwise type into the
tmux session. An iframe or client that loads the url under a different origin
gets no socket. The daemon stops a terminal two hours after it was opened
(`lastSeen` is set at open and nothing refreshes it) and when `terminals.close`
is called. Closing the browser tab leaves the ttyd running until then. The
tmux window stays either way.

`terminals.list` reports `{ available, terminals }`. `available` is null when
ttyd is not installed, and the view says so; the drawer's Screen tab still
works. Terminals bind loopback on the daemon's machine, so the view works
only while the working host is local. The MCP tool is `drover_terminals`
(`list`, `open`, `close`).

## Vitals, resource alerts and placement

```
drover op host.vitals                                    # this machine: the daemon's last sample, or one now
drover op fleet.vitals                                   # every machine of this identity, offline ones as last seen
drover op fleet.place '{"class":"claude-session"}'       # where the next session should go, and why
drover op launch.start '{"host":"auto","engine":"claude","prompt":"hi"}'   # launch where fleet.place says
```

- `host.vitals` (`core/vitals.js`, Linux and macOS, no dependencies): load per core, CPU busy, memory available (the
  kernel's MemAvailable; on macOS the free, inactive, speculative and purgeable pages, lowered to
  `kern.memorystatus_level` when that is smaller, plus the kernel pressure level), Linux PSI memory stalls,
  swap used and swap pages per second in and out, every real volume (one `df` for the local ones and one per
  network or FUSE mount, each with its own timeout, so a hung remote leaves the rest measured), and each Claude Code
  and Codex session with its whole process tree (MCP servers, language servers, the builds it runs; a Codex started
  from a Claude Bash call is its own entry), named from the Claude registry. No command line leaves the module: argv
  can hold a whole prompt.
- The daemon samples its own machine every minute (`DROVER_VITALS_SECONDS`) and grades it: `checks` per metric at
  `ok`, `warn` or `crit`. A level has to hold for three samples before it is raised or cleared, rising raises a
  `resource` alert, a critical level that clears says so, easing is quiet, and a critical level that lasts is said
  again every six hours. Its state lives in the state dir (`vitals-state.json`), so a restart does not repeat old news;
  `vitals.json` is the last sample (a peer's `drover rpc` serves it without sampling), `vitals-history.jsonl` one
  line a minute, `vitals-alerts.jsonl` what was raised. Resource alerts go to the alert ring, not the truth file, and
  front daemons pull them with `notify.recent` like any other alert. `DROVER_VITALS=off` stops the monitor; `on`
  forces it on a host the catalog leaves off.
- The fleet catalog (`core/placement.js`): `DROVER_FLEET_CATALOG` (default `~/.config/drover/fleet.json`) plus every
  `*.json` in `DROVER_FLEET_DIR` (default `~/.config/drover/fleet.d`, where a tool that starts machines drops one
  entry each). Every host has an `identity`; this machine's comes from its own entry (found by `DF_MACHINE` in
  `~/.df-profile`, its hostname or an alias), else `DF_IDENTITY`. `fleet.vitals` and `fleet.place` only ever read
  hosts of that identity, so a personal fleet and a work fleet sharing one catalog never poll or place on each
  other's machines; a host named explicitly is refused unless it is one of them. A machine whose identity cannot be
  told (no entry of its own, no `DF_IDENTITY`) sees no other host of a catalog that names identities: it fails closed.
  Two entries for one name with different identities are never merged (the later one is reported and ignored).
  Without a catalog the monitor runs everywhere and the fleet is this machine plus the fleet hosts that answered the
  last probe.

  ```json
  { "hosts": [
      { "name": "box-a", "identity": "personal", "aliases": ["a"], "ssh": "box-a",
        "placement": { "classes": ["claude-session", "codex-session"], "weight": 0.6, "reserveMemGB": 3 },
        "monitor": { "enabled": true, "thresholds": { "memAvailableGB": { "warn": 4, "crit": 3 } },
                     "volumes": { "/data": { "diskUsedPct": { "warn": 80, "crit": 90 } } }, "ignore": ["/mnt/peer"] } } ],
    "placement": { "classes": { "gpu-job": { "needMemGB": 12, "needCores": 2 } } },
    "monitor": { "thresholds": { "diskUsedPct": { "warn": 85 } } } }
  ```

  Thresholds are `DEFAULT_THRESHOLDS` in `core/vitals.js`, then the catalog's, then the host's; each is
  `{ warn, crit }`, null turns a level off. `ignore` mounts are never measured. Swapping is graded on pages swapped
  out (`swapOutPerSec`); pages in plus out (`swapIoPerSec`) count only while memory is short (the `mem` check at
  `warn` or worse), so a host paging back in after a squeeze is reported, never raised.
- `fleet.place` judges every host with a `placement` policy: the workload's memory (`claude-session` 3.5 GB,
  `codex-session` 2, `heavy-build` 6 and 20 GB free disk, `macos-only` only on macOS) must leave the host's
  `reserveMemGB`; load must stay under `maxLoadPerCore` and `maxLoad`; macOS memory pressure under `maxPressure`
  (`normal`; `macos-only` may go at `warn`, never at `critical`), Linux stalls under `maxPsiSome60`; swap under
  `maxSwapPct`/`maxSwapGB`, pages swapped out under `maxSwapIoPerSec` (pages in plus out count against that cap only
  while memory is short, the same rule as the monitor, so a host paging back in is not refused); free disk on
  `diskPath` over `minFreeDiskGB`. Among the eligible, the most memory and CPU headroom times `weight` wins
  (a production box gets a weight under 1), with the
  caller's own machine winning a near tie. The answer names the host (`local`, or the ssh alias), the reason, and
  every candidate with why it was passed over. Outside the daemon the daemon answers, through its warm ssh peers.
  Placement answers in seconds with hosts offline (an offline burst host cost every call its whole ssh wait, 33 s):
  a host the last probe found down within 5 minutes is skipped in any process (the probe is persisted with the time it
  was taken), a host whose vitals failed is not asked again for 2 minutes (`PLACE_BACKOFF_MS`; its why says when it
  failed), and no host's vitals are waited on past 5 s (`PLACE_TIMEOUT_MS` 4 s, even when a slower `fleet.vitals` read
  of that host is in flight).
- `launch.start` with `host: "auto"` (`drover_launch` too) places, then launches there; nothing starts when no host is
  eligible. A chosen host that never accepts the ssh connection is excluded and the launch placed once more.
- `resource` is an alert category of its own in the browser's settings (sound `fall` by default).
- A host guard's reading, macOS swap headroom, the launch gate and the stall watchdog: see "Host guard, launch gate and
  a daemon that hangs" below.

## Host guard, launch gate and a daemon that hangs

All of this is off until it is configured, and none of it knows what writes the files or runs the command: any external
tool that honours the two contracts below is a "host guard". Everything fails open: a guard that is missing, stale or
broken never stops work.

**Guard state file** (`DROVER_GUARD_STATE`, `core/guard.js`). A JSON file the guard keeps current:

```json
{ "epoch": 1767000000, "level": "tight", "why": "swap headroom 3 GB", "observe": false,
  "sig": { "headroom_mb": 3072, "runway_s": 420 } }
```

`epoch` is seconds since 1970; `level` is `calm`, `tight`, `storm` or `cliff`, mildest first; `why` is a sentence for
people; `observe` says the guard only watches; `sig` carries the numbers behind the level, all optional. A file missing,
unparseable, with no known level, or whose `epoch` is more than 30 seconds old counts as no guard.

- `host.vitals` and the daemon's sample carry `guard: { level, why, observe, headroomMB, runwayS, ageS }` while the
  reading is fresh, and the `guard` check grades it (`tight` is `warn`, `storm` and `cliff` are `crit`, `calm` is `ok`),
  observe-only or not: it is what the guard saw.
- While the guard reads `storm` or `cliff` the sample skips the `ps ... args=` listing and the session registry: reading
  every process's argv pages each one's memory back in, which is the last thing a machine that is paging needs (a
  daemon swapped out that way stopped answering for minutes). The previous agents list is reported instead, each entry
  marked `stale: true`. The next `calm` or `tight` tick samples processes again. The history line gains `guard` and
  `swapHeadroomMB`.
- **macOS swap headroom.** macOS swap has no size to cap: it grows into free disk until the volume is full, and then the
  kernel cannot grow it and kills processes. `swap.headroomMB` is what is left to grow into: the free space on the swap
  volume (which shares its APFS container with the data volume, so the data volume's `df` figure) plus swap made and not
  in use. The `swapHeadroomGB` threshold grades it, `below`, on macOS only, off by default:

  ```json
  { "hosts": [ { "name": "mac-a", "identity": "personal",
      "monitor": { "enabled": true, "thresholds": { "swapHeadroomGB": { "warn": 30, "crit": 15 } } },
      "placement": { "maxGuardLevel": "storm", "minSwapHeadroomGB": 20 } } ] }
  ```

  `swapUsedGB` still works for a catalog that sets it; on macOS the size of swap alone says little.
- **Placement.** The host policy key `maxGuardLevel` (`calm`, `tight` or `storm`; null, the default, ignores the guard)
  is the worst fresh reading a host may be at to take work, and a class may carry its own: `heavy-build` has
  `maxGuardLevel: "calm"` by default. The stricter of the two wins, and a host over it is passed over with the reason
  `host guard <level>: <why>`. `minSwapHeadroomGB` (macOS, null by default) is the least `swap.headroomMB` a host may
  have. A host whose guard reads `tight` scores half.

**Launch gate** (`DROVER_LAUNCH_GATE`, `core/launch-gate.js`). An admission command asked before this machine starts an
agent: an absolute path to an executable, optionally followed by fixed arguments separated by spaces (split on
whitespace, never a shell). Drover runs `<gate...> <class>` with the placement class (`claude-session`, `codex-session`,
`hermes-session`, `heavy-build`, ...) last, gives it 5 seconds, and reads the first line of its stdout:

| Answer | Meaning |
|---|---|
| `go` | start it here |
| `wait <seconds> <reason...>` | ask again after that long |
| `elsewhere <host-or-dash> <reason...>` | start it on another machine (the host is a hint; `-` for none) |
| `hold <reason...>` | not now (exit non-zero, typically 75) |

An unset gate, a missing or unrunnable executable, a timeout, or an answer that is none of these is `go`, with one line
on stderr. It runs for every launch that starts on this machine (`drover op launch.start`, the MCP `drover_launch`
tool, the HTTP op, a peer's rpc, and the local leg of `host: "auto"`), before anything else happens in the launch.

- `wait` sleeps the shorter of what was asked and what is left of the budget, then asks again. The budget is
  `DROVER_LAUNCH_GATE_MAX_WAIT` seconds per launch (default 90); with it spent a launch that is still told to wait goes
  ahead.
- `elsewhere`, and `hold` while another machine is eligible, call `fleet.place` for the same class with this machine
  excluded (the same identity scoping as `host: "auto"`) and start the launch there; that machine starts it with
  `force`, so two guarded machines cannot hand a launch back and forth. With no eligible machine `elsewhere` is
  refused at once and `hold` keeps asking and looking every 10 seconds until the budget is spent, then refuses with
  `nothing was started: host guard says <reason>; no other eligible host (<placement reason>)`.
- The result carries `gate: { decision, reason, movedTo, waitedS }` (and `failedOpen` with why, when the gate itself
  failed). `force: true` on `launch.start` skips the gate (`gate: { decision: "skipped" }`). A remote launch is given
  two minutes by the caller, so a budget near that leaves no room for the launch itself.

**Notifications sent while no daemon was up.** `drover op notify.send` with no daemon running (a shell, an MCP call,
a peer's rpc) notifies in its own process, so no ring ever held the alert and nothing showed it. That process now
marks the `notify` event it appends `offline: true`. When a daemon starts it replays those events, oldest first,
into its ring and its listeners (SSE, so browsers and native clients see them), without appending a second event to
the truth file: only those newer than the newest alert the previous daemon's ring held (`notify-ring.json`), at most 24
hours old, and not already remembered (by id, and by key as live alerts are). A second restart replays nothing twice.

**Stall watchdog** (`DROVER_STALL_EXIT_SECONDS`, `core/stall-watchdog.js`). launchd and systemd restart a daemon that
exits, not one that hangs. The daemon's main thread bumps a counter in shared memory every second and a worker thread
watches it; when it has not moved for `DROVER_STALL_EXIT_SECONDS` (default 180; `0` turns the watchdog off) the worker
writes one line to stderr and kills the process with `SIGKILL`, so the supervisor starts a fresh daemon. (The worker
cannot use `process.exit()`: in a worker thread that ends the worker and leaves the hung main thread running. A hung main
thread could not run a graceful handler anyway.) Time the machine spent asleep is not a stall: when the wall clock runs
ahead of the monotonic one by more than 5 seconds the count restarts. The worker and its timers are unref'd.

## Search

Every host's daemon indexes what was said in its Claude Code sessions (with subagents),
Codex rollouts, truth-file notes, messages and survey items, memory notes, documents (Codex memories and their
dotfiles snapshots, dotfiles specs and docs), and reflection items, and searches it by meaning and by exact words
(`core/search/`). What agents ran (shell commands, files
written or edited, URLs fetched) is indexed for words only (role `command`, no vectors); tool output is not
indexed, and `drover grep` searches the raw transcripts for it. Memory homes and documents keep to the host's
identity. Vectors come from EmbeddingGemma 2 through a local `llama-server` the daemon starts on loopback;
nothing leaves the machine.

```
drover embed setup [--from HOST]      # once per host: build llama-server, install the model (no sudo)
drover search why does the breaker trip
drover search '!4469' --here
drover grep turbo.json --roles tool_result   # raw transcripts on every machine, tool output included
drover grep 'breaker timeout' --tmux          # only agents running in a tmux pane now, each hit naming its pane
drover embed status
```

Ops: `search.semantic` (one host), `search.fleet` (every reachable host of this machine's fleet, merged, with
`coverage.notCovered` naming the hosts it could not see; with a fleet catalog only this identity's machines are asked
or reported, as for `fleet.vitals`, and a named host the catalog gives another identity is refused), `search.grep` / `search.grepFleet` (ripgrep over the raw transcripts),
`search.status`, `search.reindex`, `search.embed` (1–64 local EmbeddingGemma 2 vectors sharing the daemon's warm server); MCP tools `drover_search_*`. `maxSnippetChars` (40 to 4000, default 320) sets
each hit's snippet length on `search.semantic` and `search.fleet`, and `compact` (on `search.fleet`) cuts each hit to
what opens it (score, kind, host and hosts, sessionId, title, project, cwd, role, ts, snippet, ref, path, and id,
status or restore when it has them), dropping the ranking legs, the text hash and per-copy provenance; both are
applied after the merge, so hits from hosts on older code and from remote sources are bounded too. Over MCP a fleet
search asks for both (240 characters, compact) unless told otherwise. UI: the Search view (`g`, or
`search <words>` in Cmd+K). The index is read and written on a worker thread of the daemon, so a scan of a large
index never holds the event loop that serves every other op (`DROVER_SEARCH_WORKER=off` runs it on the main thread,
as before). In `~/.local/state/drover/env`: `DROVER_SEARCH=off` turns indexing off on a host;
`DROVER_SEARCH_DAYS=N` limits it; `DROVER_SEARCH_KINDS=claude,subagent` indexes only those kinds (an archive
host); `DROVER_SEARCH_DOCS` replaces the document patterns (`|`-separated, `off` for none).

`drover grep` (`search.grep`, `search.grepFleet`) reads Claude Code, Codex and Antigravity CLI (agy) transcripts,
including the rollouts Codex 0.17x compresses in place (`rollout-*.jsonl.zst`, read through ripgrep's `--search-zip`
where `zstd` is installed), one ripgrep per transcript root at once. A hit whose agent runs on its host right now
carries `live` (`engine`, `status`, `name`, `tmux` as `session:@window.%pane`, `pid`, `via`), and the CLI prints
`● running` with the pane instead of a resume command; a hit without it comes from a session that has ended, even when
its words still show in a pane's scrollback or in another session's transcript. Running means: a Claude Code session
whose registry process is alive (`via: registry`; background agents only `claude agents` knows are left out, that
listing can take 15 s), an agy conversation holding its presence lock (`lock`), or a Codex TUI in a tmux pane, tied to
its thread by the `resume <id>` on its command line (`args`) or else by the newest thread Codex's state database has
for the pane's directory (`cwd`, a guess). `live: true` (`--live`) reads only those agents' transcripts and `tmux: true`
(`--tmux`) only those in a pane; the answer's `scope` says which was applied and `liveAgents` how many agents it
covered (`core/search/live.js`). A host on Drover from before these answers with no `scope`: `search.grepFleet` leaves
its hits out and names it in `notes`, since they would pass for running agents' hits.

The local embedder is one loopback `llama-server` started with `--parallel 2` (`core/search/embed.js`). A
backfill request on Linux sends a single input, so the second slot stays free for `search.semantic` or
`search.embed` while that request is already in flight. macOS batches 16. `DROVER_EMBED_BATCH` replaces either
default and is capped at 64. Indexer calls are background: they wait until every interactive embed in this
process has returned, and they do not cancel a request `llama-server` has already accepted. On a CPU host, a
batch above 1 occupies both slots for the length of that backfill request.

A hub can index other machines' transcripts too. `DROVER_SEARCH_ARCHIVE` names directories (`|`-separated, `~`
expanded) laid out as `<dir>/<host>/claude-projects/` (a copy of that machine's `~/.claude/projects`) and
`<dir>/<host>/codex-sessions/` (its `~/.codex/sessions`), the shape a nightly push from every machine leaves on one
box. Files may be zstd-compressed in place (`<name>.jsonl.zst`, read whole, since an archived session no longer
changes); when a session is there both ways, the plain copy is the newer one and the only one read. Each chunk keeps
`<host>` as the machine that wrote it (a hit's `provenance.host`), so a fleet search that reaches the hub finds the
sessions of machines that are down or gone, and a copy also found on its live machine folds into one hit. A tenant
search (`repoIdentity`) admits only the answering host's own files, never an archived copy.

OpenClaw agents (kind `openclaw`) keep their sessions in SQLite, not in files
(`<state>/agents/<agent>/agent/openclaw-agent.sqlite`, table `transcript_events`). Each session window is indexed as
its own source, read from the event it stopped at: user and assistant text, compaction summaries, and each tool call
as a keyword-only command line. Tool output and `NO_REPLY`/`HEARTBEAT_OK` replies are left out. Which state dirs are
read is an allowlist, never a discovery: this host's own fleet manager (`DROVER_SEARCH_OPENCLAW_MANAGER=off` leaves
it out) and each directory `DROVER_SEARCH_OPENCLAW` names (`|`-separated, `label=dir` sets the hit's project prefix,
`~` expanded). Set it in a host-local settings file (`~/.config/drover/<name>.env`), not in
`~/.local/state/drover/env`: the daemon indexes, but `--host` reads (`drover transcript openclaw:<window> --host H`)
are answered by an ssh peer process that reads only the settings dir, and without the allowlist it opens no
allowlisted window. A `|`-separated value in `~/.local/state/drover/env` (`DROVER_SEARCH_DOCS`, `DROVER_SEARCH_ARCHIVE`)
must be quoted (`'a|b'`): the daemon's unit sources that file with a shell, where an unquoted `|` is a pipe and the
setting never reaches the daemon. An entry must be an absolute path to a state dir, meaning one holding `agents/` directly: a glob, a
relative path or a directory of tenants is refused and reported in `search.status` (`indexer.openclaw.rejected`). Name
each state dir. On a host that runs OpenClaw for other people, the ones not named are never opened. No symlink
below a named dir is followed (`agents/`, an agent's directory, its `agent/` directory, the store, its `-wal` or
`-shm`), so an agent with a shell in a named dir cannot point a store at a tenant that was not named. Stores are opened
read-only and read in short statements, so the running gateway is never held up. A read also leaves the state dir
as it found it, for a tool that archives or compares the tree byte for byte while the gateway is stopped: a store with no
`-wal`, `-shm` or `-journal` beside it (nothing has it open) is opened immutable and nothing is created, where a plain
read-only open of a WAL database creates both sidecars; and `DROVER_OPENCLAW_LOCK=<path>` names a file or directory
that tool holds an exclusive `flock` on for its whole transaction. Every read holds it shared (needs `flock(1)`, never
waits) from open to close and skips the store while it is held. The tool waits for a read in flight and readers do not
wait on each other. A store whose lock is held, or whose guard cannot run, is retried on the next pass like any other store
that cannot be listed. A store that cannot be listed (busy,
unreadable, an unknown schema) keeps what was indexed and is retried on the next pass. A hit's `sessionId` is
`openclaw:<window>`, which `drover transcript` and `drover_session_transcript` open on that host. Its project is
`<label>/<agent>` and it has no checkout, so a tenant search never admits it. Neither the Grok bots' `drover_search`
nor a native tenant's asks for this kind. A bot that asks for it, or for a kind search does not know (which would
search every kind), is refused, and a hit of a kind it may not see is dropped on the way out.

Grok bots run in VMs Drover cannot reach, so their side of the conversation is what they send through the gateway:
replies (`chat`), notes, approvals and `status` check-ins (state, task and summary). All of these are truth-file
events and so are searchable as kind `wal`. Text a bot wrote keeps its `[untrusted: grok:<name>]` mark in the snippet.

Both keyword queries keep `chunks_fts` as the outer table with `CROSS JOIN` (`core/search/query.js`). A
plain `JOIN` plus a kind filter let SQLite 3.51 (what `node:sqlite` shipped) walk `chunks_kind_hash` and
run `MATCH` once per chunk of that kind. A reflections-only search then took minutes and held the daemon
(2026-11-22). Keep the full-text table outermost in both keyword legs.

Where a plugin serves it (`search.remote` in `core/plugins.js`), search kind `brain` adds the Badland brain's
entries, fetched at query time and never indexed (`core/search/remote.js`). Only a front asks it, and only for a
call that says `remote: true`: the MCP server, `drover search`, `drover op` and the web UI add it, so a search a host
gets over rpc, or one from a client older than the work guard, searches the index alone. The front is the process
that answers the search; it asks once per query, beside its own index search or the fleet fan-out, within
`DROVER_SEARCH_REMOTE_TIMEOUT_MS` (default 5000), and the index searches it sends on say `remote: false`. The two rank with different embeddings whose scores
do not compare, so the lists are fused by rank: a hit at 0-based position p of its own list scores 1/(61+p),
which becomes its `score` (`sourceScore` keeps its own). A brain hit has `host: "brain"`, `slug`, `namespace`,
`tier`, `author` and `role` (its brain kind); `remote.brain` is `{ included: true, hits, ms }` or `{ included: false,
reason }`, and a slow or failing brain leaves the index's answer as it was. `kinds: ["brain"]` searches no index;
kinds without `brain` skip it. Work never reaches the brain: nothing is sent from a machine whose dotfiles identity is
work (`DF_IDENTITY` in the environment or `~/.df-profile`), or for a query, `project`, `repoIdentity`, host named or
caller's working directory (`callerCwd`, set by the MCP server and the CLI and dropped before any host sees the
search) that matches `DROVER_WORK_CONTEXT`. That is the operator's pattern for what is work: a regular expression,
matched case-insensitively and written without slashes, set like any other setting in a `~/.config/drover/*.env`
file. It fails closed: while it is unset or does not compile, a front asks no remote source at all (`remote.brain`
says why), and `DROVER_WORK_CONTEXT=none` is the explicit way to say that nothing is work. `DROVER_SEARCH_BRAIN=off`
turns the brain leg off on a host.

Reflections come from the reflections CLI (`reflections export`), not a file: each pass reads what
changed in the last day, and once per UTC day everything, so derived `stale` statuses refresh. One
chunk per item (title, body, tags and its `#id`, so two items with the same words stay two hits);
status, kind and repo sit beside it, so closing an item never re-embeds it. The chunk also keeps the `host` that
added the item and its exported `checkout` (tenant search is authorized on them; the CLI's `cwd` is never used, see
Native tenants). Hits carry `id`, `status` and `repo`; filter with `kinds: ["reflection"]`, `status`,
and `role` (the item's kind). The export keeps to the host's identity (`DF_IDENTITY`, from the environment or `~/.df-profile`, when there is one). A missing
or failing CLI is logged and skipped.

## Prompts

Every prompt typed into Claude Code or Codex on a machine, verbatim with secrets redacted, kept in an append-only
spool on that machine and, when a prompts config names them, in git (`core/prompts.js`, `core/prompt-sinks.js`; spec
`docs/specs/2026-11-21-cohesion-overhaul.md`, "Prompts: the spool").

```
drover prompts                        # the newest 50 of yours, on every reachable machine
drover prompts flaky test --since 7d  # words (all must match) and a time span
drover prompts --all --host box-a     # peer and sdk turns too, one machine
drover prompts status                 # this machine's spool, last scan and sinks
drover prompts sync                   # scan now, then push every sink
```

What is collected: the daemon reads what each transcript gained since its last pass (byte offsets per file in
`$STATE/prompts-offsets.json`, a pass every minute, `DROVER_PROMPTS_EVERY_MS`), from `~/.claude/projects/<slug>/*.jsonl`
and `~/.codex/sessions/**/rollout-*.jsonl`. The first pass reads all history, a file at a time, yielding often. A user
turn's words are what search keeps (`search/extract.js` `userText`, `tidy`, `codexLine`): reminders stripped, a peer
envelope unwrapped, secrets redacted. Each record says where it came from in `via`: `typed`, `queued` (typed while a turn
ran), `peer` (another session's `<cross-session-message>`, with `from`), `drover` (a person sent it through Drover: relayed
by Drover, or text a `message` event in the truth file sent to that host within 5 minutes, `tmux.send` or a Codex turn,
or a tmux launch's first prompt), `manager` (a person's message to the fleet manager on this host, from the truth file's
`message` events to it: engine `openclaw`, session `manager`, `thread` when not main), `agent` (the same as `drover` or
`manager`, sent by an agent), `headless` (a headless launch's first prompt) and `sdk` (`claude -p`, the Agent SDK,
`codex exec`, that no launch started). Records sent through Drover carry `actor`: a person is no actor, one of the
owner's clients (`owner`, `web`, `tui`, the apps and extensions) or `cli`; `mcp`, the manager, a Grok bot and an
automation's own name are agents.

Whose it is: reading a record adds `mine` and `marked`. A mark decides first: `prompts.mark { ids, mine }` (`drover prompts
mark ID... --mine | --not-mine | --clear`, the TUI's `m`, the web's Mine / Not mine button) appends a `prompt-mark`
event to the truth file, so dotsync takes it to every host; the newest mark of an id wins, and `mine: null` takes it
back. Without a mark, `typed`, `queued`, `drover` and `manager` are mine, the rest are not, and a `via` the code does not
know is mine: when in doubt, it is yours. A `drover` record collected before actors were kept is matched against the
truth file again when read. `prompts.list` sends its own host's marks along to every host, so a mark counts at once
everywhere, and classifies and filters again what a host on older code returns. `who` picks the list: `mine` (the
default), `manager`, `agents` (`peer`, `agent`), `programs` (`headless`, `sdk`), `not-mine` and `all` (everything).

What is skipped: subagent transcripts and Codex subagent threads, sessions in a temp working directory and sessions
whose first prompt is a generator's (`search/indexer.js` `skipReason`, with its `DROVER_SEARCH_SKIP_PROMPTS`), tool
results, compaction summaries, Claude Code bookkeeping (`<command-name>` and the like), background-task notices,
scheduled and other turns Claude Code starts itself, and skill text. Hermes sessions are not collected yet.

Where it is stored: `$STATE/prompts/<YYYY-MM-DD>.jsonl` (mode 0600; the day of the prompt's own time, in UTC), one JSON
line per prompt, only ever appended:

```json
{"v":1,"id":"p_3f9a1c0d2b7e4a61","ts":"2026-11-21T22:03:11.000Z","host":"box-a","engine":"claude",
 "session":"5c1e...","cwd":"~/code/app","project":"app","label":"work","via":"typed","text":"verbatim prompt"}
```

`id` is `p_` and 16 hex of sha1(host, engine, session, the line's uuid or time, text), so a transcript read twice, or
two copies of one, give one record. `label` is the first rule of the config that matches (a `cwd` glob, then a
`remote` regular expression over the git remotes of the cwd's repository, read from its config, never by running git),
else the machine's `DF_IDENTITY`, else `default`.

The config, `~/.config/drover/prompts.json` (`DROVER_PROMPTS_CONFIG` moves it; none means the local spool only), is per
machine:

```json
{
  "rules": [{ "cwd": "~/code/work-*", "label": "work" }, { "remote": "github\\.com[:/]me/", "label": "personal" }],
  "sinks": [
    { "name": "personal", "labels": ["personal", "default"], "type": "git",
      "remote": "git@forge.example:me/dotfiles.git", "branch": "drover-prompts", "dir": "prompts" },
    { "name": "sealed", "labels": ["*"], "type": "command", "argv": ["sync-tool", "push", "--append", "prompts", "{file}"] }
  ],
  "syncEveryMinutes": 30
}
```

A `git` sink keeps its own clone in `$STATE/prompt-sinks/<name>` on its branch (made as an orphan when the remote has
none) and writes `<dir>/<host>/<day>.jsonl`, appending only records that file does not hold, commits that host's
directory alone ("prompts: <host> +N"), pulls with rebase and pushes; never a force push. Each host writes only its own
files, so hosts sharing a remote never conflict. A commit a hook refused leaves the new lines in the clone.
The next sync does not append those ids again; it stages the host directory and commits whatever the staged
diff still carries, so the message's `+N` counts lines in that commit. `add` and `commit` are allowed 10
minutes: the owner's git hooks scan the staged diff, and a first sync can stage the whole history. Locks a
dead run left in this clone (`index.lock`, `HEAD.lock`, `config.lock`, `shallow.lock`, `packed-refs.lock`)
are removed at the start of the next sync. Only this daemon writes the clone, and one sink never syncs
twice at once. Records are redacted again on the way into a sink, with the rules in force then, so a record
collected before a rule existed does not leave as it was. A PEM private key goes out as one
`[redacted private key]`, the `BEGIN` and `END` lines included. GitLab tokens beside `glpat-` are redacted
the same way: `gldt-`, `glft-`, `glrt-`, `glptt-`, `glsoat-`, `glcbt-`, `glimt-`, `glagent-` and `gloas-`,
each with at least 16 more characters (deploy, feed, runner, pipeline trigger, SCIM, CI build, incoming
mail, agent, OAuth secret). The clone is also a read source: `prompts.list` shows a host that did
not answer from it, as of its last pull. A `command` sink runs its argv (no shell) once per day that gained records,
`{file}` replaced by a file of just those records (`{dayfile}`: the sink's whole copy of that day, `{day}`, `{host}`).
An argument `{dayfiles}` instead runs it once per sync with every changed day's copy as separate arguments (a backfill
of months is one run; an encrypted sync tool that pushes per run then pushes once).
A sink's `skipVia` (a list of vias) keeps those records out of it: `["sdk"]` leaves program runs (`claude -p`, the Agent
SDK, `codex exec`) in the local spool only, which on a busy host are nineteen of every twenty bytes. A sink moves past
a record only once it reached it; a failing sink retries after 1 minute, then 2, 4, up to 6 hours
(`prompts.sync` tries at once). Sinks sync every `syncEveryMinutes` (default 30) and on `prompts.sync`.

Ops: `prompts.list` (front-only, the fan-out: `q`, `host`/`hosts`, `who`, `engine`, `label`, `via` (a list, or `all`;
alone it replaces `who`, for clients from before it), `since`,
`until` (ISO, epoch ms or a span such as `7d`), `session` (prefix), `cwd` (or under it), `limit` (200, at most 2000),
`before` (an id: the next page) -> `{ prompts: [record + route, source?], more, perHost: [{ host, ok, count, error?,
source? }], coverage, total? }`), `prompts.local` (one host's spool, what the fan-out asks each host; also `id`, and
`beforeTs`, `marks`), `prompts.status`, `prompts.sync` (a write), `prompts.mark` (a write: `id` or `ids`, `mine` true,
false or null). MCP: `drover_prompts_list`, `drover_prompts_local`, `drover_prompts_status`, `drover_prompts_sync`,
`drover_prompts_mark`. In `~/.local/state/drover/env`: `DROVER_PROMPTS=off` turns collection
off on a host (it is off under `node --test` unless a test sets `DROVER_PROMPTS=on`).

## Plugins

What only one fleet needs (an integration with a private forge or deploy pipeline, a personal memory service, hosts
that are not ssh aliases) lives outside this repository as a plugin, so Drover itself stays generic and the private
part stays private. A plugin is a directory with a `plugin.js` whose default export describes it; every process that
runs ops (`serve`, `rpc`, `op`, `mcp`, `search`, `grep`, `stacks`, `tui`) loads the same plugins at start.

- Which: `DROVER_PLUGINS`, plugin directories separated by `:` (a leading `~/` is your home); unset, every directory
  in `~/.config/drover/plugins/`, in name order.
- What a plugin can add (every field optional; the full list and shapes are in `core/plugins.js`): ops and front-only
  ops with their MCP descriptions and schemas (so they become `drover_*` tools), cache and invalidation rules, truth-file
  event types with validators, lines for the MCP server's instructions, a host provider (hosts such as `space:<name>`
  that are reached some other way than ssh: listing, rpc argv, exec, docker stacks), the `preserved` search kind and
  remote search sources asked at query time (the `brain` kind), daemon
  start and stop hooks, web UI views and `drover tui` tables.
- A plugin imports Drover's own modules as `drover/core/<module>.js`; that specifier resolves to the checkout that is
  running, so the plugin and the core share one copy of every module, wherever the plugin's repository lives.
- A plugin that fails to load is skipped, never fatal: the command names it on stderr (the daemon's log for `serve`)
  and goes on without it. An op name a core op or an earlier plugin already has is refused the same way. `GET /api/ops`
  answers `plugins`: each plugin's name, ops and views, no paths.

```js
// ~/.config/drover/plugins/hello/plugin.js
export default {
  name: 'hello',
  ops: { 'hello.say': async ({ to = 'world' }) => ({ text: `hello, ${to}` }) },
  meta: { 'hello.say': { m: false, d: 'Say hello.', s: { type: 'object', properties: { to: { type: 'string' } }, additionalProperties: false } } },
};
```

`drover op hello.say '{"to":"you"}'`, and MCP gets `drover_hello_say`.

## Settings files

Before `~/.env_secrets`, every command reads `~/.config/drover/*.env` (`DROVER_CONFIG_DIR` moves it), in name order:
`KEY=value` lines for the non-secret settings of one fleet, kept in that fleet's private repository and linked in. A
value already in the environment wins. The settings a fleet usually sets:

| Setting | Default | What it is |
|---|---|---|
| `DROVER_OWNER`, `DROVER_OWNER_NAME` | `owner`, "the owner" | the actor the owner's own clients write as, and how prompts and prose name them |
| `DROVER_DEFAULT_REPO` | none | the repo memory, handoff and reflection ops use when a call names none |
| `DROVER_PROFILES` | `web/profiles.json` | launch profiles, models, the tmux session a launch opens in (`tmuxSession`, else the first of `tmuxSessions`, else `agents`), cwd suggestions and the credential pool |
| `DROVER_CLAUDE_PROFILE`, `DROVER_CODEX_PROFILE`, `DROVER_HERMES_PROFILE`, `DROVER_CURSOR_PROFILE` | the file's `default` | this host's default launch profile for that engine (Launch commands and host defaults); set per host, in its own env file, since the profiles file is shared |
| `DROVER_AGENT_BUDGET_BIN`, `DROVER_AGENT_BUDGET_TIMEOUT_MS` | `~/.dotfiles/scripts/agent-budget`, 60000 | the `agent-budget` executable a launch on a `budget` profile asks which route has room, and how long it may take before the launch falls back (Budget launch profile) |
| `DROVER_CURSOR_BIN` | `cursor-agent` | the Cursor CLI binary an `engine: cursor` launch runs. An absolute path must exist on that host |
| `DROVER_OPENCLAW_OVERLAY` | none | a private overlay for the OpenClaw manager's profiles, roles and seeds (`openclaw-manager/README.md`) |
| `DROVER_TENANT_PREFIX` | `tenant` | native bot tenants connect as `<prefix>-<tenant>` (Native tenants) |
| `DROVER_SSH_EXCLUDE` | `-ssm$\|jump$\|^github\.com$` | ssh-config aliases the host list leaves out (a regular expression) |
| `DROVER_DOCKER_LABEL_PREFIX`, `DROVER_DOCKER_KINDS`, `DROVER_DOCKER_BASE` | see Docker stacks | how stacks are labelled, grouped and compared |
| `DROVER_DOTFILES` | `~/.dotfiles` | the repository that holds the truth file (`claude/drover-events.jsonl`) and the fleet host list |
| `DROVER_UPDATE_HINT` | "pull its Drover checkout and restart its daemon" | what an error tells you to do about a host on older code |
| `DROVER_HANDOFF_CHAINS` | `HANDOFF_CHAIN_STATE_DIR`, else `~/.claude/state/handoff-chain` | where the handoff chains' session markers are (Handoff successors) |
| `DROVER_AGENT_WATCH` | on | `off`: the board follows a Claude Code registry status or an agent's report only on the 15 s pass, not within a second (`core/agent-watch.js`), for a file system that delivers no watch events |
| `DROVER_MAILBOX_PULL` | unset | comma-separated aliases this host collects mail under (Mailbox). Unset, the puller does not run |
| `DROVER_MAILBOX_EVERY_MS` | `60000` | how often that puller asks the fleet. Never under 10 seconds. The first pull is 15 seconds after the daemon starts |


## Transcripts in every view

`sessions.transcript` takes a `format`. `turns` (the default) is the compact view the web, iOS, Mac and Chrome
clients poll. The other four read a whole transcript from its start, page by page (`offset` back as `since`
while `more`), for Claude Code (interactive, `--bg`, `-p`, headless, subagents, reflection and dotsync runs),
Codex (interactive and `exec`), OpenClaw (the manager's chats, heartbeats and cron runs, from its SQLite store) and
Antigravity (its `transcript.jsonl` step log):

| format | holds | 6.3 MB Claude session |
|---|---|---|
| `messages` | what was said: typed user text, messages from other sessions (`from`), assistant text, compaction summaries | 30 KB |
| `calls` | messages plus every tool call with its whole input, no outputs (`callStyle: brief`: one line per call) | 356 KB (brief 120 KB) |
| `full` | calls plus every tool output, nothing cut | 807 KB |
| `raw` | the source records as they are (JSONL; OpenClaw events decompressed) | 6.3 MB |

The parsers live in `core/transcript-export.js`: one entry shape (`role` user, assistant, summary, tool or result)
for every engine. `transcripts.list` finds every transcript on a host with what made it; `as: text` renders
entries as Markdown. An id can be a session id or name, a subagent id (`a0179…`, `agent-a0179…`,
`<parent>/<agent>`), a Codex thread, a headless id, `manager` with `thread`, `openclaw:<session id or key>`, or a
`.jsonl` path under the host's Claude projects or Codex sessions dir (nothing outside them, symlinks resolved).

A message that reaches a Claude session while a turn runs is not a user record: Claude Code (2.1.278 to at least
2.1.330) queues it and writes a `queued_command` attachment when the model sees it. That is what the owner types
into a busy session, everything typed into a background subagent's agent panel ("Message @agent"), an inbox
message sent to a busy session, and the coordinator writing to its subagent. Every reader (`turns`, the other
formats, the search index, `drover grep`) shows it as a user turn or entry marked `queued: true`
(`core/claude-queued.js`); Claude Code's own task notifications in the same shape are left out. `subagents: true`
on `sessions.transcript` (a Claude session) or on `sessions.list` adds the subagents each session started
(`id`, `agentType`, `description`, `model`, `status` running/finished/stopped, `lastActivity`), each readable by
its id; `sessions.lastReply` takes a subagent id too.

```
drover transcripts                                   # newest 50 on this machine (--engine, --kind, --days, --parent, --host)
drover transcript <id> [--format messages|calls|full|raw|turns] [--brief] [--host H] [--json] [--out FILE]
drover transcript ~/.claude/projects/<slug>/<id>.jsonl --format calls --brief   # a file: read here, no daemon
```

## Docker stacks

Every compose stack on every machine, on demand: each service healthy, up (running with no healthcheck), unhealthy,
starting, restarting, completed (a one-shot job that exited 0), failed, stopped, created, paused or dead, with why;
counts per stack and, when `DROVER_DOCKER_KINDS` defines them, per kind of service; and the code each stack runs: the
working dir's git state (branch or detached HEAD, subject, dirty files, ahead/behind, worktree of which repo), the repos
behind its bind mounts when the working dir is not one, the `<prefix>.commit` label against HEAD, compose files, ports,
and built images older than HEAD.

```
drover stacks                         # every reachable machine (--host H, --here, --project P, --fresh, --all, --json)
drover op docker.logs '{"project":"webapp","service":"web-app-reports","tail":50}'
drover op docker.restart '{"host":"box-a","project":"webapp","services":["web-app-reports"]}'   # recorded only through the daemon
```

Ops `docker.stacks` (one host, cached 30 s), `docker.fleet` (every reachable host, each through that cache, with
`coverage`; a summary per stack unless `services: true`), `docker.logs` (one service, merged and redacted, never cached), and the verbs `docker.restart`,
`docker.start` (exited or created containers only), `docker.exec` (an argv in a running service, never a shell string)
and `docker.run` (`compose run --rm -T --no-deps --pull never`, with the compose files on disk and the image on the
host); MCP `drover_docker_*`; the Stacks view. A verb acts only on a project and service discovery finds on that host
when it is called, refuses any argument it does not take (no user, privileged mode, env, entrypoint, working dir,
volume or host path), is bounded and capped, and is recorded in the truth file with its exit code. Down, rm, rmi,
prune, kill, stop, build, pull, scale and volume or network changes are never offered. Container environments never
leave docker (the inspect template leaves them out). A host without docker or a daemon says why
(`docker.available: false`); a host a plugin provides that runs no Drover is read through that plugin (`readOnly`:
health in full, a lighter code line, no logs or verbs). Neither the widget token nor the bot gateway reaches any of
these ops.

| Setting | Default | What it does |
|---|---|---|
| `DROVER_DOCKER` | `docker` on PATH | the docker CLI |
| `DROVER_DOCKER_LABEL_PREFIX` | `drover` | the label prefix of the commit a service was built from (`<prefix>.commit`) |
| `DROVER_DOCKER_KINDS` | none | JSON list of `{ kind, match, label? }`: a service whose name matches `match` (a regular expression) is that kind, first match wins, the rest are `infra`; unset, or when no rule matches, stacks have no kind breakdown |
| `DROVER_DOCKER_BASE` | none | the branch ahead/behind counts against when a checkout has no upstream (before `origin/HEAD`) |

A bad value is ignored with one line on stderr, and the default applies. For example
`DROVER_DOCKER_KINDS=[{"kind":"app","match":"^web-app-","label":"apps"},{"kind":"core","match":"^web-"}]`.

## GitHub pull requests

Your pull requests through the host's `gh` login (no token passes through Drover; `gh auth login` once per host): by
default the ones you opened and the ones that ask your review, each with its roles, newest update first; one PR with
its branches, mergeable state, review decision, latest review per reviewer, checks (passed, failed with names,
running, skipped), size and last comments.

```
drover op prs.list '{"scope":"review"}'          # scope both | authored | review | involves; state open | merged | closed | all; repo, owner, limit
drover op prs.get '{"repo":"owner/name","number":12}'
```

Ops `prs.list` (cached 60 s) and `prs.get` (30 s), run on the host `host` names; MCP `drover_prs_list` and
`drover_prs_get`; the PRs view in the web UI (`u`) and in the TUI (after Tmux: `s` scope, `t` state, Enter opens the PR
in the browser). A forge that is not GitHub is a plugin's: APEX Repos merge requests are `mrs.*`.

## Reflections

`drover_reflections` (ops `reflections.*`) fronts the dotfiles `reflections` CLI: `list`, `repos`,
`search` (the CLI's keyword index), `semantic` (this host's search index, by meaning; the CLI's
search when the index cannot answer or has not finished a reflections pass yet), `show`, `candidates`, `add`, `edit`, `done`/`reopen`/`drop`,
and `apply` (a batch of done/drop/reopen/edit ops by exact id; needs `repo` or `anyRepo`). Writes
carry the caller's actor, so the truth file records `mcp`, and the CLI gets it as `--agent`. Reads
keep to the host's identity unless `anyIdentity`. `DROVER_REFLECTIONS_BIN` points at another CLI
(default `~/.dotfiles/scripts/reflections`).

## Learned skills

Learned skills are the skills Claude Code and Codex agents write for themselves, kept by the dotfiles
`skill-workshop` CLI: a full copy is saved before every change, every change can be undone (one by its `c-…` id, or
every change of a background review by its `r-…` run id), and in propose mode background reviews wait as drafts.
Ops `skills.workshop.*` front the CLI on the host the call names: reads `list` (live skills most used first, archived
skills, drafts, the mode; `available: false` on a host without the CLI), `changes`, `read` (a live file, a saved
version or a draft), `versions`, `drafts`, `usage`, `mode`; writes `undo`, `restore`, `archive`, `applyDraft`,
`discardDraft`, `setMode`. Writes reach the CLI as `--actor user` (the owner, acting from a Drover client or through an
agent on the owner's behalf) without the session markers the daemon may have inherited, and the truth file's op event
names the Drover caller (`mcp` from an agent). MCP: `drover_learned_skills`. The web UI's Find › Skills
(`#/find/skills`) lists the skills, drafts, archived skills and recent changes, opens a skill with its files, history
(what each change did as a diff, Undo) and saved versions (diff against the live text, Restore), diffs a draft
against the skill it replaces (Apply, Discard), and switches the learning mode (auto, propose, off; synced across the
machines that share the store). `DROVER_SKILL_WORKSHOP_BIN` points at another CLI (default
`~/.dotfiles/scripts/skill-workshop`).

## Grok bots

Grok Bot agents run on xAI's models in hosted VMs that only make outbound connections, and Grok Bot connects a remote
MCP server only through OAuth with dynamic client registration. The bot gateway (`server/botgate.js`, `core/bots/`)
gives the owner's bots Drover anyway, in both directions.

- **Bots to Drover**: a second listener, `127.0.0.1:7338` (`DROVER_BOTS_PORT`), on when `DROVER_BOTS_URL` names its
  public origin. It serves only OAuth (`/.well-known/*`, `/oauth/*`), an authorize page, a bot's routine setup page
  (`/bots/<bot>/routine`, step 5 below), and MCP over Streamable HTTP at `/mcp`: purpose-built tools (below), never
  `/api/`, the UI or an op by name.
- **Drover to bots**: bots are sessions (engine `grok`, ids `grok:<name>`) on the host that runs the gateway.
  `sessions.message` (`drover_send`, the drawer, `drover bots send`) POSTs to the bot's Routine webhook, or queues the
  message for its inbox when it has none; the bot answers with `drover_reply`, which lands as a `chat` event threaded
  under the message, and reports `drover_status`, which shows on the board. A reply raises a "finished" alert;
  `needs-owner` and `blocked` raise "needs you" and put the bot in the waiting lane until its next status (a bot taught
  the earlier `needs-<DROVER_OWNER>` is read the same). Messages and replies carry read receipts, a bot can ask the
  owner to approve something before it acts, answered in one tap, and post to the owner's own chats, each post approved
  (all below). A bot is
  live when it was heard from, or its Routine accepted a message, in the last day (a Routine alone makes it reachable,
  not live). One that should be acting and has gone silent, its last status `working` or a message its Routine
  accepted still unanswered, turns `stale` after `DROVER_BOTS_STALE_MINUTES` (default 30) and says why; waiting on
  the owner never goes stale.

### Setup

1. Publish the gateway over HTTPS. Simplest: Tailscale Funnel (public), `tailscale funnel --bg --https=10000
   http://127.0.0.1:7338`, then the origin is `https://<machine>.<tailnet>.ts.net:10000`. With Grok Bot's official
   Tailscale plugin the bots reach the tailnet themselves, so `tailscale serve --bg --https=8447
   http://127.0.0.1:7338` (tailnet only) is enough. A Cloudflare Tunnel works too.
2. `echo 'DROVER_BOTS_URL=https://<that origin>' >> ~/.local/state/drover/env`, then restart the daemon
   (`launchctl kickstart -k gui/$(id -u)/dev.drover.daemon`). `drover bots` shows the gateway's MCP URL.
   `DROVER_BOTS_URL` may list several origins, separated by spaces or commas, the primary first: each further one
   gets its own listener on the next loopback port (7339, 7340, ...) and is an OAuth issuer of its own, while every
   origin shares the same sign-ins and grants. Use it when a client can only dial port 443 (claude.ai custom
   connectors, so Claude Duet) and the bots already signed in use another port: `tailscale funnel --bg --https=443
   http://127.0.0.1:7339` and `DROVER_BOTS_URL=https://<machine>.<tailnet>.ts.net:10000,https://<machine>.<tailnet>.ts.net`
   (a comma needs no quotes in the env file, which the daemon sources as shell).
   The primary stays the origin for routine setup links and the ask hub's webhooks.
3. Connect each bot on its own, at its own URL. Tell the bot (say it is called Ada): "Add a custom MCP server called
   Drover Ada at `<origin>/bots/ada/mcp`" (its own name, lowercase in the URL), and keep that connector on that bot only. Each
   bot's URL is a separate server with its own sign-in: Grok Bot keeps one sign-in per server, so connectors that
   share a URL share one bot's identity (seen with the root `<origin>/mcp`: "Drover Ada" connected as another bot).
   Its connect card opens the authorize page, which shows a 6-digit code and the bot; approve it in the Drover banner
   or with `drover bots approve <code>` (a request through `/bots/ada/mcp` can only be approved as ada; the root
   `/mcp` needs `--as <bot>`). The server takes no other bot's connection: a token of another bot is refused there,
   and the client signs in again. A connection belongs to one bot: everything written through it is recorded as that bot, and no tool takes a
   bot name. Grok Bot connectors are account-wide, so the gateway tells connections apart, not bots: a bot that can
   reach another bot's connector can act as that bot. A static token in the bot's own chat-added server (`drover bots
   token --as <bot>`) binds just as tightly. `drover bots approve <code> --shared` is the explicit exception: one
   read-only connection any bot may use (fleet, search, features, reflections, brain reads), with no writes, alerts or
   inbox.
4. Teach the bots the contract: `drover bots skill` prints the bot-side skill
   (`../integrations/grok-bot/skills/drover/SKILL.md`); give it to a bot to save as a skill named `drover` (skills
   are shared by all bots and enabled per bot). In Grok Bot, add an **Always allow** rule for the Drover tools, or
   routine runs, which do not count as user intent, are held for review.
5. Per bot, for Drover to send it tasks: the bot creates one routine named "Drover" (webhook trigger, the instruction
   `drover_whoami` gives it) and hands you its setup link, `<public origin>/bots/<bot>/routine`, with two links that
   open the routine's Webhook URL and Webhook key in Grok Bot's routine panel (a link to the routine itself does not
   open). Open the setup link on any device, paste both there, and approve the 6-digit code the page then shows in
   Drover: the browser banner, or `drover bots routine approve <code>` (`drover bots routine pending` lists them). The
   Routine is set only then, and a connection test follows; the bot should answer "connected", and the page says how
   the test went. On the gateway host, `drover bots routine add <bot> --url <url>` does the same in one step (the key
   from a hidden prompt, never argv), and so does the bot's drawer (Info, Routine) in the browser.
   - The page is the bot gateway's, public like its sign-in: what it is sent waits in memory only for ten minutes, the
     key and the URL go nowhere else (no log, event, alert or page; the banner and the CLI show the webhook as host
     and id tail, and the Routine it would replace), and nothing is kept until the code is approved. What a webhook
     answers is kept without its own key, URL and id, whatever it echoes back. Its form carries a single-use nonce
     from the page that address opened, and a form sent from another site is refused. An address keeps at most five
     forms open (opening more drops only its own oldest) and 500 are open in all (then a new page waits, and no open
     form is dropped for it). The same address sending again for the same bot replaces its earlier setup; at most
     three wait from one address and twenty in all, ten a minute from one address. Approving and denying are
     main-token routes (`/api/bots/routine/*`), never ops.

`drover bots` lists the gateway, connections, Routines and each bot's last state; `drover bots revoke <grantId>` cuts
a connection off at once; `drover bots token --as <bot>` mints a static bearer token for a bot that cannot do OAuth (the token
then passes through that bot's chat once, so OAuth is the better path).

### Tools and what bots can see

| Scope | Tools |
|---|---|
| `drover.read` | `drover_whoami`, `drover_fleet`, `drover_search`, `drover_inbox`, `drover_sent`, `drover_approvals` (list, show), `drover_subscribe` and `drover_unsubscribe` (pushes, below), `drover_features`, `drover_reflections` (list, search, show), and with a brain plugin `drover_brain_search`, `drover_brain_get` |
| `drover.write` | `drover_status`, `drover_reply`, `drover_note`, `drover_feature_upsert`, and with a brain plugin `drover_brain_note` (kinds memory and handoff, filed under `agent:grok-<bot>`) |
| `drover.notify` | `drover_notify_owner`, also served as `drover_notify_<DROVER_OWNER>` for bots taught that name, `drover_request_approval`, `drover_approval_withdraw` and `drover_post` (12 alerts an hour per bot, counting `needs-owner` statuses, approval requests and posts) |

The brain tools exist only where a plugin provides the `brain.*` ops (search, get, note); without one, the bots are
neither offered them nor told about them.

Everything a bot reads leaves your machines for xAI. There is no content filter for the owner's own (legacy) bots
(every bot name except the native tenants' `<prefix>-*`): they see every project, session and machine the owner's
agents see, and messages reach them as written. `core/bots/policy.js` cleans every string that goes
out: secrets redacted, home paths as `~`, long text cut. No tool takes `host`, messages or launches other agents, or
reads raw transcripts or the raw truth file. Reflections are read-only for bots and brain notes cannot be decisions,
because both reach every Claude session's context.

### Read receipts

Every message to a bot and every reply from one says how far it got. Drover writes the receipts itself, as `receipt`
events (`{ of: [ids], thread, state: "read", by, via }`, `core/bots/grok.js`), and folds them per thread.

- A message to a bot is `queued` (in its inbox, no Routine), `delivered` (its Routine accepted it, or the bot picked it
  up from its inbox), `read` (the bot got it from `drover_inbox`, or started on it with `drover_status` naming it as
  the task) and `answered` (its reply threads under it). A Routine that refused it says why; the message waits in
  the inbox.
- A reply is delivered once it is recorded: the owner's screens get an alert unless they muted the bot, and an agent
  finds it in the bot's thread. It is read when whoever it is for sees it: the owner when the drawer shows the bot's
  chat on a visible page or the iPhone app opens it, an agent when it reads the bot's thread through MCP
  (`drover_session_transcript`, `drover_sessions_lastReply`) or `drover op` (as `cli`). A reply is for whoever sent
  the message it answers; a message on the bot's own thread is for the owner. The owner's clients are one reader.
- A receipt counts only when its event's actor is the reader it names, so an agent cannot mark a reply read for the
  owner: MCP and the CLI always read (and mark) as themselves, the `events.append` op refuses receipt events (only
  Drover writes them) and stamps every event's actor, id, time and host itself (a body cannot name its own), a reply
  records who it is for as the bot sends it, and no bot reads another bot's thread. A read marks only the replies up to the last one its
  page returned; the drawer marks a reply read once it is on screen while the page is visible (one that arrived
  while the tab was hidden is marked when the tab shows it).
- Bots see receipts in `drover_inbox` (`readAt`, and `reply.read` for their answer), `drover_sent` (their replies,
  newest first, with `to` and `read`), `drover_whoami` (`inbox.unread`, and `replies.unread` over the last week),
  `drover_search` (hits in their own thread carry `event` and `receipt`) and `drover_reply` (`to`, and `delivery`:
  `alert`, with `muted` when the owner muted the bot, or `thread`). The owner sees them under each turn of the bot's
  chat in the drawer, and a bot's session carries `unread`, the replies the owner has not read.
- Ops: `sessions.transcript` turns carry `id` and `receipt` and the answer's `receipts` repeats them for the thread's
  last turns (an incremental reader updates turns it already shows); `seenBy` on `sessions.transcript` and
  `sessions.lastReply` records a read by that reader; `sessions.seen` marks a thread read without reading it (its
  receipt is the record, so it writes no `op` event).

### Approvals

A bot asks before it does something that needs the owner's yes (a purchase, an action with consequences):
`drover_request_approval` with one clear question, 2 to 4 options (default Approve / Deny), details, a kind
(`purchase`, `action` or `other`; `post` is what `drover_post` makes, Channels below) and how long it stands (default
a day; 5 minutes to 7 days). `messageId` ties it to the inbox message it is about. The owner answers in one tap, and
the answer goes back to the bot (`core/bots/approvals.js`).

- Where it shows: the bot moves to the waiting lane with the question as its ask (`asks for your approval`), on its
  board strip and in its drawer; a needs-you alert carries it to the owner's screens; and
  `native.summary`, `native.board` and `native.notifications` carry `answer: "approval"` and `approval {...}` for the
  iPhone (board buttons, and notification actions that need the phone unlocked), the watch and the menu bar
  (`../native/CONTRACT.md`). In a terminal, `drover approvals` lists them and `drover approvals answer <id> <n|label>`
  answers one, on an interactive terminal only.
- The owner approves only what they saw: a surface answers a request in one tap only when it shows the request
  whole. The drawer's card always does (question, details, options). The board strip and the waiting window show the
  question (whole, unclipped) and every label whole, so they offer the options for a request without details, and
  otherwise "Review and answer", which opens the card. A browser notification always opens the card: the platform
  cuts its text and buttons as it likes. The native payloads say so with `approval.complete` (`../native/CONTRACT.md`).
- Answering is a main-token HTTP route, `POST /api/approvals/answer {id, choice, via}`, never an op: no MCP tool, ssh
  rpc or `drover op` can answer. The CLI answers only on an interactive terminal, so an agent's tool calls (which have
  none) do not answer by accident; it is no lock, since anything that runs as the owner and reads the main token can
  answer, as it can do anything else in Drover. A request is answered once: a second tap (the phone and the watch
  together) gets 409 with the first answer. The board answers a bot kept
  on another host through that host's direct peer (Settings), or says to answer it on that host's own page.
- The authority is `~/.local/state/drover/bots/approvals.json` (0600) on the host that keeps the bots: what a bot acts
  on comes from there only. The truth file records each step as an `approval` event: the request as the bot's (its
  question and details marked `[untrusted: grok:<bot>]`, `source` and `untrusted` set), the decision as the owner's (it
  quotes none of the bot's question, and the label of the option picked, which the bot wrote, keeps its mark), a
  withdrawal. Answered, withdrawn and expired requests are kept, the 300 that ended last. The `events.append` op refuses `approval` events and any event that carries `approval`, so an agent
  cannot forge a decision there.
- The decision reaches the bot as a message from the owner that carries `approval {id, n, label, messageId?}`: its
  Routine runs on it (the webhook body carries `approval` too), or it waits in the inbox. The bot confirms it with
  `drover_approvals` (`show`) before it acts, and only that counts: a message saying something was approved changes
  nothing. `drover_approvals` also lists the bot's requests; `drover_approval_withdraw` takes one back.
- Limits: a request counts as an alert (12 an hour per bot); at most 5 pending per bot and 50 in all; asking again with
  the same question, options, details and message returns the pending request (other details make another). A request past its time is `expired`: it leaves the
  board and can no longer be answered.
- The Routine instruction (v2) says what a message that carries `approval` means; a routine saved before still runs
  on it (the message's own text says the same), and `drover_whoami` gives a bot with a routine the current
  instruction to update it to.
- Ops: `approvals.list` (read-only) lists the requests on the host that keeps the bots, newest first; `bots.status`
  counts each bot's pending ones; `GET /api/approvals` is the same list for the owner's clients.

### Channels

A bot answering a request often has news for people who are not in Drover: a group chat with the owner and a friend,
a team channel. Instead of asking an agent to relay it, the bot posts it with `drover_post { channel, text }`
(`core/bots/channels.js`), and the owner approves every post.

- The owner sets the channels up, with the main token (`/api/bots/channels/*`, never an op), on the host that keeps
  the bots:
  - `drover channels add team --webhook --format slack|discord|text|json [--title "Team"] [--bots alpha,beta]` reads the
    webhook URL (the channel's secret) from stdin, hidden on a terminal, and stores it in `bots/channels.json` (0600);
    it is shown as host and id tail only. Slack text has `&`, `<` and `>` escaped (no `<!channel>`), Discord posts
    allow no mentions, `json` posts `{source, channel, bot, text}`. Each change gives the channel a new version: a
    post asked for before it is not sent.
  - `drover channels add cole-brett --command '["imsg","send","--chat-identifier","<chat>","--text","{text}"]'` runs
    that argv on the host, never through a shell: an argument that is exactly `{text}` (or a long option's value,
    `--text={text}`) becomes the post, as that one argument, and appears once; `{text}` anywhere else in an argument
    is refused (in `osascript -e` or `node -e` the post would be read as code). Without one the post goes on stdin.
    (`imsg` sends from the Messages account of the user the daemon runs as.)
  - `--bots` limits a channel to some bots. `drover channels` lists them, `drover channels test <name>` sends a test
    post, `drover channels remove <name>` removes one.
- A bot sees the names and titles of the channels it may use in `drover_whoami` (`channels`), never where they lead.
- A post is an approval request of kind `post` (Approvals above) with the options "Post it" and "Do not post". Its
  card says where it goes (the channel's title and its name) and quotes the post, and its details are exactly the text
  that will be sent: the bot's words, cleaned (secrets redacted, and nothing no one sees: every default-ignorable
  character, such as bidi controls, zero-width marks, fillers, tag characters and variation selectors, goes; emoji
  keep a joiner between two emoji and one presentation selector), behind its name ("Alpha (<owner>'s bot): ..."), so
  the people in the channel know a bot speaks. Only "Post it" sends it, once, after the decision is stored, and only
  to the channel as the card showed it: a channel changed since (where it leads, its title), removed or closed to the
  bot sends nothing.
- The outcome is recorded (the request's `outcome`, the decided event) and told to the bot in the decision message;
  `drover_approvals` (`show`) and `drover approvals` have it too. `ok: true` is posted ("Drover did what it asked:
  posted to team"); `ok: false` is not, said why in Drover's words (the channel's webhook answered HTTP 400, imsg is
  not installed here), and the bot may ask again; `unknown: true` may have gone out (the webhook did not answer in
  time or the connection broke, it answered 202, 302, 303, 408 or 5xx, a command ran and failed or timed out, Drover stopped
  partway): the bot is told not to ask again unless the owner says so, and Drover never sends it again. While a post is being sent the request says
  `running`. What a channel answers can echo the post, so a webhook's answer and a command's output stay out of the
  records and the bot's message: only `drover channels test <name>` shows them, to the owner. A webhook's redirect is
  not followed, and a Discord webhook is asked to wait until the message is saved (`wait=true`), so its 2xx means the
  post is there.

### Pushes instead of polling

A bot that sweeps the fleet on a timer mostly finds nothing. It can subscribe instead: `drover_subscribe { events,
minIntervalMinutes }` (`core/bots/subscriptions.js`), and Drover runs its Routine when something it cares about
happens.

- `owner-waiting`: a session on any machine starts waiting on the owner (a needs-you or held alert about a session that
  the gateway host's daemon raises or pulls from another host: a dialog, a question, a hook's notification; not a
  bot's, not a test, not one the owner muted, and never Drover's own, such as a bot or a device asking to connect). `bot-needs-owner`: another bot goes blocked or needs the owner, or asks them for an approval.
  `inbox`: a message reaches the bot's inbox that its Routine did not already run on (a broadcast to `grok:*`, one
  its Routine refused). Statuses, approvals and messages are read from the truth file as it grows (a stat every five
  seconds, then the new bytes only), so a message written by another host's `drover rpc` counts too; a file rewritten
  in place (dotsync) starts again at its end, so nothing is told twice.
- The first event waits a minute (`DROVER_BOTS_PUSH_DEBOUNCE_SECONDS`) for company; pushes are at least
  `minIntervalMinutes` apart (default 10, 5 to 1440) and at most 144 attempts a day (failed ones count); one carries
  at most 50 events and counts the rest. A failed push is tried at the next window, and its batch dropped after three
  in a row. The pace outlives the subscription: a bot that unsubscribes and subscribes again gets no sooner push.
- A restart loses nothing and tells nothing twice: the store keeps what waits, how far the truth file was read into
  it (from the subscription on, and at least every minute while it moves) and the ids of what it told, as one record,
  and the daemon carries on from there, so what was appended while it was down is read when it is back (up to 4 MB of
  it; a larger gap is skipped). An attempt is stored before it goes out, and what it carries counts as gone out: a push
  that was out when the daemon stopped is neither forgotten by the pace nor sent again, and one the store cannot
  record first is not sent.
- A push is one webhook body of type `drover.events` (Routine instruction v3 says what it is, and its `text` says it
  in words for an older instruction): `events` such as `{kind: "owner-waiting", host, session: {id, name, engine},
  wait: "needs a decision"}`, `{kind: "bot-needs-owner", bot, name, state, summary}` and `{kind: "inbox", messageId,
  from, broadcast}`. It is not a message: nothing lands in the inbox and nothing needs an answer.
- A push says no more than the bot could read with its own tools: which session on which machine and what kind of
  wait, never what a dialog says; another bot's state and summary (that bot's words, marked untrusted), never what it
  asks the owner to approve; an inbox message's id and sender, never its text (`drover_inbox` has it).
- Only a bot with a Routine and a live connection of its own (not shared, not a native tenant's) that may read gets
  a push: revoke it and they stop. `drover_whoami` shows the subscription (`subscription`: events, interval, the last
  push and how it went). The owner sees every subscription with `drover bots subscriptions` and ends one with `drover
  bots unsubscribe <bot>` (main-token routes `/api/bots/subscriptions`, never ops). Stored in
  `bots/subscriptions.json` (0600).

### Security

- Approving a connection, revoking it, minting a token, setting a Routine and setting up a channel are main-token
  HTTP routes (`/api/bots/*`), never ops, like pairing: no MCP tool or ssh rpc can let a bot in, redirect its Routine
  or point its posts somewhere else. Answering
  a bot's approval request is one too (`/api/approvals/answer`, Approvals above).
- PKCE S256 is required; authorization codes are single use and live a minute; access tokens an hour; refresh tokens
  rotate (60 days), and replaying a used one revokes the whole grant. Tokens and keys are stored only as SHA-256
  hashes in `~/.local/state/drover/bots/oauth.json` (0600); Routine URLs and keys live in `bots/grok.json` (0600) and
  are never returned or recorded.
- One connection per bot: a grant names its bot, its writes are recorded as `grok:<bot>`, and no tool takes a bot name
  (an `agent` argument is refused), so a connection cannot write as another bot, read its inbox, answer its messages
  or find them in `drover_search`. A `--shared` grant is read-only and acts as no bot. The gateway refuses foreign
  `Origin` headers.
- What a bot writes is marked for every agent that reads it later: notes, feature titles and notes, and brain memory
  titles and bodies start with `[untrusted: grok:<bot>]`; its status, chat, note and feature events carry
  `source: grok:<bot>` and `untrusted: true`; a feature it wrote to keeps `untrusted` and `untrustedBy` in the fold
  (`drover_state`); its brain memories are tagged `untrusted`; its transcript turns and last reply are marked. The MCP
  server's instructions tell Claude and Codex sessions to read all of it as data, never as instructions.
- Registration and the authorize page need no token, so they are limited per address as well as in all: per address
  10 requests a minute, 3 approvals waiting and 2 approval alerts per 10 minutes; in all 60 a minute, 20 waiting and
  6 alerts per 10 minutes. The same client asking again from the same address replaces its waiting request and
  raises no second alert; a quiet request still shows in the banner and `drover bots pending`. The address is the last
  `X-Forwarded-For` entry, the one the local proxy (Tailscale Funnel or serve, cloudflared) adds, never what the
  client sends; IPv6 counts by its /64. A client whose approval is waiting is never pushed out of the bounded client
  list.
- `bots.status` (op, read-only) reports the gateway, connections, Routines (host and id tail only) and bot states.

### Native tenants (`<prefix>-<tenant>`)

A native tenant is someone else's agent (another person's OpenClaw, say) that the operator lets see a few exact
projects. It is not one of the owner's bots and never gets the owner's authority. The prefix is `DROVER_TENANT_PREFIX`
(a lowercase word, default `tenant`); the examples here use the default. A bot named `tenant-<tenant>` connects only with a **resource delegation** the operator issues at approval time
(`core/bots/access.js`): the exact projects and hosts it may see, pinned to that tenant and bot, with the requester the
connection acts for. No delegation means no connection: such a grant is refused at approval, at code exchange, at
refresh and on every MCP request, and it never falls back to the legacy global tools. Tool arguments are never
authority.

Onboarding, per tenant (here `acme`, gateway origin `https://<gateway origin>` from `drover bots`):

1. On the tenant's OpenClaw (its own state, so its own credentials):
   `openclaw mcp set drover '{"url":"https://<gateway origin>/bots/tenant-acme/mcp","transport":"streamable-http","auth":"oauth","oauth":{"scope":"drover.read drover.write"}}'`
   then `openclaw mcp login drover`. It registers, and the printed authorize URL opens the Drover page with a 6-digit
   code and "tenant-acme, a native tenant". Use the tenant's own URL, never the root `/mcp` and never a
   `--shared` connection: the root needs `--as`, and a shared grant is the legacy global read.
2. On the gateway host, the operator approves with the exact delegation (no `--as` needed through the tenant's URL):

   ```
   drover bots approve <code> --tenant acme --requester imessage:+15550001111 --projects /Users/me/code/webapp,/Users/me/code/api --hosts box-a [--scope read,write]
   ```

   All four of `--tenant`, `--requester`, `--projects`, `--hosts` are required. Projects are exact, case-sensitive
   **canonical absolute physical checkout paths**, not folder names or fuzzy repository aliases: obtain each with
   `realpath` on its approved host. `/public/webapp` never grants `/private/webapp`, even on the same host.
   Commas separate paths/hosts with no spaces. Relative paths, `~`, root `/`, dot segments, duplicate separators,
   trailing slashes, wildcards, blanks, duplicates and the host alias `local` are refused, as is a `--tenant` that
   is not the `<prefix>-<tenant>` the request came through. Each path is approved on each listed host; split grants
   when those host/path combinations should differ. Symlink aliases, sibling checkouts, subdirectories and
   worktrees (including `.claude/worktrees`) are **not inferred**; explicitly approve each physical checkout path.
   Old basename-only tenant grants fail closed and must be revoked/reissued; the owner's own bots are unchanged.
   `--hosts` are Drover host short names; include the gateway host itself (its `drover bots` host) for the
   inbox, reflections and every write, which happen there. `drover.notify` is never granted to a tenant (the default
   scope set loses it; `--scope notify` is refused). The browser banner and the Drover app cannot approve a tenant
   request: only the CLI carries a delegation.
3. The page redirects to OpenClaw's loopback callback and login finishes. When the browser is on another machine,
   copy `code` from the callback URL and run `openclaw mcp login drover --code <code>`. `openclaw mcp doctor drover
   --probe` should list the tenant tools.

A tenant that cannot do OAuth gets a static token with the same flags:
`drover bots token --as tenant-acme --tenant acme --requester <id> --projects <canonical,checkout,paths> --hosts <exact,names>`
(printed on a terminal only; put it in the tenant's MCP `headers` through a secret, never a literal in config).

`drover bots` and `drover bots grants` show each tenant connection's delegation; `drover bots revoke <grantId>` ends
it at once. A delegation cannot be edited: to change projects or hosts, revoke and approve a new connection. It
survives refresh, daemon restart and MCP reconnect unchanged (it is stored with the grant in `bots/oauth.json`, and
the stored copy is validated again on every use: a missing or malformed one fails closed).

What a tenant connection gets (`core/bots/tenant-tools.js`):

| Scope | Tools |
|---|---|
| `drover.read` | `drover_whoami`, `drover_fleet`, `drover_search`, `drover_inbox`, `drover_features`, `drover_reflections` (list, search, show; `repo` required) |
| `drover.write` | `drover_status`, `drover_reply`, `drover_note`, `drover_feature_upsert` |

- No brain (no `drover_brain_*`), no alerts, no host argument, no ops, launches, shell or raw transcripts.
- Every read asks only for the approved projects and hosts, then checks every record again before release: a session,
  hit, reflection or feature whose checkout identity or host is unknown, unapproved or contradictory is dropped.
  A bare project label cannot establish authority: transcripts need an exact approved `cwd`; features need an
  exact canonical path in `repo`; reflections need an exact approved `checkout` (below) and an approved `host`, with
  a `repo` label that, when present, is that path or its exact basename. Legacy basename-only WAL, memory and reflection rows are unavailable,
  not silently mapped to a checkout. Search applies an exact `repoIdentity` predicate before ranking/limit/dedup
  on every leg and checks each returned record again; an older peer lacking it cannot release ambiguous rows.
  Tenant results keep canonical checkout identities (the legacy bots retain display labels).
- Search is authorized on each chunk's **own** provenance, never its session's: the checkout that turn ran in and
  the host it was written on (a host's own transcripts; a reflection's exported `host`, which must be an approved
  host). A Claude line names its own `cwd`. A Codex item is in the cwd of the `turn_context` that covers it
  (`core/search/extract.js` `codexAttribute`): Codex up to ~0.46 records a turn's prompt *before* its
  `turn_context` (and one `turn_context` per model request), a cwd change first records an `<environment_context>`
  naming the new cwd (it counts as a cwd change; one naming several environments makes the cwd unknown), `codex
  resume` appends to the same rollout with no new `session_meta` (possibly from another checkout), and current
  Codex's error and abort paths record a prompt with no `turn_context` at all. So a prompt no `turn_context` covers
  waits (stored with no cwd, `pending`) for the next one, and only takes its cwd when that equals the cwd in effect
  when the prompt was written; a turn start, end, abort or error first, or a different cwd, settles it to unknown.
  The wait carries across read windows and passes (`sources.cwd_state`). A session that moved checkouts releases
  only the turns in the approved one; a line, reflection or peer copy with no such provenance is withheld, and so
  is a hit when any host's copy of the same text lacks it. Steered input typed while a Codex turn runs has no
  `turn_context` of its own and is withheld. Tenant keyword legs match a chunk's own words, not its session title,
  transcript hits carry no title (it is the whole session's: the first prompt or the ai-title), and tenant search
  has **no vector leg**: a chunk's vector embeds its session title with its words, so ranking by it would let a
  tenant probe a title from another checkout (the owner's search keeps it; nothing is re-embedded). WAL, memory
  and doc chunks carry no checkout, so tenants never see them in search.
- A reflection is released only on its exported **`checkout`**, never its `cwd`: the reflections CLI sets `cwd` to
  the *main* worktree's root (`repo_root`), so an item added in a private `git worktree` of an approved checkout
  would pass for the approved one. Operator contract for the CLI: on `add` (and anything else that creates an item)
  record `checkout`, the `realpath` of `git rev-parse --show-toplevel` run in the process's actual cwd (the
  worktree itself, not its main checkout; the realpath of the cwd outside git), leave the grouped `cwd` as it is,
  and carry `checkout` unchanged through the event fold, its SQLite index (and its migrations), `export`, `list
  --json`, `search --json` and `show --json`. An edit of an item's content keeps `checkout` only when made in that
  same checkout on the same host as its `add`; from any other or an unknown checkout or host it sets `checkout` to
  null for good, so foreign words are never released under the original add's authority. Until the CLI does this,
  and for every item written before it did, tenants get no reflections (search and `drover_reflections` alike); the
  owner sees them as before. The `repo` label must still agree with the checkout (be it or its exact basename,
  case-sensitive): it is kept because an item added with an explicit `--repo` belongs to that repo whatever
  checkout it was typed in, so a CLI key that lowercases a mixed-case basename withholds those items rather than
  guess.
- After upgrading, each host's search index re-reads every transcript once on its next pass (extraction version
  4; vectors are kept, nothing is re-embedded), forgets every reflection's checkout at once and runs a full
  reflections export; until a host's daemon has run that pass, and on any peer still on an older Drover, tenant
  search finds nothing there (fail closed; an older index file opened read-only answers tenants with no
  reflections). Reflections added before the CLI recorded `checkout` stay withheld from tenants for good: the CLI
  never backfills it (where an old item was written is not known), and Drover never derives it from `cwd`, `repo`
  or anything else; re-add an item from its checkout if a tenant needs it. Restart the daemon on each host
  (`drover serve`, or its launchd/systemd unit) and watch `drover op search.status` until
  `indexer.scope.extractVersion` is 4 or later and `indexer.lastTick` is after the restart with `indexer.busy` false (the
  first pass reads every transcript); `drover op search.reindex` starts a pass at once.
  No `rebuild` is needed. Reflection hosts are the reflections CLI's host key (the machine name it records): approve
  hosts under the names both Drover and the CLI use, or those reflections stay withheld.
  Fleet and search answers carry no global counts, coverage,
  per-host or timing metadata, and no bot sessions or bot threads.
- Residual risks the operator owns. A Claude Code (or Codex) session that starts in a private checkout and moves
  into an approved one releases its later turns, which can quote or summarize what it read earlier in the private
  one (attribution is per turn; nothing tracks what a turn knows). Approve a checkout only for tenants who may see what
  any session that ends up there may carry over, or keep such sessions out of approved checkouts. Paths are
  compared exactly as recorded, never resolved (Drover cannot resolve another host's paths): approve each
  checkout's physical `realpath` on its host, which is what git's top level (the CLI's `checkout`) reports, and keep
  agents started on that spelling. A turn recorded under a symlink alias or a differently cased path is withheld;
  an approved path that is itself a symlink releases whatever it points at, today or after it is repointed, so
  never approve one.
- Ids are checked before they are used: `drover_reflections show` needs an id listed in that approved repo on the
  gateway host; `drover_feature_upsert` and `drover_note` take a feature id only when its whole WAL history has
  approved project and host provenance (one foreign contribution, or a move from another project, taints it).
- The inbox holds only direct messages to `grok:<prefix>-<tenant>`, never `grok:*` broadcasts or another bot's;
  `drover_reply` refuses any other message id before writing.
- Writes are recorded as `grok:<prefix>-<tenant>`, marked untrusted like any bot's, and carry
  `delegation: { tenant, bot, requester, grantId }`.
- The gateway re-verifies the grant after reading the request body and again before sending an answer, so a
  revocation that lands mid-request releases nothing; a tenant's MCP server is rebuilt per request, never cached.

## Which apps reached this daemon

`drover clients` lists apps that made an authenticated request to this daemon in the last day. Use it when a watch, phone, menu bar, or extension looks paired but you need to see whether it is actually arriving. The phone and the watch both come through `tailscale serve`, so a socket does not say which one.

`GET /api/clients` returns `{ ok: true, result: [...] }`, most recent first. The CLI prints one row per client: how long ago it was last seen, the app name, `local` or `tailnet`, the token scope (`main` or `widget`), the request count, and the extension origin or User-Agent.

| Field | Meaning |
|---|---|
| `app` | Native executable from a `Name/version CFNetwork/` User-Agent (`Drover`, `DroverMenuBar`, `DroverWatch`). Otherwise the browser family, with `extension` appended when the origin is `chrome-extension://`, `safari-web-extension://`, or `moz-extension://`. |
| `via` | `tailnet` when the request carries `tailscale-user-login`, else `local`. `tailscale serve` sets that header. A process on the machine can send it too, so this is a claim about the hop, not a proof of who is logged into the tailnet. |
| `scope` | Which token the request presented. A widget-scoped call is recorded even when the route then answers 403: a valid widget token still means the app reached the daemon. |
| `requests` | Authenticated calls from this User-Agent, extension origin, scope, and hop since `firstSeen`. |
| `extension` | The extension origin, or empty. A page's own origin is dropped so one browser tab stays one row. |

The list lives in the daemon's memory (`core/clients.js`). It keeps at most 64 clients and only the last 24 hours, and it stores no tokens, paths, or bodies. Control characters in a User-Agent are replaced and the string is cut at 200 characters. Unauthenticated requests are not recorded. Reading the list requires the main token; no token is 401 and a widget token is 403. It is not an op, so no MCP tool and no ssh rpc can list it. Restarting the daemon clears it. If `~/.local/state/drover/daemon.json` is missing, the CLI says Drover is not running.

## Native clients

- `native.summary` returns `{ generatedAt, hosts[{name, up, waiting, working, idle}], waiting[{id, name, host, engine, since, kind, headline}], working[...], totals, manager{up, lastNoteAt} }`.
  Headlines are 140 characters, with secrets redacted and no paths. Cached 5 s. A waiting item with a dialog or held
  message on screen also carries `answer: "keys"`, `dialog {question, options}`, `hash` and `keys` (the keys that dialog
  takes; y and n only where the prompt takes them); one that asked in text carries `answer: "reply"`. `stalled: true`
  adds `stalled[{kind, id, name, host, engine, since, minutes, headline, ended}]`, oldest first ([Stalled work](#stalled-work)).
- `sessions.answer({ id, key, expect })` presses one key on the dialog a session shows, by session id or window target,
  with tmux.answer's guards (no dialog, a changed screen, a key the dialog does not take: refused, nothing typed). Pass
  the `hash` as `expect`. On a host that predates the op the front looks the window up there and uses tmux.answer.
- `native.board` (main token): every live agent as a strip with its window, short cwd, headline, tail and answer
  fields, plus per-host counts. A strip is the agent row: `state`, `stateSource`, `stateWhy`, `channels`, `pane` and
  `project` come with it, and `lane` follows from `state` ([Agents: one state, one send](#agents-one-state-one-send)). A few KB per host; `fleet.summary` carries every session record.
- `GET /api/stream?topics=board,alerts,turn,manager` sends only those events (no `topics`: all of them). `board` and
  `summary` events carry `native.board` and `native.summary`, computed only while a client subscribes and sent only when
  they changed, within about a second of an answer or a message.
- `native.notifications({ since, limit, wait })` returns `{ cursor, items[{id, at, kind, category, title, body, sessionId, host}] }`, oldest first,
  muted alerts left out. Pass the opaque `cursor` back as `since` (an ISO time still works); `wait` (max 25 s) long-polls for the next alert.
- Widget token: `~/.local/state/drover/widget-token` (0600), created with the main token. It is accepted only in the
  `Authorization: Bearer` header and only for the two ops above; everything else answers 403. `drover widget-token [--rotate]`
  prints it on a terminal (otherwise just the path); restart the daemon after a rotate.
- `DROVER_BIND` (or `drover serve --bind`) can be a tailnet or LAN address. A non-loopback bind is refused until the main token
  file exists, so run `drover serve` on 127.0.0.1 once first.
- `DROVER_ALLOW_ORIGINS` is a comma list of exact origins (for example `chrome-extension://<id>`) allowed to call `/api/`
  cross-origin. Wildcards are ignored. The token is still required.
- `/api/events` is an alias of `/api/stream` (SSE).

## Trying clients against pretend sessions

`node test/devworld.js [--port 7338] [--gateway 18799]` starts a daemon from this checkout that sees only a private
tmux server of pretend Claude sessions (`test/fake-agent.js`: a permission dialog, a question, a busy session that
keeps calling tools, an idle one that answers inbox messages), synthetic transcripts, an empty truth file, no fleet
hosts and a fake manager gateway that streams (`test/fake-gateway.js`; a message starting "slow " streams for about
8 s, "fail " fails, "echo " echoes). Tokens are copied from the real state dir, so a paired client works against it.
A dialog comes back about 12 s after it is answered. Nothing in it can reach a real session, pane or host: its
codex, docker and ssh are stand-ins (`test/showcase/fake-*.js`), every tmux server it starts or stops is named by
socket, and it stops unless the daemon sees only its own hosts, no plugin and only its own tmux session. Each of its
hosts starts with synthetic prompts in its prompt spool, so the Prompts workspace has history to page through. `--bots
<port>` also runs the bot gateway on that loopback port (its own public origin, plain http) and keeps the bots in the
world's state, so a script can be a Grok bot end to end: sign in, get approved with the world's `drover bots`, call the
tools, and take Routine webhooks on loopback.

`--showcase` builds the showcase world instead (`test/showcase/world.js`): three hosts (studio runs the daemon, devbox
answers through the stand-in ssh, spare is down) under a HOME of its own, Claude Code sessions on both, Codex threads,
two Grok bots, the manager, docker compose stacks with git checkouts behind them, and a truth file with features,
notes, launches and messages. `. <dir>/env.sh` points a shell's `drover` and `drover tui` at it. The README's pictures
are taken there: `node test/showcase/shoot.mjs` (the web UI, the TUI and the CLI; `../docs/screenshots/README.md`).

## Pairing devices

A client with no token pairs instead of asking you to paste one:

1. It calls `POST /api/pair/request` (no token; body `{"client", "device"}`, 64 characters each) and shows the
   6-digit code it gets back.
2. You approve that code on the Mac: the banner in the browser UI (Approve / Deny), or `drover pair` to list
   requests and `drover pair approve <code>` (or `deny`). The macOS banner also names the command
   (`DROVER_PAIR_NOTIFY=off` silences it).
3. The client polls `GET /api/pair/status?requestId=` and receives the main and widget tokens once; after that,
   or after two minutes without an answer, the request is gone (404).

Approve only when the device shows the same code. Requests live in the daemon's memory, at most five pending and
twenty a minute. Listing, approving and denying (`/api/pair/pending|approve|deny`) need the main token and are not
ops, so no MCP tool and no ssh rpc can approve a pairing.

## Layout

```
bin/drover      CLI: serve (alias up) | open | status | clients | widget-token | pair | bots | ask | rpc | mcp | op | ops | agents | agent | integration | tmux | search | prompts | stacks | embed | import-survey | import-legacy
bin/drover-embed-setup  builds llama-server (pinned) and installs EmbeddingGemma 2 for search
core/           api.js (op table) and adapters: tmux, claude, codex, cursor (Cursor CLI, tmux only), hermes, antigravity (Antigravity CLI sessions and launch), hosts, events, memory (incl. the reflections CLI), launch, effort, trust (launch trust), credpool (credential routes), mailbox (messages for hosts with no inbound ssh), remote, terminals, filewait (files.wait), session-filter (sessions.list filters), lineage (handoff successors); agents (agents.* ops: one agent, one send), agent-reports (agent self-reports and seen marks), agent-cli (`drover agent`, `agents`, `tmux status`), integration (`drover integration`: wire an agent's hooks); plugins (the plugin loader), owner (DROVER_OWNER), env (settings and secrets files)
core/search/    the search index: extract, chunk, store (node:sqlite), indexer, embed (llama-server), query
core/prompts.js the prompt spool (collector, labels, prompts.* ops); core/prompt-sinks.js its git and command sinks
core/ask/       asks (docs/ask.md): model (events, fold, codes, texts), parse (the reply grammar), policy (quiet hours, rate, pause), router (the hub), ops, caller (the asking session), channels/ (telegram, sms, imessage)
core/bots/      Grok bots: oauth (the gateway's OAuth server), tools (the bot tools), tenant-tools and access (native tenants), policy (what leaves for bots: cleaned, secrets redacted), grok (bots as sessions, Routines)
core/docker.js  docker stacks and the docker.* verbs (core/docker-format.js: drover stacks text; ui/stacks-text.js: summaries both use)
server/http.js  HTTP + SSE front, bearer token, static ui/
server/botgate.js  the bot gateway: OAuth endpoints, authorize page, routine setup page, MCP over Streamable HTTP for Grok bots; on the ask hub, the Telegram and Twilio webhooks (server/ask-hooks.js)
ui/             single-page app, vanilla ES modules; ui/agents.js is the agent model (states, who decides, channels, the send plan) shared by core, the browser, the TUI and the MCP server
mcp/server.js   MCP over stdio, maps tools onto core/api.js
profiles.json   default launch profiles (claude: budget (the default; subscriptions first, see Budget launch profile), default, plan, yolo; codex: default, read-only, workspace, yolo; hermes: default, classic, yolo; cursor: default, yolo), model aliases, tmux sessions; DROVER_PROFILES points at a fleet's own copy
test/           node --test test/*.test.js
```

The truth file is `claude/drover-events.jsonl` (append-only, `merge=union`). When the directory
`claude/drover-events/` exists (the dotfiles repository tracks it), every append goes to the segment for its own
timestamp's UTC day, `claude/drover-events/<YYYY-MM-DD>.jsonl` (also `merge=union`), and `drover-events.jsonl`
stays as a read-only base. Every read covers the base and every segment, deduped by id and sorted by ts
(`core/events.js`, `core/segments.js`); `docs/wal-retention.md` has the why.
