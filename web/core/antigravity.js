// Antigravity CLI adapter (agy, https://antigravity.google/product/antigravity-cli). Google moved personal Google AI
// plans (Free, Pro, Ultra) off the Gemini CLI to this CLI. Drover starts it in a tmux window only: an interactive `agy`
// session in cwd with the prompt as its first input (--prompt-interactive). It bills the Google login on that host
// (agy keeps it in the OS keyring); Drover passes no API key and no credential pool entry reaches it. `agy usage` on
// the host shows whether that login is live and how much of its quota is left.
//
// agy 1.5.22 parses Go-style flags, so every value is passed as --flag=value: a prompt that starts with a dash stays
// a prompt. It asks "Do you trust the contents of this project?" when it starts in a folder that is not in
// trustedWorkspaces (core/trust.js writes it there first).
//
// Drover also reads agy's own state to list, follow and answer the sessions it is running (agy 1.5.22):
//   <appDataDir>/conversation_summaries.db   SQLite, table conversation_summaries: one row per conversation.
//   <appDataDir>/presence/<conversation_id>.lock  held under an OS flock only while that agy process is alive.
//   <appDataDir>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl  the step log (and transcript_full.jsonl).
// appDataDir is $DROVER_ANTIGRAVITY_CLI_HOME, else agy's own $ANTIGRAVITY_CLI_HOME, else ~/.gemini/antigravity-cli.
// A row is busy while it is CASCADE_RUN_STATUS_RUNNING or not_fully_idle is set (a background command can still be
// running inside an otherwise idle turn); a conversation is live while its lock is held, idle when live and not busy,
// and stored or ended once the process is gone. Subagent conversations (a non-empty parent_conversation_id) are not
// listed on their own. Everything here fails soft: a missing database, a locked one, an unknown schema or a missing
// presence dir lists nothing and never breaks the rest of the list.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tryRun, runCapped } from './proc.js';
import { envvar } from './envvars.js';
import { toolSummary } from './toolcalls.js';
import * as tmux from './tmux.js';

export const ENGINE = 'antigravity';

/** The agy executable: DROVER_AGY_BIN, else `agy` on the PATH. */
export const agyBin = (env = process.env) => envvar('AGY_BIN', env)?.trim() || 'agy';

/** The agy executable as it would run with this PATH: an absolute path, or null when there is none. */
export function findBin(PATH, env = process.env) {
  const bin = agyBin(env);
  if (path.isAbsolute(bin)) return existsSync(bin) ? bin : null;
  for (const d of String(PATH ?? '').split(path.delimiter)) {
    if (!d) continue;
    const f = path.join(d, bin);
    if (existsSync(f)) return f;
  }
  return null;
}

/**
 * The tmux window's argv: agy, the profile's argv, --model, --effort, then --conversation to resume (the prompt is
 * dropped) or --prompt-interactive with the prompt. agy runs in the window's cwd; it has no workspace flag.
 */
export function interactiveArgv(profile, { model, effort, prompt, resume, env = process.env } = {}) {
  const argv = [agyBin(env), ...(profile?.argv ?? [])];
  if (model) argv.push(`--model=${model}`);
  if (effort) argv.push(`--effort=${effort}`);
  if (resume) { argv.push(`--conversation=${resume}`); return argv; }
  if (prompt) argv.push(`--prompt-interactive=${prompt}`);
  return argv;
}

// ---------------------------------------------------------------- the app data dir and its database

/** Test seams: the environment, the clock, the tmux window list, the process table, the coalesced presence-lock scan and the pane writer. */
export const _deps = {
  env: () => process.env,
  now: () => Date.now(),
  windows: () => tmux.listWindows(),
  processes: () => processTable(),
  scanLocks: (files) => defaultScanLocks(files),
  sendText: (target, text, opts) => tmux.send(target, text, opts),
};

/** The Antigravity app data dir: DROVER_ANTIGRAVITY_CLI_HOME, else ANTIGRAVITY_CLI_HOME, else ~/.gemini/antigravity-cli. */
export function appDataDir(env = _deps.env()) {
  const own = env.DROVER_ANTIGRAVITY_CLI_HOME ?? env.APXW_ANTIGRAVITY_CLI_HOME;
  const dir = own?.trim() || env.ANTIGRAVITY_CLI_HOME?.trim();
  return dir ? path.resolve(dir) : path.join(env.HOME ?? '', '.gemini', 'antigravity-cli');
}

