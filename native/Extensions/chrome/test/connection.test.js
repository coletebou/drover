import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCAL, SESSION, connectionChanged } from '../lib/settings.js';
import { pollOnce, applyStreamedSummary } from '../bg/poll.js';
import { ensureStream, stopStream, resetStream, streamOpen } from '../bg/stream.js';
import { pollNotifications, resetNotificationCursor } from '../bg/notifications.js';
import { followSession } from '../ext/follow.js';

const settings = { baseUrl: 'http://box-a:7337', token: 'test-token', notify: { enabled: false } };
const oldSummary = { generatedAt: '2026-10-11T00:00:00Z', waiting: [{ id: 'old' }] };
const newSummary = { generatedAt: '2026-10-11T00:00:01Z', waiting: [{ id: 'new' }] };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const ok = (result) => Response.json({ ok: true, result });

function harness(t, initial = settings) {
  const data = {};
  const cfg = { current: initial, permission: true };
  const oldFetch = globalThis.fetch;
  globalThis.chrome = {
    storage: {
      local: { get: async () => ({ [LOCAL.SETTINGS]: cfg.current }) },
      session: {
        get: async (keys) => Object.fromEntries([keys].flat().map((key) => [key, data[key]])),
        set: async (writes) => { Object.assign(data, writes); },
        remove: async (keys) => { for (const key of [keys].flat()) delete data[key]; },
      },
    },
    permissions: { contains: async () => cfg.permission },
  };
  t.after(() => { resetStream(); globalThis.fetch = oldFetch; delete globalThis.chrome; });
  return { data, cfg };
}

test('permission and auth failures clear summary data; network failures retain it with a stale error', async (t) => {
  const { cfg } = harness(t);
  globalThis.fetch = async () => ok(oldSummary);
  assert.equal((await pollOnce()).data.waiting[0].id, 'old');
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.equal((await pollOnce()).data.waiting[0].id, 'old');
  assert.equal((await pollOnce()).error.kind, 'unreachable');

  for (const status of [401, 403]) {
    globalThis.fetch = async () => ok(oldSummary);
    await pollOnce();
    globalThis.fetch = async () => Response.json({ ok: false }, { status });
    assert.equal((await pollOnce()).data, null);
  }

  globalThis.fetch = async () => ok(oldSummary);
  await pollOnce();
  cfg.permission = false;
  assert.equal((await pollOnce()).data, null);
  cfg.permission = true;
  await pollOnce();
  cfg.current = { ...settings, token: '' };
  const forgotten = await pollOnce();
  assert.equal(forgotten.data, null);
  assert.equal(forgotten.error.kind, 'not-configured');
});

test('fresh poll clears on switch and a late response from the old server cannot overwrite it', async (t) => {
  const { cfg, data } = harness(t);
  globalThis.fetch = async () => ok(oldSummary);
  await pollOnce();
  let resolveOld;
  let resolveNew;
  globalThis.fetch = (url) => new Promise((resolve) => {
    if (url.startsWith(settings.baseUrl)) resolveOld = resolve;
    else resolveNew = resolve;
  });
  const old = pollOnce();
  await tick();
  cfg.current = { ...settings, baseUrl: 'http://box-b:7337' };
  const fresh = pollOnce({ fresh: true });
  await tick();
  assert.equal(data[SESSION.SUMMARY].data, null);
  resolveNew(ok(newSummary));
  assert.equal((await fresh).data.waiting[0].id, 'new');
  resolveOld(ok(oldSummary));
  assert.equal(await old, null);
  assert.equal(data[SESSION.SUMMARY].data.waiting[0].id, 'new');
});

test('an older streamed summary is dropped and the same generation can recover an error', async (t) => {
  const { data } = harness(t);
  await applyStreamedSummary(newSummary);
  await applyStreamedSummary(oldSummary);
  assert.equal(data[SESSION.SUMMARY].data.waiting[0].id, 'new');
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.equal((await pollOnce()).error.kind, 'unreachable');
  await applyStreamedSummary(newSummary);
  assert.equal(data[SESSION.SUMMARY].error, null);
});

test('notification reset clears cursor, dedupe and dialog entries, including an in-flight poll', async (t) => {
  const { data } = harness(t);
  const keys = [SESSION.NOTIF_CURSOR, SESSION.NOTIF_SEEN, SESSION.NOTIF_DIALOGS];
  for (const key of keys) data[key] = 'old';
  let respond;
  const polling = pollNotifications({ op: () => new Promise((resolve) => { respond = resolve; }) }, { notify: { enabled: true } });
  await tick();
  await resetNotificationCursor();
  respond({ cursor: 'old-server', items: [] });
  assert.equal(await polling, null);
  assert.ok(keys.every((key) => !(key in data)));
});

test('native managed Safari connections leave notification delivery to the containing app', async (t) => {
  harness(t);
  let calls = 0;
  const client = { op: async () => { calls++; return { cursor: 'first', items: [] }; } };
  const notify = { enabled: true };
  assert.equal(await pollNotifications(client, { notify, seededFromNative: true }), null);
  assert.equal(calls, 0);
  await pollNotifications(client, { notify });
  assert.equal(calls, 1);
});

test('stopping an asynchronous stream start prevents the obsolete client from connecting', async (t) => {
  harness(t);
  const handlers = { onSummary: async () => {}, onAlerts: async () => {} };
  const permissions = [];
  chrome.permissions.contains = () => new Promise((resolve) => permissions.push(resolve));
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return new Response(new ReadableStream()); };
  const old = ensureStream(handlers);
  await tick();
  stopStream();
  const next = ensureStream(handlers);
  await tick();
  permissions[0](true);
  await old;
  assert.equal(fetches, 0);
  assert.equal(streamOpen(), false);
  permissions[1](true);
  await next;
  assert.equal(fetches, 1);
  assert.equal(streamOpen(), true);
});

test('a stream rejected with 401 or 403 stays stopped across ticks until settings reset it', async (t) => {
  harness(t);
  const handlers = { onSummary: async () => {}, onAlerts: async () => {} };
  let fetches = 0;
  for (const status of [401, 403]) {
    const start = fetches;
    globalThis.fetch = async () => { fetches++; return new Response(null, { status }); };
    await ensureStream(handlers);
    await tick();
    assert.equal(streamOpen(), false);
    await ensureStream(handlers);
    assert.equal(fetches, start + 1);
    resetStream();
  }
});

test('only server URL and token changes invalidate the connection', () => {
  assert.equal(connectionChanged(settings, { ...settings, actor: 'owner', pollMinutes: 5 }), false);
  assert.equal(connectionChanged(settings, { ...settings, token: '' }), true);
  assert.equal(connectionChanged(settings, { ...settings, baseUrl: 'https://box-b' }), true);
});

test('follower only becomes active on success and unfollows synchronously with its own client', async () => {
  const calls = [];
  let resolve;
  const client = { follow: (id, on) => {
    calls.push([id, on]);
    return on ? new Promise((done) => { resolve = done; }) : Promise.resolve(true);
  } };
  const follower = followSession();
  follower.update(client, 'one');
  assert.equal(follower.active, false);
  resolve(false);
  await tick();
  assert.equal(follower.active, false);
  follower.update(client, 'one');
  resolve(true);
  await tick();
  assert.equal(follower.active, true);
  follower.close();
  assert.deepEqual(calls, [['one', true], ['one', true], ['one', false]]);
  follower.update(client, 'two');
  follower.close();
  resolve(true);
  await tick();
  assert.deepEqual(calls.slice(-2), [['two', true], ['two', false]]);
});
