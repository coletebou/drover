# Drover: guide for coding agents

A control plane for every coding agent (Claude Code, Codex, Hermes Agent, Grok bots, the OpenClaw fleet
manager) across every machine someone runs them on: a per-machine daemon, a browser UI, a terminal UI, an MCP
server, and native Apple clients, all built on zero npm dependencies. Humans start at [README.md](README.md);
this file is what an agent needs on top of it. `CLAUDE.md` only imports this file — edit this one.

## Read before changing behaviour

- [web/README.md](web/README.md): the daemon, every op, plugins, settings files, the truth file, Grok bots.
- [native/CONTRACT.md](native/CONTRACT.md): the HTTP+SSE API every native client and extension relies on.
- [docs/wal-retention.md](docs/wal-retention.md): how the truth file is trimmed.

## Hard rules

- **Public repo (Apache-2.0).** Never commit secrets, real hostnames, tokens, or private fleet details.
  README and docs already generalize examples (`box-a`, `devbox`) — keep new examples that way too.
- **Never log, print, hardcode or commit a bearer token.** Tokens live in the Keychain (Apple apps),
  `chrome.storage.local` (never `sync`, Chrome extension), or `$DROVER_TOKEN_FILE` (daemon). Widgets get only
  the read-only widget token.
- **Zero npm dependencies in `web/`.** Don't add one without discussing it — it's a stated design constraint,
  not an oversight.
- **The truth file (`claude/drover-events.jsonl`) is append-only.** Never rewrite or reorder it; new event
  types need a validator (see `core/plugins.js` event-type shape) not a schema migration.
- **Core stays generic.** Anything only one fleet needs (a private forge, a personal memory service, non-ssh
  hosts) is a plugin (`core/plugins.js`), loaded from outside this repo. Don't bake fleet-specific logic into
  `core/` or `web/README.md`.
- Never skip, weaken or delete a test to get green; change one only when the intended behavior changed.
- No formatter (no Prettier). Match the surrounding style.
- Self-hosted runners (label `drover`, `drover-mac`) are private-repo-only and never run a fork's pull
  request — don't change `build.yml`'s runner selection without preserving that boundary.

## Where things are, and what a change can break

| Path | Holds | Its changes can break |
|---|---|---|
| `web/core/api.js`, `core/ops-meta.js` | the op table every client calls, and its MCP/schema metadata | web UI, TUI, MCP server, every native client (`native/CONTRACT.md`) |
| `web/core/` adapters (`tmux`, `claude`, `codex`, `cursor`, `antigravity`, `hermes`, `hosts`, `events`, `memory`, `skills`, `launch`, `effort`, `trust`, `remote`, `terminals`, `filewait`, `session-filter`, `lineage`, `owner`, `env`) | per-engine and per-feature logic | the op(s) each adapter backs |
| `web/ui/agents.js`, `web/core/agents.js`, `web/core/agent-reports.js`, `web/core/agent-cli.js`, `web/core/integration.js` | the agent model (states, who decides, channels, the send plan), the `agents.*` ops, agent self-reports and seen marks, `drover agent` / `drover agents` / `drover integration` / `drover tmux status` | every surface's state word and send: board strips (`native.board`, `fleet.summary`), the web UI, the TUI, MCP `drover_agents` / `drover_send`, native clients. `ui/agents.js` is pure and also runs in the browser: no node imports |
| `web/core/search/` | the sqlite + llama-server embedding search index | `drover search`/`drover grep`, the Search view |
| `web/core/bots/` | the Grok bot gateway: OAuth, tools, tenant access, policy (what leaves for a bot, redacted) | `web/server/botgate.js`, bot-facing data exposure |
| `web/core/docker.js`, `docker-format.js` | docker stacks discovery/formatting | `drover stacks`, the Stacks view |
| `web/server/http.js` | HTTP + SSE front, bearer-token auth | every client's connection |
| `web/ui/` | the browser single-page app (vanilla ES modules) | the web UI only |
| `web/tui/` | the terminal UI | `drover tui` only |
| `web/mcp/server.js` | maps MCP tools onto `core/api.js` | Claude Code / Codex `drover_*` tools |
| `web/openclaw-manager/` | the fleet-manager agent's config, roles, profiles | `drover manager setup`, the manager popup |
| `native/` | macOS/iOS/watchOS apps, menu bar, widgets, Chrome/Safari extensions — all speak `native/CONTRACT.md`'s API | native clients only; server-side contract changes break all of them at once |
| `skills/`, `integrations/` | agent-facing skills (`drover`, `drover-manager`) and the Grok-bot skill | how agents are told to use Drover |
| `integrations/claude-code/drover-hooks/` | Claude Code plugin: `hooks/report.sh` writes one state file per session (`reports/<session id>.json`) | a session's reported state; without it Drover reads that session's pane more often, and a changed file format must still parse in `core/agent-reports.js` |
| `integrations/claude-code/drover-deck/` | Drover Deck, a Claude Code mod: a client of `native/CONTRACT.md` drawn inside Claude Code (pane, band, `/fleet`, `/tell`, `/peek`) | the mod only; a server-side change to an op it calls breaks it too (its README lists them) |

