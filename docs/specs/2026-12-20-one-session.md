# One session (2026-12-20)

Every client made the owner pick between two of everything: **Session or Pane** when sending, **Chat or Screen**
when reading, and the two halves acted differently. A `/compact` sent to the session arrived as the words
"/compact"; text sent to the pane never showed in Chat until the transcript caught up; Enter, Esc and Ctrl-C only
worked in Pane mode; and the daemon decided "waiting on you" by reading the screen. This spec makes an agent
**one session**: one identity, one live state, one conversation, one composer. tmux stays where agents live. It
stops being how Drover talks to them or how it learns what they are doing.

It borrows herder's mechanics (herder-sh/herder, Apache-2.0: studied, no code copied) where they fit an agent
that runs in tmux, and its TUI frame (sidebar, attention, chat, inline approvals, modes).

## Why: what two channels broke

Read in the code on 2026-12-20 (paths under `web/`):

- **State came from screens.** The board's wait lane was a screen dialog or a held message (`ui/lanes.js:69`). The
  dialog question and options for Claude came only from the pane (`core/tmux.js` `dialogSummary`). Each agent
  window cost about 7 captures a minute across the daemons asking, and a dialog took 15 to 20 s to reach a client.
- **The screen read the wrong things.** It read only a window's *active* pane (`core/api.js:514,525`), so an agent
  in a split window was read and answered in the wrong pane. The board hashed 40 lines and `tmux.answer` 60
  (`core/api.js:647`, `core/tmux.js:399`), so a correct answer to a sparse screen was refused as "screen changed".
  An owner opening `/effort` or `/model` raised "needs a decision" alerts (WAL `notify` `detector` `dialog`).
  A dialog left in the scrollback could read as live (`ui/answer-model.js:170`).
- **Two send paths behaved differently.** The inbox queued behind a turn and turned slash commands into text with a
  warning; the pane pasted, refused on a dialog, needed Force, and pressed Enter or not depending on the client.
  iOS sent a Pane message with no pane through the inbox, silently (`native/Apps/iOS/.../ComposerView.swift:378`).
  The engine sets that allowed the inbox differed between web and TUI.
- **Two identities.** Every client held a session id and a window target; List and Windows showed one agent twice;
  a Codex TUI showed as a faded window with no id and again as its thread.
- **Smaller bugs from the same split.** `shell` (idle at the prompt with a background shell) never raised
  "finished" (`core/notify.js:44-46`); the detector keyed windows by `sess:index` and looked them up by
  `sess:@id`, so "a dialog is still on screen" never suppressed a finished alert (`core/notify.js:67,147`); a dead
  registry entry could tag a reused window (`core/api.js:629`); a mailbox send was always recorded `to.kind:
  'claude'` (`core/api.js:1878`).

## The model: four rules

1. **An agent is one session.** One identity, `host|id`, everywhere. tmux is an attribute of the session
   (`tmux: "sess:@win.%pane"`), never a second identity and never a send mode. An agent window with no structured
   engine (Cursor, an unknown CLI) is still a session whose id is its window target, and every verb takes it.
2. **Know, don't guess.** State comes from what the agent reports: Claude Code hooks, its session registry and its
   transcript; Codex's app-server and hooks; the Hermes gateway; Antigravity's database. The screen is read only
   when nothing structured is there, and the field says so (`source: "screen"`).
3. **Say it, don't type it.** Messages, approvals and answers go through structured channels. Typing into the
   pane is a transport Drover picks when it is the only one (a slash command, an agent with no inbox, a dialog no
   hook holds). The owner never picks it. Every delivery says how it went (`via`).
4. **The terminal is a window, not a mode.** The live pane is one view of the session (a peek, or a full attach
   where keys go straight through). It never decides what Send does.

## Activity: the live state

Every session row (`sessions.list`, `sessions.get`), board strip (`native.board`) and window agent carries
`activity`, the daemon's best knowledge of what the agent is doing right now:

```jsonc
{
  "state": "working" | "needs-you" | "idle" | "error" | "ended" | "unknown",
  "since": "2026-12-20T05:33:35.000Z",   // when it entered this state
  "source": "hook" | "registry" | "transcript" | "gateway" | "app-server" | "screen",
  "turn": { "startedAt": "...", "prompt": "first 200 chars" },        // a turn in flight
  "tool": { "name": "Bash", "summary": "npm test", "startedAt": "..." }, // a tool in flight
  "background": 1,                     // background shells or agents still running (Claude "shell")
  "request": { ... },                   // what the agent waits on, below; present only in needs-you
  "error": { "kind": "api" | "limit" | "auth", "text": "..." },        // the last turn failed
  "hooks": true                         // this session reports through Drover's hook (structured)
}
```

