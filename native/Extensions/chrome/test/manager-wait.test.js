// Manager chat while a reply is due: the timer, the polling fallback when no event arrives, sweep wording, and
// errors that never say "session not found" for a manager whose host is unknown or unreachable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { managerInit, managerReduce, managerBusy, waitingText, catchUpDue, sweepNote, sweepRequested, managerErrorText, MANAGER_SILENT_MS, MANAGER_POLL_MS } from '../lib/manager.js';

test('after sending, the question is there at once and the reply slot is pending', () => {
  const s = managerReduce(managerInit(), { type: 'send', text: 'Who is waiting on me?' });
  assert.deepEqual(s.turns.map((t) => [t.role, t.text, Boolean(t.local)]), [['user', 'Who is waiting on me?', true], ['assistant', '', true]]);
  assert.equal(managerBusy(s), true);
});

test('the timer reads "Thinking… 12 s", then "Writing…" once text streams', () => {
  assert.equal(waitingText(12_400), 'Thinking… 12 s');
  assert.equal(waitingText(0), 'Thinking… 0 s');
  assert.equal(waitingText(65_000, { streaming: true }), 'Writing… 65 s');
});

test('polling fallback: with a live stream, only after 20 s of silence; without one, every 3 s', () => {
  const sentAt = 1_000_000;
  const due = (now, extra = {}) => catchUpDue({ now, sentAt, lastEventAt: 0, lastPollAt: 0, live: true, ...extra });
  assert.equal(MANAGER_SILENT_MS, 20_000);
  assert.equal(MANAGER_POLL_MS, 3_000);
  assert.equal(due(sentAt + 5_000), false, 'the stream may still deliver');
  assert.equal(due(sentAt + 19_999), false);
  assert.equal(due(sentAt + 20_000), true, 'no manager event in 20 s: ask the daemon');
  // An event resets the silence.
  assert.equal(due(sentAt + 25_000, { lastEventAt: sentAt + 24_000 }), false);
  assert.equal(due(sentAt + 45_000, { lastEventAt: sentAt + 24_000 }), true);
  // Never more than one read per 3 s.
  assert.equal(due(sentAt + 30_000, { lastPollAt: sentAt + 28_000 }), false);
  assert.equal(due(sentAt + 31_100, { lastPollAt: sentAt + 28_000 }), true);
  // No stream (older remote, Safari without the origin): from the start.
  assert.equal(due(sentAt + 1_000, { live: false }), true);
  assert.equal(due(sentAt + 1_000, { live: false, lastPollAt: sentAt }), false);
  // Nothing sent, nothing to wait for.
  assert.equal(catchUpDue({ now: sentAt, sentAt: null, live: false }), false);
});

test('sweep wording: requested, then accepted by the manager, never "is sweeping" before it is accepted', () => {
  assert.deepEqual(sweepNote({ type: 'sweep', phase: 'requested', sweepId: 'sw-1', host: 'box-a' }), { text: 'Sweep requested', error: false, sweepId: 'sw-1' });
  assert.equal(sweepNote({ type: 'sweep', phase: 'accepted', sweepId: 'sw-1' }).text, 'Sweep accepted by the manager');
  const failed = sweepNote({ type: 'sweep', phase: 'failed', sweepId: 'sw-1', error: 'gateway closed' });
  assert.deepEqual([failed.text, failed.error], ['Sweep failed: gateway closed', true]);
  assert.equal(sweepNote({ type: 'sweep', phase: 'other' }), null);
  assert.equal(sweepNote({ phase: 'delta', delta: 'hi' }), null, 'a reply delta is not a sweep');
  assert.equal(sweepNote(null), null);
  assert.deepEqual(sweepRequested({ ok: true, queued: 'x', sweepId: 'sw-2' }), { text: 'Sweep requested', error: false, sweepId: 'sw-2' });
  assert.equal(sweepRequested(undefined).sweepId, null);
  for (const note of ['requested', 'accepted'].map((phase) => sweepNote({ type: 'sweep', phase }))) assert.doesNotMatch(note.text, /is sweeping/i);
});

test('a sweep event does not disturb the reply being written', () => {
  let s = managerReduce(managerInit(), { type: 'send', text: 'q' });
  s = managerReduce(s, { type: 'sent', res: { pending: true, event: 'ev-1', turnId: 't-1' } });
  const before = JSON.stringify(s);
  // The panel routes sweep events to a note before the reducer; even if one reached it, nothing changes.
  s = managerReduce(s, { type: 'stream', data: { type: 'sweep', phase: 'accepted', sweepId: 'sw-1', host: 'box-a' } });
  assert.equal(JSON.stringify(s), before);
});

test('"session not found" for the manager says what is known instead', () => {
  assert.equal(managerErrorText('session not found: manager', null), 'The manager\'s host is not known yet');
  assert.equal(managerErrorText('session not found', { up: false, host: null }), 'The manager\'s host is not known yet');
  assert.equal(managerErrorText('session not found', { up: true, host: 'box-a', reachable: false }), 'Manager host box-a unreachable, retrying');
  assert.equal(managerErrorText('session not found', { up: false, host: 'box-a', reachable: true }), 'The manager is not running on its host');
  // The daemon's own new words pass through unchanged.
  assert.equal(managerErrorText('the manager\'s host is not known yet', null), 'the manager\'s host is not known yet');
  assert.equal(managerErrorText('manager host box-a is unreachable: ssh timed out', { host: 'box-a' }), 'manager host box-a is unreachable: ssh timed out');
  assert.equal(managerErrorText('', null), 'The manager did not answer.');
});

test('a failed send puts the text back (the caller) and marks the reply slot, keeping the earlier turns on screen', () => {
  let s = managerInit();
  s = managerReduce(s, { type: 'transcript', res: { turns: [{ id: 'e1', role: 'user', text: 'earlier', thread: 'main' }, { id: 'e2', role: 'assistant', text: 'answer', inReplyTo: 'e1', thread: 'main' }] } });
  s = managerReduce(s, { type: 'send', text: 'again' });
  s = managerReduce(s, { type: 'fail', message: managerErrorText('session not found', { host: null, up: false }) });
  assert.deepEqual(s.turns.map((t) => t.text), ['earlier', 'answer', 'again', 'Not sent: The manager\'s host is not known yet']);
  assert.equal(managerBusy(s), false);
});