/** This host keeps Antigravity state: its app data dir has the conversation database or a presence dir. */
export function configured(env = _deps.env()) {
  const dir = appDataDir(env);
  return existsSync(path.join(dir, 'conversation_summaries.db')) || existsSync(path.join(dir, 'presence'));
}

const dbFile = (dir) => path.join(dir, 'conversation_summaries.db');
// The columns Drover reads, whichever of them this agy has: never SELECT *, which would pull a row's whole transcript.
const COLS = ['conversation_id', 'title', 'preview', 'step_count', 'last_modified_time', 'workspace_uris', 'status', 'source', 'project_id', 'agent_name', 'parent_conversation_id', 'nesting_depth', 'not_fully_idle', 'killed', 'last_user_input_time', 'last_user_input_step_index', 'app_data_dir', 'group_id'];
// The present columns, or null when this is not a conversation_summaries table Drover understands.
function selectCols(db) {
  const have = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
  if (!have.has('conversation_id')) return null;
  return COLS.filter((c) => have.has(c));
}
// The column a listing orders and time-filters by: last_modified_time, else the last user input, else rowid.
const timeCol = (cols) => (cols.includes('last_modified_time') ? 'last_modified_time' : cols.includes('last_user_input_time') ? 'last_user_input_time' : 'rowid');

const DB_ERRORS = new Set();
function dbError(dir, e) {
  const m = `${dir}: ${e.message}`;
  if (DB_ERRORS.has(m)) return;
  DB_ERRORS.add(m);
  process.stderr.write(`[antigravity] reading conversation_summaries.db failed: ${m}\n`);
}
/** fn(db) on a read-only handle to a dir's conversation database, closed afterwards; fallback when there is none or the read fails. */
function withDb(dir, fn, fallback) {
  const f = dbFile(dir);
  if (!existsSync(f)) return fallback;
  let db;
  try { db = new DatabaseSync(f, { readOnly: true, timeout: 2_000 }); } catch (e) { dbError(dir, e); return fallback; }
  try { return fn(db); } catch (e) { dbError(dir, e); return fallback; } finally { try { db.close(); } catch { /* closed */ } }
}

const marks = (n) => Array.from({ length: n }, () => '?').join(', ');

// ---------------------------------------------------------------- pure shapes

/** Milliseconds for a timestamp that may be epoch seconds, epoch ms or an ISO string; null when it is none of them. */
export function msOf(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}
export const isoOf = (v) => { const t = msOf(v); return t === null ? null : new Date(t).toISOString(); };

/** The local cwd a row's workspace_uris names: the first file:// URI as a path, or null. Pure. */
export function workspaceCwd(uris) {
  let arr;
  try { arr = typeof uris === 'string' ? JSON.parse(uris) : uris; } catch { return null; }
  if (!Array.isArray(arr)) return null;
  for (const u of arr) {
    if (typeof u !== 'string') continue;
    const m = u.match(/^file:\/\/(.*)$/s);
    if (!m) continue;
    let p = m[1];
    if (!p.startsWith('/')) { const i = p.indexOf('/'); if (i < 0) continue; p = p.slice(i); }   // file://host/path -> /path
    try { p = decodeURIComponent(p); } catch { /* keep the raw path */ }
    return p || null;
  }
  return null;
}

// A run status that is neither running nor idle is over; killed is over whatever the status says. CASCADE_RUN_STATUS_IDLE
// stays stored (the process may simply have exited after a turn).
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
const ENDED_STATUS = /ENDED|CANCELLED|CANCELED|COMPLETED|FAILED|KILLED|TERMINATED|STOPPED|ABORTED/i;
const isBusyRow = (row) => row?.status === RUNNING || Number(row?.not_fully_idle) === 1 || row?.not_fully_idle === true;
const isKilled = (row) => Number(row?.killed) === 1 || row?.killed === true;

/** A row's Drover status: busy or idle while live, else ended (killed or a terminal run status) or stored. Pure. */
export function statusFor(row, live) {
  if (live) return isBusyRow(row) ? 'busy' : 'idle';
  if (isKilled(row)) return 'ended';
  return ENDED_STATUS.test(String(row?.status ?? '')) ? 'ended' : 'stored';
}

