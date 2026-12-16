// The manager store's behaviour for the latency/cohesion contract (ui/manager-model.js): the sweep goes to the
// manager's host and is worded "requested" then "accepted"/"failed" from `manager` sweep events; an unreachable manager
// host keeps the transcript and shows its own state; a reply in flight has an honest elapsed time; the polling fallback
// reads the transcript when no event arrives.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ManagerStore, sweepText } from '../ui/manager-model.js';

function rig({ answers = {}, host = 'local', front = 'laptop' } = {}) {
  const calls = []; const timers = []; let clock = Date.parse('2026-12-16T12:00:00Z');
  const mem = new Map();
  const storage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
  if (host !== 'local') storage.setItem('drover.manager.host', host);
  const call = async (op, args, opts) => { calls.push({ op, args, host: opts?.host }); const a = answers[op]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(args) : a; };
  const store = new ManagerStore({ call, storage, now: () => clock, frontHost: () => front, timers: { set: (f, ms) => { const t = { f, at: clock + ms, done: false }; timers.push(t); return t; }, clear: (t) => { if (t) t.done = true; } } });
  const tick = async (ms) => { clock += ms; for (const t of timers.filter((x) => !x.done && x.at <= clock)) { t.done = true; await t.f(); } };
  return { store, calls, tick, advance: (ms) => { clock += ms; } };
}
const sys = (store) => store.turns().filter((t) => t.role === 'system');

describe('sweep', () => {
  test('wording follows the contract', () => {
    assert.equal(sweepText('requested'), 'Sweep requested');
    assert.match(sweepText('accepted'), /^Sweep accepted by the manager/);
    assert.equal(sweepText('failed', { error: 'gateway down' }), 'Sweep failed: gateway down');
    assert.doesNotMatch(sweepText('requested', { known: false }), /is sweeping/);
  });
  test('the op goes to the manager host the board named, even before the owner picked one', async () => {
    const { store, calls } = rig({ answers: { 'openclaw.sweep': { ok: true, sweepId: 'sw-1', requestedAt: 'x', host: 'box-a' } } });
    store.onBoard({ up: true, host: 'box-a', reachable: false });   // unreachable: the host is not switched to, but it is known
    assert.equal(store.host, 'local');
    await store.sweep();
    assert.deepEqual(calls[0], { op: 'openclaw.sweep', args: {}, host: 'box-a' });
  });
  test('a pinned host is the one used', async () => {
    const { store, calls } = rig({ host: 'box-b', answers: { 'openclaw.sweep': { ok: true, sweepId: 'sw-1' } } });
    store.onBoard({ up: true, host: 'box-a' });
    await store.sweep();
    assert.equal(calls[0].host, 'box-b');
  });
  test('requested, then accepted by the manager; the same line changes in place', async () => {
    const { store } = rig({ host: 'box-a', answers: { 'openclaw.sweep': { ok: true, sweepId: 'sw-1' } } });
    const seen = []; store.on((w) => seen.push(w));
    await store.sweep();
    assert.equal(sys(store).length, 1);
    assert.equal(sys(store)[0].text, 'Sweep requested');
    store.onStream({ type: 'sweep', phase: 'requested', sweepId: 'sw-1', host: 'box-a' });
    assert.equal(sys(store)[0].text, 'Sweep requested', 'a repeat of requested changes nothing');
    store.onStream({ type: 'sweep', phase: 'accepted', sweepId: 'sw-1', host: 'box-a', at: 'y' });
    assert.equal(sys(store).length, 1);
    assert.match(sys(store)[0].text, /^Sweep accepted by the manager/);
    store.onStream({ type: 'sweep', phase: 'requested', sweepId: 'sw-1', host: 'box-a' });
    assert.match(sys(store)[0].text, /accepted/, 'a late requested never undoes accepted');
    assert.ok(seen.includes('sweep'));
  });
  test('failed shows the error as a failure', async () => {
    const { store } = rig({ host: 'box-a', answers: { 'openclaw.sweep': { ok: true, sweepId: 'sw-2' } } });
    await store.sweep();
    store.onStream({ type: 'sweep', phase: 'failed', sweepId: 'sw-2', host: 'box-a', error: 'gateway refused' });
    assert.equal(sys(store)[0].text, 'Sweep failed: gateway refused');
    assert.equal(sys(store)[0].error, 'gateway refused');
  });
  test('events that beat the answer are not lost; an event from another manager host is ignored', async () => {
    const { store } = rig({ host: 'box-a', answers: { 'openclaw.sweep': async () => { store.onStream({ type: 'sweep', phase: 'accepted', sweepId: 'sw-3', host: 'box-a' }); return { ok: true, sweepId: 'sw-3' }; } } });
    await store.sweep();
    assert.match(sys(store)[0].text, /accepted/);
    store.onStream({ type: 'sweep', phase: 'failed', sweepId: 'sw-3', host: 'box-z', error: 'x' });
    assert.match(sys(store)[0].text, /accepted/);
  });
  test('a daemon that sends no sweepId says it cannot tell', async () => {
    const { store } = rig({ answers: { 'openclaw.sweep': { ok: true, queued: 'sweep now' } } });
    await store.sweep();
    assert.match(sys(store)[0].text, /^Sweep requested\. This daemon does not report/);
  });
});

