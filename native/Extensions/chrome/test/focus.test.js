// Focus: the side panel follows the surface the owner is looking at, and tells the daemon what it picked itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { focusSourceFor, normalizeFocus, focusSetArgs, followDecision, followNote, isUnknownFocusOp, FRESH_FOCUS_MS } from '../lib/focus.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const focus = (extra = {}) => ({ id: 's-1', host: 'box-a', name: 'Tidy the release notes', source: 'web', at: new Date(NOW - 1000).toISOString(), ...extra });

test('the source is safari for the Safari build and chrome otherwise', () => {
  assert.equal(focusSourceFor({ actor: 'safari' }), 'safari');
  assert.equal(focusSourceFor({ actor: 'Safari' }), 'safari');
  assert.equal(focusSourceFor({ actor: 'chrome' }), 'chrome');
  assert.equal(focusSourceFor({ actor: 'someone else' }), 'chrome');
  assert.equal(focusSourceFor(null), 'chrome');
});

test('normalizeFocus takes the event or the op answer, and drops junk', () => {
  assert.deepEqual(normalizeFocus(focus()), focus());
  assert.deepEqual(normalizeFocus({ focus: focus() }), focus());
  assert.equal(normalizeFocus({ focus: null }), null);
  assert.equal(normalizeFocus(null), null);
  assert.equal(normalizeFocus({ id: '' }), null);
  assert.equal(normalizeFocus('x'), null);
  assert.equal(normalizeFocus({ id: 'a' }).host, 'local');
  assert.equal(normalizeFocus({ id: 'a', at: 'yesterday' }).at, null);
});

test('focus.set carries the id, host, our own source and the name when known', () => {
  assert.deepEqual(focusSetArgs({ host: 'box-a', id: 's-1', name: 'Metrics' }, 'chrome'), { id: 's-1', host: 'box-a', source: 'chrome', name: 'Metrics' });
  assert.deepEqual(focusSetArgs({ id: 's-2' }, 'safari'), { id: 's-2', host: 'local', source: 'safari' });
  assert.deepEqual(focusSetArgs({ host: 'box-a', id: 'manager', name: 'manager' }, 'chrome'), { id: 'manager', host: 'box-a', source: 'chrome' });
});

test('follow decisions: another surface is followed, our own echo, a stopped follow and the same session are not', () => {
  const ctx = { source: 'chrome', following: true, target: { host: 'box-a', id: 'other' }, now: NOW };
  assert.deepEqual(followDecision(focus(), ctx), { follow: true, reason: 'ok' });
  assert.deepEqual(followDecision(focus({ source: 'chrome' }), ctx), { follow: false, reason: 'own' });
  assert.deepEqual(followDecision(focus({ source: 'safari' }), ctx), { follow: true, reason: 'ok' }, 'Safari is another surface to Chrome');
  assert.deepEqual(followDecision(focus(), { ...ctx, following: false }), { follow: false, reason: 'stopped' });
  assert.deepEqual(followDecision(focus(), { ...ctx, target: { host: 'box-a', id: 's-1' } }), { follow: false, reason: 'same' });
  assert.deepEqual(followDecision(focus(), { ...ctx, target: { host: 'box-b', id: 's-1' } }), { follow: true, reason: 'ok' }, 'same id on another host is another session');
  assert.deepEqual(followDecision(null, ctx), { follow: false, reason: 'none' });
  assert.deepEqual(followDecision(focus(), { ...ctx, target: null }), { follow: true, reason: 'ok' });
});

test('at start-up a focus older than ten minutes is history, not followed', () => {
  const ctx = { source: 'chrome', following: true, target: null, now: NOW, maxAgeMs: FRESH_FOCUS_MS };
  assert.equal(followDecision(focus(), ctx).follow, true);
  assert.deepEqual(followDecision(focus({ at: new Date(NOW - 11 * 60_000).toISOString() }), ctx), { follow: false, reason: 'old' });
  // A live event has no age limit.
  assert.equal(followDecision(focus({ at: new Date(NOW - 3_600_000).toISOString() }), { ...ctx, maxAgeMs: undefined }).follow, true);
});

test('the note names the surface and the session', () => {
  assert.equal(followNote(focus()), 'Following web: Tidy the release notes');
  assert.equal(followNote(focus({ source: 'mac', name: '' })), 'Following Mac app');
  assert.equal(followNote(focus({ source: 'tui' })), 'Following terminal: Tidy the release notes');
});

test('an older daemon without the op or event is recognised and stays quiet', () => {
  assert.equal(isUnknownFocusOp(new Error('unknown op focus.set')), true);
  assert.equal(isUnknownFocusOp(new Error('The daemon rejected the token.')), false);
});
