// OpenClaw transcripts as search sources (kind "openclaw"). OpenClaw keeps each agent's sessions in SQLite
// (<state>/agents/<agent>/agent/openclaw-agent.sqlite, table transcript_events, one JSON event per row, zstd for the
// large ones), not in files, so each session window is a virtual source: path openclaw:<store>#<session id>, size its
// last event seq, read from the seq it stopped at.
//
// Which OpenClaw state dirs are indexed is an allowlist, never a discovery: this host's own fleet manager (the one
// Drover installs, core/openclaw.js) and each directory DROVER_SEARCH_OPENCLAW names. A host that runs OpenClaw for
// other people (a multi-tenant gateway) holds their private conversations beside its owner's: nothing here walks a
// parent directory, expands a glob or follows a sibling, so a tenant that is not named is never opened.
//
//   DROVER_SEARCH_OPENCLAW   `|`-separated state dirs, each optionally `label=dir` (label: the hit's project prefix;
//                            default the dir's own name, or its parent's when the dir is called openclaw or .openclaw)
//   DROVER_SEARCH_OPENCLAW_MANAGER=off   leaves out the manager's own state dir
//   DROVER_OPENCLAW_LOCK   a lock file or directory a maintenance tool flocks exclusively: reads skip while it is held (openclaw-store.js)
//
// Stores are opened read-only (see openclaw-store.js) and read in short statements (no transaction held across a pass), so the running
// gateway's writes and WAL checkpoints are never held up for longer than one batch. Inside a named state dir no
// symlink is followed (agents/, an agent's directory, its agent/ directory, the store or its -wal/-shm): an agent
// with a shell in a named dir must not be able to point a store at a tenant that was not named.
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { envvar } from '../envvars.js';
import { openStoreReadOnly } from '../openclaw-store.js';

export const KIND = 'openclaw';
export const PATH_PREFIX = 'openclaw:';
/** Events read per statement: one batch is one short read transaction. */
export const READ_BATCH = 500;
/** Replies OpenClaw agents give when they choose to say nothing: not worth a chunk. */
const SILENT = /^(NO_REPLY|HEARTBEAT_OK)$/;
const OFF = /^(0|off|none)$/i;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The label a state dir's hits carry: its own name, or its parent's when it is just called openclaw / .openclaw. */
export function dirLabel(dir) {
  const base = path.basename(dir).replace(/^\.+/, '');
  if (/^openclaw$/i.test(base)) return path.basename(path.dirname(dir)).replace(/^\.+/, '') || base;
  return base || 'openclaw';
}

/**
 * The configured state dirs, validated: [{ dir, label }], or a reason per rejected entry in `rejected`. An entry is
 * kept only when it is an absolute path with no glob characters that holds an agents/ directory of its own (a state
 * dir, not a directory of tenants). managerDir: this host's own manager state dir, or null.
 */
export function openclawDirs(env = process.env, { managerDir = null } = {}) {
  const out = [], rejected = [], seen = new Set();
  const take = (dir, label, from) => {
    const why = rejectReason(dir);
    if (why) { rejected.push({ dir, from, reason: why }); return; }
    let real; try { real = realpathSync(dir); } catch { rejected.push({ dir, from, reason: 'not readable' }); return; }
    if (seen.has(real)) return;
    seen.add(real);
    out.push({ dir: real, label: label ?? dirLabel(real), from });
  };
  if (managerDir && !OFF.test(String(envvar('SEARCH_OPENCLAW_MANAGER', env) ?? '')) && realDir(path.join(managerDir, 'agents'))) take(managerDir, 'manager', 'manager');
  const raw = String(envvar('SEARCH_OPENCLAW', env) ?? '').trim();
  if (raw && !OFF.test(raw)) {
    for (const part of raw.split('|').map((x) => x.trim()).filter(Boolean)) {
      const m = part.match(/^([^=/]+)=(.+)$/);
      let label = m ? m[1].trim() : null;
      let dir = (m ? m[2] : part).trim();
      if (dir.startsWith('~/')) dir = path.join(env.HOME ?? '', dir.slice(2));
      if (label && !LABEL.test(label)) { rejected.push({ dir, from: 'env', reason: `label must match ${LABEL}` }); continue; }
      take(dir, label, 'env');
    }
  }
  out.rejected = rejected;
  return out;
}

function rejectReason(dir) {
  if (!path.isAbsolute(dir)) return 'not an absolute path';
  if (/[*?[\]{}]/.test(dir)) return 'globs are not allowed: name each state dir';
  if (path.resolve(dir) === path.parse(path.resolve(dir)).root) return 'the filesystem root is not a state dir';
  try { if (!statSync(path.join(dir, 'agents')).isDirectory()) return 'no agents/ directory (not an OpenClaw state dir)'; }
  catch { return 'no agents/ directory (not an OpenClaw state dir)'; }
  return null;
}

/** True when p is a real directory (not a symlink to one). */
const realDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
/** True when p is a regular file, not a symlink; also true for a sidecar (-wal, -shm) that does not exist. */
const realFile = (p, { optional = false } = {}) => { try { return lstatSync(p).isFile(); } catch (e) { return optional && e?.code === 'ENOENT'; } };

/**
 * The agent stores of one state dir: <dir>/agents/<agent>/agent/openclaw-agent.sqlite, nothing deeper or wider, and
 * no symlink anywhere below dir. A store whose resolved path leaves dir is dropped as well.
 */
