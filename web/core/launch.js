// Launch agents: resolve a profile into argv/env, then start it in tmux
// (interactive) or hold it headless in the daemon. Every launch is recorded as
// a `launch` event in the truth file. Claude launches draw a credential from
// the pool in core/credpool.js (profiles.json "credentials"); only the
// credential id is recorded (event, headless entry, result), never a value.
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path, { dirname } from 'node:path';
import { envvar } from './envvars.js';
import { fileURLToPath } from 'node:url';
import { uuidv7 } from './ids.js';
import * as tmux from './tmux.js';
import * as claude from './claude.js';
import * as hookSetup from './hooks.js';
import * as codex from './codex.js';
import * as hermes from './hermes.js';
import * as cursor from './cursor.js';
import * as antigravity from './antigravity.js';
import { append } from './events.js';
import { checkEffort, checkModelEffort } from './effort.js';
import { loginShellPath } from './proc.js';
import { trustFolder, onboardClaude, answerClaudeApiKey } from './trust.js';
// Cycle: credpool.js imports loadProfiles from here. Neither module uses the
// other at module load, so the cycle is safe.
import * as credentials from './credpool.js';
import { runBudget, checkClass, BUDGET_ENGINES, TMUX_ONLY_ENGINES } from './budget.js';

function expandHome(s) { return typeof s === 'string' ? s.replace(/^~(?=$|\/)/, process.env.HOME) : s; }

/** The profiles.json beside web/core: the default, and what a custom file falls back to for an engine it has no section for. */
const SHIPPED_PROFILES = path.join(dirname(fileURLToPath(import.meta.url)), '..', 'profiles.json');
/** The launch profiles: DROVER_PROFILES (a leading ~ is this user's home), else the shipped profiles.json. */
export const PROFILES_FILE = expandHome(envvar('PROFILES')) || SHIPPED_PROFILES;
/** The engines a profiles file has a section for. */
const ENGINE_SECTIONS = ['claude', 'codex', 'hermes', 'cursor', 'antigravity'];

/**
 * The profiles file. A custom one (DROVER_PROFILES) written before an engine existed, as a fleet's own file usually is
 * when Hermes arrives, gets that engine's shipped section, so the engine launches without the file being edited; a
 * section the file has is always its own.
 */
export async function loadProfiles() {
  const own = JSON.parse(await readFile(PROFILES_FILE, 'utf8'));
  if (PROFILES_FILE === SHIPPED_PROFILES || ENGINE_SECTIONS.every((e) => own[e])) return withHostDefaults(own);
  const shipped = JSON.parse(await readFile(SHIPPED_PROFILES, 'utf8'));
  return withHostDefaults({ ...own, ...Object.fromEntries(ENGINE_SECTIONS.filter((e) => !own[e] && shipped[e]).map((e) => [e, shipped[e]])) });
}

/** The variable that names this host's default profile for an engine: DROVER_CLAUDE_PROFILE, DROVER_CODEX_PROFILE, DROVER_HERMES_PROFILE. */
export const hostDefaultVar = (engine) => `DROVER_${engine.toUpperCase()}_PROFILE`;

/**
 * One shared profiles file serves hosts that want different defaults (a work box whose Claude runs through a
 * gateway wrapper, a personal box that runs plain `claude`). DROVER_<ENGINE>_PROFILE, read from the daemon
 * environment at each call, names this host's default for that engine: the profile it names becomes the only one
 * marked default, so a launch with no profile, the launch view and launch.profiles all agree. Unset, the file's
 * own default stands. A name the file does not have is reported as hostDefaultMissing on that engine's section,
 * and resolveProfile refuses a launch that would fall back to the file's default because of it.
 */
function withHostDefaults(all) {
  const out = { ...all };
  for (const e of ENGINE_SECTIONS) {
    const want = envvar(`${e.toUpperCase()}_PROFILE`);
    const sec = out[e];
    if (!want || !Array.isArray(sec?.profiles)) continue;
    if (!sec.profiles.some((p) => p.id === want)) { out[e] = { ...sec, hostDefaultMissing: want }; continue; }
    out[e] = { ...sec, profiles: sec.profiles.map((p) => ({ ...p, default: p.id === want })) };
  }
  return out;
}

/**
 * A Claude profile's command, checked and with a leading ~ expanded: a non-empty array of non-empty strings with no
 * NUL, run instead of `claude` with Claude's argv after it (core/claude.js claudeCommand). Only Claude launches build
 * their argv around it, so a Codex or Hermes profile that sets one is refused rather than silently ignored.
 */
function checkCommand(engine, p) {
  if (p.command === undefined || p.command === null) return undefined;
  if (engine !== 'claude') throw new Error(`profile ${p.id}: command is supported for Claude profiles only`);
  if (!Array.isArray(p.command) || !p.command.length || !p.command.every((s) => typeof s === 'string' && s.length && !s.includes('\u0000'))) {
    throw new Error(`profile ${p.id}: command must be a non-empty array of non-empty strings, the program first`);
  }
  return p.command.map(expandHome);
}

