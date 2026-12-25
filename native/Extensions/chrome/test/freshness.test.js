// "Live" is only said when it is true (lib/freshness.js, native/CONTRACT.md "Freshness"): the stream is open, no
// request is failing, and the data is under a minute old. Everything else says what is true.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageText, dataAgeMs, hostFreshness, staleHostLines, isConnectionFailure, createHealth, connectionState, LIVE_MAX_AGE_MS } from '../lib/freshness.js';
import { ApiError, ErrorKind } from '../lib/api.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const base = { now: NOW, streamExpected: true, streamOpen: true, loaded: true, generatedAt: ago(5), receivedAt: NOW - 5000, hosts: [{ name: 'box-a', up: true }] };

test('ageText: just now, seconds, minutes, hours, days', () => {
  assert.equal(ageText(2_000), 'just now');
  assert.equal(ageText(42_000), '42 s ago');
  assert.equal(ageText(120_000), '2 min ago');
  assert.equal(ageText(3 * 3_600_000), '3 h ago');
  assert.equal(ageText(3 * 86_400_000), '3 d ago');
  assert.equal(ageText(NaN), '');
});

test('dataAgeMs: from the daemon build time or arrival, whichever is older; the future counts as now', () => {
  assert.equal(dataAgeMs({ generatedAt: ago(90), receivedAt: NOW - 1000 }, NOW), 90_000);
  assert.equal(dataAgeMs({ receivedAt: NOW - 4000 }, NOW), 4000);
  assert.equal(dataAgeMs({ generatedAt: ago(-30) }, NOW), 0);
  assert.equal(dataAgeMs({}, NOW), null);
});

test('live only when the stream is open, nothing failed and the data is under 60 s old', () => {
  const c = connectionState(base);
  assert.deepEqual([c.kind, c.live, c.label, c.tone], ['live', true, 'Live', 'ok']);
  // 59 s is still live, 60 s is not.
  assert.equal(connectionState({ ...base, generatedAt: ago(59) }).live, true);
  const old = connectionState({ ...base, generatedAt: ago(LIVE_MAX_AGE_MS / 1000) });
  assert.deepEqual([old.kind, old.live, old.label], ['stale', false, 'Last updated 1 min ago']);
});

test('an open stream with a failing request is not live: the failure is the label', () => {
  const c = connectionState({ ...base, failure: { message: 'prompts.list did not answer in time (20 s).' } });
  assert.equal(c.kind, 'error');
  assert.equal(c.live, false);
  assert.equal(c.label, 'prompts.list did not answer in time (20 s).');
  assert.equal(c.tone, 'err');
});

test('a stream that is down says Reconnecting, with how old the data is', () => {
  const c = connectionState({ ...base, streamOpen: false, generatedAt: ago(120) });
  assert.deepEqual([c.kind, c.label, c.detail], ['reconnecting', 'Reconnecting…', 'Last updated 2 min ago']);
});

test('a rejected token wins over everything: pair again', () => {
  const c = connectionState({ ...base, rejected: true, failure: { message: 'x' }, streamOpen: false });
  assert.deepEqual([c.kind, c.label, c.tone], ['rejected', 'Token rejected: pair again', 'err']);
});

test('before anything has loaded it is connecting, not live and not empty', () => {
  const c = connectionState({ now: NOW, streamExpected: true, streamOpen: false, loaded: false });
  assert.deepEqual([c.kind, c.live], ['connecting', false]);
});

test('without a stream, a poll that works is Polling and one that failed is stale', () => {
  assert.equal(connectionState({ ...base, streamExpected: false, streamOpen: false }).kind, 'polling');
  assert.equal(connectionState({ ...base, streamExpected: false, streamOpen: false, pollOk: false, generatedAt: ago(30) }).kind, 'stale');
  assert.equal(connectionState({ ...base, streamExpected: false, streamOpen: false, generatedAt: ago(200) }).label, 'Last updated 3 min ago');
});

