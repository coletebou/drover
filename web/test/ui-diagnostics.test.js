// Settings diagnostics (ui/diagnostics.js): daemon.perf and stream health as lines; every field may be missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { perfLines, connectionLines } from '../ui/diagnostics.js';

test('perf: loop line, recent stalls newest first, slowest ops by p99', () => {
  const p = perfLines({ since: 's', loop: { p50: 1.2, p99: 14, max: 250, stalls: [{ ms: 120, at: 'a', during: 'sessions.list' }, { ms: 250, at: 'b' }] }, ops: [{ op: 'fast', p50: 1, p99: 2, max: 3, n: 9 }, { op: 'slow', p50: 40, p99: 900, max: 2000, n: 4 }] }, { slowest: 1 });
  assert.equal(p.loop, 'event loop p50 1.2 ms · p99 14 ms · max 250 ms');
  assert.deepEqual(p.stalls, ['250 ms at b', '120 ms at a during sessions.list']);
  assert.equal(p.slow.length, 1); assert.equal(p.slow[0].op, 'slow');
  assert.equal(p.slow[0].text, 'slow: p50 40 ms · p99 900 ms · max 2000 ms · 4 calls');
});
test('missing pieces are tolerated', () => {
  assert.equal(perfLines(null), null); assert.equal(perfLines('x'), null);
  assert.deepEqual(perfLines({}), { loop: null, stalls: [], slow: [], since: null });
  assert.equal(perfLines({ loop: { p99: null } }).loop, 'event loop p50 ? · p99 ? · max ?');
});
test('connection lines', () => {
  const now = 100_000;
  assert.deepEqual(connectionLines({ stream: { state: 'open', lastEventAt: 96_000 }, health: { failing: false, lastOkAt: 99_000 }, now }), ['event stream open, last event 4 s ago', 'requests working, last answer 1 s ago']);
  assert.deepEqual(connectionLines({ stream: { state: 'reconnecting', error: 'no ping for 45 s', attempt: 3 }, health: { failing: true, lastError: 'the daemon did not answer in 20 s', lastFailAt: 90_000 }, now }), ['event stream reconnecting (no ping for 45 s), attempt 3', 'requests failing: the daemon did not answer in 20 s (10 s ago)']);
  assert.deepEqual(connectionLines({ now }), ['event stream not opened']);
});
