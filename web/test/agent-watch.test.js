// The board follows a change of state within about a second (core/agent-watch.js): the registry and report watches,
// what counts as a change, the throttle, and cache.kick, the early refresh they drive.
import './isolate-cache.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-watch-'));
process.env.DROVER_STATE = path.join(tmp, 'state');

const { start, rowSignature, reportSignature } = await import('../core/agent-watch.js');
const { watchRegistry } = await import('../core/claude.js');
const { watchReports, writeReport, releaseReport } = await import('../core/agent-reports.js');
const cache = await import('../core/cache.js');

/** Wait until check() is truthy (real fs.watch events), at most ms. */
async function until(check, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = check(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); }
  return check();
}

/**
 * Write a file until the watch has seen it (check), at most `tries` times: a watch just started on macOS can miss the
 * first write under load (the daemon's 15 s pass is the backstop for that); the next change is what it must deliver.
 */
async function writeUntil(file, content, check, { tries = 6, ms = 1500 } = {}) {
  for (let i = 0; i < tries; i++) {
    await writeFile(file, content);
    const v = await until(check, ms);
    if (v) return v;
  }
  return check();
}

/** A fake clock and timers, and fake watchers whose callbacks the test calls. */
function harness({ throttleMs = 1000 } = {}) {
  let t = 10_000;
  const timers = [];
  const h = { changes: [], rows: [], reports: [], emitRow: null, emitReport: null, stopped: 0 };
  h.stop = start({
    throttleMs,
    onChange: (why) => h.changes.push({ at: t, why }),
    onRow: (row) => h.rows.push(row),
    onReport: (r) => h.reports.push(r),
    watchRegistry: (fn) => { h.emitRow = fn; return () => { h.stopped++; }; },
    watchReports: (fn) => { h.emitReport = fn; return () => { h.stopped++; }; },
    now: () => t,
    setTimer: (fn, ms) => { const x = { at: t + ms, fn, done: false }; timers.push(x); return x; },
    clearTimer: (x) => { x.done = true; },
  });
  h.advance = (ms) => {
    const end = t + ms;
    for (;;) {
      const next = timers.filter((x) => !x.done && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      t = next.at; next.done = true; next.fn();
    }
    t = end;
  };
  h.pending = () => timers.filter((x) => !x.done).length;
  return h;
}

describe('what counts as a change (pure)', () => {
  test('a registry row: its status (dead once its process is gone) and what it waits for', () => {
    assert.equal(rowSignature({ status: 'busy' }), 'busy|');
    assert.equal(rowSignature({ status: 'waiting', waitingFor: 'permission prompt' }), 'waiting|permission prompt');
    assert.equal(rowSignature({ status: 'idle', alive: false }), 'dead|');
  });
  test('a report: its state word, or gone', () => {
    assert.equal(reportSignature({ state: 'working', event: 'tool' }), 'working');
    assert.equal(reportSignature(null), 'gone');
  });
});

describe('agent-watch start', () => {
  test('a first status is a change; the same status again is not; a new one after the throttle fires at once', () => {
    const h = harness();
    h.emitRow({ sessionId: 's1', status: 'busy' });
    assert.equal(h.changes.length, 1, 'leading edge');
    h.emitRow({ sessionId: 's1', status: 'busy' });
    h.advance(5000);
    assert.equal(h.changes.length, 1, 'the same status is not a change');
    h.emitRow({ sessionId: 's1', status: 'waiting', waitingFor: 'permission prompt' });
    assert.equal(h.changes.length, 2);
    assert.match(h.changes[1].why, /registry s1 waiting\|permission prompt/);
    assert.equal(h.rows.length, 3, 'every row reaches onRow, changed or not');
  });

  test('a burst inside the throttle is one trailing refresh, with the last reason', () => {
    const h = harness({ throttleMs: 1000 });
    h.emitRow({ sessionId: 's1', status: 'busy' });          // fires at once
    h.advance(100);
    h.emitRow({ sessionId: 's1', status: 'waiting' });
    h.emitRow({ sessionId: 's2', status: 'busy' });
    h.emitReport({ name: 's3', report: { state: 'blocked' } });
    assert.equal(h.changes.length, 1, 'nothing more inside the second');
    assert.equal(h.pending(), 1, 'one trailing timer, not one per change');
    h.advance(900);
    assert.equal(h.changes.length, 2, 'the trailing refresh');
    assert.equal(h.changes[1].at - h.changes[0].at, 1000);
    assert.match(h.changes[1].why, /report s3 blocked/);
  });

  test('a report rewritten with the same state is no change; a new state or its removal is', () => {
    const h = harness();
    h.emitReport({ name: 's1', report: { state: 'working', event: 'tool' } });
    h.advance(2000);
    h.emitReport({ name: 's1', report: { state: 'working', event: 'tool' } });
    h.emitReport({ name: 's1', report: { state: 'working', event: 'post' } });
    h.advance(2000);
    assert.equal(h.changes.length, 1, 'a tool call after a tool call changes nothing on the board');
    h.emitReport({ name: 's1', report: { state: 'blocked', event: 'permission' } });
    h.advance(2000);
    h.emitReport({ name: 's1', report: null });
    assert.equal(h.changes.length, 3);
    assert.equal(h.reports.length, 5, 'every report reaches onReport');
  });

  test('stop() ends both watches and a pending refresh', () => {
    const h = harness();
    h.emitRow({ sessionId: 's1', status: 'busy' });
    h.emitRow({ sessionId: 's1', status: 'idle' });
    assert.equal(h.pending(), 1);
    h.stop();
    assert.equal(h.stopped, 2);
    h.advance(5000);
    assert.equal(h.changes.length, 1, 'the pending refresh did not run after stop');
  });

  test('onChange is required', () => {
    assert.throws(() => start({ watchRegistry: () => () => {}, watchReports: () => () => {} }), /onChange/);
  });
});

describe('the watchers on a real directory', () => {
  test('watchRegistry: a status change, what it waits for, and a removed pid file as the session ending', async () => {
    const dir = path.join(tmp, 'sessions');
    await mkdir(dir, { recursive: true });
    const rows = [];
    const stop = watchRegistry((row) => rows.push(row), { dir });
    try {
      const file = path.join(dir, `${process.pid}.json`);
      const base = { pid: process.pid, sessionId: 'sess-watch-1', cwd: tmp, name: 'w1', tmux: 'e2e:@1.%1' };
      assert.ok(await writeUntil(file, JSON.stringify({ ...base, status: 'busy', statusUpdatedAt: 1 }), () => rows.find((r) => r.status === 'busy')), 'busy seen');
      const w = await writeUntil(file, JSON.stringify({ ...base, status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: 2 }), () => rows.find((r) => r.status === 'waiting'));
      assert.ok(w, 'waiting seen');
      assert.equal(w.waitingFor, 'permission prompt');
      assert.equal(w.alive, true);
      assert.equal(w.tmux, 'e2e:@1.%1');
      await rm(file);
      const d = await until(() => rows.find((r) => r.status === 'dead'));
      assert.ok(d, 'a removed pid file is the session ending');
      assert.equal(d.sessionId, 'sess-watch-1');
      assert.equal(d.alive, false);
      // A file that is not a pid file is not a session.
      await writeFile(path.join(dir, 'notes.txt'), 'x');
      await new Promise((r) => setTimeout(r, 250));
      assert.ok(rows.every((r) => r.sessionId === 'sess-watch-1'));
    } finally { stop(); }
  });

  test('watchRegistry on a directory that does not exist stops nothing and throws nothing', () => {
    const stop = watchRegistry(() => {}, { dir: path.join(tmp, 'no-such-dir') });
    assert.equal(typeof stop, 'function');
    stop();
  });

  test('watchReports: a report filed, its state changed, and released; a writer\'s temp file is not one', async () => {
    const got = [];
    const stop = watchReports((r) => got.push(r));
    try {
      await writeReport({ session: 'sess-rep-1', state: 'working', event: 'tool', message: 'Bash' });
      assert.ok(await until(() => got.find((r) => r.name === 'sess-rep-1' && r.report?.state === 'working')), 'working seen');
      await writeReport({ session: 'sess-rep-1', state: 'blocked', event: 'permission', message: 'Bash' });
      const b = await until(() => got.find((r) => r.report?.state === 'blocked'));
      assert.ok(b);
      assert.equal(b.report.session, 'sess-rep-1');
      assert.equal(b.report.event, 'permission');
      await releaseReport({ session: 'sess-rep-1' });
      assert.ok(await until(() => got.find((r) => r.name === 'sess-rep-1' && r.report === null)), 'release seen as gone');
      assert.ok(got.every((r) => !r.name.startsWith('.')), 'no temp file reached the listener');
    } finally { stop(); }
  });
});

describe('cache.kick', () => {
  test('runs a warm key now and its listeners hear it; a key nothing warms is left alone', async () => {
    let loads = 0;
    const heard = [];
    const key = cache.keyFor('test.kick', { n: 1 });
    const off = cache.warm(key, async () => ++loads, { every: 3600_000, onValue: (v) => heard.push(v), persist: false });
    try {
      await until(() => heard.length === 1);
      assert.deepEqual(heard, [1], 'the first tick');
      await cache.kick(key);
      assert.deepEqual(heard, [1, 2], 'a kick is a load its listeners hear');
      assert.equal(cache.kick(cache.keyFor('test.never-warmed', {})), null);
    } finally { off(); }
  });

  test('a kick does not join a load that started before it: the newer value is the one heard and kept', async () => {
    let n = 0;
    let releaseFirst;
    const heard = [];
    const key = cache.keyFor('test.kick', { n: 2 });
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const off = cache.warm(key, async () => { const k = ++n; if (k === 1) await firstGate; return `v${k}`; }, { every: 3600_000, onValue: (v) => heard.push(v), persist: false });
    try {
      // The first tick is still loading (it read before the change); the kick starts its own load.
      const kicked = cache.kick(key);
      await kicked;
      releaseFirst();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(heard, ['v2'], 'only the kick\'s value is heard: the older load answered no listener');
      assert.equal(cache.peek(key)?.value, 'v2');
    } finally { off(); }
  });
});
