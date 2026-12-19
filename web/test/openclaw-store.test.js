// Reading an OpenClaw store must leave a stopped state dir as it found it (core/openclaw-store.js). 2026-12-19: an
// upgrade archived /root/.openclaw with the gateway stopped and its byte-for-byte compare failed on the -shm files
// that the indexer's read-only opens had just rewritten.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, readdir, stat, utimes, readFile, chmod } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { openStoreReadOnly, isColdStore, OpenclawStoreBusy } = await import('../core/openclaw-store.js');
const oc = await import('../core/search/openclaw-source.js');

const HAVE_FLOCK = spawnSync('flock', ['--version']).status === 0;
let dir, fakeBin;
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'drover-ocstore-'));
  fakeBin = path.join(dir, 'bin');
  await mkdir(fakeBin);
});
after(() => rm(dir, { recursive: true, force: true }));

let n = 0;
/** A WAL store with one window of one event; closed unless `live` (then the writer stays open, as a running gateway's does). */
async function makeStore({ live = false } = {}) {
  const root = path.join(dir, `state-${++n}`);
  const file = path.join(root, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
  await mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`pragma journal_mode=wal;
    create table session_nodes (session_key text primary key, created_via text, label text);
    create table session_windows (session_id text primary key, session_key text, created_at integer, display_name text);
    create table transcript_events (session_id text, seq integer, event_json text, created_at integer, event_zstd blob, primary key (session_id, seq));
    insert into session_windows values ('s1', 'k1', 1, 'one');
    insert into transcript_events values ('s1', 1, '{"type":"message"}', 1, null);`);
  if (live) return { file, root, writer: db };
  db.close();
  return { file, root, writer: null };
}
const listing = (root) => readdir(path.join(root, 'agents', 'main', 'agent')).then((names) => names.sort());

/** A stand-in flock: records its arguments, exits with `status`. */
async function fakeFlock(status) {
  const log = path.join(dir, `flock-${++n}.log`);
  await writeFile(path.join(fakeBin, 'flock'), `#!/bin/sh\necho "$@" >> '${log}'\nexit ${status}\n`);
  await chmod(path.join(fakeBin, 'flock'), 0o755);
  const lock = path.join(dir, `lock-${n}`);
  await writeFile(lock, '');
  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, DROVER_OPENCLAW_LOCK: lock };
  return { env, lock, calls: () => readFile(log, 'utf8').then((t) => t.trim().split('\n'), () => []) };
}

describe('a cold store (no sidecars: nothing has it open)', () => {
  test('is read without creating -wal or -shm, where a plain read-only open creates both', async () => {
    const control = await makeStore();
    const plain = new DatabaseSync(control.file, { readOnly: true });
    plain.prepare('select 1').get();
    plain.close();
    assert.deepEqual(await listing(control.root), ['openclaw-agent.sqlite', 'openclaw-agent.sqlite-shm', 'openclaw-agent.sqlite-wal']);

    const { file, root } = await makeStore();
    assert.equal(isColdStore(file), true);
    const before = await stat(file);
    const db = await openStoreReadOnly(file);
    assert.equal(db.prepare('select count(*) as n from transcript_events').get().n, 1);
    db.close();
    assert.deepEqual(await listing(root), ['openclaw-agent.sqlite']);
    assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
    assert.equal((await oc.listWindows({ file, agent: 'main' }, { label: 'x' })).length, 1);
    assert.deepEqual(await listing(root), ['openclaw-agent.sqlite']);
  });

  test('cannot be written through the immutable connection', async () => {
    const { file } = await makeStore();
    const db = await openStoreReadOnly(file);
    assert.throws(() => db.exec('delete from transcript_events'), /readonly/i);
    db.close();
  });
});

describe('a store a running gateway has open', () => {
  test('is never opened immutable: events still in the WAL are read', async () => {
    const { file, writer } = await makeStore({ live: true });
    try {
      writer.exec('pragma wal_autocheckpoint=0');
      writer.exec(`insert into transcript_events values ('s1', 2, '{"type":"message"}', 2, null)`);
      assert.equal(isColdStore(file), false);
      const db = await openStoreReadOnly(file);
      // The second event exists only in the -wal: an immutable open would not see it.
      assert.equal(db.prepare('select count(*) as n from transcript_events').get().n, 2);
      db.close();
    } finally { writer.close(); }
  });
});

