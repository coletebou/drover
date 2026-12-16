// The embed backlog (Store.pending, pendingCount): one read of the chunks_embed index, the same rows the grouped
// query it replaced returned, and no scan at all while nothing changed since it last came back empty.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store, sha1 } from '../core/search/store.js';

let dir, store;
const row = (over) => ({ path: '/x/a.jsonl', kind: 'claude', session_id: 's1', role: 'assistant', ts: '2026-01-01T00:00:00.000Z', title: 'chunk title', text: 'hello', ...over });

before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'drover-backlog-')); store = new Store(path.join(dir, 'search.sqlite')); });
after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

// What pending() ran before: every chunk row read through chunks_hash, grouped by hash, newest first.
const reference = (limit) => store.db.prepare(`SELECT c.hash AS hash, c.text AS text, COALESCE(s.title, c.title) AS title, c.kind AS kind, MAX(c.ts) AS ts
  FROM chunks c LEFT JOIN vecs v ON v.hash = c.hash LEFT JOIN sources s ON s.path = c.path
  WHERE v.hash IS NULL AND COALESCE(c.role, '') NOT IN ('command') AND c.hash NOT IN (SELECT hash FROM embed_failed WHERE at > ?)
  GROUP BY c.hash ORDER BY ts DESC LIMIT ?`).all(new Date(Date.now() - 86400_000).toISOString(), limit);
const plain = (rows) => rows.map((r) => ({ ...r }));

describe('embed backlog', () => {
  test('returns the rows the grouped query returned, newest first, the newest copy of a repeated text', () => {
    store.upsertSource({ path: '/x/a.jsonl', kind: 'claude', title: 'source title' });
    store.addChunks([
      row({ text: 'alpha', ts: '2026-01-01T00:00:01.000Z' }),
      row({ text: 'beta', ts: '2026-01-01T00:00:03.000Z' }),
      row({ text: 'alpha', ts: '2026-01-01T00:00:05.000Z', kind: 'subagent', path: '/x/b.jsonl', title: 'the later copy' }),
      row({ text: 'ran ls', role: 'command', ts: '2026-01-01T00:00:09.000Z' }),          // keyword only: never embedded
      row({ text: 'no role', role: null, ts: '2026-01-01T00:00:02.000Z' }),
      row({ text: 'no time', ts: null }),
      row({ text: 'done already', ts: '2026-01-01T00:00:08.000Z' }),
    ]);
    store.addVectors([{ hash: sha1('done already'), q: new Int8Array(768), scale: 1 }]);
    const got = plain(store.pending(64));
    assert.deepEqual(got, plain(reference(64)));
    assert.deepEqual(got.map((r) => r.text), ['alpha', 'beta', 'no role', 'no time']);
    assert.equal(got[0].kind, 'subagent', 'a text in two chunks takes its kind and title from the newest copy');
    assert.equal(got[0].title, 'the later copy');
    assert.equal(got[1].title, 'source title', "the source's current title wins over the chunk's");
    assert.equal(store.pendingCount(), 4);
    assert.deepEqual(plain(store.pending(2)), plain(reference(2)), 'the limit keeps the newest');
  });

  test('a fresh failure mark keeps a text out, as before', () => {
    store.markEmbedFailed(sha1('beta'), 'embed HTTP 500');
    assert.deepEqual(plain(store.pending(64)), plain(reference(64)));
    assert.ok(!store.pending(64).some((r) => r.text === 'beta'));
  });

  test('reads the backlog index and no chunk row to find the hashes', () => {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT c.hash AS hash, MAX(c.ts) AS ts FROM chunks c LEFT JOIN vecs v ON v.hash = c.hash
      WHERE v.hash IS NULL AND COALESCE(c.role, '') NOT IN ('command') AND c.hash NOT IN (SELECT hash FROM embed_failed WHERE at > ?)
      GROUP BY c.hash ORDER BY ts DESC LIMIT ?`).all('2026', 64).map((r) => r.detail).join('\n');
    assert.match(plan, /SCAN c USING COVERING INDEX chunks_embed/, plan);
    const seek = store.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM chunks WHERE hash = ? AND COALESCE(role, '') NOT IN ('command') ORDER BY ts DESC LIMIT 1`).all('h').map((r) => r.detail).join('\n');
    assert.match(seek, /SEARCH chunks USING COVERING INDEX chunks_embed \(hash=\?\)/, seek);
    assert.doesNotMatch(seek, /TEMP B-TREE/, 'the newest copy comes off the index in order');
  });

  test('an empty backlog is not asked for again until a row changes', () => {
    for (const r of store.pending(64)) store.addVectors([{ hash: r.hash, q: new Int8Array(768), scale: 1 }]);
    assert.deepEqual(store.pending(64), []);
    let prepared = 0;
    const real = store.db.prepare.bind(store.db);
    store.db.prepare = (sql) => { if (/FROM chunks c LEFT JOIN vecs/.test(sql)) prepared++; return real(sql); };
    store.st = {};   // drop the prepared statements, so running the backlog query again would prepare it again
    try {
      assert.deepEqual(store.pending(64), []);
      assert.equal(store.pendingCount(), 0);
      assert.equal(prepared, 0, 'nothing changed: the scan is skipped');
      store.addChunks([row({ text: 'gamma', ts: '2026-01-02T00:00:00.000Z' })]);
      assert.deepEqual(store.pending(64).map((r) => r.text), ['gamma'], 'a new chunk is seen at once');
      assert.equal(store.pendingCount(), 1);
      assert.ok(prepared >= 1);
    } finally { store.db.prepare = real; }
  });

  test('a write from another connection ends the idle answer too', () => {
    for (const r of store.pending(64)) store.addVectors([{ hash: r.hash, q: new Int8Array(768), scale: 1 }]);
    assert.deepEqual(store.pending(64), []);
    const other = new Store(store.file);
    try { other.addChunks([row({ text: 'from elsewhere', ts: '2026-01-03T00:00:00.000Z' })]); } finally { other.close(); }
    assert.deepEqual(store.pending(64).map((r) => r.text), ['from elsewhere']);
  });

  test('stats are remembered until a row changes, and counts match them', () => {
    const a = store.stats();
    assert.deepEqual(store.stats(), a);
    assert.deepEqual(store.counts(), { chunks: a.chunks, vectors: a.vectors, newest: a.newest });
    store.addChunks([row({ text: 'one more', ts: '2026-01-04T00:00:00.000Z' })]);
    assert.equal(store.stats().chunks, a.chunks + 1);
    a.kinds.claude.chunks = -1;
    assert.notEqual(store.stats().kinds.claude.chunks, -1, 'a caller cannot change the remembered answer');
  });

  test('an index file from before the backlog index gets it on open, once', () => {
    const file = path.join(dir, 'old.sqlite');
    const a = new Store(file); a.addChunks([row({ text: 'old row' })]); a.db.exec('DROP INDEX chunks_embed'); a.close();
    const b = new Store(file);
    try {
      assert.ok(b.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunks_embed'").get());
      assert.deepEqual(b.pending(64).map((r) => r.text), ['old row']);
    } finally { b.close(); }
  });
});
