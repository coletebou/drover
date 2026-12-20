// The agents running on this host right now, and the transcript files that are theirs, for search.grep: its live and
// tmux filters hand ripgrep only these files, and every hit from one of them says where that agent runs. A transcript
// whose process has exited (a parked pane still showing its scrollback, a session another one quoted) gets no label.
//   Claude Code   the session registry: a pid file whose process is alive (claude.running), with its tmux pane.
//                 Background agents known only to `claude agents` are left out: that listing can take 15 s.
//   Antigravity   conversations whose presence lock is held (antigravity.listSessions), with their pane.
//   Codex         TUIs in tmux panes, found in the process tree (one ps call): the codex binary or its npm launcher
//                 (node .../codex.js, which tmux shows as node) as the pane's process, child or grandchild. The thread
//                 is the one its command line names (codex resume <id>), else the newest thread Codex's state database
//                 has for the pane's working directory (via: cwd, a best guess). Threads that only the app-server
//                 holds, with no pane, are not listed.
// Everything fails soft: an engine that cannot be read adds a note and no agents, never an error.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as claude from '../claude.js';
import * as antigravity from '../antigravity.js';
import { serverUp, SEP } from '../tmux.js';
import { tryRun } from '../proc.js';

/** The newest Codex state database (state_<n>.sqlite, highest n) in a Codex home, or null. */
export function codexStateDb(home) {
  let names;
  try { names = readdirSync(home); } catch { return null; }
  const dbs = names.map((n) => n.match(/^state_(\d+)\.sqlite$/)).filter(Boolean).sort((a, b) => Number(b[1]) - Number(a[1]));
  return dbs.length ? path.join(home, dbs[0][0]) : null;
}

/**
 * Codex threads by id, and the newest few per working directory, from its state database: { byId(id), byCwd(cwd, n) },
 * each answering [{ id, rolloutPath }]. Read-only; null when the database cannot be opened or has no threads table.
 */
export function codexThreads(file) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true, timeout: 2_000 }); } catch { return null; }
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
    if (!cols.has('id') || !cols.has('rollout_path')) { db.close(); return null; }
    const order = cols.has('updated_at_ms') ? 'updated_at_ms' : cols.has('updated_at') ? 'updated_at' : 'rowid';
    const live = cols.has('archived') ? 'AND archived = 0' : '';
    const one = db.prepare('SELECT id, rollout_path FROM threads WHERE id = ?');
    const inCwd = cols.has('cwd') ? db.prepare(`SELECT id, rollout_path FROM threads WHERE cwd = ? ${live} ORDER BY ${order} DESC LIMIT ?`) : null;
    const row = (r) => ({ id: String(r.id), rolloutPath: r.rollout_path ? String(r.rollout_path) : null });
    return {
      byId: (id) => { const r = one.get(id); return r ? [row(r)] : []; },
      byCwd: (cwd, n = 1) => (inCwd && cwd ? inCwd.all(cwd, n).map(row) : []),
      close: () => db.close(),
    };
  } catch { try { db.close(); } catch { /* closed */ } return null; }
}

/** Every tmux pane on this host: [{ target ("session:@win.%pane"), panePid, cmd, cwd }]. */
async function listAllPanes() {
  if (!(await serverUp())) return [];
  const fmt = ['#{session_name}', '#{window_id}', '#{pane_id}', '#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}'].join(SEP);
  const r = await tryRun('tmux', ['list-panes', '-a', '-F', fmt], { timeoutMs: 5_000 });
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const [session, win, pane, pid, cmd, cwd] = l.split(SEP);
    return { target: `${session}:${win}.${pane}`, panePid: Number(pid), cmd, cwd };
  });
}

/** Every process on this host: pid -> { ppid, args }, from one ps call (-ww: whole command lines, never cut). */
async function processTable() {
  const r = await tryRun('ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { timeoutMs: 5_000 });
  const out = new Map();
  for (const line of r.stdout.split('\n')) { const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/); if (m) out.set(Number(m[1]), { ppid: Number(m[2]), args: m[3] }); }
  return out;
}

