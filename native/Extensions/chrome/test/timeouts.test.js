// Every daemon call has a deadline (20 s for reads, longer for the long ops) and fails with an error that names the op.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, opTimeoutMs, READ_TIMEOUT_MS, ErrorKind } from '../lib/api.js';
import { isConnectionFailure } from '../lib/freshness.js';

const TOKEN = 'test-token-not-secret';
const BASE = 'http://127.0.0.1:7338';
const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));

test('reads get 20 s, long ops longer, and a call can still choose its own', () => {
  assert.equal(READ_TIMEOUT_MS, 20_000);
  assert.equal(opTimeoutMs('native.board'), 20_000);
  assert.equal(opTimeoutMs('prompts.list'), 20_000);
  assert.ok(opTimeoutMs('sessions.message') > 20_000);
  assert.ok(opTimeoutMs('launch.start') >= opTimeoutMs('sessions.message'));
  assert.equal(opTimeoutMs('native.board', 5), 5, 'a client built with a shorter default keeps it for reads');
});

test('the deadline each op is given reaches fetch, and the client default applies to reads', async () => {
  const seen = [];
  const fetch = async (url, init) => { seen.push([url.split('/api/op/')[1], init.droverTimeoutMs]); return Response.json({ ok: true, result: {} }); };
  const c = createClient({ baseUrl: BASE, token: TOKEN, fetch });
  await c.op('native.board');
  await c.op('prompts.list', {});
  await c.op('sessions.message', { id: 'x', text: 'y' });
  await c.op('sessions.transcript', {}, { timeoutMs: 35_000 });
  assert.deepEqual(seen, [['native.board', 20_000], ['prompts.list', 20_000], ['sessions.message', 60_000], ['sessions.transcript', 35_000]]);
});

test('a timeout names the op and the seconds, is flagged, and counts as a connection failure', async () => {
  const c = createClient({ baseUrl: BASE, token: TOKEN, fetch: hang, timeoutMs: 30 });
  const e = await c.op('prompts.list', {}).then(() => null, (err) => err);
  assert.equal(e.kind, ErrorKind.UNREACHABLE);
  assert.equal(e.timeout, true);
  assert.equal(e.op, 'prompts.list');
  assert.match(e.message, /^prompts\.list did not answer in time \(\d+ s\)\.$/);
  assert.equal(isConnectionFailure(e), true);
  assert.ok(!e.message.includes(TOKEN));
});

test('a refused connection is not a timeout, and the caller aborting is neither', async () => {
  const refused = createClient({ baseUrl: BASE, token: TOKEN, fetch: async () => { throw new TypeError('Failed to fetch'); } });
  const a = await refused.op('native.board').then(() => null, (err) => err);
  assert.equal(a.timeout, false);
  assert.match(a.message, /Cannot reach/);
  const c = createClient({ baseUrl: BASE, token: TOKEN, fetch: hang, timeoutMs: 5000 });
  const ctl = new AbortController();
  const p = c.op('native.board', {}, { signal: ctl.signal }).then(() => null, (err) => err);
  setTimeout(() => ctl.abort(), 10);
  const b = await p;
  assert.equal(b.timeout, false);
  assert.doesNotMatch(b.message, /in time/);
});
