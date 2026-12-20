// The board's strips, wherever they come from: the daemon's compact board (native.board and `board` events: lanes,
// asks, dialogs, hashes and keys computed there) when it has one, else built here from fleet.summary (lanes.js).
// The board, the badge, the waiting window, the drawer's answer card and the palette all read strips through this.
import { allStrips } from './lanes.js';
import { tmuxWindowTarget } from './transcript.js';

/** native.board names hosts as daemons do; the UI calls the front daemon's own host "local". */
export function normalizeBoard(b, frontHost) {
  if (!b || !Array.isArray(b.strips)) return null;
  const ui = (h) => (!h || h === frontHost ? 'local' : h);
  return {
    ...b,
    hosts: (b.hosts ?? []).map((x) => ({ ...x, ui: ui(x.name) })),
    // A window strip's id is its session's when the window runs one; the drawer and lanes.js address a window by target.
    strips: b.strips.map((s) => ({ ...s, host: ui(s.host), ...(s.kind === 'window' && s.tmux ? { id: s.tmux, sessionId: s.sessionId ?? (s.id !== s.tmux ? s.id : null) } : { sessionId: s.sessionId ?? s.id }), tail: Array.isArray(s.tail) ? s.tail : s.headline ? [s.headline] : [], question: s.ask?.text ?? s.dialog?.question ?? null })),
    manager: b.manager ? { ...b.manager, host: b.manager.host ? ui(b.manager.host) : null } : null,
    // The server's "needs you" (attention.js): its items name hosts as the daemon does too.
    ...(b.attention && typeof b.attention === 'object' ? { attention: { ...b.attention, items: Array.isArray(b.attention.items) ? b.attention.items.map((i) => ({ ...i, host: ui(i?.host) })) : [] } } : {}),
  };
}

export function currentStrips(state, now = Date.now()) { return state?.board?.strips ?? allStrips(state, now); }
export function waitingStrips(state, now) { return currentStrips(state, now).filter((s) => s.lane === 'wait'); }
/** Idle strips that finished recently, newest first (the quieter "Finished" list). */
export function finishedStrips(state, now = Date.now(), withinMs = 3600_000) {
  const ms = (v) => (typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v ?? '') || 0);
  return currentStrips(state, now).filter((s) => s.lane === 'idle' && s.finished && now - ms(s.finished.ts) < withinMs).sort((a, b) => ms(b.finished.ts) - ms(a.finished.ts));
}

/** The strip for a drawer target ({ kind, id, host, sessionId?, tmux? }), or null. */
export function stripFor(state, t) {
  if (!t) return null;
  const host = t.host ?? 'local';
  const sid = t.kind === 'session' ? t.id : (t.sessionId ?? t.session?.sessionId ?? null);
  // A strip names its window "session:index". A window opened by id ("session:@12", a launch's target) is matched by
  // the index the drawer found it at (t.tmux), as well as by its id.
  const wins = [t.kind === 'window' ? t.id : null, tmuxWindowTarget(t.tmux)].filter(Boolean);
  const all = currentStrips(state).filter((s) => (s.host ?? 'local') === host);
  return (sid ? all.find((s) => s.sessionId === sid || s.id === sid) : null) ?? all.find((s) => wins.includes(s.tmux)) ?? null;
}

/** Live agents per host: from the board's host counts, else the fleet summary's live sessions. */
export function liveCount(state, host) {
  const b = state?.board?.hosts?.find((x) => x.ui === host || x.name === host);
  if (b) return (b.waiting ?? 0) + (b.working ?? 0) + (b.idle ?? 0);
  const f = state?.fleet?.hosts?.find((x) => x.host === host);
  return f ? f.sessions.filter((s) => s.live).length : null;
}

/** The lane a state belongs in: needs you waits, working works, everything else (idle, done, error, ended) is idle. */
export const laneOfState = (state) => (state === 'needs-you' ? 'wait' : state === 'working' ? 'work' : 'idle');

/**
 * An `activity` event ({ host, id, activity }, host named as the daemon names it) applied to the board on screen: the
 * strip of that session (by its session id, its id, or its window) takes the activity and the lane it means, so the
 * board moves at once instead of on the next read. Returns the strip it changed, or null.
 */
export function applyActivity(board, ev, frontHost) {
  if (!board || !Array.isArray(board.strips) || !ev?.id || !ev.activity || typeof ev.activity.state !== 'string') return null;
  const host = !ev.host || ev.host === frontHost ? 'local' : ev.host;
  const s = board.strips.find((x) => (x.host ?? 'local') === host && (x.sessionId === ev.id || x.id === ev.id || x.tmux === ev.id));
  if (!s) return null;
  s.activity = ev.activity;
  if (s.engine !== 'openclaw') s.lane = laneOfState(ev.activity.state === 'done' ? 'idle' : ev.activity.state);
  // Out of "needs you": what the last read said it waited on (a dialog, an ask, its keys) is over.
  if (ev.activity.state !== 'needs-you') for (const k of ['ask', 'dialog', 'hash', 'keys', 'answer', 'held', 'heldFrom', 'question']) delete s[k];
  if (ev.activity.state !== 'needs-you' && s.screen === 'dialog') s.screen = null;
  return s;
}