export function storesOf(dir) {
  const out = [];
  const agentsDir = path.join(dir, 'agents');
  if (!realDir(agentsDir)) return out;
  let agents = [];
  try { agents = readdirSync(agentsDir, { withFileTypes: true }); } catch { return out; }
  let root; try { root = realpathSync(dir) + path.sep; } catch { return out; }
  for (const e of agents) {
    // A Dirent of a symlink is not a directory: a symlinked agent dir is never entered.
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const agentDir = path.join(agentsDir, e.name, 'agent');
    const file = path.join(agentDir, 'openclaw-agent.sqlite');
    if (!realDir(agentDir) || !realFile(file) || !realFile(`${file}-wal`, { optional: true }) || !realFile(`${file}-shm`, { optional: true })) continue;
    let real; try { real = realpathSync(file); } catch { continue; }
    if (!real.startsWith(root)) continue;
    out.push({ agent: e.name, file });
  }
  return out;
}

export const windowPath = (file, sessionId) => `${PATH_PREFIX}${file}#${sessionId}`;
/** { file, sessionId } of a virtual path, or null. */
export function parseWindowPath(p) {
  if (!String(p).startsWith(PATH_PREFIX)) return null;
  const rest = p.slice(PATH_PREFIX.length), i = rest.lastIndexOf('#');
  return i > 0 ? { file: rest.slice(0, i), sessionId: rest.slice(i + 1) } : null;
}

// Opened by openclaw-store.js, which keeps a read from touching a stopped state dir (immutable open of a cold store,
// DROVER_OPENCLAW_LOCK for a state dir under maintenance).
const openRead = (file, env) => openStoreReadOnly(file, { env });

/**
 * Every session window of a store that holds events, as sources: { path, kind, session_id, size: last seq, mtime_ms:
 * last event time, ino: the window's key, title, project, store, agent }. Windows with no events are left out.
 */
export async function listWindows(store, { label, env = process.env }) {
  const db = await openRead(store.file, env);
  try {
    const rows = db.prepare(`select e.session_id, e.seq, e.at, w.session_key, w.display_name, n.label
      from (select session_id, max(seq) as seq, max(created_at) as at from transcript_events group by session_id) e
      left join session_windows w on w.session_id = e.session_id
      left join session_nodes n on n.session_key = w.session_key`).all();
    return rows.map((r) => ({
      path: windowPath(store.file, r.session_id), kind: KIND, session_id: r.session_id, size: Number(r.seq), mtime_ms: Number(r.at) || 0,
      ino: r.session_key ?? null, title: (r.display_name || r.label || null), project: `${label}/${store.agent}`, store: store.file, agent: store.agent,
    }));
  } finally { db.close(); }
}

function eventText(row) {
  if (row.event_json != null) return row.event_json;
  return zlib.zstdDecompressSync(row.event_zstd).toString('utf8');
}

/**
 * The events of one window after `afterSeq` (and at most `upTo`, when given), oldest first, a batch per yield:
 * { events: [{ seq, d }], last, bytes }. An event that does not parse is passed on as d null.
 */
export async function* readWindow(file, sessionId, afterSeq = 0, { batch = READ_BATCH, upTo = null, env = process.env } = {}) {
  const db = await openRead(file, env);
  try {
    const cap = Number.isFinite(Number(upTo)) && upTo != null ? Number(upTo) : Number.MAX_SAFE_INTEGER;
    const q = db.prepare('select seq, event_json, event_zstd from transcript_events where session_id = ? and seq > ? and seq <= ? order by seq limit ?');
    let from = Number(afterSeq) || 0;
    while (from < cap) {
      const rows = q.all(sessionId, from, cap, batch);
      if (!rows.length) return;
      const events = [];
      let bytes = 0;
      for (const r of rows) {
        let d = null;
        try { const j = eventText(r); bytes += j.length; d = JSON.parse(j); } catch { /* unreadable event: skipped */ }
        events.push({ seq: Number(r.seq), d });
      }
      from = Number(rows[rows.length - 1].seq);
      yield { events, last: from, bytes };
      if (rows.length < batch) return;
    }
  } finally { db.close(); }
}

/**
 * What one OpenClaw event says, as search units: { ts, units: [{ role, text }] } with role user, assistant, summary
 * (a compaction) or command (a tool call, one line); tool outputs and bookkeeping events give nothing. entries is
 * transcript-export.js openclawEntries, briefLine its one-line call summary (passed in to keep this module light).
 */
export function eventUnits(d, { entries, briefLine }) {
  if (!d || typeof d !== 'object') return null;
  const ts = d.timestamp ?? null;
  if (d.type === 'compaction' && typeof d.summary === 'string' && d.summary.trim()) return { ts, units: [{ role: 'summary', text: d.summary.trim() }] };
  const units = [];
  for (const e of entries(d)) {
    if (e.role === 'user' || e.role === 'assistant') {
      const t = String(e.text ?? '').trim();
      if (t && !SILENT.test(t)) units.push({ role: e.role, text: t });
    } else if (e.role === 'tool') {
      const line = briefLine(e.name, e.input);
      units.push({ role: 'command', text: line ? `${e.name}: ${line}` : String(e.name) });
    }
  }
  return units.length ? { ts, units } : null;
}