/** The tmux session a tmux launch that names none opens its window in, used when the profiles name none either. */
export const FALLBACK_TMUX_SESSION = 'agents';
/** The profiles' tmuxSession, else the first of their tmuxSessions (the suggestions), else FALLBACK_TMUX_SESSION. */
export function defaultTmuxSession(profiles) {
  const named = [profiles?.tmuxSession, ...(Array.isArray(profiles?.tmuxSessions) ? profiles.tmuxSessions : [])];
  return named.find((s) => typeof s === 'string' && s.trim())?.trim() ?? FALLBACK_TMUX_SESSION;
}

export async function resolveProfile(engine, profileId) {
  const all = await loadProfiles();
  const eng = all[engine];
  if (!eng) throw new Error(`unknown engine ${engine}`);
  if (!profileId && eng.hostDefaultMissing) throw new Error(`${hostDefaultVar(engine)} names profile ${eng.hostDefaultMissing}, which the profiles file has no ${engine} profile for; nothing was started`);
  const p = profileId ? eng.profiles.find((x) => x.id === profileId) : eng.profiles.find((x) => x.default) ?? eng.profiles[0];
  if (!p) throw new Error(`unknown profile ${profileId} for ${engine}`);
  if (p.requires && !process.env[p.requires]) throw new Error(`profile ${p.id} requires ${p.requires} in the environment of this host`);
  const command = checkCommand(engine, p);
  return { ...p, argv: (p.argv ?? []).map(expandHome), env: p.env ?? {}, ...(command ? { command } : {}) };
}

