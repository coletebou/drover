// Focus: the session the owner is looking at, shared between surfaces (native/CONTRACT.md "Focus"). Pure.
//
// The side panel is a COMPANION surface: it follows a focus set by another source (the web UI, the Mac app, the
// TUI): it selects that session and scrolls to it, says "Following web: <name>", and offers to stop following. When
// the owner selects a session in the panel, it calls focus.set with its own source ("chrome" or "safari"), and
// ignores the echo of its own events. A daemon without the op or the event leaves all of this inert.

export const FOCUS_TOPIC = 'focus';
/** Sources the contract names, with the words the note uses. */
export const SOURCE_LABEL = Object.freeze({ web: 'web', tui: 'terminal', mac: 'Mac app', menubar: 'menu bar', chrome: 'Chrome', safari: 'Safari', deck: 'Deck', ios: 'iPhone app' });
/** A focus older than this is history, not "what the owner is looking at": it is not followed at start-up. */
export const FRESH_FOCUS_MS = 10 * 60_000;

/** "safari" for the Safari build (its actor is "safari"), else "chrome". */
export function focusSourceFor(settings) {
  return String(settings?.actor ?? '').toLowerCase() === 'safari' ? 'safari' : 'chrome';
}

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');

/** @returns {{ id: string, host: string, name: string, source: string, at: string|null }|null} */
export function normalizeFocus(raw) {
  const f = raw && typeof raw === 'object' && raw.focus && typeof raw.focus === 'object' && !raw.id ? raw.focus : raw;
  if (!f || typeof f !== 'object' || !str(f.id)) return null;
  return { id: str(f.id), host: str(f.host, 120) || 'local', name: str(f.name, 120), source: str(f.source, 40), at: typeof f.at === 'string' && !Number.isNaN(Date.parse(f.at)) ? f.at : null };
}

/** The focus.set arguments for a session the owner selected here. `name` rides along when it is known. */
export function focusSetArgs(target, source) {
  const name = str(target?.name, 120);
  return { id: target.id, host: target.host || 'local', source, ...(name && name !== 'manager' ? { name } : {}) };
}

/** True for an op the daemon does not have (an older daemon): the feature then stays quiet. */
export const isUnknownFocusOp = (err) => /unknown op/i.test(String(err?.message ?? ''));

/**
 * Should the panel jump to this focus?
 * @param {ReturnType<typeof normalizeFocus>} focus
 * @param {{ source: string, following: boolean, target: {host: string, id: string}|null, now?: number, maxAgeMs?: number }} ctx
 *   `maxAgeMs` (start-up only): ignore a focus older than that.
 * @returns {{ follow: boolean, reason: 'ok'|'none'|'own'|'stopped'|'same'|'old' }}
 */
export function followDecision(focus, { source, following, target, now = Date.now(), maxAgeMs } = {}) {
  if (!focus) return { follow: false, reason: 'none' };
  if (focus.source === source) return { follow: false, reason: 'own' };
  if (!following) return { follow: false, reason: 'stopped' };
  if (target && target.id === focus.id && (target.host || 'local') === focus.host) return { follow: false, reason: 'same' };
  if (maxAgeMs != null && focus.at && now - Date.parse(focus.at) > maxAgeMs) return { follow: false, reason: 'old' };
  return { follow: true, reason: 'ok' };
}

/** "Following web: Tidy the release notes". */
export function followNote(focus) {
  const who = SOURCE_LABEL[focus?.source] ?? focus?.source ?? 'another surface';
  return `Following ${who}${focus?.name ? `: ${focus.name}` : ''}`;
}
