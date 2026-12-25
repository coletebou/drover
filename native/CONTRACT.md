# Drover native: shared contract

Native clients (macOS app, menu bar app, iOS app, watchOS app, widgets, Chrome and Safari
extensions) for **Drover**, a control plane for Claude Code / Codex sessions. All of them
speak the same HTTP+SSE API that the Drover browser UI uses. Server code lives in this repo's
`web/` (read `README.md`, `core/api.js`, `core/ops-meta.js`, `core/owner.js`, `server/http.js`).

## Transport
- Base URL is user-configured (e.g. `http://127.0.0.1:7337`, or a Tailscale/VPN address of the daemon).
- Auth: `Authorization: Bearer <token>`. Never log, print, hardcode or commit a token. Apple apps keep it
  in the Keychain (shared access group so extensions and widgets can read it); the Chrome extension keeps it
  in `chrome.storage.local` (never `sync`). Widgets use a **read-only widget token** (see `native.summary`
  below) so a leaked widget cannot send messages. The watch gets both tokens from the iPhone (`WatchTokenSync`):
  it reads with the widget token and answers (replies, approval requests) with the main token.
- `POST /api/op/<op>` with JSON body = args, or `GET /api/op/<op>?k=v` for read ops.
  Response: `{ ok: true, result, ms, cache }` or `{ ok: false, error }`.