const SAFE_NAME = (s) => String(s ?? '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'agent';

/** Test seams: the tmux window spawner, the headless Claude and Hermes classes, the Codex thread starter, the Codex model catalog, the agent PATH, the folder trust step, Claude's first-run onboarding, its custom-API-key answer and the Hermes pane record. Default to the real adapters. */
export const _deps = { newWindow: (opts) => tmux.newWindow(opts), HeadlessClaude: claude.HeadlessClaude, HeadlessHermes: hermes.HeadlessHermes, startCodexThread: (opts) => codex.startThread(opts), codexModelEfforts: () => codex.modelEfforts(), agentPath: () => loginShellPath(), trustFolder: (engine, dir, opts) => trustFolder(engine, dir, opts), onboardClaude: (opts) => onboardClaude(opts), answerClaudeApiKey: (opts) => answerClaudeApiKey(opts), rememberHermesPane: (title, window) => hermes.rememberPane(title, window, { home: hermes.rootHome() }) };

/** The engines a launch starts; anything else is a Claude launch, as it always was. */
const ENGINES = new Set(['claude', 'codex', 'hermes', 'cursor', 'antigravity']);

/**
 * A tmux window cannot be watched for exit from here, so a tmux launch counts
 * against its credential for this long and then expires. Headless sessions are
 * released the moment their process exits.
 */
export const TMUX_ACTIVE_TTL_MS = 6 * 3600_000;
/** Failovers per headless session; after that a throttle is only recorded. */
export const MAX_FAILOVERS = 3;
const THROTTLE_RE = /\b429\b|throttl|rate.?limit|too many requests/i;
const FAILOVER_NUDGE = 'The previous request was rate limited and this session was resumed under a different credential. Continue the task from where you left off.';
/**
 * Env for every Claude session Drover launches. Nobody watches these, so they run
 * in Claude Code's persistent retry mode (waits out 429/529, retries other
 * transient errors in the turn). Headless failover still fires: each retry
 * emits a stream-json system/api_retry event whose 429 throttleDetail matches.
 * Spread first, so a profile or credential env can override it.
 */
const UNATTENDED_CLAUDE_ENV = Object.freeze({ CLAUDE_CODE_RETRY_WATCHDOG: '1' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());

/** Headless sessions the daemon is holding. */
export const headless = new Map();   // id -> { engine, handle, cwd, events[], subscribers:Set, credential, failovers, ... }

function recordHeadlessEvent(entry, ev) {
  entry.events.push({ ts: new Date().toISOString(), ...ev });
  if (entry.events.length > 2000) entry.events.splice(0, entry.events.length - 2000);
  for (const s of entry.subscribers) { try { s(ev); } catch { /* subscriber gone */ } }
}

/**
 * Is this stream-json event a throttle (429 / rate limit) worth failing over
 * for? Returns a short detail string or null. Model prose that merely talks
 * about rate limits does not count: assistant text only matches in the
 * "API Error ..." form, and stderr/system lines only while a turn is in flight.
 */
export function throttleDetail(d, { busy = true } = {}) {
  if (!d || typeof d !== 'object') return null;
  const text = (s) => (typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s));
  if (d.type === 'result') {
    if (!d.is_error) return null;
    const t = text(d.result ?? d.error ?? d.message ?? '');
    return THROTTLE_RE.test(t) ? t.slice(0, 200) : null;
  }
  if (d.type === 'stderr' || (d.type === 'system' && d.subtype !== 'init')) {
    if (!busy) return null;
    const t = d.type === 'stderr' ? text(d.text) : text({ ...d, type: undefined });
    return THROTTLE_RE.test(t) ? t.slice(0, 200) : null;
  }
  if (d.type === 'assistant') {
    for (const b of d.message?.content ?? []) {
      if (b?.type === 'text' && typeof b.text === 'string' && /^\s*API Error/i.test(b.text) && THROTTLE_RE.test(b.text)) return b.text.slice(0, 200);
    }
  }
  return null;
}

/**
 * Start (or restart, on failover) the claude child for a headless entry. Each
 * attach bumps entry.generation so callbacks from a replaced child are ignored.
 */
/**
 * --settings with Drover's hooks for an interactive Claude launch, or []. Opt in with DROVER_LAUNCH_HOOKS=1: the hook is
 * a machine's install (drover hooks install, or the settings generator), which reaches every session, the ones started
 * by hand and through wrappers too, and a launch stays exactly the argv it was asked for. With it on, a launch passes
 * the hooks when the user's settings do not have them (core/hooks.js launchNeedsHooks), and only for Claude itself
 * with no --settings of its own: a second
 * --settings would replace the one a profile or a wrapper (a launcher that points Claude at another endpoint) passes,
 * and that session would lose its settings. Those install the hooks once instead (drover hooks install).
 */
async function launchHookArgs(profile) {
  if (process.env.DROVER_LAUNCH_HOOKS !== '1') return [];
  const cmd = claude.claudeCommand(profile);
  const plain = cmd.length === 1 && /(^|\/)claude$/.test(cmd[0]);
  if (!plain || (profile?.argv ?? []).some((a) => a === '--settings' || String(a).startsWith('--settings='))) return [];
  return (await hookSetup.launchNeedsHooks()) ? ['--settings', hookSetup.launchSettings()] : [];
}

function attachHeadlessClaude(entry, { profile, model, effort, resume, env }) {
  const gen = ++entry.generation;
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });
  const h = new _deps.HeadlessClaude({
    cwd: entry.cwd, profile, model, effort, resume, env,
    onEvent: (d) => {
      if (entry.generation !== gen) return;
      const busy = entry.status === 'busy';
      if (d.type === 'system' && d.subtype === 'init') { entry.sessionId = d.session_id; entry.status = 'ready'; }
      if (d.type === 'result') entry.status = 'idle';
      if (d.type === 'assistant') entry.status = 'busy';
      recordHeadlessEvent(entry, d);
      const detail = throttleDetail(d, { busy });
      if (detail) maybeFailover(entry, detail);
    },
    onExit: (code) => {
      resolveExit();
      if (entry.generation !== gen) return;
      entry.status = 'exited'; entry.exitCode = code;
      if (entry.credential) credentials.release(entry.credential, entry.id);
      recordHeadlessEvent(entry, { type: 'exit', code });
    },
  });
  h.exited = exited;
  entry.handle = h;
  if (!entry.sessionId) entry.sessionId = h.sessionId;
  return h;
}

function maybeFailover(entry, detail) {
  if (entry.failoverInFlight || entry.status === 'stopped' || entry.status === 'exited') return;
  entry.failoverInFlight = failover(entry, detail)
    .catch((e) => recordHeadlessEvent(entry, { type: 'failover', from: entry.credential, to: null, reason: `failover failed: ${e.message}` }))
    .finally(() => { entry.failoverInFlight = null; });
}

/**
 * Headless failover: record the throttle against the current credential, pick
 * another one, stop the child, resume the same session id under the new env,
 * and nudge it to continue. Capped at MAX_FAILOVERS per session.
 */