/** The text of a transcript record's content, whether it is a string, a block array or an object. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === 'object' && b.type === 'text').map((b) => b.text ?? '').join('\n');
  if (content && typeof content === 'object') { if (typeof content.text === 'string') return content.text; return JSON.stringify(content); }
  return content == null ? '' : String(content);
}

/** The tool calls of a PLANNER_RESPONSE record: [{ id, name, input, summary }]. Pure. */
export function toolCallsOf(raw) {
  let calls;
  try { calls = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return []; }
  if (!Array.isArray(calls)) return [];
  return calls.map((c) => {
    const name = c?.function?.name ?? c?.name ?? c?.tool ?? 'tool';
    let input = c?.function?.arguments ?? c?.arguments ?? c?.args ?? c?.input ?? null;
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* the raw text */ } }
    return { id: c?.id ?? c?.call_id ?? null, name, input, summary: toolSummary(name, input) };
  });
}

/** Transcript records as Drover chat turns (user, assistant with its tool calls), oldest first. Pure. */
export function linesToTurns(records) {
  const turns = [];
  for (const d of records) {
    if (!d || typeof d !== 'object') continue;
    const ts = isoOf(d.created_at);
    const type = String(d.type ?? '');
    if (type === 'USER_INPUT') {
      const text = textOf(d.content);
      if (text.trim()) turns.push({ role: 'user', ts, text, ...(d.step_index != null ? { id: d.step_index } : {}) });
      continue;
    }
    if (type === 'PLANNER_RESPONSE') {
      const text = textOf(d.content);
      const tools = toolCallsOf(d.tool_calls);
      const extra = { ...(d.model ? { model: d.model } : {}), ...(typeof d.thinking === 'string' && d.thinking.trim() ? { thinking: d.thinking } : {}), ...(d.step_index != null ? { id: d.step_index } : {}) };
      if (text.trim() || tools.length) turns.push({ role: 'assistant', ts, text, tools, ...extra });
      continue;
    }
    // GENERIC and SYSTEM_MESSAGE carry injected context and tool chatter, not what was said: left out of the turns view.
  }
  return turns;
}

// ---------------------------------------------------------------- which sessions are live (their lock is held)

// A presence lock is an OS advisory lock (flock) on presence/<id>.lock, held only while its agy process runs. The scan
// reads the kernel's own lock table where there is one (Linux /proc/locks, one read) and otherwise probes each file
// non-blockingly, in parallel under a deadline. It is one bounded, coalesced pass over the presence dir: never one
// spawn per file (32 files were 8.5 s of serial lsof) and never "the file is open" (an open fd is not a lock).

const LOCK_SCAN_MS = 1_500;   // whole-scan deadline, well under tmux.windows' 5 s and sessions.list' 10 s RPC budgets
const LOCK_PROBE_CONCURRENCY = 8;

/** Linux device number -> [major, minor], as /proc/locks prints them (glibc makedev split). */
function devMajorMinor(dev) {
  return [Number((dev >> 8n) & 0xfffn | (dev >> 32n) & 0xfffff000n), Number((dev & 0xffn) | (dev >> 12n) & 0xffffff00n)];
}

// Every file with a lock right now, from /proc/locks (flock, POSIX and OFD locks): "major:minor:ino" -> Set<pid>.
// Cached 2 s. null when /proc/locks is not there (not Linux, or a locked-down /proc).
let procLockCache = { at: -Infinity, map: null };
function procLockTable() {
  if (process.platform !== 'linux') return null;
  const now = _deps.now();
  if (procLockCache.map && now - procLockCache.at < 2_000) return procLockCache.map;
  let text;
  try { text = readFileSync('/proc/locks', 'utf8'); } catch { procLockCache = { at: now, map: null }; return null; }
  const map = new Map();
  for (const line of text.split('\n')) {
    // "1: FLOCK  ADVISORY  WRITE 31147 08:01:12345 0 EOF" (a waiting request reads "1: -> FLOCK ...", skipped: its pid field is not a number)
    const p = line.trim().split(/\s+/);
    if (p.length < 6) continue;
    const pid = Number(p[4]);
    const dev = p[5].split(':');
    if (!Number.isInteger(pid) || pid <= 0 || dev.length !== 3) continue;
    const key = `${parseInt(dev[0], 16)}:${parseInt(dev[1], 16)}:${parseInt(dev[2], 10)}`;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(pid);
  }
  procLockCache = { at: now, map };
  return map;
}

/**
 * path -> every pid with the file open, from one lsof over every path (best effort; empty when lsof is absent). lsof
 * exits 1 when any one of the files is open nowhere, the usual case (most conversations have ended), and still prints
 * the ones that are open, so its output is read on 0 and on 1. It names a file by its real path (/var is /private/var
 * on macOS), so each one is filed under the path it was asked for.
 */
