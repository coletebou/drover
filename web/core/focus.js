// The session the owner is looking at, shared between surfaces. Each surface kept its own selection, so opening
// a session on the website left the browser side panel, the menu bar and the Mac app on whatever they showed
// before: the same agent had to be found again on each. A surface that opens a session says so here; the others
// hear it (SSE `focus`) and follow or offer a jump, by their own rule (native/CONTRACT.md "Focus").
//
// It lives in this daemon's memory only: it is where the owner is looking, not work, so it is not recorded in the
// truth file, does not travel to other hosts, and is gone after 12 hours or a restart.
export const SOURCES = ['web', 'tui', 'mac', 'menubar', 'chrome', 'safari', 'deck', 'ios'];
const MAX_AGE_MS = 12 * 3600_000;
export const _deps = { now: () => Date.now() };

let current = null;
const listeners = new Set();
/** Hear each focus as it is set: fn(focus). Returns an unsubscribe. */
export function onFocus(fn) { listeners.add(fn); return () => listeners.delete(fn); }

const text = (v, name, max) => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} must be a non-empty string`);
  if (v.length > max || /[\x00-\x1f\x7f]/.test(v)) throw new Error(`${name} is too long or holds control characters`);
  return v.trim();
};

export const ops = {
  /** The owner opened a session on `source`. Answers { ok, focus }; every other surface hears the same object. */
  'focus.set'({ id, host, source, name } = {}) {
    const src = text(source, 'source', 20);
    if (!SOURCES.includes(src)) throw new Error(`source must be one of ${SOURCES.join(', ')}`);
    const focus = { id: text(id, 'id', 200), host: host == null || host === '' ? 'local' : text(host, 'host', 200), name: name == null || name === '' ? null : text(String(name), 'name', 200), source: src, at: new Date(_deps.now()).toISOString() };
    current = focus;
    for (const fn of listeners) { try { fn(focus); } catch { /* a listener must never fail the op */ } }
    return { ok: true, focus };
  },
  /** The last focus, { id, host, name, source, at }, or null when none was set in the last 12 hours. */
  'focus.get'() {
    if (current && _deps.now() - Date.parse(current.at) > MAX_AGE_MS) current = null;
    return { focus: current };
  },
};

/** For tests. */
export function _reset() { current = null; listeners.clear(); }
