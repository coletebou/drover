// What the daemon's own event loop and ops cost, measured from inside: every client waits on this one thread, so a
// statement or a loop that holds it for seconds makes every surface slow at once, and from outside that looks like
// "the fleet is slow". This keeps three things, all in memory and all cheap:
//
//   the loop    how late timers fire (node's event-loop delay histogram), per five-minute window, and each hold of
//               half a second or more with what was running: the ops in flight and any synchronous section that
//               was timed (sync()).
//   the ops     per op: how many, how many failed, and the p50/p99/max of the last 256 calls.
//   sections    the slowest synchronous sections seen (sync()), by name.
//
// daemon.perf returns it; a hold of two seconds or more is also one log line with its time. Nothing here names a
// session, a path or an argument: op names and section names only.
import { monitorEventLoopDelay } from 'node:perf_hooks';

const RING = 256, STALL_MS = 500, STALL_LOG_MS = 2000, TICK_MS = 200, WINDOW_MS = 5 * 60_000, KEEP_STALLS = 50;

export const _deps = { now: () => Date.now(), hr: () => performance.now(), log: (m) => console.log(m) };

const ops = new Map();        // op -> { n, err, ring: Float64Array, i, max }
const inflight = new Map();   // op -> how many are running
const sections = new Map();   // name -> { n, max, total, last }
const stalls = [];            // newest last
let recentSync = [];          // [{ name, ms, end }] sections that finished in the last few seconds (for a hold's cause)
let started = null, hist = null, timer = null, windowAt = 0, lastWindow = null, expected = 0;

const round = (n) => Math.round(n * 10) / 10;
function quantiles(ring, n) {
  const a = Array.from(ring.subarray(0, Math.min(n, ring.length))).sort((x, y) => x - y);
  if (!a.length) return { p50: 0, p99: 0 };
  const q = (p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
  return { p50: round(q(0.5)), p99: round(q(0.99)) };
}

/** Time one op (or any async step named like one). Counts it as in flight while it runs. */
export async function time(op, fn) {
  const t0 = _deps.hr();
  inflight.set(op, (inflight.get(op) ?? 0) + 1);
  let ok = true;
  try { return await fn(); }
  catch (e) { ok = false; throw e; }
  finally {
    const left = (inflight.get(op) ?? 1) - 1;
    if (left > 0) inflight.set(op, left); else inflight.delete(op);
    record(op, _deps.hr() - t0, ok);
  }
}

/** Record one finished call. */
export function record(op, ms, ok = true) {
  let o = ops.get(op);
  if (!o) { o = { n: 0, err: 0, ring: new Float64Array(RING), i: 0, max: 0 }; ops.set(op, o); }
  o.ring[o.i % RING] = ms; o.i++; o.n++;
  if (!ok) o.err++;
  if (ms > o.max) o.max = ms;
}

/**
 * Time a synchronous section: work that holds the loop for as long as it runs (a sort over every strip, a JSON
 * parse of a large file). Returns what fn returns. The slowest are reported by name, and a hold names the sections
 * that ran inside it.
 */
export function sync(name, fn) {
  const t0 = _deps.hr();
  try { return fn(); }
  finally {
    const ms = _deps.hr() - t0;
    let s = sections.get(name);
    if (!s) { s = { n: 0, max: 0, total: 0 }; sections.set(name, s); }
    s.n++; s.total += ms; if (ms > s.max) s.max = ms;
    if (ms >= 50) { recentSync.push({ name, ms, end: _deps.hr() }); if (recentSync.length > 64) recentSync = recentSync.slice(-32); }
  }
}

function rollWindow(now) {
  if (!hist) return;
  lastWindow = { from: new Date(windowAt).toISOString(), to: new Date(now).toISOString(), ...loopNumbers() };
  hist.reset(); windowAt = now;
}
// The histogram counts how late its own 20 ms timer fired, in nanoseconds (its mean sits near the resolution).
const loopNumbers = () => ({ p50: round(Math.max(0, hist.percentile(50) / 1e6 - 20)), p99: round(Math.max(0, hist.percentile(99) / 1e6 - 20)), max: round(Math.max(0, hist.max / 1e6 - 20)) });

function tick() {
  const hr = _deps.hr(), late = hr - expected;
  expected = hr + TICK_MS;
  if (late >= STALL_MS) {
    const during = [...inflight.keys()].sort();
    const within = recentSync.filter((s) => s.end >= hr - late - 50).sort((a, b) => b.ms - a.ms).slice(0, 4).map((s) => ({ name: s.name, ms: Math.round(s.ms) }));
    const stall = { at: new Date(_deps.now() - late).toISOString(), ms: Math.round(late), during, ...(within.length ? { sync: within } : {}) };
    stalls.push(stall); if (stalls.length > KEEP_STALLS) stalls.shift();
    if (late >= STALL_LOG_MS) _deps.log(`[perf] ${stall.at} the event loop was held ${stall.ms} ms${within.length ? `; sync: ${within.map((s) => `${s.name} ${s.ms} ms`).join(', ')}` : ''}${during.length ? `; in flight: ${during.slice(0, 12).join(', ')}` : ''}`);
  }
  recentSync = recentSync.filter((s) => s.end >= hr - 15_000);
  if (_deps.now() - windowAt >= WINDOW_MS) rollWindow(_deps.now());
}

/** Start measuring the loop (the daemon does, once). Returns a stop function. */
export function start() {
  if (timer) return stop;
  started = _deps.now(); windowAt = started;
  hist = monitorEventLoopDelay({ resolution: 20 }); hist.enable();
  expected = _deps.hr() + TICK_MS;
  timer = setInterval(tick, TICK_MS); timer.unref?.();
  return stop;
}
export function stop() {
  if (timer) clearInterval(timer);
  timer = null; hist?.disable(); hist = null;
}

/** For tests: forget everything measured. */
export function reset() { ops.clear(); inflight.clear(); sections.clear(); stalls.length = 0; recentSync = []; lastWindow = null; }

/** One check of the loop, as the timer runs it (for tests, with _deps.hr set). */
export const _tick = tick;
export const _arm = (hr) => { expected = hr + TICK_MS; };

/**
 * The numbers: { since, loop: { measuring, window, previous, stalls }, ops: [{ op, n, errors, p50, p99, max }],
 * sections: [{ name, n, max, mean }], inFlight }. Times in ms. ops are the slowest by p99 first (top: how many).
 */
export function snapshot({ top = 40 } = {}) {
  const lim = Math.max(1, Math.min(200, Math.floor(Number(top)) || 40));
  const rows = [...ops.entries()].map(([op, o]) => ({ op, n: o.n, errors: o.err, ...quantiles(o.ring, o.i), max: round(o.max) }))
    .sort((a, b) => b.p99 - a.p99 || b.n - a.n).slice(0, lim);
  const secs = [...sections.entries()].map(([name, s]) => ({ name, n: s.n, max: round(s.max), mean: round(s.total / s.n) })).sort((a, b) => b.max - a.max).slice(0, lim);
  return {
    since: started ? new Date(started).toISOString() : null,
    loop: {
      measuring: Boolean(hist),
      window: hist ? { from: new Date(windowAt).toISOString(), ...loopNumbers() } : null,
      previous: lastWindow,
      stalls: stalls.slice(-20),
      stallCount: stalls.length,
    },
    ops: rows,
    sections: secs,
    inFlight: Object.fromEntries(inflight),
  };
}

export const ops_ = { 'daemon.perf': async ({ top } = {}) => snapshot({ top }) };