async function lsofOpeners(files) {
  const out = new Map();
  const r = await tryRun('lsof', ['-F', 'pn', '--', ...files], { timeoutMs: 1_000 });
  if (r.code !== 0 && r.code !== 1) return out;
  const asked = new Map();
  for (const f of files) { asked.set(f, f); try { asked.set(realpathSync(f), f); } catch { /* gone since the readdir */ } }
  let pid = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('p')) { pid = Number(line.slice(1)); continue; }
    if (!line.startsWith('n') || !Number.isInteger(pid) || pid <= 0) continue;
    const p = asked.get(line.slice(1)) ?? line.slice(1);
    out.set(p, [...new Set([...(out.get(p) ?? []), pid])]);   // every opener, never just the last one lsof printed
  }
  return out;
}

/** A file's holders as a live entry: one owner is a pid; more than one is ambiguous (routing must refuse). */
const heldBy = (pids) => ({ pid: pids.length === 1 ? pids[0] : null, pids, ambiguous: pids.length > 1 });

/**
 * The non-Linux lock probe: the command that fails with a known code when the file is already locked. Darwin ships
 * lockf (Apple documents it takes flock(2)), which exits EX_TEMPFAIL (75) on contention; `-k` keeps the file and `-n`
 * refuses to create it, so an existing presence file is neither removed nor made. Other Unixes ship util-linux flock,
 * whose non-blocking `-n` exits 1 on contention. Pure.
 */
export function lockProbe(platform = process.platform) {
  if (platform === 'darwin') return { file: '/usr/bin/lockf', argvFor: (f) => ['-k', '-n', '-t', '0', f, '/usr/bin/true'], heldCode: 75 };
  return { file: 'flock', argvFor: (f) => ['-n', f, '-c', 'true'], heldCode: 1 };
}

/** Not Linux, or no /proc/locks: a non-blocking lock probe per file, run in parallel under the deadline (the pid, when known, from one lsof). */
export async function probeLocks(files, probe = lockProbe()) {
  const out = new Map();
  const openers = await lsofOpeners(files).catch(() => new Map());
  const deadline = _deps.now() + LOCK_SCAN_MS;
  let next = 0;
  const worker = async () => {
    while (next < files.length && _deps.now() < deadline) {
      const f = files[next++];
      // runCapped keeps the real exit code (tryRun folds anything outside 0-10 and 255 to -1); a missing probe binary rejects, read as "not held".
      const r = await runCapped(probe.file, probe.argvFor(f), { timeoutMs: 1_000 }).catch(() => null);
      if (r && r.code === probe.heldCode) out.set(f, heldBy(openers.get(f) ?? []));   // the probe could not take it: the lock is held
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOCK_PROBE_CONCURRENCY, files.length) }, worker));
  return out;
}

/**
 * The presence files held under a lock right now, and by which pid: Map<absPath, { pid: number|null }>. One bounded,
 * coalesced pass — the Linux lock table in a single read, else parallel non-blocking flock probes under a deadline.
 * Never throws. Overridden in tests through _deps.scanLocks.
 */
export async function defaultScanLocks(files) {
  if (!files.length) return new Map();
  const table = procLockTable();
  if (table) {
    const out = new Map();
    for (const f of files) {
      let st;
      try { st = statSync(f, { bigint: true }); } catch { continue; }   // gone between readdir and stat
      const [maj, min] = devMajorMinor(st.dev);
      const pids = [...(table.get(`${maj}:${min}:${Number(st.ino)}`) ?? [])].sort((a, b) => a - b);
      if (pids.length) out.set(f, heldBy(pids));
    }
    return out;
  }
  return probeLocks(files);
}

// A conversation id: agy uses a uuid, but the check is a safe character set (it is a path segment and a DB key).
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/** The live conversations in a dir: id -> { pid, pids } for each presence lock that is held. Missing dir: none. */
export async function liveSessions(dir = appDataDir()) {
  const presence = path.join(dir, 'presence');
  let names;
  try { names = readdirSync(presence); } catch { return new Map(); }
  const files = [], byPath = new Map();
  for (const n of names) {
    if (!n.endsWith('.lock')) continue;
    const id = n.slice(0, -'.lock'.length);
    if (!SESSION_ID.test(id)) continue;
    const f = path.join(presence, n);
    files.push(f); byPath.set(f, id);
  }
  if (!files.length) return new Map();
  let held;
  try { held = await _deps.scanLocks(files); } catch { held = new Map(); }
  const out = new Map();
  for (const [f, h] of held) {
    const id = byPath.get(f);
    if (id) out.set(id, { pid: h?.pid ?? null, pids: h?.pids ?? [], ambiguous: Boolean(h?.ambiguous) });
  }
  return out;
}

