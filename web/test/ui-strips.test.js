// strips.js applyActivity: an `activity` event moves the board's strip at once (its lane, glyph and request).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyActivity, laneOfState, normalizeBoard } from '../ui/strips.js';

const board = () => normalizeBoard({ strips: [
  { key: 'studio|s1', id: 's1', host: 'studio', kind: 'session', engine: 'claude', lane: 'idle', tmux: 'work:1' },
  { key: 'devbox|s1', id: 's1', host: 'devbox', kind: 'session', engine: 'claude', lane: 'idle' },
  { key: 'studio|work:3', id: 'work:3', host: 'studio', kind: 'window', engine: null, lane: 'idle', tmux: 'work:3' },
] }, 'studio');

test('laneOfState: needs you waits, working works, the rest is idle', () => {
  assert.deepEqual(['needs-you', 'working', 'idle', 'error', 'ended', 'unknown'].map(laneOfState), ['wait', 'work', 'idle', 'idle', 'idle', 'idle']);
});

test('applyActivity finds the strip by host and id, the front host as local, and moves its lane', () => {
  const b = board();
  const s = applyActivity(b, { host: 'studio', id: 's1', activity: { state: 'needs-you', request: { id: 'rq_1', kind: 'approval' } } }, 'studio');
  assert.equal(s.key, 'studio|s1');
  assert.equal(s.lane, 'wait');
  assert.equal(s.activity.request.id, 'rq_1');
  assert.equal(b.strips[1].lane, 'idle', 'the same id on another host is another session');
  assert.equal(applyActivity(b, { host: 'devbox', id: 's1', activity: { state: 'working' } }, 'studio').lane, 'work');
});

test('applyActivity reaches a window agent by its window target, and ignores what it cannot place', () => {
  const b = board();
  assert.equal(applyActivity(b, { host: 'studio', id: 'work:3', activity: { state: 'working' } }, 'studio').key, 'studio|work:3');
  assert.equal(applyActivity(b, { host: 'studio', id: 'nope', activity: { state: 'working' } }, 'studio'), null);
  assert.equal(applyActivity(b, { host: 'studio', id: 's1' }, 'studio'), null, 'no activity, no change');
  assert.equal(applyActivity(null, { host: 'studio', id: 's1', activity: { state: 'idle' } }, 'studio'), null);
});

test('applyActivity: a strip that stops needing you drops the dialog its last read saw', () => {
  const b = normalizeBoard({ strips: [{ key: 'studio|s1', id: 's1', host: 'studio', kind: 'session', engine: 'claude', lane: 'wait', screen: 'dialog', ask: { label: 'needs a decision', text: 'Do you want to proceed?' }, dialog: { question: 'Do you want to proceed?' }, hash: 'abc', keys: ['1'], answer: 'keys' }] }, 'studio');
  const s = applyActivity(b, { host: 'studio', id: 's1', activity: { state: 'working' } }, 'studio');
  assert.equal(s.lane, 'work');
  for (const k of ['ask', 'dialog', 'hash', 'keys', 'answer']) assert.equal(s[k], undefined, k);
  assert.equal(s.screen, null);
});
