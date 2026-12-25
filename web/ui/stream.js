// The event stream as a fetch reader: the bearer token rides the Authorization header (never the URL), the body is
// parsed as server-sent events, and a dropped, hung or silent connection is reconnected with backoff.
//
//   SseParser      text chunks in, { event, data, id } and comment lines out (the SSE wire format, \n, \r\n or \r)
//   createStream   the connection: connecting -> open -> reconnecting (1 s doubling to 30 s, back to 1 s once data
//                  flows again), a missing ping for 45 s counts as dead, and so does an attempt nobody answers
//                  for as long; close() stops it for good
//
// Everything outside the wire (fetch, timers, clock) is injected, so test/ui-stream.test.js runs it with fakes. The
// daemon pings every 20 s (": ping" comment lines), so 45 s of silence is two missed pings.

/** Incremental server-sent-events parser. onEvent({ event, data, id }), onComment(text) for ": ..." lines. */
export class SseParser {
  constructor({ onEvent, onComment } = {}) { this.onEvent = onEvent; this.onComment = onComment; this.buf = ''; this.reset(); }
  reset() { this.event = ''; this.data = []; this.id = null; }
  push(text) {
    this.buf += text;
    for (;;) {
      const m = /\r\n|\n|\r/.exec(this.buf);
      if (!m) return;
      // A "\r" at the very end may be the first half of "\r\n": wait for the next chunk to know.
      if (m[0] === '\r' && m.index === this.buf.length - 1) return;
      const line = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      this.#line(line);
    }
  }
  #line(line) {
    if (line === '') {
      if (this.data.length) { const ev = { event: this.event || 'message', data: this.data.join('\n'), id: this.id }; this.reset(); this.onEvent?.(ev); } else this.reset();
      return;
    }
    if (line[0] === ':') { this.onComment?.(line.slice(1).trim()); return; }
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    let value = i < 0 ? '' : line.slice(i + 1);
    if (value[0] === ' ') value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
    else if (field === 'id') this.id = value;
    // retry: is the server's hint; our backoff is ours.
  }
}

export const BACKOFF = Object.freeze({ min: 1000, max: 30_000 });
export const DEAD_MS = 45_000;
/** The wait before reconnect attempt n (1-based): 1 s, 2 s, 4 s ... capped at 30 s. */
export const backoffMs = (n, { min, max } = BACKOFF) => Math.min(max, min * 2 ** Math.max(0, n - 1));

/**
 * Open the stream. Options:
 *   url, headers() -> object, fetchFn(url, init) -> Response, onEvent(type, data text), onState(state, info),
 *   timers { set, clear }, now(), deadMs, backoff { min, max }
 * States: 'connecting' (first attempt), 'open' (the daemon answered), 'reconnecting' (after a drop, until it answers
 * again), 'closed' (close() or a rejected token). info: { lastEventAt, lastActivityAt, attempt, retryInMs, error,
 * status }. Returns { close(), kick(), status() }.
 */
export function createStream({ url, headers = () => ({}), fetchFn, onEvent, onState, timers = { set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t) }, now = () => Date.now(), deadMs = DEAD_MS, backoff = BACKOFF } = {}) {
  let closed = false; let state = 'connecting'; let attempt = 0; let everOpened = false;
  let lastEventAt = 0; let lastActivityAt = 0; let error = null; let status = null; let retryInMs = 0;
  let ctl = null; let reader = null; let deadTimer = null; let sleepTimer = null; let wake = null;
  const snapshot = () => ({ state, lastEventAt, lastActivityAt, attempt, retryInMs, error, status });
  const set = (s) => { state = s; try { onState?.(s, snapshot()); } catch (e) { console.error('stream state listener', e); } };
  const disarm = () => { if (deadTimer) { timers.clear(deadTimer); deadTimer = null; } };
  let deadFired = false;
  const arm = () => {
    disarm();
    deadTimer = timers.set(() => {
      deadTimer = null; deadFired = true; error = `no ${state === 'open' ? 'ping' : 'answer'} for ${Math.round(deadMs / 1000)} s`;
      try { ctl?.abort(); } catch { /* already */ }
      Promise.resolve(reader?.cancel?.()).catch(() => {});
    }, deadMs);
  };
  const parser = new SseParser({
    onEvent: (ev) => { lastEventAt = now(); lastActivityAt = lastEventAt; if (ev.event !== 'message' || ev.data) { try { onEvent?.(ev.event, ev.data); } catch (e) { console.error('stream event listener', e); } } },
    onComment: () => { lastActivityAt = now(); },
  });
  const sleep = (ms) => new Promise((resolve) => { wake = resolve; sleepTimer = timers.set(() => { sleepTimer = null; wake = null; resolve(); }, ms); });

  async function connect() {
    ctl = new AbortController(); deadFired = false; reader = null; parser.buf = ''; parser.reset();
    arm();   // a stalled tunnel or a half-open socket never answers: the attempt has the same limit as the stream
    const res = await fetchFn(url, { headers: { accept: 'text/event-stream', ...headers() }, signal: ctl.signal, cache: 'no-store' });
    if (deadFired) throw new Error(error);   // the limit ran out as the answer came: it belongs to an aborted request
    status = res.status;
    if (res.status === 401 || res.status === 403) { error = 'unauthorized: the token was rejected'; closed = true; return; }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    everOpened = true; error = null;
    set('open');
    arm();
    reader = res.body.getReader();
    const dec = new TextDecoder();
    let first = true;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastActivityAt = now(); arm();
      if (first) { first = false; attempt = 0; }   // data flowed: the next drop starts the backoff over
      parser.push(typeof value === 'string' ? value : dec.decode(value, { stream: true }));
    }
    if (!error) error = 'the daemon closed the stream';
  }

  async function run() {
    while (!closed) {
      const want = everOpened || attempt > 0 ? 'reconnecting' : 'connecting';
      if (state !== want) set(want);
      try { await connect(); }
      catch (e) { if (closed) break; error = deadFired ? error : (e?.message ?? String(e)); }
      disarm();
      try { await reader?.cancel?.(); } catch { /* gone */ }
      if (closed) break;
      attempt++;
      retryInMs = backoffMs(attempt, backoff);
      set('reconnecting');
      await sleep(retryInMs);
      retryInMs = 0;
    }
    disarm();
    set('closed');
  }
  // The first state goes out after this function returned: a listener that reads the handle it was given back
  // (`const s = createStream(...)`, then `s` inside the listener) would otherwise run before `s` exists.
  queueMicrotask(() => { if (!closed && state === 'connecting') { try { onState?.('connecting', snapshot()); } catch (e) { console.error('stream state listener', e); } } });
  run();
  return {
    close() {
      if (closed) return;
      closed = true; disarm();
      if (sleepTimer) { timers.clear(sleepTimer); sleepTimer = null; }
      try { ctl?.abort(); } catch { /* already */ }
      Promise.resolve(reader?.cancel?.()).catch(() => {});
      wake?.();
    },
    /** Reconnect now instead of after the wait (the network came back, the tab woke up). */
    kick() { if (sleepTimer) { timers.clear(sleepTimer); sleepTimer = null; const w = wake; wake = null; w?.(); } },
    status: snapshot,
  };
}
