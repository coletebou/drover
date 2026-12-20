// What agents say about themselves, and what their owner has looked at.
//
// Reports. An agent that can tell Drover its state does, and Drover then reads its terminal only as a fallback and as
// the check on a block (ui/agents.js resolveState). A report is one small file per agent in <state dir>/reports/,
// replaced on every change:
//
//   <session id>.json   {"v":1,"session":"<id>","state":"blocked","event":"permission","at":1766200000,"message":"Bash","pane":"%40","agent":"claude"}
//   pane-<n>.json       the same, for an agent that names no session: filed under its tmux pane (%<n>)
//
// state is blocked, working, idle or error; at is epoch seconds or milliseconds. Who writes them: the drover-hooks
// plugin for Claude Code (integrations/claude-code/drover-hooks, a shell script its hooks run), and anything else
// through `drover agent report` or the agents.report op (a Codex notify program, another agent's plugin, a script).
// Nothing but a state word, an event name, a tool name and a pane id is kept: no prompt, no command, no path.
//
// Seen. "done" is a turn that finished and that its owner has not looked at since. Looking (opening the agent in a
// client, reading it, sending to it) marks it seen: <state dir>/agents-seen.json, { "<agent id>": <ms> }.
import { readFile, readdir, stat, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { watch as fsWatch, mkdirSync } from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.js';

export const REPORT_STATES = ['blocked', 'working', 'idle', 'error'];
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PANE = /^%\d{1,9}$/;
const WORD = /^[A-Za-z0-9_.:-]{1,80}$/;
/** A report nobody replaced for this long is from an agent that is gone: left out, and its file removed. */
export const REPORT_MAX_AGE_MS = 7 * 24 * 3600_000;

export const reportsDir = (env = process.env) => path.join(stateDir(env), 'reports');
const seenFile = (env = process.env) => path.join(stateDir(env), 'agents-seen.json');
const toMs = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? (v < 1e11 ? v * 1000 : v) : typeof v === 'string' ? Date.parse(v) || 0 : 0);

/** A report as the model reads it, or null when the file's content is not one. Pure. */
export function parseReport(text, { mtimeMs = 0 } = {}) {
  let d; try { d = JSON.parse(text); } catch { return null; }
  if (!d || typeof d !== 'object' || !REPORT_STATES.includes(d.state)) return null;
  const session = typeof d.session === 'string' && SESSION.test(d.session) ? d.session : null;
  const pane = typeof d.pane === 'string' && PANE.test(d.pane) ? d.pane : null;
  if (!session && !pane) return null;
  // Its own time, never later than the file was written (a clock that runs ahead cannot keep a report "newest").
  const own = toMs(d.at);
  const at = own && mtimeMs ? Math.min(own, mtimeMs + 1000) : own || mtimeMs;
  return {
    state: d.state, at, ...(session ? { session } : {}), ...(pane ? { pane } : {}),
    event: typeof d.event === 'string' && WORD.test(d.event) ? d.event : null,
    ...(typeof d.message === 'string' && d.message.trim() ? { message: d.message.trim().slice(0, 200) } : {}),
    agent: typeof d.agent === 'string' && WORD.test(d.agent) ? d.agent : null,
    source: typeof d.source === 'string' && WORD.test(d.source) ? d.source : 'hook',
  };
}

const memo = new Map();   // file -> { mtimeMs, size, value }

/**
 * Every current report: { bySession: Map<session id, report>, byPane: Map<pane id, report>, count }. A file is read
 * again only when it changed. A missing directory is no reports (nothing reports on this machine yet).
 */
