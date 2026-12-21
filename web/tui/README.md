# drover tui

The terminal client for Drover: every agent on every host in one frame (Agents › Herd, where it lands), the fleet
manager one key away, and in the terminal what the web UI shows. Zero dependencies, Node 24, ESM, like the rest of
`web/`. Contracts: `docs/specs/2026-10-20-ux-overhaul.md`, and for
the workspaces, Prompts, the Wall, the Space and hover `docs/specs/2026-11-21-cohesion-overhaul.md`.

```
drover tui [--manager] [--thread T] [--from TARGET] [--url URL] [--view NAME|PATH] [--no-mouse]
drover manager popup [--independent | --thread T] [--fresh] [--width 85%] [--height 80%] [--client C]
drover manager keys [--install] [--key M] [--independent-key N] [--force]
```

## Workspaces

Seven workspaces, each answering one question (contract: `docs/specs/2026-11-21-cohesion-overhaul.md`). Digits pick
a workspace; the row under the tab bar shows its sub-views (a click switches, `<` `>` or Shift-Left/Right step
through them), and each workspace comes back on the sub-view it showed last (kept with the composer history in
`tui-history.json`).

| Key | Workspace › sub-view | Reads |
|---|---|---|
| 1 | Manager (`--manager` starts here) | `sessions.transcript {id: "manager", thread}`, `manager` and `turn` events; sends `sessions.message {id: "manager", text, wait: false, thread}` |
| 2 | Agents › Herd (the landing) | the board as below; per agent `agents.send`, `agents.answer`, `agents.keys`, `agents.read`, `agents.seen`, `agents.explain`, `agents.attach` (the older ops on an older daemon: [Agents › Herd](#agents--herd-the-agent-frame)) |
| | Agents › Lanes | `native.board` and `board` events (`fleet.summary` and `fleet` events on an older daemon); answers with `agents.answer {id, key, expect}` through the frame's helper (`sessions.answer`, then `tmux.answer`, on an older daemon) |
| | Agents › List | `sessions.list` per host |
| | Agents › Windows | `tmux.windows {classify: true}` per host |
| | Agents › Wall | the board's strips as live tiles: `tmux.captureMany {targets, lines, escapes: true}` per host (`tmux.capture` per tile on an older daemon); `sessions.lastReply` for a tile with no pane |
| | Agents › Space | the fleet in 3D (`views/space.js`; a placeholder until it lands) |
| 3 | Prompts › Mine, All | `prompts.list {q, via, hosts, limit, before}`; `launch.start` on `l` |
| 4 | Work › Pulls | `prs.list` (GitHub through the host's `gh`): `s` scope (yours and the ones asking your review, yours, asking your review, involving you), `t` state, `prs.get` for the selected one, Enter or `o` opens it in the browser |
| | Work › Features | `events.state` |
| 5 | Fleet › Hosts | `host.list`, the board's host counts, `host.facts` for the selected host, `host.probe` on `p` |
| | Fleet › Stacks | `docker.fleet` |
| | Fleet › Launch | `launch.profiles` (read-only) |
| 6 | Find › Search | `search.fleet` (`/` types the query) |
| | Find › Memory | `reflections.list` (every repo when no `DROVER_DEFAULT_REPO` is set) |
| | Find › Events | `events.tail`, refreshed after `mutation` events |
| 7 | Settings | `settings.get` (Enter edits a setting through `settings.set`, Space flips a yes/no, `u` removes a mute through `notify.unmute`; the toast says when the daemon kept another value, a volume brought into range) |
| | Session (Enter on a strip, a row, a tile or a prompt) | `sessions.get`, `sessions.transcript` with `since` every 3 s plus `turn` events (after `/api/follow`), `tmux.capture` every 1.5 s on Screen |

Every table: `j`/`k`, PgUp/PgDn, `/` filter, Enter (open, or details), `R` refresh, and `[` `]` change the host
for List and Windows. The detail pane sits beside the table at 120 columns and more, under it otherwise.

**A plugin's tables** (`core/plugins.js` `tui.tables`) join a workspace: the `workspace` a table names wins (with
`sub`, its sub-view id); else the alias of its own id (the APEX plugin's `mrs` is `work/mrs`, so MRs land in Work);
else the workspace of the view its `after` names (an older plugin naming only an old view id: `after: 'memory'` puts
it in Find); else Work. Inside the workspace it follows the sub-view `after` names when that one is there, else it
goes last (`workspaces.js` `placePlugin`).

### Old names (aliases)

`--view`, `go(id)` and the palette take a workspace (`agents`: the sub-view it showed last), a path (`agents/wall`)
or any old view id, which lands as the web UI's does. One exception at startup: `--view agents` (what `drover tmux
install` binds to its popup) opens Herd, the landing, whatever Agents showed last; `--view agents/lanes` still picks
Lanes, and inside a run `2` comes back to the sub-view Agents showed last.

| Old | New |
|---|---|
| herd, frame, agent | agents/herd |
| board | agents/lanes |
| sessions, survey | agents/list |
| tmux, windows, terminals | agents/windows |
| wall | agents/wall |
| space, 3d | agents/space |
| prompts, spool, requests | prompts/mine |
| prs, pr, pulls | work/pulls |
| features | work/features |
| mrs, mr | work/mrs (the plugin's table; Work without it) |
| fleet, hosts | fleet/hosts |
| stacks, docker | fleet/stacks |
| launch, profiles | fleet/launch |
| search | find/search |
| memory, reflections | find/memory |
| events | find/events |
| files | find (the web's find/files) |

### Agents: one selection

Herd, Lanes, List, Windows, Wall and Space are six renderings of the same board strips. The agent selected in one is
selected in the others, held by its strip key (`board.js` `stripKey`: the daemon's `host|id`, never a position): a
List row is its strip by session id on its host, a Windows row by its agent's session or its tmux window. A row that
is no agent selects none. In Lanes a selection carried from another view is drawn hollow (`▹`) and arms nothing:
answer keys act only on a strip selected in Lanes itself (`j`/`k`, Enter or a click), so switching sub-views can
never put a digit on a dialog. Herd likewise: a selection carried in moves its cursor and shows the agent, and its
digits answer only after Enter has put the frame in BLOCKED on that agent.

### Agents › Herd: the agent frame

`drover tui` lands here (`views/herd.js`, Herdr's shape). An agent is one thing everywhere: one state, one composer,
one way a message travels. The words and glyphs come from `../ui/agents.js`, shared with the web UI: needs you `◉`,
failed `✗`, done `✓`, working `●`, idle `○`, unknown `·`, ended `▪` (in ASCII `! x v * o . _`: a locale that is not
UTF-8, or `DROVER_ASCII=1`; `DROVER_ASCII=0` forces Unicode). A strip's state is its own `state`; an older board's
lane and run status are read the same way (`herd-model.js` `agentStateOf`). Lanes, Wall and Space draw the same glyph
and word, so does the state column of List and Windows for a row that is an agent on the board (a recent session
or a shell window keeps the daemon's own word), and every count says it in the same words (`herd-model.js`
`countsText`, the words of `summaryLine`, the manager left out): Lanes' header `1 needs you · 1 working · 5 idle on 2 hosts` (then `· 2 stalled`, the daemon's own
word for work that stopped, when it has any), the Wall's `1 needs you · 1 failed · 2 working · 2 idle`, the tab bar's
`◉1 needs you`. Lanes keeps its three lanes, titled Needs you, Working and Idle (a failed, done or ended agent sits in
Idle, its glyph saying which).

```
 ◉1 ✓1 ●2 ○3                  │ ◉ needs you  demo-build  claude · devbox · work:1 · demo
 ◆ manager                  up│   a permission dialog is on its screen  (decided by its screen)
                              │  chat   term   info
 ATTENTION                   2│  ...the transcript...
▌ ◉ demo-build              1m│
  ✓ api-migrate         devbox│
                              │
 PROJECTS                    7│
 ▾ ◉ demo             ◉1 ●1 ○1│
   ● demo-work          devbox│ ┌ needs a decision · 1m
 ▾ ● web                 ●1 ○2│ │ Do you want to proceed?
   ● web-lint            box-a│ │ ❯ 1 Yes
   ○ web-docs            box-a│ │   2 Yes, and don't ask again for npm test
                              │ └ 1-3 pick · Enter approve (1) · Esc deny · m write a message instead
  BLOCKED   1-3 pick  Enter approve (1)  Esc deny  m message  h list
```

**The sidebar** (`herd-model.js` `sidebarRows`, pure): the fleet as glyph and count, the manager pinned first (Enter
opens the Manager workspace), ATTENTION (needs you, failed, done: most urgent first, board order within), then GROUPS
by project; `g` steps to host and tmux session. A group shows its most urgent state's glyph and its counts and folds
(`h`, a click; kept in `tui-history.json` with the grouping). Each row puts a hint at the right edge: how long a
blocked agent has waited, else its host (its project when grouped by host). A name wins over its hint when the
sidebar is narrow. The cursor is held by the strip's key and stays on its agent when the board re-sorts; an agent
that leaves ATTENTION takes the cursor to its row under GROUPS, one folded away to its group. `/` filters by name,
host, project, engine or window, `b` `w` `d` `i` show only blocked, working, done, idle (toggles); a filter opens every
group.

**The main pane** (`views/agent-pane.js`): a header (glyph and word, name, engine, host, tmux window, project, the
one-line why when the state is not plain working or idle from the engine, and what it is doing now: a working agent's
tool in flight where the board carries it, else the board's own line for it, and for how long; `herd-model.js`
`nowLine`), the tabs chat | term | info (chat only
with a transcript, term only with a terminal; a window with no transcript opens on term), and ONE composer. chat is
the session view's transcript, term reads the terminal (`agents.read {source: "screen", mark: false}` every 1.5 s
while shown), info is `agents.explain` as lines (which signal decided the state and why, what the transcript, the
screen and the engine say, and where a message and a `/command` would go, then its tmux pane, its session and the command
that resumes it in a terminal of your own, `herd-model.js` `resumeCommand`). Opening an agent calls `agents.seen` once.
Done is news only for agents the owner is not looking at: while an agent is on screen (the pane with Herd in front, the
phone's full-screen agent, a session view in front), a turn it finishes calls `agents.seen` once for that finish (its
key and when it finished: `herd-model.js` `finishKey`, `agent-send.js` `seeFinish`), not on every board, so it settles
to idle. The finish an agent showed when it came on screen (the cursor arriving on a done agent) stays news until it is
opened; every other agent stays done in the sidebar.

**The tab bar's count** (`herd-model.js` `needYou`) is the frame's own, from the same strips as the sidebar's summary
and in the same words: `◉2 need you`, with room `◉2 need you · ✗1 failed · ✓1 done` (a zero part left out),
`nothing needs you` at none, never "waiting". A click on it opens Herd with the first agent that needs you under the
cursor, in NAVIGATE: shown, nothing armed.

**Sending** (`agent-send.js`, the one send helper every view uses: Herd, the session view, `r` replies, the
manager's strip of what needs you). Enter calls `agents.send {id, text, host}`; the daemon picks the inbox or the terminal by one
rule, and a receipt line under the composer says what happened for 6 s:

| Receipt | When |
|---|---|
| `sent · inbox` | delivered to its inbox (with the agent's name when the daemon handed it to another) |
| `sent · typed into its terminal` | no inbox, typed into its pane |
| `queued: it reads it at its next step` | it is working; the inbox holds it until its turn ends |
| `ran /compact in its terminal` | a `/command` goes to the terminal, where the engine runs it |
| `sent · typed into its terminal: its inbox failed (why)` | the inbox refused and the daemon fell back (in the warning colour) |
| `not sent: <reason>` | refused; the text stays in the composer |
| `queued: it reads it after its question is answered` | a message to a blocked agent: it waits in the inbox (`m`, or one that turned out to be blocked, in the warning colour, with its ask back in the composer's place) |

**BLOCKED.** An agent whose ask is answered with keys (a dialog on its screen, a held tool, an engine asking for
keys) has its composer replaced by the ask: the question, the numbered options and the keys. Only the ask the last
frame drew is armed, and its digits, `y`/`n`, Enter and Esc go out as `agents.answer {id, key, expect}` with that
frame's screen hash, so a dialog that changed in between is refused by the daemon, never answered blind. The ask is
armed only once Enter (or a click) has opened that agent; the cursor arriving on it arms nothing. `m` writes a message
instead: it waits in the inbox and is read once the dialog is answered (sent with `queue: true`, which a daemon that
still refused the inbox needs). A message to an agent that turned out to be blocked between frames waits the same way,
and its ask takes the composer's place again. A send refused because a dialog came up (a `/command`, or an agent with
no inbox) switches the pane to that ask at once and keeps the typed text (`m` then sends it after the dialog).

A dialog its hook holds (a **request**, where `drover integration answers on`) is shown as the request instead of the
dialog's keys: an approval's tool, summary and detail (the whole command or diff, eight lines and then how many more)
with `y` allow and `n` deny, a question's options with their digits and Esc to dismiss it. It goes out as
`agents.answer {id, request, decision | answers}`, answered by the request's id, never by a key, and the receipt line
says what was done (`allowed Bash`, `answered: Pear`) or why it was refused (`not answered: that request was already
settled`), after which the board is read again. A question that takes several answers (several questions, or boxes to
tick) is answered on its card in the browser or in its terminal (Ctrl-T); a deny with a note, or an answer in your own
words, is the browser's too.

**Modes**, named by a coloured badge at the left of the footer:

| Badge | Keys |
|---|---|
| NAVIGATE (the sidebar) | `j` `k` ↑ ↓ move, Home, End/`G`; Enter, `l`, → or `o` open and type to it (a group: fold or unfold; on the term tab Enter is TERMINAL); `h` ← fold the group; `/` filter; `b` `w` `d` `i` state toggles; `g` grouping; `a` jump to its tmux pane; `x` then `x` within 4 s interrupts (`agents.keys` Escape); `s` marks it seen; `r` refreshes; Tab / Shift-Tab chat, term, info; Ctrl-T chat and term; PgUp/PgDn scroll the pane; Esc clears the filters (on a phone: back to the list); the digits and the other global keys as everywhere |
| PROMPT (the composer) | Enter sends (on the term tab, Enter on an empty composer is TERMINAL); Shift-Enter or Ctrl-J a new line; the composer's editing keys; Esc back to NAVIGATE (out of a queued message: back to the ask); Tab, Ctrl-T, PgUp/PgDn as above |
| BLOCKED (the ask) | the ask's keys (digits, `y` `n`, Enter, Esc; a request: `y` allow, `n` deny, a question's digits, Esc dismiss); `m` a message for after it; `i` on the term tab: TERMINAL; `h` ← back to the sidebar; Tab, Ctrl-T, PgUp/PgDn. Nothing else types or switches: a stray digit never changes the workspace |
| FILTER (the sidebar's `/`) | type; Backspace; Enter keeps it; Esc drops it; ↑ ↓ back to the list |
| TERMINAL (the term tab, live) | every key goes to the agent's pane, Ctrl-C, Ctrl-G, Esc, Tab and the digits included; Ctrl-\\ is the prefix: then Esc (or `q`) leaves, `a` jumps to its tmux pane, Ctrl-\\ sends one Ctrl-\\ |

**TERMINAL: the term tab, live** (`live-term.js`, Herdr's terminal mode). On the term tab Enter (from the sidebar, or
an empty composer's Enter; on a blocked agent, whose Enter opens its ask, `i` there) makes the tab the agent's real pane,
shown live and typed into directly; `l` still opens the composer. Every key goes to the pane through `agents.keys`
(`tmux.keys` on an older daemon). Typed characters are batched, one call per pause in the typing, as one tmux key per
character, so a typed word such as `Enter` or `Up` is typed and never pressed (the daemon's raw-keys op has no `-l`);
a named key (Enter, an arrow, Ctrl-C, Esc) goes in a call of its own, in order; a paste goes as one bracketed paste
(`tmux.send {enter: false, force: true}`). While the mode is on the pane is read about 4 times a second
(`tmux.captureMany` with its colours, else `agents.read`), its bottom shown as it is; off, the term tab reads as before
(every 1.5 s, plain) and nothing else is read. The composer and the ask make way for one row that says how to leave.

These keys are the owner's own: the terminal UI names no actor, so the daemon takes them as the owner's, and a dialog
the owner's delegate holds takes them as it takes any of the owner's keys (the hold guards agents, the manager and MCP
callers, never the owner). Any dialog takes the keys, as tmux would: the ask's hash-guarded answer is the BLOCKED
mode's. A call the daemon refuses all the same (an older daemon, a pane that is gone) is shown in the footer (`not
typed: …`), the frame stays in TERMINAL, nothing is retried or sent another way, and what was typed before the refusal
came back is dropped rather than typed after it.
An agent with no pane has no term tab and no TERMINAL mode. Switching agents (a click in the sidebar), another tab,
leaving Herd and the agent leaving the board (or losing its pane) all end it; every call names the agent it was typed
for and is dropped once that agent is gone, so nothing is typed into another agent or into nothing. Ctrl-\\ then Esc
leaves to the sidebar; on a phone the agent stays open full screen (PROMPT), and the mode works there the same, full
screen, with a `‹ leave` button.

Limits: the pane keeps its own size (it is not resized to the frame), so wider lines are cut and a taller pane shows
its bottom; the cursor is not drawn; the scrollback is not scrolled (Ctrl-\\ then `a` jumps to the real pane for
that); a key the terminal sends that `keys.js` does not name (some function and media keys) is not sent; the mouse is
not passed to the pane.

**Go to: Ctrl-G anywhere** (`views/goto.js`) opens a box over the screen listing every agent on every host but the
manager, most urgent first; typing ranks them by name, host, project and engine (the palette's fuzzy score). Tab and
Shift-Tab step the state filter (all, then blocked, working, done, idle; a click toggles a chip). Herdr filters on bare
letters while the box is empty; here they always type, because agent names start with those letters. Enter or a
click opens the agent in Herd with its composer focused (or BLOCKED on its ask). The palette's agent entries do the same.

**Jump: `a`** (`jump.js` `jumpPlan`, pure, given `agents.attach`): on this machine inside tmux, `switch-client -t
<window>` then `select-pane -t <pane>`; in the manager popup, the client that opened it switches and the popup hides;
on another host, a new tmux window `ssh -t <host> tmux attach-session -t '<window>'` (in the session the owner looks
at, from the popup); outside tmux, a toast with that command, copied with OSC 52. Host and window names are checked
before anything runs.

**A phone** (64 columns or fewer, `herdLayout`) shows the list or the agent, never both. Enter opens the agent full
screen with a two-row header (`‹ back`, glyph, name / state, engine, host, the tabs) and a button bar (`‹ back`, `term`
or `chat`, the ask's keys or `type`); Esc or `‹ back` returns. Wider, the sidebar takes 22, 26 or 30 columns (at 80,
90 and 110 columns and more).

**Mouse.** A click on a sidebar row selects and opens it (the manager row opens the Manager), on a group header folds
it, on a tab switches it, on an option of the ask presses it once the agent is open (the ask the frame drew, as its key
would); the wheel
scrolls what is under it; hover highlights and never selects.

### Prompts

Every prompt typed into an agent on any machine, verbatim, newest first: when, host, engine, project, via and the
text on one line; the detail pane holds the whole text as typed (wrapped, never read as Markdown), the session, cwd,
label and time. Mine sends the "a person sent it" set (`via: typed, queued, drover, headless`), All adds `peer`
(agents to agents); `v` switches. `/` filters what is loaded at once and asks the daemon (`q`, every word must match)
a moment after the last key and on Enter, so older prompts match too. `[` `]` one host (`hosts: [name]`), then every
host. `j` past the last row reads the next page (`before`: the last id). Enter opens the session (its strip when the
board has it, else a session view by id on its host); `y` copies the text with OSC 52 (inside tmux wrapped in its DCS
passthrough, which needs `allow-passthrough on`, and sent bare too for `set-clipboard on`); `l` opens a launch
prompt with the text to confirm or edit, Tab picks the host, Ctrl-E the engine, Enter calls `launch.start {engine,
mode: "tmux", prompt, cwd, host}`. A `mutation` or `turn` event reads the newest page again, at most every 5 s, only
while the view is shown; the selected prompt stays selected.

### Wall

A grid of live tiles, one per strip, in the board's own order: needs you, working, idle, the newest first. A tile is a
border in its lane's colour (heavy when selected; the border of a tile that needs you alternates bright and dim at 2 Hz while the
Wall is in front) around a header (lane dot, name, host, the state spelled out and its age: `idle 2h`, `working 3m`,
`failed 4d`), what the agent's pane says, and a footer (the engine and the working directory; on a tile that needs you
what it asks). The header counts the board in the agents' words: ` Wall  1 needs you · 1 working · 1 idle   Active 3`.

**A tile is what the agent said, not its status line.** The bottom rows of a Claude Code or Codex pane are always the
same furniture: the input box, the status line, the mode line, a notice. A tile that drew the bottom of the pane drew
only those. `ui/pane-content.js` (shared with the web Wall) takes the capture (`tmux.captureMany` with escapes, parsed
by `ui/ansi.js` into styled segments, so no escape from a pane reaches the terminal) and leaves the furniture out,
keeps what was typed and not sent, drops tips, and joins the prose the agent wrapped at the pane's width back into
lines. Those lines then wrap to the tile at a space, with a hanging indent and their colours, so nothing is cut at the
tile's edge; a rule, a box or a table row keeps its shape and is cut. The text starts at the top of the tile; when it
does not fit, its end is shown. A dialog is never cut (it is what the pane asks), and a pane the reader does not
recognise (a shell) is shown whole. `c` shows the panes as they are, furniture and all, and back.

**Scopes.** Active (the default): what needs you, what works, and what went idle within a day. Live: needs you and working.
All: every agent on the board. A program's run with no pane (`claude -p`, the Agent SDK: it lives for seconds) is only
in All; what needs you is in every scope. `f` steps through them (`F` back); the header says how many of the board
the scope shows. `/` filters by name, host, engine, directory or window.

A strip with no pane shows its agent's last reply as Markdown (`sessions.lastReply`, for the tiles on screen only:
every 8 s while it works, every minute otherwise), else its own last lines. Only the tiles on screen are captured, one
call per host per refresh, every 2 s (every second zoomed), and nothing while another view is in front. A failed
capture keeps the last one, marked stale. On its own the grid is the sparsest that shows every tile while tiles stay
comfortable to read (36x8 at least); when they cannot all be shown that way, the densest comfortable grid, and the
rest scroll (the wheel, or the arrows); `+`/`-` step from 1x1 to 6x5.

## Keys

| Where | Keys |
|---|---|
| Everywhere | `1`-`7` a workspace when no text box is focused; `<` `>` (or Shift-Left/Right) the workspace's sub-views; Tab / Shift-Tab next and previous workspace (in a session: its tabs); `:` or Ctrl-P the command palette (every workspace and sub-view, "Agents › Wall", found by its old names too); `?` or F1 help, grouped by workspace; Esc back; `q` quit (hide, in a popup); Ctrl-C clears a text box, else quits; Ctrl-L redraws; Ctrl-Z suspends |
| Manager composer | Enter sends; Ctrl-J or Alt-Enter new line; Up/Down rows, then history; Ctrl-A/E/U/W/K, Alt-B/F; paste keeps newlines; PgUp/PgDn scroll; Tab completes a slash command; Esc leaves it |
| Manager, Esc pressed | `i` or Enter types again, `j`/`k` scroll, `w` selects what needs you: left and right choose, digits, Enter, Esc and y/n press that dialog's keys, `o` opens it, `r` replies |
| Agents › Lanes | `j`/`k` select; on a strip that needs you selected here, digits, Enter and Esc answer it (a strip carried from another view: Enter picks it here first); Enter or `o` opens; `r` replies with a message; `/` filters |
| Agents › Wall | arrows or `h` `j` `k` `l` move; `f` `F` the scope (Active, Live, All); `/` filters; `+` `-` density; `z` or a second click zooms the tile to the whole view, Esc unzooms; `c` the panes as they are, and back; Enter or `o` opens; `r` replies; `R` refreshes |
| Prompts | `/` words (the daemon matches them); Enter or `o` opens the session; `y` copies; `l` launches a new agent with the prompt; `v` Mine / All; `[` `]` host; `j` past the end reads older ones |
| Agents › Herd | see [the modes](#agents--herd-the-agent-frame): NAVIGATE, PROMPT, BLOCKED, FILTER, TERMINAL (Ctrl-\\ then Esc leaves) |
| Go to (Ctrl-G anywhere) | type to rank; Tab / Shift-Tab the state filter; ↑ ↓ choose; Enter opens it in Herd; Esc closes |
| Session | Tab cycles Chat, Screen, Info; `j`/`k` select, Enter expands a tool group (again: all output); `a` jumps to the answer card, whose keys answer; `r` or `i` types (through the one send helper: the daemon picks inbox or terminal, the toast is the receipt); `t` or Ctrl-T switches Chat and Screen; `K` then a key sends that key to the pane. The inbox/pane toggle and `F` (force a paste a dialog refused) are gone: a refused send says why, and the text stays |
| Mouse | a click on a workspace tab goes there (" drover " opens the palette, the count Agents › Herd on the first agent that needs you), on a sub-tab to that sub-view; on a key hint in the bottom bar presses that key (not a range like `j/k` or `1-7`); on a row, a strip, a tile, a chat item or Chat/Screen/Info selects it, a second click opens it (Enter; on a tile: zooms); on a composer types there, the cursor where you clicked; on a palette entry runs it, outside the palette or help closes it. The wheel scrolls. Shift-drag still selects text in most terminals; `--no-mouse`, `DROVER_TUI_MOUSE=0` or the palette's "Mouse: off" leave the mouse to the terminal |
| Hover | with the mouse on, the row, strip, tile, tab, sub-tab, key hint or palette entry under the pointer is drawn on a light tint (style `hover`, underlined with no colour or 16 colours), and the bottom bar previews it on the right while no toast is up (a prompt's text, a strip's or tile's last line, an event's summary). Hover is information, a click is action: it never selects, so it can never arm an answer key |

Slash commands in the manager: `/thread <name>`, `/threads`, `/look [target]`, `/sweep`, `/status`, `/model`,
`/effort`, `/settings`, `/board`, `/help`, `/quit`.

Model and effort. They are settings, never chat text: each becomes one `openclaw.settings*` op for the thread you
are on, and the answer is a local note. `/settings` (or `/model`, `/effort` with no argument) prints DEFAULT (what the
manager runs with, and whether that is the install template's or one you saved), EFFECTIVE (what the next message
of this conversation runs with) and whether an OVERRIDE is active, then the model catalog with each model's efforts.

| Command | Does |
|---|---|
| `/model <name>` | this conversation only: that model (`provider/id`, a unique id or a unique part of one) |
| `/effort <level>` (also `/think`, `/thinking`, `/think:<level>`) | this conversation only: off minimal low medium high xhigh adaptive max ultra, as the model lists them |
| `/model default`, `/effort default` (also `reset`, `inherit`, `clear`) | clear that override; the conversation inherits the default again |
| `/settings reset [model\|effort\|all]` | clear this conversation's override |
| `/settings default model <name>`, `/settings default effort <level>` | change the manager's saved defaults (live config through `openclaw config set`; `drover manager setup` keeps them) |
| `/settings default reset [model\|effort\|all]` | put the saved defaults back to what the install template says |
| `/settings help` | this table, in the composer |

Tab completes the command, then the model or effort from the choices of the last answer (the first Tab asks).
An override belongs to the thread you are on: main is shared by the owner's clients, `/thread side` has its own, and
an agent's conversation is never touched. A value the catalog or the model does not allow is refused with the choices and
nothing changes. Changing the defaults is for the owner's own clients; the manager and agents cannot.

Answer keys act only on what you selected: Lanes arms only a strip selected there, and that starts empty every time
it is shown (an agent selected in List, Windows, Wall or Space is shown but arms nothing), the manager needs `w`, a
session needs the card selected. A digit pressed to switch views can never approve or deny a prompt.
The mouse keeps both: the wheel scrolls without selecting anything, and a click on a dialog's option or key
answers only on a second click, once the first has picked the strip, through the same guard as the key.
A selection is held by the strip's key, never by its position (lanes re-sort on every board event), and goes away
with the strip: nothing is then pressed, for it or for any other. A press acts on the strip exactly as the last
frame drew it and carries that frame's screen hash, so a dialog that changed in between is refused by the daemon
(the refusal and its reason show in the footer and the board refreshes). A session view finds its strip on its own
host only, by the session first and by its window second.

## Layout

| File | What |
|---|---|
| `main.js` | flags, the daemon target, the terminal, the app |
| `app.js` | the connection (ops, SSE with topics `board,alerts,turn,manager,mutation`), capabilities learned from "unknown op", the shared board and agent selection, key routing, the tab bar, the sub-tab row and the footer, hover, overlays, popup-aware hide and quit |
| `workspaces.js` | the seven workspaces and their sub-views, the alias table, where a plugin's table goes |
| `herd-model.js` | pure: the glyph set, a strip's one state, the sidebar rows, cursor, filters, groupings and row drawing, the layout at a width, the tabs, the ask, explain as lines, the go-to ranking |
| `agent-send.js` | the one send helper (`agents.send`, else the same rule here through `sessions.message` or `tmux.send`), its receipt words, and answer, keys, screen, seen, explain, attach with their older-daemon fallbacks |
| `jump.js` | pure: the tmux steps for `a`, and which client a popup was opened from |
| `live-term.js` | TERMINAL mode: a key event as what goes to the pane (`paneKey`, pure), the batching and the send queue, the live reads |
| `term.js` | raw mode, the alternate screen, bracketed paste, no autowrap, the mouse (SGR, modes 1000, 1003 and 1006: clicks, the wheel and motion), OSC 52, resize, suspend, a restore on every exit path |
| `keys.js` | the streaming key decoder (CSI, SS3, xterm modifiers, CSI u, Alt, bracketed paste, SGR mouse reports including motion, sequences split across reads; a lone ESC is final after 40 ms) |
| `width.js` | display width per grapheme cluster (CJK, emoji, ZWJ, flags, VS16, combining marks), truncate, fit, wrap, sanitize |
| `style.js`, `screen.js` | named styles at the terminal's depth (truecolor, 256, 16, none with NO_COLOR); frames rendered to the exact width, written as one synchronized update of the rows that changed |
| `client.js`, `sse.js` | node:http client for ops and the stream; the token only in the Authorization header |
| `chat.js`, `markdown.js` | the shared chat rendering rule: tool groups by verb with summaries and results, Markdown text, senders, the answer card |
| `convo.js` | one manager thread merged from the echo, the async answer, the stream and the turn events, each turn once |
| `board.js` | strips, lanes, `stripKey` and `stripFor` (a session or window to its strip), the keys a dialog takes, the answer plan and its fallback |
| `composer.js` | the multi-line editor |
| `popup.js` | `drover manager popup` and `keys` |
| `views/` | herd (the frame) with agent-pane (its main pane) and goto (Ctrl-G), manager, board (Lanes), session, the generic table and the table definitions, prompts, wall (its tiles, scopes and pane reading are shared with the web Wall: `../ui/wall-model.js`, `../ui/pane-content.js`), space, overlays |
| `test-support/` | a fake daemon and private tmux servers for the end-to-end tests |

Startup: the first frame is drawn before anything is asked of the daemon, about 60 to 120 ms after launch; data
fills in as it arrives. History stays bounded however long a view runs: a session view keeps the newest turns (what it
asked for plus 500), the manager the newest 400 (never a reply in flight), and neither trims while you are scrolled
up reading. Redraws are coalesced to at most one per 16 ms, and only changed rows are written, so a
streaming reply costs a row or two per delta. Text from transcripts and panes is sanitized before it is drawn: no
escape sequence or control character from data reaches the terminal.

## Chat text

`chat.js` and `markdown.js` turn a transcript into rows no wider than the screen: paragraphs (a source line break stays a line break), headings, lists, quotes, fenced code, and inline code, bold, italic, strikethrough and links.

A pipe table is a header row directly over a delimiter row (`| --- | :---: | ---: |`), then the body lines that contain a pipe. It is drawn in a box: bold headers, the delimiter row's alignment, inline Markdown inside the cells. An escaped pipe (`\|`) and a pipe inside a code span stay in their cell. A short row is padded out to the header's column count. When the table is wider than the screen, the widest columns narrow to one shared cap and their cells wrap, with a rule between rows that took more than one line. When the screen is too narrow to box without breaking a word (a column narrower than its longest word, and that length is counted at most 12), each row is drawn as `header: value` lines instead. A pipe line that is not part of such a table is drawn as text. A delimiter-shaped line on its own becomes a line of `┼`, which is what a real table's delimiter row used to do before it was recognized.

## Older daemons

A daemon from before the UX overhaul still works: `native.board` "unknown op" switches the board to `fleet.summary`
(and the stream to the `fleet` event), `sessions.answer` falls back to `tmux.answer` on the strip's window, and a
manager message that comes back with `reply` (the old blocking call) lands in place of a "waiting for the reply"
line. Threads need a current daemon (an old one answers on main). Without `tmux.captureMany` the Wall asks
`tmux.capture` once per visible tile (plain text, and it says so: with no colours a typed draft cannot be told from
a placeholder, so the input box is left out whole); without `sessions.lastReply` a tile with no pane shows the
board's own lines; without `prompts.list` Prompts says the daemon predates the prompt spool.

Without the `agents.*` ops (the first "unknown op agents.…" is remembered for the connection) Herd and every send
work as before the one-agent change: a send applies `ui/agents.js` `sendPlan` here (a `/command` to the terminal with
`tmux.send`, a message to the inbox with `sessions.message`, a dialog on its screen refuses unless queued), an answer
is `sessions.answer` (then `tmux.answer`) with the same hash, keys are `tmux.keys`, term is `tmux.capture`, `s` says the
daemon cannot mark agents seen, info shows the strip's own fields, and `a` reads the window from the strip's `tmux`.

## The same words on every surface (`cohesion.js`)

Pure helpers the views share, each falling back to what the TUI showed before when the daemon sends none of the new
fields. Attention: the counts on screen come from the strips in the agents' words (the tab bar, Lanes' header and the
Wall's, [Agents › Herd](#agents--herd-the-agent-frame)); of the daemon's `attention` from `native.board` only `stalled`
is shown, in its own word: `· 2 stalled` in Lanes' header, and "nothing needs you · 2 stalled (Agents › Herd)" in the
manager view, where stalled work is opened from the frame. Freshness: "live"
only while the stream is open, the last read worked and the payload is under a minute old; else "reconnecting" or "last
updated 3 min ago", the last good rows stay, and a host that did not answer is named ("box-a: last known 3 min ago",
its strips dimmed). Identity: a session's title, then `folder · host` (the daemon's `identity`, `sessionTitle` on a prompt
row, else the row's own fields) in Lanes, Sessions, Prompts and the manager's strip of what needs you. Focus: opening a session calls
`focus.set` (source `tui`); a `focus` event from another surface shows "Opened in mac: <name> (Ctrl-O jumps)" in the bottom
bar and never moves the TUI by itself. The manager view waits (up to 5 s) for the first board before its first read, says
"connecting to the manager…", keeps its conversation when the manager's host stops answering ("Manager host box-a
unreachable, retrying"), shows the sent message at once with a live elapsed time, streams `manager` deltas, polls the
transcript every 3 s when no event comes within 20 s, and words `/sweep` as "Sweep requested", then "Sweep accepted by the
manager". A 401 re-reads the token file and retries once.

## The popup

`drover manager popup` runs `tmux display-popup -E` on the client (with `-s` and `-S` set to the colour `terminal`
on tmux 3.3 and later: tmux 3.8 greys a popup by default, and `default` in a style inherits that grey), with a
nested tmux client inside attached to a
persistent session (`env -u TMUX tmux -S <socket> new-session -A -s drover-manager ...`), so the same manager, with
its scrollback and draft, shows over every window. The session is created first, detached, at the popup's size,
with `status off`, `DROVER_TUI_POPUP` and `DROVER_TUI_SESSION` in its environment (so `q` hides instead of
quitting), and `@drover-from` set to the window it was opened from at every open (what `/look` captures). Its
`key-table` is `drover-manager`, an empty table, not `root`: the nested client is a client of the owner's server, so
a root binding such as `bind -n M-s switch-client -n` would otherwise move it off the manager onto another session,
drawn inside the manager's frame. Keys no table binds go to the TUI, and the prefix still works, so prefix + g hides it.
`--independent` uses thread `win-<window id>` and session `drover-manager-win-<n>-<hash>`; `--fresh` runs the TUI
straight in the popup. Invoked from inside a manager session it detaches instead, so one binding toggles. A thread
name tmux takes as it is keeps its session name; one that had to change carries a hash of the exact name, so two
threads never share a session, and each session records its thread (`@drover-thread`): a popup refuses to attach to
a session that holds another thread (or, for a thread other than main, one from before the mark).

A session is attached only when it runs the manager. The TUI sets `@drover-tui-pid` on its session to its own pid when
it starts; the popup reads, per session, `#{pane_dead}`, `#{pane_pid}`, `#{pane_current_command}`,
`#{pane_start_command}` and that option, and treats the manager as live only when the pid is alive and is the pane's
process or runs under it (`ps -o ppid=` walk; a recycled pid is not under a new pane). tmux-resurrect restores a manager
session as a pane running `cat <old screen>; exec zsh`, with the session's options but without the TUI: that, a dead
pane, or a pid that is gone is repaired in place (`set-option -u @drover-tui-pid`, `respawn-pane -k` with the same
argv and `-e` environment a new session gets, then the options again) and then attached; `drover manager popup
--dry-run` prints the plan with `repair` naming why. A session with no marker at all (a TUI from before it existed) is
judged by what its pane runs. The thread check above applies to a live session only; a repaired one is re-marked for the
thread asked for. Keeping the sessions out of resurrect's save files: `skills/drover-manager/SKILL.md`.

tmux 3.7c expands no formats in display-popup's command or its `-e` values, so the command resolves the client,
pane, window and socket itself and passes literals; the binding's `run-shell` expands `#{client_name}` and
`#{pane_id}`. display-popup blocks until the popup closes, so it is started detached and only an early failure is
reported. Exact targets: `=name` for session targets, `=name:` for set-option and show-options (a plain name is a
prefix match there and can land on another session).

`drover manager keys --install` writes `~/.config/drover/manager.tmux.conf` and source-files it into the running
server. It never edits `~/.tmux.conf`; to keep the binding, add `source-file -q ~/.config/drover/manager.tmux.conf`
to your `~/.tmux.conf`. The defaults are `prefix + g` (shared) and `prefix + G` (this window's
own); stock tmux leaves G free, and binds g only from 3.8 on (its floating-pane move menu, a default `--install` replaces). It replaces tmux's own default for a key but refuses a binding someone chose unless
`--force`, and names free keys.

## The view interface

What every view (and the coordinator's `views/space.js`) implements, and what the App gives it.

| A view has | |
|---|---|
| `constructor(app)` | `id`, `title` |
| `show({ back })`, `hide()` | shown in front (`back`: coming back from a session it opened), sent away; stop timers in `hide` |
| `render(width, height)` | exactly `height` rows (`ui.js` `block`); a row is a string, `[[text, style, bg?], ...]` or `{ segs, bg }`; a style is a name from `style.js` `THEME` or an object `{ fg, bg, bold, dim, italic, underline, reverse }` with colours as `#rrggbb` (any depth: the screen maps them to 256, 16 or none) |
| `key(ev)` | true when it took the key (else the App's keys run: digits, `<` `>`, Tab, Esc, `q`) |
| `mouse(ev)` | `ev` is `{ kind, button, x, y, shift, alt, ctrl, wheel? }` with `y` counted from the view's first row; `kind` is `down`, `up`, `drag` (a button held), `wheel` or `move` (no button: mode 1003). For `move` return true only when what is hovered changed (motion comes hundreds of times a second; true redraws, false draws nothing); a move never selects |
| `hints()` | the bottom bar's `[text, style]` segments (`ui.js` `hints`) |
| optional | `hoverPreview()` the one line the bottom bar shows for what is hovered; `cursor()`; `inputActive`; `clearInput()`; `onEvent(type, data)` stream events; `onBoard()` a new board; `onSelect(key)` the agent selection changed; `setMode(mode)` a sub-view with a mode (Prompts Mine/All); `onFrame(now)` before an animation frame |

| The App gives | |
|---|---|
| `app.board` | `{ strips, hosts, totals, manager, loading, error }`: strips in board order (`board.js` `boardOrder`), hosts as `{ name, up, waiting, working, idle, error? }` |
| `app.agentSel`, `app.selectAgent(key)`, `app.selectedStrip()` | the selected agent's strip key (`board.js` `stripKey(strip)`) or null; select one (or none) everywhere; its strip as the board has it now |
| `app.hostLabel(host)`, `app.frontHost` | a strip's host as a person reads it ('local' is this machine's name) |
| `app.invalidate()` | ask for a frame (coalesced: at most one per 16 ms, only changed rows are written) |
| `app.animate(view, fps)` | frames while the view is in front (`view.onFrame?.(now)` then a redraw), `0` stops; the timer skips frames while another view is in front |
| `app.hover` | `{ x, y }` screen position of the pointer (the bars use it as they draw) |
| `app.openStrip(strip)`, `app.openSession(target)`, `app.replyTo(strip)`, `app.answer(strip, key)` | the session view, a reply prompt, a guarded dialog key |
| `app.go(id)`, `app.where()`, `app.copy(text)`, `app.toast(text, style, ms)`, `app.client.call(op, args)` | show a workspace or sub-view by any name; `"agents/wall"`; OSC 52; the footer toast; an op |

## Tests

```
cd web && node --test test/tui-*.test.js
```

Pure: width, keys, rendering and the differ, the chat rule and Markdown, the board and answer keys, the manager
stream merge, the composer, the client and SSE parser, the popup plan and the bindings, the mouse in every view
(`tui-mouse.test.js`), hover (`tui-hover.test.js`), the workspaces, aliases and the shared selection
(`tui-workspaces.test.js`), Prompts and the Wall against the fake daemon (`tui-prompts.test.js`, `tui-wall.test.js`),
the agent frame (`tui-herd.test.js`: the sidebar model at every width with wide names, the send helper and its
receipts on a current and an older daemon, the jump plan, the modes, BLOCKED with its hash, a refused send turning into
the ask, go-to, the phone layout and the mouse in a stub app, TERMINAL mode (the keys and their batching, a held dialog's
refusal, no mode without a pane, the live reads only while it is on, the phone), and the real `drover tui` landing on
Herd and typing into a pane in TERMINAL mode in a private tmux).
End to end
(`tui-e2e.test.js`, `tui-popup.test.js`): the real TUI at 160x45 in a private tmux server (its own socket
directory, `-f /dev/null`, a scratch HOME) against the fake daemon in `test-support/`; the popup with nested
private servers, an outer pane holding a client of the inner one. Mouse reports go in as the bytes a terminal sends
(`send-keys -H`; motion as the SGR any-motion report `\x1b[<35;x;yM`): into the TUI's pane directly, and for the popup into the outer pane, so the inner server takes them
as its client's mouse and passes them through the popup to the TUI. Nothing in them reaches the user's tmux server
or a real daemon. `node web/tui/test-support/fake-daemon.js --state DIR [--old] [--herd]` serves the same synthetic
world for trying the TUI by hand (`DROVER_STATE=DIR drover tui`); `--herd` adds a done agent and agents on a second
host (box-a), `--old` makes it a daemon from before the `agents.*` ops, `--log FILE` keeps every call in FILE. Its
raw keys type into a pretend pane that its captures show, and a test can make it hold an agent's dialog (`held(id)`).
