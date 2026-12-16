// core/perf.js: op timings, synchronous sections, and what a hold of the event loop is reported with.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as perf from '../core/perf.js';

let hr = 0, logs = [];
beforeEach(() => { perf.reset(); hr = 1000; logs = []; perf._deps.hr = () => hr; perf._deps.now = () => Date.parse('2026-01-01T00:00:10.000Z'); perf._deps.log = (m) => logs.push(m); });

describe('perf', () => {
  test('an op is counted, timed and marked failed; the slowest p99 comes first', async () => {
    await perf.time('fast.op', async () => { hr += 5; });
    await perf.time('slow.op', async () => { hr += 900; });
    await assert.rejects(perf.time('slow.op', async () => { hr += 100; throw new Error('no'); }), /no/);
    const s = perf.snapshot();
    assert.deepEqual(s.ops.map((o) => o.op), ['slow.op', 'fast.op']);
    assert.deepEqual(s.ops[0], { op: 'slow.op', n: 2, errors: 1, p50: 900, p99: 900, max: 900 });
    assert.deepEqual(s.inFlight, {}, 'nothing is left in flight, the failed call included');
  });

  test('the ring keeps the last 256 calls, so old slow calls age out of the percentiles but not of max', () => {
    perf.record('x', 5000);
    for (let i = 0; i < 256; i++) perf.record('x', 10);
    const row = perf.snapshot().ops[0];
    assert.equal(row.n, 257); assert.equal(row.p99, 10); assert.equal(row.max, 5000);
  });

  test('a hold of the loop names the ops in flight and the synchronous section that ran inside it', async () => {
    perf._arm(hr);
    let release;
    const running = perf.time('native.board', () => new Promise((r) => { release = r; }));
    hr += 200; perf._tick();                                      // on time: nothing recorded
    assert.equal(perf.snapshot().loop.stalls.length, 0);
    perf.sync('board.sort', () => { hr += 3000; });               // three seconds of synchronous work
    hr += 200; perf._tick();                                      // the timer fires three seconds late
    const [stall] = perf.snapshot().loop.stalls;
    assert.equal(stall.ms, 3000);
    assert.equal(stall.at, '2026-01-01T00:00:07.000Z', 'stamped with when the hold began');
    assert.deepEqual(stall.during, ['native.board']);
    assert.deepEqual(stall.sync, [{ name: 'board.sort', ms: 3000 }]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[perf\] 2026-01-01T00:00:07\.000Z the event loop was held 3000 ms; sync: board\.sort 3000 ms; in flight: native\.board$/);
    release(); await running;
    assert.deepEqual(perf.snapshot().sections, [{ name: 'board.sort', n: 1, max: 3000, mean: 3000 }]);
  });

  test('a short hold is kept but not logged; sync returns its value and rethrows', () => {
    perf._arm(hr);
    hr += 200 + 700; perf._tick();
    assert.equal(perf.snapshot().loop.stalls[0].ms, 700);
    assert.equal(logs.length, 0);
    assert.equal(perf.sync('a', () => 42), 42);
    assert.throws(() => perf.sync('a', () => { throw new Error('boom'); }), /boom/);
    assert.equal(perf.snapshot().sections[0].n, 2);
  });

  test('start measures the real loop and stop ends it', async () => {
    perf._deps.hr = () => performance.now(); perf._deps.now = () => Date.now();
    const stop = perf.start();
    await new Promise((r) => setTimeout(r, 60));
    const s = perf.snapshot();
    assert.equal(s.loop.measuring, true);
    assert.ok(s.loop.window.p99 >= 0 && s.loop.window.max < 5000);
    stop();
    assert.equal(perf.snapshot().loop.measuring, false);
  });
});
