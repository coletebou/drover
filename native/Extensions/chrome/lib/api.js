// HTTP client for the Drover daemon. Pure: no chrome.* here, `fetch` is
// injected so node --test can drive it. The token is sent only as a bearer
// header and never appears in an error message, a URL or a log line.

export const STREAM_PATH = '/api/stream';
/** Reads (and everything not listed below) give up after this: a daemon that has not answered in 20 s is not answering. */
export const READ_TIMEOUT_MS = 20_000;
const DEFAULT_TIMEOUT_MS = READ_TIMEOUT_MS;
/** Ops that legitimately take longer (they wait on another machine, an agent or a sync). Everything else is a read. */
const LONG_OPS = Object.freeze({
  'sessions.message': 60_000, 'agents.send': 60_000, 'sessions.answer': 30_000, 'tmux.answer': 30_000, 'launch.start': 90_000, 'launch.run': 90_000,
  'prompts.sync': 90_000, 'search.semantic': 45_000, 'search.grepFleet': 45_000, 'search.fleet': 45_000,
});
/** The deadline for an op by name (ms): 20 s for a read, longer for the long ops. A call's own `timeoutMs` wins. */
export function opTimeoutMs(name, base = READ_TIMEOUT_MS) {
  return Math.max(LONG_OPS[name] ?? 0, base);
}

/** Error kinds the UI knows how to explain. */
export const ErrorKind = Object.freeze({
  NOT_CONFIGURED: 'not-configured', // no server URL or token yet
  NO_PERMISSION: 'no-permission',   // host permission for the origin not granted
  UNAUTHORIZED: 'unauthorized',     // 401: wrong token
  FORBIDDEN: 'forbidden',           // 403: bad origin (DROVER_ALLOW_ORIGINS) or refused op
  UNREACHABLE: 'unreachable',       // network error or timeout
  SERVER: 'server',                 // 5xx or { ok: false }
  BAD_RESPONSE: 'bad-response',     // not JSON, or not the expected envelope
});

export class ApiError extends Error {
  /** @param {string} kind one of ErrorKind @param {string} message safe to show @param {{status?: number, op?: string}} [extra] */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = extra.status ?? null;
    this.op = extra.op ?? null;
    this.timeout = extra.timeout === true;
  }
}

/**
 * The daemon's origin from what the user typed: scheme and host[:port], no
 * path, no trailing slash. Throws ApiError(NOT_CONFIGURED) when unusable.
 * @param {string} input
 * @returns {string} e.g. "http://127.0.0.1:7337"
 */
