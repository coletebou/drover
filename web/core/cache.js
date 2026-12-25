// Stale-while-revalidate cache for read ops. The page always gets an answer at
// once (the last known value, marked stale when old) and the daemon refreshes
// behind it. Hot keys are kept warm on a timer. Values persist under
// ~/.cache/drover so a restarted daemon serves last-known state immediately,
// the way an fzf tmux picker reads pre-written inventory files.
// Only a process that outlives its answers (the daemon, the MCP server: markLongLived) refreshes behind them; the CLI
// and drover rpc read a stale value again first.
import { mkdir, readFile, writeFile, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { cacheDir } from './paths.js';
import { envvar } from './envvars.js';

const DIR = cacheDir();
const mem = new Map();      // key -> { value, ts, ms, error }
const inflight = new Map(); // key -> { p, gen, seq, at }: the load running for a key, the generation it started in, its start
const warmers = new Map();  // key -> { every, timer, loader, listeners }
// A key's generation goes up each time it is invalidated. A load that started in an older generation may hold the value
// from before the change that invalidated it (a docker.stacks read racing a docker.restart): it answers its own caller
// but is neither stored nor joined by a later read. lastDrop keeps when each prefix was last invalidated, so a copy that
// was being persisted while it was dropped (the unlink can land before the write) is never hydrated afterwards.
const gens = new Map();     // key -> generation
const lastDrop = new Map(); // op prefix -> ms of its last invalidation
// renew(): the one load waiting behind a running one, per key: { after: the job it waits for, loader, persistIt, p }.
const queued = new Map();
// Loads are numbered as they start; a key keeps the number of the load its value came from, so a load that ends after
// a later one was stored (one taken for stuck, below) answers its caller but never overwrites the newer value.
let loads = 0;
const storedSeq = new Map(); // key -> seq of the load its value came from
/**
 * A load running this long is taken for stuck (a hung call the subprocess timeouts did not catch, a promise that never
 * settles): it is not joined or waited for any more, and the next read or renew starts another. Its value still lands
 * if it ends before the new one, so a load that is slow rather than stuck is not starved. Tests lower it.
 *
 * Loads of a key that keep hanging do not pile up one a minute: each one of its loads still hung doubles how long the
 * next runs before it too is taken for stuck (1, 2, 4 … 64 minutes), so a key whose every load hangs holds a handful
 * a day, never stops trying, and is back to a minute once they end, or once any load of it stores a value (the ones
 * left hung before it count no more for the wait: a promise that never settles would otherwise keep the key at an hour
 * for good). At most maxHung of its loads are left hung at once, counted until each ends whatever stored meanwhile (a
 * key whose loads sometimes hang and sometimes store would otherwise pile up promises that never settle without
 * limit): past that no other starts until one of them ends, and a read gets the value the key holds with an error that
 * says so (that error alone when it holds none).
 * Timed on the monotonic clock: a wall clock that steps back must not make a stuck load look young again.
 */
export const limits = { stuckMs: 60_000, maxHung: 8 };
const clock = () => performance.now();
const hung = new Map();  // key -> its loads taken for stuck that have not ended (the cap)
const waits = new Map(); // key -> those of them left hung since its last stored value (the wait before the next is stuck)
const hungCount = (key) => hung.get(key)?.size ?? 0;
const stuckAfter = (key) => limits.stuckMs * 2 ** Math.min(waits.get(key)?.size ?? 0, 6);
const stuck = (key, job) => clock() - job.at >= stuckAfter(key);
/** A load left running behind a newer one: counted until it ends, for the cap; for the wait (stuckAfter), until a load of its key stores. */
function leftHung(key, job) {
  if (job.hung || !job.p) return;
  job.hung = true;
  const sets = [hung, waits].map((m) => {
    let set = m.get(key);
    if (!set) { set = new Set(); m.set(key, set); }
    set.add(job);
    return [m, set];
  });
  job.p.then(noop, noop).then(() => { for (const [m, set] of sets) { set.delete(job); if (!set.size && m.get(key) === set) m.delete(key); } });
}
/** Too many of a key's loads hang: what it holds, with why nothing loads it now (the error alone when it holds nothing). */
function hungTooMany(key) {
  const error = `${hungCount(key)} loads of this key were taken for stuck and have not ended: no other starts until one ends`;
  const prev = mem.get(key);
  if (!prev || prev.value === undefined) return Promise.reject(Object.assign(new Error(error), { hung: true }));
  const entry = { ...prev, error, errorTs: Date.now() };
  mem.set(key, entry);
  return Promise.resolve(entry);
}
const LAST_DROP_MAX = 500;
let dirReady = false;
let longLived = false;

/**
 * This process outlives its answers (the daemon; the MCP stdio server, which ends only through its shutdown), so a
 * stale value is served at once and refreshed behind it. Any other process reads it again before answering: the CLI
 * exits once it prints, and a refresh left behind its answer opened ssh peers after the CLI had stopped them, which kept
 * it running long after it printed the old value; `drover rpc` answers a front daemon that waits for the answer and
 * already refreshes behind its own cache, so a stale copy from the rpc's disk would only reach it as its refresh.
 * Returns what it was before, so a test can put it back.
 */
export function markLongLived(on = true) { const was = longLived; longLived = on; return was; }

async function ensureDir() { if (!dirReady) { await mkdir(DIR, { recursive: true, mode: 0o700 }); dirReady = true; } }
function fileFor(key) { return path.join(DIR, createHash('sha1').update(key).digest('hex').slice(0, 24) + '.json'); }

export function keyFor(op, args = {}, { host } = {}) {
  const parts = Object.entries(args ?? {}).filter(([k, v]) => v !== undefined && k !== 'fresh').sort(([a], [b]) => (a < b ? -1 : 1));
  return `${host || 'local'}|${op}|${JSON.stringify(parts)}`;
}

/** The op segment of a key (host|op|args, as keyFor builds it). */
const opOf = (key) => key.split('|')[1] ?? '';

/** True when key was invalidated at or after ts (an entry stored then is from before the change). */
function droppedSince(key, ts) {
  const op = opOf(key);
  for (const [p, at] of lastDrop) if (op.startsWith(p) && ts <= at) return true;
  return false;
}

/** Load the persisted copy for a key (used on first access after a restart). */
async function hydrate(key) {
  try {
    const f = fileFor(key);
    if (!existsSync(f)) return null;
    const d = JSON.parse(await readFile(f, 'utf8'));
    if (d?.key !== key) return null;
    if (droppedSince(key, d.ts)) { unlink(f).catch(() => {}); return null; }
    const entry = { value: d.value, ts: d.ts, ms: d.ms ?? 0, persisted: true };
    mem.set(key, entry);
    return entry;
  } catch { return null; }
}
async function persist(key, entry) {
  try { await ensureDir(); await writeFile(fileFor(key), JSON.stringify({ key, ts: entry.ts, ms: entry.ms, value: entry.value }), 'utf8'); } catch { /* cache is best effort */ }
}

/** past: start a load even though one of this generation runs (it was waited for until it counted as stuck). */
async function refresh(key, loader, { persistIt = true, past = false } = {}) {
  const gen = gens.get(key) ?? 0;
  const cur = inflight.get(key);
  if (cur && cur.gen === gen && !past && !stuck(key, cur)) return cur.p;
  if (cur && cur.gen === gen) {
    if (hungCount(key) >= limits.maxHung) return hungTooMany(key);
    leftHung(key, cur);
  }
  const job = { gen, seq: ++loads, at: clock(), p: null };
  inflight.set(key, job);   // before the loader starts: it may settle at once
  const current = () => (gens.get(key) ?? 0) === gen;
  job.p = (async () => {
    const t0 = Date.now();
    try {
      const value = await loader();
      const entry = { value, ts: Date.now(), ms: Date.now() - t0 };
      // Invalidated meanwhile, or a later load already stored: this caller's answer, not the cache's.
      if (!current() || job.seq < (storedSeq.get(key) ?? 0)) return entry;
      mem.set(key, entry);
      storedSeq.set(key, job.seq);
      waits.delete(key);   // its loads end: the ones left hung before this one no longer lengthen the wait (they still count for the cap)
      if (persistIt) persist(key, entry);
      for (const l of warmers.get(key)?.listeners ?? []) { try { l(value, entry); } catch { /* listener error */ } }
      return entry;
    } catch (e) {
      // Invalidated, or overtaken by a later load (this one was taken for stuck): its failure is not the key's.
      if (!current() || job.seq < (storedSeq.get(key) ?? 0) || (inflight.has(key) && inflight.get(key) !== job)) throw e;
      const prev = mem.get(key);
      const entry = { ...(prev ?? { value: undefined, ts: 0 }), error: e.message, errorTs: Date.now() };
      mem.set(key, entry);
      if (!prev || prev.value === undefined) throw e;
      return entry;
    } finally { if (inflight.get(key) === job) inflight.delete(key); }
  })();
  return job.p;
}

/**
 * Get a value through the cache.
 *  - fresh: skip the cache, load now, store the result.
 *  - ttl: serve from memory when younger than this; in a long-lived process older
 *    values are returned at once AND refreshed in the background (stale-while-revalidate),
 *    anywhere else they are loaded again first, the old value kept (with the
 *    error) when that load fails.
 *  - maxStale: never serve values older than this; load synchronously instead.
 * Returns { value, meta: { hit, age, stale, refreshing, ms, error, persisted } }.
 */
export async function get(key, loader, { ttl = 10_000, maxStale = 6 * 3600_000, fresh = false, persist: persistIt = true } = {}) {
  if (fresh) { const e = await refresh(key, loader, { persistIt }); return wrap(e, { hit: false }); }
  let e = mem.get(key) ?? (await hydrate(key));
  const age = e ? Date.now() - e.ts : Infinity;
  if (!e || e.value === undefined || age > maxStale) { e = await refresh(key, loader, { persistIt }); return wrap(e, { hit: false }); }
  if (age > ttl && !longLived) { e = await refresh(key, loader, { persistIt }); return wrap(e, e.error ? { hit: true, stale: true } : { hit: false }); }
  if (age > ttl) { refresh(key, loader, { persistIt }).catch(() => {}); return wrap(e, { hit: true, stale: true, refreshing: true }); }
  return wrap(e, { hit: true });
}
function wrap(e, extra) { return { value: e.value, meta: { hit: false, stale: false, refreshing: false, ...extra, age: Date.now() - e.ts, ms: e.ms ?? 0, error: e.error ?? null, persisted: Boolean(e.persisted) } }; }

/**
 * The value a key last held, from memory or its persisted copy, and never a load: for a loader that failed and wants
 * what it had before (a loader must not call get() on its own key, which would wait on the load it is part of).
 */
export async function last(key) { const e = mem.get(key) ?? (await hydrate(key)); return e && e.value !== undefined ? e.value : null; }

export function peek(key) { const e = mem.get(key); return e ? wrap(e, { hit: true, stale: true }) : null; }

/**
 * Drop keys whose op segment matches any of the given op prefixes (after a mutation), with their persisted copies; a
 * load of such a key already running is left to finish for its caller but will not be stored or joined. A last
 * argument { keep: [keys] } leaves those keys alone: the caller renews them (renew, kick), so their values stay served
 * until the new load lands, and a load of theirs already running still counts.
 */
export function invalidate(...args) {
  const opts = args.length && typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null ? args.pop() : {};
  const opPrefixes = args;
  const keep = new Set(opts.keep ?? []);
  let n = 0;
  const now = Date.now();
  // Deleted first so a prefix dropped again moves to the end: the cap below forgets the ones dropped longest ago.
  for (const p of opPrefixes) { lastDrop.delete(p); lastDrop.set(p, now); }
  while (lastDrop.size > LAST_DROP_MAX) lastDrop.delete(lastDrop.keys().next().value);
  for (const key of new Set([...mem.keys(), ...inflight.keys()])) {
    const op = opOf(key);
    if (keep.has(key) || !opPrefixes.some((p) => op.startsWith(p))) continue;
    gens.set(key, (gens.get(key) ?? 0) + 1);
    if (mem.delete(key)) n++;
    storedSeq.delete(key);
    unlink(fileFor(key)).catch(() => {});
  }
  return n;
}

/** Keep a key warm: refresh every `every` ms; listeners get each new value (SSE snapshots). */
export function warm(key, loader, { every, onValue, persist: persistIt = true } = {}) {
  let w = warmers.get(key);
  if (!w) { w = { every, loader, listeners: new Set(), timer: null, persistIt }; warmers.set(key, w); }
  if (onValue) w.listeners.add(onValue);
  w.loader = loader;
  w.persistIt = persistIt;
  if (!w.timer) {
    const tick = () => refresh(key, w.loader, { persistIt: w.persistIt }).catch(() => {});
    w.timer = setInterval(tick, every); w.timer.unref();
    tick();
  }
  return () => { if (onValue) w.listeners.delete(onValue); };
}

const noop = () => {};

/**
 * Load a key again because something it reads just changed (core/agent-watch.js). One load runs per key and at most
 * one waits behind it: while a load of the current generation runs (it may have read before the change), renew queues
 * one more, started when that one ends, and every renew meanwhile shares it (with the newest loader). The running load
 * still answers, is stored and is heard, so under a steady stream of changes on a slow box the key still takes a new
 * value with every load instead of only once the stream stops, and a burst costs two loads, not one per change. A
 * load of an older generation (invalidated since: it will not be stored) is not waited for. The value held meanwhile
 * is still served. Resolves to the entry of a load that started after the call.
 */
export function renew(key, loader, { persistIt = true } = {}) {
  const cur = inflight.get(key);
  if (!cur || cur.gen !== (gens.get(key) ?? 0) || stuck(key, cur)) return refresh(key, loader, { persistIt });
  let q = queued.get(key);
  if (q?.after === cur) { q.loader = loader; q.persistIt = persistIt; return q.p; }
  q = { after: cur, loader, persistIt, p: null };
  queued.set(key, q);
  const job = q;
  q.p = endOrStuck(key, cur).then(() => {
    if (queued.get(key) === job) queued.delete(key);
    // Still running once it was waited for: it counts as stuck now, whatever the clocks say (a timer may fire a
    // little early), so the queued load starts instead of joining it, which could leave this promise waiting for good.
    return refresh(key, job.loader, { persistIt: job.persistIt, past: inflight.get(key) === cur });
  });
  return q.p;
}

/** Resolves when a load ends, or once it has run long enough to be taken for stuck, whichever comes first. */
function endOrStuck(key, job) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, job.at + stuckAfter(key) - clock())); timer.unref?.(); });
  return Promise.race([job.p.then(noop, noop), late]).finally(() => clearTimeout(timer));
}