test('a stream that never opened (Safari without the origin allowed) is polling, not reconnecting; once it was open, a drop is reconnecting', () => {
  const never = connectionState({ ...base, streamOpen: false, streamEverOpen: false });
  assert.equal(never.kind, 'polling');
  assert.match(never.detail, /Live updates are not connected/);
  assert.equal(connectionState({ ...base, streamOpen: false, streamEverOpen: true }).kind, 'reconnecting');
  // ... and stale polling data is still called stale.
  assert.equal(connectionState({ ...base, streamOpen: false, streamEverOpen: false, generatedAt: ago(300) }).kind, 'stale');
});

test('a stale host is named where hosts are listed and noted beside Live', () => {
  const hosts = [{ name: 'box-a', up: false, stale: true, asOf: ago(180), error: 'box-a: sessions.list timed out' }, { name: 'box-b', up: true }];
  const f = hostFreshness(hosts[0], NOW);
  assert.deepEqual([f.stale, f.age, f.label, f.error], [true, '3 min ago', 'last known 3 min ago', 'box-a: sessions.list timed out']);
  assert.equal(hostFreshness(hosts[1], NOW).label, '');
  assert.equal(hostFreshness({ name: 'box-c', up: false }, NOW).label, 'offline');
  assert.deepEqual(staleHostLines(hosts, NOW), ['box-a: last known 3 min ago']);
  const c = connectionState({ ...base, hosts });
  assert.deepEqual([c.kind, c.detail, c.tone], ['live', 'box-a: last known 3 min ago', 'warn']);
});

test('which failures say the connection is in trouble', () => {
  assert.equal(isConnectionFailure(new ApiError(ErrorKind.UNREACHABLE, 'x')), true);
  assert.equal(isConnectionFailure(new ApiError(ErrorKind.BAD_RESPONSE, 'x')), true);
  assert.equal(isConnectionFailure(new ApiError(ErrorKind.SERVER, 'x', { status: 502 })), true);
  assert.equal(isConnectionFailure(new ApiError(ErrorKind.SERVER, 'session not found', { status: 404 })), false);
  assert.equal(isConnectionFailure(new ApiError(ErrorKind.SERVER, 'unknown op focus.get', { status: 400 })), false);
  assert.equal(isConnectionFailure(new ApiError(ErrorKind.UNAUTHORIZED, 'x', { status: 401 })), false);
  assert.equal(isConnectionFailure(null), false);
});

test('health: an op that keeps timing out is not hidden by the ones that work', () => {
  const hl = createHealth();
  const timeout = new ApiError(ErrorKind.UNREACHABLE, 'prompts.list did not answer in time (20 s).', { op: 'prompts.list', timeout: true });
  hl.ok('native.board', 1);
  hl.fail('prompts.list', timeout, 2);
  hl.ok('native.board', 3);
  assert.equal(hl.failure()?.message, 'prompts.list did not answer in time (20 s).');
  assert.equal(hl.lastOkAt, 3);
  // The same op working again clears it.
  hl.ok('prompts.list', 4);
  assert.equal(hl.failure(), null);
  // An item-level refusal is not a connection failure and clears an older one for that op.
  hl.fail('sessions.transcript', timeout, 5);
  hl.fail('sessions.transcript', new ApiError(ErrorKind.SERVER, 'session not found', { status: 404 }), 6);
  assert.equal(hl.failure(), null);
  // The newest unresolved failure is the one shown.
  hl.fail('a', new ApiError(ErrorKind.UNREACHABLE, 'a down'), 7);
  hl.fail('b', new ApiError(ErrorKind.UNREACHABLE, 'b down'), 8);
  assert.equal(hl.failure().message, 'b down');
  hl.reset();
  assert.equal(hl.failure(), null);
});

test('health: once the daemon answers any op, an earlier "Cannot reach" from an op nobody repeats is over', () => {
  const hl = createHealth();
  // The daemon restarts just as the owner sends a message: that op is not retried, the board poll is.
  hl.fail('sessions.message', new ApiError(ErrorKind.UNREACHABLE, 'Cannot reach http://box-a:7337.', { op: 'sessions.message', timeout: false }), NOW - 30_000);
  assert.equal(connectionState({ ...base, failure: hl.failure() }).kind, 'error');
  hl.ok('native.board', NOW - 5000);
  const c = connectionState({ ...base, failure: hl.failure() });
  assert.deepEqual([c.kind, c.label], ['live', 'Live']);
});