// ---------------------------------------------------------------- rows -> Drover session items

function rowToItem(r, dir) {
  const id = String(r.conversation_id);
  const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : null;
  const preview = typeof r.preview === 'string' && r.preview.trim() ? r.preview.trim() : null;
  const appData = typeof r.app_data_dir === 'string' && path.isAbsolute(r.app_data_dir) ? r.app_data_dir : dir;
  return {
    id, sessionId: id, kind: 'session', engine: ENGINE,
    name: (title ?? preview ?? id).replace(/\s+/g, ' ').slice(0, 120),
    title, cwd: workspaceCwd(r.workspace_uris), model: null,
    source: r.source ?? null,
    ...(r.agent_name ? { agentName: r.agent_name } : {}),
    ...(r.project_id ? { projectId: r.project_id } : {}),
    startedAt: isoOf(r.last_user_input_time),
    updatedAt: isoOf(r.last_modified_time), statusUpdatedAt: isoOf(r.last_modified_time),
    messageCount: Number.isFinite(r.step_count) ? r.step_count : null,
    ...(preview ? { preview: preview.slice(0, 200) } : {}),
    appDataDir: appData, live: false, status: 'stored',
  };
}

/** A bare item for a live conversation with no row (the database was locked or is missing): enough to list and follow it. */
function minimalItem(id, dir) {
  return { id, sessionId: id, kind: 'session', engine: ENGINE, name: id, title: null, cwd: null, model: null, source: null, appDataDir: dir, live: true, status: 'idle' };
}

/** The rows a listing shows: modified within `days`, subagent conversations left out. */
function listable(rows, days) {
  const since = _deps.now() - days * 86400_000;
  return rows.filter((r) => !r.parent_conversation_id && (msOf(r.last_modified_time ?? r.last_user_input_time) ?? Infinity) >= since);
}

/** The stored conversations of one dir within `days`, newest first, subagent conversations left out. */
function readRows(dir, { days = 4, limit = 200 } = {}) {
  return withDb(dir, (db) => {
    const cols = selectCols(db);
    if (!cols) return [];
    const rows = db.prepare(`SELECT ${cols.join(', ')} FROM conversation_summaries ORDER BY ${timeCol(cols)} DESC LIMIT ?`).all(Math.max(1, Number(limit) || 200) * 4);
    return listable(rows, days);
  }, []);
}

/** The rows for a set of conversation ids (live ones), whatever their age. */
function rowsForIds(dir, ids) {
  if (!ids.length) return new Map();
  return withDb(dir, (db) => {
    const cols = selectCols(db);
    if (!cols) return new Map();
    const rows = db.prepare(`SELECT ${cols.join(', ')} FROM conversation_summaries WHERE conversation_id IN (${marks(ids.length)})`).all(...ids);
    return new Map(rows.map((r) => [String(r.conversation_id), r]));
  }, new Map());
}

// ---------------------------------------------------------------- which tmux window a session is in

const isAgyCmd = (cmd) => /\bagy\b/.test(String(cmd ?? '')) || /antigravity/i.test(String(cmd ?? ''));

/** Every process's parent, process group and its terminal's foreground group, from one `ps`: Map<pid, { ppid, pgid, tpgid }>. Empty when ps fails. */
export async function processTable() {
  const r = await tryRun('ps', ['-axo', 'pid=,ppid=,pgid=,tpgid='], { timeoutMs: 3_000 });
  const out = new Map();
  if (r.code !== 0) return out;
  for (const line of r.stdout.split('\n')) {
    const [pid, ppid, pgid, tpgid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && pid > 0) out.set(pid, { ppid, pgid, tpgid });
  }
  return out;
}

// A pane's shell -> a launcher -> a runtime -> agy is three hops; a holder further down is not that pane's own job.
const PANE_DEPTH = 6;

/**
 * The window row a lock holder runs in, else null. Either the holder is the pane's own process (agy started as the
 * window's command, as launch.start does), or the holder descends from it, is its terminal's foreground job, and the
 * pane's current command is agy: agy typed into the pane's shell, or started through a launcher. The last two checks
 * keep out an agy that only runs under some other program's pane: a headless agy started by a coding agent's tool,
 * or by a daemon that was started from tmux, or a stopped or background job. procs is processTable(); null skips the walk.
 */