Sources, strongest first; a stronger source overrides a weaker one for the fields it knows, and a weaker one never
overrides a fresher stronger one:

| Source | Gives | Latency |
|---|---|---|
| Drover hook (`drover hook claude`, below) | turn start/end, tool approvals and questions with their exact content, turn failure, session start/end | ~0.1 s |
| Claude registry `~/.claude/sessions/<pid>.json`, watched | `busy` / `waiting` (a dialog is on screen) / `idle` / `shell`, pid liveness, the pane | ~0.2 s |
| Transcript JSONL, followed | the prompt, tool in flight, the final reply, a pending AskUserQuestion | ~0.5 s |
| Hermes gateway, Codex app-server, Antigravity DB | their own states and prompts (unchanged) | poll |
| Screen (`tmux capture-pane`) | only when none of the above knows: no hook, an engine without a reporter, or a dialog that is not a tool request | 15 s poll |

Registry mapping (verified on 2.1.353): `busy` → working; `waiting` → needs-you (Claude writes it while a permission
dialog or an AskUserQuestion is on screen, so a session with no hook still waits on the owner at once; the screen then
only supplies what it asks); `idle` → idle; `shell` → idle with `background` (the turn ended; a background shell may
wake it); a dead pid → ended. After an answer the registry goes waiting → busy → idle; after Escape waiting → idle. A busy registry older than its transcript's last `Stop` is idle (no hour-long
wait any more when a hook reported the end).

"Done" (a turn that finished since the owner last looked) is client-side, per client, as in herder: a client that
sees working → idle marks the session done until the owner opens it.

### Roll-up and glyphs

State is a glyph plus a colour, never colour alone. A host, project or group takes the highest of its sessions:
`needs-you 6 > error 5 > done 4 > working 3 > idle 1 > ended/unknown 0`.

| state | Unicode | ASCII | token |
|---|---|---|---|
| needs you | `◉` | `!` | attention (amber) |
| error | `✗` | `x` | error (brick) |
| done (unseen) | `✓` | `v` | info |
| working | `●` | `*` | working (steel) |
| idle | `○` | `o` | muted (moss) |
| ended | `▪` | `_` | muted |
| unknown | `·` | `.` | muted |

## The request: what the agent waits on

```jsonc
"request": {
  "id": "rq_5f2c1a9e",                 // stable while pending; pass back to sessions.answer
  "kind": "approval" | "question",
  "tool": "Bash",
  "title": "Bash command",              // a short heading
  "summary": "touch hooktest-out.txt",  // one line: the command, the file, the URL
  "detail": "…",                        // the whole command or diff, redacted, at most 4000 characters
  "questions": [ { "question": "Which color?", "header": "Color", "multiSelect": false,
                   "options": [ { "label": "Red", "description": "Pick red" } ] } ],   // kind question
  "choices": [ { "id": "allow", "label": "Allow" }, { "id": "deny", "label": "Deny" } ], // kind approval
  "askedAt": "...",
  "via": "hook" | "screen" | "gateway",   // how Drover knows about it
  "answer": "hook" | "keys" | "gateway",  // how sessions.answer will deliver the answer
  "hash": "rq_5f2c1a9e",                  // what older clients pass as `expect`
  "keys": ["1", "n"], "dialog": { ... }   // the screen-dialog fields older clients render, filled for every request
}
```

## The hook bridge (Claude Code, then Codex)

Verified on Claude Code 2.1.353 in a private tmux server (2026-12-20):

- `PermissionRequest` fires about 0.07 s after `PreToolUse`, before the dialog is drawn, with `session_id`, `cwd`,
  `transcript_path`, `permission_mode`, `tool_name`, `tool_input` and `permission_suggestions`.
- The dialog is drawn and usable in the tmux pane **while the hook is still running**.
- When the hook prints `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`
  (or `deny` with a `message`) after the dialog is up, Claude closes the dialog and goes on. AskUserQuestion goes
  through the same hook: allow with `updatedInput` = the input plus `answers: {"<question>": "<label>"}` answers it
  ("Answered Claude's questions … Allowed by PermissionRequest hook").