async function failover(entry, detail) {
  const from = entry.credential;
  let clean = detail.slice(0, 200);
  if (from) clean = (await credentials.recordThrottle(from, detail)).detail;
  if (!from) { recordHeadlessEvent(entry, { type: 'failover', from: null, to: null, reason: 'session has no pool credential', detail: clean }); return; }
  if (entry.failovers >= MAX_FAILOVERS) { recordHeadlessEvent(entry, { type: 'failover', from, to: null, reason: `cap of ${MAX_FAILOVERS} failovers reached; throttle recorded only`, detail: clean }); return; }
  let next = null;
  try { next = await credentials.pick('auto', { engine: 'claude', exclude: [from], route: entry.credentialRoute ?? null }); }
  catch (e) { recordHeadlessEvent(entry, { type: 'failover', from, to: null, reason: e.message, detail: clean }); return; }
  if (!next) { recordHeadlessEvent(entry, { type: 'failover', from, to: null, reason: 'no other credential available', detail: clean }); return; }

  const old = entry.handle;
  entry.generation++;                       // the old child's callbacks are stale from here on
  entry.status = 'failover';
  old.stop();
  await Promise.race([old.exited, sleep(3000)]);
  if (entry.status === 'stopped') return;   // stopped by hand while we waited
  credentials.release(from, entry.id);
  await credentials.acquire(next.id, entry.id);
  entry.credential = next.id;
  entry.failovers += 1;
  // The resumed child keeps the session's launch effort, as it keeps the profile and model.
  const h = attachHeadlessClaude(entry, { profile: entry.profileResolved, model: entry.model, effort: entry.effort, resume: entry.sessionId, env: { ...UNATTENDED_CLAUDE_ENV, PATH: entry.agentPath, ...entry.profileEnv, ...next.env } });
  recordHeadlessEvent(entry, { type: 'failover', from, to: next.id, reason: next.reason, detail: clean, failovers: entry.failovers });
  h.send(FAILOVER_NUDGE);
  entry.status = 'busy';
}

/** Request fields only a Claude session has: they are dropped, and the result says so, when a budget pick moves the launch to another engine. */
const CLAUDE_ONLY_FIELDS = ['model', 'effort', 'apiKey'];

/**
 * A launch on a profile with a `budget` class (profiles.json) asks the budget check (core/budget.js) which route has
 * room, then launches as the answer says: a Claude route keeps the engine and takes the pick's profile; a Codex or
 * Cursor route switches the engine, keeping the prompt, cwd, name, mode and tmux session, and drops the Claude-only
 * fields (model, effort, apiKey). The pick's credential is `auto` for a Bedrock route and none otherwise, so the pool
 * hands no Bedrock key to a subscription launch. Returns { req, budget }: the request to launch and what to record.
 *
 * Only the profile decides: a request that names a profile without `budget`, or a credential id or none, is launched
 * as asked (an explicit credential on the budget profile goes to its fallbackProfile), so the budget never overrides
 * a caller. credential auto, or none named, defers to the budget. A check that failed (no script, error, timeout,
 * unreadable or unusable answer) launches the profile's fallbackProfile and says why; one that says nothing fits
 * refuses the launch, never silently on Bedrock. A resumed session, or one with a completion text, stays on Claude, and
 * a headless one is never sent to Cursor, which only runs in tmux.
 */
async function planBudget(req) {
  const engine = ENGINES.has(req.engine) ? req.engine : 'claude';
  if (engine !== 'claude') return { req, budget: null };
  const profile = await resolveProfile(engine, req.profile);
  if (profile.budget === undefined || profile.budget === null) return { req, budget: null };
  const cls = checkClass(profile.id, profile.budget);
  const all = await loadProfiles();
  const fallbackId = profile.fallbackProfile;
  const fallback = fallbackId ? all.claude.profiles.find((p) => p.id === fallbackId) : null;
  if (!fallback || fallback.budget !== undefined) throw new Error(`profile ${profile.id}: fallbackProfile must name another Claude profile without a budget${fallbackId ? ` (${fallbackId} is not one)` : ''}; nothing was started`);
  const credential = req.credential == null || req.credential === '' ? 'auto' : String(req.credential);
  const onFallback = (budget) => ({ req: { ...req, profile: fallback.id }, budget: { class: cls, ...budget, profile: fallback.id } });
  if (credential !== 'auto') return onFallback({ skipped: `credential ${credential} named in the request` });
  const cwd = expandHome(req.cwd) || process.env.HOME;
  const engines = req.resume || req.done ? ['claude'] : req.mode === 'headless' ? BUDGET_ENGINES.filter((e) => !TMUX_ONLY_ENGINES.includes(e)) : BUDGET_ENGINES;
  const res = await runBudget({ cls, engines, repo: cwd });
  if (res.status === 'none') throw new Error(`the budget check found no route with room: ${res.reason}; nothing was started`);
  let why = res.status === 'failed' ? res.reason : null;
  const pick = res.pick;
  const target = pick && all[pick.engine]?.profiles?.find((p) => p.id === pick.profile);
  if (pick && !target) why = `agent-budget picked profile ${pick.profile}, which this host's profiles file has no ${pick.engine} profile for`;
  if (why) return onFallback({ check: 'failed', reason: `budget check failed: ${why}` });
  const switched = pick.engine !== engine;
  const dropped = switched ? CLAUDE_ONLY_FIELDS.filter((k) => req[k] !== undefined && req[k] !== null && req[k] !== '') : [];
  const next = { ...req, engine: pick.engine, profile: pick.profile, credential: pick.credential === 'auto' ? 'auto' : 'none' };
  for (const k of dropped) delete next[k];
  return {
    req: next,
    budget: {
      class: cls, route: pick.route, engine: pick.engine, profile: pick.profile, reason: pick.reason, credential: next.credential,
      ...(switched ? { engineSwitched: { from: engine, to: pick.engine }, ...(dropped.length ? { dropped, note: `${dropped.join(', ')} are Claude-only and were not passed to ${pick.engine}` } : {}) } : {}),
    },
  };
}