function paneOf(pid, byPid, procs) {
  const own = byPid.get(pid);
  if (own) return own;
  const me = procs?.get(pid);
  if (!me || !(me.pgid > 0) || me.pgid !== me.tpgid) return null;
  for (let p = me.ppid, hops = 0; p > 1 && hops < PANE_DEPTH; p = procs.get(p)?.ppid, hops++) {
    const w = byPid.get(p);
    if (w) return isAgyCmd(w.cmd) ? w : null;
  }
  return null;
}

/**
 * id -> tmux window ("session:@id") for live sessions: the pane that runs the conversation's lock holder (paneOf),
 * else, when one live conversation and one antigravity pane share a cwd, that pane. cwdFallback is the batch callers'
 * cross-checked heuristic; a single-session lookup (findSession) turns it off, since it cannot cross-check.
 */
async function panesFor(items, winsIn, { cwdFallback = true } = {}) {
  const out = new Map();
  if (!items.length) return out;
  let wins = winsIn;
  if (!wins) { try { wins = await _deps.windows(); } catch { return out; } }
  if (!Array.isArray(wins) || !wins.length) return out;
  const target = (w) => `${w.session}:${w.windowId}`;
  const byPid = new Map();
  for (const w of wins) if (Number.isInteger(w.panePid)) byPid.set(w.panePid, w);
  let procs = null;   // one ps, read only when a holder is not itself a pane's process
  const remaining = [];
  for (const s of items) {
    // An ambiguous holder (more than one process on the lock file) is not pinned to a pane by pid: rely on the cwd check.
    const pids = s.ambiguous ? [] : s.pids ?? (s.pid != null ? [s.pid] : []);
    let hit = null;
    for (const pid of pids) {
      if (!byPid.has(pid)) procs ??= await _deps.processes().catch(() => new Map());
      hit = paneOf(pid, byPid, procs);
      if (hit) break;
    }
    if (hit) out.set(s.id, target(hit)); else remaining.push(s);
  }
  if (!cwdFallback) return out;
  const taken = new Set(out.values());
  const panesByCwd = new Map();
  for (const w of wins) { if (w.cwd && isAgyCmd(w.cmd)) panesByCwd.set(w.cwd, [...(panesByCwd.get(w.cwd) ?? []), w]); }
  const sessByCwd = new Map();
  for (const s of remaining) { if (s.cwd) sessByCwd.set(s.cwd, [...(sessByCwd.get(s.cwd) ?? []), s]); }
  for (const [cwd, sess] of sessByCwd) {
    const free = (panesByCwd.get(cwd) ?? []).filter((w) => !taken.has(target(w)));
    if (sess.length === 1 && free.length === 1) { out.set(sess[0].id, target(free[0])); taken.add(target(free[0])); }
  }
  return out;
}

/**
 * The tmux windows running an Antigravity session on this host, for tmux.windows: [{ target, sessionId, name, status, pid }].
 * One row per live conversation in a pane; a conversation with no pane is left out. windowsIn (tmux.listWindows'
 * rows) is reused when a caller already has them.
 */
export async function paneAgents(windowsIn) {
  const dir = appDataDir();
  if (!configured()) return [];
  const live = await liveSessions(dir);
  if (!live.size) return [];
  const rows = rowsForIds(dir, [...live.keys()]);
  const items = [...live].map(([id, l]) => {
    const row = rows.get(id);
    const it = row ? rowToItem(row, dir) : minimalItem(id, dir);
    it.live = true; it.status = statusFor(row ?? {}, true); it.pids = l.pids; it.pid = l.pid;
    return it;
  });
  const wins = await panesFor(items, windowsIn);
  const out = [];
  for (const it of items) { const t = wins.get(it.id); if (t) out.push({ target: t, sessionId: it.id, name: it.name, status: it.status, pid: it.pid ?? null }); }
  return out;
}

// ---------------------------------------------------------------- the session list

const LIST_MEMO_MS = 2_000;
let listMemo = new Map();
/** Forget the shared listing and the /proc/locks cache (tests, and a caller that just changed what agy holds). */
export function clearCaches() { listMemo = new Map(); procLockCache = { at: -Infinity, map: null }; }

export function listSessions(opts = {}) {
  const key = JSON.stringify([opts.includeRecent !== false, opts.days ?? 4, opts.limit ?? 200]);
  const m = listMemo.get(key);
  if (m && _deps.now() - m.at < LIST_MEMO_MS) return m.value;
  const value = listSessionsUncached(opts);
  listMemo.set(key, { at: _deps.now(), value });
  value.catch(() => listMemo.delete(key));
  return value;
}