- A local answer in the pane wins at once. The hook process is not killed and a later decision is ignored, so the
  daemon releases it when the request resolves (below).
- `Notification` `permission_prompt` arrives 6 s after the dialog and says only "Claude needs your permission".

So **every approval and every question of an interactive Claude Code session in tmux is answered with no
keystrokes**, from any client, while the person at the terminal can still answer there. First answer wins.

**The command.** `drover hook claude` (a Node script, no dependencies) reads the hook payload on stdin and posts it to
the local daemon (`hooks.ingest`, the main token from the state dir, loopback only). It never blocks a session when
the daemon is down: no daemon, a refused connection or a timeout prints nothing and exits 0, which leaves Claude
exactly as it is without the hook. For `PermissionRequest` it waits for the daemon's answer and prints the decision;
for every other event it does not wait (100 ms budget, fire and forget).

**Events used.** `PermissionRequest` (timeout 3600 s: the wait), `UserPromptSubmit`, `Stop`, `StopFailure`,
`SessionStart`, `SessionEnd`, `PostToolUse` (only to release a request answered in the pane). Not `PreToolUse`
(the transcript has the tool) and not `Notification` (the registry has idle; the request has the approval).

**Install.** One command line, `web/bin/drover-hook claude` (`drover hooks print` shows the entries).
- Per machine: `drover hooks install` adds them to `~/.claude/settings.json` (marked by the command, idempotent, a
  backup kept; `status` and `uninstall` too; `--codex` for `~/.codex/hooks.json`). Every session on the machine gets
  them, started by hand, by a wrapper or by Drover. A settings file another tool generates (dotfiles) adds the same
  entries at its source.
- Launches stay exactly the argv asked for. `DROVER_LAUNCH_HOOKS=1` makes a plain `claude` launch (no wrapper, no
  `--settings` of its own, which a second one would replace) pass them inline with `--settings` when the user's
  settings lack them, as herder does. `DROVER_HOOKS=0` turns the hook off on a machine.
- Codex 0.171 reads Claude-shaped hooks from `~/.codex/hooks.json` (it knows `PermissionRequest`); `drover hook
  codex` is the same command. The Codex TUI's handling of a late decision is verified separately before it is used to
  answer; until then a Codex request is reported (`via: "hook"`) and answered with keys (`answer: "keys"`).

**Resolution.** A pending request ends, and its waiting hook is released (printing nothing when Drover did not
decide), when: a client answers it (`sessions.answer`); the session's transcript gets the tool's result; any later hook
event arrives for the session (`PostToolUse`, `Stop`, `UserPromptSubmit`, another `PermissionRequest`); the registry
goes idle while it waits; the session ends; or the hook's own timeout passes. A request the hook no longer holds (its
timeout passed, the daemon restarted) is still known; `answer` turns to `keys` and the answer is typed into the
dialog, checked against the screen first (the old guarded path).

**What it costs and exposes.** One short Node process per turn event and one waiting process per open request. The
payload stays on the host's own daemon; what reaches clients is redacted (`core/redact.js`) and cut to 4000
characters; the widget token sees the one-line summary only. Nothing is written to the truth file for a request
except its outcome (`answered`, by whom, how), so the WAL no longer fills with `idle_prompt` noise.

## The verbs

**Send** (`sessions.message`, MCP `drover_send`). The daemon picks the transport; the answer says which:

| What | Engine | Transport (`via`) |
|---|---|---|
| plain text | Claude | `inbox` (socket; queued behind a running turn: `queuedBehindTurn`) |
| text starting with `/` | Claude with a pane | `typed`: pasted into the input box and Enter pressed, as if the owner typed it (guarded: no request pending, the input box empty) |
| text starting with `/` | Claude without a pane | `inbox`, with the existing `warning` |
| plain text | Codex | `queue` (`codex queue --thread`) or `turn` (the daemon's own thread) |
| any | Hermes, OpenClaw, Grok, headless | `gateway`, `http`, `stdin` as today |
| any | Antigravity, Cursor, a window with no engine | `typed` into the pane (guarded) |
| any | a host that cannot be reached | `mailbox` (queued) |

`via: "inbox" | "typed"` on the request overrides the choice (an agent that knows what it wants). A typed send is
refused rather than typed into a dialog (`refused: "request" | "dialog" | "input"`, with the request or the reason);
`force: true` types anyway (the old Force). A plain inbox message to a session that waits on a request is delivered (it
runs after the dialog) and says so (`waitingOn`).

**Answer** (`sessions.answer`). `{ id, host?, request, decision: "allow" | "deny", message? }` for an approval;
`{ id, host?, request, answers: { "<question>": "<label>" | ["<label>", ...] } }` (or `choice: n`, or `text` for
"Type something else") for a question. Delivered through the hook when it holds the request (`via: "hook"`), else as
the dialog's keys after a screen check (`via: "keys"`). The old `{ key, expect }` form still works: on a hook request
its keys map to a decision (`1`/`y`/Enter allow, `n`/Escape deny, digits pick an option).

**Stop** (`sessions.interrupt`). Ends the running turn: Escape into a Claude or Codex pane (checked: the session was
working), the gateway's interrupt for Hermes, a control request for headless. `{ ok, via }`.

**Keys** (`tmux.keys`, `tmux.send`) stay, for the terminal view only. Clients never offer them beside the
composer.

## Push

SSE `activity` (topic `activity`): `{ host, id, activity }` whenever a session's activity changes (coalesced to one
per session per 250 ms). Local hook and registry changes reach clients in well under a second; the board and summary
events follow as before. A client opening a session reads `sessions.get` once and then lives on `activity` and `turn`.

## Surfaces

The same shape everywhere: **one list, one session view, one composer.**

| Client | Change |
|---|---|
| Daemon | `core/activity.js` (the state, its sources, the request store and resolution), `hooks.ingest`/`hooks.status` ops, `drover hook`/`drover hooks` commands, `--settings` on Claude launches, `sessions.message` transports and `via`, structured `sessions.answer`, `sessions.interrupt`, `activity` SSE, board strips from activity, the bug fixes above |
| TUI | herder's frame: a sidebar (hosts or projects ▸ sessions with roll-up glyphs, then an attention list), the session in the main pane (chat, OpenCode style: user bar, markdown replies, one-line tool calls that expand, thinking folded), the composer with an `engine · model · host` line and a status row (spinner, elapsed, current tool, `ctrl+c stop`), requests replacing the composer (`y`/`n`, digits, ←/→ Enter), `term` tab (live pane, keys go through; `ctrl+]` back; inside local tmux, `J` jumps to the window), PROMPT and NAVIGATE modes, `ctrl+x` leader, `/` commands in the composer, a details panel from 120 columns, a phone layout at 64 columns or fewer; the workspaces become views in the main pane |
| Web | the drawer: Chat and Terminal tabs (Screen and the ttyd terminal merge; keys only there); one composer with no session/pane toggle; a Stop button while working; the request panel replaces the composer; receipts (`typed into the pane`, `queued`) on the sent turn |
| macOS / iOS / watch / menu bar | the same: no Session/Pane picker, the key row moves into Terminal (renamed from Screen), Stop, the request card from `activity.request` answered by `request` + `decision`/`answers` |
| Chrome / Safari, Deck | answer from `activity.request`; Deck shows the request's summary and its choices |
| MCP / skill | `drover_send` documents the transports; `drover_sessions_answer` takes `request`/`decision`/`answers`; `drover_sessions_interrupt`; the tmux tools say they are the terminal's, for what no verb covers |

## What we take from herder, and what we don't

Taken: state from events, not screens; approvals and questions as structured requests answered by id; one adapter
contract per engine so the clients never branch on engine; inline request panels; attention ordering and roll-up;
"done" per client; a TUI frame of sidebar + chat + details; PROMPT/NAVIGATE modes and a leader key; one-line tool
calls; OSC 52 copy; a phone layout.

Not taken: running Claude headless with `--permission-prompt-tool stdio` for every session. herder can, because its
agents never have a terminal; the owner here wants every agent in a tmux window running Claude's own TUI, and the hook
bridge gives the same structured approvals without giving that up. Drover's existing headless sessions can adopt the
control protocol later (approvals over stdio, `interrupt` as a control request) with the same `request` shape.

## Compatibility

Everything is additive. An older client ignores `activity` and keeps reading `lane`, `dialog`, `hash` and `keys`, which
the daemon fills for hook requests too; its `{ key, expect }` answers still land. An older daemon sends no
`activity`; new clients then fall back to what they show today (lanes and screen dialogs). Sessions with no hook keep
the screen path, labelled `source: "screen"`.
