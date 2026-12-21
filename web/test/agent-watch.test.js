// The board follows a change of state within about a second (core/agent-watch.js): the registry and report watches,
// what counts as a change, the throttle, a deaf watch started again, and cache.kick / cache.renew, the early refresh
// they drive (one load running and one waiting per key).
import './isolate-cache.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, rename } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-watch-'));
process.env.DROVER_STATE = path.join(tmp, 'state');

const { start, rowSignature, reportSignature } = await import('../core/agent-watch.js');
const { watchRegistry } = await import('../core/claude.js');
const { watchReports, writeReport, releaseReport } = await import('../core/agent-reports.js');
const { watchDir } = await import('../core/dir-watch.js');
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

/**
 * A fake clock and timers, and fake watchers whose callbacks the test calls. armed: { registry, reports }, what each
 * fake watch's armed() answers (a function of how many times it was started), or no armed() at all when not given.
 */
function harness({ throttleMs = 1000, armed = null, rearmMs = 0 } = {}) {
  let t = 10_000;
  const timers = [];
  const h = { changes: [], rows: [], reports: [], emitRow: null, emitReport: null, stopped: 0, started: { registry: 0, reports: 0 }, every: null };
  const fake = (kind, set) => (fn) => {
    set(fn);
    const n = ++h.started[kind];
    const stop = () => { h.stopped++; };
    if (armed?.[kind]) stop.armed = () => armed[kind](n);
    return stop;
  };
  h.stop = start({
    throttleMs, rearmMs,
    onChange: (why) => h.changes.push({ at: t, why }),
    onRow: (row) => h.rows.push(row),
    onReport: (r) => h.reports.push(r),
    watchRegistry: fake('registry', (fn) => { h.emitRow = fn; }),
    watchReports: fake('reports', (fn) => { h.emitReport = fn; }),
    now: () => t,
    setTimer: (fn, ms) => { const x = { at: t + ms, fn, done: false }; timers.push(x); return x; },
    clearTimer: (x) => { x.done = true; },
    setEvery: (fn, ms) => { h.every = { fn, ms, cleared: false }; return h.every; },
    clearEvery: (x) => { x.cleared = true; },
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

  test('rearm starts again only a watch that hears nothing, and it forgets what that watch had seen', () => {
    // The registry watch is deaf until its second start (its folder appeared); the reports watch always hears.
    const h = harness({ armed: { registry: (n) => n >= 2, reports: () => true } });
    h.emitReport({ name: 's1', report: { state: 'working' } });
    h.advance(2000);
    assert.equal(h.changes.length, 1);
    assert.equal(h.stop.rearm(), 2, 'both hear now');
    assert.deepEqual(h.started, { registry: 2, reports: 1 }, 'only the deaf one was started again');
    assert.equal(h.stopped, 1, 'the deaf one was stopped before it was started again');
    assert.equal(h.stop.rearm(), 2);
    assert.deepEqual(h.started, { registry: 2, reports: 1 }, 'a watch that hears is left alone');
    // A watch started again forgets its signatures: its first event after that counts (what it missed is on the
    // board from the pass, and may be what this event undoes).
    const g = harness({ armed: { registry: (n) => n !== 1, reports: () => true } });
    g.emitRow({ sessionId: 's1', status: 'busy' });
    g.advance(2000);
    g.stop.rearm();
    g.emitRow({ sessionId: 's1', status: 'busy' });
    assert.equal(g.changes.length, 2, 'the same status after a restart is a change');
  });

  test('rearm runs on its period, and stop() ends that too; a watch that cannot say is taken as hearing', () => {
    const h = harness({ rearmMs: 15_000, armed: { registry: (n) => n >= 3, reports: () => true } });
    assert.equal(h.every?.ms, 15_000);
    h.every.fn();
    h.every.fn();
    assert.equal(h.started.registry, 3, 'started again on each period until it hears');
    h.stop();
    assert.equal(h.every.cleared, true);
    assert.equal(h.stop.rearm(), 0, 'nothing is started after stop()');
    assert.equal(h.started.registry, 3);
    const quiet = harness();   // fakes without armed()
    assert.equal(quiet.stop.rearm(), 2);
    assert.deepEqual(quiet.started, { registry: 1, reports: 1 });
    assert.equal(quiet.every, null, 'rearmMs 0: no period');
  });
});

/** A stand-in for fs.watch: its events are sent by hand (send), its errors emitted on w; closed once closed. */
function fakeWatch() {
  let cb;
  const w = Object.assign(new EventEmitter(), { closed: false, close: () => { w.closed = true; } });
  return { watch: (_dir, _opts, fn) => { cb = fn; return w; }, w, send: (type, file) => cb(type, file) };
}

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

  test('watchRegistry on a directory that does not exist stops nothing, throws nothing and says it hears nothing', () => {
    const stop = watchRegistry(() => {}, { dir: path.join(tmp, 'no-such-dir') });
    assert.equal(typeof stop, 'function');
    assert.equal(stop.armed(), false);
    stop();
  });

  test('watchDir: armed while its folder is there; not once it is removed, or stopped', async () => {
    const dir = path.join(tmp, 'armed-1');
    await mkdir(dir, { recursive: true });
    const seen = [];
    const stop = watchDir(dir, (f) => seen.push(f), { accept: (f) => f.endsWith('.json') });
    try {
      assert.equal(stop.armed(), true);
      assert.ok(await writeUntil(path.join(dir, 'a.json'), '{}', () => seen.includes('a.json')), 'a file is heard');
      await writeFile(path.join(dir, 'b.txt'), 'x');
      await new Promise((r) => setTimeout(r, 250));
      assert.ok(!seen.includes('b.txt'), 'accept() filters');
      await rm(dir, { recursive: true });
      assert.equal(stop.armed(), false, 'its folder is gone');
    } finally { stop(); }
    const dir2 = path.join(tmp, 'armed-2');
    await mkdir(dir2, { recursive: true });
    const stop2 = watchDir(dir2, () => {});
    stop2();
    assert.equal(stop2.armed(), false, 'stopped');
    const moved = path.join(tmp, 'armed-3');
    await mkdir(moved, { recursive: true });
    const stop3 = watchDir(moved, () => {});
    try {
      await rename(moved, path.join(tmp, 'armed-3-old'));
      await mkdir(moved);
      assert.equal(stop3.armed(), false, 'its folder was replaced by another one of the same name');
    } finally { stop3(); }
  });

  test('watchDir: a folder removed and made again is not the one watched; a watcher error, or the folder named in its own event, ends the watch', async () => {
    const dir = path.join(tmp, 'armed-4');
    await mkdir(dir, { recursive: true });
    const stop = watchDir(dir, () => {});
    try {
      await rm(dir, { recursive: true });
      await mkdir(dir);   // ext4 can hand the freed inode number straight back: the device, inode and birth time say
      assert.equal(stop.armed(), false, 'removed and made again');
    } finally { stop(); }
    const dir5 = path.join(tmp, 'armed-5');
    await mkdir(dir5, { recursive: true });
    const a = fakeWatch();
    const seen = [];
    const s5 = watchDir(dir5, (f) => seen.push(f), { watch: a.watch, coalesceMs: 0 });
    a.send('rename', 'armed-5');   // a file in it with the folder's own name: the folder is still the same one
    assert.equal(s5.armed(), true);
    a.w.emit('error', new Error('EMFILE'));
    assert.equal(s5.armed(), false, 'a watcher error');
    assert.equal(a.w.closed, true, 'and the watcher is closed');
    const b = fakeWatch();
    const s6 = watchDir(dir5, () => {}, { watch: b.watch });
    await rename(dir5, path.join(tmp, 'armed-5-old'));
    b.send('rename', 'armed-5');   // Linux: the last event of a watch on a folder moved or removed names it
    assert.equal(s6.armed(), false);
    assert.equal(b.w.closed, true);
    s5(); s6();
  });

  test('watchDir: the folder\'s birth time counts only where the system keeps one; with it, an inode handed out again is another folder', async () => {
    const dir = path.join(tmp, 'armed-birth');
    await mkdir(dir, { recursive: true });
    // A stand-in stat: what each kind of system reports for the folder, look after look.
    const looks = (...sts) => { let i = 0; return () => sts[Math.min(i++, sts.length - 1)]; };
    const st = (over) => ({ dev: 7, ino: 42, birthtimeMs: 1000, ctimeMs: 5000, ...over });
    const watching = (stat) => watchDir(dir, () => {}, { watch: fakeWatch().watch, stat });
    // Linux without statx reports the change time as the birth time: it moves with every file added, and the folder
    // must not look replaced at each look (the watch would start again and read everything every period).
    const noStatx = watching(looks(st({ birthtimeMs: 5000, ctimeMs: 5000 }), st({ birthtimeMs: 6000, ctimeMs: 6000 }), st({ birthtimeMs: 7000, ctimeMs: 7000 })));
    assert.equal(noStatx.armed(), true); assert.equal(noStatx.armed(), true);
    // A file system with no birth time reports 0.
    const none = watching(looks(st({ birthtimeMs: 0 }), st({ birthtimeMs: 0, ctimeMs: 9000 })));
    assert.equal(none.armed(), true);
    // Where the birth time is kept (APFS, ext4 with statx): the same device and inode with another birth time is a
    // folder removed and made again, which ext4 can give the freed inode number.
    const kept = watching(looks(st({}), st({ ctimeMs: 8000 }), st({ birthtimeMs: 9000, ctimeMs: 9000 })));
    assert.equal(kept.armed(), true, 'a file added: the change time moved, the birth time did not');
    assert.equal(kept.armed(), false, 'the inode came back for a new folder');
    const moved = watching(looks(st({}), st({ ino: 43 })));
    assert.equal(moved.armed(), false, 'another inode');
    // A folder just made has its birth and change times equal: its birth time counts from the first look where a file
    // added moved the change time and left the birth time, so the inode coming back for a new folder is still seen.
    const fresh = watching(looks(st({ birthtimeMs: 5000, ctimeMs: 5000 }), st({ birthtimeMs: 5000, ctimeMs: 6000 }), st({ birthtimeMs: 9000, ctimeMs: 9000 })));
    assert.equal(fresh.armed(), true, 'a file added to the new folder');
    assert.equal(fresh.armed(), false, 'the inode came back for another folder');
    // Made again on that inode before any such look: a birth time kept, and not the one it had at the start.
    const swapped = watching(looks(st({ birthtimeMs: 5000, ctimeMs: 5000 }), st({ birthtimeMs: 9000, ctimeMs: 9500 })));
    assert.equal(swapped.armed(), false);
    // Without statx the change time stands in for the birth time at every look: never taken for one.
    const stillNoStatx = watching(looks(st({ birthtimeMs: 5000, ctimeMs: 5000 }), st({ birthtimeMs: 6000, ctimeMs: 6000 })));
    assert.equal(stillNoStatx.armed(), true);
    noStatx(); none(); kept(); moved(); fresh(); swapped(); stillNoStatx();
  });

  test('readFirst: every file already there is read once at the start; a pid file there before the start, removed after, is the session ending', async () => {
    const dir = path.join(tmp, 'sessions-first');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'sess-first-1', status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: 1 }));
    await writeFile(path.join(dir, 'notes.txt'), 'not a pid file');
    // A stand-in watcher that hears nothing by itself (macOS also reports a write made just before a watch started,
    // which would read the file a second time): what is read here is read by the start alone.
    const fw = fakeWatch();
    const rows = [];
    const stop = watchRegistry((row) => rows.push(row), { dir, readFirst: true, watch: fw.watch });
    try {
      const first = await until(() => rows.find((r) => r.sessionId === 'sess-first-1'));
      assert.ok(first, 'read at the start, with no change to it');
      assert.deepEqual([first.status, first.waitingFor], ['waiting', 'permission prompt']);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(rows.length, 1, 'once, and only pid files');
      await rm(path.join(dir, `${process.pid}.json`));
      fw.send('rename', `${process.pid}.json`);
      const d = await until(() => rows.find((r) => r.status === 'dead'));
      assert.equal(d?.sessionId, 'sess-first-1', 'the start told it which session that file was');
    } finally { stop(); }
    // Without readFirst nothing is read until something changes, as before.
    await writeFile(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'sess-first-2', status: 'idle', statusUpdatedAt: 2 }));
    const quiet = [];
    const stop2 = watchRegistry((row) => quiet.push(row), { dir, watch: fakeWatch().watch });
    try { await new Promise((r) => setTimeout(r, 150)); assert.deepEqual(quiet, []); } finally { stop2(); }
  });

  test('a watch whose start throws is a deaf one, started again on the next period; the period never throws', () => {
    let tries = 0, period = null;
    const ok = () => { const s = () => {}; s.armed = () => true; return s; };
    const stop = start({
      onChange: () => {}, rearmMs: 15_000,
      watchRegistry: () => { if (++tries < 3) throw new Error('EACCES: the registry folder'); return ok(); },
      watchReports: ok,
      setEvery: (fn) => { period = fn; return {}; }, clearEvery: () => {},
    });
    try {
      assert.equal(tries, 1, 'the start threw, and start() did not');
      assert.doesNotThrow(() => period());
      assert.equal(tries, 2, 'tried again on the period');
      assert.equal(stop.rearm(), 2, 'and once it starts, it hears');
      assert.equal(tries, 3);
      assert.equal(stop.rearm(), 2);
      assert.equal(tries, 3, 'a watch that hears is left alone');
    } finally { stop(); }
  });

  test('a registry folder made after the start is watched from the next rearm', async () => {
    const dir = path.join(tmp, 'late-sessions');
    const rows = [];
    const stop = start({
      onChange: () => {}, onRow: (row) => rows.push(row), rearmMs: 0,
      watchRegistry: (fn) => watchRegistry(fn, { dir }),
      watchReports: () => { const s = () => {}; s.armed = () => true; return s; },
    });
    try {
      assert.equal(stop.rearm(), 1, 'the registry watch hears nothing yet');
      await mkdir(dir, { recursive: true });
      assert.equal(stop.rearm(), 2, 'started again on its folder');
      const file = path.join(dir, `${process.pid}.json`);
      const row = await writeUntil(file, JSON.stringify({ pid: process.pid, sessionId: 'sess-late-1', status: 'waiting', statusUpdatedAt: 1 }), () => rows.find((r) => r.sessionId === 'sess-late-1'));
      assert.ok(row, 'a change in the late folder reaches onRow');
      assert.equal(row.status, 'waiting');
    } finally { stop(); }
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

  // Changed with the review of 78230c5: a kick used to start a load beside one already running, so on a box where a
  // load outlasts the watch's one-second throttle the kicked loads ran side by side and, each invalidating the last,
  // none was kept until the changes stopped. Now it waits behind the running load, which still counts.
  test('a kick while a load runs waits for it, then loads once: both values are heard in order and the newer is kept', async () => {
    let n = 0;
    let releaseFirst;
    const heard = [];
    const key = cache.keyFor('test.kick', { n: 2 });
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const off = cache.warm(key, async () => { const k = ++n; if (k === 1) await firstGate; return `v${k}`; }, { every: 3600_000, onValue: (v) => heard.push(v), persist: false });
    try {
      // The first tick is still loading (it may have read before the change): the kick queues one load behind it.
      const kicked = cache.kick(key);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(n, 1, 'no second load beside the running one');
      releaseFirst();
      const e = await kicked;
      assert.equal(e?.value, 'v2', 'the kick resolves to the load that started after it');
      assert.deepEqual(heard, ['v1', 'v2'], 'the running load still counts, then the kicked one');
      assert.equal(cache.peek(key)?.value, 'v2');
    } finally { off(); }
  });

  test('a burst of kicks during a slow load costs one more load; a kick during that one queues one more', async () => {
    const gates = [];
    let n = 0;
    const heard = [];
    const key = cache.keyFor('test.kick', { n: 3 });
    const off = cache.warm(key, () => { const k = ++n; return new Promise((r) => gates.push(() => r(`v${k}`))); }, { every: 3600_000, onValue: (v) => heard.push(v), persist: false });
    try {
      await until(() => gates.length === 1);
      const burst = [1, 2, 3, 4, 5].map(() => cache.kick(key));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(n, 1, 'five kicks, still one load running');
      gates[0]();
      await until(() => gates.length === 2);
      assert.equal(n, 2, 'one more load for the whole burst');
      const late = cache.kick(key);   // a change while that one runs: one more behind it
      gates[1]();
      const got = await Promise.all(burst);
      assert.ok(got.every((e) => e?.value === 'v2'), 'every kick of the burst resolves to the same load');
      await until(() => gates.length === 3);
      gates[2]();
      assert.equal((await late)?.value, 'v3');
      assert.equal(n, 3, 'three loads in all: never two at once');
      assert.deepEqual(heard, ['v1', 'v2', 'v3'], 'every load is heard: a stream of changes does not starve the key');
    } finally { off(); }
  });
});