export function normalizeBaseUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new ApiError(ErrorKind.NOT_CONFIGURED, 'Set the server URL in options.');
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { throw new ApiError(ErrorKind.NOT_CONFIGURED, 'The server URL is not a valid URL.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApiError(ErrorKind.NOT_CONFIGURED, 'The server URL must start with http:// or https://.');
  if (u.username || u.password) throw new ApiError(ErrorKind.NOT_CONFIGURED, 'Put the token in the token field, not in the URL.');
  return u.origin;
}

/**
 * The host-permission match pattern for a base URL (port kept, path wildcard).
 * @param {string} baseUrl @returns {string} e.g. "http://127.0.0.1:7337/*"
 */
export function originPattern(baseUrl) {
  return `${normalizeBaseUrl(baseUrl)}/*`;
}

/**
 * @param {{ baseUrl: string, token: string, fetch?: typeof fetch, timeoutMs?: number }} opts
 */
export function createClient({ baseUrl, token, fetch: fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const origin = normalizeBaseUrl(baseUrl);
  if (typeof token !== 'string' || !token.trim()) throw new ApiError(ErrorKind.NOT_CONFIGURED, 'Set the token in options.');
  const auth = `Bearer ${token.trim()}`;

  /**
   * Call an op (always POST: the daemon accepts reads that way and refuses mutating GETs).
   * Resolves with `result` from `{ ok: true, result }`.
   * @param {string} op @param {object} [args] @param {{ signal?: AbortSignal, timeoutMs?: number }} [o]
   */
  async function op(name, args = {}, o = {}) {
    if (!/^[a-zA-Z.]+$/.test(name)) throw new ApiError(ErrorKind.BAD_RESPONSE, `Bad op name.`, { op: name });
    return jsonRequest(`/api/op/${name}`, { body: args ?? {}, ...o, timeoutMs: o.timeoutMs ?? opTimeoutMs(name, timeoutMs), label: name });
  }

  async function jsonRequest(path, { body, signal, timeoutMs: deadline = timeoutMs, label } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), deadline);
    const onAbort = () => ctrl.abort();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      let res;
      try {
        res = await fetchImpl(`${origin}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: ctrl.signal,
          credentials: 'omit',
          cache: 'no-store',
          droverTimeoutMs: deadline, // consumed by Safari's native fetch proxy
        });
      } catch {
        const timedOut = ctrl.signal.aborted && !signal?.aborted;
        throw new ApiError(ErrorKind.UNREACHABLE, timedOut ? `${label || origin} did not answer in time (${Math.round(deadline / 1000)} s).` : `Cannot reach ${origin}.`, { op: label, timeout: timedOut });
      }
      return await parseEnvelope(res, label);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function readApproval(id) {
    const result = await jsonRequest(`/api/approvals?${new URLSearchParams({ id })}`, { label: 'approvals.get' });
    return result?.items?.find((item) => item?.id === id) ?? null;
  }

  function answerApproval(id, choice, via) {
    return jsonRequest('/api/approvals/answer', { body: { id, choice, via }, label: 'approvals.answer' });
  }

  /**
   * The fetch init for the SSE stream (used by lib/sse.js). `topics` asks for only those events (`?topics=a,b`);
   * a daemon from before topics ignores it and sends everything. The token stays in the header.
   * @param {{topics?: string[]}} [o]
   */
  function streamRequest({ topics } = {}) {
    const list = Array.isArray(topics) ? topics.filter((t) => /^[a-z]+$/.test(t)) : [];
    const query = list.length ? `?topics=${list.join(',')}` : '';
    return { url: `${origin}${STREAM_PATH}${query}`, init: { method: 'GET', headers: { authorization: auth, accept: 'text/event-stream' }, credentials: 'omit', cache: 'no-store' } };
  }

  /**
   * Ask the daemon to stream a local Claude session's new turns as SSE `turn` events (POST /api/follow), or to
   * stop (`on: false`). Best effort: a daemon or browser that refuses it leaves the page on polling.
   */
  async function follow(id, on = true) {
    if (typeof id !== 'string' || !id) return false;
    try {
      const res = await fetchImpl(`${origin}/api/follow`, {
        method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify({ id, on }),
        credentials: 'omit', cache: 'no-store', keepalive: !on,
      });
      return res.ok;
    } catch { return false; }
  }

  return { origin, op, streamRequest, follow, readApproval, answerApproval };
}

async function parseEnvelope(res, op) {
  let body = null;
  try { body = await res.json(); } catch { /* handled below */ }
  if (res.status === 401) throw new ApiError(ErrorKind.UNAUTHORIZED, 'The daemon rejected the token.', { status: 401, op });
  if (res.status === 403) {
    const why = body?.error === 'bad origin' ? 'The daemon refused this extension\'s origin. Add it to DROVER_ALLOW_ORIGINS.' : safeMessage(body?.error) ?? 'Refused by the daemon.';
    throw new ApiError(ErrorKind.FORBIDDEN, why, { status: 403, op });
  }
  if (!body || typeof body !== 'object') throw new ApiError(ErrorKind.BAD_RESPONSE, `Unexpected answer from the daemon (HTTP ${res.status}).`, { status: res.status, op });
  if (!res.ok || body.ok === false) throw new ApiError(ErrorKind.SERVER, safeMessage(body.error) ?? `HTTP ${res.status}`, { status: res.status, op });
  if (!('result' in body)) throw new ApiError(ErrorKind.BAD_RESPONSE, 'The daemon answered without a result.', { status: res.status, op });
  return body.result;
}

/** Server error strings are shown in the UI: cap their length and drop anything token-like. */
export function safeMessage(s) {
  if (typeof s !== 'string' || !s.trim()) return null;
  return s.replace(/[A-Za-z0-9_-]{32,}/g, (word) =>
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(word) ? word : '[redacted]').slice(0, 450);
}