- `GET /api/stream` (alias `GET /api/events` once core's server change lands) is Server-Sent Events: event names
  `hello`, `mutation`, `notify`, `alerts`, `snapshot`, `fleet`, `probe`, `settings`, `turn`, `headless`, `codex`,
  `board`, `summary`, `manager`, and `: ping` comments every 20 s. Clients must tolerate reconnects and unknown events.
- Reconnecting: a 401 or 403 on the stream stops it (the token is wrong; retrying cannot help, say so). Any other end
  retries with backoff, and the backoff resets only after a connection stayed open at least 10 s (a daemon that sends
  `hello` and drops at once still backs off). After a reconnect, refresh what the stream would have told you.

## Ops the clients use (existing)
| op | use |
|---|---|
| `fleet.summary` | per-host counts, waiting/working/idle |
| `sessions.list` `{host?, status?}` | sessions (id, engine claude/codex/hermes/antigravity/cursor/headless/openclaw/grok, name, status, cwd, tmux, statusStale?, statusReconciled?, unread?) |
| `sessions.transcript` `{id, since?, limit?}` | chat turns, `offset` for incremental reads |
| `sessions.message` `{id, text, actor}` | send a message into a session (`actor`: see "The owner" below). Since 2026-12-20 clients send with `agents.send` and use this only on a daemon without it, and for the manager (see "Agents") |
| `tmux.capture` `{target, lines?}` / `tmux.send` | peek at / type into a pane (`tmux.send` is the old-daemon fallback for typing; see "Agents") |
| `events.state` / `events.tail` | the WAL (source of truth) |
| `host.list` | hosts |

## Ops that Window 0 ("core") adds to Drover (JS, with tests, declared in ops-meta.js)
- `native.summary` `{}` -> compact, widget-sized JSON, safe to poll every few minutes:
  `{ generatedAt, hosts:[{name,up,waiting,working,idle}], waiting:[{id,name,host,engine,since,kind,headline}],
     working:[{id,name,host,engine,headline}], totals:{waiting,working,idle,hosts}, manager:{up,lastNoteAt}, owner? }`
  `kind` is `decision|question|finished`; `headline` is at most 140 chars, no secrets.
- `native.notifications` `{since?: cursor}` -> `{cursor, items:[{id,at,kind,title,body,sessionId,host}]}` (long-poll friendly)
- Token scopes: `$DROVER_TOKEN_FILE` main token = everything. A second file `widget-token` (generated on first
  `drover serve`, mode 0600) is accepted ONLY for `native.summary` and `native.notifications`.
- `DROVER_BIND=<addr>` (default 127.0.0.1) lets the daemon listen on a Tailscale/LAN address; refuse to bind
  non-loopback if the token file is missing. No wildcard CORS: allow origins listed in `DROVER_ALLOW_ORIGINS`
  (needed by browser extensions: `chrome-extension://<id>`).

Details as built by core (these refine the bullets above; DroverKit models and `Fixtures/` follow them):
- All `native.*` timestamps are ISO 8601 strings in UTC (`2026-10-11T22:00:00.000Z`); `lastNoteAt` may be `null`.
- `host` in `native.*` items is the value to pass back as the `host` arg of other ops; `local` means the daemon's
  own machine. `waiting[].kind` is `decision` or `question` (a finished session is idle, never waiting).
- `native.notifications` `{since?, limit?, wait?}`: `items` oldest first, at most `limit` (default 50, max 200).
  `cursor` is opaque: pass it back as `since` to get only newer items. `wait` (seconds, max 25) holds the request
  open on the daemon until an item arrives (long poll): give such a request a client timeout of at least `wait` + 30 s,
  or the client cuts its own long poll. Item `kind` is `decision|question|finished|error|resource|mr|launch|manager`
  (unknown values must be tolerated; `resource`, a machine short of memory, disk or CPU, arrives as its own kind) and
  items also carry `category` (the web UI's alert category:
  `needs-you|finished|error|resource|held|mr|launch|manager`, used for per-category sounds) and `test: true` for `notify.test`
  alerts. Muted alerts are left out.
- Token files live in the daemon's state dir (`$DROVER_STATE`, default `~/.local/state/drover`): `token` (main) and
  `widget-token`. The widget token is accepted only as `Authorization: Bearer` on `/api/op/native.summary` and
  `/api/op/native.notifications`; anything else with it answers `403 {ok:false,error:"widget token: read-only scope"}`.
- Pairing (preferred over pasting tokens; web/README.md "Pairing devices"). `POST /api/pair/request`, no token,
  body `{"client": "Drover for Mac|iPhone|Chrome", "device": "<name>"}` (64 characters each) answers 201
  `{requestId, code, expiresAt, pollMs}`; show `code` as "123 456" and tell the user to approve it on the Mac
  (`drover pair approve <code>` or Approve in the browser UI). Poll `GET /api/pair/status?requestId=` every `pollMs`:
  `{status:"pending"}`, then once `{status:"approved", token, widgetToken}` or `{status:"denied"}`; 404
  `{status:"expired"}` means unknown, expired (two minutes) or already collected. 429 means too many pending. Store
  the tokens exactly as a manual save would, keep `requestId` in memory only, and never log either.
- `DROVER_ALLOW_ORIGINS` is a comma-separated list of exact origins (`chrome-extension://<id>`,
  `safari-web-extension://<uuid>`). Native apps send no `Origin` and need no entry.
- `Fixtures/native-summary.json` is the bare `result` (the widget cache file format); `Fixtures/<op>.json` are
  full response envelopes.

## Ops added 2026-10-20 (design: `docs/specs/2026-10-20-ux-overhaul.md`)
- `sessions.answer {id, host?, key, expect?}` (main token): one key on the dialog a session shows; `id` is a session
  id or a tmux window target; pass the `hash` you showed as `expect`. A refusal (`ok:false, refused:true, reason`) is a
  normal answer: show the reason and refresh. Never answer with `sessions.message`: that types into the inbox.
  Answer with `sessions.answer {id}` (not `tmux.answer {target}`) whenever the item is `reported`, its engine is
  `claude`, `hermes` or `antigravity` (the daemon resolves those itself: a Hermes gateway prompt, an Antigravity pane
  verified by its pid), or it has no `tmux` window. Render the daemon's `keys`/`dialog.options` as the buttons, on
  every client (watch included); a `reply` item is answered with a message, with its whole `dialog.question` shown.
- `native.summary` waiting items and `native.notifications` dialog items may carry `answer` (`keys`|`reply`), `dialog
  {question, options[{n,label,selected?}]}`, `hash` and `keys` (display order; y/n only where the prompt takes them).
- `reported: true` on a strip or notification (added 2026-10-25): the dialog is one the session reports itself, not one
  drawn in its pane: a Hermes approval or question that its gateway holds. Answer it the same way, `sessions.answer`
  with `hash` as `expect` and one of `keys`, but never read the pane first or fall back to `tmux.answer`: the pane does
  not show it the way a Claude dialog does. A Hermes approval numbers its choices as the Hermes TUI does (1 allow once,
  then allow this session, always allow, deny last); Enter allows once, Escape denies.
- Rows are identified by host and id together (a strip's `key` is `<host>|<id>`): two hosts can hold the same id.
- `native.board {}` (main token): `{generatedAt, hosts[], strips[{key,id,name,host,engine,lane,status,screen?,tmux?,cwd?,
  since?,headline,tail?,ask?,dialog?,hash?,keys?,answer?,held?,finished?,reported?,kind,aiGist?,aiState?}], totals, manager{up,host,status,lastNoteAt}}`.
  Since 2026-12-20 a strip also carries `state`, `stateSource`, `stateWhy`, `verified`, `channels`, `pane` and
  `project` (see "Agents"); `lane` and `status` stay as they were.
  `aiGist` (at most 120 characters) and `aiState` (at most 32) are the tmux window options `@ai_gist` and `@ai_state`
  when that window set them. On a work strip with no ask, `headline` is the gist. Absent when the window set neither.
- `GET /api/stream?topics=a,b`: only those events. `board` and `summary` events carry the two ops' results; `turn` also
  carries the manager (`{id:"manager", host, thread, turn}`); `manager` streams a reply (`phase` start|delta|done|error,
  `text` so far, `turnId`, `inReplyTo`).
- `sessions.message {id:"manager", text, wait:false, thread?}` returns `{pending:true, event, turnId}` at once; the reply
  streams. `sessions.transcript {id:"manager", thread?}` turns carry `id` (dedupe by it) and `inReplyTo`; a reply in
  flight is a last turn with `pending:true`. `openclaw.threads {}` lists conversations.
- Transcript turns: assistant `tools[{id,name,input,summary,description?}]`, tool_result `results[{toolUseId,isError,
  text,chars}]`, user turns relayed through an inbox `via:"drover"` (with the `actor` who typed it) or `via:"peer"` with `from`.
  A user turn that reached a Claude session while a turn ran carries `queued:true`: `via:"queued"` when the owner typed it
  (a busy session's prompt box, or a background subagent's agent panel), `via:"coordinator"` (with `actor`/`from`
  `coordinator`) when the session that started a subagent wrote to it, else the inbox `via` above. Show it as sent
  mid-turn; never hide it.

## Ops added 2026-11-21 (design: `docs/specs/2026-11-21-cohesion-overhaul.md`)
- `prompts.list {q?, host?, hosts?, engine?, label?, who?, via?, since?, until?, session?, cwd?, limit?, before?}`
  (main token): every prompt typed into Claude Code or Codex, fleet-wide, newest first, merged by id. `->{ms,
  prompts[{v, id, ts, host, engine, session, cwd, project, label, via, text, from?, route, source?, mine?, marked?,
  actor?}], more, perHost[{host, ok, count, ms?, error?, source?}], coverage{searched, notCovered, partial}, total?}`.
  `via` is `typed|queued|drover|manager|peer|agent|headless|sdk` (tolerate others): `typed` a person at the agent;
  `queued` typed while a turn ran; `drover` sent through Drover (`sessions.message`, `tmux.send`); `manager` the
  owner's own message to the fleet manager (engine `openclaw`, session `manager`); `peer` another session's message;
  `agent` an agent's own `drover_send`; `headless` a headless launch's first prompt; `sdk` a program's own run
  (`claude -p`, the Agent SDK, `codex exec`) that no Drover launch started. `mine` is whether this record counts as
  the human's own after any mark (a mark decides it when `marked` is true, else the via default: `typed`, `queued`,
  `drover` or `manager`; `headless` is a program's, listed under `programs`); `actor` is who set the mark, when `marked`. `who` picks what to show: `mine`
  (the default — what a person actually typed, into a session, tmux, Drover, or the manager), `manager` (via
  `manager` only), `agents` (via `peer` or `agent`), `programs` (via `headless` or `sdk`), `not-mine` (`!mine`), or
  `all` (no filter). `via` (a value or a list) is still accepted from older clients and filters on the raw field
  instead; new clients send `who` and never `via`. `route` is the `host` to pass back to other ops (`local` for the
  daemon's machine; `null` when no alias is known). `source: "sink:<name>"` marks a record read from a git sink's
  clone because its host did not answer. Page with `before` = the last `id` while `more` is true. `since`/`until`
  take ISO times, epoch ms or spans (`30m`, `12h`, `7d`); `limit` defaults to 200, at most 2000. Show `text` verbatim
  (secrets are already redacted) and never as markup.
- `prompts.status {host?}` -> `{host, enabled, files, records, oldest, newest, lastScan, scanning, sources, config{file,
  found, errors}, sinks[{name, type, labels, lastSync, lastAttempt, lastError, nextAttempt, failures, pending}]}`.
- `prompts.sync {sinks?, actor}` (a write) -> `{host, scanned, added, sinks[{name, type, ok, added, pushed?, error?, ms}]}`.
- `prompts.mark {ids (or id), mine, actor}` (a write): marks one or more prompts, fleet-wide. `ids` is a prompt id or
  a list; `mine` is `true`, `false`, or `null` (clears the mark, back to the via default). `-> {ok, ids, mine, event}`.
- `prompts.local` is what `prompts.list` asks each host; clients call `prompts.list`.
- `tmux.captureMany {host?, targets[<=64], lines? (60), escapes? (true)}` -> `{captures[{target, ok, text?, hash?, screen?,
  error?}]}`, in the order given; one bad or gone target is an `ok:false` row, never a failed call. With escapes, `text`
  keeps SGR colour escapes: parse them (the web UI's `ui/ansi.js`), never write them to a terminal or the DOM raw.
  `hash` is what `sessions.answer`/`tmux.answer` take as `expect`. Ask each host once per refresh. `text` is the whole
  screen; `hash`, `screen` and every `dialog` the daemon sends are read without a pane docked on the screen's right
  (Claude Code's fullscreen layout: `core/tmux.js` `withoutSidePane`), so a client that reads `text` itself cuts it
  the same way before it looks for a dialog or hashes it.

## Ops and fields added 2026-12-06 (#98)
- `sessions.message` results may carry `warning`: delivered, but not as meant. Text that starts with `/` sent to a
  Claude Code session reaches its inbox as a plain user message, not a command. Show the warning (amber, not an error)
  and, when the session has a `tmux` window, offer to type the same text into the pane (`tmux.send`). They may also
  carry `queued` (waiting in an offline mailbox), and `resolvedFrom`, `resolvedTo`, `resolvedWhy` when a handoff
  chain's newer generation got the message.
- Errors: a "session not found" answer (404) may carry `elsewhere: [{host, route, id, name, engine, status,
  seenAgoS}]`, where the board last saw a live session of that id or name; `route` is the `host` to resend with. The
  `error` text names it too, so show the whole error, never cut to a line or 120 characters.
- `statusStale: true` on a `sessions.list` row (and a board or summary strip once core forwards it): the status could
  not be checked against the screen (busy, a dialog, or no pane); show it as not current, e.g. "(stale)". A strip's
  `state` (see "Agents") is the word to show; `statusStale` still qualifies it.
  `statusReconciled {from, why}`: the daemon corrected the status (a Claude session busy for an hour with an idle
  screen is listed idle); show `why` where the status is explained.
- `features.list {fid?, state?, repo?, titlePrefix?, q?, limit?, compact?}` -> `{features[{fid, state, title, repo,
  notes, links, created, updated}], total, matched}`; `titlePrefix: "needs-owner:"` with `state: "in-progress"` lists
  the decisions waiting on the owner. `features.get {fid}` (a unique start of one is enough). `features.upsert {fid?,
  state?, title?, repo?, notes?, appendNotes?, links?, addLinks?, actor}` (a write): `appendNotes` adds a line under
  the notes and `addLinks` joins the links already there, so neither needs a read first.
- `resource` alerts (a machine short of memory, disk or CPU) are their own `kind` and `category`: list them in every
  client's notification settings, on by default, and present them in the foreground like errors.

## Agents: one state word, one send (added 2026-12-20)

Clients show an **agent**, not a session or a pane. Whether Drover reaches it through a session inbox or by typing
into its tmux pane is an implementation detail the daemon decides: no client shows a Session/Pane choice, and a
window-only agent and a session are drawn and sent to the same way.

**One state word.** Each `native.board` strip carries:

| field | meaning |
|---|---|
| `state` | `blocked`: it needs the owner (a dialog, a question, an approval) · `error`: its last turn failed · `done`: it finished and nobody has looked since · `working` · `idle` · `unknown`: nothing could tell · `ended`: its process is gone |
| `stateSource` | who decided it: `report` (the agent's own hooks, `agents.report`), `engine`, `transcript`, `screen` (its pane, the fallback) |
| `stateWhy` | one line saying why, for an info view or a tooltip |
| `verified` | `true` when its screen shows the same state too (present only then) |
| `channels` | how a message reaches it, a subset of `["inbox","pane"]` |
| `pane` | its tmux pane, when it runs in one |
| `project` | the folder it works in |

Show the state as a glyph and a word, never colour alone. The words every surface uses: blocked "needs you", error
"failed", done "done", working "working", idle "idle", unknown "unknown", ended "ended". A strip from an older daemon
has no `state`: read it from `lane` (`wait` blocked, `work` working, anything else idle), or show `status` as before.
A `state` this client does not know reads as `unknown` (or falls back to `lane`).
`native.summary` items carry no `state`: a client that reads only the summary (the watch) takes it from
the list an item is in, as the board's lane: `waiting[]` is blocked, except `kind: "finished"`, which is done;
`working[]` is working; a `kind: "resource"` item is a machine, not an agent, and has no state.

**One send.** `agents.send {id, text, host?, via?, queue?, force?, key?, actor}` (main token, a write). `via` is
`auto` (default; leave it out), `inbox` or `pane`. The daemon picks the channel: the inbox when the agent has one,
else typed into its terminal. A slash command (`/compact`) is typed into the terminal, the only place a command
runs; `//` sends words that start with a slash. `key` makes a retry safe (the same key within ten minutes is sent
once). With no `host`, an agent on another machine is reached on the host whose board shows it (`routedTo`).

Delivered: `{ok:true, via:"inbox"|"pane", agent:{id,name,host,engine,state}, queued?, blocked?, command?,
fallback?:{from,why}, routedTo?}`. Say what happened in a short receipt: "Sent"; `queued: true` "Queued: read at its
next step" (it was mid-turn); `command` with `via:"pane"` "Ran /compact in its terminal"; `fallback` "Sent: typed into
its terminal, its inbox did not take it". `warning` (as on `sessions.message`) is shown in amber.

Delivered to a blocked agent (a dialog on its screen, a held message, an open request): a message to an agent with an
inbox waits there and is read once the dialog is answered. `{ok:true, via:"inbox", queued:true, blocked:true, ask,
answer, keys, hash, dialog, hint}`, the ask fields as a refusal carries them. Receipt: "Queued: read once its question
is answered" (not "at its next step"), and keep showing what it asks, with its answer buttons, so the owner can answer.

Refused because a dialog is on its screen and the send could only be typed over it: a slash command, an agent with no
inbox, or `via:"pane"` (the envelope is still `ok:true`; the result is not):

```
{ ok:false, refused:true, blocked:true, via, reason, channels,
  ask:{kind, text, options:[{n,label}]}, answer:"keys"|"reply", keys, hash, dialog, hint }
```

Nothing was sent: keep the typed text. Show what it asks (`dialog.question`, else `ask.text`) and its options, with
the answer buttons the client already draws for a waiting dialog (`answer:"keys"`: one button per key, pressed with
`hash` as `expect`), and offer two ways to send anyway:
- **Queue it anyway**: the same send with `queue:true`. Delivered through the inbox and read once the dialog is
  answered. Offer it only for words (no `command`) to an agent with an inbox (`via` is `inbox`, from a daemon that
  still refused the inbox, or `channels` holds `inbox`); an agent with no inbox has nothing to queue in.
- **Type it anyway**: the same send with `force:true` and `via:"pane"`. Typed into the terminal now; Enter may answer
  the dialog. Offer it when the agent has a pane. (`force` alone types past a dialog too; naming `via:"pane"` says it
  outright.)

A refusal without `blocked` (`refused:true, reason`) is shown as its reason.

**Answering and looking.** `agents.answer {id, key, expect?, host?}` presses one key on what the agent shows, only
if the screen is still `expect` (else `refused:true` with the reason, a normal answer). A strip or an agent that
carries `request` (a dialog its hook holds, where answers by request id are on: `{id, kind: approval | question, tool,
title, summary, detail?, questions? | choices?, answer: hook | keys, from?}`) is answered by its id:
`agents.answer {id, request, decision: "allow" | "deny", message?}`, or `answers: {"<question>": "<label>"}` for a
question (the owner's clients may answer in their own words; any other actor answers with one of its option labels,
and its deny `message` is cut to 300 characters and names it); its `hash` is the request id, so a key pressed with that `expect` is the request's card (1 allows, 2 denies,
a digit picks an option). A client that does not know `request` keeps working: it shows the dialog and presses keys. `sessions.answer` stays and
does the same; clients that already use it need not change.

**Request cards.** `native.board` strips carry `request` whole (`detail` up to 4,000 characters, a question's
`questions` with their options and descriptions, an approval's `choices`); `native.summary` waiting items carry only
`{id, kind, tool, summary}` (widget-token readable); a refused or queued `agents.send` and a refused `agents.interrupt`
carry it beside the ask. A client that knows `request` draws a request card for it, in place of the dialog's key
buttons, never beside them: two ways to answer one dialog is one too many.
- An approval: its tool, its summary and its detail (fold a long one), **Allow** and **Deny**; Deny may carry the
  owner's note (`message`). A question: its question and one button per option (with its description), and on the
  owner's own clients a field to answer in their own words (`answers: {"<question>": "<words>"}`). Several questions or
  boxes to tick (`multiSelect`) need a card that can submit them all; a compact surface sends those to one that can.
- A press is `agents.answer {id: <the agent's session id>, request: <request id>, decision | answers, message?, host,
  actor}` with the client's own actor (`web`, `tui`, `chrome`, `mac`, `ios`, `watch`, `menubar`). A surface that only
  has the summary's line answers an approval with `decision` and a question with its option's digit as `key` beside
  `request` (the daemon maps it to that option of this request, never to a screen). On "unknown op agents.answer" send
  the same fields to `sessions.answer`.
- A refusal (`ok:false, refused:true, reason`: answered in the pane, gone, held by the owner's delegate) is an answer:
  show the reason on the card and read the board again. After an answer that went through, do not show the same
  request again until the board has moved on (it may lag a second).
- A compact surface (a board row, the menu bar, a notification, the watch) answers in one tap only what it shows whole
  (an approval whose detail fits, one question to pick from); anything else opens the full card.
- A strip with no `request` (answers off on that machine, an older daemon, another engine) keeps its key buttons
  exactly as before. `agents.keys {id, keys[]}` sends raw tmux keys
(`Escape` interrupts a turn). `agents.read` and `agents.wait` read what it said and wait for it to settle.
`agents.seen {id, host?}`: call it when the owner opens an agent's detail, so a finished turn stops showing as
`done`; ignore its errors. `agents.send` and `agents.read` mark the agent seen too.

**An older daemon.** A daemon without these ops answers an error whose text contains `unknown op agents.` (HTTP
400). Every client then does what it did before: `sessions.message {id, text, actor}` for a session (its result as
before: `queuedBehindTurn`, `warning`, `queued` mailbox), `tmux.send {target, text, enter:true, force?}` when the
owner asked for the terminal and the agent has a window, and no `agents.seen`. Remember the answer for the session
of the client (or until the daemon reconnects) instead of asking on every send. Any other error is shown as it is:
the fallback is only for the unknown op. The manager keeps `sessions.message {id:"manager", wait:false}` (its reply
streams) on every daemon.

## Ops and fields added 2026-12-16 (latency and cohesion)

Every surface follows these, so the same fleet reads the same way on each. Everything is additive: a client on
an older daemon sees the fields missing and shows what it showed before.

**Freshness.** A host whose read failed keeps its last good rows. `fleet.summary` hosts, and `hosts[]` in
`native.summary` / `native.board`, carry `stale: true`, `asOf` (ISO, when the rows were read) and `error`
(`up` is false). Board strips of such a host carry `stale: true`, as do summary `waiting[]` / `working[]`
items. A host that answered is `stale` only when its rows are more than 60 s old (`asOf`); a row being refreshed
behind the answer is not, so a healthy host does not read "last known" between two polls. A client says "live" only when its stream is open (or its last poll worked), its last request did not
fail and its data is under 60 s old; otherwise it says what is true (connecting, reconnecting, "last updated
N ago", not answering) and keeps the last good data on screen. `asOf` advances with every good read, so `board`
and `summary` events arrive at least once per fleet read (about 20 s) while anyone listens. `fleet.summary`
adds `notAsked: [{ host, reason }]`, the fleet hosts that read left out.

**The manager.** `manager` in `native.summary` / `native.board` is
`{ up, host, status, reachable, lastSeenAt, lastNoteAt }`. `host` stays set once a manager has been seen (it
survives a failed read and a daemon restart; null only when none was ever seen). `reachable: false` means its
host did not answer the last read and `up` / `status` are last known: show "Manager host unreachable, retrying",
keep the transcript and the composer. A manager op sent with no host (`openclaw.*`, or `sessions.message |
transcript | get | lastReply | answer | seen` with id `manager`) goes to that host from any daemon that has no
manager of its own. Errors, shown as they are: `the manager's host is not known yet`, and
`manager host <name> is unreachable: <cause>`.

**Manager replies stream on every machine.** SSE event `manager` (topic `manager`):
`{ host, thread, turnId, inReplyTo, phase: "start" | "delta" | "done" | "error", text, delta?, id?, error? }`.
The field is `phase`; `host` is the front daemon's name for the manager's host. `linkLost: true` on an error
means the link to that host died under the reply, which may still land in the transcript.
`sessions.message { id: "manager", wait: false }` answers `{ ok, pending: true, event, turnId, thread, host }`
as soon as the manager's host has recorded the message, for a manager on another host too. After sending: show
the user's turn at once, a live elapsed timer, then the text as deltas arrive; with no `manager` event within
20 s, poll `sessions.transcript` every 3 s (a manager host on older code sends none).

**Sweep.** `openclaw.sweep` answers `{ ok, queued, sweepId, requestedAt, host }` and sends `manager` events
`{ type: "sweep", phase: "requested" | "accepted" | "failed", sweepId, host, at, error? }`. `openclaw.feed`
rows for a sweep carry `kind: "sweep"`, `phase` and `sweepId`. Accepted means the manager's gateway took the
event; what the sweep found arrives as the manager's own notes. Say "Sweep requested", then "Sweep accepted by
the manager" or "Sweep failed: ...", never "is sweeping".

**Attention.** `attention: { count, waiting, stalled, oldestSince, items[] }` in `native.summary` and
`native.board`: the waiting lane plus the stalled work that is not already waiting, one per session, waiting
first, oldest first, items capped at 50 (the counts are not). An item: `{ id, name, host, engine, kind, since,
headline }` with kind `decision`, `question` or `held` (waiting) or `owner-ask`, `unsent-input`, `unfinished`
(stalled); no path, no window. Every badge and "needs you" number is `attention.count`.

**Identity.** Board strips carry `identity: { title, folder?, host, window? }`; summary `waiting[]` /
`working[]` items carry `{ title, host }` only (no folder or window under the widget token). `prompts.list` rows
add `sessionTitle` (the session's current title, when the board has it live) and `identity: { title, folder?,
host }`. Primary text is the title; secondary is `folder · host`. A prompt row: `sessionTitle ?? label`.

**Focus.** `focus.set { id, host?, source, name? }` (source: web, tui, mac, menubar, chrome, safari, deck or ios;
`host` is an argument, the op always runs on the daemon asked) answers `{ ok, focus: { id, host, name, source,
at } }`; `focus.get {}` answers `{ focus | null }`; SSE event `focus` (topic `focus`) carries the same object.
In memory only, 12 hours. Call it when the owner opens a session. A companion surface (browser side panel, menu
bar popover) follows a focus from another source; a primary one (web window, Mac window, TUI) offers
"Opened in <source>: <name>" and jumps only when asked. Ignore your own source.

**Prompts.** `prompts.list` asks each host with a 12 s deadline and adds `partial: true` when one did not answer
(`perHost[]` says which). Browse pages (no `q`, cursor, time range, session or cwd) are answered from the
daemon's memory and refreshed behind (the envelope's `cache` says `{ hit, stale, age }`); pass `fresh: true` to
ask again. Render the rows you got, name the hosts that did not answer, keep the last good list on failure.

**Opening the web UI.** `drover open` prints and opens `<base>/#code=<code>`: one use, 60 s.
`POST /api/open/redeem { code }` (no token) answers `{ token }` once, else 400 / 404 / 429 `{ error }`.
`POST /api/open/code` (main token in the Authorization header) mints one. `#token=` still works. `/api/stream`
takes `Authorization: Bearer`; do not put the token in its query string.

**For agents.** `sessions.waitReply { id, host?, since?, timeoutSec? }` waits until the session has answered and
stopped working: `{ done: true, waitedMs, status, reply }`, or at the timeout `{ done: false, status, working,
reply, note }`. `sessions.message` with no host routes to the one host whose fresh row shows the session and says
so (`routedTo`). `fleet.summary` and `fleet.vitals` take `compact: true` (the MCP tools' default).

**Daemon health.** `daemon.perf { top? }`: event-loop delay (p50, p99, max per five-minute window), each hold of
half a second or more with what was in flight, and per-op count, failures and p50 / p99 / max.

## Grok bot read receipts (added 2026-10-27)
- A Grok bot's `sessions.transcript` (`id` `grok:<name>`) turns carry `id` (their event) and `receipt`: a user turn (a
  message to the bot) `{state: queued|delivered|read|answered, delivered?{at,via}, read?{at,via}, answered?{at,event},
  failed?}`, an assistant turn (its reply) `{to, state: delivered|read, read?{at,by,via}}`. The answer's `receipts`
  (`id -> receipt`) repeats them for the thread's last turns, so a client that reads only new turns can update older ones.
- Pass `seenBy` (the client's own actor, e.g. `ios`) when the bot's thread is on screen: the bot's replies to the owner
  count as read. A bot's session in `sessions.list` carries `unread` (replies the owner has not read); board strips too.

## Grok bot approvals (added 2026-10-27)
- A Grok bot asks the owner to approve something before it acts (a purchase, an action): `drover_request_approval` on
  the bot gateway, `web/core/bots/approvals.js`. A request is answered by its id: never on a screen, never with an op.
- `native.summary` waiting items, `native.board` strips and `native.notifications` items for a request carry
  `answer: "approval"` and `approval {id, bot, kind (purchase|action|post|other), question, options[{n,label}] (2 to 4),
  details?, createdAt, expiresAt, untrusted: true}`. Waiting items and strips may add `moreApprovals` (how many more
  requests from the same bot wait behind this one: answer this one and the next shows). `kind` stays `decision` and
  `category` `needs-you`, so older clients keep decoding them as a decision. `native.summary` and
  `native.notifications` name no paths (except in option labels that would otherwise read the same) and keep at most
  300 characters of `details`; `native.board` carries the whole request.
- `approval.complete` says the payload shows the request whole and unaltered (question, details, labels as stored):
  always on `native.board`, and on the widget-safe payloads only when nothing was shortened or cut. Missing (an older
  daemon) means false. Answer in one tap (a row's buttons, notification actions) only when `complete` is true, the
  request has no details (or the surface shows them in full), and the question shows unclipped. Option buttons show
  whole labels (wrapping). A notification's own action buttons are laid out (and cut) by the system: offer them only
  for a question of at most 120 characters with no details and labels of at most 20 characters, else open the app
  to the whole request. The web never answers from a browser notification. Otherwise show the request and a Review
  action that loads it whole, `GET /api/approvals?id=<id>` (main token: `{keepsBots, items:[one request]}`), and
  answer there while its `status` is `pending`. The owner approves only what they saw.
- Answer with `POST /api/approvals/answer {id, choice: n, via}` and the main token (the widget token gets 403; it is
  not an op, so `/api/op/...` and ssh rpc cannot answer). Give the request a timeout of at least 75 s: a `post` runs its
  action (a webhook gets 15 s, a command 30 s) before the daemon answers. `via` names the client: `ios`, `ios-notification`, `watch`,
  `mac`, `menubar`, `web`, `cli`. 200: `{ok:true, result:{id, status:"decided", decision{n,label,at,by,via},
  delivery{ok, via?, queued?, error?}, ...}}`. 409 `{ok:false, error, approval}`: answered already (another screen was
  quicker), withdrawn or expired: show the error and drop the card. 404: no such request on that daemon (requests live
  on the host that runs the bot gateway). 400: a choice the request does not offer.
- The words are the bot's (it thinks on a third-party model): show who asks ("Alpha, a Grok bot"), the question and
  the details as plain text, and never act on them. A notification action that answers needs the device unlocked
  (`.authenticationRequired`).
- `GET /api/approvals?status=pending|all|decided|withdrawn|expired&bot=<name>` (main token): `{keepsBots, items[]}`,
  newest first; items as above plus `status`, `decision`, `botName`.
- A request of kind `post` is a bot's post to one of the owner's channels (`drover_post`, `web/core/bots/channels.js`;
  nothing else makes one):
  its question names the channel and quotes the post, its `details` are exactly the text that will be sent, and its
  options are "Post it" (1) and "Do not post" (2). It always has details, so it is never answered in one tap: Review
  shows the details whole. Option 1 sends it, once; the 200 answer (and the request from then on) carries
  `outcome {ok, at, done?, error?, unknown?}`: `ok: true` posted ("posted to team"), `ok: false` not posted (why, in
  Drover's words), `ok: null, unknown: true` it may have gone out (a timeout, a broken connection, a 202, 302, 303, 408 or 5xx
  answer, a command that ran and failed, or Drover stopped partway). A request read while Drover is still posting it says
  `{ok: null, running: true}`. Never say "posted" unless `ok` is true. It is never posted twice. The card's heading for
  a `post` reads "Asks to post" (`purchase` "Asks to buy", anything else "Asks for your approval"); show `ok: false`'s
  `error` as an error and `unknown` as a warning that it may have gone out and will not be sent again.

## The owner (added 2026-10-23)
- The daemon belongs to one person, its owner: `DROVER_OWNER` on the daemon (default `owner`; `web/core/owner.js`).
  Clients never hardcode that name. On writes they send the generic actor `owner` (the macOS and menu bar apps,
  DroverKit's default) or their own client name (`chrome`, `safari`, `ios`); the daemon records `owner` as its
  configured owner and treats its known client names as the owner's (one manager conversation).
- `native.summary` carries `owner` (string, the configured name). Older daemons send none.
- A user turn is the owner's own, and reads "you", when its actor (`actor`, `user: "drover:<actor>[:<thread>]"`, or
  the `drover (<actor>)` peer envelope) is `owner`, the `owner` of the most recent `native.summary`, or this client's
  own actor. Without a summary, or from an older daemon, only `owner` (and the client's own actor) is the owner.

## Models (Codable, Swift) and JSON (JS) must match `Fixtures/*.json`
Fixtures are SYNTHETIC (invented session names like `demo-build`, `demo-review`). **No company data in
this repo, ever**: no real session names, transcripts, MR titles, hostnames of company machines, tokens,
ids. This repo is built on GitHub-hosted and self-hosted runners, so it must stay clean.

## Design
Match the web UI: graphite palette, colour only for state (amber waiting, steel working, moss idle,
brick error, lilac manager), serif for titles, monospace for ids, light and dark, WCAG AA contrast
(body text >= 7:1, secondary >= 4.5:1). Copy: sentence case, no em dashes.

## Apple identifiers (shared by every Apple target; set by window 03-ios-app, change only here)
| what | value |
|---|---|
| bundle id prefix | `dev.drover` (iOS app `dev.drover.app`; `dev.drover.ios` is registered to another team, macOS app `dev.drover.macos`, widgets `<app>.widgets`, Safari web extension `<app>.safari` embedded in that app; there is no separate Safari app) |
| App Group | `group.dev.drover` (cached `native.summary` at `<container>/summary.json`, settings in `UserDefaults(suiteName:)`) |
| Keychain access group | `$(AppIdentifierPrefix)dev.drover.shared`, service `dev.drover.token`, accounts `main` and `widget` |
| URL scheme | `drover://session/<id>?host=<host>` (host optional, default local), `drover://board`, `drover://manager`, `drover://pair?url=<percent-encoded http(s) base URL>` (iOS: Settings with the address filled in, pairing started; macOS: a sheet that names the address; on both, only pairing again with the daemon in use starts by itself, and the link carries only the address, never a token) |
| SSE path (actual server) | `GET /api/stream` (the daemon's real route; `/api/events` is an alias only after core's server change). Auth via header, or `?token=` only when headers are impossible |

## Widget data handoff (window 05-widgets; follows the Apple identifiers table above)
- Summary cache: `<App Group container>/summary.json` holds the bare `result` object of `native.summary` (no
  `{ok,...}` envelope), written atomically; the file modification date is the fetch time. Whoever writes it (app or
  widget) calls `WidgetCenter.shared.reloadAllTimelines()` afterwards (apps only; widgets need not), and also
  `invalidateConfigurationRecommendations()` when the host list changed (watch complication choices come from it).
- Base URL for widgets: `UserDefaults(suiteName: "group.dev.drover")` key `drover.baseURL` (string). Apps write it.
- Widgets read only Keychain account `widget` (service `dev.drover.token`); never `main`.
- Widget extension targets in `Widgets/project.part.yml`: `DroverWidgets-iOS` (`dev.drover.app.widgets`),
  `DroverWidgets-macOS` (`dev.drover.macos.widgets`), `DroverWidgets-watchOS` (`dev.drover.app.watchkitapp.widgets`,
  assumes watch app `dev.drover.app.watchkitapp`). Host app targets list them under `dependencies` to embed.
  The watch has its own `group.dev.drover` container, filled by the watch app.
- Widget deep links use the scheme above: `drover://session/<id>?host=<host>` (id percent-encoded) and `drover://board`.