// Codex commands that run no conversation: a pane running one of them is no Codex agent.
const NOT_AGENT = new Set(['app-server', 'mcp-server', 'mcp', 'login', 'logout', 'completion', 'sandbox', 'debug', 'apply', 'cloud', 'features', 'generate-ts', 'responses-api-proxy', 'stdio-to-uds', 'update', 'doctor', 'queue']);

/** A command line that runs a Codex conversation: the codex binary, or its npm launcher (node <path>/codex.js). Pure. */
export function isCodexAgent(args) {
  const words = String(args ?? '').trim().split(/\s+/);
  const at = /(^|\/)(node|bun)$/.test(words[0] ?? '') ? 1 : 0;
  if (!/(^|\/)codex(\.js)?$/.test(words[at] ?? '')) return false;
  return !NOT_AGENT.has(words.slice(at + 1).find((w) => !w.startsWith('-')) ?? '');
}

/**
 * The Codex process a pane runs, or null: the pane's own process, a child or a grandchild (a shell, the launcher, the
 * binary). One deeper is a tool another agent started (a Claude session running codex exec), not the pane's agent.
 */
export function codexInPane(panePid, procs, kids) {
  let level = [panePid];
  for (let depth = 0; depth <= 2 && level.length; depth++) {
    const hit = level.find((pid) => isCodexAgent(procs.get(pid)?.args));
    if (hit) return hit;
    level = level.flatMap((pid) => kids.get(pid) ?? []);
  }
  return null;
}

/** The thread id a Codex command line names (codex resume <id>, codex fork <id>), or null. Pure. */
export function codexThreadArg(argv) {
  const m = String(argv ?? '').match(/\b(?:resume|fork)\s+(?:--\S+\s+)*([0-9a-f]{8}-[0-9a-f-]{27,})/i);
  return m ? m[1].toLowerCase() : null;
}

export const _deps = {
  env: () => process.env,
  claudeSessions: () => claude.listRegistry(),
  agySessions: () => (antigravity.configured() ? antigravity.listSessions({ includeRecent: false }) : []),
  agyTranscript: (s) => antigravity.transcriptPath(s),
  panes: listAllPanes,
  processes: processTable,
  codexThreads,
  exists: existsSync,
};

const lower = (s) => String(s ?? '').toLowerCase();

/** Claude Code sessions whose process runs: their transcript and, when it exists, the folder of their subagents. */
async function claudeAgents(notes) {
  let reg;
  try { reg = await _deps.claudeSessions(); } catch (e) { notes.push(`Claude Code sessions not read: ${e.message}`); return []; }
  const out = [];
  for (const s of reg) {
    if (!claude.running(s) || !s.sessionId) continue;
    const files = [];
    if (s.transcript && _deps.exists(s.transcript)) {
      files.push(s.transcript);
      const subs = path.join(s.transcript.replace(/\.jsonl$/, ''), 'subagents');
      if (_deps.exists(subs)) files.push(subs);
    }
    out.push({ engine: 'claude', sessionId: s.sessionId, name: s.name ?? null, status: s.status ?? null, tmux: s.tmux ?? null, pid: s.pid, cwd: s.cwd ?? null, via: 'registry', files });
  }
  return out;
}

/** Antigravity conversations whose presence lock is held, with their transcript. */
async function agyAgents(notes) {
  let items;
  try { items = await _deps.agySessions(); } catch (e) { notes.push(`Antigravity sessions not read: ${e.message}`); return []; }
  return (items ?? []).filter((s) => s.live).map((s) => {
    const f = _deps.agyTranscript(s);
    return { engine: 'antigravity', sessionId: s.id, name: s.name ?? null, status: s.status ?? null, tmux: s.tmux ?? null, pid: s.pid ?? null, cwd: s.cwd ?? null, via: 'lock', files: f ? [f] : [] };
  });
}

