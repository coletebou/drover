// The daemon's search service in its worker thread (core/search/worker.js): the ops answer from there, a pass runs
// there, the daemon's own thread opens no index, and stopping ends the thread.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const HOME = await mkdtemp(path.join(tmpdir(), 'drover-search-worker-'));
// Before the modules read them, and what the worker thread inherits: an empty home, so a pass reads only the one
// transcript written below and no embedding runtime is found.
Object.assign(process.env, { HOME, DROVER_STATE: path.join(HOME, 'state'), DROVER_DOTFILES: path.join(HOME, 'dotfiles'), DROVER_SEARCH: 'on', DROVER_SEARCH_KINDS: 'claude', CODEX_HOME: path.join(HOME, 'codex') });
delete process.env.DROVER_SEARCH_WORKER; delete process.env.DROVER_SEARCH_DB;
const service = await import('../core/search/service.js');

const until = async (fn, ms = 15_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 50)); } };

after(async () => { service.stopService(); await rm(HOME, { recursive: true, force: true }); });

describe('search service in a worker thread', () => {
  test('the daemon passes search ops to the worker, which indexes and answers; stopping ends it', async () => {
    const proj = path.join(HOME, '.claude', 'projects', '-x-code-webapp');
    await mkdir(proj, { recursive: true });
    const line = (o) => JSON.stringify({ sessionId: '11111111-2222-3333-4444-555555555555', cwd: '/x/code/webapp', timestamp: '2026-01-01T00:00:00.000Z', ...o }) + '\n';
    await writeFile(path.join(proj, '11111111-2222-3333-4444-555555555555.jsonl'),
      line({ type: 'user', message: { role: 'user', content: 'please fix the flaky zebrafinch importer' } })
      + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The zebrafinch importer raced on its temp file; it now writes then renames.' }] } }));
    service.markDaemon();
    const stop = service.startService({ worker: true, firstMs: 3_600_000 });   // no pass by itself: the test asks for one
    assert.equal(service.inWorker(), true);

    const st = await service.ops['search.status']();
    assert.equal(st.thread, 'worker', 'answered from the worker thread');
    assert.equal(st.index.chunks, 0);

    assert.deepEqual(await service.ops['search.reindex'](), { ok: true, started: true });
    const done = await until(async () => { const s = await service.ops['search.status'](); return s.indexer.ticks >= 1 && !s.indexer.busy ? s : null; });
    assert.ok(done.index.chunks >= 2, `the worker's pass indexed the transcript (${done.index.chunks} chunks)`);
    assert.equal(done.indexer.lastError, null);

    const r = await service.ops['search.semantic']({ query: 'zebrafinch importer', mode: 'keyword' });
    assert.ok(r.results.length >= 1, 'a keyword search finds it');
    assert.equal(r.index.chunks, done.index.chunks);

    await assert.rejects(() => service.ops['search.embed']({ texts: ['x'] }), /embedding runtime not installed/, 'an error in the worker reaches the caller as its message');

    stop();
    assert.equal(service.inWorker(), false);
  });

  test('DROVER_SEARCH_WORKER=off keeps the service on the calling thread', async () => {
    const env = { ...process.env, DROVER_SEARCH_WORKER: 'off' };
    assert.equal(service.workerAllowed(env), false);
    assert.equal(service.workerAllowed({ ...process.env }), true);
  });
});
