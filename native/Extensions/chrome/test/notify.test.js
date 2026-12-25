import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeNotificationId, decodeNotificationId, shouldShow, planNotifications, notificationOptions, overflowOptions } from '../lib/notify.js';
import { pollNotifications, resetNotificationCursor } from '../bg/notifications.js';
import { pollOnce, checkNotifications } from '../bg/poll.js';
import { LOCAL, SESSION } from '../lib/settings.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/native-notifications.json', import.meta.url), 'utf8'));
const fxResp = fx.result ?? fx;
const ALL = { enabled: true, decision: true, question: true, finished: true };

test('id round trip with awkward chars', () => {
  const v = { host: 'my box|x', sessionId: 'a b|c', id: 'n|1 2' };
  const nid = encodeNotificationId(v);
  assert.equal(nid.split('|').length, 4);
  assert.deepEqual(decodeNotificationId(nid), v);
});

test('id format and defaults', () => {
  assert.equal(encodeNotificationId({ host: '', sessionId: null, id: 'n-1' }), 'drover|local||n-1');
  assert.deepEqual(decodeNotificationId('drover|local||n-1'), { host: 'local', sessionId: '', id: 'n-1' });
});

test('non Drover ids decode to null', () => {
  assert.equal(decodeNotificationId('other|a|b|c'), null);
  assert.equal(decodeNotificationId('drover|overflow'), null);
  assert.equal(decodeNotificationId('drover|a|b|c|d'), null);
  assert.equal(decodeNotificationId(undefined), null);
  assert.equal(decodeNotificationId('drover|%E0%A4%A|b|c'), null);
});

test('shouldShow matrix', () => {
  assert.equal(shouldShow({ kind: 'decision' }, { ...ALL, enabled: false }), false);
  assert.equal(shouldShow({ kind: 'mr', test: true }, { ...ALL, enabled: false }), false);
  assert.equal(shouldShow({ kind: 'mr', test: true }, ALL), true);
  for (const k of ['decision', 'question', 'finished']) {
    assert.equal(shouldShow({ kind: k }, ALL), true);
    assert.equal(shouldShow({ kind: k }, { ...ALL, [k]: false }), false);
  }
  for (const k of ['error', 'mr', 'launch', 'manager', 'weird', undefined]) assert.equal(shouldShow({ kind: k }, ALL), false);
});

test('baseline shows nothing and seeds seen', () => {
  const p = planNotifications({ cursor: null, seen: [], response: fxResp, settings: ALL });
  assert.deepEqual(p.show, []);
  assert.equal(p.overflow, 0);
  assert.equal(p.cursor, 'c-0004');
  assert.deepEqual(p.seen, ['n-0001', 'n-0002', 'n-0003', 'n-0004']);
});

test('normal tick filters by kind and settings', () => {
  const p = planNotifications({ cursor: 'c-0', seen: [], response: fxResp, settings: { ...ALL, finished: false } });
  assert.deepEqual(p.show.map((i) => i.id), ['n-0001', 'n-0002']);
  const q = planNotifications({ cursor: 'c-0', seen: [], response: fxResp, settings: ALL });
  assert.deepEqual(q.show.map((i) => i.id), ['n-0001', 'n-0002', 'n-0003']);
});

test('dedupe via seen', () => {
  const p = planNotifications({ cursor: 'c-0', seen: ['n-0001', 'n-0002'], response: fxResp, settings: ALL });
  assert.deepEqual(p.show.map((i) => i.id), ['n-0003']);
  assert.deepEqual(p.seen, ['n-0001', 'n-0002', 'n-0003', 'n-0004']);
});

test('max and overflow keep the most recent', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `i${i}`, kind: 'decision' }));
  const p = planNotifications({ cursor: 'c', seen: [], response: { cursor: 'c2', items }, settings: ALL });
  assert.deepEqual(p.show.map((i) => i.id), ['i4', 'i5', 'i6']);
  assert.equal(p.overflow, 4);
});

test('seen is capped at 200, dropping oldest', () => {
  const seen = Array.from({ length: 199 }, (_, i) => `s${i}`);
  const items = [{ id: 'a', kind: 'x' }, { id: 'b', kind: 'x' }, { id: 'c', kind: 'x' }];
  const p = planNotifications({ cursor: 'c', seen, response: { cursor: 'c2', items }, settings: ALL });
  assert.equal(p.seen.length, 200);
  assert.equal(p.seen[0], 's2');
  assert.equal(p.seen.at(-1), 'c');
});