describe('the maintenance lock (DROVER_OPENCLAW_LOCK)', () => {
  test('held elsewhere: the store is not opened at all, and its files do not move', async () => {
    const { file, root, writer } = await makeStore({ live: true });
    try {
      const old = new Date('2026-12-19T00:00:00Z');
      for (const f of ['', '-wal', '-shm']) await utimes(`${file}${f}`, old, old);
      const flock = await fakeFlock(75);
      await assert.rejects(openStoreReadOnly(file, { env: flock.env }), (e) => e instanceof OpenclawStoreBusy && e.code === 'LOCKED');
      await assert.rejects(oc.listWindows({ file, agent: 'main' }, { label: 'x', env: flock.env }), /locked for maintenance/);
      const gen = oc.readWindow(file, 's1', 0, { env: flock.env });
      await assert.rejects(gen.next(), /locked for maintenance/);
      for (const f of ['', '-wal', '-shm']) assert.equal((await stat(`${file}${f}`)).mtimeMs, old.getTime(), `${f || 'db'} untouched`);
      assert.deepEqual(await listing(root), ['openclaw-agent.sqlite', 'openclaw-agent.sqlite-shm', 'openclaw-agent.sqlite-wal']);
      // Control: the same call with the lock free opens and reads.
      const free = await fakeFlock(0);
      assert.equal((await oc.listWindows({ file, agent: 'main' }, { label: 'x', env: free.env })).length, 1);
    } finally { writer.close(); }
  });

  test('is taken shared and without waiting, before the store opens, for every read', async () => {
    const { file } = await makeStore();
    const flock = await fakeFlock(0);
    const db = await openStoreReadOnly(file, { env: flock.env });
    db.close();
    assert.deepEqual(await flock.calls(), ['--shared --nonblock --conflict-exit-code 75 3']);
  });

  test('a flock that fails for another reason, or is missing, fails the read rather than skip the guard', async () => {
    const { file } = await makeStore();
    const broken = await fakeFlock(1);
    await assert.rejects(openStoreReadOnly(file, { env: broken.env }), (e) => e instanceof OpenclawStoreBusy && e.code === 'UNAVAILABLE');
    const none = { ...process.env, PATH: path.join(dir, 'nowhere'), DROVER_OPENCLAW_LOCK: broken.lock };
    await assert.rejects(openStoreReadOnly(file, { env: none }), (e) => e.code === 'UNAVAILABLE');
  });

  test('a lock path nobody created is a lock nobody holds; an unset one asks nothing', async () => {
    const { file } = await makeStore();
    const flock = await fakeFlock(75);
    const missing = { ...flock.env, DROVER_OPENCLAW_LOCK: path.join(dir, 'never-created') };
    (await openStoreReadOnly(file, { env: missing })).close();
    const unset = { ...flock.env }; delete unset.DROVER_OPENCLAW_LOCK;
    (await openStoreReadOnly(file, { env: unset })).close();
    assert.deepEqual(await flock.calls(), []);
  });

  test('the legacy APXW_ spelling still names it', async () => {
    const { file } = await makeStore();
    const flock = await fakeFlock(75);
    const env = { ...flock.env, APXW_OPENCLAW_LOCK: flock.lock }; delete env.DROVER_OPENCLAW_LOCK;
    await assert.rejects(openStoreReadOnly(file, { env }), /locked for maintenance/);
  });

  // The real flock(1) is what a stand-in cannot show: held exclusive refuses the read, and the read holds it shared exactly from open to close.
  test('with the real flock(1): refused under an exclusive holder, shared while open, released on close', { skip: !HAVE_FLOCK && 'flock(1) not installed' }, async () => {
    const { file } = await makeStore();
    const lock = path.join(dir, 'real-lock');
    await mkdir(lock);
    const env = { ...process.env, DROVER_OPENCLAW_LOCK: lock };
    const exclusiveBusy = () => spawnSync('flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', lock, 'true']).status === 75;
    // util-linux flock runs its command as a child and waits, so killing flock would leave the command holding the lock:
    // lock an inherited descriptor and exec the sleeper, so the process killed is the one that holds it.
    const holder = spawn('sh', ['-c', 'exec 3<"$0"; flock --exclusive 3 && exec sleep 30', lock]);
    try {
      for (let i = 0; i < 100 && !exclusiveBusy(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(exclusiveBusy(), true);
      await assert.rejects(openStoreReadOnly(file, { env }), (e) => e.code === 'LOCKED');
    } finally { holder.kill('SIGKILL'); await new Promise((r) => holder.once('close', r)); }
    assert.equal(exclusiveBusy(), false);
    const db = await openStoreReadOnly(file, { env });
    assert.equal(exclusiveBusy(), true, 'a transaction cannot start under a read in flight');
    db.close();
    assert.equal(exclusiveBusy(), false, 'released on close');
    // Readers do not wait on each other.
    const [a, b] = await Promise.all([openStoreReadOnly(file, { env }), openStoreReadOnly(file, { env })]);
    a.close(); b.close();
    assert.equal(exclusiveBusy(), false);
  });
});
