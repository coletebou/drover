# openclaw-manager: Drover's OpenClaw fleet managers, installed from this directory

An OpenClaw manager is an OpenClaw 2026.11.33 gateway on loopback that runs the agent fleet through
the `drover` MCP tools and records what changed in the Drover truth file. It has full powers: OpenClaw's
`full` tool profile, exec with `security: full` and no approval prompts, files anywhere, web fetch, and
every `drover` tool (the MCP server does not limit a manager's writes). Its standing orders keep only
merges, deploys, production, force-pushes, large deletes, secrets, spending and messages to people for
the owner. Its model paths and phone-home off-switches are fixed by the files here.

Design: `docs/specs/2026-10-11-openclaw-manager-design.md`. This directory, plus an optional private
overlay (below), is the only source: no host-side copy is edited by hand, and `drover manager setup`
re-renders everything it owns.

## Install, update, remove

```bash
drover manager setup --scope all --exclude laptop --digest --actor manager --dry-run   # the plan; changes nothing
drover manager setup --scope all --exclude laptop --digest --actor manager   # an always-on box that covers the fleet
drover manager setup --scope local --actor manager-laptop                   # a laptop that covers itself
drover manager setup --profile mine --overlay ~/private/openclaw-manager --scope all --digest --actor manager
drover manager setup                       # later: refresh from this checkout (scope, profile and overlay from the manifest)
drover manager roles                       # the roles this checkout and the overlay define
drover manager profiles                    # the profiles this checkout and the overlay define
drover manager status                      # service, gateway, health, automations, cost, install, checks (egress; linger on Linux)
drover manager check --live                # egress check against the profile, plus the gateway's TCP peers
drover manager eval --levels low,high,default   # same questions at several thinking levels: reply times, graded answers
drover manager uninstall [--purge]         # --purge also deletes state, memory and secrets
```

`setup` is idempotent: a second run with nothing changed writes nothing and restarts nothing. It
restarts the service only when the launcher, the service file, the OpenClaw tree or node changed (or the
gateway was not running); a config change alone is hot-reloaded by OpenClaw. `--restart never|always`
overrides that. A start on a new OpenClaw tree runs `openclaw doctor --fix` first, with the gateway
stopped (`doctor` step): a new release can refuse to start on state it has not migrated yet (2026.11.6 on
a 2026.10.1 agent database). A large agent database can take tens of minutes; if Doctor fails, setup
stops with the gateway still stopped. It never prints a secret, and never deletes the pre-installer install dirs: it reports
them (`legacy` steps) for removal by hand once the new install is verified.

What it does, in order: picks the newest fnm node inside OpenClaw's own `engines` range; `npm ci`s the
committed lockfile with the npm `npm/package.json` pins (npm 12, which no Node release bundles yet: the node's own
npm fetches it once into `~/.local/share/drover/openclaw/npm-<version>/`) and applies `npm/patches.json` into `~/.local/share/drover/openclaw/<version>-<lock sha>-p<patch sha>/`
(a new tree per lockfile and patch set, so a running gateway's tree is never rewritten; a patch whose anchor
does not occur exactly once fails the install); creates `~/.openclaw-manager/.env` once from the profile's
sources, and on later runs refreshes a sourced line whose source now holds another value (a rotation there, or a
profile that reads it from another name), never a generated token and never a line its source lacks; renders `openclaw.json` (keeping the keys OpenClaw writes itself: `meta`, `wizard`,
`agents.entries`); refreshes the standing orders and seeds the other workspace files once; writes
`bin/ro`, `bin/run-gateway` and `bin/oc`; writes the service (systemd unit or launchd plist); runs
`openclaw config validate`; on a first install imports `exec-approvals.json` through `openclaw doctor
--fix`, later keeps the stored policy at that file's; (re)starts the service; on Linux, every run,
turns systemd linger on for the user (`loginctl --no-ask-password enable-linger`, else `sudo -n loginctl enable-linger`;
step `linger`: `on`, `enabled`, `unverified`, `would enable` or `failed`), because without it the user's systemd only
starts at a login, so after a reboot the manager stays down until someone logs in (a failure does not fail
setup: the step names the command for the owner, and `drover manager status` keeps flagging it);
writes the manifest `~/.openclaw-manager/drover-install.json`; then, once the gateway answers, creates the
role's missing automations, edits and enables existing jobs in place, and reads `openclaw health`.
While the gateway is still inspecting its databases, setup reports `health: starting` with the startup phase.

## What lives where

| In this directory (or the overlay) | On the host |
|---|---|
| `npm/package.json`, `npm/package-lock.json`: the pinned OpenClaw tree (596 packages, every platform's optional binaries; pinned to npm 12, whose `allowScripts` runs only OpenClaw's and esbuild's install scripts. To change the lockfile by hand you need npm 12 too: `npm install -g npm@12`; an older npm stops with `EBADDEVENGINES`. Bump `openclaw` in `package.json`, then `npm install --package-lock-only --allow-remote=all`: npm 12 reads OpenClaw's bundled dependencies from its archive and refuses that fetch (`EALLOWREMOTE`) without the per-command opt-in. `npm ci`, which setup runs, needs no opt-in); `npm/patches.json`: the edits setup makes to that tree (none today — OpenClaw 2026.11.6's automations take a thinking level natively, so there is nothing left to patch) | `~/.local/share/drover/openclaw/2026.11.33-<lock sha>/` (`npm ci`, then any patches; a patch set adds `-p<patch sha>` to the dir name; the last two trees are kept) |
| `openclaw.json`: the gateway config template; `{{NODE}}`, `{{DROVER_BIN}}`, `{{HOME}}`, `{{ACTOR}}` and the profile's `{{PORT}}`, `{{OTEL_ENDPOINT}}`, `{{CLIPROXY_API_KEY}}` are whole-string tokens (OpenClaw itself owns `${NAME}` env refs). It holds no key: each is a token or an env ref | `~/.openclaw-manager/openclaw.json` (0600) |
| `profiles/<p>.json`: what the gateway talks to: its config template, where each secret comes from (`from` a file, `key` when the line there has another name: `{"from": "~/.env_secrets", "key": "AWS_BEARER_TOKEN_BEDROCK_GOV"}`), extra environment, the template values, the egress allowlist, and `automations` (`{"fleet-digest": {"model": ..., "thinking": ...}}`: a role automation moved to a model this profile's providers have) | `~/.openclaw-manager/.env` (0600, created once; only the profile's names. A `--profile` switch to another profile drops the names it does not use, fills the ones it needs from their sources and keeps the old file as `.env.bak-<stamp>`; outside a switch a name written by hand is refused) |
| `profiles/<p>.json` `plugins`: OpenClaw plugin packages the profile's template needs, by id (`["codex"]` means `@openclaw/codex`), or `<id>:<package>` when the package is named otherwise (`amazon-bedrock:amazon-bedrock-provider`). List every plugin a profile's providers use, bundled or not: an install from an older OpenClaw otherwise keeps its old copy (cpt-dev-master ran amazon-bedrock 2026.10.1 under OpenClaw 2026.11.6, and every `bedrock-converse-stream` call failed with "No API provider registered"). Setup installs any the gateway does not report loaded, at the tree's own OpenClaw version (`openclaw plugins install npm:@openclaw/<id>@<version>`), and reinstalls one at another version. A scheduled job on a subscription (ChatGPT) login runs on the codex runtime and fails without `codex` | `<state>/npm/projects/` (OpenClaw's own plugin store) |
| `roles/<r>/role.json`: default profile, the `automations` every install owns (the `sweep`: Program 1's cron, prompt, model and thinking — an ordinary Automation since heartbeat config was retired in OpenClaw 2026.11.5, migrated by `openclaw doctor --fix` on an upgrade and created directly by setup on a fresh install), and duties with their own automations, model and thinking (setup creates, edits in place, enables and disables them) | the rendered config, `bin/run-gateway` and `openclaw automations` |
| `roles/<r>/AGENTS.md` (standing orders, every run), `roles/<r>/MEMORY.md` and `workspace/{SOUL,USER,IDENTITY}.md` (seeded once; the manager's own memory afterwards) | `~/.openclaw-manager/workspace/` |
| `workspace/<profile>/<file>`: a profile's own seed, used instead of `workspace/<file>` | `~/.openclaw-manager/workspace/` |
| `drover-settings.json` (written by Drover, 0600): the owner's saved default model and effort; `setup` applies it over the template's two paths | `~/.openclaw-manager/drover-settings.json` |
| `bin/ro`: a read-only helper shell (`ro help`), kept as a quick way to look without side effects | `~/.openclaw-manager/bin/ro` |
| `exec-approvals.json`: the exec policy (full, ask off, full fallback); setup keeps the stored policy at it (`openclaw approvals set --stdin`) | the state database (`openclaw approvals get`) |
| `systemd/openclaw-manager.service` (Linux; static, runs the launcher) or the plist `setup` renders (macOS, `dev.drover.manager`) | `~/.config/systemd/user/` or `~/Library/LaunchAgents/` |
| generated: `bin/run-gateway` (the service runs it: pinned node and tree, the secrets, the profile env, every egress switch) and `bin/oc` (the same environment for the CLI by hand, e.g. `~/.openclaw-manager/bin/oc gateway auth-token --show`) | `~/.openclaw-manager/bin/` |
| `bin/manager-say`: talk to a manager over `POST /v1/chat/completions` on loopback (the owner's conversation, `drover:<DROVER_OWNER>`, unless `MANAGER_SAY_USER` names another) | run from here |
| `env.example`: the secret names of the `default` profile, with where each comes from | |

Log: `~/.local/state/logs/openclaw-manager.log` on every host. Drover reads the manifest for the node and
tree it runs the console's CLI calls with (`openclaw.status`, `openclaw.check`, `openclaw.sweep`), and
starts that CLI with a clean environment plus the gateway token: never the daemon's own environment,
which holds other providers' keys (OpenClaw itself reads the manager's `.env` from its state dir). The
generated wrappers do the same for the gateway and for `oc` run by hand: they re-run themselves under
`env -i` with an allowlist before loading `.env`, so a shell that exports `OPENAI_API_KEY` cannot hand it on.

## Model and effort

The two defaults live in the config template: `agents.defaults.model.primary` (with its `fallbacks`) and
`agents.defaults.thinkingDefault`. The model catalog is whatever `models.providers.*.models` lists (each row's
`compat.supportedReasoningEfforts` is its allowed efforts; a run lowers a level the row does not list to the highest
listed one below it). From Drover:

| What | How |
|---|---|
| See DEFAULT, EFFECTIVE and the override for a conversation | `drover op openclaw.settings '{"thread":"main"}'`, the Manager view's *Model and effort* card, or `/settings` in the TUI and web composers |
| Override one conversation | `/model <name>`, `/effort <level>` (`/think`, `/thinking`); `/model default` and `/effort default` clear it. Op: `openclaw.settings.set` with `scope: "session"` (the default), `thread`, `model`, `effort` |
| Change the manager's defaults | `/settings default model <name>`, `/settings default effort <level>` or `drover op openclaw.settings.set '{"scope":"default","model":"...","effort":"...","actor":"owner"}'`. Only the owner's own clients; `"dryRun": true` checks and prints the plan |
| Put the defaults back to the template | `/settings default reset [model\|effort\|all]` or `openclaw.settings.reset` with `scope: "default"` |

How it takes effect (checked against OpenClaw 2026.10.1's docs and gateway source, not guessed):

- A **conversation override** is kept by Drover (`<drover state>/manager-overrides.json`) under that conversation's
  gateway user (`drover:<owner>` for main, `drover:<actor>:<thread>` otherwise). Before each message of that
  conversation the model goes on the request as `x-openclaw-model` (the gateway checks it against the agent's model
  policy and answers 400 for a model it does not allow) and, for an effort, Drover has the gateway session hold it
  with `openclaw gateway call sessions.patch` (`thinkingLevel`; the chat-completions endpoint has no per-request
  thinking field). If either is refused the message is not sent at the wrong setting: it fails and the failure is the
  turn's reply. The gateway lowercases the session key it derives from the user, so threads that differ only in case
  are one conversation there and here.
- A **default change** is `openclaw config set --batch-json` (schema-validated, all or nothing, hot-reloaded) on the
  live `openclaw.json`, plus `~/.openclaw-manager/drover-settings.json` (0600) holding the choice. `drover manager
  setup` renders the template and then applies that file over its two paths only, so a refresh keeps the choice;
  a saved model the rendered catalog no longer has is skipped with a `settings` step saying so, never written.
  `drover manager status` does not count the saved choice as drift. If `config set` refuses, the saved file is put back.
- Nothing is restarted. Nothing here prints a token, a base URL or a key: the catalog shows each model's name,
  reasoning flag and efforts only.

### Measuring a level before choosing it: `drover manager eval`

`drover manager eval` asks the manager the same questions at several thinking levels and prints, per level, how
many it answered, how many fact answers were right, and the median and worst time to the first text and to the
end of the reply. It runs through the daemon, so it works from any machine that reaches the manager's host.

- Each level runs in a conversation of its own (thread `eval-<run>-<level>`) with a conversation override, cleared
  when the run ends, also when it fails. The defaults and the `main` conversation are never touched. The eval
  threads stay in the manager's thread list afterwards.
- `default` is a level too: no override, the manager as installed. Put it beside the others to see what the
  default really costs. A default the model does not offer is lowered by OpenClaw without a word (`max` on a model
  that stops at `high` runs at `high`), while the same level as an override is refused; a refused level is
  reported as skipped with the gateway's reason and the rest still run.
- Built-in questions: a bare acknowledgement and a sum with no tools (the floor), two facts about the machine the
  eval runs from (sessions waiting there, its daemon's commit) graded against this daemon read just before and
  after each question, and one judgement question that is timed and never graded. The facts name one machine on
  purpose: the manager answers from its own host's board, and two hosts' boards need not list the same machines,
  so a fleet-wide count has no single right answer. `--questions FILE` takes your own: `[{ "key": "...", "text": "...", "expect": "regex" }]`
  (no `expect`: timed only).
- `--levels a,b,c` (default `low,medium,high,default`), `--timeout SEC` per question (default 240), `--out FILE`
  for the full result as JSON, `--json` to print that instead of the table. Exit 1 when nothing answered.
- One question at a time, one trial each: read the numbers as an indication. Every question is a real manager turn
  on the manager's model plan.

## One role, a scope per install, and profiles

Drover runs on many kinds of machines, so the code knows no identity, box or provider: a box without
`~/.openclaw-manager` has no manager and every console op says `configured: false`. Every manager runs
the same role (`roles/manager/`: one set of standing orders, one sweep automation, tools); what one
install covers is its scope, given to setup and kept in its manifest:

- `--scope local` (this host only) or `--scope all` (every host in `drover_fleet` it reaches), with
  `--exclude` for hosts that run their own manager. Two managers never sweep the same host, so pins,
  nudges, drives and notes are never doubled.
- `--digest` on the one manager that owns the 07:00 UTC `fleet-digest` and the merge-request watch; the others get
  neither the duty's tools nor the automation (setup disables it where the
  duty moved away, and re-enables it where it comes back).
- `--actor`: the WAL actor (`manager`, or `manager-<name>`); kept from the manifest so history and alerts
  stay continuous.

Every 5 minutes each manager sweeps its hosts and drives stopped sessions forward (Program 1 in
`roles/manager/AGENTS.md`): a session that stopped mid-task or asked a question at its prompt gets one
drive message telling it to continue, take its recommended option, or say what it needs from the owner; a
question dialog gets its recommended option only when that is reversible and local. Permission prompts
and anything destructive or outward-facing stay pinned for the owner.

The orders, prompt and memory seed are templates (`{{ACTOR}}`, `{{SCOPE}}`, `{{OWNER_NAME}}`, `{{OWNER}}`,
`{{DROVER_REPO}}`, `{{#digest}}...{{/digest}}`) that setup fills per install. The owner is configuration:
`DROVER_OWNER` (the WAL actor and MR author, default `owner`) and `DROVER_OWNER_NAME` (how the orders name
them, default "the owner"). Installs from before scopes migrate on their next plain `drover manager setup`:
role `fleet` became `--scope all --exclude macbook --digest --actor manager`, role `mac` became
`--scope local --actor manager-mac`.

| Example host | Scope | Actor | Service |
|---|---|---|---|
| an always-on Linux box | every host it reaches except `laptop`, owns the digest | `manager` | systemd |
| the laptop (a host no other box can reach, e.g. no SSH server) | this host | `manager-laptop` | launchd |

The `default` profile: commercial Bedrock in us-east-1 (Mantle and runtime, one bearer), the loopback
CLIProxyAPI (its key from `~/.env_secrets`, handed to the gateway as `${CLIPROXY_API_KEY}`), Exa, traces
to a Langfuse on this host (`127.0.0.1:3000`); every secret from `~/.env_secrets`, gateway port 18789. A
profile sets `port` and the template's `vars` (`{{OTEL_ENDPOINT}}`, `{{CLIPROXY_API_KEY}}`); pick one at
the first install with `--profile` (later runs keep the manifest's). Another kind of manager is a new
`profiles/<p>.json` (and a config template if it needs one), not a code change.
A profile may also set `flags`, lowercase on/off switches the role files read as `{{#name}}...{{/name}}`
(and `{{^name}}`) sections: `"flags": { "github": true }` lets an overlay's AGENTS.md send one fleet's
merge-request watch to GitHub and another's to its own forge. A flag can't reuse a scope or duty name
(`local`, `all`, `digest`); a section whose flag no profile sets reads as off.

## The private overlay

What one fleet needs and nobody else should see (its profiles with their endpoints and secret sources, its
own standing orders, the facts its manager is seeded with) lives outside this repo, in an overlay: a
directory laid out like this one. Name it with `DROVER_OPENCLAW_OVERLAY` (or `--overlay`, which wins);
`setup` records it in the manifest, so later runs, `drover manager status` and `check` read the same files
even from a shell or a daemon without the variable. `DROVER_OPENCLAW_OVERLAY=none` (or `--overlay none`)
turns it off.

- A file at `profiles/<p>.json`, `roles/<r>/role.json`, `roles/<r>/AGENTS.md`, `roles/<r>/MEMORY.md` or
  `workspace/[<profile>/]<file>` there is used instead of this directory's file at the same path; one this
  directory lacks is added (a profile or a role of your own). Each file stands on its own: an overlay may
  replace the orders and keep this checkout's `role.json`.
- A profile's config template (`openclaw.json` unless it names another) is looked up the same way.
- The lockfile, patches, `bin/`, `exec-approvals.json` and the systemd unit always come from this directory.
- Each run reports the files the overlay supplied (the `overlay` step, names only). A named overlay that is
  not a directory fails the run; an install whose profile is only in the overlay fails closed when the
  overlay is turned off (`no profile <p>`), and its console checks say the profile is not found.

For a manager using a separately supervised local embedding server, set `memory.search` in the profile's
config template so setup reapplies it on refresh. For an OpenAI-compatible llama-server, use
`provider: "openai-compatible"`, set `remote.baseUrl` to the server's loopback `/v1` URL, set `model` to
its model alias, and set `fallback: "none"` if embeddings should stay local. The Drover search embedder
starts on demand on a private, dynamic port. Give the manager a stable endpoint through your local supervisor.

To start one: copy `profiles/default.json` to `<overlay>/profiles/<name>.json`, change what differs (the
port, `OTEL_ENDPOINT`, where each secret comes from, the egress allowlist), and add `workspace/<name>/USER.md`
with what the manager should know about you and your projects.

Primary model (revised 2026-10-30): GPT-6.1 Sol **Standard** at max thinking on Mantle directly
(`amazon-bedrock-mantle/openai.gpt-6.1-sol`). UltraFast was ~6× Standard and was driving ~$1.4–1.8K/day;
the cliproxy UltraFast alias `gpt-6.1-sol-ultrafast-br` stays as an on-demand `/model` row only. GPT-6
Astra remains the first fallback (Mantle standard) and an on-demand UltraFast `/model` row.

Revised 2026-11-20 (the fleet's GPT-6.1 Sol / GPT-6 Astra -> GPT-6.2 Sol / GPT-6.2 Astra move): primary
is now `amazon-bedrock-mantle/openai.gpt-6.2-sol` (Standard, same price as 6.1 Sol; verified live on
Mantle; **no UltraFast tier** — Mantle answers `validation_error` for `service_tier: ultrafast`, and the
model is not served on Bedrock Runtime in practice either, so the `gpt-6.1-sol-ultrafast-br` cliproxy
alias stays the UltraFast Sol row). The first fallback is now `amazon-bedrock-mantle/openai.gpt-6.2-astra`
(Standard; also has an UltraFast tier, via the `gpt-6.2-astra-ultrafast-br` cliproxy row, an on-demand
`/model` pick only, once `~/.dotfiles/cliproxyapi/gen-config.sh` carries that alias on this host). The old
`openai.gpt-6.1-sol` and `openai.gpt-6-astra` rows stay defined (unused by the defaults) so an explicit
`/model` pick still resolves to them. There is no GPT-6.2 Luna or Terra on Bedrock; Luna stays
`openai.gpt-6-luna` for compaction/flush/sweep/dreaming, untouched by this move.

Context budget (2026-10-30): the Sol Standard row sets `contextWindow: 128000` so OpenClaw's
auto-compaction (default ~20k reserve) fires near ~108k tokens instead of waiting for the 272k Mantle
cap. `contextPruning.mode: cache-ttl` (30m, hardClear on) trims old tool results; compaction also has
`midTurnPrecheck`, `maxActiveTranscriptBytes: 2mb`, and an earlier memory flush (`softThresholdTokens:
20000`, `forceFlushTranscriptBytes: 1mb`). Compaction / flush / sweep / dreaming stay on Luna.

Efforts (2026-10-21; the sweep moved from heartbeat config to an ordinary Automation on the move to
OpenClaw 2026.11.6, same level): chats run at `thinkingDefault: max`, the `sweep` automation on Luna at its own `thinking`
(`high`, set in `roles/<r>/role.json`), the `fleet-digest` on GPT-6.1 Sol (Mantle standard tier) at
`max`, and compaction at `low`; `drover manager status` lists the sweep in the automations table next
to its model, the way it already did for the digest. A run lowers a
level its model row does not list (`compat.supportedReasoningEfforts`) to the highest listed one below
it, so the row caps every run on that model: the Sol Standard row lists `max` for the digest, Luna's stops at
`high`. Mantle itself accepts `max` for both (`/openai/v1/responses`, probed 2026-10-21).

Known gaps recorded in the spec: `openai.gpt-6.1-luna` does not exist on Bedrock (uses
`openai.gpt-6-luna`). The `usage-cost --json` figure is today's total, final only when
`cacheStatus.status` is `fresh` (the status op reports both).

## Decisions applied on 2026-10-13 (verified live on the first install)

All four are hot-reload paths in OpenClaw 2026.10.1 (`docs/gateway/configuration/hot-reload.md`:
`tools`, `skills`, `models` need no restart); the gateway log showed `config hot reload applied`
for each and the unit was not restarted.

### Weekly skill review: off
`plugins.entries.skill-workshop.config.autonomous.mode` is `"off"` (schema values: `off`, `propose`,
`auto`; default `auto`). Until OpenClaw 2026.11.33 the setting was `skills.workshop.autonomous.mode`;
that release made Skill Workshop a bundled plugin, rejects the old key, and reads the new entry only
from a config that records `meta.migrations.skillWorkshopPlugin: true`, which setup writes. `auto` runs the weekly `skill-collection-review` job and applies Workshop edits with the
normal file tools, which matters now that the manager can write in its workspace. After the change
the gateway converged the system-owned job: `openclaw cron list --all --json` shows
`skill-collection-review-main` with `enabled: false` and no `nextRunAtMs` (it was due
2026-10-14T20:35:57Z). `off` keeps only the suggestion nudge; nothing is captured or applied.

### File writes: workspace only (superseded on 2026-10-22 by the full tool profile above; kept for the record)
Before: `tools.deny` held `write`/`edit`/`apply_patch` and `ro` is read-only, so Program 1 could
not update `memory/state/last-sweep.md` (stuck at `ts: never`) and the first `fleet-digest` run
failed to write `digests/2026-10-13.md`. Now:
- `write` and `edit` are removed from `tools.deny` and added to `tools.alsoAllow` (the `minimal`
  profile only includes `session_status` and update-only `gateway`, so removing the deny alone
  does not expose them).
- `tools.fs.workspaceOnly: true` confines `read`/`write`/`edit`/`apply_patch` to
  `~/.openclaw-manager/workspace` (schema description; `docs/gateway/security/tool-permissions.md`).
  This also confines `read`, which matches AGENTS.md ("`read`: files in this workspace"); `ro`
  is still the only way to read the rest of `$HOME`.
- Unchanged: `apply_patch` stays denied (and `tools.exec.applyPatch.enabled: false`); `exec` stays
  `security=allowlist` with only `bin/ro`, `ask=off`, `askFallback=deny` (`openclaw approvals get
  --gateway`).

Verified on 2026-10-13:
- The 20:20:57Z heartbeat called `write` then `read` and rewrote `memory/state/last-sweep.md`
  (`ts: 2026-10-13T20:24:00Z`).
- `openclaw automations run fb32f853-2a63-4114-befe-b5e3ee5e559d --wait` finished `ok` and wrote
  `workspace/digests/2026-10-13.md` (2860 bytes, no secret patterns).
- Outside writes are refused. A throwaway session asked to `write` `/tmp/x` and
  `../x-outside-probe`; the trajectory shows two real `write` calls, both errors:
  `Path escapes sandbox root (~/.openclaw-manager/workspace)`. Neither file exists.

### Mantle (Luna, Astra standard): fixed
Symptom: every `amazon-bedrock-mantle` call since install returned `401 Invalid bearer token`
(372 in the gateway log, 0 successes), so Luna runs (heartbeat, digest, compaction, memory flush,
dreaming) fell back to `amazon-bedrock/us.anthropic.claude-sonnet-5-5`. Two separate faults, one
under the other:
1. **Auth (the 401).** `apiKey` was the string `"env:AWS_BEARER_TOKEN_BEDROCK"`, copied from the
   example in `docs/providers/bedrock-mantle.md`. OpenClaw 2026.10.1 only treats `${NAME}`, `$NAME`
   or a `{source:"env",provider,id}` SecretRef as an env reference (`dist/types.secrets-*.mjs`,
   `parseEnvTemplateSecretRef`); `env:NAME` is none of those and is not a known marker
   (`dist/model-auth-markers-*.mjs`). So `resolveUsableCustomProviderApiKey`
   (`dist/model-auth-provider-config-*.mjs`) returned it as a literal key, and the literal text went
   out as the bearer. Reproduced with curl: `Authorization: Bearer env:AWS_BEARER_TOKEN_BEDROCK`
   gets exactly `401 {"code":"invalid_api_key","message":"Invalid bearer token"}`. (The plugin's
   own implicit-discovery path emits the same `env:` marker, so the doc example looks valid; with
   discovery disabled it is just a string.) Fix: `"apiKey": "${AWS_BEARER_TOKEN_BEDROCK}"`, the form
   `EXA_API_KEY` already uses.
2. **Route (hidden behind the 401).** With the real bearer, `https://bedrock-mantle.us-east-1.api.aws/v1`
   only lists models (`GET /v1/models` 200, which is why the earlier bearer check passed);
   `POST /v1/chat/completions` and `/v1/responses` answer 400 "isn't supported on this route" for
   `openai.gpt-6-luna` and `openai.gpt-6-astra`. The OpenAI first-party models live under
   `/openai/v1`, the same base `~/.cli-proxy-api/config.yaml` (`codex-api-key` rows) and codex's
   built-in `amazon-bedrock` provider use. On `/openai/v1`, chat/completions still refuses function
   tools combined with `reasoning_effort` for Luna ("use /v1/responses"), so the provider now uses
   `api: "openai-responses"`, the codex wire. Probed `/openai/v1/responses` directly: tools,
   instructions, `store`, `prompt_cache_key`, `include: reasoning.encrypted_content`, streaming and
   efforts `none|low|medium|high|xhigh` all return 200 for Luna (`minimal` is rejected; the
   config lists only `low|medium|high`).

Region and model ids were already right (us-east-1, `openai.gpt-6-luna`, `openai.gpt-6-astra`).
Verified on 2026-10-13 after the hot reload: one gateway turn `openclaw agent --model
amazon-bedrock-mantle/openai.gpt-6-luna` answered `luna-ok` with `executionTrace.winnerModel =
openai.gpt-6-luna`, `fallbackUsed = false`; the 20:20:57Z heartbeat ran end to end on Luna
(`sessions tail`: `model.completed amazon-bedrock-mantle/openai.gpt-6-luna done`, 271 s, `ok`);
the `fleet-digest` run reports `provider amazon-bedrock-mantle, model openai.gpt-6-luna`; one Astra
standard turn answered `astra-ok` on `openai.gpt-6-astra`. Note: `openclaw sessions list` shows the
session's default model (`cliproxy/...`) in its `model` column, not the model that ran; read
`sessions tail` or the run's `executionTrace` instead.

### Prices: every configured model now has a real cost row
Before, Luna, Astra standard and both Claude rows cost 0, and the Astra UltraFast row had only its
output price, so `usage-cost` read $0 for the traffic that ran. Units are
USD per 1M tokens, which is what OpenClaw's calculator expects (`dist/usage-cost-*.mjs`:
`tokens * rate / 1e6`). No number below is an estimate.

| Model row | input | output | cacheRead | cacheWrite | long context (more than 272K input tokens) | Source |
|---|---|---|---|---|---|---|
| `amazon-bedrock/us.anthropic.claude-sonnet-5-5` | 2.20 | 11.00 | 0.11 | 2.75 (5m) | none listed | A, cross-check C |
| `amazon-bedrock/us.anthropic.claude-opus-5-5` | 4.40 | 22.00 | 0.22 | 5.50 (5m) | none listed | A, cross-check C |
| `amazon-bedrock-mantle/openai.gpt-6-luna` | 0.11 | 0.55 | 0.011 | 0.1375 | 0.22 / 0.825 / 0.022 / 0.275 | B1 |
| `amazon-bedrock-mantle/openai.gpt-6-astra` (Standard; fallback until 2026-11-20, see 6.2 Astra) | 11.00 | 55.00 | 1.10 | 13.75 (30m) | 22 / 82.50 / 2.20 / 27.50 | B2, D |
| `cliproxy/gpt-6-astra-ultrafast-br` (Astra, UltraFast) | 66.00 | 330.00 | 6.60 | 82.50 (30m) | 132 / 495 / 13.20 / 165 | B2 |
| `amazon-bedrock-mantle/openai.gpt-6.1-sol` (6.1 Sol, Standard; primary until 2026-11-20, see 6.2 Sol) | 2.20 | 11.00 | 0.11 | 2.75 (30m) | 4.40 / 16.50 / 0.22 / 5.50 | B3 ÷ 6 (UltraFast is 6× Standard) |
| `cliproxy/gpt-6.1-sol-ultrafast-br` (6.1 Sol, UltraFast; on-demand `/model`) | 13.20 | 66.00 | 0.66 | 16.50 (30m) | 26.40 / 99 / 1.32 / 33 | B3 |
| `amazon-bedrock-mantle/openai.gpt-6.2-sol` (6.2 Sol, Standard; **primary since 2026-11-20**; same price as 6.1 Sol; no UltraFast tier) | 2.20 | 11.00 | 0.11 | 2.75 (30m) | 4.40 / 16.50 / 0.22 / 5.50 | E |
| `amazon-bedrock-mantle/openai.gpt-6.2-astra` (6.2 Astra, Standard; **first fallback since 2026-11-20**) | 8.80 | 44.00 | 0.44 | 11.00 (30m) | 17.60 / 66.00 / 0.88 / 22.00 | E |
| `cliproxy/gpt-6.2-astra-ultrafast-br` (6.2 Astra, UltraFast; on-demand `/model`; promotional 3x Standard through 2027-02-28, 6x from 2027-03-01) | 26.40 | 132.00 | 1.32 | 33.00 (30m) | 52.80 / 198.00 / 2.64 / 66.00 | E |

Long-context rates go in `cost.tieredPricing` with `range: [0, 272001]` and `[272001]`: AWS
applies them to the whole request when input exceeds 272,000 tokens, and OpenClaw picks the tier
by prompt tokens (input + cacheRead + cacheWrite). Astra UltraFast/standard rows (contextWindow 278528) can reach it; the Sol Standard primary
rows `contextWindow: 128000` so OpenClaw compacts earlier and should not hit the long-context tier.

Sources (fetched 2026-10-13):
- **A**: AWS Bedrock pricing, https://aws.amazon.com/bedrock/pricing/ , Anthropic, table "Geo and
  In-region Cross-region Inference", US East (N. Virginia). The page renders prices from
  https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/bedrockfoundationmodels/USD/current/bedrockfoundationmodels.json
  (publication 2026-10-12T08:40:08Z); the row keys resolve to Sonnet 5.5 2.2 / 11 / 5m 2.75 /
  1h 4.4 / read 0.11 and Opus 5.5 4.4 / 22 / 5.5 / 8.8 / 0.22. The `us.` ids are US geo CRIS, which
  carries the 10% premium over the Global CRIS row (Sonnet 2 / 10 / 2.5 / 4 / 0.1, Opus 4 / 20 / 5 / 8 /
  0.2). The page also notes that Sonnet 5.5 cache read dropped 50% from 2026-10-07.
- **B1/B2/B3**: AWS model cards, https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-luna.html ,
  `model-card-openai-gpt-6-astra.html`, `model-card-openai-gpt-6-1-sol.html`, column "Mantle
  in-Region" / "In-Region (us-east-1)" (bedrock-mantle us-east-1 supports In-Region only; the
  cards say these prices already include the 10% premium). UltraFast is 6x Standard per the cards.
- **C**: Claude Code 2.1.296 on a dev box. Its baked catalog maps `us.anthropic.claude-sonnet-5-5`
  to `tier_2_10_cache_read_0_10` and `us.anthropic.claude-opus-5-5` to `tier_4_20_cache_read_0_20`.
  Eight `claude -p --bare --output-format json` calls on those ids reproduce `total_cost_usd`
  exactly at the Global rates. For example, Sonnet with 10735 1h-cache-write tokens costs
  $0.042988 (4.00/M), and with 10709 cache-read tokens $0.0011669 (0.10/M). Claude Code reports
  `costBasis: "list"` and applies no geo premium on Bedrock, so it is 10% under the AWS bill for
  `us.` profiles. A is used.
- **D**: AWS Price List API, offer `AmazonBedrockFoundationModels`, us-east-1, version
  20261012084008: "OpenAI GPT-6 Astra" `input_tokens_standard` 11, `output_tokens_standard` 55,
  `cache_read_tokens_standard` 1.10, `cache_write_tokens_30m_standard` 13.75. This matches B2.
  Luna and 6.1 Sol are not in that offer file, so B1/B3 rest on the model cards alone. Codex 0.162.1
  ships no prices.
- **E** (2026-11-20): live probes on Mantle us-east-1 via Codex, plus the public AWS model cards for
  GPT-6.2 Sol and GPT-6.2 Astra. 6.2 Sol: works at Standard, same price as 6.1 Sol; `service_tier:
  ultrafast` answers `validation_error` (no UltraFast tier); not served on Bedrock Runtime
  (`global.`/`us.` ids failed 6/6 live). 6.2 Astra: works at both Standard and UltraFast; UltraFast is
  a *promotional* 3x Standard through 2027-02-28, rising to 6x from 2027-03-01 (unlike 6.1 Sol/6
  Astra's flat 6x) — re-check and re-price the UltraFast row before/at that date. No GPT-6.2 Luna or
  Terra exists on Bedrock (404); Luna stays on `openai.gpt-6-luna`.

Why `cacheWrite` is the 5-minute rate for Claude: OpenClaw's Bedrock Converse provider writes
5m cache points unless `cacheRetention: "long"` is set (`extensions/amazon-bedrock/dist/stream.runtime.js`,
`resolveCacheRetention` default `short`). Any 1h writes are priced by OpenClaw at 2x input
(4.40 / 8.80), which matches AWS's 1h column. Mantle reports `cache_write_tokens` for the OpenAI
models, and OpenClaw books them as `cacheWrite`. A Luna probe recorded 6847 of them.

Not covered: memory-search embeddings (`amazon.nova-2-multimodal-embeddings-v1:0`) have no cost
field in `openclaw.json`, and `usage-cost` does not count them. No us-east-1 SKU for that id was
found in the price-list files.

Effect on recorded cost (2026-10-13): `usage-cost` re-estimates every entry that has no recorded cost
from the current rows, so history re-priced as well. 10-11 went from $0.13 to $2.17, 10-12 from
$6.49 to $27.97, and 10-13 from $0 to $18.48 (28.8M tokens, through 20:43Z, mostly Sonnet fallback
caused by the Mantle 401). (The budget guard of that day paused the heartbeat at 20:44Z; it was
removed on 2026-10-14 with no cap in its place.) On Luna the same work is far cheaper: the `fleet-digest` run (2648 output,
375103 cache-read, 43021 cache-write tokens) costs about $0.0115.

## Still open
- Spend: no cap by design (2026-10-14). Cost stays visible in `usage-cost` and the Drover
  Manager panel, which is why the price rows above must stay accurate.
- GPT-6.2 Astra UltraFast pricing is a promotion: 3x Standard through 2027-02-28, 6x from
  2027-03-01. Re-price the `cliproxy/gpt-6.2-astra-ultrafast-br` row before that date — the
  long-context tier numbers in the table above are 3x-promo, not the post-promo 6x.
- `drover manager check --live` lists the TCP peers of the gateway and its direct children at one
  instant; an idle gateway can show none. On 2026-10-13 a 45 s sample of every PID in the unit's cgroup
  during a Luna turn saw only the profile's trace endpoint, 127.0.0.1, one `bedrock-mantle.us-east-1.api.aws`
  address and one `bedrock-runtime.us-east-1.amazonaws.com` address.
- OpenClaw's `docs/providers/bedrock-mantle.md` manual example (`/v1` base, `env:` apiKey,
  `openai-completions`) does not work for the OpenAI GPT-6 models with discovery off. Not yet
  reported upstream.
Closed on 2026-10-11: Drover has `DROVER_MCP_ACTOR` and the `core/openclaw.js` chat adapter
(`drover op sessions.message '{"id":"manager","text":"..."}'`). Closed on 2026-10-20: the workspace files
live in this directory (`roles/`, `workspace/`), the install is `drover manager setup` (it replaced
`install-commands.md`, `macos/install.sh` and the `~/code/openclaw-manager-poc` copy),
and the egress check is `drover manager check` (it replaced `check-egress.sh` and runs on macOS too).
