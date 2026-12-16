// Focus handoff (server contract §6): the session the owner is looking at, shared between surfaces. The web UI is a
// primary surface: it tells the daemon when the owner opens a session (focus.set, source "web"), never moves its own
// selection because another surface did, and offers a small non-modal "Opened in <source>: <name>" to jump there.
// Pure. Tests in test/ui-focus.test.js.

export const SOURCE = 'web';
const SOURCE_LABEL = { tui: 'the terminal', mac: 'the Mac app', menubar: 'the menu bar', chrome: 'Chrome', safari: 'Safari', deck: 'Deck', ios: 'the iPhone app', web: 'the browser' };
export const sourceLabel = (s) => SOURCE_LABEL[s] ?? (typeof s === 'string' && s ? s : 'another app');

/** The session id a drawer target stands for (a window with an agent counts as its session), or null. */
export function targetSessionId(t) {
  if (!t) return null;
  const id = t.kind === 'session' ? t.id : (t.sessionId ?? t.session?.sessionId ?? null);
  return typeof id === 'string' && id && id !== 'manager' ? id : null;
}

/** The focus.set args for an opened target, or null when it is not a session. The UI's "local" is the daemon's own name. */
export function focusArgs(t, frontHost = null) {
  const id = targetSessionId(t);
  if (!id) return null;
  const host = !t.host || t.host === 'local' ? (frontHost ?? 'local') : t.host;
  return { id, host, source: SOURCE, ...(t.name ? { name: String(t.name).slice(0, 200) } : {}) };
}

/** What to do with a `focus` event: ignore it (our own, malformed, already open here) or offer it. */
export function focusOffer(ev, { current = null, frontHost = null } = {}) {
  if (!ev || typeof ev !== 'object' || typeof ev.id !== 'string' || !ev.id) return null;
  if (ev.source === SOURCE) return null;
  const host = !ev.host || ev.host === frontHost ? 'local' : ev.host;
  if (current && targetSessionId(current) === ev.id && (current.host ?? 'local') === host) return null;
  const name = ev.name || ev.id.slice(0, 8);
  return { text: `Opened in ${sourceLabel(ev.source)}: ${name}`, target: { kind: 'session', id: ev.id, host, name: ev.name ?? undefined }, source: ev.source ?? null };
}

/** drover://session/<id>?host=<host> for the native app; a local session carries the front daemon's own name. */
export function appUrl(id, host, frontHost = null) {
  if (!id) return null;
  const h = !host || host === 'local' ? frontHost : host;
  return `drover://session/${encodeURIComponent(id)}${h ? `?host=${encodeURIComponent(h)}` : ''}`;
}

/** Is this error "the daemon has no focus.set" (an older one)? Then stop asking. */
export const focusUnsupported = (e) => /unknown op|not an op|no such op/i.test(e?.message ?? '');
