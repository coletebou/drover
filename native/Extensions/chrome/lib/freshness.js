// One place for "is this live?" (native/CONTRACT.md "Freshness"). Pure: no chrome.*, no DOM, no timers.
//
// A surface may say Live only when ALL of these hold:
//   - the event stream is open (or, where there is none, the last poll succeeded);
//   - no request failed or timed out since it last worked (a Prompts read that times out is not "Live");
//   - the payload on screen is younger than 60 s.
// Anything else says what is true: the token was rejected, the request failed (with its own words), the stream is
// reconnecting, or the data is "Last updated 2 min ago". A first load is a loading state, never an empty one.
import { ErrorKind } from './api.js';
import { truncate } from './text.js';

export const LIVE_MAX_AGE_MS = 60_000;
/** A load that takes longer than this shows elapsed seconds. */
export const SLOW_LOAD_MS = 3_000;

/** "just now", "42 s ago", "2 min ago", "3 h ago", "2 d ago" for an age in ms. */
export function ageText(ms) {
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 48) return `${hr} h ago`;
  return `${Math.round(hr / 24)} d ago`;
}

const ms = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);

/**
 * How old the data on screen is: from when the daemon built it (`generatedAt`) or, for a daemon that does not say,
 * from when it arrived (`receivedAt`), whichever is older. A build time in the future (clock skew) counts as now.
 * @param {{ generatedAt?: string|number|null, receivedAt?: number|null }} d
 * @returns {number|null} ms, or null when nothing is known yet
 */
export function dataAgeMs({ generatedAt, receivedAt } = {}, now = Date.now()) {
  const built = ms(generatedAt);
  const got = ms(receivedAt);
  const from = built != null && got != null ? Math.min(built, got) : built ?? got;
  return from == null ? null : Math.max(0, now - from);
}

/**
 * A host row of native.summary / native.board with the freshness the contract adds (`stale`, `asOf`, `error`).
 * @returns {{ name: string, up: boolean, stale: boolean, asOf: string|null, ageMs: number|null, age: string, label: string, error: string|null }}
 */
export function hostFreshness(host, now = Date.now()) {
  const asOf = ms(host?.asOf);
  const ageMs = asOf == null ? null : Math.max(0, now - asOf);
  const stale = host?.stale === true;
  const age = ageMs == null ? '' : ageText(ageMs);
  const label = stale ? (age ? `last known ${age}` : 'last known') : host?.up === false ? 'offline' : '';
  return { name: String(host?.name ?? ''), up: host?.up !== false, stale, asOf: host?.asOf ?? null, ageMs, age, label, error: typeof host?.error === 'string' && host.error ? host.error : null };
}

/** The hosts whose rows are a last good read, as "box-a: last known 3 min ago". */
export function staleHostLines(hosts, now = Date.now()) {
  return (Array.isArray(hosts) ? hosts : []).map((h) => hostFreshness(h, now)).filter((h) => h.stale).map((h) => `${h.name}: ${h.label}`);
}

/**
 * Whether a failed request says the connection (not one item) is in trouble: nothing answered, the answer was not
 * the daemon's, or the daemon failed (5xx). "session not found" and other refusals are about one item and say nothing here.
 */
export function isConnectionFailure(err) {
  if (!err) return false;
  if (err.kind === ErrorKind.UNREACHABLE || err.kind === ErrorKind.BAD_RESPONSE) return true;
  if (err.kind === ErrorKind.SERVER) return typeof err.status === 'number' && err.status >= 500;
  return false;
}

/**
 * Tracks the outcome of the latest request of each op, so one op that keeps timing out is not hidden by the
 * others that work. "Cannot reach" is about the daemon, not the op: any op that succeeds ends it, since a one-off op (a send, a
 * focus) may never run again to clear its own. `failure()` is the newest unresolved connection failure, or null.
 */
export function createHealth() {
  const failing = new Map(); // op -> { op, message, kind, timeout, at }
  let lastOkAt = null;
  return {
    ok(op, now = Date.now()) {
      failing.delete(op || '?');
      for (const [k, f] of failing) if (f.kind === ErrorKind.UNREACHABLE && !f.timeout) failing.delete(k);
      lastOkAt = now;
    },
    fail(op, err, now = Date.now()) {
      if (!isConnectionFailure(err)) { failing.delete(op || '?'); return; }
      failing.set(op || '?', { op: op || '?', message: String(err?.message ?? 'The daemon did not answer.'), kind: err?.kind ?? null, timeout: err?.timeout === true, at: now });
    },
    failure() {
      let worst = null;
      for (const f of failing.values()) if (!worst || f.at > worst.at) worst = f;
      return worst;
    },
    get lastOkAt() { return lastOkAt; },
    reset() { failing.clear(); lastOkAt = null; },
  };
}

/**
 * The connection label for a header.
 * @param {{ now?: number, streamExpected?: boolean, streamOpen?: boolean, streamEverOpen?: boolean, rejected?: boolean,
 *   failure?: {message: string}|null, loaded?: boolean, generatedAt?: any, receivedAt?: any, hosts?: any[], pollOk?: boolean }} s
 *   `streamExpected`: a stream is wired and should be open. Without one, `pollOk` (the last poll succeeded) stands in.
 *   `streamEverOpen: false`: it has never opened since this page loaded (Safari without the server's origin allowed, a
 *   daemon with no stream): that is polling, not "reconnecting", and polling that works is said plainly.
 * @returns {{ kind: 'rejected'|'connecting'|'error'|'reconnecting'|'stale'|'live'|'polling', live: boolean, label: string, detail: string, tone: 'ok'|'warn'|'err'|'idle' }}
 */
export function connectionState(s = {}) {
  const now = s.now ?? Date.now();
  const age = dataAgeMs({ generatedAt: s.generatedAt, receivedAt: s.receivedAt }, now);
  const updated = age == null ? '' : `Last updated ${ageText(age)}`;
  const staleHosts = staleHostLines(s.hosts, now).join('; ');
  const streaming = Boolean(s.streamExpected) && !(s.streamEverOpen === false && !s.streamOpen);
  if (s.rejected) return { kind: 'rejected', live: false, label: 'Token rejected: pair again', detail: updated, tone: 'err' };
  if (s.failure) return { kind: 'error', live: false, label: truncate(s.failure.message, 140), detail: updated, tone: 'err' };
  if (!s.loaded) return { kind: 'connecting', live: false, label: 'Connecting…', detail: '', tone: 'idle' };
  if (streaming && !s.streamOpen) return { kind: 'reconnecting', live: false, label: 'Reconnecting…', detail: updated, tone: 'warn' };
  if (age != null && age >= LIVE_MAX_AGE_MS) return { kind: 'stale', live: false, label: updated, detail: staleHosts, tone: 'warn' };
  if (streaming) return { kind: 'live', live: true, label: 'Live', detail: staleHosts, tone: staleHosts ? 'warn' : 'ok' };
  if (s.pollOk === false) return { kind: 'stale', live: false, label: updated || 'Not updating', detail: staleHosts, tone: 'warn' };
  const why = s.streamExpected ? 'Live updates are not connected: checking every few seconds' : '';
  return { kind: 'polling', live: false, label: 'Polling', detail: [why, staleHosts].filter(Boolean).join('. '), tone: staleHosts ? 'warn' : 'ok' };
}
