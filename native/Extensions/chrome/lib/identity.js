// One identity per session, everywhere (native/CONTRACT.md "One identity per session"). Pure.
//
// Strips, attention items and prompt rows may carry `identity: { title, folder, host, window }`. Every row shows
// the same two lines: primary = the session's current title, secondary = `folder · host` (plus the tmux window
// where there is room). A daemon that sends no identity gets what each surface showed before: the name (or, for a
// prompt, its label) and the host.

const str = (v, max = 160) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : '');

/** The last part of a working directory ("~/code/demo" -> "demo"). */
export function folderOf(cwd) {
  const parts = String(cwd ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1].slice(0, 120) : '';
}

/** A well-formed identity, or null when the daemon sent none (or nothing usable). */
export function normalizeIdentity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = { title: str(raw.title), folder: str(raw.folder, 120), host: str(raw.host, 120), window: str(raw.window, 120) };
  return id.title || id.folder || id.host || id.window ? id : null;
}

const join = (...parts) => parts.filter(Boolean).join(' · ');

/**
 * Primary and secondary text for a board strip, waiting/working item or attention item.
 * @param {{ name?: string, host?: string, identity?: object|null }} item
 * @param {{ window?: boolean }} [o] add the tmux window to the secondary line
 */
export function identityOf(item, { window = false } = {}) {
  const id = normalizeIdentity(item?.identity);
  const host = id?.host || str(item?.host, 120);
  return {
    primary: id?.title || str(item?.name) || str(item?.id, 12),
    secondary: join(id?.folder, host, window ? id?.window : ''),
    folder: id?.folder ?? '',
    host: host ?? '',
    window: id?.window ?? '',
  };
}

/**
 * Primary and secondary text for a prompt row: primary = `sessionTitle ?? label`, secondary = `folder · host`.
 * Without `identity` the folder is the record's project (or the last part of its cwd) and the host is the record's.
 * @param {{ sessionTitle?: string, label?: string, identity?: object|null, project?: string, cwd?: string, host?: string }} p
 */
export function promptIdentity(p, { window = false } = {}) {
  const id = normalizeIdentity(p?.identity);
  const primary = str(p?.sessionTitle) || id?.title || str(p?.label);
  const folder = id?.folder || str(p?.project, 120) || folderOf(p?.cwd);
  const host = id?.host || str(p?.host, 120);
  return { primary, secondary: join(folder, host, window ? id?.window : ''), folder, host, window: id?.window ?? '', hasIdentity: Boolean(id || str(p?.sessionTitle)) };
}