/** A launch's completion text (done), checked before anything starts: a trimmed string of 1 to 200 characters, or null. */
export function checkDone(engine, req) {
  if (req.done === undefined || req.done === null || req.done === '') return null;
  if (typeof req.done !== 'string' || !req.done.trim()) throw new Error('done must be a non-empty string: the text the final reply holds when the work is finished');
  const done = req.done.trim();
  if (done.length > 200) throw new Error('done is at most 200 characters');
  if (engine !== 'claude') throw new Error('done is supported for Claude launches only: their session can be found again by id; nothing was started');
  if (req.resume) throw new Error('done cannot be used with resume: the resumed session keeps the id it had; nothing was started');
  return done;
}

/**
 * @param {object} req {engine:'claude'|'codex'|'hermes', mode:'tmux'|'headless', profile, model, effort, cwd, prompt, tmuxSession, name, resume, credential:'auto'|<id>|'none', trust, done}
 *
 * credential (Claude only, core/credpool.js): auto, a pool id or none. When the profile names a route, every mode is limited
 * to pool entries on that route, and an explicit id on another route is refused before anything starts.
 *
 * A request on a profile with a `budget` class (the shipped default claude-budget) is first turned into the route the
 * budget check picks (planBudget): the engine, profile and credential below are the pick's, and the result and event carry `budget`.
 *
 * effort (core/effort.js) is the reasoning effort of this one session: claude `--effort <level>`, codex
 * `-c model_reasoning_effort="<level>"` (a headless Codex thread gets the same key in thread/start config), hermes
 * `--reasoning <level>`.
 *
 * A Hermes tmux launch names its new session with a unique title (the window name and a short tail, `-c <title>
 * --create-if-missing`) and remembers that title's window, so the session's strip opens its pane; the result and
 * event carry the title. A headless Hermes session runs each turn as one `hermes chat --oneshot` (core/hermes.js).
 * It is checked before anything else happens, so an invalid value starts, picks and records nothing; omitted,
 * the launch is exactly what it was before efforts existed (same argv, env, event and result).
 *
 * done (Claude only, not with resume): the text the session's final reply holds when its work is finished, at most
 * 200 characters. The launch records it, and a tmux launch also fixes the session id (--session-id), so the board can
 * find the session and report it as unfinished when it dies, or sits idle, without that text (ui/stalls.js). The
 * agent is not told it: put it in the prompt. Omitted, the launch is exactly what it was before.
 *
 * trust (default on, tmux only; core/trust.js): before the window opens, cwd is recorded as trusted in the agent's
 * own config, as accepting its first-run trust dialog would, so the agent starts at its prompt instead of at that
 * dialog. trust: false leaves the config alone. apiKey (approve | reject | ask) overrides how a Claude launch answers the
 * "Detected a custom API key" question (default: as the host already answers; ask leaves it). Runs where the launch runs, so a remote launch writes that host's file.
 */