/**
 * Run a warm key's loader again now, when something it reads just changed (core/agent-watch.js), instead of on its
 * next tick: renew() with the key's own loader, so its listeners hear the new value as on a tick. Resolves to that
 * load's entry, or null when it failed; a key nothing warms is left alone (null).
 */
export function kick(key) {
  const w = warmers.get(key);
  if (!w) return null;
  return renew(key, w.loader, { persistIt: w.persistIt }).catch(() => null);
}

/** True when something keeps this key warm (warm()). */
export const isWarm = (key) => warmers.has(key);

export function stopWarmers() { for (const w of warmers.values()) { clearInterval(w.timer); w.timer = null; } }

export async function stats() {
  const entries = [...mem.entries()].map(([key, e]) => ({ key, age: Date.now() - e.ts, ms: e.ms ?? 0, error: e.error ?? null, bytes: e.value === undefined ? 0 : JSON.stringify(e.value).length }));
  let files = 0; try { files = (await readdir(DIR)).length; } catch { /* none */ }
  return { dir: DIR, entries: entries.sort((a, b) => a.age - b.age), warm: [...warmers.keys()], persistedFiles: files };
}

const SUMMARY_STATES = new Set(['working', 'waiting-on-input', 'error', 'done', 'idle']);

async function readSummarySidecar(tailsDir, session, windowIdx) {
  const safe = String(session ?? '').replace(/[/:]/g, '_');
  const p = path.join(tailsDir, `${safe}__${windowIdx}.summary.txt`);
  try {
    const raw = await readFile(p, 'utf8');
    const line = raw.split('\n').find((l) => l.trim() && !l.startsWith('<!-- src:'))?.trim() ?? '';
    if (!line) return {};
    const sep = line.lastIndexOf(' · ');
    if (sep > 0) {
      const st = line.slice(sep + 3).trim().toLowerCase();
      if (SUMMARY_STATES.has(st)) return { aiGist: line.slice(0, sep).trim(), aiState: st };
    }
    return { aiGist: line };
  } catch { return {}; }
}