describe('an unreachable manager host', () => {
  test('keeps the transcript and says so; reachable again clears it', async () => {
    const { store } = rig({ host: 'box-a', answers: { 'sessions.transcript': { offset: 2, turns: [{ role: 'user', id: 'a', text: 'hi', thread: 'main' }, { role: 'assistant', id: 'b', text: 'hello', thread: 'main' }] } } });
    await store.load();
    store.onBoard({ up: true, host: 'box-a' });
    assert.equal(store.state(), 'up');
    store.onBoard({ up: true, host: 'box-a', reachable: false, lastSeenAt: '2026-12-16T11:58:00Z' });
    assert.equal(store.state(), 'unreachable');
    assert.equal(store.turns().length, 2, 'the transcript stays');
    assert.equal(store.status.lastSeenAt, '2026-12-16T11:58:00Z');
    store.onBoard({ up: true, host: 'box-a', reachable: true });
    assert.equal(store.state(), 'up');
  });
  test('a board that moves the manager while it is unreachable does not switch conversations', async () => {
    const { store } = rig({ answers: { 'sessions.transcript': { offset: 1, turns: [{ role: 'assistant', id: 'b', text: 'hello', thread: 'main' }] } } });
    await store.load();
    store.onBoard({ up: false, host: 'box-a', reachable: false });
    assert.equal(store.host, 'local');
    assert.equal(store.turns().length, 1);
  });
  test('the daemon\'s routing errors are shown as they are, and an unreachable one is its own state', async () => {
    const { store } = rig({ answers: { 'sessions.transcript': new Error('manager host box-a is unreachable: ssh timed out') } });
    await store.load();
    assert.equal(store.conv().error, 'manager host box-a is unreachable: ssh timed out');
    assert.equal(store.state(), 'unreachable');
    const r2 = rig({ answers: { 'sessions.transcript': new Error("the manager's host is not known yet") } });
    await r2.store.load();
    assert.equal(r2.store.conv().error, "the manager's host is not known yet");
    assert.equal(r2.store.state(), 'down');
  });
  test('a failed send keeps the echo, marked not sent, and the error is the daemon\'s', async () => {
    const { store } = rig({ answers: { 'sessions.message': new Error('manager host box-a is unreachable: refused') } });
    await assert.rejects(store.send('hello?'), /unreachable: refused/);
    const t = store.turns().at(-1);
    assert.equal(t.text, 'hello?');
    assert.equal(t.failed, 'manager host box-a is unreachable: refused');
    assert.equal(store.busy(), false);
  });
});

describe('a reply in flight', () => {
  test('the elapsed time counts from the send and stops when the reply is done', async () => {
    const { store, advance } = rig({ answers: { 'sessions.message': { ok: true, pending: true, event: 'm1', turnId: 't1' } } });
    assert.equal(store.elapsedMs(), null);
    await store.send('status?');
    advance(12_000);
    assert.equal(store.elapsedMs(), 12_000);
    store.onStream({ host: 'laptop', thread: 'main', turnId: 't1', inReplyTo: 'm1', phase: 'delta', delta: 'All', text: 'All' });
    advance(3000);
    assert.equal(store.elapsedMs(), 15_000, 'streaming does not end the wait');
    store.onStream({ host: 'laptop', thread: 'main', turnId: 't1', inReplyTo: 'm1', phase: 'done', text: 'All fine.' });
    assert.equal(store.elapsedMs(), null);
    assert.equal(store.turns().at(-1).text, 'All fine.');
  });
  test('the contract names the event field `type`: start, delta, done, error are read either way', async () => {
    const { store } = rig({ answers: { 'sessions.message': { ok: true, pending: true, event: 'm1', turnId: 't1' } } });
    await store.send('x');
    store.onStream({ host: 'laptop', thread: 'main', turnId: 't1', inReplyTo: 'm1', type: 'delta', delta: 'Hi', text: 'Hi' });
    assert.equal(store.turns().at(-1).pending, true);
    store.onStream({ host: 'laptop', thread: 'main', turnId: 't1', inReplyTo: 'm1', type: 'error', error: 'gateway down' });
    assert.equal(store.turns().at(-1).error, 'gateway down');
    assert.equal(store.elapsedMs(), null);
  });
  test('with no manager event, the transcript is read every 3 s and the timer keeps running', async () => {
    let reads = 0;
    const { store, tick, calls } = rig({ host: 'box-a', answers: {
      'sessions.message': { ok: true, pending: true, event: 'm1', turnId: 't1' },
      'sessions.transcript': () => (++reads < 2 ? { offset: 1, turns: [{ role: 'user', id: 'm1', text: 'x', thread: 'main' }] } : { offset: 2, turns: [{ role: 'user', id: 'm1', text: 'x', thread: 'main' }, { role: 'assistant', id: 'c1', inReplyTo: 'm1', text: 'done', thread: 'main' }] }),
    } });
    await store.send('x');
    await tick(3000); assert.equal(calls.filter((c) => c.op === 'sessions.transcript').length, 0, 'inside the quiet period');
    await tick(3000);
    await new Promise((r) => setImmediate(r));
    assert.ok(calls.some((c) => c.op === 'sessions.transcript'));
    assert.ok(store.elapsedMs() != null && store.elapsedMs() >= 6000);
    await tick(3000); await new Promise((r) => setImmediate(r));
    assert.equal(store.turns().at(-1).text, 'done');
    assert.equal(store.elapsedMs(), null);
  });
});