export async function launch(asked, { actor = 'drover' } = {}) {
  // A profile with a budget class is turned into the route the budget check picks (planBudget); the rest of the launch is the request it returns.
  const { req, budget } = await planBudget(asked);
  const withBudget = budget ? { budget } : {};
  const engine = ENGINES.has(req.engine) ? req.engine : 'claude';
  const mode = req.mode === 'headless' ? 'headless' : 'tmux';
  const effort = checkEffort(engine, req.effort);
  const model = req.model || undefined;
  // A Codex model named in the request is checked against its own levels; without a model (the profile or
  // config picks it) or when the catalog does not know it, the engine list above is the rule.
  if (effort && engine === 'codex' && model) checkModelEffort('codex', model, effort, (await _deps.codexModelEfforts())?.get(model));
  const withEffort = effort ? { effort } : {};
  const done = checkDone(engine, req);
  const withDone = done ? { done } : {};
  const cwd = expandHome(req.cwd) || process.env.HOME;
  const profile = await resolveProfile(engine, req.profile);
  const credMode = req.credential == null || req.credential === '' ? await credentials.defaultMode() : String(req.credential);
  // A profile that names a route (the endpoint its settings authenticate on) only gets pool entries on that route
  // (or unrouted ones); a route no entry serves, such as a subscription login, gets no pool credential at all.
  const credRoute = credentials.profileRoute(profile);
  // Throws for an explicit id that is unknown/unavailable/on another route and when every candidate is at maxConcurrent;
  // null when the pool does not apply (engine, none, nothing available), in which case the child inherits the daemon env.
  const cred = await credentials.pick(credMode, { engine, route: credRoute });
  const credentialReason = cred ? cred.reason : (await credentials.recommend(credMode, { engine, route: credRoute })).reason;
  const credEnv = cred?.env ?? {};
  // The PATH of a login shell, computed fresh for each launch (about 0.25 s), not the daemon's own: see
  // loginShellPath. Spread before the profile env, so a profile that names a PATH keeps it. A headless Codex
  // thread runs in the shared app-server (core/codex.js) and keeps that process's PATH, so it skips this.
  const agentPath = mode === 'tmux' || engine !== 'codex' ? await _deps.agentPath() : undefined;
  // A Hermes launch with no hermes to run would open a window that only says "command not found", or a headless session whose every turn fails.
  if (engine === 'hermes' && !hermes.findBin(profile.env.PATH ?? agentPath)) throw new Error(`hermes is not on this host's PATH (${hermes.hermesBin()}): install Hermes Agent there, or set DROVER_HERMES_BIN to it; nothing was started`);
  // Cursor runs in a tmux window only (its CLI has no long-lived headless protocol Drover could hold), on the host's own
  // Cursor login; a launch to a host without cursor-agent would open a window that only says "command not found".
  if (engine === 'cursor' && mode !== 'tmux') throw new Error('cursor launches run in a tmux window only (mode tmux); nothing was started');
  if (engine === 'cursor' && !cursor.findBin(profile.env.PATH ?? agentPath)) throw new Error(`cursor-agent is not on this host's PATH (${cursor.cursorBin()}): install the Cursor CLI there (curl https://cursor.com/install -fsS | bash), or set DROVER_CURSOR_BIN to it; nothing was started`);
  // The Antigravity CLI is the same shape: a tmux window only, on the host's own Google login.
  if (engine === 'antigravity' && mode !== 'tmux') throw new Error('antigravity launches run in a tmux window only (mode tmux); nothing was started');
  if (engine === 'antigravity' && !antigravity.findBin(profile.env.PATH ?? agentPath)) throw new Error(`agy is not on this host's PATH (${antigravity.agyBin()}): install the Antigravity CLI there (curl -fsSL https://antigravity.google/cli/install.sh | bash, or brew install --cask antigravity-cli), sign in once with agy, or set DROVER_AGY_BIN to it; nothing was started`);
  const base = { type: 'launch', engine, mode, profile: profile.id, model: model ?? null, ...withEffort, cwd, prompt: req.prompt ? String(req.prompt).slice(0, 2000) : null, credential: cred?.id ?? null, ...withDone, ...withBudget };

  if (mode === 'tmux') {
    const session = tmux.assertName(req.tmuxSession || defaultTmuxSession(await loadProfiles()));
    const name = SAFE_NAME(req.name || `${engine}-${(req.prompt ?? '').slice(0, 20) || 'new'}`);
    // An argv array end to end: tmux gets each element as its own argument (tmux.newWindow escapes the one
    // thing tmux's own parser would act on, a trailing ";") and, given more than one, execs them with no
    // shell in between (test/launch-effort.test.js sends hostile values through a real tmux server), so PATH
    // is the one newWindow sets on the tmux client from env.PATH. The effort is a value from the allowlist in
    // core/effort.js, never text from the request.
    const title = engine === 'hermes' && !req.resume ? hermes.launchTitle(name) : null;
    // A completion text needs the session found again later: its id is fixed here instead of picked by Claude Code.
    const sessionId = done ? randomUUID() : null;
    // Drover's hook (core/hooks.js), so the session's approvals and questions are answered from any client and its
    // state is reported, not read off its screen: passed here unless the user's settings already have it.
    const hookArgs = engine === 'claude' ? await launchHookArgs(profile) : [];
    const argv = engine === 'claude'
      ? claude.interactiveArgv(profile, { model, effort, resume: req.resume, prompt: req.prompt, ...(req.name ? { name } : {}), extra: [...hookArgs, ...(sessionId ? ['--session-id', sessionId] : [])] })
      : engine === 'cursor'
        ? cursor.interactiveArgv(profile, { model, cwd, prompt: req.prompt, resume: req.resume, trust: !(req.trust === false || req.trust === 'false') })
      : engine === 'antigravity'
        ? antigravity.interactiveArgv(profile, { model, effort, prompt: req.prompt, resume: req.resume })
      : engine === 'hermes'
        ? hermes.interactiveArgv(profile, { model, effort, cwd, prompt: req.prompt, resume: req.resume, title })
        : codex.interactiveArgv(profile, { model, effort, prompt: req.prompt, resume: req.resume });
    // Credential and profile env go through tmux -e flags (never an `env K=V` argv prefix, which
    // would leave the token readable in #{pane_start_command}); the event stores only the bare argv.
    const childEnv = { ...(engine === 'claude' ? UNATTENDED_CLAUDE_ENV : {}), PATH: agentPath, ...Object.fromEntries(Object.entries(profile.env).map(([k, v]) => [k, expandHome(v)])), ...credEnv };
    // Before the window opens: the agent reads its trust as it starts. The env decides which config file it reads.
    const trustOff = req.trust === false || req.trust === 'false';
    // A config that never finished first-run onboarding shows two screens before the trust dialog: finish it too,
    // and say so only when something was written.
    const onboarding = trustOff || engine !== 'claude' ? null : await _deps.onboardClaude({ env: { ...process.env, ...childEnv } });
    const trust = trustOff ? null : await _deps.trustFolder(engine, cwd, { env: { ...process.env, ...childEnv } });
    // The "Detected a custom API key" question: answered the way the host already answers (core/trust.js), independent of trust.
    // apiKey 'ask' leaves it alone. Reported only when it wrote; the result never carries the key.
    const apiKeyMode = ['approve', 'reject', 'ask'].includes(req.apiKey) ? req.apiKey : undefined;
    const apiKey = engine !== 'claude' || apiKeyMode === 'ask' ? null : await _deps.answerClaudeApiKey({ env: { ...process.env, ...childEnv }, childEnv, apiKey: apiKeyMode });
    const withTrust = { ...(trust ? { trust } : {}), ...(onboarding && onboarding.changed !== false ? { onboarding } : {}), ...(apiKey && apiKey.changed === true ? { apiKey } : {}) };
    const { target } = await _deps.newWindow({ session, name, cwd, argv, env: childEnv });
    if (cred) await credentials.acquire(cred.id, `tmux:${target}`, { ttlMs: TMUX_ACTIVE_TTL_MS });
    // Which window the titled Hermes session is in: a failure here costs only the strip's link to its pane.
    if (title) { try { await _deps.rememberHermesPane(title, target); } catch (e) { console.error(`[launch] hermes pane for ${title}: ${e.message}`); } }
    const withTitle = title ? { title } : {};
    const withSession = sessionId ? { sessionId } : {};
    const ev = await append({ ...base, argv, ...withTrust, result: { tmux: target, name, ...withTitle, ...withSession } }, { actor });
    return { ok: true, mode, target, name, argv, ...withTitle, ...withSession, ...withEffort, ...withDone, ...withTrust, credential: cred?.id ?? null, credentialReason, ...withBudget, event: ev.id };
  }

  // headless
  const id = uuidv7();
  const entry = {
    id, engine, cwd, profile: profile.id, model: model ?? null, ...withEffort, startedAt: new Date().toISOString(), events: [], subscribers: new Set(), status: 'starting',
    name: SAFE_NAME(req.name || `${engine}-headless`), credential: cred?.id ?? null, credentialRoute: credRoute, failovers: 0, generation: 0, failoverInFlight: null,
    profileResolved: profile, profileEnv: profile.env, agentPath,
  };
  headless.set(id, entry);
  if (engine === 'claude') {
    const h = attachHeadlessClaude(entry, { profile, model, effort, resume: req.resume, env: { ...UNATTENDED_CLAUDE_ENV, PATH: agentPath, ...profile.env, ...credEnv } });
    if (cred) await credentials.acquire(cred.id, id);
    if (req.prompt) { h.send(req.prompt); entry.status = 'busy'; }
    const ev = await append({ ...base, argv: [...claude.claudeCommand(profile), ...h.argv], result: { headlessId: id, sessionId: h.sessionId } }, { actor });
    return { ok: true, mode, headlessId: id, sessionId: h.sessionId, ...withEffort, ...withDone, credential: cred?.id ?? null, credentialReason, ...withBudget, event: ev.id };
  }
  if (engine === 'hermes') {
    const h = new _deps.HeadlessHermes({
      cwd, profile, model, effort, resume: req.resume, env: { PATH: agentPath, ...profile.env },
      onEvent: (d) => { entry.sessionId = entry.handle?.sessionId ?? entry.sessionId; recordHeadlessEvent(entry, d); },
      onStatus: (st) => { entry.sessionId = entry.handle?.sessionId ?? entry.sessionId; if (entry.status !== 'stopped') entry.status = st; },
    });
    entry.handle = h; entry.status = 'idle';
    if (req.resume) entry.sessionId = req.resume;
    if (req.prompt) { recordHeadlessEvent(entry, { type: 'hermes/user', text: req.prompt }); h.send(req.prompt); }
    const ev = await append({ ...base, argv: h.argv, result: { headlessId: id, ...(req.resume ? { sessionId: req.resume } : {}) } }, { actor });
    return { ok: true, mode, headlessId: id, sessionId: entry.sessionId ?? null, ...withEffort, credential: null, credentialReason, ...withBudget, event: ev.id };
  }
  // codex headless: thread on the shared app-server
  const started = await _deps.startCodexThread({ cwd, model, ...withEffort, prompt: req.prompt });
  entry.threadId = started.threadId; entry.status = req.prompt ? 'busy' : 'idle';
  entry.unsub = codex.onNotification((method, params) => {
    const tid = params?.threadId ?? params?.thread?.id ?? params?.item?.threadId;
    if (tid && tid !== entry.threadId) return;
    if (method === 'turn/completed') entry.status = 'idle';
    if (method === 'turn/started') entry.status = 'busy';
    recordHeadlessEvent(entry, { type: method, params });
  });
  const ev = await append({ ...base, argv: ['codex', 'app-server', 'thread/start'], result: { headlessId: id, threadId: started.threadId } }, { actor });
  return { ok: true, mode, headlessId: id, threadId: started.threadId, ...withEffort, credential: null, credentialReason, ...withBudget, event: ev.id };
}