test('malformed responses', () => {
  for (const response of [null, undefined, {}, { cursor: '', items: 'no' }, 'str']) {
    const p = planNotifications({ cursor: 'old', seen: ['x'], response, settings: ALL });
    assert.equal(p.cursor, 'old');
    assert.deepEqual(p.show, []);
    assert.deepEqual(p.seen, ['x']);
  }
  assert.equal(planNotifications({ cursor: null, seen: [], response: {}, settings: ALL }).cursor, null);
});

test('notificationOptions', () => {
  const o = notificationOptions({ kind: 'decision', title: 'T', body: 'B', host: 'demo-box', sessionId: 's1' }, { iconUrl: 'u' });
  assert.deepEqual(o, { type: 'basic', iconUrl: 'u', title: 'T', message: 'B', contextMessage: 'demo-box', priority: 2, requireInteraction: true, buttons: [{ title: 'Reply' }, { title: 'Open' }], silent: false });
  const p = notificationOptions({ kind: 'finished', title: '', body: 'x'.repeat(500), host: 'local', sessionId: null }, { iconUrl: 'u' });
  assert.equal('contextMessage' in p, false);
  assert.equal(p.title, 'Drover');
  assert.equal(p.priority, 1);
  assert.equal(p.requireInteraction, false);
  assert.equal('buttons' in p, false);
  assert.ok(p.message.length <= 200);
  assert.equal(notificationOptions({ kind: 'question', title: 'q' }, { iconUrl: 'u' }).requireInteraction, true);
  assert.ok(notificationOptions({ title: 'y'.repeat(300) }, { iconUrl: 'u' }).title.length <= 80);
});

test('overflowOptions', () => {
  assert.equal(overflowOptions(4, { iconUrl: 'u' }).message, '4 more alerts. Open the popup to see them.');
  assert.match(overflowOptions(1, { iconUrl: 'u' }).message, /^1 more alert\./);
  assert.equal(overflowOptions(2, { iconUrl: 'u' }).priority, 0);
});

test('a cut title or message never ends in half an emoji', () => {
  const o = notificationOptions({ id: 'n', title: `${'a'.repeat(78)}\u{1F680}bc`, body: `${'b'.repeat(198)}\u{1F680}cd` }, { iconUrl: 'i' });
  assert.equal(o.title, `${'a'.repeat(78)}…`);
  assert.equal(o.message, `${'b'.repeat(198)}…`);
});

