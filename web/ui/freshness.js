// Honest freshness (docs: the server contract, "Freshness"): what the page may call live, and how old everything
// else is. Pure: no DOM, the clock is a parameter. Tests in test/ui-freshness.test.js.
//
// "Live" holds only while ALL of these are true: the event stream is open (or, with no stream, the last poll worked),
// the last request did not fail or time out, and the payload on screen is younger than 60 s. Otherwise the page says
// what is true ("reconnecting", "last updated 2 min ago", "box-a: last known 3 min ago") and keeps the last good data.
//
// The payload's age is judged only on a daemon that stamps its hosts (`hosts[].asOf`): such a daemon sends a new board
// every read, so silence means something is wrong. An older one sends a board only when something changed, so a quiet
// fleet would look stale: there the rule is skipped and today's behaviour stands.

export const LIVE_MAX_AGE_MS = 60_000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const parseMs = (v) => (v == null || v === '' ? null : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : (Date.parse(v) || null));

/** "12 s", "3 min", "2 h", "4 days": a span as words (no "ago"). */
export function ageWords(ms) {
  const s = Math.max(0, Math.round((num(ms) ?? 0) / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}

/** "updated 12 s ago", or '' when the time is unknown. */
export function updatedAgo(at, now = Date.now()) {
  const t = parseMs(at);
  return t == null ? '' : `updated ${ageWords(now - t)} ago`;
}

/** Does this payload's hosts carry asOf (a daemon that stamps its reads)? */
export const stamps = (board) => Array.isArray(board?.hosts) && board.hosts.some((h) => parseMs(h?.asOf) != null);

/**
 * How old a host's rows are, in ms, from the board and when it arrived (receivedAt, the browser's clock: no
 * cross-machine clock skew). The payload's own age plus how long before the payload the host was read. null: unknown.
 */
export function hostAgeMs(host, board, receivedAt, now = Date.now()) {
  const asOf = parseMs(host?.asOf);
  const built = parseMs(board?.generatedAt);
  const arrived = num(receivedAt);
  if (asOf == null || built == null || arrived == null) return null;
  return Math.max(0, now - arrived) + Math.max(0, built - asOf);
}

/**
 * The hosts whose rows are not current: [{ name, ageMs, text }], oldest first. A host the daemon marked stale (its
 * last good read kept), or one that was unreachable. text: "box-a: last known 3 min ago" (unknown age: the reason).
 */
export function staleHosts(board, receivedAt, now = Date.now()) {
  const out = [];
  for (const hst of board?.hosts ?? []) {
    if (!hst || !(hst.stale || hst.up === false)) continue;
    const name = hst.ui ?? hst.name ?? hst.host ?? '?';
    const age = hostAgeMs(hst, board, receivedAt, now);
    out.push({ name, ageMs: age, text: age != null ? `${name}: last known ${ageWords(age)} ago` : `${name}: ${hst.error ? String(hst.error).replace(new RegExp(`^${name}:\\s*`), '') : hst.up === false ? 'unreachable' : 'last known read'}` });
  }
  return out.sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
}

/** The payload's age in ms (null: this daemon does not stamp reads, or nothing has arrived). */
export function payloadAgeMs(board, receivedAt, now = Date.now()) {
  if (!stamps(board) || num(receivedAt) == null) return null;
  return Math.max(0, now - receivedAt);
}

/**
 * What the header says. Input:
 *   stream      { state: 'connecting'|'open'|'reconnecting'|'closed' } or null (no stream: polling)
 *   pollOk      with no stream, did the last poll work
 *   failing     the last request failed or timed out (api.requestHealth.failing)
 *   board, receivedAt   the payload on screen and when it arrived
 *   frontHost   the daemon's name, for "live on box-a"
 * Returns { live, level: 'ok'|'warn'|'down'|'pending', text, title, stale: [hostsText...] }.
 */
export function liveStatus({ stream = null, pollOk = true, failing = false, board = null, receivedAt = null, frontHost = null, now = Date.now() } = {}) {
  const stale = staleHosts(board, receivedAt, now);
  const hosts = stale.map((s) => s.text);
  const since = payloadAgeMs(board, receivedAt, now);
  const lastKnown = receivedAt != null ? ` · last updated ${ageWords(now - receivedAt)} ago` : '';
  const out = (live, level, text, title) => ({ live, level, text, title: title ?? text, stale: hosts });
  if (stream) {
    if (stream.state === 'connecting') return out(false, 'pending', 'connecting…');
    if (stream.state === 'closed') return out(false, 'down', 'offline', `The event stream is closed${receivedAt != null ? `; the page shows what it read ${ageWords(now - receivedAt)} ago` : ''}.`);
    if (stream.state !== 'open') return out(false, 'warn', 'reconnecting…', `Reconnecting to the daemon${lastKnown}`.trim());
  } else if (!pollOk) return out(false, 'warn', receivedAt != null ? `last updated ${ageWords(now - receivedAt)} ago` : 'offline', 'The last refresh failed; the page keeps what it last read.');
  if (failing) return out(false, 'warn', receivedAt != null ? `last updated ${ageWords(now - receivedAt)} ago` : 'not answering', `The daemon did not answer the last request${lastKnown}.`);
  if (since != null && since >= LIVE_MAX_AGE_MS) return out(false, 'warn', `last updated ${ageWords(since)} ago`, `The event stream is open but the page has had no fresh read for ${ageWords(since)}.`);
  const text = `live${frontHost ? ` on ${frontHost}` : ''}`;
  return out(true, hosts.length ? 'warn' : 'ok', text, hosts.length ? `Connected. ${hosts.join('; ')}` : 'Connected and current.');
}

/**
 * The line a view shows next to its title, from the data it holds: "updated 12 s ago", or, when a refresh failed,
 * "last updated 3 min ago: <why>". Never "live" on its own: that is the header's word.
 */
export function viewMeta({ at = null, error = null, now = Date.now() } = {}) {
  const t = parseMs(at);
  if (error) return t != null ? `last updated ${ageWords(now - t)} ago: ${error}` : `not read: ${error}`;
  return t != null ? `updated ${ageWords(now - t)} ago` : '';
}
