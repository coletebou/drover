// Search ops and the per-host service behind them. The always-on daemon
// (`drover serve`) owns the index: it is the only writer, runs the indexer every
// minute and holds the one embedding server. Every other process on the host
// (`drover rpc` serving another machine, `drover mcp` serving an agent, `drover op`)
// forwards search ops to the local daemon over its HTTP API, so there is one
// model in memory and one writer. With no daemon reachable they fall back to a
// read-only keyword search of the index file.
//
// In the daemon the whole service (the sqlite store, the indexer, the in-memory vectors) lives in a worker thread
// (core/search/worker.js): node:sqlite is synchronous, and one statement over a large index held the daemon's event
// loop, and with it every client's request, for seconds at a time. The daemon's thread only passes search ops to the
// worker and their answers back. DROVER_SEARCH_WORKER=off keeps it all on the daemon's thread, as before.
//
// Env (per host, e.g. in ~/.local/state/drover/env): DROVER_SEARCH=off disables
// indexing; DROVER_SEARCH_DAYS=N indexes only sources touched in N days;
// DROVER_SEARCH_EVERY_MS sets the pass interval; DROVER_EMBED_THREADS, DROVER_EMBED_HOME,
// DROVER_LLAMA_SERVER, DROVER_EMBED_MODEL steer the embedder (core/search/embed.js).
import { stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { Worker, isMainThread } from 'node:worker_threads';
import { Store, DB_PATH, STATE_DIR } from './store.js';
import { Embedder, MODEL_ID, queryText, docText } from './embed.js';
import { DIMS } from './vec.js';
import { Indexer } from './indexer.js';
import { search } from './query.js';
import { grepTranscripts } from './grep.js';
import { memoryHomes } from '../memory.js';
import { localShortName } from '../hosts.js';
import { envvar } from '../envvars.js';
import { readEndpoint, callDaemon } from '../daemon-client.js';

const log = (m) => console.log(`[search] ${m}`);
// liveAgents: the agents running on this host (core/search/live.js), loaded on first use so the index worker never reads them.
export const _deps = { fetch: (...a) => fetch(...a), env: process.env, liveAgents: async () => (await import('./live.js')).liveAgents() };

let daemon = false;
let svc = null;           // { store, embedder, indexer, timer }

/** Called by the HTTP server: this process is the host's daemon and serves search ops itself. */
export function markDaemon() { daemon = true; }
export const enabled = (env = _deps.env) => !/^(0|off|false|no)$/i.test(String(envvar('SEARCH', env) ?? 'on'));

function service() {
  if (svc) return svc;
  const store = new Store(envvar('SEARCH_DB', _deps.env) ?? DB_PATH);
  const embedder = new Embedder({ env: _deps.env, log });
  const days = Number(envvar('SEARCH_DAYS', _deps.env)) || null;
  const indexer = new Indexer({ store, embedder, memoryHomes, days, log });
  svc = { store, embedder, indexer, timer: null, startup: null };
  return svc;
}

export const workerAllowed = (env = _deps.env) => !/^(0|off|false|no)$/i.test(String(envvar('SEARCH_WORKER', env) ?? 'on'));

// ---------------------------------------------------------------- the worker, seen from the daemon's thread
const WORKER_FILE = new URL('./worker.js', import.meta.url);
const CALL_TIMEOUT_MS = { 'search.reindex': 60_000, 'search.embed': 120_000 };
let worker = null;        // { thread, calls: Map<id, {resolve, reject, timer}>, seq, stopping, restarts, respawn }
let workerMode = false;   // the daemon chose the worker: while it is restarting, ops wait for it and never run on this thread

/**
 * Run the service in a worker thread. The worker is started again, a little later each time, when it ends by
 * itself (an out-of-memory, an uncaught error); calls waiting on it fail with that reason and are not repeated.
 */
function startWorker({ firstMs, restarts = 0 }) {
  const w = { thread: new Worker(WORKER_FILE, { workerData: { firstMs }, name: 'drover-search' }), calls: new Map(), seq: 0, stopping: false, restarts, respawn: null };
  worker = w;
  const fail = (why) => { for (const c of w.calls.values()) { clearTimeout(c.timer); c.reject(new Error(why)); } w.calls.clear(); };
  w.thread.on('message', (m) => {
    if (m?.type === 'ready') { w.restarts = 0; return; }
    const c = w.calls.get(m?.id);
    if (!c) return;
    w.calls.delete(m.id); clearTimeout(c.timer);
    if (m.ok) { try { c.resolve(JSON.parse(m.json)); } catch (e) { c.reject(e); } }
    else c.reject(Object.assign(new Error(m.error), m.code ? { code: m.code } : {}));
  });
  w.thread.on('error', (e) => { log(`worker failed: ${String(e?.message ?? e).slice(0, 300)}`); });
  w.thread.on('exit', (code) => {
    w.exited = true;
    fail(`the search worker stopped (exit ${code}); try again in a moment`);
    if (w.stopping || worker !== w) return;
    const wait = Math.min(300_000, 5_000 * 2 ** w.restarts);
    log(`worker exited (${code}); starting it again in ${Math.round(wait / 1000)} s`);
    w.respawn = setTimeout(() => { if (worker === w && !w.stopping) startWorker({ firstMs: 15_000, restarts: w.restarts + 1 }); }, wait);
    w.respawn.unref?.();
  });
  w.thread.unref();   // the daemon ends when its server does; the worker never keeps the process alive
  return w;
}

/** One search op, answered by the worker. */
function viaWorker(op, args) {
  const w = worker;
  if (!w || w.stopping || w.exited) return Promise.reject(new Error('the search worker is restarting; try again in a moment'));
  return new Promise((resolve, reject) => {
    const id = ++w.seq, ms = CALL_TIMEOUT_MS[op] ?? 45_000;
    const timer = setTimeout(() => { w.calls.delete(id); reject(new Error(`${op}: the search worker did not answer in ${ms / 1000} s (an index pass may be holding it)`)); }, ms);
    timer.unref?.();
    w.calls.set(id, { resolve, reject, timer });
    try { w.thread.postMessage({ id, op, args }); } catch (e) { w.calls.delete(id); clearTimeout(timer); reject(e); }
  });
}

/** Stop the worker: it closes the store and its embedding server first; ended outright if it does not in 3 s. */
function stopWorker() {
  const w = worker;
  workerMode = false;
  if (!w) return;
  worker = null; w.stopping = true; clearTimeout(w.respawn);
  const kill = setTimeout(() => { w.thread.terminate().catch(() => {}); }, 3000);
  kill.unref?.();
  w.thread.once('exit', () => clearTimeout(kill));
  try { w.thread.postMessage({ type: 'stop' }); } catch { w.thread.terminate().catch(() => {}); }
}

/** Whether the daemon's search runs in its worker thread right now (search.status says so too). */
export const inWorker = () => workerMode;

/**
 * Daemon only: start indexing (first pass after 15 s, then every DROVER_SEARCH_EVERY_MS, default 60 s). worker: true
 * (what the daemon passes) runs the whole service in a worker thread unless DROVER_SEARCH_WORKER=off; without it,
 * and inside the worker itself, it runs in this thread.
 */
export function startService({ firstMs = 15_000, worker: useWorker = false } = {}) {
  if (!enabled()) { log('disabled (DROVER_SEARCH=off)'); return () => {}; }
  if (useWorker && isMainThread && workerAllowed()) {
    workerMode = true;
    if (!worker) startWorker({ firstMs });
    return () => stopService();
  }
  const s = service();
  if (s.timer) return () => stopService();
  const every = Math.max(10_000, Number(envvar('SEARCH_EVERY_MS', _deps.env)) || 60_000);
  const pass = async () => {
    const r = await s.indexer.tick();
    if (!r.skipped && (r.added || r.embedded || r.purged)) log(`pass: ${r.changed} changed of ${r.scanned}, +${r.added} chunks, ${r.embedded} embedded, ${r.purged} purged, ${r.ms} ms`);
  };
  s.startup = setTimeout(() => { pass().catch(() => {}); }, firstMs); s.startup.unref?.();
  s.timer = setInterval(() => { pass().catch(() => {}); }, every); s.timer.unref?.();
  return () => stopService();
}

export function stopService() {
  stopWorker();
  if (!svc) return;
  clearTimeout(svc.startup); clearInterval(svc.timer);
  svc.embedder.stop(); svc.store.close(); svc = null;
}

/** Forward an op to this host's daemon over HTTP (token from the state dir). Throws when it is not reachable. */
async function viaDaemon(op, args) {
  const ep = await readEndpoint({ dir: STATE_DIR });
  return callDaemon(ep, op, args, { timeoutMs: op === 'search.reindex' ? 60_000 : 45_000, fetchFn: _deps.fetch });
}

async function dbBytes(file) {
  let n = 0;
  for (const f of [file, `${file}-wal`, `${file}-shm`]) { try { n += (await stat(f)).size; } catch { /* absent */ } }
  return n;
}

/** Whether this index has finished a full reflections pass: until then a search for reflections finds nothing. */
const reflectionsIndexed = (store) => Boolean(store.getMeta('reflections_day'));

async function semanticHere(args) {
  const s = service();
  const engine = s.embedder.installed() ? { embed: (t) => s.embedder.embed(t) } : null;
  const r = await search(s.store, engine, args);
  const st = s.store.counts();
  return { host: localShortName(), ...r, reflectionsIndexed: reflectionsIndexed(s.store), index: { chunks: st.chunks, vectors: st.vectors, newest: st.newest, building: s.indexer.busy } };
}

async function statusHere() {
  const s = service();
  const file = s.store.file;
  return { host: localShortName(), enabled: enabled(), thread: isMainThread ? 'main' : 'worker', index: s.store.stats(), indexer: s.indexer.status(), embedder: s.embedder.status(), db: { path: file, bytes: await dbBytes(file) } };
}

/** Keyword-only search of the index file, for when the daemon is down. */
async function semanticReadOnly(args, why) {
  const file = envvar('SEARCH_DB', _deps.env) ?? DB_PATH;
  if (!existsSync(file)) throw new Error(`search index not built on ${localShortName()} yet (the Drover daemon builds it; ${why})`);
  const store = new Store(file, { readOnly: true });
  try {
    const r = await search(store, null, { ...args, mode: args.mode === 'semantic' ? 'keyword' : (args.mode ?? 'keyword') });
    return { host: localShortName(), ...r, reflectionsIndexed: reflectionsIndexed(store), notes: [...(r.notes ?? []), `keyword only: ${why}`] };
  } finally { store.close(); }
}

const local = (fn, fallback) => async (args = {}) => {
  if (!enabled()) throw new Error(`search is disabled on ${localShortName()} (DROVER_SEARCH=off)`);
  if (daemon) return workerMode ? viaWorker(fn.op, args) : fn(args);
  try { return await viaDaemon(fn.op, args); }
  catch (e) { if (e.fromDaemon || !fallback) throw e; return fallback(args, `daemon not reachable (${e.code ?? e.message})`); }
};
semanticHere.op = 'search.semantic';
statusHere.op = 'search.status';
async function reindexHere({ rebuild = false } = {}) {
  const s = service();
  if (rebuild === true || rebuild === 'true') {
    if (s.indexer.busy) throw new Error('an index pass is running; retry the rebuild in a minute (search.status shows busy)');
    const file = s.store.file;
    stopService();
    for (const f of [file, `${file}-wal`, `${file}-shm`]) await rm(f, { force: true });
    log('index dropped for a rebuild');
    startService({ firstMs: 0 });
    return { ok: true, rebuilt: true, note: 'a fresh pass started; keyword search fills in first, vectors follow (watch search.status)' };
  }
  if (s.indexer.busy) return { ok: true, started: false, note: 'a pass is already running' };
  s.indexer.tick().catch(() => {});
  return { ok: true, started: true };
}
reindexHere.op = 'search.reindex';

/** Embed 1-64 strings with this host's local EmbeddingGemma 2 server, sharing the daemon's warm process. */
async function embedHere({ texts, kind = 'query' } = {}) {
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > 64) {
    throw new Error('texts must be a non-empty array of at most 64 strings');
  }
  if (!['query', 'document', 'raw'].includes(kind)) {
    throw new Error('kind must be query, document or raw');
  }
  const s = service();
  if (!s.embedder.installed()) throw new Error(`embedding runtime not installed on ${localShortName()} (run drover embed setup)`);
  const formatted = texts.map((t) => {
    const raw = String(t ?? '');
    if (kind === 'raw') return raw;
    return kind === 'document' ? docText('', raw) : queryText(raw);
  });
  const vectors = await s.embedder.embed(formatted);
  return {
    host: localShortName(),
    model: s.embedder.modelId?.() ?? MODEL_ID,
    dims: vectors[0]?.length ?? DIMS,
    vectors: vectors.map((v) => Array.from(v)),
  };
}
embedHere.op = 'search.embed';

/**
 * Raw transcript grep on this host. It needs no index, so it runs in whichever process got the op (no daemon hop). The
 * agents running here label its hits, and narrow it to their transcripts with live or tmux (core/search/live.js).
 */
async function grepHere(args = {}) {
  return { host: localShortName(), ...(await grepTranscripts(args, { env: _deps.env, agents: _deps.liveAgents })) };
}

export const ops = {
  'search.semantic': local(semanticHere, semanticReadOnly),
  'search.status': local(statusHere, async (_args, why) => {
    const file = envvar('SEARCH_DB', _deps.env) ?? DB_PATH;
    if (!existsSync(file)) return { host: localShortName(), enabled: enabled(), index: null, note: `no index yet; ${why}` };
    const store = new Store(file, { readOnly: true });
    try { return { host: localShortName(), enabled: enabled(), index: store.stats(), db: { path: file, bytes: await dbBytes(file) }, note: why }; } finally { store.close(); }
  }),
  'search.reindex': local(reindexHere, null),
  'search.embed': local(embedHere, null),
  'search.grep': grepHere,
};

export { META } from './meta.js';
