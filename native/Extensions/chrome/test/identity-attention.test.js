// One identity per session, and "needs you" as ONE number computed by the daemon (native/CONTRACT.md sections 1, 3, 7).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { folderOf, normalizeIdentity, identityOf, promptIdentity } from '../lib/identity.js';
import { normalizeAttention, attentionCount, attentionSplit, stalledItems } from '../lib/attention.js';
import { normalizeSummary, normalizeBoard, managerState } from '../lib/summary.js';
import { badgeFor, BADGE_COLORS } from '../lib/badge.js';
import { boardModel } from '../lib/board.js';
import { promptRow, promptsCoverage } from '../lib/prompts.js';

const identity = { title: 'Tidy the release notes', folder: 'demo-app', host: 'box-a', window: 'work:3' };
const attention = {
  count: 7, waiting: 2, stalled: 5, oldestSince: '2026-12-16T10:00:00.000Z',
  items: [
    { id: 'w1', name: 'build', host: 'box-a', engine: 'claude', kind: 'decision', since: '2026-12-16T10:00:00.000Z', headline: 'Run the migration?', identity },
    { id: 'st1', name: 'docs', host: 'box-b', engine: 'codex', kind: 'unfinished', since: '2026-12-16T09:00:00.000Z', headline: 'stopped mid-task' },
    { id: 'st2', name: 'api', host: 'box-a', engine: 'claude', kind: 'unsent-input', since: null, headline: '' },
  ],
};

test('folderOf is the last part of the directory', () => {
  assert.equal(folderOf('~/code/demo'), 'demo');
  assert.equal(folderOf('C:\\work\\demo\\'), 'demo');
  assert.equal(folderOf(''), '');
  assert.equal(folderOf(null), '');
});

test('identity: title on top, folder · host under it; the window only where there is room', () => {
  assert.deepEqual(normalizeIdentity(identity), identity);
  assert.equal(normalizeIdentity({}), null);
  assert.equal(normalizeIdentity('x'), null);
  const a = identityOf({ name: 'old name', host: 'box-a', identity });
  assert.deepEqual([a.primary, a.secondary], ['Tidy the release notes', 'demo-app · box-a']);
  assert.equal(identityOf({ name: 'x', host: 'box-a', identity }, { window: true }).secondary, 'demo-app · box-a · work:3');
});

test('identity: without it the row shows what it always showed (the name and the host)', () => {
  const a = identityOf({ id: 'abcdef123456789', name: 'build', host: 'box-a' });
  assert.deepEqual([a.primary, a.secondary], ['build', 'box-a']);
  assert.equal(identityOf({ id: 'abcdef123456789', host: 'local' }).primary, 'abcdef123456');
});

test('a prompt row and its session read the same: sessionTitle ?? label, then folder · host', () => {
  const named = promptIdentity({ sessionTitle: 'Tidy the release notes', label: 'work', project: 'demo', cwd: '~/code/other', host: 'box-a' });
  assert.deepEqual([named.primary, named.secondary, named.hasIdentity], ['Tidy the release notes', 'demo · box-a', true]);
  assert.equal(promptIdentity({ sessionTitle: 'T', cwd: '~/code/other', host: 'box-a' }).secondary, 'other · box-a', 'the folder comes from the cwd without a project');
  const viaIdentity = promptIdentity({ label: 'work', identity, host: 'box-z' });
  assert.deepEqual([viaIdentity.primary, viaIdentity.secondary], ['Tidy the release notes', 'demo-app · box-a']);
  const plain = promptIdentity({ label: 'work', project: 'demo', host: 'box-a' });
  assert.deepEqual([plain.primary, plain.hasIdentity], ['work', false]);
});

test('promptRow: with a session title the row shows the title and folder · host; without it, exactly what it did', () => {
  const rec = { id: 'p1', ts: '2026-12-16T11:58:00Z', host: 'box-a', engine: 'claude', project: 'demo', label: 'work', via: 'queued', text: 'hi' };
  const old = promptRow(rec, { now: Date.parse('2026-12-16T12:00:00Z'), utc: true });
  assert.equal(old.meta, '11:58 · box-a · claude · demo · queued');
  assert.equal(old.title, '');
  const named = promptRow({ ...rec, sessionTitle: 'Tidy the release notes' }, { now: Date.parse('2026-12-16T12:00:00Z'), utc: true });
  assert.equal(named.title, 'Tidy the release notes');
  assert.equal(named.meta, '11:58 · demo · box-a · claude · queued');
});

