// The event stream's failure handling: only a 401/403 is a rejection ("token rejected: pair again"); everything else
// reconnects with backoff, and the service worker reconnects on wake. The reducer is pure; the integration tests
// drive connectStream and bg/stream.js with injected fetches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streamInit, streamReduce, mayRetryRejected, streamText, REJECT_RETRY_MS, REJECTED_TEXT } from '../lib/stream-health.js';
import { connectStream, classifyStreamStatus, HEARTBEAT_MS } from '../lib/sse.js';
import { LOCAL } from '../lib/settings.js';
import { ensureStream, stopStream, resetStream, streamOpen, streamLive, streamStatus } from '../bg/stream.js';

const reduce = (events, s = streamInit()) => events.reduce((acc, [state, info, now]) => streamReduce(acc, state, info, now ?? 1000), s);

test('only 401 and 403 are rejections; a 5xx, a 404 and a dropped connection are transient', () => {
  assert.equal(classifyStreamStatus(401), 'rejected');
  assert.equal(classifyStreamStatus(403), 'rejected');
  for (const status of [200, 404, 500, 502, 503, undefined]) assert.equal(classifyStreamStatus(status), 'transient', String(status));
});

test('the reducer: open, transient retries, and recovery', () => {
  let s = reduce([['connecting'], ['open', {}, 2000]]);
  assert.deepEqual([s.phase, s.everOpen, s.attempt, streamText(s)], ['open', true, 0, 'Live']);
  s = reduce([['retrying', { attempt: 1, delayMs: 700, reason: 'dropped' }]], s);
  assert.deepEqual([s.phase, s.reason, s.attempt, streamText(s)], ['retrying', 'dropped', 1, 'Reconnecting…']);
  s = reduce([['retrying', { attempt: 2, delayMs: 1500, reason: 'http-503' }]], s);
  assert.equal(s.reason, 'http-503');
  s = reduce([['open', {}, 9000]], s);
  assert.deepEqual([s.phase, s.reason, s.attempt, s.rejected], ['open', null, 0, null]);
});

test('the reducer: 401 and 403 reject; an error without a refusing status never latches', () => {
  for (const status of [401, 403]) {
    const s = reduce([['connecting'], ['error', { status }, 5000]]);
    assert.deepEqual([s.phase, s.rejected, streamText(s)], ['rejected', { status, at: 5000 }, REJECTED_TEXT]);
    // A rejected stream does not flip back on a stray state.
    assert.equal(reduce([['connecting'], ['closed']], s).phase, 'rejected');
  }
  const transient = reduce([['error', { status: 503 }], ['error', {}]]);
  assert.equal(transient.rejected, null);
  assert.equal(transient.phase, 'retrying');
});

test('a rejected stream is tried again after five minutes, not before', () => {
  const s = reduce([['error', { status: 401 }, 10_000]]);
  assert.equal(mayRetryRejected(s, 10_000 + REJECT_RETRY_MS - 1), false);
  assert.equal(mayRetryRejected(s, 10_000 + REJECT_RETRY_MS), true);
  assert.equal(mayRetryRejected(streamInit(), 0), true);
});

const request = { url: 'http://127.0.0.1:1/api/stream', init: {} };
const until = async (fn, ms = 1000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout waiting'); await new Promise((r) => setTimeout(r, 1)); } };
const okRes = () => ({ ok: true, status: 200, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('event: hello\ndata: {}\n\n')); } }) });

test('connectStream: a transient failure reconnects with backoff, reports why, and an open stream resets it', async () => {
  const calls = [];
  const states = [];
  let n = 0;
  const conn = connectStream({
    request, fetch: async () => { n++; return n <= 2 ? { ok: false, status: 503, body: null } : okRes(); }, onEvent() {},
    onState: (s, i) => states.push([s, i]), random: () => 0.5,
    setTimer: (cb, delay) => { const h = { cb, delay }; if (delay !== 15_000 && delay !== HEARTBEAT_MS) calls.push(h); return h; }, clearTimer() {},
  });
  await until(() => calls.length === 1); calls[0].cb();
  await until(() => calls.length === 2); calls[1].cb();
  await until(() => states.some((s) => s[0] === 'open'));
  assert.deepEqual(calls.map((c) => c.delay), [750, 1500], '1 s doubling, jittered');
  const retries = states.filter((s) => s[0] === 'retrying').map((s) => s[1]);
  assert.deepEqual(retries.slice(0, 2), [{ attempt: 1, delayMs: 750, reason: 'http-503' }, { attempt: 2, delayMs: 1500, reason: 'http-503' }]);
  assert.equal(states.some((s) => s[0] === 'error'), false, 'a 503 is never terminal');
  // The reducer fed by these states ends live, never rejected.
  const end = states.reduce((acc, [s, i]) => streamReduce(acc, s, i), streamInit());
  assert.notEqual(end.phase, 'rejected');
  conn.close();
});

