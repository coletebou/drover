// What daemon.perf says (server contract §10), as lines for the Settings diagnostics card: the event loop's p99 and
// the slowest ops. Pure; tests in test/ui-diagnostics.test.js. Every field may be missing (an older daemon).

const ms = (v) => (Number.isFinite(Number(v)) && v !== null ? `${Number(v) >= 100 ? Math.round(Number(v)) : Number(v).toFixed(Number(v) >= 10 ? 0 : 1)} ms` : '?');

/** { loop: "event loop p50 2 ms · p99 14 ms · max 120 ms", stalls: [...], slow: [{ op, text }] }, or null without perf. */
export function perfLines(perf, { slowest = 6 } = {}) {
  if (!perf || typeof perf !== 'object') return null;
  const l = perf.loop;
  const loop = l ? `event loop p50 ${ms(l.p50)} · p99 ${ms(l.p99)} · max ${ms(l.max)}` : null;
  const stalls = (Array.isArray(l?.stalls) ? l.stalls : []).slice(-5).reverse().map((s) => `${ms(s.ms)} at ${s.at ?? '?'}${s.during ? ` during ${s.during}` : ''}`);
  const slow = (Array.isArray(perf.ops) ? perf.ops : []).filter((o) => o && o.op).slice().sort((a, b) => (Number(b.p99) || 0) - (Number(a.p99) || 0)).slice(0, slowest)
    .map((o) => ({ op: o.op, text: `${o.op}: p50 ${ms(o.p50)} · p99 ${ms(o.p99)} · max ${ms(o.max)} · ${o.n ?? '?'} calls` }));
  return { loop, stalls, slow, since: perf.since ?? null };
}

/** The stream and request health, as lines: "event stream open, last event 4 s ago", "requests working". */
export function connectionLines({ stream = null, health = null, now = Date.now() } = {}) {
  const ago = (t) => (t ? `${Math.max(0, Math.round((now - t) / 1000))} s ago` : 'never');
  const lines = [];
  lines.push(stream ? `event stream ${stream.state}${stream.lastEventAt ? `, last event ${ago(stream.lastEventAt)}` : ''}${stream.error ? ` (${stream.error})` : ''}${stream.attempt ? `, attempt ${stream.attempt}` : ''}` : 'event stream not opened');
  if (health) lines.push(health.failing ? `requests failing: ${health.lastError ?? 'no answer'} (${ago(health.lastFailAt)})` : `requests working, last answer ${ago(health.lastOkAt)}`);
  return lines;
}