export async function readReports({ env = process.env, now = Date.now() } = {}) {
  const dir = reportsDir(env);
  const bySession = new Map(), byPane = new Map();
  let names; try { names = await readdir(dir); } catch { return { bySession, byPane, count: 0 }; }
  const live = new Set();
  await Promise.all(names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).map(async (n) => {
    const file = path.join(dir, n);
    let st; try { st = await stat(file); } catch { return; }
    if (now - st.mtimeMs > REPORT_MAX_AGE_MS) { memo.delete(file); await unlink(file).catch(() => {}); return; }
    live.add(file);
    let hit = memo.get(file);
    if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
      let value = null; try { value = parseReport(await readFile(file, 'utf8'), { mtimeMs: st.mtimeMs }); } catch { /* replaced while it was read: next pass */ }
      hit = { mtimeMs: st.mtimeMs, size: st.size, value };
      memo.set(file, hit);
    }
    const r = hit.value;
    if (!r) return;
    if (r.session) bySession.set(r.session, r);
    // A pane names one agent at a time: the newest report for it.
    if (r.pane && (!byPane.has(r.pane) || byPane.get(r.pane).at <= r.at)) byPane.set(r.pane, r);
  }));
  for (const f of memo.keys()) if (f.startsWith(dir + path.sep) && !live.has(f)) memo.delete(f);
  return { bySession, byPane, count: bySession.size + [...byPane.values()].filter((r) => !r.session).length };
}

/**
 * Watch the reports: onReport({ name, report }) each time a report file is written (report: the parsed report) or goes
 * away (report: null), so a change of state reaches the board in about a second instead of on the next pass. name is
 * the file's base name (`<session id>` or `pane-<n>`). Coalesced per file (100 ms); temporary files (a writer's
 * `.<name>.<pid>...` before its rename) are not reports. The directory is made when missing (mode 0700, as writers
 * make it). Returns a stop(); a directory that cannot be watched stops nothing.
 */
export function watchReports(onReport, { env = process.env, watch = fsWatch } = {}) {
  const dir = reportsDir(env);
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return () => {}; }
  const due = new Map();
  let w;
  const read = async (file) => {
    due.delete(file);
    const name = file.slice(0, -'.json'.length);
    const full = path.join(dir, file);
    let st;
    try { st = await stat(full); } catch { memo.delete(full); onReport({ name, report: null }); return; }
    let report = null;
    try { report = parseReport(await readFile(full, 'utf8'), { mtimeMs: st.mtimeMs }); } catch { return; /* replaced while it was read: the next change */ }
    onReport({ name, report });
  };
  try {
    w = watch(dir, { persistent: false }, (_type, file) => {
      const f = file == null ? '' : String(file);
      if (!f.endsWith('.json') || f.startsWith('.') || due.has(f)) return;
      due.set(f, setTimeout(() => read(f), 100));
    });
    w.on?.('error', () => {});
  } catch { return () => {}; }
  return () => { for (const t of due.values()) clearTimeout(t); due.clear(); try { w?.close(); } catch { /* closed */ } };
}

/** The report for one agent: by its session id, else by the pane it runs in. */
export function reportFor(reports, { sessionId, pane } = {}) {
  if (!reports) return null;
  return (sessionId && reports.bySession.get(sessionId)) || (pane && reports.byPane.get(pane)) || null;
}

/**
 * File a report (the agents.report op and `drover agent report`): { session?, pane?, state, event?, message?, agent?,
 * source? }. One of session or pane names the agent. Written whole and moved into place, so a reader never sees half.
 */
export async function writeReport({ session, pane, state, event, message, agent, source = 'cli', at = Date.now() } = {}, { env = process.env } = {}) {
  if (!REPORT_STATES.includes(state)) throw new Error(`state must be one of ${REPORT_STATES.join(', ')}`);
  const sid = session == null || session === '' ? null : String(session);
  const pid = pane == null || pane === '' ? null : String(pane);
  if (sid && !SESSION.test(sid)) throw new Error('session must be an id (letters, digits, - and _)');
  if (pid && !PANE.test(pid)) throw new Error('pane must be a tmux pane id such as %12');
  if (!sid && !pid) throw new Error('name the agent: a session id or a tmux pane id (inside tmux, $TMUX_PANE)');
  for (const [k, v] of [['event', event], ['agent', agent], ['source', source]]) if (v != null && v !== '' && !WORD.test(String(v))) throw new Error(`${k} must be one word (letters, digits, . : - _)`);
  const report = {
    v: 1, session: sid ?? '', state, event: event ? String(event) : state, at: Math.round(toMs(at) || Date.now()),
    ...(message != null && String(message).trim() ? { message: String(message).replace(/\s+/g, ' ').trim().slice(0, 200) } : {}),
    ...(pid ? { pane: pid } : {}), agent: agent ? String(agent) : 'agent', source: String(source),
  };
  const dir = reportsDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = sid ?? `pane-${pid.slice(1)}`;
  const tmp = path.join(dir, `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`);
  await writeFile(tmp, JSON.stringify(report) + '\n', { mode: 0o600 });
  await rename(tmp, path.join(dir, `${name}.json`));
  return { ok: true, file: path.join(dir, `${name}.json`), report: parseReport(JSON.stringify(report)) };
}

