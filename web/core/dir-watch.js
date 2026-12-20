// One directory watched for changed files, for the board's watches (core/agent-watch.js: Claude Code's registry and
// the agents' reports): fs.watch events coalesced per file, and whether the watch still hears that directory, so the
// board's pass can start it again instead of leaving only the pass until the daemon restarts.
import { watch as fsWatch, existsSync, statSync } from 'node:fs';

/**
 * Watch dir: onFile(name) once per burst of events on a file whose name accept() takes, coalesced per file over
 * coalesceMs. Returns stop(), and stop.armed(): false once nothing can be heard: the directory was missing or could
 * not be watched, the watcher failed, it was stopped, or the directory was removed or replaced since (a watch on a
 * removed directory hears nothing more, and some systems say nothing about it). onFile's own failure is its own.
 */
export function watchDir(dir, onFile, { accept = () => true, coalesceMs = 100, watch = fsWatch } = {}) {
  const idle = () => {};
  idle.armed = () => false;
  let ino;
  try { if (!existsSync(dir)) return idle; ino = statSync(dir).ino; } catch { return idle; }
  const due = new Map();
  let w, over = false;   // over: failed, or stopped
  const run = (f) => {
    due.delete(f);
    try { Promise.resolve(onFile(f)).catch(() => {}); } catch { /* the listener's own failure */ }
  };
  try {
    w = watch(dir, { persistent: false }, (_type, file) => {
      const f = file == null ? '' : String(file);
      if (!f || due.has(f) || !accept(f)) return;
      due.set(f, setTimeout(() => run(f), coalesceMs));
    });
    w.on?.('error', () => { over = true; try { w.close(); } catch { /* closed */ } });
  } catch { return idle; }
  const stop = () => {
    over = true;
    for (const t of due.values()) clearTimeout(t);
    due.clear();
    try { w?.close(); } catch { /* closed */ }
  };
  stop.armed = () => {
    if (over) return false;
    try { return statSync(dir).ino === ino; } catch { return false; }
  };
  return stop;
}
