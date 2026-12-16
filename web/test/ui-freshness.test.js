// Honest freshness (ui/freshness.js): "live" only while the stream is open, requests work and the payload is under
// 60 s old; otherwise the words say what is true, per host too ("box-a: last known 3 min ago").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageWords, updatedAgo, liveStatus, staleHosts, hostAgeMs, payloadAgeMs, viewMeta, stamps, LIVE_MAX_AGE_MS } from '../ui/freshness.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const iso = (agoMs) => new Date(NOW - agoMs).toISOString();
const board = (hosts, built = 0) => ({ generatedAt: iso(built), hosts });
const OPEN = { state: 'open' };

test('age words', () => {
  assert.deepEqual([0, 12_000, 44_000, 89_000, 91_000, 3 * 60_000, 89 * 60_000, 100 * 60_000, 47 * 3600_000, 72 * 3600_000].map(ageWords), ['0 s', '12 s', '44 s', '89 s', '2 min', '3 min', '89 min', '2 h', '47 h', '3 days']);
  assert.equal(updatedAgo(iso(12_000), NOW), 'updated 12 s ago');
  assert.equal(updatedAgo(null, NOW), '');
  assert.equal(viewMeta({ at: NOW - 5000, now: NOW }), 'updated 5 s ago');
  assert.equal(viewMeta({ at: NOW - 200_000, error: 'the daemon did not answer in 20 s', now: NOW }), 'last updated 3 min ago: the daemon did not answer in 20 s');
  assert.equal(viewMeta({ error: 'boom', now: NOW }), 'not read: boom');
});

test('live: stream open, requests working, payload current', () => {
  const b = board([{ name: 'box-a', up: true, asOf: iso(2000) }], 1000);
  const s = liveStatus({ stream: OPEN, board: b, receivedAt: NOW - 3000, frontHost: 'box-a', now: NOW });
  assert.equal(s.live, true); assert.equal(s.level, 'ok'); assert.equal(s.text, 'live on box-a');
});

test('not live: connecting, reconnecting, closed', () => {
  const b = board([{ name: 'box-a', up: true, asOf: iso(0) }]);
  assert.deepEqual([liveStatus({ stream: { state: 'connecting' }, now: NOW }).text, liveStatus({ stream: { state: 'connecting' }, now: NOW }).live], ['connecting…', false]);
  const r = liveStatus({ stream: { state: 'reconnecting' }, board: b, receivedAt: NOW - 90_000, now: NOW });
  assert.equal(r.live, false); assert.equal(r.text, 'reconnecting…'); assert.match(r.title, /last updated 2 min ago/);
  const c = liveStatus({ stream: { state: 'closed' }, board: b, receivedAt: NOW - 200_000, now: NOW });
  assert.equal(c.live, false); assert.equal(c.level, 'down'); assert.equal(c.text, 'offline');
});

test('not live: the last request failed or timed out, even with the stream open', () => {
  const b = board([{ name: 'box-a', up: true, asOf: iso(0) }]);
  const s = liveStatus({ stream: OPEN, failing: true, board: b, receivedAt: NOW - 70_000, now: NOW });
  assert.equal(s.live, false); assert.equal(s.text, 'last updated 70 s ago');
  assert.equal(liveStatus({ stream: OPEN, failing: true, now: NOW }).text, 'not answering');
});

test('not live: a payload older than 60 s, on a daemon that stamps its reads', () => {
  const b = board([{ name: 'box-a', up: true, asOf: iso(0) }]);
  assert.equal(stamps(b), true);
  assert.equal(liveStatus({ stream: OPEN, board: b, receivedAt: NOW - (LIVE_MAX_AGE_MS - 1), now: NOW }).live, true);
  const old = liveStatus({ stream: OPEN, board: b, receivedAt: NOW - LIVE_MAX_AGE_MS, now: NOW });
  assert.equal(old.live, false); assert.equal(old.text, 'last updated 60 s ago'); assert.equal(old.level, 'warn');
});

test('an older daemon (no asOf) keeps today\'s rule: a quiet fleet is not called stale', () => {
  const b = { generatedAt: iso(5 * 60_000), hosts: [{ name: 'box-a', up: true }] };
  assert.equal(stamps(b), false); assert.equal(payloadAgeMs(b, NOW - 300_000, NOW), null);
  assert.equal(liveStatus({ stream: OPEN, board: b, receivedAt: NOW - 300_000, now: NOW }).live, true);
  assert.equal(liveStatus({ stream: OPEN, board: null, now: NOW }).live, true, 'no board yet: the stream decides');
});

test('with no stream the last poll decides', () => {
  assert.equal(liveStatus({ stream: null, pollOk: true, now: NOW }).live, true);
  const s = liveStatus({ stream: null, pollOk: false, receivedAt: NOW - 120_000, now: NOW });
  assert.equal(s.live, false); assert.equal(s.text, 'last updated 2 min ago');
});

test('a host that did not answer keeps its rows, marked: "box-a: last known 3 min ago"', () => {
  const b = board([
    { name: 'box-a', ui: 'box-a', up: false, stale: true, asOf: iso(170_000), error: 'box-a: sessions.list timed out' },
    { name: 'box-b', ui: 'box-b', up: true, asOf: iso(1000) },
    { name: 'box-c', ui: 'box-c', up: false, error: 'box-c: unreachable' },
  ], 1000);
  const recv = NOW - 10_000;
  assert.equal(hostAgeMs(b.hosts[0], b, recv, NOW), 10_000 + 169_000);
  const st = staleHosts(b, recv, NOW);
  assert.deepEqual(st.map((x) => x.text), ['box-a: last known 3 min ago', 'box-c: unreachable']);
  const s = liveStatus({ stream: OPEN, board: b, receivedAt: recv, frontHost: 'laptop', now: NOW });
  assert.equal(s.live, true, 'the daemon is current; one host is old');
  assert.equal(s.level, 'warn');
  assert.deepEqual(s.stale, ['box-a: last known 3 min ago', 'box-c: unreachable']);
  assert.match(s.title, /box-a: last known 3 min ago/);
});

test('the browser\'s clock is what ages a payload, not the daemon\'s (no cross-machine skew)', () => {
  const skewed = { generatedAt: new Date(NOW + 10 * 60_000).toISOString(), hosts: [{ name: 'box-a', asOf: new Date(NOW + 10 * 60_000).toISOString() }] };
  assert.equal(payloadAgeMs(skewed, NOW - 4000, NOW), 4000);
  assert.equal(liveStatus({ stream: OPEN, board: skewed, receivedAt: NOW - 4000, now: NOW }).live, true);
});
