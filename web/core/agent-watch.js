// The board follows a change of state within about a second (docs/specs/2026-12-20-one-agent.md "When the board
// changes"): the daemon watches Claude Code's registry (~/.claude/sessions/<pid>.json: busy, waiting while a dialog is
// up, idle, shell) and the agents' reports (<state dir>/reports/), and when either says something new the board is
// read again at once instead of on the next 15 s pass, which stays as the backstop (a file system that delivers no
// watch events, an agent that reports nothing).
//
// Only a change the board shows counts: a report rewritten for every tool call (working, again) or a registry file
// touched with the same status is not one. Changes are coalesced: at most one refresh a second, and the last change in
// a burst is always followed by one. A watch that hears nothing (the registry folder did not exist yet when the daemon
// started, the watcher failed, the folder was removed or replaced) is started again on the pass's period, so after one
// of those only that period is lost, not every change until the daemon restarts.
import * as claude from './claude.js';
import { watchReports as watchReportsDir } from './agent-reports.js';

export const THROTTLE_MS = 1000;
export const REARM_MS = 15_000;
const KEEP = 5000;

/** What of a registry row the board shows: its status (dead once its process is gone) and what it waits for. Pure. */
export const rowSignature = (row) => `${row?.alive === false ? 'dead' : String(row?.status ?? '')}|${row?.waitingFor ?? ''}`;
/** What of a report the board shows: its state word, or that it is gone. Pure. */
export const reportSignature = (report) => (report ? String(report.state) : 'gone');

function remember(map, key, sig) {
  if (map.get(key) === sig) return false;
  map.delete(key);
  map.set(key, sig);
  if (map.size > KEEP) map.delete(map.keys().next().value);
  return true;
}

/**
 * Start watching. onRow(row) and onReport({ name, report }) see every event as it comes (a request held for the
 * session settles on them); onChange(why) runs, throttled, when the board would show something new. Returns a stop(),
 * whose stop.changed(why) is the same throttled refresh for a change that comes from elsewhere (core/requests.js), and
 * stop.rearm(), run every rearmMs (0: only when called), which starts again each watch whose stop() says armed() false
 * (core/dir-watch.js) and returns how many now hear their folder.
 */
export function start({
  onChange, onRow = () => {}, onReport = () => {}, throttleMs = THROTTLE_MS, rearmMs = REARM_MS,
  watchRegistry = claude.watchRegistry, watchReports = watchReportsDir,
  now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, setEvery = setInterval, clearEvery = clearInterval,
} = {}) {
  if (typeof onChange !== 'function') throw new Error('onChange must be a function');
  const rows = new Map(), reports = new Map();
  let last = -Infinity, timer = null, why = null;
  const fire = (reason) => { last = now(); try { onChange(reason); } catch { /* the listener's own failure */ } };
  const changed = (reason) => {
    why = reason;
    if (timer) return;
    const wait = last + throttleMs - now();
    if (wait <= 0) { why = null; fire(reason); return; }
    timer = setTimer(() => { timer = null; const r = why; why = null; fire(r); }, wait);
    timer?.unref?.();
  };
  // Each watch, how to start it, and the signatures it has seen (forgotten when it starts again, and each start reads
  // its folder once: what changed while it was deaf is heard then, a held request sees those rows, and a pid file
  // removed later still names the session that ended).
  const watches = [
    { seen: rows, start: () => watchRegistry((row) => {
      if (!row?.sessionId) return;
      try { onRow(row); } catch { /* the listener's own failure */ }
      const sig = rowSignature(row);
      if (remember(rows, row.sessionId, sig)) changed(`registry ${row.sessionId} ${sig}`);
    }, { readFirst: true }) },
    { seen: reports, start: () => watchReports(({ name, report }) => {
      if (!name) return;
      try { onReport({ name, report }); } catch { /* the listener's own failure */ }
      const sig = reportSignature(report);
      if (remember(reports, name, sig)) changed(`report ${name} ${sig}`);
    }, { readFirst: true }) },
  ];
  // A start that throws is a watch that hears nothing, tried again on the next period: never an exception out of the
  // daemon's timer.
  const deaf = () => {};
  deaf.armed = () => false;
  const begin = (w) => { try { return w.start(); } catch { return deaf; } };
  for (const w of watches) w.stop = begin(w);
  let stopped = false;
  const rearm = () => {
    let hearing = 0;
    for (const w of watches) {
      if (stopped) break;
      // A watch that cannot say (a test's stand-in) is taken as hearing.
      let armed;
      try { armed = typeof w.stop?.armed !== 'function' || w.stop.armed(); } catch { armed = false; }
      if (armed) { hearing++; continue; }
      try { w.stop(); } catch { /* stopped */ }
      w.seen.clear();
      w.stop = begin(w);
      try { if (w.stop?.armed?.() !== false) hearing++; } catch { /* deaf until the next period */ }
    }
    return hearing;
  };
  const every = rearmMs > 0 ? setEvery(() => { try { rearm(); } catch { /* the next period */ } }, rearmMs) : null;
  every?.unref?.();
  const stop = () => {
    stopped = true;
    if (timer) { clearTimer(timer); timer = null; }
    if (every) clearEvery(every);
    for (const w of watches) { try { w.stop?.(); } catch { /* stopped */ } }
  };
  /** Something else the board shows changed (a held request came or went): the same throttled refresh. */
  stop.changed = (reason = 'changed') => changed(String(reason));
  stop.rearm = rearm;
  return stop;
}
