# Drover for Chrome

A Manifest V3 extension for Drover, the local daemon that controls Claude Code and Codex agent sessions. It has no dependencies and no build step.

## What it does

- Popup: the fleet manager first (ask it anything, the reply streams in, quick prompts Who is waiting on me?,
  What finished? and Sweep now, Open for the whole conversation), then the sessions waiting on you with the
  dialog's own keys as buttons ("1 Yes", "2 Yes, don't ask again", "3 No", Enter, Esc; the highlighted option
  marked), Reply for a question asked in text, then what works and idle totals. Keys go through
  `sessions.answer` with the screen hash the popup showed: a dialog that changed since refuses, and the popup
  says why. A session whose hook holds its dialog as a request (`drover integration answers on`) has no keys here:
  Answer opens it in the side panel, whose request card answers it by its id.
- Toolbar badge: the number of sessions waiting for you.
- Notifications: a desktop notification when a session needs a decision or asks a question. A dialog alert
  has Approve (Enter) and Deny (Esc) (Deliver and Drop for a held peer message), answered on the screen the
  alert was raised for; other alerts have Reply and Open.
- Side panel Prompts (the Chat | Prompts switch at its top, or the popup's Prompts link): recent prompts from every
  machine, newest first (`prompts.list`), a who select (Mine, the daemon's default, Manager, Agents, Programs, Not
  mine, All), a search box the daemon answers (every word must match), Older prompts for the next page, a click to
  read one whole (verbatim, never Markdown), Copy on each, a mine/not-mine toggle (`prompts.mark`, fleet-wide), Open
  for a prompt whose session is on the board (it switches to Chat on that session), and Open in Drover
  (`#/prompts/mine`, with the search). Pure half: `lib/prompts.js`; drawn by `ui/prompts.js`.
- Side panel chat: the manager is pinned first and is the default when nothing waits. A session's transcript
  shows its messages, its tool calls grouped with their results ("Ran 3 commands, read 2 files", expandable,
  errors marked) and Markdown text; a session on a dialog gets an answer card with its keys. A request its hook
  holds gets a request card instead (`lib/request.js`, `ui/request.js`): an approval's tool, summary and detail
  (folded past 15 lines) with Allow, Deny and Deny with a note; a question's options with their descriptions, an
  answer in your own words and Dismiss. It is answered by its id (`agents.answer {id, host, request, decision |
  answers, message?, actor}`, `sessions.answer` on an older daemon); a refusal keeps its reason on the card and the
  board is read again.
- Context menus: send the selected text or the current page URL to a session.
- Omnibox: type `drover <session> <text>` in the address bar to message a session.

Updates stream in: the popup subscribes to `summary`, `alerts`, `manager` and `turn` while it is open, the side
panel to `turn`, `manager` and `board`, and the service worker to `summary` and `alerts` while it is awake
(`GET /api/stream?topics=...`); the alarm poll is the fallback. A daemon from before these events still works:
the pages fall back to refreshing on its events, and without dialog keys a row offers Reply and Open.

### Truthful status, loading and cohesion

Each of these degrades to the old behaviour when the daemon lacks the field, op or event (native/CONTRACT.md).

- **"Live" is only said when it is true** (`lib/freshness.js`, `connectionState`): the stream is open, the last
  request succeeded and the data is under 60 s old. Otherwise the header says "Reconnecting…", "Last updated
  2 min ago", "Polling" (a stream that never opened), or the failing request's own error with Retry. A host that
  did not answer is shown "last known 3 min ago" (`hosts[].stale/asOf`), and its rows carry a Last known badge.
- **The stream** (`lib/stream-health.js`, `lib/sse.js`, `bg/stream.js`): only a 401/403 is "Token rejected: pair
  again" (retried after 5 minutes, or at once after a settings change); everything else reconnects with backoff
  (1 s doubling to 30 s, reset on success); no ping for 45 s is a dead stream. The service worker reconnects on
  every wake, not only on the alarm. Board and summary events fire only on change, so while live the panel and
  popup re-read every 30 s to keep "Live" honest.
- **Loading** (`lib/loadstate.js`): panels read settings, summary, board and focus in parallel, show a skeleton and
  "Loading… N s" after 3 s, and tell "loading" from "nothing here". The side panel caches the last good board
  and transcript in `chrome.storage.session` (`lib/panel-cache.js`, cleared when the connection changes) and paints
  them at once on reopen, then refreshes. A cached board hides the answer card until it is fresh.
- **Timeouts and errors** (`lib/api.js`): reads 20 s, long ops longer (`sessions.message` 60 s, `launch.*` 90 s);
  the error names the op ("prompts.list did not answer in time (20 s)") and Retry is offered. Prompts renders
  the rows that answered, names the hosts that did not (`perHost`/`partial`), and keeps the last good list when a
  refresh fails.
- **Identity** (`lib/identity.js`): one name everywhere, the session title else the label, then `folder · host`
  (board rows, the session header, Prompts rows).
- **Attention** (`lib/attention.js`): the badge and the waiting count use the daemon's `attention.count` (tooltip
  and header split waiting / stalled); stalled items are listed in a Stalled section. Without the field it is the
  waiting total, as before.
