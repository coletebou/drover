// A host whose read fails keeps its last good rows (core/api.js failedHostRow), and a board built from them keeps
// its agents, its totals and the fleet manager (core/native.js managerState, attentionOf, identityOf). This is the
// flap seen live: one timed-out sessions.list on the manager's host made that host's agents vanish, the total drop
// by them, and the manager read "down" with no host, so clients sent its ops to a daemon that has no manager.
import './isolate-cache.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const STATE = await mkdtemp(path.join(tmpdir(), 'drover-board-res-'));
process.env.DROVER_STATE = STATE;
const { failedHostRow } = await import('../core/api.js');
const native = await import('../core/native.js');
const where = await import('../core/manager-where.js');
const { buildBoard, buildSummary, managerState, attentionOf, identityOf } = native;

const NOW = Date.parse('2026-12-16T06:25:00Z');
const iso = (ms) => new Date(ms).toISOString();
const sess = (id, name, status = 'idle', extra = {}) => ({ id, sessionId: id, name, status, live: true, engine: 'claude', statusUpdatedAt: NOW - 60_000, ...extra });
const manager = { id: 'manager', name: 'manager', engine: 'openclaw', kind: 'openclaw', live: true, status: 'ready' };
const goodRow = (host, sessions, at = NOW - 20_000) => ({ host, ok: true, ms: 300, sessions, windows: [], notify: { items: [{ id: 'a1' }] }, ts: iso(at), asOf: iso(at) });

describe('a host row when its read failed', () => {
  test('keeps the sessions and windows of the last read that worked, marked stale with that read time', () => {
    const prev = goodRow('box-a', [sess('s1', 'one'), manager]);
    const row = failedHostRow('box-a', prev, { error: 'box-a: sessions.list timed out', ms: 25_000, now: NOW });
    assert.equal(row.ok, false); assert.equal(row.stale, true);
    assert.equal(row.asOf, prev.asOf, 'asOf is when the rows were read, not when the read failed');
    assert.equal(row.ts, iso(NOW));
    assert.deepEqual(row.sessions, prev.sessions);
    assert.equal(row.error, 'box-a: sessions.list timed out');
    assert.equal(row.notify, null, 'its alerts were delivered with the good read and are not sent again');
  });
  test('a second failure in a row still holds the same good read', () => {
    const prev = goodRow('box-a', [sess('s1', 'one')]);
    const once = failedHostRow('box-a', prev, { error: 'timed out', ms: 1, now: NOW });
    const twice = failedHostRow('box-a', once, { error: 'timed out again', ms: 1, now: NOW + 20_000 });
    assert.equal(twice.asOf, prev.asOf); assert.deepEqual(twice.sessions, prev.sessions); assert.equal(twice.error, 'timed out again');
  });
  test('nothing good behind it, or a read older than a day: the empty row, with the inventory file when there is one', () => {
    assert.deepEqual(failedHostRow('box-a', null, { error: 'down', ms: 5, now: NOW }), { host: 'box-a', ok: false, ms: 5, error: 'down', sessions: [], windows: [], fallback: null, ts: iso(NOW) });
    const old = failedHostRow('box-a', goodRow('box-a', [sess('s1', 'one')], NOW - 25 * 3600_000), { error: 'down', ms: 5, now: NOW });
    assert.equal(old.stale, undefined); assert.deepEqual(old.sessions, []);
    const inv = failedHostRow('box-a', null, { error: 'down', ms: 5, now: NOW, inventory: { source: 'tmux-inventory', ts: iso(NOW - 3600_000), windows: [{ target: 'main:1' }] } });
    assert.deepEqual(inv.windows, [{ target: 'main:1' }]); assert.deepEqual(inv.fallback, { source: 'tmux-inventory', ts: iso(NOW - 3600_000) });
  });
  test('an empty row that failed before is not a good read', () => {
    const empty = failedHostRow('box-a', null, { error: 'down', ms: 5, now: NOW - 1000 });
    assert.equal(failedHostRow('box-a', empty, { error: 'down', ms: 5, now: NOW }).stale, undefined);
  });
});

