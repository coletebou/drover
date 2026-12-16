// The side panel's last good data, so reopening it paints at once and refreshes after (chrome.storage.session, memory
// only, never the token). Pure: the page hands in what it has and gets back what to store, and reads it back for a
// given server and target. A different server (or token) never sees another's data: the cache carries its origin
// and background.js / the panel drop it when the connection changes.

/** Turns kept per conversation: enough to fill the screen, small enough to store on every change. */
export const CACHE_TURNS = 60;
const MAX_BYTES = 400_000;

const tail = (turns) => (Array.isArray(turns) ? turns.slice(-CACHE_TURNS) : []);

/**
 * @param {object|null} prev the stored cache
 * @param {{ origin: string, board?: object|null, boardAt?: number, view?: {kind: 'session'|'manager', host: string, id: string, tstate?: object|null, turns?: object[]}|null }} next
 * @returns {object} what to store; a part not given keeps what was there (for the same origin)
 */
export function buildCache(prev, { origin, board, boardAt, view } = {}, now = Date.now()) {
  const keep = prev && prev.origin === origin ? prev : {};
  const out = { v: 1, origin, at: now, board: keep.board ?? null, boardAt: keep.boardAt ?? null, view: keep.view ?? null };
  if (board) { out.board = board; out.boardAt = boardAt ?? now; }
  if (view?.id) {
    const confirmed = view.kind === 'manager'
      ? tail((view.turns ?? []).filter((t) => !t.local && !t.pending && !t.streaming))
      : tail(view.tstate?.turns);
    out.view = {
      kind: view.kind, host: view.host || 'local', id: view.id, at: now,
      turns: confirmed,
      ...(view.kind === 'session' && view.tstate ? { offset: view.tstate.offset ?? 0, engine: view.tstate.engine ?? null, headless: Boolean(view.tstate.headless) } : {}),
    };
  }
  // Too big (a transcript full of tool output): keep fewer turns rather than fail the write.
  while (out.view?.turns?.length > 10 && JSON.stringify(out).length > MAX_BYTES) out.view = { ...out.view, turns: out.view.turns.slice(Math.ceil(out.view.turns.length / 2)) };
  return out;
}

/**
 * What the panel can paint before the network answers.
 * @param {any} raw the stored value @param {{ origin: string, target?: {host: string, id: string}|null }} ctx
 * @returns {{ board: object|null, boardAt: number|null, view: {turns: object[], offset?: number, engine?: string|null, headless?: boolean, at: number}|null }}
 */
export function restoreCache(raw, { origin, target } = {}) {
  const none = { board: null, boardAt: null, view: null };
  if (!raw || typeof raw !== 'object' || raw.v !== 1 || !origin || raw.origin !== origin) return none;
  // The manager is one conversation wherever it runs (its host can move): match it by id alone.
  const same = target && raw.view && raw.view.id === target.id && (target.id === 'manager' || (raw.view.host || 'local') === (target.host || 'local'));
  return {
    board: raw.board && typeof raw.board === 'object' ? raw.board : null,
    boardAt: Number.isFinite(raw.boardAt) ? raw.boardAt : null,
    view: same && Array.isArray(raw.view.turns) && raw.view.turns.length ? raw.view : null,
  };
}
