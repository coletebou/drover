// The Codex CLI compresses a finished rollout in place (rollout-*.jsonl becomes rollout-*.jsonl.zst). The index has to
// read it as the same session: found, indexed once, embedded once, and never able to stop a pass when it is damaged.
// Synthetic rollouts in a temp directory only; the embedder is a stand-in that counts what it is given.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, chmod, utimes, rm, stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../core/search/store.js';
import { Indexer, listSources, readCompressedLines } from '../core/search/indexer.js';
import { search } from '../core/search/query.js';

const skip = typeof zlib.zstdCompressSync === 'function' ? false : 'this Node has no zstd (22.15+ or 23.8+)';
const noModes = skip || (process.getuid?.() === 0 ? 'root reads a file whatever its mode says' : false);
const j = (o) => JSON.stringify(o) + '\n';
const SID = '019f0000-aaaa-7bbb-8ccc-ddddeeee0001';
const OTHER = '019f0000-aaaa-7bbb-8ccc-ddddeeee0002';
const item = (ts, payload) => j({ type: 'response_item', timestamp: ts, payload });
const said = (ts, role, text) => item(ts, { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
const rollout = (id, words) => [
  j({ type: 'session_meta', timestamp: '2026-12-01T09:00:00Z', payload: { id, cwd: '/home/dev/code/webapp' } }),
  j({ type: 'turn_context', timestamp: '2026-12-01T09:00:01Z', payload: { cwd: '/home/dev/code/webapp' } }),
  said('2026-12-01T09:00:02Z', 'user', `Please look at the ${words}`),
  item('2026-12-01T09:00:03Z', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `rg "${words}" src` }) }),
  said('2026-12-01T09:00:04Z', 'assistant', `The ${words} is fixed and covered by a test.`),
].join('');
const pack = (text) => zlib.zstdCompressSync(Buffer.from(text));
/** Text zstd cannot shrink to one block, so that cutting its compressed form leaves whole lines before the cut. */
const longRollout = (id, words) => rollout(id, words) + Array.from({ length: 3000 }, (_, i) => said('2026-12-01T09:01:00Z', 'assistant', `step ${i} ${Math.sin(i)} ${Math.cos(i)}`)).join('');