export async function headlessSend(id, text) {
  const e = headless.get(id); if (!e) throw new Error('no such headless session');
  if (e.engine === 'claude') { e.handle.send(text); e.status = 'busy'; recordHeadlessEvent(e, { type: 'user', text }); return { ok: true }; }
  if (e.engine === 'hermes') {
    recordHeadlessEvent(e, { type: 'hermes/user', text });
    // Between one-shots the conversation is the gateway's while one is up: the message goes there, where it answers a
    // question, or queues behind a turn or an approval, as a message to any Hermes session does (and its transcript is
    // the conversation's). With no gateway, a one-shot this entry tracks. A message acts, so it may dial a gateway a
    // listing would leave alone (hermes.js mayPoll).
    if (e.status === 'stopped') throw new Error('this headless Hermes session was stopped');
    if (!e.handle.child && e.sessionId) {
      const s = await hermes.findSession(e.sessionId);
      if (s && await hermes.gatewayFor(s.home ?? hermes.rootHome())) return hermes.send(s, text);
    }
    // A Hermes turn already running: this one waits for it (HeadlessHermes), so its output still comes back here.
    const r = e.handle.send(text); return { ok: true, ...(r.queued ? { queuedBehindTurn: true } : {}) };
  }
  const r = await codex.sendTurn(e.threadId, text, { cwd: e.cwd }); e.status = 'busy'; recordHeadlessEvent(e, { type: 'user', text }); return r;
}

