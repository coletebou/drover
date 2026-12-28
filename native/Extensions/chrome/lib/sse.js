// Server-sent events client for GET /api/stream. Pure: fetch and timers are
// injected so node --test can drive it. The token only travels in the request
// headers built by lib/api.js (client.streamRequest()), never in logs.

/**
 * WHATWG event-stream parser.
 * @param {(e: {event: string, data: string, id: string|null, retry: number|null}) => void} onEvent
 */
export function createSseParser(onEvent) {
  let buf = '';
  let first = true;
  let skipLf = false; // previous chunk ended with CR
  let event = '';
  let data = [];
  let hasData = false;
  let id = null;
  let retry = null;

  function dispatch() {
    if (hasData) onEvent({ event: event || 'message', data: data.join('\n'), id, retry });
    event = ''; data = []; hasData = false; id = null; retry = null;
  }

  function line(l) {
    if (l === '') return dispatch();
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    let field = l;
    let value = '';
    if (i >= 0) {
      field = l.slice(0, i);
      value = l.slice(i + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    }
    if (field === 'event') event = value;
    else if (field === 'data') { data.push(value); hasData = true; }
    else if (field === 'id') { if (!value.includes('\0')) id = value; }
    else if (field === 'retry') { if (/^\d+$/.test(value)) retry = Number(value); }
  }

  return {
    push(chunk) {
      let s = String(chunk ?? '');
      if (first && s.length) { if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); first = false; }
      if (skipLf && s.length) { if (s[0] === '\n') s = s.slice(1); skipLf = false; }
      buf += s;
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        const c = buf[i];
        if (c === '\n') { line(buf.slice(start, i)); start = i + 1; }
        else if (c === '\r') {
          line(buf.slice(start, i));
          if (i + 1 < buf.length) { if (buf[i + 1] === '\n') i++; }
          else skipLf = true;
          start = i + 1;
        }
      }
      buf = buf.slice(start);
    },
    end() {
      buf = ''; event = ''; data = []; hasData = false; id = null; retry = null;
    },
  };
}

/** Heartbeat limit: the daemon pings every 20 s, so 45 s of silence (not even a ping) means the stream is dead. */
export const HEARTBEAT_MS = 45_000;
/** The backoff starts over only after a stream stayed open this long: one that drops right after `hello` still backs off. */
export const HEALTHY_MS = 10_000;

/**
 * What a failed stream status means: only a refused token or origin (401/403) is terminal, everything else
 * (a 5xx, a 404 from a daemon that is restarting, a dropped connection) is transient and reconnects.
 * @param {number} status @returns {'rejected'|'transient'}
 */
export function classifyStreamStatus(status) {
  return status === 401 || status === 403 ? 'rejected' : 'transient';
}

/**
 * Keep an SSE connection open, reconnecting with jittered exponential backoff (1 s doubling to 30 s, reset by a
 * stream that stayed open for HEALTHY_MS). State callbacks: `retrying` carries `{ attempt, delayMs, reason }`
 * (reason: `http-<status>`, `timeout`, `dropped` or `network`); `error` carries `{ status }` and only comes for
 * 401/403, after which it stops.
 * @param {{ request: {url: string, init?: object}, fetch?: Function, onEvent: (event: string, data: any) => void,
 *   onState?: (state: 'connecting'|'open'|'retrying'|'error'|'closed', info?: object) => void,
 *   connectTimeoutMs?: number, heartbeatMs?: number, backoff?: {min: number, max: number}, random?: () => number, setTimer?: Function, clearTimer?: Function, now?: () => number }} opts
 */
export function connectStream({
  request, fetch: fetchImpl = globalThis.fetch, onEvent, onState = () => {},
  backoff = { min: 1000, max: 30000 }, random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout,
  connectTimeoutMs = 15_000, heartbeatMs = HEARTBEAT_MS, now = Date.now,
}) {
  let closed = false;
  let ctrl = null;
  let retryTimer = null;
  let watchdog = null;
  let attempt = 0;
  let serverRetry = null;

  const state = (s, info) => { if (!closed) { try { onState(s, info); } catch { /* ignore */ } } };

  function scheduleRetry(reason) {
    if (closed) return;
    const base = serverRetry ?? backoff.min;
    const delay = Math.round(Math.min(backoff.max, base * 2 ** attempt) * (0.5 + random() * 0.5));
    state('retrying', { attempt: attempt + 1, delayMs: delay, reason });
    if (closed) return;
    attempt += 1;
    retryTimer = setTimer(() => { retryTimer = null; run(); }, delay);
  }

  async function run() {
    if (closed) return;
    ctrl = new AbortController();
    const controller = ctrl;
    const signal = controller.signal;
    let reader;
    let cancelRead;
    let terminal = false;
    let reason = 'network';
    let silent = false;
    let openedAt = null;
    state('connecting');
    if (closed) return;
    const arm = (ms) => {
      if (watchdog !== null) clearTimer(watchdog);
      watchdog = setTimer(() => { silent = true; controller.abort(); }, ms);
    };
    try {
      arm(connectTimeoutMs);
      const res = await fetchImpl(request.url, { ...(request.init ?? {}), signal });
      if (closed || signal.aborted) return;
      if (classifyStreamStatus(res.status) === 'rejected') {
        terminal = true;
        state('error', { status: res.status });
        return;
      }
      if (!res.ok || !res.body) { reason = `http-${res.status}`; return; }

      arm(heartbeatMs);
      openedAt = now();
      state('open');
      if (closed) return;
      const parser = createSseParser((e) => {
        if (closed || signal.aborted) return;
        if (e.retry != null) serverRetry = e.retry;
        let parsed = e.data;
        try { parsed = JSON.parse(e.data); } catch { /* keep raw string */ }
        try { onEvent(e.event, parsed); } catch { /* a bad handler must not kill the stream */ }
      });
      const decoder = new TextDecoder();
      reader = res.body.getReader();
      // Cancel the read too: some fetch implementations do not abort an already-open response body.
      cancelRead = () => { reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancelRead, { once: true });
      while (!closed && !signal.aborted) {
        const { done, value } = await reader.read();
        if (done || closed || signal.aborted) break;
        arm(heartbeatMs);
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
      reason = 'dropped';
    } catch { /* network error or abort */ }
    finally {
      if (watchdog !== null) clearTimer(watchdog);
      watchdog = null;
      if (cancelRead) signal.removeEventListener('abort', cancelRead);
      reader?.releaseLock();
      if (openedAt !== null && now() - openedAt >= HEALTHY_MS) attempt = 0;
      if (!terminal) scheduleRetry(silent ? 'timeout' : reason);
    }
  }

  run();

  return {
    close() {
      if (closed) return;
      closed = true;
      if (retryTimer !== null) clearTimer(retryTimer);
      if (watchdog !== null) clearTimer(watchdog);
      retryTimer = watchdog = null;
      ctrl?.abort();
      try { onState('closed'); } catch { /* ignore */ }
    },
  };
}