let dir, codex, store, embedder, logs, idx;
const fileOf = (id) => path.join(codex, '2026', '12', '01', `rollout-2026-12-01T09-00-00-${id}.jsonl`);
const newIndexer = (extra = {}) => new Indexer({ store, embedder, kinds: ['codex'], log: (m) => logs.push(m), roots: { claude: null, codex, wal: null, ...extra } });
const chunks = (s = store) => s.db.prepare('SELECT kind, session_id, project, role, ts, title, text, hash, ref, cwd, host, pending FROM chunks ORDER BY ts, id').all().map((r) => ({ ...r }));
const paths = () => store.db.prepare('SELECT DISTINCT path FROM chunks ORDER BY path').all().map((r) => r.path);
/** What Codex does to a finished rollout: the compressed copy appears, then the plain file goes. */
const compress = async (file, text) => { await writeFile(`${file}.zst`, pack(text)); await rm(file); };
/** Run fn with another zlib.createZstdDecompress (undefined: a Node that has none). */
async function withDecompress(value, fn) {
  const real = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress');
  Object.defineProperty(zlib, 'createZstdDecompress', { ...real, value });
  try { return await fn(); } finally { Object.defineProperty(zlib, 'createZstdDecompress', real); }
}
/** What the index holds, without where it was read from. */
const held = () => ({ chunks: chunks(), vectors: store.counts().vectors, embedded: embedder.inputs });

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'drover-index-zst-'));
  codex = path.join(dir, 'codex-sessions');
  await mkdir(path.dirname(fileOf(SID)), { recursive: true });
  store = new Store(path.join(dir, 'index.sqlite'));
  logs = [];
  embedder = { batch: 8, inputs: 0, installed: () => true, async embed(texts) { this.inputs += texts.length; return texts.map((t) => new Float32Array(256).fill(0).map((_, i) => ((t.length * (i + 1)) % 7) / 7)); } };
  idx = newIndexer();
});
afterEach(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

describe('Codex rollouts compressed in place', { skip }, () => {
  test('a compressed rollout gives the same chunks as its plain twin, as this host\'s own session', async () => {
    const text = rollout(SID, 'marmot scheduler');
    await writeFile(fileOf(SID), text);
    await idx.tick({ embed: false });
    const plain = chunks();
    assert.ok(plain.length >= 3, `chunks ${plain.length}`);

    const other = new Store(path.join(dir, 'other.sqlite'));
    try {
      await compress(fileOf(SID), text);
      await new Indexer({ store: other, embedder: null, kinds: ['codex'], roots: { claude: null, codex, wal: null } }).tick({ embed: false });
      assert.deepEqual(chunks(other), plain);
      const r = await search(other, null, { query: 'marmot scheduler', mode: 'keyword', repoIdentity: '/home/dev/code/webapp' });
      assert.equal(r.results[0]?.sessionId, SID, 'a tenant search admits it: it is not an archived copy');
    } finally { other.close(); }
  });

  test('a rollout there both ways, mid-compression, is indexed once, from the plain file', async () => {
    const text = rollout(SID, 'marmot scheduler');
    await writeFile(fileOf(SID), text);
    await writeFile(`${fileOf(SID)}.zst`, pack(text));
    await idx.tick({ embed: false });
    assert.deepEqual(paths(), [fileOf(SID)]);
  });

  test('compressing an indexed rollout moves its chunks and embeds nothing again; later passes read nothing', async () => {
    const text = rollout(SID, 'marmot scheduler');
    await writeFile(fileOf(SID), text);
    await idx.tick();
    const before = chunks(), inputs = embedder.inputs, vectors = store.counts().vectors;
    assert.ok(inputs > 0 && vectors > 0);
    await compress(fileOf(SID), text);
    await idx.tick();
    assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
    assert.deepEqual(chunks(), before);
    assert.equal(embedder.inputs, inputs, 'the vectors are keyed by text and stay');
    assert.equal(store.counts().vectors, vectors);
    assert.equal((await idx.tick()).changed, 0);
  });

  test('a session whose first prompt comes after the first window read is not embedded again either, in both directions', async () => {
    // Its title (the first prompt) is only known a window later than its first chunks.
    const quiet = j({ type: 'event_msg', timestamp: '2026-12-01T08:00:01Z', payload: { type: 'token_count', pad: 'x'.repeat(4000) } }).repeat(1200);
    const text = said('2026-12-01T08:00:00Z', 'assistant', 'Starting from the ocelot notes.') + quiet + rollout(SID, 'marmot scheduler');
    assert.ok(Buffer.byteLength(text) > 4 * 1024 * 1024);
    await writeFile(fileOf(SID), text);
    await idx.tick();
    const before = held();
    assert.equal(before.embedded, 3);
    await compress(fileOf(SID), text);
    await idx.tick();
    assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
    assert.deepEqual(held(), before);
    await writeFile(fileOf(SID), text);
    await idx.tick();
    assert.deepEqual(paths(), [fileOf(SID)]);
    assert.deepEqual(held(), before);
  });

  test('a rollout unpacked again for a resumed session replaces the compressed copy while both are there', async () => {
    const text = rollout(SID, 'marmot scheduler');
    await writeFile(`${fileOf(SID)}.zst`, pack(text));
    await idx.tick();
    const n = chunks().length, inputs = embedder.inputs;
    assert.ok(n > 0);
    await writeFile(fileOf(SID), text);
    await idx.tick();
    assert.deepEqual(paths(), [fileOf(SID)]);
    assert.equal(chunks().length, n);
    assert.equal(embedder.inputs, inputs);
    await appendFile(fileOf(SID), said('2026-12-01T10:00:00Z', 'assistant', 'resumed and finished the lynx follow-up'));
    await idx.tick();
    assert.equal(chunks().length, n + 1);
  });

  test('damaged compressed rollouts are left out, reported once and never stop the pass; a repaired one is read', async () => {
    const long = longRollout(SID, 'marmot scheduler');
    const whole = pack(long);
    const cut = `${fileOf(SID)}.zst`, junk = `${fileOf(OTHER)}.zst`, good = fileOf('019f0000-aaaa-7bbb-8ccc-ddddeeee0003');
    await writeFile(cut, whole.subarray(0, whole.length >> 1));
    await writeFile(junk, 'this was never zstd');
    await writeFile(good, rollout('019f0000-aaaa-7bbb-8ccc-ddddeeee0003', 'pelican importer'));
    await idx.tick();
    assert.equal(idx.state.lastError, null);
    assert.deepEqual(paths(), [good], 'no part of a cut file is kept');
    assert.ok(store.counts().vectors > 0, 'the pass went on to embedding');
    assert.deepEqual([cut, junk].map((f) => logs.filter((m) => m.includes(f)).length), [1, 1]);
    assert.equal((await idx.tick()).changed, 0, 'not read again every pass');
    await writeFile(cut, whole);
    await idx.tick({ embed: false });
    assert.deepEqual(paths(), [cut, good].sort());
  });

  test('a rollout compressed between the listing and the read does not stop the pass', async () => {
    const text = rollout(SID, 'marmot scheduler');
    await writeFile(fileOf(SID), text);
    let race = true;   // roots.preserved is asked after the listing and before the transcripts are read
    const racing = newIndexer({ preserved: async () => { if (race) await compress(fileOf(SID), text); race = false; return null; } });
    racing.kinds = ['codex', 'preserved'];
    await racing.tick({ embed: false });
    assert.equal(racing.state.lastError, null);
    await racing.tick({ embed: false });
    assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
  });

  test('reading is bounded: a file that unpacks past the cap, or one endless line, is refused', async () => {
    const f = path.join(dir, 'big.jsonl.zst');
    const drain = async (opts) => { for await (const w of readCompressedLines(f, 0, (await stat(f)).size, opts)) void w; };
    await writeFile(f, pack('{"a":1}\n'.repeat(200_000)));
    await drain({});
    await assert.rejects(drain({ maxBytes: 500_000 }), /unpacks to more than/);
    await writeFile(f, pack('x'.repeat(2_000_000)));
    await assert.rejects(drain({ maxLine: 500_000 }), /line of more than/);
  });

  test('a compressed file that cannot be opened fails its own read, not the process', async () => {
    await assert.rejects(async () => { for await (const w of readCompressedLines(path.join(dir, 'gone.jsonl.zst'), 0, 10)) void w; }, /ENOENT/);
  });

  test('a Node without zstd leaves compressed rollouts out and keeps what was indexed of them', async () => {
    await writeFile(`${fileOf(SID)}.zst`, pack(rollout(SID, 'marmot scheduler')));
    await idx.tick({ embed: false });
    await writeFile(`${fileOf(OTHER)}.zst`, pack(rollout(OTHER, 'pelican importer')));
    await withDecompress(undefined, () => idx.tick({ embed: false }));
    assert.equal(idx.state.lastError, null);
    assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
    await idx.tick({ embed: false });
    assert.equal(paths().length, 2);
  });

  test('listSources lists live compressed rollouts only for a caller that reads them', async () => {
    await writeFile(`${fileOf(SID)}.zst`, pack(rollout(SID, 'marmot scheduler')));
    assert.deepEqual(await listSources({ codex }), [], 'core/prompts.js reads what it is given as plain lines');
    assert.deepEqual((await listSources({ codex }, { compressed: true })).map((s) => [s.path, s.kind, s.session_id, s.host]), [[`${fileOf(SID)}.zst`, 'codex', SID, undefined]]);
  });

  // An indexed rollout whose plain file Codex has replaced by a .zst: what was indexed goes only once the .zst was read.
  describe('indexed plain, then compressed', () => {
    const text = rollout(SID, 'marmot scheduler');
    let before;
    beforeEach(async () => {
      await writeFile(fileOf(SID), text);
      await idx.tick();
      before = held();
      assert.ok(before.chunks.length >= 3 && before.vectors > 0);
    });

    test('on a Node with no zstd: chunks and vectors stay, and are handed over once it can be read', async () => {
      await compress(fileOf(SID), text);
      await withDecompress(undefined, async () => { await idx.tick(); await idx.tick(); });
      assert.deepEqual(held(), before);
      assert.deepEqual(paths(), [fileOf(SID)]);
      await idx.tick();
      assert.deepEqual(held(), before);
      assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
    });

    test('to a .zst that cannot be read yet: they stay, and nothing is embedded again once it can', { skip: noModes }, async () => {
      await compress(fileOf(SID), text);
      await chmod(`${fileOf(SID)}.zst`, 0o000);
      await idx.tick(); await idx.tick();
      assert.deepEqual(held(), before);
      assert.equal(idx.state.lastError, null);
      assert.equal(logs.length, 1, 'said once');
      await chmod(`${fileOf(SID)}.zst`, 0o600);
      await idx.tick();
      assert.deepEqual(held(), before);
      assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
    });

    test('to a damaged .zst: they stay until it is repaired, or gone', async () => {
      await compress(fileOf(SID), text);
      await writeFile(`${fileOf(SID)}.zst`, pack(text).subarray(0, 40));
      await idx.tick(); await idx.tick();
      assert.deepEqual(held(), before);
      assert.deepEqual(paths(), [fileOf(SID)]);
      await writeFile(`${fileOf(SID)}.zst`, pack(text));
      await idx.tick();
      assert.deepEqual(held(), before);
      assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
      await rm(`${fileOf(SID)}.zst`);
      await idx.tick();
      assert.deepEqual(chunks(), [], 'a deleted session is still forgotten');
    });

    test('to a .zst older than the days this host indexes: they stay', async () => {
      await compress(fileOf(SID), text);
      await utimes(`${fileOf(SID)}.zst`, new Date('2020-01-01'), new Date('2020-01-01'));
      idx.days = 7;
      await idx.tick(); await idx.tick();
      assert.deepEqual(held(), before);
    });

    test('a search made while both copies are in the index shows the session once', async () => {
      await compress(fileOf(SID), text);
      const add = store.addChunks.bind(store), found = [];
      store.addChunks = (rows) => { const n = add(rows); found.push({ paths: paths(), answer: search(store, null, { query: 'marmot scheduler', mode: 'keyword' }) }); return n; };
      await idx.tick();
      delete store.addChunks;
      assert.equal(found.length, 1);
      assert.deepEqual(found[0].paths, [fileOf(SID), `${fileOf(SID)}.zst`]);
      const hits = (await found[0].answer).results;
      assert.equal(new Set(hits.map((h) => h.hash)).size, hits.length);
      assert.ok(hits.length > 0 && hits.every((h) => h.sessionId === SID && h.copies === undefined));
      assert.deepEqual(held(), before);
    });

    test('while memory is short: the .zst is not taken for damaged, and is read next pass', async () => {
      await compress(fileOf(SID), text);
      for (const code of ['ZSTD_error_memory_allocation', 'Z_MEM_ERROR']) {
        await withDecompress(() => new Transform({ transform(c, enc, cb) { cb(Object.assign(new Error('Allocation error'), { code })); } }), () => idx.tick());
        assert.deepEqual(held(), before);
      }
      await withDecompress(() => { throw Object.assign(new Error('Initialization failed'), { code: 'ERR_ZLIB_INITIALIZATION_FAILED' }); }, () => idx.tick());
      assert.equal(idx.state.lastError, null);
      await idx.tick();
      assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
      assert.deepEqual(held(), before);
    });
  });

  test('an unpacked plain file that cannot be read leaves the compressed copy\'s chunks, and the pass goes on', { skip: noModes }, async () => {
    const text = rollout(SID, 'marmot scheduler');
    await writeFile(`${fileOf(SID)}.zst`, pack(text));
    await idx.tick();
    const before = held();
    await writeFile(fileOf(SID), text);
    await chmod(fileOf(SID), 0o000);
    await idx.tick(); await idx.tick();
    assert.deepEqual(held(), before);
    assert.deepEqual(paths(), [`${fileOf(SID)}.zst`]);
    assert.equal(idx.state.lastError, null);
    assert.equal(logs.length, 1, 'said once');
    await chmod(fileOf(SID), 0o600);
    await idx.tick();
    assert.deepEqual(held(), before);
    assert.deepEqual(paths(), [fileOf(SID)]);
  });
});