test('attention: the daemon number, the split, and the items; junk is dropped', () => {
  const a = normalizeAttention(attention);
  assert.deepEqual([a.count, a.waiting, a.stalled, a.oldestSince], [7, 2, 5, '2026-12-16T10:00:00.000Z']);
  assert.equal(a.items.length, 3);
  assert.deepEqual(a.items[0].identity, identity);
  assert.equal(normalizeAttention(null), null);
  assert.equal(normalizeAttention({ items: [] }), null, 'no count, no attention');
  assert.equal(normalizeAttention({ count: 1, items: [{ id: '' }, null, { id: 'a', kind: 'weird' }] }).items[0].kind, 'unfinished');
  assert.equal(normalizeAttention({ count: 4, items: [{ id: 'a', kind: 'held' }] }).waiting, 1, 'the split is derived when absent');
});

test('attention count: the daemon number when present, the waiting total otherwise, never a client count', () => {
  const withIt = normalizeSummary({ totals: { waiting: 2, working: 1, idle: 0 }, waiting: [{ id: 'w1', host: 'box-a' }, { id: 'w2' }], attention });
  assert.equal(attentionCount(withIt), 7);
  assert.equal(attentionSplit(withIt), '2 waiting · 5 stalled');
  const old = normalizeSummary({ totals: { waiting: 2, working: 1, idle: 0 }, waiting: [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }] });
  assert.equal(attentionCount(old), 2, 'the server total, not the 3 rows');
  assert.equal(attentionSplit(old), '');
  assert.equal(attentionSplit({ attention: { ...attention, stalled: 0 } }), '');
  assert.equal(attentionCount(null), 0);
});

test('stalled items are the attention items that are not already in the waiting lane', () => {
  const data = normalizeSummary({ totals: { waiting: 1 }, waiting: [{ id: 'w1', host: 'box-a' }], attention });
  assert.deepEqual(stalledItems(data).map((i) => i.id), ['st1', 'st2']);
  assert.deepEqual(stalledItems(normalizeSummary({})), []);
});

test('the badge shows the daemon number with the split in its tooltip, and the waiting total without it', () => {
  const data = normalizeSummary({ totals: { waiting: 2, working: 3, idle: 4 }, attention });
  const b = badgeFor({ configured: true, data, error: null });
  assert.equal(b.text, '7');
  assert.equal(b.color, BADGE_COLORS.waiting);
  assert.equal(b.title, 'Drover: 7 need you (2 waiting, 5 stalled), 3 working, 4 idle');
  // Nothing waiting but stalled work still lights the badge.
  const stalledOnly = normalizeSummary({ totals: { waiting: 0, working: 0, idle: 1 }, attention: { count: 3, waiting: 0, stalled: 3, items: [] } });
  assert.equal(badgeFor({ configured: true, data: stalledOnly, error: null }).text, '3');
  // A daemon from before the field: today's behaviour.
  const old = normalizeSummary({ totals: { waiting: 2, working: 3, idle: 4 } });
  const o = badgeFor({ configured: true, data: old, error: null });
  assert.deepEqual([o.text, o.title], ['2', 'Drover: 2 waiting, 3 working, 4 idle']);
  // A host that did not answer is named in the tooltip.
  const stale = normalizeSummary({ totals: { waiting: 0 }, hosts: [{ name: 'box-a', up: false, stale: true, asOf: '2026-12-16T11:57:00Z' }] });
  assert.match(badgeFor({ configured: true, data: stale, error: null, now: Date.parse('2026-12-16T12:00:00Z') }).title, /box-a: last known 3 min ago/);
});

