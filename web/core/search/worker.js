// The daemon's search service, in its own thread (see core/search/service.js): the sqlite store, the indexer and the
// vectors live here, so no statement of theirs can hold the daemon's event loop. It answers the search ops the
// daemon's thread passes in ({ id, op, args } -> { id, ok, json } or { id, ok: false, error, code }), and on
// { type: 'stop' } closes the store and the embedding server and ends.
import { parentPort, workerData, isMainThread } from 'node:worker_threads';
import { markDaemon, startService, stopService, ops } from './service.js';

if (isMainThread || !parentPort) throw new Error('core/search/worker.js runs only as a worker thread');

markDaemon();   // in this thread the ops run here, not over HTTP to a daemon
startService({ firstMs: workerData?.firstMs ?? 15_000 });

parentPort.on('message', async (m) => {
  if (m?.type === 'stop') { try { stopService(); } finally { process.exit(0); } }
  if (!m || typeof m.id !== 'number') return;
  const fn = Object.hasOwn(ops, m.op) ? ops[m.op] : null;
  if (!fn) { parentPort.postMessage({ id: m.id, ok: false, error: `unknown search op ${m.op}` }); return; }
  // As JSON, which is what an op's answer becomes anyway: search.status carries functions that cannot be posted.
  try { parentPort.postMessage({ id: m.id, ok: true, json: JSON.stringify((await fn(m.args ?? {})) ?? null) }); }
  catch (e) { parentPort.postMessage({ id: m.id, ok: false, error: String(e?.message ?? e), ...(typeof e?.code === 'string' ? { code: e.code } : {}) }); }
});
parentPort.postMessage({ type: 'ready' });
