// The board follows a change of state within about a second (docs/specs/2026-12-20-one-agent.md "When the board
// changes"): the daemon watches Claude Code's registry (~/.claude/sessions/<pid>.json: busy, waiting while a dialog is
// up, idle, shell) and the agents' reports (<state dir>/reports/), and when either says something new the board is
// read again at once instead of on the next 15 s pass, which stays as the backstop (a file system that delivers no
// watch events, an agent that reports nothing).
//
// Only a change the board shows counts: a report rewritten for every tool call (working, again) or a registry file
// touched with the same status is not one. Changes are coalesced: at most one refresh a second, and the last change in
// a burst is always followed by one.
import * as claude from './claude.js';
import { watchReports as watchReportsDir } from './agent-reports.js';

export const THROTTLE_MS = 1000;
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
 * whose stop.changed(why) is the same throttled refresh for a change that comes from elsewhere (core/requests.js).
 */
export function start({
  onChange, onRow = () => {}, onReport = () => {}, throttleMs = THROTTLE_MS,
  watchRegistry = claude.watchRegistry, watchReports = watchReportsDir,
  now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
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
  const stops = [
    watchRegistry((row) => {
      if (!row?.sessionId) return;
      try { onRow(row); } catch { /* the listener's own failure */ }
      const sig = rowSignature(row);
      if (remember(rows, row.sessionId, sig)) changed(`registry ${row.sessionId} ${sig}`);
    }),
    watchReports(({ name, report }) => {
      if (!name) return;
      try { onReport({ name, report }); } catch { /* the listener's own failure */ }
      const sig = reportSignature(report);
      if (remember(reports, name, sig)) changed(`report ${name} ${sig}`);
    }),
  ];
  const stop = () => {
    if (timer) { clearTimer(timer); timer = null; }
    for (const s of stops) { try { s?.(); } catch { /* stopped */ } }
  };
  /** Something else the board shows changed (a held request came or went): the same throttled refresh. */
  stop.changed = (reason = 'changed') => changed(String(reason));
  return stop;
}
