// Request deadlines (ui/timeout.js, and how ui/api.js uses them): a daemon that stalls is an error with the words
// "the daemon did not answer in 20 s", not a view that loads for ever; long ops get longer; the caller can cancel
// or retry; the health flag the "live" label reads follows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timeoutFor, timeoutMessage, secondsLabel, deadline, DEFAULT_TIMEOUT_MS, LONG_TIMEOUT_MS } from '../ui/timeout.js';
import { call, isRetryable, requestHealth, onRequestHealth, ApiError, takeCodeFromHash, getToken, CODE_EXPIRED } from '../ui/api.js';

function storage(t) {
  const values = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) } });
  t.after(() => { if (old) Object.defineProperty(globalThis, 'localStorage', old); else delete globalThis.localStorage; });
  return values;
}
/** A fetch that never answers on its own: it rejects only when its signal aborts. */
const hanging = (t) => t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_res, rej) => { init.signal.addEventListener('abort', () => rej(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))); }));

test('deadlines: reads 20 s, known long ops longer, an explicit value wins, 0 means none', () => {
  assert.equal(timeoutFor('sessions.list'), DEFAULT_TIMEOUT_MS);
  assert.equal(DEFAULT_TIMEOUT_MS, 20_000);
  for (const op of ['launch.start', 'sessions.message', 'openclaw.sweep', 'headless.start', 'survey.run', 'spaces.exec']) assert.equal(timeoutFor(op), LONG_TIMEOUT_MS, op);
  assert.equal(timeoutFor('sessions.list', 5000), 5000);
  assert.equal(timeoutFor('launch.start', 0), 0);
  assert.equal(timeoutFor('sessions.list', 'junk'), DEFAULT_TIMEOUT_MS);
});

test('the words', () => {
  assert.equal(timeoutMessage(20_000), 'the daemon did not answer in 20 s');
  assert.equal(timeoutMessage(120_000), 'the daemon did not answer in 2 min');
  assert.equal(timeoutMessage(20_000, 'box-a'), 'the daemon did not answer in 20 s (box-a)');
  assert.equal(timeoutMessage(20_000, 'local'), 'the daemon did not answer in 20 s');
  assert.equal(secondsLabel(45_000), '45 s');
});

test('deadline(): fires once on a mocked clock, reports it, and done() stops the timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = deadline(1000, null);
  t.mock.timers.tick(999); assert.equal(a.signal.aborted, false);
  t.mock.timers.tick(1); assert.equal(a.signal.aborted, true); assert.equal(a.timedOut(), true);
  const b = deadline(1000, null); b.done(); t.mock.timers.tick(5000);
  assert.equal(b.signal.aborted, false, 'a finished request never aborts later');
  const outer = new AbortController(); const c = deadline(1000, outer.signal);
  outer.abort(); assert.equal(c.signal.aborted, true); assert.equal(c.timedOut(), false, 'a caller\'s cancel is not a timeout');
  const d = deadline(0, null); t.mock.timers.tick(10 ** 9); assert.equal(d.signal.aborted, false, '0: no deadline');
});

test('a stalled daemon becomes an ApiError after 20 s, flags the health, and a retry works', async (t) => {
  storage(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  hanging(t);
  const flips = []; const off = onRequestHealth((h) => flips.push(h.failing)); t.after(off);
  const p = call('sessions.list', {}, { host: 'local' });
  const settled = assert.rejects(p, (e) => { assert.ok(e instanceof ApiError); assert.equal(e.timeout, true); assert.equal(e.network, true); assert.equal(e.message, 'the daemon did not answer in 20 s'); assert.equal(isRetryable(e), true); return true; });
  t.mock.timers.tick(19_999); await Promise.resolve();
  t.mock.timers.tick(1);
  await settled;
  assert.equal(requestHealth.failing, true);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: true, result: [1] }), { status: 200 }));
  assert.deepEqual(await call('sessions.list', {}, { host: 'local' }), [1]);
  assert.equal(requestHealth.failing, false);
  assert.deepEqual(flips, [true, false]);
});