async function listSessionsUncached({ includeRecent = true, days = 4, limit = 200 } = {}) {
  const dir = appDataDir();
  if (!configured()) return [];
  const live = await liveSessions(dir);
  // Live sessions only (the board's poll): just their rows, not every recent one read, shaped and then dropped.
  const rows = includeRecent ? readRows(dir, { days, limit }) : listable([...rowsForIds(dir, [...live.keys()]).values()], days);
  const items = [];
  const seen = new Set();
  const add = (row, id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const l = live.get(id);
    const it = row ? rowToItem(row, dir) : minimalItem(id, dir);
    it.live = Boolean(l);
    it.status = statusFor(row ?? {}, Boolean(l));
    if (l?.pid != null) it.pid = l.pid;
    if (l?.pids?.length) it.pids = l.pids;
    if (l?.ambiguous) it.ambiguous = true;
    items.push(it);
  };
  for (const row of rows) add(row, String(row.conversation_id));
  for (const id of live.keys()) add(null, id);
  const wins = await panesFor(items.filter((s) => s.live));
  for (const s of items) if (wins.has(s.id)) s.tmux = wins.get(s.id);
  const out = includeRecent ? items : items.filter((s) => s.live);
  out.sort((a, b) => (msOf(b.updatedAt) ?? 0) - (msOf(a.updatedAt) ?? 0));
  return out.slice(0, Math.max(1, Number(limit) || 200));
}

/** One conversation by id or exact title, live state included; null when unknown. A subagent row resolves here too. */
export async function findSession(idOrTitle) {
  if (typeof idOrTitle !== 'string' || !idOrTitle.trim() || idOrTitle.length > 300) return null;
  const dir = appDataDir();
  const row = withDb(dir, (db) => {
    const cols = selectCols(db);
    if (!cols) return null;
    const byId = db.prepare(`SELECT ${cols.join(', ')} FROM conversation_summaries WHERE conversation_id = ?`).get(idOrTitle);
    if (byId) return byId;
    return cols.includes('title') ? db.prepare(`SELECT ${cols.join(', ')} FROM conversation_summaries WHERE title = ? ORDER BY rowid DESC LIMIT 1`).get(idOrTitle) : null;
  }, null);
  const live = await liveSessions(dir);
  if (!row) {
    if (!live.has(idOrTitle)) return null;
    const it = minimalItem(idOrTitle, dir);
    const l = live.get(idOrTitle); it.pid = l.pid ?? null; it.pids = l.pids; if (l.ambiguous) it.ambiguous = true;
    const wins = await panesFor([it], undefined, { cwdFallback: false }); if (wins.has(it.id)) it.tmux = wins.get(it.id);
    return it;
  }
  const it = rowToItem(row, dir);
  const l = live.get(it.id);
  it.live = Boolean(l);
  it.status = statusFor(row, Boolean(l));
  if (l?.pid != null) it.pid = l.pid;
  if (l?.pids?.length) it.pids = l.pids;
  if (l?.ambiguous) it.ambiguous = true;
  if (it.live) { const wins = await panesFor([it], undefined, { cwdFallback: false }); if (wins.has(it.id)) it.tmux = wins.get(it.id); }
  return it;
}

// ---------------------------------------------------------------- transcripts

const MAX_TRANSCRIPT_BYTES = 64 << 20;
const LOG_PATH = (dir, id) => path.join(dir, 'brain', id, '.system_generated', 'logs');

/** The transcript file of a conversation: transcript.jsonl, else transcript_full.jsonl, else null. */
export function transcriptPath(s) {
  const id = s?.id ?? s?.sessionId;
  if (!id || !SESSION_ID.test(String(id))) return null;
  const base = LOG_PATH(s?.appDataDir ?? appDataDir(), String(id));
  for (const n of ['transcript.jsonl', 'transcript_full.jsonl']) { const f = path.join(base, n); if (existsSync(f)) return f; }
  return null;
}

function readLines(file) {
  const st = statSync(file);
  if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) return null;
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
}

/**
 * A conversation's turns from its transcript.jsonl, oldest first, at most `limit` of the newest. `since` is a line
 * offset from a previous call's offset (lines after it only), so a client can poll; offset is the newest line read.
 */
