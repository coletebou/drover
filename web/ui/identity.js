// One identity per session, everywhere (server contract §7): a session reads the same on a board strip, in the drawer,
// on the Wall, in a prompt row and in the attention list. Primary text is the session's title; secondary is
// "folder · host" (plus the tmux window where there is room). The daemon sends `identity` ({ title, folder, host,
// window }) on strips, attention items and prompt rows; when it is absent every surface falls back to what it showed
// before (name, cwd, host). Pure. Tests in test/ui-identity.test.js.

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The last part of a path ("~/code/app/" -> "app"). */
export function folderOf(cwd) {
  const p = clean(cwd);
  if (!p) return null;
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? null;
}

/** The host to show: "local" is the front daemon, shown by its name when known (otherwise left out). */
export function hostShown(host, frontHost = null) {
  const h = clean(host);
  if (!h || h === 'local') return clean(frontHost);
  return h;
}

/**
 * A session's identity from a strip, session, window or attention item (anything with `identity`, `name`, `cwd`,
 * `host`). Returns { primary, secondary, folder, host, window, tooltip }.
 *   primary    identity.title ?? name ?? the id's first 8 characters
 *   secondary  "folder · host" (+ " · window" when `window` is asked for and the session has one)
 */
export function identityOf(x, { frontHost = null, window: withWindow = false } = {}) {
  const id = x?.identity ?? null;
  const primary = clean(id?.title) ?? clean(x?.title) ?? clean(x?.name) ?? (x?.id ? String(x.id).slice(0, 8) : 'session');
  const folder = clean(id?.folder) ?? folderOf(x?.cwd);
  const host = hostShown(id?.host ?? x?.host, frontHost);
  const win = clean(id?.window) ?? clean(x?.tmux) ?? null;
  const parts = [folder, host];
  if (withWindow && win) parts.push(win);
  const secondary = parts.filter(Boolean).join(' · ');
  return { primary, secondary, folder, host, window: win, tooltip: [primary, secondary, x?.cwd ?? null].filter(Boolean).join('\n') };
}

/**
 * A prompt row's identity: primary is the session's current title (`sessionTitle`), else the prompt's own `label`,
 * else its project; secondary the folder and host as for a session. A prompt whose session is on the board takes
 * the board strip's identity when the daemon sent none, so the row and the session it opens read alike.
 */
export function promptIdentity(p, { frontHost = null, strip = null, window: withWindow = false } = {}) {
  const id = p?.identity ?? null;
  const primary = clean(id?.title) ?? clean(p?.sessionTitle) ?? (strip ? identityOf(strip, { frontHost }).primary : null) ?? clean(p?.label) ?? clean(p?.project) ?? 'prompt';
  const folder = clean(id?.folder) ?? folderOf(p?.cwd) ?? (strip ? identityOf(strip, { frontHost }).folder : null) ?? clean(p?.project);
  const host = hostShown(id?.host ?? (typeof p?.route === 'string' ? p.route : null) ?? p?.host, frontHost);
  const win = clean(id?.window) ?? clean(strip?.tmux) ?? null;
  const secondary = [folder, host, withWindow ? win : null].filter(Boolean).join(' · ');
  return { primary, secondary, folder, host, window: win, tooltip: [primary, secondary, p?.cwd ?? null].filter(Boolean).join('\n') };
}
