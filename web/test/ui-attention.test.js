// "Needs you" from the server (ui/attention.js, ui/strips.js normalizeBoard): attention.count wins, the waiting and
// stalled split is shown, stalled items are listed, and an older daemon falls back to the waiting strips.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attentionOf, splitText, attentionRows, STALLED_KINDS } from '../ui/attention.js';
import { normalizeBoard } from '../ui/strips.js';

const strip = (key, lane) => ({ key, lane, host: 'local', id: key, sessionId: key, name: key, engine: 'claude', tail: [] });
const raw = (extra = {}) => ({ strips: [strip('a', 'wait'), strip('b', 'work')], hosts: [], totals: { waiting: 1 }, ...extra });

test('the server count is the count, never the strips', () => {
  const board = normalizeBoard(raw({ attention: { count: 7, waiting: 2, stalled: 5, oldestSince: '2026-12-16T10:00:00Z', items: [{ id: 'a', host: 'box-a', kind: 'decision', name: 'a' }, { id: 'z', host: 'box-a', kind: 'unsent-input', name: 'z' }] } }), 'box-a');
  const a = attentionOf({ board });
  assert.deepEqual([a.count, a.waiting, a.stalled, a.fromServer], [7, 2, 5, true]);
  assert.equal(splitText(a), '2 waiting · 5 stalled');
  assert.deepEqual(board.attention.items.map((i) => i.host), ['local', 'local'], 'the daemon\'s own host name is "local" in the UI');
});

test('only stalled: the waiting part is left out; nothing: no text', () => {
  assert.equal(splitText({ count: 3, waiting: 0, stalled: 3 }), '3 stalled');
  assert.equal(splitText({ count: 2, waiting: 2, stalled: 0 }), '2 waiting');
  assert.equal(splitText({ count: 0, waiting: 0, stalled: 0 }), '');
});

test('absent (an older daemon): today\'s count, the waiting strips', () => {
  const board = normalizeBoard(raw(), 'box-a');
  assert.equal('attention' in board, false);
  const a = attentionOf({ board });
  assert.deepEqual([a.count, a.waiting, a.stalled, a.fromServer], [1, 1, 0, false]);
  assert.equal(a.items.length, 1); assert.equal(a.items[0].id, 'a');
  assert.equal(attentionOf({ board: null, fleet: null, snapshot: null }).count, 0);
});

test('a malformed attention falls back, a zero count is a zero', () => {
  assert.equal(attentionOf({ board: normalizeBoard(raw({ attention: { count: 'many' } }), 'x') }).fromServer, false);
  const z = attentionOf({ board: normalizeBoard(raw({ attention: { count: 0, waiting: 0, stalled: 0, items: [] } }), 'x') });
  assert.equal(z.count, 0); assert.equal(z.fromServer, true);
});

test('the items: stalled ones are marked and worded', () => {
  const a = attentionOf({ board: normalizeBoard(raw({ attention: { count: 3, waiting: 1, stalled: 2, items: [{ id: '1', kind: 'decision', host: 'h' }, { id: '2', kind: 'owner-ask', host: 'h' }, { id: '3', kind: 'unfinished', host: 'h' }, { id: '4', kind: 'brand-new-kind', host: 'h' }] } }), 'h') });
  const rows = attentionRows(a);
  assert.deepEqual(rows.map((r) => r.stalled), [false, true, true, false]);
  assert.equal(rows[1].kindLabel, 'asked you, no answer yet');
  assert.equal(rows[3].kindLabel, 'brand-new-kind', 'an unknown kind is shown as it is, never dropped');
  assert.deepEqual([...STALLED_KINDS].sort(), ['owner-ask', 'unfinished', 'unsent-input']);
});

test('a count without a split derives it from the items', () => {
  const a = attentionOf({ board: normalizeBoard(raw({ attention: { count: 3, items: [{ id: '1', kind: 'question' }, { id: '2', kind: 'unsent-input' }, { id: '3', kind: 'owner-ask' }] } }), 'h') });
  assert.deepEqual([a.waiting, a.stalled], [1, 2]);
});