/** Stop reporting for an agent (it ended, or its integration was removed): its report is deleted. */
export async function releaseReport({ session, pane } = {}, { env = process.env } = {}) {
  const sid = session ? String(session) : null, pid = pane ? String(pane) : null;
  if (sid && !SESSION.test(sid)) throw new Error('session must be an id (letters, digits, - and _)');
  if (pid && !PANE.test(pid)) throw new Error('pane must be a tmux pane id such as %12');
  if (!sid && !pid) throw new Error('name the agent: a session id or a tmux pane id');
  const dir = reportsDir(env);
  let removed = 0;
  for (const name of [sid, pid ? `pane-${pid.slice(1)}` : null].filter(Boolean)) {
    const file = path.join(dir, `${name}.json`);
    try { await unlink(file); memo.delete(file); removed++; } catch { /* none */ }
  }
  return { ok: true, removed };
}

// ---------------------------------------------------------------- seen

let seen = null;          // Map<agent id, ms>, read once
let seenFrom = null;      // the file it was read from (tests point the state dir elsewhere)
const SEEN_MAX = 5000;
const SEEN_MAX_AGE_MS = 30 * 24 * 3600_000;

async function saveSeen(m, env) {
  const file = seenFile(env);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(Object.fromEntries(m)), { mode: 0o600 });
  await rename(tmp, file);
}

async function loadSeen(env, now = Date.now()) {
  const file = seenFile(env);
  if (seen && seenFrom === file) return seen;
  const m = new Map();
  let fresh = false;
  try {
    const d = JSON.parse(await readFile(file, 'utf8'));
    for (const [k, v] of Object.entries(d ?? {})) if (typeof v === 'number' && Number.isFinite(v)) m.set(k, v);
  } catch { fresh = true; }
  // The first time on a machine, everything that finished before now counts as seen ("*"): "done" is for turns that
  // end from here on, not for every idle session there already was.
  if (!m.has('*')) { m.set('*', now); if (fresh) await saveSeen(m, env).catch(() => {}); }
  seen = m; seenFrom = file;
  return seen;
}

/** When each agent was last looked at: Map<agent id, ms>. "*" is the time before which everything counts as seen. */
export async function readSeen({ env = process.env } = {}) { return new Map(await loadSeen(env)); }

/**
 * Mark agents looked at now (their ids). Returns how many were moved. minGapMs: leave one alone that was marked
 * less than this ago (a caller that marks on every pass writes the file a few times a minute, not every pass).
 */
export async function markSeen(ids, { env = process.env, now = Date.now(), minGapMs = 0 } = {}) {
  const m = await loadSeen(env, now);
  let changed = 0;
  for (const id of [ids].flat()) {
    if (typeof id !== 'string' || !id || id === '*' || id.length > 200) continue;
    if ((m.get(id) ?? 0) + minGapMs < now) { m.delete(id); m.set(id, now); changed++; }
  }
  if (!changed) return 0;
  for (const [k, v] of m) { if (k === '*') continue; if (m.size <= SEEN_MAX && now - v <= SEEN_MAX_AGE_MS) break; m.delete(k); }
  await saveSeen(m, env);
  return changed;
}

/** Test seam: forget what was read (the state dir changed under a test). */
export function _reset() { memo.clear(); seen = null; seenFrom = null; }
