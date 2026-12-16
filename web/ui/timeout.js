// Request deadlines for the browser client: a daemon that stalls must not leave a view on "Loading" forever.
// Pure (no DOM, no fetch of its own); api.js wraps every request with it. Tests in test/ui-timeout.test.js.

/** Reads, and anything that is not known to run long: the daemon answers or the call fails after this. */
export const DEFAULT_TIMEOUT_MS = 20_000;
/** Known long operations: a launch starts a process and waits for its window, a message to a remote manager rides ssh... */
export const LONG_TIMEOUT_MS = 120_000;
/**
 * Ops that legitimately take longer than a read: starting things, waiting on a reply, running a command, scans and
 * reviews. Matched on the op name; a caller can always pass its own timeoutMs (0 turns the deadline off).
 */
const LONG_OPS = /^(launch\.|sessions\.message$|sessions\.answer$|headless\.|survey\.run$|spaces\.|mrs\.review$|preserve\.|files\.wait$|docker\.(run|exec)$|search\.(embed|reindex)$|prompts\.sync$|reflections\.|skills\.workshop\.|memory\.write$|tmux\.(send|answer|new)$|openclaw\.(check|sweep)$)/;

/** The deadline for one op, in ms (0: none): an explicit option wins, then the table, then the default. */
export function timeoutFor(op, explicit) {
  if (explicit !== undefined && explicit !== null) return Number.isFinite(Number(explicit)) && Number(explicit) >= 0 ? Number(explicit) : DEFAULT_TIMEOUT_MS;
  return LONG_OPS.test(String(op ?? '')) ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

/** "20 s", "2 min": a deadline as words for an error. */
export function secondsLabel(ms) {
  const s = Math.round(ms / 1000);
  return s >= 120 && s % 60 === 0 ? `${s / 60} min` : `${s} s`;
}

/** The error text of a request that ran out of time. `where` names a host other than the front daemon. */
export function timeoutMessage(ms, where = null) {
  return `the daemon did not answer in ${secondsLabel(ms)}${where && where !== 'local' ? ` (${where})` : ''}`;
}

/**
 * An AbortSignal that fires after `ms` (0: never) or when `outer` aborts, whichever is first. `timedOut()` tells
 * which. Always call `done()` when the request ends (it clears the timer). Timers are read at call time, so a test's
 * mocked setTimeout works.
 */
export function deadline(ms, outer) {
  const ctl = new AbortController();
  let fired = false; let timer = null;
  const onOuter = () => ctl.abort(outer.reason);
  if (outer) { if (outer.aborted) ctl.abort(outer.reason); else outer.addEventListener('abort', onOuter, { once: true }); }
  if (ms > 0 && !ctl.signal.aborted) timer = setTimeout(() => { fired = true; ctl.abort(new Error('timeout')); }, ms);
  return {
    signal: ctl.signal,
    timedOut: () => fired,
    done() { if (timer) { clearTimeout(timer); timer = null; } outer?.removeEventListener?.('abort', onOuter); },
  };
}