- **Focus** (`lib/focus.js`): the side panel follows `focus` events from other surfaces (select, scroll,
  "Following web: <name>", Stop following / Resume) and calls `focus.set` with source `chrome` when you pick a
  session. A fresh focus (under 10 minutes) is applied at start-up when you have no explicit target.
- **Manager chat** (`lib/manager.js`): your message shows at once with an elapsed timer; streamed `manager` deltas
  fill the reply, with a polling fallback 20 s after the last event (then every 3 s). An unknown or unreachable
  manager host is said as such, never "session not found". Sweep says "Sweep requested", then "Sweep accepted by
  the manager" (or the failure), and passes the manager's host.
- **Session picker**: the list is rebuilt only when its content changes and never while the dropdown is open
  (the old rebuild under an open select made picks do nothing); with no target it shows "Choose a session".

## Install

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Choose Load unpacked and pick this folder (`Extensions/chrome`).

## Connect

Pair with Drover, so there is no token to copy:

1. Open the extension options page.
2. Enter the server URL (for example `http://127.0.0.1:7337`).
3. Choose Pair with Drover, and allow access when Chrome asks, so the extension can reach that one server.
4. The page shows a 6-digit code, such as `123 456`. On the Mac that runs the daemon, approve it: run
   `drover pair approve 123456` (the page shows the exact command and can copy it), or choose Approve in Drover's
   browser UI. Approve only the code this page shows.
5. The daemon hands the token to the extension once. The extension stores it where a pasted token goes and connects.

A code is good for two minutes, and the page counts down. Choose Try again for a new code after it expires or is
denied; nothing is saved in either case. Cancel stops waiting. A Drover version without pairing says so; paste the
token instead.

Or paste the token:

1. Enter the server URL.
2. Paste the token from `~/.local/state/drover/token` on the machine that runs the daemon.
3. Choose Save and connect, and allow access when Chrome asks.

The daemon only answers browser requests from origins it knows. The manifest pins a public key, so this
extension's id is always `pbcfbpefenbfkhkdfflnapdlfglfanoj` wherever it is loaded unpacked, and the daemon allows
`chrome-extension://pbcfbpefenbfkhkdfflnapdlfglfanoj` without configuration. Other origins go in `DROVER_ALLOW_ORIGINS`
(comma list) in `~/.local/state/drover/env`. The private half of the key is not in the repo and is not
needed to load the extension unpacked.

## Permissions and why

| Permission | Why |
| --- | --- |
| `storage` | Keeps your settings and the cached board. |
| `alarms` | Wakes the service worker to poll the daemon. |
| `notifications` | Shows the needs-you notifications. |
| `contextMenus` | Adds the send-to-session menu items. |
| `sidePanel` | Hosts the chat panel. |