describe('cache.renew', () => {
  test('the queued load uses the newest loader; a running load that was invalidated is not waited for', async () => {
    const key = cache.keyFor('test.renew', { n: 1 });
    let release;
    const slow = cache.renew(key, () => new Promise((r) => { release = () => r('slow'); }), { persistIt: false });
    const a = cache.renew(key, async () => 'a', { persistIt: false });
    const b = cache.renew(key, async () => 'b', { persistIt: false });
    assert.equal(a, b, 'one queued load shared by every renew meanwhile');
    release();
    assert.equal((await slow).value, 'slow');
    assert.equal((await b).value, 'b', 'the newest loader ran');
    assert.equal(cache.peek(key)?.value, 'b');
    // A running load invalidated since will not be stored: renew starts its own at once.
    let releaseOld;
    const old = cache.renew(key, () => new Promise((r) => { releaseOld = () => r('old'); }), { persistIt: false });
    cache.invalidate('test.renew');
    const now = await cache.renew(key, async () => 'now', { persistIt: false });
    assert.equal(now.value, 'now', 'did not wait for the invalidated load');
    releaseOld();
    assert.equal((await old).value, 'old', 'which still answers its own caller');
    assert.equal(cache.peek(key)?.value, 'now', 'and is not stored');
  });

  test('invalidate with keep leaves the kept keys alone: their values stay served and a load of theirs still counts', async () => {
    const kept = cache.keyFor('test.keep', { n: 1 });
    const dropped = cache.keyFor('test.keep', { n: 2 });
    await cache.get(kept, async () => 'k1', { persist: false });
    await cache.get(dropped, async () => 'd1', { persist: false });
    let release;
    const running = cache.renew(kept, () => new Promise((r) => { release = () => r('k2'); }), { persistIt: false });
    assert.equal(cache.invalidate('test.keep', { keep: [kept] }), 1, 'only the other key was dropped');
    assert.equal(cache.peek(kept)?.value, 'k1', 'the kept value is still served');
    assert.equal(cache.peek(dropped), null);
    release();
    await running;
    assert.equal(cache.peek(kept)?.value, 'k2', 'the load that was running when the rest went is stored');
  });

  test('a running load that throws does not strand the one queued behind it', async () => {
    const key = cache.keyFor('test.renew', { n: 2 });
    let fail;
    const running = cache.renew(key, () => new Promise((_, reject) => { fail = () => reject(new Error('ssh went away')); }), { persistIt: false });
    const queued = cache.renew(key, async () => 'after', { persistIt: false });
    fail();
    await assert.rejects(running, /ssh went away/);
    assert.equal((await queued).value, 'after');
    assert.equal(cache.peek(key)?.value, 'after');
    assert.equal(cache.peek(key)?.meta.error, null, 'the stored value carries no error');
  });

  /** p, or a failure after ms: a load stuck for good shows as a failed test, not a hung run. */
  const within = (p, ms, what) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} did not settle in ${ms} ms`)), ms).unref())]);

  test('a load that never settles is taken for stuck: what queued behind it loads, reads stop joining it, and its late value never overwrites a newer one', async () => {
    const was = cache.limits.stuckMs;
    cache.limits.stuckMs = 80;
    try {
      const key = cache.keyFor('test.renew', { n: 3 });
      let lateRelease;
      const hung = cache.renew(key, () => new Promise((r) => { lateRelease = () => r('late'); }), { persistIt: false });
      const t0 = Date.now();
      const queued = cache.renew(key, async () => 'fresh', { persistIt: false });
      assert.equal((await within(queued, 2000, 'the renew queued behind it')).value, 'fresh');
      assert.ok(Date.now() - t0 >= 70, `it waited for the cap first (${Date.now() - t0} ms)`);
      assert.equal(cache.peek(key)?.value, 'fresh');
      lateRelease();
      assert.equal((await hung).value, 'late', 'the stuck load still answers its own caller');
      assert.equal(cache.peek(key)?.value, 'fresh', 'and does not overwrite the newer value');
      // A read (a warm tick, a get) joins a running load until the cap, then starts its own; a stuck load that fails
      // later is its caller's failure only.
      let fail;
      const hung2 = cache.renew(key, () => new Promise((_, reject) => { fail = () => reject(new Error('hung read')); }), { persistIt: false });
      const joined = cache.get(key, async () => 'never used', { fresh: true, persist: false });
      await new Promise((r) => setTimeout(r, 100));
      const own = await within(cache.get(key, async () => 'past the cap', { fresh: true, persist: false }), 2000, 'a read past the cap');
      assert.equal(own.value, 'past the cap');
      fail();
      await assert.rejects(hung2, /hung read/);
      await assert.rejects(joined, /hung read/, 'the read that joined before the cap shares that load');
      assert.equal(cache.peek(key)?.value, 'past the cap');
      assert.equal(cache.peek(key)?.meta.error, null, 'the stuck load\'s failure is not the key\'s');
    } finally { cache.limits.stuckMs = was; }
  });

  test('a renew queued behind a hung load starts its own once it was waited for, even when the clocks disagree that the load is stuck', async () => {
    const was = cache.limits.stuckMs;
    cache.limits.stuckMs = 60;
    try {
      const key = cache.keyFor('test.renew', { n: 5 });
      let release;
      const hung = cache.renew(key, () => new Promise((r) => { release = () => r('late'); }), { persistIt: false });
      const queued = cache.renew(key, async () => 'after', { persistIt: false });
      // Its wait was set for 60 ms; by the time it ends the load no longer counts as stuck, as when a timer fires a
      // little early or the clock steps: the queued load must not join the hung one, which would never answer it.
      cache.limits.stuckMs = 60_000;
      assert.equal((await within(queued, 2000, 'the renew queued behind a hung load')).value, 'after');
      release();
      assert.equal((await hung).value, 'late');
      assert.equal(cache.peek(key)?.value, 'after');
    } finally { cache.limits.stuckMs = was; }
  });

  test('loads of a key that keep hanging do not pile up: each one still hung doubles the wait before the next is taken for stuck', async () => {
    const was = cache.limits.stuckMs;
    cache.limits.stuckMs = 400;   // wide margins: a busy box overshoots its timers
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const key = cache.keyFor('test.renew', { n: 6 });
      const started = [], releases = [];
      const hangs = (name) => () => { started.push(name); return new Promise((r) => releases.push(() => r(name))); };
      const read = (name) => cache.get(key, hangs(name), { fresh: true, persist: false });
      const a = read('a');
      await sleep(500);
      const b = read('b');   // a has run past one cap: b starts, and a is left hung
      await sleep(500);
      const joined = read('c');   // b has run 500 ms: past one cap, not past two (one load is hung)
      assert.deepEqual(started, ['a', 'b'], 'the read joins b');
      await sleep(450);
      const c = read('c2');   // b has run 950 ms, past two caps
      assert.deepEqual(started, ['a', 'b', 'c2']);
      for (const r of releases) r();
      await Promise.all([a, b, joined, c]);
      // Once they ended, one cap again.
      const d = read('d');
      await sleep(500);
      const e = read('e');
      assert.deepEqual(started, ['a', 'b', 'c2', 'd', 'e']);
      for (const r of releases) r();
      await Promise.all([d, e]);
    } finally { cache.limits.stuckMs = was; }
  });

  test('once a load of the key stores a value, the loads left hung before it count no more: the next is taken for stuck after one cap again', async () => {
    const was = cache.limits.stuckMs;
    cache.limits.stuckMs = 400;   // wide margins: a busy box overshoots its timers
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const key = cache.keyFor('test.renew', { n: 7 });
      const started = [], releases = [];
      const hangs = (name) => () => { started.push(name); return new Promise((r) => releases.push(() => r(name))); };
      const read = (name, loader = hangs(name)) => cache.get(key, loader, { fresh: true, persist: false });
      const a = read('a');   // never settles while the test runs
      await sleep(500);
      const b = await read('b', async () => { started.push('b'); return 'b'; });   // a is left hung; b stores at once
      assert.equal(b.value, 'b');
      const c = read('c');
      await sleep(500);
      const d = read('d');   // c has run one cap: with a still counted it would take two, and d would join c
      assert.deepEqual(started, ['a', 'b', 'c', 'd']);
      for (const r of releases) r();
      await Promise.all([a, c, d]);
    } finally { cache.limits.stuckMs = was; }
  });

  test('at most maxHung loads of a key are left hung: past that a read gets the value it holds with an error that says so, or that error, until one ends', async () => {
    const was = { ...cache.limits };
    Object.assign(cache.limits, { stuckMs: 100, maxHung: 2 });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const key = cache.keyFor('test.renew', { n: 8 });
      const started = [], fails = [];
      const hangs = (name) => () => { started.push(name); return new Promise((_, reject) => fails.push(() => reject(new Error(`${name} gave up`)))); };
      const read = (name) => cache.get(key, hangs(name), { fresh: true, persist: false });
      const a = read('a').catch((e) => e);
      await sleep(130);
      const b = read('b').catch((e) => e);   // a left hung (one): the next cap is 200 ms
      await sleep(260);
      const c = read('c').catch((e) => e);   // b left hung (two): the next cap is 400 ms
      await sleep(520);
      await assert.rejects(within(read('d'), 2000, 'a read past the cap'), /2 loads of this key were taken for stuck and have not ended: no other starts until one ends/);
      assert.deepEqual(started, ['a', 'b', 'c'], 'no fourth load while two are hung and the third is stuck');
      // One of them ends (it fails: nothing is stored, so the others still count): the next read starts its own.
      fails[0]();
      await a;
      const e = read('e').catch((x) => x);
      assert.deepEqual(started, ['a', 'b', 'c', 'e']);
      for (const f of fails) f();
      await Promise.all([b, c, e]);
      // A key that holds a value is served it meanwhile, with the error.
      const k2 = cache.keyFor('test.renew', { n: 9 });
      await cache.get(k2, async () => 'held', { fresh: true, persist: false });
      const f2 = [];
      const stuckRead = () => cache.get(k2, () => new Promise((_, reject) => f2.push(() => reject(new Error('gave up')))), { fresh: true, persist: false }).catch((x) => x);
      const p1 = stuckRead(); await sleep(130);
      const p2 = stuckRead(); await sleep(260);
      const p3 = stuckRead(); await sleep(520);
      const served = await within(cache.get(k2, async () => 'never used', { fresh: true, persist: false }), 2000, 'a read past the cap');
      assert.equal(served.value, 'held');
      assert.match(served.meta.error, /no other starts until one ends/);
      for (const f of f2) f();
      await Promise.all([p1, p2, p3]);
    } finally { Object.assign(cache.limits, was); }
  });

  test('loads that hang between loads that store still count for the cap until they end; each store still resets the wait', async () => {
    const was = { ...cache.limits };
    Object.assign(cache.limits, { stuckMs: 200, maxHung: 2 });   // wide margins: a busy box overshoots its timers
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const key = cache.keyFor('test.renew', { n: 10 });
      const started = [], releases = new Map();
      const hangs = (name) => () => { started.push(name); return new Promise((r) => releases.set(name, () => r(name))); };
      const stores = (name) => async () => { started.push(name); return name; };
      const read = (name, loader) => cache.get(key, loader(name), { fresh: true, persist: false });
      const a = read('a', hangs);
      await sleep(260);
      assert.equal((await read('s1', stores)).value, 's1');   // a left hung (one), then s1 stores
      const b = read('b', hangs);
      await sleep(260);   // past one cap, not two: the store reset the wait, though a still hangs
      assert.equal((await within(read('s2', stores), 2000, 'a read past one cap')).value, 's2', 'b was taken for stuck after one cap');   // b left hung (two)
      const c = read('c', hangs);
      await sleep(260);
      // c is stuck too, but a and b have not ended: two are left hung, the cap, whatever stored between them.
      const served = await within(read('d', stores), 2000, 'a read past the cap');
      assert.equal(served.value, 's2');
      assert.match(served.meta.error, /2 loads of this key were taken for stuck and have not ended: no other starts until one ends/);
      assert.deepEqual(started, ['a', 's1', 'b', 's2', 'c'], 'no load started past the cap');
      // One that hung ends at last: its slot is free, and the next read starts its own (c is left hung in its place).
      releases.get('a')();
      assert.equal((await a).value, 'a');
      await sleep(0);   // past the microtasks its end is counted in
      assert.equal((await within(read('e', stores), 2000, 'a read once a slot is free')).value, 'e');
      assert.deepEqual(started, ['a', 's1', 'b', 's2', 'c', 'e']);
      assert.equal(cache.peek(key)?.value, 'e', 'and stores');
      for (const r of releases.values()) r();
      await Promise.all([b, c]);
    } finally { Object.assign(cache.limits, was); }
  });

  test('a load that is slow, not stuck, still lands when it ends before the one started past it', async () => {
    const was = cache.limits.stuckMs;
    cache.limits.stuckMs = 50;
    try {
      const key = cache.keyFor('test.renew', { n: 4 });
      let releaseSlow, releaseNext;
      const slow = cache.renew(key, () => new Promise((r) => { releaseSlow = () => r('slow'); }), { persistIt: false });
      await new Promise((r) => setTimeout(r, 70));
      const next = cache.get(key, () => new Promise((r) => { releaseNext = () => r('next'); }), { fresh: true, persist: false });
      releaseSlow();
      await slow;
      assert.equal(cache.peek(key)?.value, 'slow', 'nothing newer was stored: the slow load lands');
      releaseNext();
      await next;
      assert.equal(cache.peek(key)?.value, 'next', 'then the later one');
    } finally { cache.limits.stuckMs = was; }
  });
});