export function transcript(s, { since = 0, limit = 200 } = {}) {
  const off = Math.max(0, Number(since) || 0);
  const file = transcriptPath(s);
  if (!file) return { engine: ENGINE, turns: [], offset: off };
  let lines;
  try { lines = readLines(file); } catch { return { engine: ENGINE, turns: [], offset: off }; }
  if (!lines) return { engine: ENGINE, turns: [], offset: off };
  const records = [];
  for (const line of lines.slice(Math.min(off, lines.length))) { try { records.push(JSON.parse(line)); } catch { /* a partial or unknown line */ } }
  const turns = linesToTurns(records).slice(-(Math.max(1, Math.min(5000, Number(limit) || 200))));
  return { engine: ENGINE, turns, offset: lines.length };
}

/** The last thing a conversation's assistant said, { text, ts, model } or null: its newest PLANNER_RESPONSE with text. */
export function lastReply(s) {
  const file = transcriptPath(s);
  if (!file) return null;
  let lines;
  try { lines = readLines(file); } catch { return null; }
  if (!lines) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    let d; try { d = JSON.parse(lines[i]); } catch { continue; }
    if (String(d.type) !== 'PLANNER_RESPONSE') continue;
    const text = textOf(d.content);
    if (text.trim()) return { text, ts: isoOf(d.created_at), model: d.model ?? null };
  }
  return null;
}

/** Every Antigravity transcript on this host, newest first, for transcripts.list. */
export function recentTranscripts({ days = 4, limit = 200 } = {}) {
  const root = path.join(appDataDir(), 'brain');
  let names;
  try { names = readdirSync(root); } catch { return []; }
  const cutoff = _deps.now() - days * 86400_000;
  const out = [];
  for (const id of names) {
    if (!SESSION_ID.test(id)) continue;
    const f = path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
    let st; try { st = statSync(f); } catch { continue; }
    if (!st.isFile() || st.mtimeMs < cutoff) continue;
    out.push({ engine: ENGINE, kind: 'session', id, path: f, mtime: new Date(st.mtimeMs).toISOString(), bytes: st.size, cwd: null, live: false, status: 'transcript' });
  }
  out.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  return out.slice(0, Math.max(1, Number(limit) || 200));
}

// ---------------------------------------------------------------- acting on a session

/**
 * The pane a live session runs in, verified: the tmux pane that runs the session's lock holder pid (paneOf: the pane's
 * own process, or its foreground agy job), as a pane id ("%7") so focus or window-renumbering cannot redirect it, else
 * null. Never falls back to cwd: a heuristic that is fine for a listing (it cross-checks every live session) would let
 * one stored session's message land in another agy. Ownership must be unambiguous (one process holds the lock, and it
 * is the pane's process or the job the pane's keystrokes go to) or nothing is returned.
 */
export async function verifiedPane(s) {
  if (!s?.live || s.ambiguous || !Number.isInteger(s.pid)) return null;
  let wins = [];
  try { wins = await _deps.windows(); } catch { return null; }
  const byPid = new Map();
  for (const x of wins ?? []) if (Number.isInteger(x.panePid)) byPid.set(x.panePid, x);
  const procs = byPid.has(s.pid) ? null : await _deps.processes().catch(() => new Map());
  const w = paneOf(s.pid, byPid, procs);
  return w ? (w.paneId ?? `${w.session}:${w.windowId}`) : null;
}

/**
 * Deliver a message into a live Antigravity session by pasting it into the tmux pane its process holds and pressing
 * Enter, guarded so an on-screen dialog is not answered by accident (tmux.send). Only a live session whose pane
 * ownership is provable is delivered to; a stored session, or one whose holder is ambiguous, is a clean error.
 */
export async function send(s, text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('empty message');
  if (!s?.live) throw new Error('this Antigravity session is not running, so nothing can be typed into it');
  const target = await verifiedPane(s);
  if (!target) throw new Error(s?.ambiguous
    ? 'more than one process is attached to this Antigravity session\'s lock file, so its pane owner is ambiguous and nothing was typed'
    : 'no tmux pane is running this Antigravity session; start it in a tmux window (launch.start engine antigravity) or type into its terminal');
  const r = await _deps.sendText(target, text, { enter: true });
  if (r?.ok === false) return { ok: false, refused: Boolean(r.refused), via: 'tmux paste', target, screen: r.screen ?? null, preview: r.preview ?? null, error: r.refused ? 'a dialog is on screen; read the pane and answer it first' : 'the agent did not take the message' };
  return { ok: true, via: 'tmux paste', target };
}