/**
 * Last-resort fallback for a host that is down: claude/tmux-inventory-<host>.jsonl in the dotfiles (DROVER_DOTFILES,
 * default ~/.dotfiles), which a tmux picker there may write and the dotfiles sync brings to every host.
 */
export async function tmuxInventoryFallback(host, dotfiles = envvar('DOTFILES') ?? path.join(process.env.HOME, '.dotfiles')) {
  const f = path.join(dotfiles, 'claude', `tmux-inventory-${host}.jsonl`);
  if (!existsSync(f)) return null;
  const rows = [];
  for (const line of (await readFile(f, 'utf8')).split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch { /* skip */ } }
  if (!rows.length) return null;
  const ts = Math.max(...rows.map((r) => (r.ts ?? 0) * 1000));
  const tailsDir = path.join(dotfiles, 'claude', `tmux-tails-${host}`);
  const windows = await Promise.all(rows.map(async (r) => {
    const ai = await readSummarySidecar(tailsDir, r.session, r.window_idx);
    return {
      target: `${r.session}:${r.window_idx}`, session: r.session, index: r.window_idx, name: r.window_name,
      active: Boolean(r.active), panes: r.panes, cmd: r.cmd, cwd: r.path, panePid: r.pane_pid,
      activityTs: (r.ts ?? 0) * 1000,
      agent: r.claude ? { engine: 'claude', sessionId: r.claude.uuid, name: r.claude.name, status: r.claude.status } : null,
      screen: null, tail: [], ...ai,
    };
  }));
  return { source: 'tmux-inventory', ts: new Date(ts).toISOString(), windows };
}
