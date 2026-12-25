// One directory watched for changed files, for the board's watches (core/agent-watch.js: Claude Code's registry and
// the agents' reports): fs.watch events coalesced per file, and whether the watch still hears that directory, so the
// board's pass can start it again instead of leaving only the pass until the daemon restarts.
import { watch as fsWatch, existsSync, statSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Which directory a path names now: its device, inode and birth time. An inode number alone can come back for a
 * directory removed and made again (ext4 hands a freed one out again), and the watch on the old one hears nothing.
 * The birth time counts only where the system keeps one: Linux without statx, and file systems with none, report 0 or
 * the change time there, which moves with every file added or removed, so the directory would look replaced at every
 * look. It counts from the first look where it differs from the change time (withBirth): a directory just made has the
 * two equal until a file is added, and from then on its birth time stays where it was while the change time moves. A
 * birth time that differs from both the change time and the one it had at the start is another directory, made again
 * on the same inode before that look.
 */
const keepsBirth = (st) => Number(st.birthtimeMs) > 0 && st.birthtimeMs !== st.ctimeMs;
const identity = (st, withBirth) => `${st.dev}:${st.ino}${withBirth ? `:${st.birthtimeMs}` : ''}`;

/**
 * Watch dir: onFile(name) once per burst of events on a file whose name accept() takes, coalesced per file over
 * coalesceMs. Returns stop(), and stop.armed(): false once nothing can be heard: the directory was missing or could
 * not be watched, the watcher failed, it was stopped, or the directory was removed or replaced since (a watch on a
 * removed directory hears nothing more, and some systems say nothing about it; Linux names the directory itself in
 * its last event). readFirst: every file there is read once at the start, as if it had just changed, so what changed
 * while nothing watched (before a watch started again) is heard too. onFile's own failure is its own.
 */
export function watchDir(dir, onFile, { accept = () => true, coalesceMs = 100, watch = fsWatch, readFirst = false, stat = statSync } = {}) {
  const idle = () => {};
  idle.armed = () => false;
  let id, withBirth, birth0;
  try { if (!existsSync(dir)) return idle; const st = stat(dir); withBirth = keepsBirth(st); birth0 = Number(st.birthtimeMs) || 0; id = identity(st, withBirth); } catch { return idle; }
  const same = () => {
    let st;
    try { st = stat(dir); } catch { return false; }
    if (!withBirth && birth0 > 0 && keepsBirth(st) && identity(st, false) === id) {
      if (st.birthtimeMs !== birth0) return false;   // a kept birth time, not the one it had: made again on that inode
      withBirth = true; id = identity(st, true);
    }
    return identity(st, withBirth) === id;
  };
  const self = path.basename(dir);
  const due = new Map();
  let w, over = false;   // over: failed, or stopped
  const run = (f) => {
    due.delete(f);
    try { Promise.resolve(onFile(f)).catch(() => {}); } catch { /* the listener's own failure */ }
  };
  const close = () => { over = true; try { w?.close(); } catch { /* closed */ } };
  try {
    w = watch(dir, { persistent: false }, (_type, file) => {
      const f = file == null ? '' : String(file);
      // The directory itself (removed or moved away, on Linux): nothing more comes from this watch.
      if (f === self && !same()) { close(); return; }
      if (!f || due.has(f) || !accept(f)) return;
      due.set(f, setTimeout(() => run(f), coalesceMs));
    });
    w.on?.('error', close);
  } catch { return idle; }
  // After the watch is up, so a file that changes while the folder is read is heard either way (coalesced into one).
  if (readFirst) {
    let names = [];
    try { names = readdirSync(dir); } catch { /* nothing to read: armed() says whether it went */ }
    for (const f of names) if (!due.has(f) && accept(f)) due.set(f, setTimeout(() => run(f), 0));
  }
  const stop = () => {
    for (const t of due.values()) clearTimeout(t);
    due.clear();
    close();
  };
  stop.armed = () => !over && same();
  return stop;
}
