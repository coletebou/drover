// The panels' loading states: a first load is "Loading…" (with seconds after 3 s), never an empty state, and a failed
// or slow reload never replaces what is on screen. The boot reads run together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadView, bootInParallel } from '../lib/loadstate.js';

const T0 = 1_000_000;

test('a first load is loading, then slow with the elapsed seconds, never empty', () => {
  const at = (ms) => loadView({ hasData: false, inFlight: true, loadedOnce: false, startedAt: T0, now: T0 + ms });
  assert.deepEqual([at(0).phase, at(0).label], ['loading', 'Loading…']);
  assert.deepEqual([at(2900).phase, at(2900).label], ['loading', 'Loading…']);
  assert.deepEqual([at(3000).phase, at(3000).label, at(3000).elapsedS], ['slow', 'Loading… 3 s', 3]);
  assert.equal(at(27_400).label, 'Loading… 27 s');
  // Before the first request has even started it is still loading.
  assert.equal(loadView({ hasData: false, inFlight: false, loadedOnce: false }).phase, 'loading');
});

test('loaded and nothing there is empty, and a reload in flight does not turn that back into loading', () => {
  assert.equal(loadView({ hasData: false, inFlight: false, loadedOnce: true }).phase, 'empty');
  assert.equal(loadView({ hasData: false, inFlight: true, loadedOnce: true, startedAt: T0, now: T0 + 9000 }).phase, 'empty');
});

test('data on screen stays: refreshing while a read runs, with seconds only when it is slow', () => {
  const v = (ms, extra = {}) => loadView({ hasData: true, inFlight: true, loadedOnce: true, startedAt: T0, now: T0 + ms, ...extra });
  assert.deepEqual([v(1000).phase, v(1000).label], ['refreshing', '']);
  assert.deepEqual([v(5000).phase, v(5000).label], ['refreshing', 'Updating… 5 s']);
  assert.equal(loadView({ hasData: true, inFlight: false, loadedOnce: true }).phase, 'ready');
  // A failed reload keeps the data and flags the error.
  const failed = loadView({ hasData: true, inFlight: false, loadedOnce: true, error: new Error('x') });
  assert.deepEqual([failed.phase, failed.showError], ['ready', true]);
});

test('a failed first load with nothing to show is an error with Retry, and stays one while retrying', () => {
  assert.deepEqual(loadView({ hasData: false, inFlight: false, loadedOnce: true, error: {} }).phase, 'error');
  const retry = loadView({ hasData: false, inFlight: true, loadedOnce: true, error: {}, startedAt: T0, now: T0 + 100 });
  assert.deepEqual([retry.phase, retry.label], ['error', 'Retrying…']);
});

test('bootInParallel starts every read before any finishes, isolates failures and reports each as it settles', async () => {
  const started = [];
  const settled = [];
  const gate = {};
  const wait = (name) => new Promise((resolve) => { gate[name] = resolve; });
  const reads = {
    board: async () => { started.push('board'); return wait('board'); },
    focus: async () => { started.push('focus'); throw new Error('unknown op focus.get'); },
    settings: async () => { started.push('settings'); return 'ok'; },
  };
  const done = bootInParallel(reads, (name, o) => settled.push([name, o.ok]));
  await new Promise((r) => setImmediate(r));
  // Sequential boot would have started only the first; all three are running and two have settled.
  assert.deepEqual(started, ['board', 'focus', 'settings']);
  assert.deepEqual(settled, [['focus', false], ['settings', true]]);
  gate.board('the board');
  const out = await done;
  assert.deepEqual(settled.at(-1), ['board', true]);
  assert.equal(out.board.value, 'the board');
  assert.equal(out.focus.ok, false);
  assert.match(out.focus.error.message, /unknown op/);
  assert.equal(out.settings.value, 'ok');
});

test('a throwing painter does not break the boot', async () => {
  const out = await bootInParallel({ a: async () => 1 }, () => { throw new Error('paint'); });
  assert.equal(out.a.value, 1);
});