/**
 * A headless Hermes entry with no one-shot running takes the status of its conversation (waiting, busy or idle), which
 * the gateway serves from then on: core/api.js listSessionsLocal derives it each listing. A running one-shot's own
 * status stands.
 */
export function headlessSettle(id, status) {
  const e = headless.get(id);
  if (e?.engine === 'hermes' && e.status !== 'stopped' && !e.handle?.child && ['waiting', 'busy', 'idle'].includes(status)) e.status = status;
}

export function headlessStop(id) {
  const e = headless.get(id); if (!e) throw new Error('no such headless session');
  // A Hermes turn belongs to the gateway, which runs it on with its client gone: stop it there too.
  if (e.engine === 'hermes' && e.sessionId) hermes.findSession(e.sessionId).then((s) => (s?.live ? hermes.interrupt(s) : null)).catch(() => {});
  if (e.engine === 'claude' || e.engine === 'hermes') e.handle.stop(); else { e.unsub?.(); codex.interruptTurn(e.threadId).catch(() => {}); }
  e.status = 'stopped';
  if (e.credential) credentials.release(e.credential, e.id);
  return { ok: true };
}

/** End a headless session's running turn and keep the session: a control request (Claude), the gateway (Hermes), turn/interrupt (Codex). */
export function headlessInterrupt(id) {
  const e = headless.get(id); if (!e) throw new Error('no such headless session');
  if (e.engine === 'hermes' && e.sessionId) { hermes.findSession(e.sessionId).then((s) => (s?.live ? hermes.interrupt(s) : null)).catch(() => {}); return { ok: true }; }
  if (e.engine === 'claude') { if (typeof e.handle?.interrupt !== 'function') throw new Error('this headless session cannot be interrupted; stop it with headless.stop'); e.handle.interrupt(); return { ok: true }; }
  codex.interruptTurn(e.threadId).catch(() => {});
  return { ok: true };
}

export function headlessList() {
  return [...headless.values()].map((e) => ({ id: e.id, engine: e.engine, name: e.name, cwd: e.cwd, profile: e.profile, model: e.model, ...(e.effort ? { effort: e.effort } : {}), status: e.status, ...(e.engine === 'hermes' ? { running: Boolean(e.handle?.child) } : {}), exitCode: e.exitCode ?? null, startedAt: e.startedAt, sessionId: e.sessionId ?? null, threadId: e.threadId ?? null, eventCount: e.events.length, credential: e.credential ?? null, failovers: e.failovers ?? 0 }));
}

export function headlessGet(id) {
  const e = headless.get(id); if (!e) return null;
  return { ...headlessList().find((x) => x.id === id), events: e.events.slice(-300) };
}

export function headlessSubscribe(id, fn) {
  const e = headless.get(id); if (!e) throw new Error('no such headless session');
  e.subscribers.add(fn); return () => e.subscribers.delete(fn);
}