describe('the board across a failed read of the manager host', () => {
  const local = goodRow('local', [sess('l1', 'local one', 'busy'), sess('l2', 'local two')]);
  const before = { hosts: [local, goodRow('box-a', [sess('s1', 'remote one'), manager])] };
  const during = { hosts: [local, failedHostRow('box-a', before.hosts[1], { error: 'box-a: sessions.list timed out', ms: 25_000, now: NOW })] };

  test('totals and strips do not drop, the host says it is stale, and the manager keeps its host', () => {
    const a = buildBoard(before, [], { now: NOW }), b = buildBoard(during, [], { now: NOW });
    assert.equal(b.strips.length, a.strips.length, 'no agent vanished');
    assert.deepEqual(b.totals, a.totals);
    assert.deepEqual(a.manager, { up: true, host: 'box-a', status: 'ready', reachable: true, lastSeenAt: before.hosts[1].asOf, lastNoteAt: null });
    assert.deepEqual(b.manager, { up: true, host: 'box-a', status: 'ready', reachable: false, lastSeenAt: before.hosts[1].asOf, lastNoteAt: null });
    const row = b.hosts.find((h) => h.name === 'box-a');
    assert.equal(row.up, false); assert.equal(row.stale, true); assert.equal(row.asOf, before.hosts[1].asOf); assert.match(row.error, /timed out/);
    assert.ok(b.strips.filter((s) => s.host === 'box-a').every((s) => s.stale === true), 'its strips say they are from the last good read');
    assert.ok(b.strips.filter((s) => s.host === 'local').every((s) => s.stale === undefined));
    assert.equal(a.hosts.find((h) => h.name === 'box-a').stale, undefined);
    const sum = buildSummary(during, [], { now: NOW });
    assert.equal(sum.manager.host, 'box-a'); assert.equal(sum.manager.reachable, false);
    assert.equal(sum.hosts.find((h) => h.name === 'box-a').stale, true);
  });

  test('with no row to find it in, the manager is where it was last seen; reachable says whether that host answered', () => {
    const last = { host: 'box-a', status: 'ready', seenAt: iso(NOW - 600_000) };
    const gone = { hosts: [local] };                                            // the probe took box-a out of the fleet read
    assert.deepEqual(managerState(gone, last), { up: false, host: 'box-a', status: null, reachable: false, lastSeenAt: last.seenAt });
    const answeredWithout = { hosts: [local, goodRow('box-a', [sess('s1', 'remote one')])] };
    assert.deepEqual(managerState(answeredWithout, last), { up: false, host: 'box-a', status: null, reachable: true, lastSeenAt: last.seenAt }, 'the host answered and has no manager: down, not unreachable');
    const emptyFailure = { hosts: [local, failedHostRow('box-a', null, { error: 'down', ms: 1, now: NOW })] };
    assert.equal(managerState(emptyFailure, last).reachable, false);
    assert.deepEqual(managerState(gone, null), { up: false, host: null });
  });

  test('a gateway that is down on a host that answered is down there, not unknown', () => {
    const down = { hosts: [goodRow('box-a', [{ ...manager, live: false, status: 'down' }])] };
    assert.deepEqual(managerState(down, null), { up: false, host: 'box-a', status: 'down', reachable: true, lastSeenAt: null });
  });

  test('the first fresh sighting wins over a stale one elsewhere', () => {
    const two = { hosts: [failedHostRow('box-b', goodRow('box-b', [manager]), { error: 'x', ms: 1, now: NOW }), goodRow('box-a', [manager])] };
    assert.equal(managerState(two).host, 'box-a'); assert.equal(managerState(two).reachable, true);
  });
});

