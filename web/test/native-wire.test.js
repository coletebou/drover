// The wire the native clients, the TUI and Drover Deck read: a forced native.board or native.summary reads the fleet
// anew (fleet.summary's own cache too), the writes that start or end a session drop the cached boards, the strips and
// summary items carry a session's status caveats (statusStale, statusReconciled), and an HTTP error carries the
// structured elsewhere hint. A temp state dir, a stubbed fleet and stubbed ops; no ssh, tmux or real agent.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-native-wire-'));
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await mkdir(process.env.DROVER_STATE, { recursive: true });
await writeFile(process.env.DROVER_EVENTS, '');

const api = await import('../core/api.js');
const native = await import('../core/native.js');

const NOW = Date.parse('2026-12-06T12:00:00Z');
const sess = (id, name, status, extra = {}) => ({ id, sessionId: id, name, live: true, status, engine: 'claude', tmux: `demo:@1${id.slice(-1)}.%1`, statusUpdatedAt: NOW - 60_000, ...extra });
const fleetOf = () => ({
  ts: NOW,
  hosts: [{
    host: 'local', ok: true,
    sessions: [
      sess('s1', 'demo-stale', 'busy', { statusStale: true }),
      sess('s2', 'demo-fixed', 'idle', { statusReconciled: { from: 'busy', why: 'the registry said busy with no status change for 180 min, and the screen is idle' } }),
      sess('s3', 'demo-plain', 'busy'),
    ],
    windows: [],
  }],
});

describe('status caveats on the board and the summary', () => {
  test('a strip carries statusStale and statusReconciled from its session record; a plain one carries neither', () => {
    const b = native.buildBoard(fleetOf(), [], { now: NOW });
    const by = Object.fromEntries(b.strips.map((s) => [s.id, s]));
    assert.equal(by.s1.statusStale, true);
    assert.equal(by.s1.lane, 'work', 'a stale busy session still shows as working');
    assert.deepEqual(by.s2.statusReconciled, { from: 'busy', why: 'the registry said busy with no status change for 180 min, and the screen is idle' });
    assert.equal(by.s2.lane, 'idle');
    assert.equal('statusStale' in by.s3, false);
    assert.equal('statusReconciled' in by.s3, false);
  });
  test('the summary\'s working items carry statusStale', () => {
    const s = native.buildSummary(fleetOf(), [], { now: NOW });
    const by = Object.fromEntries(s.working.map((w) => [w.id, w]));
    assert.equal(by.s1.statusStale, true);
    assert.equal('statusStale' in by.s3, false);
  });
  test('statusCaveats cleans the why and ignores a missing session', () => {
    const byId = new Map([['x', { statusReconciled: { from: 'busy', why: 'idle in /home/someone/code/demo\x1b[1m' } }]]);
    assert.deepEqual(native.statusCaveats({ id: 'x' }, byId), { statusReconciled: { from: 'busy', why: 'idle in ~/code/demo' } });
    assert.deepEqual(native.statusCaveats({ id: 'nobody' }, byId), {});
    assert.deepEqual(native.statusCaveats({ id: 'x' }, null), {});
  });
});

describe('fresh reads and invalidation', () => {
  const saved = { dispatch: native._deps.dispatch, now: native._deps.now };
  const calls = [];
  before(() => {
    native._deps.now = () => NOW;
    native._deps.dispatch = async (op, args) => {
      calls.push({ op, args });
      if (op === 'fleet.summary') return fleetOf();
      if (op === 'notify.recent') return { items: [] };
      if (op === 'openclaw.feed') return [];
      throw new Error(`unexpected ${op}`);
    };
  });
  after(() => Object.assign(native._deps, saved));
  const fleetCalls = () => calls.filter((c) => c.op === 'fleet.summary');

  for (const op of ['native.board', 'native.summary']) {
    test(`${op}: fresh: true reaches fleet.summary; a cached read does not ask again`, async () => {
      calls.length = 0;
      await api.dispatchCached(op, { fresh: true });
      assert.deepEqual(fleetCalls().map((c) => c.args), [{ fresh: true }], 'the forced read passes fresh on');
      await api.dispatchCached(op, {});
      assert.equal(fleetCalls().length, 1, 'served from the cache');
      await api.dispatchCached(op, { fresh: 'true' });
      assert.deepEqual(fleetCalls().map((c) => c.args), [{ fresh: true }, { fresh: true }], 'a query-string fresh counts too');
    });
  }

  test('an unforced miss asks fleet.summary without fresh', async () => {
    api.cache.invalidate('native.');
    calls.length = 0;
    await api.dispatchCached('native.board', {});
    assert.deepEqual(fleetCalls().map((c) => c.args), [{}]);
  });

  for (const op of ['launch.start', 'tmux.new', 'tmux.kill', 'headless.stop']) {
    test(`${op} drops the cached native boards`, async () => {
      const real = api.local[op];
      api.local[op] = async () => ({ ok: true });
      try {
        await api.dispatchCached('native.board', { fresh: true });
        await api.dispatchCached('native.summary', { fresh: true });
        calls.length = 0;
        await api.dispatchCached('native.board', {});
        await api.dispatchCached('native.summary', {});
        assert.equal(fleetCalls().length, 0, 'both cached before the write');
        await api.dispatchRecorded(op, { target: 'demo:1', id: 'demo', actor: 'test' });
        await api.dispatchCached('native.board', {});
        await api.dispatchCached('native.summary', {});
        assert.equal(fleetCalls().length, 2, 'both read again after it');
      } finally { api.local[op] = real; }
    });
  }
});

describe('an HTTP error carries elsewhere', () => {
  let srv, base, longLived;
  const real = api.local['sessions.message'];
  before(async () => {
    longLived = api.cache.markLongLived(false);
    srv = await (await import('../server/http.js')).startServer({ port: 0 });
    base = srv.url.replace(/\/$/, '');
  });
  after(async () => {
    api.local['sessions.message'] = real;
    api.cache.markLongLived(longLived);
    await new Promise((r) => { srv?.server.close(r); srv?.server.closeAllConnections?.(); });
  });
  const post = (op, body) => fetch(`${base}/api/op/${op}`, { method: 'POST', headers: { authorization: `Bearer ${srv.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test('a session not found here but live on box-b: 404 with the message and elsewhere [{ host, route, id, name }]', async () => {
    const elsewhere = [{ host: 'box-b', route: 'box-b', id: '7f3c9a10-aaaa', name: 'deploy-fix' }];
    api.local['sessions.message'] = async () => { throw Object.assign(new Error('session not found (asked box-a); the board last saw a live session "deploy-fix" on box-b: resend with host "box-b"'), { elsewhere }); };
    const r = await post('sessions.message', { id: 'deploy-fix', text: 'hello' });
    assert.equal(r.status, 404);
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /resend with host "box-b"/);
    assert.deepEqual(body.elsewhere, elsewhere);
  });
  test('an error with no elsewhere has no elsewhere key', async () => {
    api.local['sessions.message'] = async () => { throw new Error('session not found'); };
    const body = await (await post('sessions.message', { id: 'nobody', text: 'hello' })).json();
    assert.equal('elsewhere' in body, false);
  });
});