test('hosts keep their freshness fields; a strip of a stale host and identity survive normalisation', () => {
  const s = normalizeSummary({ hosts: [{ name: 'box-a', up: false, waiting: 0, working: 1, idle: 3, stale: true, asOf: '2026-12-16T06:23:10.000Z', error: 'box-a: sessions.list timed out' }, { name: 'box-b', up: true }],
    working: [{ id: 'k1', name: 'build', host: 'box-a', stale: true, identity }] });
  assert.deepEqual(s.hosts[0], { name: 'box-a', up: false, waiting: 0, working: 1, idle: 3, stale: true, asOf: '2026-12-16T06:23:10.000Z', error: 'box-a: sessions.list timed out' });
  assert.deepEqual(s.hosts[1], { name: 'box-b', up: true, waiting: 0, working: 0, idle: 0 });
  assert.equal(s.working[0].stale, true);
  assert.deepEqual(s.working[0].identity, identity);
  const b = normalizeBoard({ hosts: [{ name: 'box-a', stale: true, asOf: '2026-12-16T06:23:10.000Z' }], strips: [{ id: 'x', host: 'box-a', lane: 'work', stale: true, identity }], attention });
  assert.equal(b.hosts[0].stale, true);
  assert.equal(b.strips[0].stale, true);
  assert.deepEqual(b.strips[0].identity, identity);
  assert.equal(b.attention.count, 7);
  // The popup's host rows say how old a stale host's rows are.
  const m = boardModel({ at: Date.parse('2026-12-16T12:00:00Z'), data: s, error: null }, Date.parse('2026-12-16T12:00:00Z'));
  assert.equal(m.hosts[0].stale, true);
  assert.match(m.hosts[0].label, /^last known /);
  assert.equal(m.hosts[1].label, '');
});

test('the manager: its host is sticky, unreachable keeps the last known, and an unknown host is not a missing session', () => {
  assert.deepEqual(managerState({ up: true, host: 'box-a' }), { state: 'up', host: 'box-a', label: '' });
  const un = managerState({ up: true, host: 'box-a', reachable: false });
  assert.deepEqual([un.state, un.host, un.label], ['unreachable', 'box-a', 'Manager host box-a unreachable, retrying']);
  assert.equal(managerState({ up: false, host: 'box-a', reachable: true }).state, 'down');
  assert.equal(managerState({ up: false, host: null }).state, 'unknown');
  assert.equal(managerState({ up: true, host: 'local' }).host, '', 'local needs no host arg');
  assert.equal(managerState(null).state, 'none');
  const board = normalizeBoard({ manager: { up: false, host: 'box-a', status: 'down', reachable: false, lastSeenAt: '2026-12-16T11:00:00.000Z' } });
  assert.deepEqual([board.manager.host, board.manager.reachable, board.manager.lastSeenAt], ['box-a', false, '2026-12-16T11:00:00.000Z']);
  assert.equal(normalizeBoard({ manager: { up: false, host: null } }).manager.host, null, 'never seen');
  assert.equal(normalizeBoard({ manager: { up: true } }).manager.host, 'local', 'a daemon with no host field is its own manager, as before');
  assert.equal(normalizeSummary({ manager: { up: false, host: null } }).manager.host, null);
  assert.equal('host' in normalizeSummary({ manager: { up: true } }).manager, false);
});

test('prompts coverage: names the hosts that did not answer and keeps the rows', () => {
  const full = promptsCoverage({ prompts: [], perHost: [{ host: 'box-a', ok: true }, { host: 'box-b', ok: true }] });
  assert.deepEqual([full.partial, full.text], [false, '']);
  const one = promptsCoverage({ partial: true, perHost: [{ host: 'box-a', ok: true }, { host: 'box-b', ok: false, error: 'timed out' }] });
  assert.deepEqual([one.partial, one.text, one.missing], [true, 'box-b did not answer', [{ host: 'box-b', error: 'timed out' }]]);
  assert.equal(promptsCoverage({ perHost: [{ host: 'a', ok: false }, { host: 'b', ok: false }, { host: 'c', ok: false }] }).text, '3 hosts did not answer (a, b, c)');
  assert.equal(promptsCoverage({ partial: true }).text, 'Some hosts did not answer');
  assert.equal(promptsCoverage(null).partial, false);
});
