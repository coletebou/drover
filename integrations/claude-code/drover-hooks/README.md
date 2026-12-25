# drover-hooks

A Claude Code plugin that tells Drover what a session is doing: a turn started, ended, failed, or stopped on a question.
Drover then knows the session's state from the session itself and reads its terminal only as a fallback and as the check
on a block. Without it Drover still works, by reading the engine's status, the transcript and the screen; with it the
state is decided by the agent's own word and the busy panes stop being read.

It is nine hooks that run one POSIX shell script, [`hooks/report.sh`](hooks/report.sh). It needs `sh`, `awk` and `date`,
and nothing from Drover: no daemon, no Node. Why it exists and how the state is decided:
[docs/specs/2026-12-20-one-agent.md](../../../docs/specs/2026-12-20-one-agent.md), and "Agents that report" in
[web/README.md](../../../web/README.md).

## What it writes

Each call replaces one small file, `<state dir>/reports/<session id>.json`, where the state dir is `$DROVER_STATE` or
`~/.local/state/drover`:

```json
{"v":1,"session":"<session id>","state":"blocked","event":"permission","at":1766200000,"message":"Bash","pane":"%40","agent":"claude"}
```

| Field | What it is |
|---|---|
| `state` | One of `blocked`, `working`, `idle`, `error` |
| `event` | The moment, one word: `start`, `prompt`, `ask`, `answered`, `permission`, `elicitation`, `idle`, `stop`, `failed` |
| `at` | When, in epoch seconds |
| `message` | The name of the tool that asks (`Bash`, `AskUserQuestion`), only when the name is plain letters, digits and `. : _ -` |
| `pane` | The tmux pane id (`$TMUX_PANE`), when there is one |
| `agent` | `claude`, or what `$DROVER_HOOKS_AGENT` says |

The file is written whole and moved into place, with `umask 077` (mode 0600, directory 0700), so a reader never sees half
of one. Its only other effect is the tmux window option below. A session with no usable id is filed as `pane-<n>.json`
under its tmux pane; with neither, nothing is written.

## What it does not write

No prompt, no command, no tool input, no file path, no transcript text, no working directory. The script reads the
hook's JSON from stdin only to take three fields (`session_id`, `tool_name`, `notification_type`), and a value with an
escape or an odd character in it is dropped rather than copied. It writes nothing to stdout, never blocks a turn
(the hooks are async with a 5 s limit) and always exits 0.

## The events and the state each reports

| Claude Code event | Argument | State | Notes |
|---|---|---|---|
| `SessionStart` | `start` | `idle` | |
| `UserPromptSubmit` | `prompt` | `working` | a turn started |
| `PreToolUse` (`AskUserQuestion`, `ExitPlanMode`) | `ask` | `blocked` | a question or a plan is up; `message` is the tool |
| `PostToolUse` (`AskUserQuestion`, `ExitPlanMode`) | `answered` | `working` | |
| `PermissionRequest` | `permission` | `blocked` | `message` is the tool asking |
| `Notification` | `notify` | see below | only three notification types count |
| `Stop` | `stop` | `idle` | the turn ended |
| `StopFailure` | `failed` | `error` | the turn failed |
| `SessionEnd` | `end` | | deletes the report and clears the tmux option; the one hook that is not async, so the file is gone before the process |

`Notification` with `notification_type` `permission_prompt` is `blocked` (event `permission`), `elicitation_dialog` is
`blocked` (event `elicitation`), and `idle_prompt` is `idle` (event `idle`: waiting for a prompt is not a question).
Any other notification reports nothing. The script also understands `elicitation`, `elicited` and `interrupt` for a hook
you wire up yourself; the plugin does not use them.

Drover trusts a report only while it is not older than the engine's last status change, and it checks a reported block
against the screen: a block whose pane shows no dialog was answered.

## Install

As a plugin:

```
/plugin install drover-hooks --marketplace coletebou/drover
```

Or without the plugin, as entries in Claude Code's settings file, from a Drover checkout:

```
drover integration install claude              # into ~/.claude/settings.json ($CLAUDE_CONFIG_DIR/settings.json when set)
drover integration install claude --print      # show the hooks block and write nothing (for a settings file you keep by hand)
drover integration install claude --settings FILE
drover integration uninstall claude
drover integration status                      # installed or not, and how many agents report right now
```