test('a long op waits longer, and timeoutMs overrides', async (t) => {
  storage(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  hanging(t);
  const p = call('launch.start', {}, { host: 'local' }).catch((e) => e);
  t.mock.timers.tick(20_000); await Promise.resolve();
  let done = false; p.then(() => { done = true; });
  await Promise.resolve(); assert.equal(done, false, 'launch is still waiting at 20 s');
  t.mock.timers.tick(100_000);
  const e = await p;
  assert.equal(e.message, 'the daemon did not answer in 2 min');
  const q = call('sessions.list', {}, { host: 'local', timeoutMs: 1500 }).catch((x) => x);
  t.mock.timers.tick(1500);
  assert.equal((await q).message, 'the daemon did not answer in 2 s');
});

test('a body that stalls after the headers also times out; a daemon error is not retryable and not a failure', async (t) => {
  storage(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', (_u, init) => Promise.resolve({ status: 200, ok: true, json: () => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))) }));
  const p = call('sessions.list', {}, { host: 'local' }).catch((e) => e);
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(20_000);
  const e = await p; assert.equal(e.timeout, true);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ ok: false, error: 'session not found' }), { status: 404 }));
  const e2 = await call('sessions.get', { id: 'x' }, { host: 'local' }).catch((x) => x);
  assert.equal(e2.message, 'session not found'); assert.equal(isRetryable(e2), false);
  assert.equal(requestHealth.failing, false, 'an answer of any kind shows the daemon is there');
});

test('a caller\'s own abort is a network error, not a timeout, and not a health failure', async (t) => {
  storage(t);
  hanging(t);
  requestHealth.failing = false;
  const ctl = new AbortController();
  const p = call('sessions.list', {}, { host: 'local', signal: ctl.signal }).catch((e) => e);
  ctl.abort();
  const e = await p;
  assert.equal(e.network, true); assert.notEqual(e.timeout, true);
  assert.equal(requestHealth.failing, false);
});

// ---------------------------------------------------------------- #code=
function page(hash) {
  const state = { hash, replaced: [] };
  return { state, loc: { get hash() { return state.hash; }, pathname: '/', search: '' }, hist: { replaceState: (_s, _t, url) => { state.replaced.push(url); state.hash = url.slice(url.indexOf('#')); } } };
}
test('#code= is taken out of the URL at once, redeemed, and the token is stored as #token= does', async (t) => {
  const values = storage(t);
  const { state, loc, hist } = page('#code=abc123_-X');
  let calledWith = null;
  const fetchFn = async (url, init) => { calledWith = { url, init, hashAtCall: state.hash }; return new Response(JSON.stringify({ token: 'tok-from-code' }), { status: 200 }); };
  const r = await takeCodeFromHash({ loc, hist, fetchFn });
  assert.deepEqual(r, { ok: true });
  assert.equal(calledWith.url, '/api/open/redeem');
  assert.equal(calledWith.init.method, 'POST');
  assert.deepEqual(JSON.parse(calledWith.init.body), { code: 'abc123_-X' });
  assert.equal(calledWith.init.headers.authorization, undefined, 'no auth: the code is the credential');
  assert.equal(calledWith.hashAtCall, '#/board', 'the code was already gone from the address bar when the request went out');
  assert.equal(values.get('drover.token'), 'tok-from-code');
  assert.equal(getToken(), 'tok-from-code');
});
test('#code= keeps the rest of the hash; no code means nothing happens', async (t) => {
  storage(t);
  const a = page('#/wall?code=zzz9');
  await takeCodeFromHash({ loc: a.loc, hist: a.hist, fetchFn: async () => new Response('{"token":"t"}', { status: 200 }) });
  assert.equal(a.state.hash, '#/wall');
  const b = page('#/board');
  assert.equal(await takeCodeFromHash({ loc: b.loc, hist: b.hist, fetchFn: async () => { throw new Error('no call'); } }), null);
  assert.deepEqual(b.state.replaced, []);
});
test('an expired or used code says how to get a new link and stores nothing', async (t) => {
  const values = storage(t);
  const { loc, hist } = page('#code=old');
  const r = await takeCodeFromHash({ loc, hist, fetchFn: async () => new Response(JSON.stringify({ error: 'code expired' }), { status: 410 }) });
  assert.deepEqual(r, { ok: false, error: 'This link expired. Run `drover open` again.' });
  assert.equal(CODE_EXPIRED, 'This link expired. Run `drover open` again.');
  assert.equal(values.has('drover.token'), false);
});
test('a daemon without the endpoint, and one that does not answer, are said plainly', async (t) => {
  storage(t);
  const a = page('#code=x1');
  const r1 = await takeCodeFromHash({ loc: a.loc, hist: a.hist, fetchFn: async () => new Response('{}', { status: 404 }) });
  assert.match(r1.error, /cannot redeem a link code yet/);
  const b = page('#code=x2');
  const r2 = await takeCodeFromHash({ loc: b.loc, hist: b.hist, fetchFn: async () => { throw new Error('connection refused'); } });
  assert.match(r2.error, /Could not reach the daemon.*connection refused/);
  const c = page('#code=x3');
  const r3 = await takeCodeFromHash({ loc: c.loc, hist: c.hist, fetchFn: async () => new Response('{"error":"boom"}', { status: 500 }) });
  assert.equal(r3.ok, false); assert.equal(r3.error, 'boom');
});
