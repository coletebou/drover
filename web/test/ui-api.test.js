import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, call, configurePeers, setPeerToken } from '../ui/api.js';
import { sendMessage } from '../ui/send-message.js';

function transport(t, reply) {
  const values = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) },
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify(reply), { status: reply.ok ? 200 : 400 });
  });
  t.after(() => {
    configurePeers(null);
    if (old) Object.defineProperty(globalThis, 'localStorage', old); else delete globalThis.localStorage;
  });
  return calls;
}

test('fleet and native aggregate ops stay on the front when a direct peer is selected', async (t) => {
  const calls = transport(t, { ok: true, result: [] });
  configurePeers({ enabled: true, list: [{ name: 'box-a', url: 'https://peer.example' }] });
  setPeerToken('box-a', 'fake-test-value');
  for (const op of ['fleet.vitals', 'fleet.place', 'fleet.versions', 'native.summary', 'native.board', 'native.notifications', 'search.fleet', 'search.grepFleet', 'prompts.list']) {
    await call(op, {}, { host: 'box-a' });
    assert.equal(calls.at(-1).url, `/api/op/${op}`);
  }
  await call('tmux.windows', {}, { host: 'box-a' });
  assert.equal(calls.at(-1).url, 'https://peer.example/api/op/tmux.windows');
  await call('prompts.list', { host: 'local', engine: 'openclaw' }, { host: 'local' });
  assert.deepEqual(calls.at(-1), { url: '/api/op/prompts.list', body: { host: 'local', engine: 'openclaw' } });
  await call('search.fleet', { host: 'box-b', query: 'parser' }, { host: 'box-a' });
  assert.deepEqual(calls.at(-1), { url: '/api/op/search.fleet', body: { host: 'box-b', query: 'parser' } });
});

test('settle preserves elsewhere and messaging offers to open the hinted route without resending', async (t) => {
  const elsewhere = [{ id: 'target-1', name: 'build', engine: 'claude', host: 'studio', route: 'local' }];
  const calls = transport(t, { ok: false, error: 'session not found', elsewhere });
  const opened = []; const notices = [];
  const ctx = { callQuiet: call, toast: (...a) => notices.push(a), open: (x) => opened.push(x) };
  await assert.rejects(sendMessage(ctx, { id: 'target-1', host: 'box-a', text: 'hello' }), (e) => {
    assert.ok(e instanceof ApiError);
    assert.deepEqual(e.elsewhere, elsewhere);
    return true;
  });
  assert.match(notices[0][0], /open build on studio, then resend/);
  assert.equal(notices[0][1], 'error');
  notices[0][3].onClick();
  assert.deepEqual(opened, [{ kind: 'session', id: 'target-1', name: 'build', engine: 'claude', host: 'local', focusComposer: true }]);
  assert.equal(calls.length, 1);
});

test('cross-host error text still gives resend instructions without structured candidates', async () => {
  const notices = [];
  const ctx = {
    callQuiet: async () => { throw new Error('session not found; resend with host "box-a"'); },
    toast: (...a) => notices.push(a),
  };
  await assert.rejects(sendMessage(ctx, { id: 'target-1', host: 'local', text: 'hello' }), /session not found/);
  assert.deepEqual(notices, [['session not found; resend with host "box-a"\nOpen the session on the host shown and resend your message.', 'error']]);
});

test('message outcomes distinguish the recipient, bot inbox queue and refusal', async () => {
  const notices = [];
  let result = { ok: true, resolvedTo: { id: 'new-id' }, via: 'inbox' };
  const ctx = { callQuiet: async () => result, toast: (...a) => notices.push(a) };
  const msg = { id: 'old-id', host: 'local', text: 'hello', name: 'previous session' };
  await sendMessage(ctx, msg);
  result = { ok: true, queued: true, via: 'bot inbox' };
  await sendMessage(ctx, msg);
  result = { ok: false, error: 'session refused the message' };
  await assert.rejects(sendMessage(ctx, msg), /refused/);
  assert.deepEqual(notices, [['Delivered to new-id via inbox', 'ok'], ['Queued for previous session via bot inbox', 'info'], ['session refused the message', 'error']]);
});
