// sessions.list filters: cwd, name, engine, status, live and limit. They run on the host that holds the sessions, where ~
// is its home and the paths are the ones its sessions report: one busy host's whole list ran to about 300 KB (mostly
// Codex first prompts) and overflowed the context of the agent that asked for it.
import { realpathSync } from 'node:fs';
import path from 'node:path';

const FILTERS = ['cwd', 'name', 'engine', 'status', 'live', 'limit'];
const given = (v) => v !== undefined && v !== null && v !== '';
export const filtersGiven = (args = {}) => FILTERS.some((k) => given(args?.[k]));

/**
 * The folder a cwd filter names, as sessions report theirs: ~ expanded to home, trailing slashes and . or ..
 * dropped, plus its real path when that differs (macOS /tmp is /private/tmp, and sessions report the real one).
 */
export function cwdRoots(cwd, home) {
  const raw = String(cwd).trim();
  if (/^~(?=$|\/)/.test(raw) && !home) throw new Error('cwd starts with ~ but the home folder is not known here');
  const abs = raw.replace(/^~(?=$|\/)/, home ?? '');
  if (!path.isAbsolute(abs)) throw new Error('cwd must be absolute or start with ~/');
  const out = [path.resolve(abs)];
  try { const real = realpathSync(out[0]); if (real !== out[0]) out.push(real); } catch { /* not on this host */ }
  return out;
}
const inside = (dir, roots) => typeof dir === 'string' && roots.some((r) => dir === r || dir.startsWith(r.endsWith('/') ? r : `${r}/`));

/**
 * Statuses that mean a session ended, whatever its live flag says. Headless entries (core/launch.js) end as exited or
 * stopped; the others are what an engine or a peer on other code may report for the same (a CLI agent that completed, a
 * process that crashed, a stored Hermes conversation that ended). A row with one of these is never live.
 */
export const ENDED_STATUSES = new Set(['exited', 'stopped', 'dead', 'done', 'completed', 'finished', 'failed', 'error', 'errored', 'crashed', 'killed', 'ended', 'cancelled', 'canceled', 'terminated']);
export const endedStatus = (status) => typeof status === 'string' && ENDED_STATUSES.has(status.toLowerCase());
/** A session that runs now: its live flag, and no status that says it ended. */
export const isLive = (s) => Boolean(s?.live) && !endedStatus(s?.status);

/** When a session last did something, in ms: Claude updatedAt (ms), Codex updatedAt (s), a bot's lastSeenAt, a transcript's mtime, a headless start. */
function activityMs(s) {
  for (const v of [s?.updatedAt, s?.lastSeenAt, s?.statusUpdatedAt, s?.mtime, s?.startedAt, s?.createdAt]) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
    if (typeof v === 'string') { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  }
  return 0;
}

/**
 * The sessions that pass every filter given: cwd (that folder or inside it), name (substring, any case), engine
 * (one, or several comma-separated), status (one or several comma-separated, any case: busy,waiting), live (true or
 * false; a row whose status says it ended is not live, whatever its flag). matched counts them; limit then keeps that many, the
 * most recently active first (without limit the order is the list's own). Bad values throw, so a typo is not an
 * empty answer.
 */
export function filterSessions(list = [], { cwd, name, engine, status, live, limit } = {}, { home = process.env.HOME } = {}) {
  let out = Array.isArray(list) ? list : [];
  if (given(cwd)) { const roots = cwdRoots(cwd, home); out = out.filter((s) => inside(s?.cwd, roots)); }
  if (given(name)) { const n = String(name).toLowerCase(); out = out.filter((s) => typeof s?.name === 'string' && s.name.toLowerCase().includes(n)); }
  if (given(engine)) { const want = new Set(String(engine).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)); out = out.filter((s) => want.has(String(s?.engine).toLowerCase())); }
  if (given(status)) { const want = new Set(String(status).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)); out = out.filter((s) => want.has(String(s?.status ?? '').toLowerCase())); }
  if (given(live)) {
    const want = live === true || live === 'true' ? true : live === false || live === 'false' ? false : null;
    if (want === null) throw new Error('live must be true or false');
    out = out.filter((s) => isLive(s) === want);
  }
  const matched = out.length;
  if (given(limit)) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 0) throw new Error('limit must be a whole number, 0 or more');
    out = [...out].sort((a, b) => activityMs(b) - activityMs(a)).slice(0, n);
  }
  return { sessions: out, matched };
}

// ---------------------------------------------------------------- tmux.windows filters
// tmux.windows answered every window of every tmux session with each agent pane's last lines: 50 KB and more on a busy
// host, when an agent wanted the one window it was looking for. These run on that host, before any pane is captured,
// so a narrowed call also costs that host fewer captures.
const WINDOW_FILTERS = ['session', 'name', 'agentOnly', 'limit'];
export const windowFiltersGiven = (args = {}) => WINDOW_FILTERS.some((k) => given(args?.[k]) && !(k === 'agentOnly' && (args[k] === false || args[k] === 'false')));

/**
 * The windows that pass every filter given: session (one tmux session, or several comma-separated, exact), name (the
 * window name contains it, any case), agentOnly (only windows with an agent matched). limit then keeps that many, the
 * most recently active first (without limit the order is tmux's own). Bad values throw.
 */
export function filterWindows(list = [], { session, name, agentOnly, limit } = {}) {
  let out = Array.isArray(list) ? list : [];
  if (given(session)) { const want = new Set(String(session).split(',').map((x) => x.trim()).filter(Boolean)); out = out.filter((w) => want.has(w?.session)); }
  if (given(name)) { const n = String(name).toLowerCase(); out = out.filter((w) => typeof w?.name === 'string' && w.name.toLowerCase().includes(n)); }
  if (agentOnly === true || agentOnly === 'true') out = out.filter((w) => Boolean(w?.agent));
  else if (given(agentOnly) && agentOnly !== false && agentOnly !== 'false') throw new Error('agentOnly must be true or false');
  if (given(limit)) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 0) throw new Error('limit must be a whole number, 0 or more');
    out = [...out].sort((a, b) => (b?.activityTs ?? 0) - (a?.activityTs ?? 0)).slice(0, n);
  }
  return out;
}

/**
 * A window row cut to what an agent acts on: where it is (target, session, index, windowId, name, cmd, cwd), when it
 * was last active, its agent, the screen state, and a dialog with its hash, held peer message or typed input when there
 * is one. Pane ids, pane counts, attachment and the last pane lines (most of a row's size) are left out.
 */
export function compactWindow(w) {
  if (!w || typeof w !== 'object') return w;
  const keep = ['target', 'session', 'index', 'windowId', 'name', 'cmd', 'cwd', 'activityTs', 'agent', 'agentPane', 'held', 'heldFrom', 'dialog', 'hash', 'input', 'aiGist', 'aiState', 'report', 'scrape', 'scrapeWhy'];
  const out = {};
  for (const k of keep) if (w[k] !== undefined) out[k] = w[k];
  if (w.screen) out.screen = { state: w.screen.state, ...(w.screen.inferred ? { inferred: true } : {}) };
  return out;
}