function pollHarness(t) {
  const data = { [SESSION.NOTIF_CURSOR]: 'c1', [SESSION.NOTIF_SEEN]: [] };
  const created = [];
  globalThis.chrome = {
    runtime: { getURL: (p) => p },
    notifications: { create: async (id) => { created.push(id); } },
    storage: { session: {
      get: async (keys) => Object.fromEntries([keys].flat().map((k) => [k, data[k]])),
      set: async (writes) => { Object.assign(data, writes); },
      remove: async (keys) => { for (const k of [keys].flat()) delete data[k]; },
    } },
  };
  t.after(async () => { await resetNotificationCursor(); delete globalThis.chrome; });
  return { data, created };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const item = (id) => ({ id, kind: 'decision', title: id, host: 'local', sessionId: 's' });

test('a stream check during an alarm poll neither repeats an alert nor moves the cursor back', async (t) => {
  const { data, created } = pollHarness(t);
  const feed = { c1: { cursor: 'c2', items: [item('n1')] }, c2: { cursor: 'c2', items: [] } };
  const client = { origin: 'http://box-a:7337', op: async (_name, { since }) => { await tick(); return feed[since]; } };
  await Promise.all([pollNotifications(client, { notify: ALL }), pollNotifications(client, { notify: ALL })]);
  assert.deepEqual(created, ['drover|local|s|n1']);
  assert.equal(data[SESSION.NOTIF_CURSOR], 'c2');
});

test('a failed poll does not block the next, and a reset does not wait for a hung one', async (t) => {
  const { created } = pollHarness(t);
  const origin = 'http://box-a:7337';
  const good = { origin, op: async () => ({ cursor: 'c2', items: [item('n1')] }) };
  const failed = pollNotifications({ origin, op: async () => { throw new Error('offline'); } }, { notify: ALL });
  const next = pollNotifications(good, { notify: ALL });
  await assert.rejects(failed, /offline/);
  await next;
  assert.equal(created.length, 1);
  let release;
  const hung = pollNotifications({ origin, op: () => new Promise((resolve) => { release = resolve; }) }, { notify: ALL });
  await tick();
  const queued = pollNotifications(good, { notify: ALL });
  await resetNotificationCursor();
  assert.equal((await pollNotifications(good, { notify: ALL })).cursor, 'c2');
  release({ cursor: 'old', items: [] });
  assert.equal(await hung, null);
  assert.equal(await queued, null);
});

test('checks asked for while one runs share the next one, which uses the last caller\'s settings', async (t) => {
  const { data, created } = pollHarness(t);
  const origin = 'http://box-a:7337';
  let asked = 0, release;
  const slow = { origin, op: () => { asked++; return new Promise((resolve) => { release = resolve; }); } };
  const client = { origin, op: async () => { asked++; return { cursor: 'c3', items: [item('n2'), { ...item('n3'), kind: 'finished' }] }; } };
  const running = pollNotifications(slow, { notify: ALL });
  await tick();
  const burst = Array.from({ length: 20 }, () => pollNotifications(client, { notify: ALL }));
  burst.push(pollNotifications(client, { notify: { ...ALL, finished: false } }));
  release({ cursor: 'c2', items: [item('n1')] });
  await Promise.all([running, ...burst]);
  assert.equal(asked, 2, 'one check running, one for everything asked meanwhile');
  assert.deepEqual(created, ['drover|local|s|n1', 'drover|local|s|n2']);
  assert.equal(data[SESSION.NOTIF_CURSOR], 'c3');
});

for (const point of ['reply', 'write', 'create', 'settled', 'next check']) {
  test(`an alert that lands after a check has read the feed is raised once by the next check (${point})`, async (t) => {
    const { data, created } = pollHarness(t);
    data[SESSION.NOTIF_CURSOR] = '0';
    const feed = [item('n1')];
    let asked = 0, late = null;
    const land = (at) => {
      if (at !== point || late) return;
      feed.push(item('late'));
      late = pollNotifications(client, { notify: ALL });
    };
    const client = { origin: 'http://box-a:7337', op: async (_name, { since }) => {
      const mine = ++asked;
      const reply = { cursor: String(feed.length), items: feed.slice(Number(since)) };
      await tick();
      land(mine === 1 ? 'reply' : 'next check');
      return reply;
    } };
    const { set } = chrome.storage.session, { create } = chrome.notifications;
    chrome.storage.session.set = async (writes) => { land('write'); return set(writes); };
    chrome.notifications.create = async (id) => { land('create'); return create(id); };
    const first = pollNotifications(client, { notify: ALL });
    const second = point === 'next check' ? pollNotifications(client, { notify: ALL }) : null;
    await Promise.all([first, second]);
    land('settled');
    assert.ok(late, 'the alert landed');
    await late;
    assert.deepEqual(created, ['drover|local|s|n1', 'drover|local|s|late']);
    assert.equal(data[SESSION.NOTIF_CURSOR], '2');
  });
}

for (const finished of [true, false]) {
  test(`"finished" switched ${finished ? 'on' : 'off'} while the alarm's poll waits for the summary holds for the check it joins`, async (t) => {
    const { data, created } = pollHarness(t);
    data[SESSION.NOTIF_CURSOR] = '0';
    const stored = (on) => ({ baseUrl: 'http://box-a:7337', token: 'test-token', notify: { ...ALL, finished: on } });
    let settings = stored(!finished);
    chrome.storage.local = { get: async () => ({ [LOCAL.SETTINGS]: settings }) };
    const oldFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = oldFetch; });
    const feed = [], held = {};
    globalThis.fetch = async (url, init) => {
      const name = url.split('/').pop();
      const result = name === 'native.summary' ? { waiting: [] }
        : { cursor: String(feed.length), items: feed.slice(Number(JSON.parse(init.body).since)) };
      if (!(name in held)) await new Promise((resolve) => { held[name] = resolve; }); // the first of each waits
      return Response.json({ ok: true, result });
    };
    const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

    const alarm = pollOnce(); // reads the settings, then waits for the summary
    await settle();
    settings = stored(finished);
    feed.push(item('n1'));
    const running = checkNotifications();
    await settle();
    feed.push({ ...item('f1'), kind: 'finished' });
    const waiting = checkNotifications();
    await settle();
    held['native.summary'](); // the alarm's poll joins the waiting check
    await settle();
    held['native.notifications']();
    await Promise.all([alarm, running, waiting]);
    assert.deepEqual(created, ['drover|local|s|n1', ...(finished ? ['drover|local|s|f1'] : [])]);
  });
}
