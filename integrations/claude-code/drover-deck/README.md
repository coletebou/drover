# Drover Deck

Your [Drover](https://github.com/coletebou/drover) fleet inside Claude Code. While you work in one session, Drover Deck shows what every other agent on every machine needs from you, and lets you answer without leaving the prompt.

It is a Claude Code mod (a plugin of function hooks). It talks to the Drover daemon on the same machine over its HTTP API and keeps nothing of its own.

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

## What you get

| | |
| --- | --- |
| `/fleet` | A pane beside the conversation: **Needs you** (waiting sessions, stalled work, decision features), **Working**, and **Fleet** (every host and session, with a filter). |
| Open a row | What it waits on: a request its hook holds (an approval's command and detail with **Allow** and **Deny**, `y` / `n`; a question with one button per option, `1`–`9`), answered by the request's id (`agents.answer`) so the dialog closes by itself; or, for a dialog only its screen shows, one button per key, its last reply, a field to message it as if typed there (what you send is echoed under its reply at once, marked sent, queued or not delivered, and the pane then follows the session: it says while it works and shows each reply as it lands), **jump to it** (its tmux window, here or over ssh), **to prompt** (name it to Claude) and **copy attach**. |
| The band | One row above the prompt while an agent waits on you: who, and what it asks. When nothing waits but work stalled (an ask left unanswered, input typed and never sent, a launch that ended unfinished), it names the oldest stall as `◇ 2 stalled`, so every session the meter counts can be reached from it. **Open** goes straight to the session it names, also when more wait; **Hide** silences it until who is waiting or stalled changes. |
| The meter | `◆2 ●5` beside the prompt: agents that need you and agents working. The first number is the daemon's own `attention.count` when it sends one (waiting plus stalled work); an older daemon gets the waiting count. While the daemon does not answer, the last read stays, dimmed, as `◆2 ●5 · 3m ago ✕`; nothing is drawn only if it never answered. The band does the same. |
| `/tell <who> <message>` | Message a session, a Grok bot or the fleet manager from the prompt. |
| Sending | One send for every agent (`agents.send`): Drover picks its inbox or its terminal and types a slash command into the terminal, and the answer says what happened ("Sent", "queued: read at its next step", "Ran /compact in its terminal"). An agent waiting on a dialog takes a message into its inbox, to read once the dialog is answered ("queued until its question is answered", with what it asks); what would be typed over the dialog (a slash command, an agent with no inbox) is refused instead of taken as the answer, and the words say what it asks. Either way, with the pane open its row opens on that dialog, one button per key. A daemon without `agents.*` is sent to with `sessions.message`, as before. |
| `/peek <who>` | Bring a session's last reply into this conversation, so you can ask Claude about it. |
| `/fleet launch [@host] <prompt>` | Start a Claude agent in a tmux window on Drover's default profile. `@auto` lets Drover place it. |
| Toasts | A line when an agent starts waiting on you or fails, naming its host and tmux window (`box-a · work:3`). Claude Code toasts cannot be clicked (a click only dismisses one), so an agent the band already shows is not toasted as well: click the band's **Open**. Once the band is hidden or the pane is open, waiting agents are toasted again. |

Rows say the agent's state word when the daemon sends one (`needs you`, `failed`, `done`, `working`, `idle`, `unknown`, `ended`; an open row also says why), else its status as before. Rows are titled with the session's current title and its `folder · host` when the daemon sends an `identity` (the pane's Needs you tab also follows the daemon's attention order); without one they show the session's name as before. The Fleet tab says "Showing 400 of N" when the roster is longer than the pane holds. Opening or jumping to a row tells the daemon (`focus.set`, source `deck`) so other Drover surfaces can offer it; a daemon that does not know the op is asked once.

`<who>` is a session name, an id prefix, `name@host`, `grok:<bot>` or `manager`. When a name matches several sessions, the command lists them and sends nothing.

In the pane: `1` `2` `3` switch tabs, Tab and Enter open a row, `b` goes back, `r` refreshes, `g` opens the fleet manager, `q` closes. Esc returns to the prompt and leaves the pane open.

## Install

It needs Claude Code 2.1.333 or newer (the build it was written and tested on) and a Drover daemon on this machine (`drover serve`; `drover status` says whether it is up).

```
/plugin install drover-deck --marketplace coletebou/drover
```

Answer `y` to add the marketplace, then pick a scope. Every Claude Code session already open in that scope then stops on "Turn on the plugin drover-deck@drover?" (and Drover lists each one as waiting on you): **Turn it on** loads the mod there now, as `/reload-plugins` does; **Not now** leaves the session as it was until its next start. Install it when few sessions are open, or expect one answer per session.

To run it from a checkout instead:

```sh
claude --plugin-dir integrations/claude-code/drover-deck
```

There is nothing to configure: the mod reads the daemon's address from `daemon.json` and its token from `token`, both in the daemon's state directory (`$DROVER_STATE`, else `~/.local/state/drover`), as the `drover` CLI does.

Keep the daemon current as well. In the fullscreen terminal the pane docks beside the transcript, on the same rows, and a Drover from before [#83](https://github.com/coletebou/drover/pull/83) reads the pane's text as part of that session's screen: while the pane is open, a permission dialog in that session reaches Drover's other clients with the pane's words on its question and without its options.

## Settings

Each is a row in `/config` once the mod is installed.

| Setting | Default | What it does |
| --- | --- | --- |
| Daemon URL | from `daemon.json` | Another address for the daemon. Loopback and tailnet addresses only. |
| Token file | `<state dir>/token` | Where the daemon's token is read from. |
| Refresh every (seconds) | 20 | How often an active session reads the fleet summary. |
| Band above the prompt | `waiting` | `always` also shows the counts when nothing needs you; `off` hides it. |
| Fleet meter beside the prompt | on | Fullscreen terminal and desktop. |
| Toasts | `needs-you` | `all` for every Drover alert, `off` for none. |
| Open the pane at session start | off | A sidebar from the first prompt, where the terminal is wide enough. |
| Decision feature prefix | `needs-owner:` | In-progress features whose title starts with this are listed under Needs you. Empty turns the list off. |

## What it costs the daemon

Little, by design, because a fleet has many sessions and each loads the mod.

- A session asks only while somebody could be looking: its terminal has focus, and it was used in the last ten minutes or its pane is open. A parked session asks nothing.
- The periodic read is `native.summary` (about 1 KB, cached by the daemon) and `native.notifications`. Stalls (`native.summary` with `stalled: true`, path-free; `fleet.summary` only from a daemon too old to list them), decision features (`events.state`, filtered by the daemon to the newest 30 in-progress ones with the prefix) and the full roster (`native.board`) are read only while the pane is open, at most once a minute.
- After a message sent from the pane, the pane follows that session while it stays open on that row: one `sessions.waitReply` at a time (held by the daemon for up to 8 seconds, a few transcript reads), from 1.5 seconds after the send. A daemon that does not know the op is read with `sessions.lastReply` every 5 seconds instead. Following ends when the pane goes back, shows another row or closes, after six failed looks in a row, and after ten minutes in which the session said nothing and did not work; reload (or another send) starts it again.
- `/tell` and `/peek` read the roster the pane holds; a name it lacks is read once more with `fresh: true`, which makes the daemon read the fleet anew under its own cached board, so an agent started seconds ago is found.
- A send is one `agents.send`; a daemon that does not know it is asked once per session, then sent to with `sessions.message`. A send refused for a dialog, or delivered to wait behind one, reads the summary once more, so the dialog it names is drawn with its keys.
- A daemon that does not answer is asked again after 40 seconds, then less often, up to five minutes.
- A headless run (`claude -p`, the SDK) keeps the commands and never asks by itself.

## Security

- The token is read from the daemon's own state directory and sent only to a loopback or tailnet address (the rule Drover's own clients follow). It is never logged, drawn, or kept in session state. A daemon URL anywhere else is refused before any request is made.
- Text from other agents (headlines, replies, dialog options) has escape sequences and control characters removed before it is drawn. A Grok bot's words are drawn as plain text under its name and never as markup.
- A dialog is answered with the screen hash the daemon gave for it (`expect`), so a key never lands on a screen that changed. A refusal is shown and nothing is pressed.
- A Grok bot's approval request is read whole from the daemon before its options appear, and is answered by its id.
- Jump runs `tmux` by argument vector, and only for host and window names made of plain characters. Anything else is offered as text to copy.
- Messages and answers are sent as the generic `owner` actor (`native/CONTRACT.md`, "The owner").

## Develop

Load it once from the checkout (`claude --plugin-dir integrations/claude-code/drover-deck`) and Claude Code lays its API types and a `tsconfig.json` beside the mod (both git-ignored), so an editor and `tsc -p` type it.

```sh
claude plugin validate integrations/claude-code/drover-deck   # what the engine will load, and type errors in the tests
claude plugin test integrations/claude-code/drover-deck       # the suite, against the engine with a pretend daemon
tsc -p integrations/claude-code/drover-deck                    # once the types are laid
```

| Path | Holds |
| --- | --- |
| `hooks/register.tsx` | The hooks: commands, the timer, and the three drawings. Each hook builds an `Io` from its own `$`. |
| `hooks/lib/io.ts` | What the shared code may ask of the engine, and why `$` is never passed around. |
| `hooks/lib/daemon.ts` | Finding the daemon, the token, one HTTP call per op. |
| `hooks/lib/deck.ts` | Reading the fleet into `$.state` and acting on it. |
| `hooks/lib/model.ts` | Pure functions: the daemon's JSON to the mod's shapes, formatters, name matching. |
| `hooks/lib/views.tsx` | The pane, the band and the meter as trees. |
| `types/index.d.ts` | The state contract. |
| `tests/deck.test.tsx` | What the mod promises. Every name in it is invented. |

The mod is a client of `native/CONTRACT.md`, like the native apps: a change to an op it calls (`native.summary`, `native.board`, `native.notifications`, `fleet.summary`, `events.state`, `sessions.lastReply`, `sessions.waitReply`, `sessions.message`, `agents.send`, `sessions.answer` and `agents.answer` (by key, and by request id: `request` with `decision` or `answers`), `launch.start`, `focus.set`, `/api/approvals`) can break it.