describe('where the manager was last seen', () => {
  test('is remembered in the state dir and read back by a new process', async () => {
    where._reset();
    assert.equal(await where.get(), null);
    await where.seen('box-a', { status: 'ready', at: NOW });
    assert.deepEqual(await where.get(), { host: 'box-a', status: 'ready', seenAt: iso(NOW) });
    assert.deepEqual(JSON.parse(await readFile(path.join(STATE, 'manager-host.json'), 'utf8')), { host: 'box-a', status: 'ready', seenAt: iso(NOW) });
    await where.seen('box-a', { status: 'busy', at: NOW + 5_000 });               // same host, seconds later: memory only
    assert.equal(JSON.parse(await readFile(path.join(STATE, 'manager-host.json'), 'utf8')).seenAt, iso(NOW));
    await where.seen('box-a', { status: 'busy', at: NOW + 61_000 });              // a minute later: written again
    assert.equal(JSON.parse(await readFile(path.join(STATE, 'manager-host.json'), 'utf8')).seenAt, iso(NOW + 61_000));
    where._reset();                                                             // a restarted daemon
    assert.equal((await where.get()).host, 'box-a');
    await where.seen('', {}); assert.equal((await where.get()).host, 'box-a', 'no host is not a sighting');
  });

  test('native.board remembers a manager seen fresh and reports it through a failed read', async () => {
    where._reset(); await rm(path.join(STATE, 'manager-host.json'), { force: true });
    const good = { hosts: [goodRow('box-a', [manager], Date.now() - 1000)] };
    let fleet = good;
    const was = native._deps.dispatch;
    native._deps.dispatch = async (op) => (op === 'fleet.summary' ? fleet : op === 'notify.recent' ? { items: [] } : []);
    try {
      const a = await native.ops['native.board']();
      assert.equal(a.manager.host, 'box-a'); assert.equal(a.manager.reachable, true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await where.get())?.host, 'box-a');
      fleet = { hosts: [] };                                                     // nothing answered at all
      const b = await native.ops['native.board']();
      assert.equal(b.manager.up, false); assert.equal(b.manager.host, 'box-a'); assert.equal(b.manager.reachable, false);
      const s = await native.ops['native.summary']();
      assert.equal(s.manager.host, 'box-a');
    } finally { native._deps.dispatch = was; }
  });
});

describe('attention: one needs-you number', () => {
  const item = (id, kind, since, host = 'local') => ({ id, name: id, host, engine: 'claude', kind, since: since ? iso(since) : null, headline: id });
  test('waiting plus the stalled work that is not already waiting, one per session, waiting first, oldest first', () => {
    const a = attentionOf(
      [item('w2', 'decision', NOW - 1000), item('w1', 'question', NOW - 9000)],
      [item('s2', 'owner-ask', NOW - 5000), item('w1', 'owner-ask', NOW - 9000), item('s1', 'unsent-input', NOW - 86400_000), item('s2', 'unfinished', NOW - 4000), item('s3', 'owner-ask', null)]);
    assert.equal(a.count, 5); assert.equal(a.waiting, 2); assert.equal(a.stalled, 3);
    assert.deepEqual(a.items.map((x) => x.id), ['w1', 'w2', 's1', 's2', 's3']);
    assert.equal(a.items.find((x) => x.id === 's2').kind, 'owner-ask', 'a session stalled twice counts once, as its first stall');
    assert.equal(a.oldestSince, iso(NOW - 86400_000));
    assert.deepEqual(attentionOf([], []), { count: 0, waiting: 0, stalled: 0, oldestSince: null, items: [] });
  });
  test('the same id on two hosts is two sessions; items are capped at 50 and the counts are not', () => {
    assert.equal(attentionOf([item('x', 'decision', NOW, 'box-a')], [item('x', 'owner-ask', NOW, 'box-b')]).count, 2);
    const many = attentionOf([], Array.from({ length: 70 }, (_, i) => item(`s${i}`, 'owner-ask', NOW - i)));
    assert.equal(many.count, 70); assert.equal(many.stalled, 70); assert.equal(many.items.length, 50);
  });
  test('the board and the summary agree, and count stalls no surface used to show', () => {
    const fleet = { hosts: [{ ...goodRow('local', [sess('quiet', 'asked and went quiet'), sess('busy', 'working', 'busy')]),
      stalls: [{ kind: 'owner-ask', host: 'local', id: 'quiet', sessionId: 'quiet', name: 'asked and went quiet', engine: 'claude', tmux: 'main:3', since: NOW - 3 * 86400_000, minutes: 4320, text: 'Which of ~/code/secret-project/a or b?' }] }] };
    const board = buildBoard(fleet, [], { now: NOW }), sum = buildSummary(fleet, [], { now: NOW });
    assert.equal(board.totals.waiting, 0, 'the waiting lane alone says nothing waits');
    assert.equal(board.attention.count, 1); assert.equal(sum.attention.count, 1);
    assert.deepEqual(board.attention.items, sum.attention.items);
    assert.deepEqual(sum.attention.items[0], { id: 'quiet', name: 'asked and went quiet', host: 'local', engine: 'claude', kind: 'owner-ask', since: iso(NOW - 3 * 86400_000), headline: 'Which of a or b?' });
    assert.ok(!/secret-project|main:3/.test(JSON.stringify(sum.attention)), 'no path and no window in an attention item');
  });
  test('a held message is its own kind', () => {
    const fleet = { hosts: [{ ...goodRow('local', [sess('h1', 'held one', 'idle', { tmux: 'main:1' })]), windows: [{ target: 'main:1', session: 'main', index: 1, agent: { sessionId: 'h1' }, held: true, heldFrom: 'peer', screen: { state: 'idle' }, tail: [] }] }] };
    const b = buildBoard(fleet, [], { now: NOW });
    assert.equal(b.attention.waiting, 1); assert.equal(b.attention.items[0].kind, 'held');
  });
});