/**
 * Codex TUIs in tmux panes and their threads, leaving out panes another engine's agent holds (claimed: a Claude
 * session's "session:@window.%pane", an agy window's "session:@window"). The thread is the one the Codex process (or
 * the launcher it runs under) names on its command line, else the newest the state database has for the pane's
 * directory; panes that share a directory and name no thread take that directory's newest threads in turn.
 */
async function codexAgents(notes, claimedP) {
  let panes, procs;
  try { panes = await _deps.panes(); } catch (e) { notes.push(`tmux panes not read: ${e.message}`); return []; }
  if (!panes.length) return [];
  try { procs = await _deps.processes(); } catch (e) { notes.push(`processes not read: ${e.message}`); return []; }
  const kids = new Map();
  for (const [pid, p] of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), pid]);
  const claimed = await claimedP;
  const held = (t) => claimed.has(t) || claimed.has(t.replace(/\.%\d+$/, ''));
  const rows = [];
  for (const p of panes) {
    if (held(p.target)) continue;
    const pid = codexInPane(p.panePid, procs, kids);
    if (!pid) continue;
    const id = [pid, ...(kids.get(pid) ?? [])].map((k) => codexThreadArg(procs.get(k)?.args)).find(Boolean) ?? null;
    rows.push({ p, id, pid });
  }
  if (!rows.length) return [];
  const env = _deps.env();
  const home = env.CODEX_HOME ?? path.join(env.HOME ?? '', '.codex');
  const file = codexStateDb(home);
  const db = file ? _deps.codexThreads(file) : null;
  if (!db) notes.push(`Codex state database not read in ${home}: Codex panes are listed without their transcripts`);
  try {
    const taken = new Set(rows.filter((r) => r.id).map((r) => r.id));
    const byCwd = new Map();
    for (const r of rows) if (!r.id) byCwd.set(r.p.cwd, [...(byCwd.get(r.p.cwd) ?? []), r]);
    for (const [cwd, group] of byCwd) {
      const free = (db?.byCwd(cwd, group.length + taken.size) ?? []).filter((t) => !taken.has(lower(t.id)));
      group.forEach((r, i) => { if (free[i]) { r.id = lower(free[i].id); r.rollout = free[i].rolloutPath; r.via = 'cwd'; taken.add(r.id); } });
    }
    return rows.map((r) => {
      const rollout = r.rollout ?? (r.id && db ? db.byId(r.id)[0]?.rolloutPath : null) ?? null;
      // The database names the rollout as Codex wrote it; Codex 0.17x compresses it in place later (<name>.jsonl.zst).
      const files = rollout ? [rollout, `${rollout}.zst`].filter((f) => _deps.exists(f)).slice(0, 1) : [];
      return { engine: 'codex', sessionId: r.id, name: null, status: null, tmux: r.p.target, pid: r.pid, cwd: r.p.cwd ?? null, via: r.via ?? (r.id ? 'args' : 'none'), files };
    });
  } finally { try { db?.close(); } catch { /* closed */ } }
}

/**
 * The agents running on this host: { agents: [{ engine, sessionId, name, status, tmux, pid, cwd, via, files }], notes }.
 * files are the transcript files (and a Claude session's subagents folder) that belong to the agent.
 */
export async function liveAgents() {
  const notes = [];
  const claudeP = claudeAgents(notes), agyP = agyAgents(notes);
  // Codex reads the panes and processes meanwhile, then leaves out the panes these two hold.
  const claimedP = Promise.all([claudeP, agyP]).then((l) => new Set(l.flat().map((a) => a.tmux).filter(Boolean)));
  const lists = await Promise.all([claudeP, agyP, codexAgents(notes, claimedP)]);
  return { agents: lists.flat(), notes };
}