## Checks: run what your diff can break, and let CI run the rest

```sh
cd web && node --test test/*.test.js                      # full web/daemon suite
cd web && node --test test/docker.test.js                  # one file
cd native/Extensions/chrome && node --test test/*.test.js   # Chrome extension
cd native/Extensions/safari && node --test test/*.test.mjs  # Safari extension
cd native/Packages/DroverKit && swift test --skip ClientTests --skip GlueTests   # portable native logic (needs Swift 6.4)
native/script/typecheck.sh <macos|ios|watchos> <paths>      # native typecheck without an Xcode license
cd web && node --test test/agents-model.test.js test/agents-ops.test.js test/agents-reports.test.js test/agents-cli.test.js test/ui-agents-*.test.js   # the agent model, ops, reports, CLI, views
claude plugin validate integrations/claude-code/drover-hooks   # the hooks plugin
claude plugin validate integrations/claude-code/drover-deck   # the Claude Code mod: what loads, and its type errors
claude plugin test integrations/claude-code/drover-deck       # its suite (needs the claude CLI; CI runs it in the web job)
```

- **The full gate is `.github/workflows/build.yml`**, on every push and pull request: the web/daemon suite,
  both extension suites, `swift-linux` (DroverKit), and `apple` (unsigned Xcode builds, hosted on a public
  repo, gated behind `DROVER_MAC_RUNNER` on a private one). A run skips what the change cannot break: the
  native jobs when it touches neither `native/` nor `build.yml`, and everything on a push to master whose
  commit already passed on a branch (so push the branch, wait for green, then fast-forward master). Something
  outside `native/` that the native jobs come to read has to be added to the `changes` job's path pattern.
  Trigger a full run on a branch with `gh workflow run build.yml --ref <branch>` (a manual run skips nothing),
  watch with `gh run watch <id> --exit-status`.
- `signed.yml` (manual only, needs signing secrets) and `screenshots.yml` (manual or on `screenshots/**`
  pushes) are separate — don't run them without being asked.

## Running it

```sh
drover serve      # foreground daemon, http://127.0.0.1:7337
drover open        # prints the URL with its token
drover status       # daemon up? which commit? needs a restart?
drover tui          # terminal UI: manager, board, sessions, every web view
drover mcp          # MCP server on stdio
```

For a UI change, `web/test/devworld.js --showcase` serves synthetic sessions/hosts so you don't need a real
fleet (see [docs/screenshots/README.md](docs/screenshots/README.md) for how the project's own screenshots
are made from it).

## Known traps

- The board strip is the agent row, and `web/ui/agents.js` is shared by core, the browser, the TUI and the MCP server,
  so a change there is cross-cutting: run the full web suite, not just the `agents-*` tests. Its states, glyphs and the
  send plan are what every client shows and every `drover_send` obeys (`docs/specs/2026-12-20-one-agent.md`).
- The Claude Code message-injection path (`~/.claude/sessions/<pid>.json`, `/tmp/cc-socks/<pid>.sock`) is
  version-pinned behavior verified on Claude Code 2.1.296 (`web/README.md`, "How it talks to agents") — a
  Claude Code update can silently change the socket protocol.
- `claude agents` and the survey summarizer kill `claude`'s whole process group on timeout
  (`core/proc.js` `run` with `group: true`). A pid-only kill leaves the `security` child behind when
  `securityd` hangs, and those orphans filled a Mac's process table on 2026-11-10. `group` stays off
  for `ssh`, which needs a controlling terminal to ask for a passphrase. After one timeout the agents
  poll pauses from 1 minute up to 15 minutes (`web/README.md`, "How it talks to agents").
  That poll runs with `CLAUDE_CODE_SIMPLE=1`, and its result is shared for a minute: without the variable, a
  login token near expiry makes each run start an OAuth refresh it never waits for, which can kill the login.
  Keep every `claude` call that only reads a listing on that variable.
- The repo was renamed from apx-web (CLI `apxw`) on 2026-10-15. The compatibility shim (`apxw` symlink,
  `APXW_*` env fallbacks, importing `claude/apx-events.jsonl`) was scheduled to be removed 2026-11-15.
  That date has passed and, as of 2026-11-16, the shim is still in `web/bin/drover`, `core/envvars.js`,
  `core/paths.js`, `core/events.js` and `core/remote.js`. The deprecation line still names 2026-11-15.
  Leave the fallbacks until a change removes them (`web/README.md`, "Renamed from apx-web").
- The gitleaks RSA-public-key allowlist in `.gitleaks.toml` is scoped by line content (`regexTarget =
  "line"`), not by path, on purpose: gitleaks 8.30 exempts an entire file once any path allowlist matches it,
  even under `condition = "AND"`. Don't "simplify" it back to a path rule.