There is also one optional host permission pattern (`http://*/*` and `https://*/*` are declared as optional only). The extension requests access at runtime for the server origin you configured, and nothing else. There are no content scripts and no web accessible resources.

## Privacy

- The token is stored in `chrome.storage.local` only. It is never synced, never put in a URL and never logged.
- Pairing sends no token. The request carries the client name (`Drover for Chrome`) and a platform label such as
  `macOS`. The status checks carry only the request id, which is the claim on the token, so it stays in the options
  page's memory and is never stored. The token arrives once and goes straight to storage, never onto the page. The
  widget token that comes with it is not kept: the extension uses only the main token.
- Page content is read only when you click a context menu item, and only the selection or the URL that Chrome passes to the extension.
- No analytics. No remote code. The only network traffic goes to the server you configured.

## Development

```
node --test                      # all tests (or: node --test test/*.test.js)
node tools/fake-daemon.mjs       # synthetic daemon on a local port, prints its URL and a fake token
node tools/make-icons.mjs        # regenerate icons/*.png
```

The pure modules added for latency and cohesion are listed above; their tests are `freshness`, `stream-health`, `loadstate`, `focus`, `identity-attention`, `manager-wait`, `panel-cache` and `timeouts` in `test/`. The fake daemon does not yet serve `focus.*`, `attention` or stale hosts.

The fake daemon (`--port 7399` by default) prints `token: test-token-not-secret`. That token is fake, not a secret. It serves the fixtures in `test/fixtures` (and `prompts.*` from the shared `native/Fixtures`, `prompts.list` filtered by `who` (or an older client's `via`), `q`, `before` and `limit`, `prompts.mark` tracked in-memory), answers `sessions.answer` (refusing a stale hash) and `native.board`, filters the stream by `?topics=` and streams a `wait: false` manager reply as `manager` and `turn` events.
It also answers pairing: for each request it prints the `curl` command that approves the code (the stand-in for
`drover pair approve`).

The pure modules behind the views: `lib/answer.js` (dialog keys as buttons, the press with its fallback),
`lib/chat.js` (the chat rendering rule and a safe Markdown subset, as data), `lib/manager.js` (the manager
conversation from the send, the stream and transcript reads) and `lib/topics.js`. The `ui/` modules draw them
with textContent only.

Links into the web UI use its workspace routes (`lib/links.js`: `#/agents/lanes`, `#/manager`, `#/prompts/mine`);
`test/prompts.test.js` checks each against `web/ui/routes.js` when it is in the checkout.

`node tools/headless.mjs --scene smoke --chrome /path/to/chrome` starts a synthetic daemon and checks the unpacked
extension in Chrome for Testing. It covers the popup, Chat, Prompts, and Options.

`node tools/headless.mjs --url http://127.0.0.1:7338 --out /tmp/shots [--scene popup|panel|prompts|bg|review]` runs the real
popup and side panel in headless Chrome for Testing (branded Chrome no longer loads unpacked extensions from the
command line) against the dev world (`node web/test/devworld.js --port 7338 --gateway 18799`), presses dialog keys,
asks the manager and saves light and dark screenshots; `prompts` reads the side panel's Prompts on the daemon's real
`prompts.list` (a page, a search, a prompt whole, Copy read back from the clipboard, the popup's link); `bg` checks the service worker's stream with no page
asking; `review` presses a fresh dialog alert through the real button handler (and refuses it after a server
change) and runs the side panel with the stream failing. It refuses the live daemon on 7337. The copy of the extension it loads adds a host permission for that
one server, since an unpacked extension's optional permission needs a click.

The pairing protocol lives in `lib/pairing.js` (no chrome.* and no DOM, so `test/pairing.test.js` drives it with fake
fetch and timers); `test/pairing-daemon.test.js` runs it over HTTP against the fake daemon.

## Safari reuse

The Safari window copies this folder verbatim. APIs are feature-detected, so missing ones degrade instead of throwing. Settings live under the storage key `settings` (see `lib/settings.js`). Notification ids are `drover|<host>|<sessionId>|<itemId>`.