describe('a host is stale only when its rows are old or its read failed', () => {
  const swr = { hit: true, stale: true, refreshing: true };   // what the cache says of any row past its 15 s time
  const hostOf = (built, name) => built.hosts.find((h) => h.name === name);
  test('a cached row being refreshed behind the answer is not stale: the board and the summary agree', () => {
    const fleet = { hosts: [{ ...goodRow('box-a', [sess('s1', 'one')], NOW - 20_000), cache: swr }] };
    for (const built of [buildBoard(fleet, [], { now: NOW }), buildSummary(fleet, [], { now: NOW })]) {
      assert.equal(hostOf(built, 'box-a').stale, undefined);
      assert.equal(hostOf(built, 'box-a').asOf, iso(NOW - 20_000), 'its read time is still sent');
    }
  });
  test('the same row more than a minute old is stale, and so is one with no read time', () => {
    const old = { hosts: [{ ...goodRow('box-a', [sess('s1', 'one')], NOW - native.STALE_AFTER_MS - 1000), cache: swr }] };
    assert.equal(hostOf(buildBoard(old, [], { now: NOW }), 'box-a').stale, true);
    assert.equal(hostOf(buildSummary(old, [], { now: NOW }), 'box-a').stale, true);
    const undated = { hosts: [{ host: 'box-b', ok: true, sessions: [], windows: [], cache: swr }] };
    assert.equal(hostOf(buildBoard(undated, [], { now: NOW }), 'box-b').stale, true);
  });
  test('a failed read and the inventory file are stale whatever their age', () => {
    const failed = failedHostRow('box-a', goodRow('box-a', [sess('s1', 'one')], NOW - 5000), { error: 'box-a: sessions.list timed out', ms: 25_000, now: NOW });
    assert.equal(hostOf(buildBoard({ hosts: [failed] }, [], { now: NOW }), 'box-a').stale, true);
    const inventory = { host: 'box-c', ok: false, sessions: [], windows: [], error: 'down', fallback: { ts: iso(NOW - 3000) } };
    assert.equal(hostOf(buildSummary({ hosts: [inventory] }, [], { now: NOW }), 'box-c').stale, true);
  });
});

describe('identity: one name for a session everywhere', () => {
  test('title, the folder (never the path), host, and the window on the board only', () => {
    const st = { name: 'Tidy the release notes', id: 'abc12345', cwd: '/Users/x/code/demo-app/', tmux: 'work:3' };
    assert.deepEqual(identityOf(st, 'box-a', { window: true }), { title: 'Tidy the release notes', folder: 'demo-app', host: 'box-a', window: 'work:3' });
    assert.deepEqual(identityOf(st, 'box-a'), { title: 'Tidy the release notes', folder: 'demo-app', host: 'box-a' });
    assert.deepEqual(identityOf(st, 'box-a', { window: true, pathless: true }), { title: 'Tidy the release notes', host: 'box-a' });
    assert.deepEqual(identityOf({ id: 'abc1234567', name: '' }, 'local'), { title: 'abc12345', host: 'local' }, 'no title: the short id; no cwd: no folder');
  });
  test('every board strip carries one', () => {
    const b = buildBoard({ hosts: [goodRow('box-a', [sess('s1', 'one', 'idle', { cwd: '/home/u/code/webapp' })])] }, [], { now: NOW });
    assert.deepEqual(b.strips[0].identity, { title: 'one', folder: 'webapp', host: 'box-a' });
  });
});