test('a silent stream is dead after 45 s: the watchdog aborts it and the stream retries as a timeout', async () => {
  assert.equal(HEARTBEAT_MS, 45_000);
  const watchdogs = [];
  const states = [];
  const conn = connectStream({
    request, fetch: async () => ({ ok: true, status: 200, body: new ReadableStream({ start() { /* never says anything */ } }) }), onEvent() {},
    onState: (s, i) => states.push([s, i]),
    setTimer: (cb, delay) => { const h = { cb, delay }; if (delay === 15_000 || delay === HEARTBEAT_MS) watchdogs.push(h); return h; }, clearTimer() {},
  });
  await until(() => states.some((s) => s[0] === 'open'));
  assert.equal(watchdogs.at(-1).delay, 45_000);
  watchdogs.at(-1).cb();
  await until(() => states.some((s) => s[0] === 'retrying'));
  assert.equal(states.find((s) => s[0] === 'retrying')[1].reason, 'timeout');
  conn.close();
});

// ---- the service worker's stream (bg/stream.js) ----
function harness(t) {
  const oldFetch = globalThis.fetch;
  globalThis.chrome = {
    storage: { local: { get: async () => ({ [LOCAL.SETTINGS]: { baseUrl: 'http://box-a:7337', token: 'test-token-not-secret' } }) } },
    permissions: { contains: async () => true },
  };
  t.after(() => { resetStream(); globalThis.fetch = oldFetch; delete globalThis.chrome; });
}
const handlers = { onSummary: async () => {}, onAlerts: async () => {} };
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('worker stream: a transient 5xx keeps the connection and never latches into rejected', async (t) => {
  harness(t);
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return new Response(null, { status: 503 }); };
  await ensureStream(handlers);
  await tick();
  assert.equal(streamOpen(), true, 'the connection is held and retrying with backoff');
  assert.equal(streamLive(), false);
  assert.equal(streamStatus().rejected, null);
  assert.equal(streamStatus().phase, 'retrying');
  assert.equal(streamStatus().reason, 'http-503');
  // The next tick does not start a second connection.
  await ensureStream(handlers);
  assert.equal(fetches, 1);
});

test('worker stream: 401 stops with "token rejected", waits, then tries again after five minutes; a settings reset clears it at once', async (t) => {
  harness(t);
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return new Response(null, { status: 401 }); };
  const t0 = Date.now();
  await ensureStream(handlers, { now: t0 });
  await tick();
  assert.equal(streamOpen(), false);
  assert.equal(streamStatus().phase, 'rejected');
  await ensureStream(handlers, { now: t0 + 60_000 });
  assert.equal(fetches, 1, 'not before five minutes');
  await ensureStream(handlers, { now: t0 + REJECT_RETRY_MS + 1000 });
  await tick();
  assert.equal(fetches, 2, 'a token fixed on the daemon is picked up');
  resetStream();
  assert.equal(streamStatus().rejected, null);
  await ensureStream(handlers, { now: t0 + REJECT_RETRY_MS + 2000 });
  await tick();
  assert.equal(fetches, 3, 'new settings reconnect at once');
});

test('worker stream: after a sleep (module state gone) the first ensureStream on wake reconnects', async (t) => {
  harness(t);
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return okRes(); };
  await ensureStream(handlers);
  await tick();
  assert.equal(streamLive(), true);
  stopStream(); // what a worker restart amounts to: no connection held
  assert.equal(streamOpen(), false);
  await ensureStream(handlers);
  await tick();
  assert.equal(fetches, 2);
  assert.equal(streamLive(), true);
});
