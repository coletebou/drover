// What every surface says the same way (docs: the "cohesion" contract of the latency work), as pure functions the TUI's
// views share: the one "needs you" number (attention), how old the data on screen is (freshness), one identity for a
// session (title, then folder and host), and the focus another surface set. Each falls back to what the TUI showed
// before when the daemon is older and sends none of the new fields. Tests: test/tui-cohesion.test.js.
import { oneLine } from './width.js';

/** A payload older than this is not "live" (contract section 2). */
export const FRESH_MS = 60_000;
/** Focus set by another surface is offered as a jump for this long. */
export const FOCUS_MS = 3 * 60_000;

const msOf = (v) => (v == null ? NaN : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v));

/** "just now", "40 s ago", "3 min ago", "2 h ago", "4 d ago". */
export function ageText(ms) {
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return 'just now';
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// ---------------------------------------------------------------- attention (contract 1)
/**
 * The number that needs the owner. The daemon's `attention` when the board has one (never a count made here); else the
 * waiting lane the totals give. { count, waiting, stalled, oldestSince, items, fromServer }.
 */
export function attentionOf(board) {
  const a = board?.attention;
  if (a && typeof a === 'object' && Number.isFinite(a.count)) {
    return { count: a.count, waiting: Number.isFinite(a.waiting) ? a.waiting : null, stalled: Number.isFinite(a.stalled) ? a.stalled : null, oldestSince: a.oldestSince ?? null, items: Array.isArray(a.items) ? a.items : [], fromServer: true };
  }
  const w = board?.totals?.waiting ?? 0;
  return { count: w, waiting: w, stalled: null, oldestSince: null, items: [], fromServer: false };
}

/** "7 need you", and with room "7 need you · 2 waiting · 5 stalled"; "nothing needs you" at 0. */
export function attentionText(a, { split = true } = {}) {
  if (!a.count) return a.fromServer ? 'nothing needs you' : '0 waiting';
  if (!a.fromServer) return `${a.count} waiting`;
  const parts = split && a.waiting != null && a.stalled != null ? [`${a.waiting} waiting`, `${a.stalled} stalled`].filter((x) => !x.startsWith('0 ')) : [];
  return `${a.count} need you${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
}

// ---------------------------------------------------------------- freshness (contract 2)
/**
 * How current the data on screen is. board: the app's board ({ hosts, generatedAt, at, error, loading }); stream: 'open',
 * 'reconnecting', 'connecting' or 'unauthorized'. Live only when the stream is open (or, without one, the last read
 * worked), the last read did not fail, and the payload is under a minute old. Otherwise the truth: reconnecting, or
 * how old. Never "empty" for a failed load: the last good data stays and is called old.
 * { state: 'loading'|'live'|'reconnecting'|'stale'|'unauthorized', ageMs, text, staleHosts: [{ name, ageMs, error }] }.
 */
export function freshnessOf(board, { stream = 'open', now = Date.now() } = {}) {
  const hosts = Array.isArray(board?.hosts) ? board.hosts : [];
  // Live or old is a fact about the payload (when the daemon built it, or this client got it): a host that did not answer
  // is labelled on its own (staleHosts), it does not make the whole board look old while the daemon is answering fine.
  const built = msOf(board?.generatedAt);
  const got = Number.isFinite(built) ? built : board?.at ?? NaN;
  const ageMs = Number.isFinite(got) ? Math.max(0, now - got) : NaN;
  const staleHosts = hosts.filter((h) => h.stale || h.up === false).map((h) => ({ name: h.name, ageMs: Number.isFinite(msOf(h.asOf)) ? Math.max(0, now - msOf(h.asOf)) : NaN, error: h.error ?? null, stale: Boolean(h.stale) }));
  const base = { ageMs, staleHosts };
  if (stream === 'unauthorized') return { ...base, state: 'unauthorized', text: 'token rejected' };
  if (board?.loading && !Number.isFinite(ageMs) && !board.error) return { ...base, state: 'loading', text: 'connecting…' };
  if (stream === 'reconnecting') return { ...base, state: 'reconnecting', text: 'reconnecting…' };
  if (board?.error || (Number.isFinite(ageMs) && ageMs >= FRESH_MS)) return { ...base, state: 'stale', text: Number.isFinite(ageMs) ? `last updated ${ageText(ageMs)}` : 'not updated' };
  if (stream !== 'open' && stream !== 'none') return { ...base, state: 'loading', text: 'connecting…' };
  return { ...base, state: 'live', text: 'live' };
}

/** One host's state as a phrase: "box-a: last known 3 min ago", "box-a: did not answer" (and why, when asked). */
export function hostStateText(h, { why = false } = {}) {
  const t = h.stale ? `${h.name}: last known ${Number.isFinite(h.ageMs) ? ageText(h.ageMs) : 'earlier'}` : `${h.name}: did not answer`;
  return why && h.error ? `${t} (${oneLine(h.error)})` : t;
}

// ---------------------------------------------------------------- identity (contract 7)
const folderOf = (cwd) => { const p = String(cwd ?? '').replace(/\/+$/, ''); return p ? p.slice(p.lastIndexOf('/') + 1) || '/' : ''; };

/**
 * One identity for a session wherever it is listed: a strip, an attention item, a prompt row, a sessions row. title is
 * the session's current title, folder the last part of its working directory, host the machine, window its tmux
 * session:window. Uses the daemon's `identity` when the row has one; else what the row carries (name or sessionTitle,
 * cwd, host, tmux), or `fallback` for the title. primary and secondary are what to draw; withWindow adds the window.
 */
export function identityOf(x, { frontHost = null, fallback = null, withWindow = false } = {}) {
  const id = x?.identity && typeof x.identity === 'object' ? x.identity : {};
  const hostRaw = id.host ?? x?.host ?? '';
  const host = !hostRaw || hostRaw === 'local' ? frontHost ?? (hostRaw || '') : hostRaw;
  const title = oneLine(id.title ?? x?.sessionTitle ?? x?.name ?? fallback ?? x?.label ?? '');
  const folder = id.folder ?? folderOf(x?.cwd);
  const window = id.window ?? (typeof x?.tmux === 'string' ? x.tmux.replace(/\.%\d+$/, '') : '');
  const secondary = [folder, host, ...(withWindow ? [window] : [])].filter(Boolean).join(' · ');
  return { title, folder, host, window, primary: title, secondary };
}

// ---------------------------------------------------------------- focus (contract 6)
/** A focus event worth showing: another surface's, and not a repeat of the session already open here. */
export function foreignFocus(f, { own = 'tui' } = {}) {
  if (!f || typeof f !== 'object' || !f.id || f.source === own) return null;
  return { id: String(f.id), host: f.host ?? 'local', name: f.name ? oneLine(f.name) : String(f.id).slice(0, 8), source: String(f.source ?? 'another surface'), at: msOf(f.at) || Date.now() };
}
/** The words for the status line, or null once it is old. */
export function focusHint(f, now = Date.now()) {
  if (!f || now - f.at > FOCUS_MS) return null;
  return `Opened in ${f.source}: ${f.name}`;
}

// ---------------------------------------------------------------- the manager (contract 3)
/**
 * What the board says about the manager, as one of: connecting (no board yet), unknown (a daemon that sends no manager
 * block: ask it and see), up, down, unreachable (its host did not answer the last read: what is shown is the last
 * known; keep the transcript, keep the composer, a send errors honestly). { kind, host, text }.
 */
export function managerStatus(board) {
  const m = board?.manager;
  if (!m) return board?.loading && !board?.at ? { kind: 'connecting', host: null, text: 'connecting to the manager…' } : { kind: 'unknown', host: null, text: '' };
  const host = m.host ?? null;
  if (m.reachable === false) return { kind: 'unreachable', host, text: `Manager host${host ? ` ${host}` : ''} unreachable, retrying` };
  if (m.up) return { kind: 'up', host, text: 'up' };
  return { kind: 'down', host, text: 'down' };
}