The install adds or removes only the entries whose command runs this `report.sh`, leaves everything else in the file as
it is, and keeps a dated copy of the file as it was (`settings.json.bak-drover-<time>`). Each entry runs `report.sh` from
the checkout, so run it from the checkout you want to keep. Sessions started after the install report; a running one
starts when `/hooks` reloads or it restarts. Use one of the two ways, not both.

Check it worked: start a session, send it a prompt, and run `drover agent explain <name>`. Its `report` line should
show a state and its event, and the line `decided by report` says the report decided the state. `drover agents` shows the
same state word.

## Switches

| Variable | Effect |
|---|---|
| `DROVER_HOOKS=0` | The script does nothing and exits 0 |
| `DROVER_HOOKS_TMUX=0` | Leaves the tmux window option alone; the report file is still written |
| `DROVER_STATE` | The state directory (default `~/.local/state/drover`). The daemon reads the same one, so set it for both or neither |
| `DROVER_HOOKS_AGENT` | The `agent` field, for another agent that borrows the script (default `claude`) |
| `DROVER_HOOKS_WAIT_S` | How long a permission dialog waits for an answer by id, where answers are on (default 3560) |
| `DROVER_HOOKS_STALL_S` | How long the daemon may send nothing (not even its 2 s beat) before the hook leaves it, where answers are on (default 15; curl measures over 5 s more) |

**Answers by request id.** `drover integration answers on` (a flag file in the state directory, per machine; off by
default) makes the `PermissionRequest` hook, which runs in step with a 3600 s timeout, also hand the dialog to this
machine's Drover daemon and print the answer any client gives it by its id: the dialog closes in the pane. It stays
usable there meanwhile, and an answer there wins. The hook asks only the daemon's own socket in the state directory
(`hook.sock`, the user's own, mode 0600) and carries no token: it goes into that folder, checks that the folder is the
user's and that no one else can write it, and asks the socket by its name there, so no folder above it can swap the
socket. It fails open: no daemon listening within half a second, no curl, a daemon that goes quiet, or no answer prints
nothing. Only a decision is printed: for an approval the hook writes the allow or deny itself (a deny keeps its message
and its interrupt), and only a question's answers are passed on as the daemon wrote them; any other reply, in any
spelling, prints nothing, so none can add permission rules, change the mode, or rewrite anything but a question's
answers. A subagent's dialog is posted without waiting (Claude Code draws it only once the hook returns).

## In a tmux status line

Inside tmux the script also sets the window option `@drover_state` to the state word (and unsets it when the session
ends). Show it in the status line or the window list:

```
set -g window-status-format         '#I:#W #{@drover_state}'
set -g window-status-current-format '#I:#W #{@drover_state}'
```

Drover reads the same option as a hint when no report file exists (a state with no time: the engine's status
outranks it). For the whole fleet in one segment, `#(drover tmux status)` prints `◉2 ✓1 ●5` (blocked, error, done and working counts, left out when zero;
`--long` adds words); `drover tmux install` writes a tmux snippet with that segment and a key for the agent picker, and
`--print` shows it.

## Any other agent

The report file is a plain contract, and `drover agent report` writes it for anything that can run a command, from its own
hook or notify program. It needs no daemon:

```
drover agent report --state working                           # a turn started
drover agent report --state blocked --message "wants to push" # it needs its owner
drover agent report --state idle                              # the turn ended
drover agent report --state error                             # the turn failed
drover agent release                                          # it exited
```

Inside tmux, `$TMUX_PANE` names the agent; outside, pass `--session <id>` (or `--pane %N`). `--event`, `--message` and
`--agent` are optional, and the message is cut at 200 characters. Codex runs one notify program when a turn ends; when
that slot is free, a line in `~/.codex/config.toml` reports the end of each turn (the payload Codex appends is ignored):

```
notify = ["drover", "agent", "report", "--state", "idle", "--event", "stop", "--agent", "codex"]
```

When another program already holds the slot, run the same command from that program.

`drover integration help` prints these. The `agents.report` and `agents.release` ops do the same over the daemon's API.

## Check

```
claude plugin validate integrations/claude-code/drover-hooks
```
