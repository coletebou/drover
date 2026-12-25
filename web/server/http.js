// HTTP + SSE front. Thin: parses the request, checks the bearer token, calls
// dispatch(op, args), serializes the result. The UI is served from ../ui.
import { createServer } from 'node:http';
import { readFile, stat, lstat, mkdir, writeFile, unlink, chmod, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path, { dirname } from 'node:path';
import { envvar } from '../core/envvars.js';
import { stateDir } from '../core/paths.js';
import { fileURLToPath } from 'node:url';
import { dispatch, dispatchCached, OPS, cache, notifier, askContextFor, noteProgress, localBoardChanged, BOARD_READS, boardReadKey } from '../core/api.js';
import { router as askRouter } from '../core/ask/router.js';
import { isHub as isAskHub, HUB_ONLY_OPS, hubOnlyRefusal, pageOwner } from '../core/ask/ops.js';
import * as delegates from '../core/delegates.js';
import * as delegateItems from '../core/delegate-items.js';
import { isMutating } from '../core/ops-meta.js';
import * as settingsMod from '../core/settings.js';
import { callOn, onRemoteEvent } from '../core/remote.js';
import * as claude from '../core/claude.js';
import * as launchMod from '../core/launch.js';
import * as events from '../core/events.js';
import * as codex from '../core/codex.js';
import * as hosts from '../core/hosts.js';
import * as pair from '../core/pair.js';
import * as botAuth from '../core/bots/oauth.js';
import * as grok from '../core/bots/grok.js';
import * as approvals from '../core/bots/approvals.js';
import * as channels from '../core/bots/channels.js';
import * as routineSetup from '../core/bots/routine-setup.js';
import * as subscriptions from '../core/bots/subscriptions.js';
import * as clients from '../core/clients.js';
import { startStallWatchdog } from '../core/stall-watchdog.js';
import { markDaemon as markSearchDaemon, startService as startSearch } from '../core/search/service.js';
import * as perf from '../core/perf.js';
import { onFocus } from '../core/focus.js';
import * as openCode from '../core/open-code.js';
import { markDaemon as markPromptsDaemon, startService as startPrompts } from '../core/prompts.js';
import * as plugins from '../core/plugins.js';
import { OWNER } from '../core/owner.js';
import * as openclaw from '../core/openclaw.js';
import * as vitals from '../core/vitals.js';
import * as placement from '../core/placement.js';
import * as mailbox from '../core/mailbox.js';
import * as agentWatch from '../core/agent-watch.js';
import * as requests from '../core/requests.js';
import * as tmux from '../core/tmux.js';

const UI_DIR = path.join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const STATE_DIR = stateDir();
const TOKEN_FILE = path.join(STATE_DIR, 'token');
const WIDGET_TOKEN_FILE = path.join(STATE_DIR, 'widget-token');
// The widget token may read only these two ops (native apps and home-screen widgets).
const WIDGET_PATHS = new Set(['/api/op/native.summary', '/api/op/native.notifications']);
// Bodies are small JSON except uploads (base64 of up to 20 MB, plus slack).
const BODY_LIMITS = { 'uploads.put': 28 * 1024 * 1024, 'files.write': 3 * 1024 * 1024 };
/** A hook's payload is a tool's input (a Write's whole file): room for a large one. */
const HOOK_BODY_LIMIT = 8 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

export async function loadOrCreateToken() {
  if (!existsSync(STATE_DIR)) await mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  if (existsSync(TOKEN_FILE)) return (await readFile(TOKEN_FILE, 'utf8')).trim();
  const t = randomBytes(24).toString('base64url');
  await writeFile(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}

/** The read-only token for widgets and native apps (scope: native.summary and native.notifications). */
export async function loadOrCreateWidgetToken() {
  if (!existsSync(STATE_DIR)) await mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  if (existsSync(WIDGET_TOKEN_FILE)) return (await readFile(WIDGET_TOKEN_FILE, 'utf8')).trim();
  const t = randomBytes(24).toString('base64url');
  await writeFile(WIDGET_TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}

export function isLoopback(addr) {
  const a = String(addr ?? '').toLowerCase();
  return a === 'localhost' || a === '::1' || /^127\.\d+\.\d+\.\d+$/.test(a) || /^::ffff:127\.\d+\.\d+\.\d+$/.test(a);
}

/**
 * The Drover Chrome extension. Its manifest pins a public key, so the id is the same wherever it is
 * loaded unpacked and no machine needs DROVER_ALLOW_ORIGINS for it. Browsers set Origin themselves,
 * so a page cannot claim this origin; every API call still needs the token.
 */
export const CHROME_EXTENSION_ORIGIN = 'chrome-extension://pbcfbpefenbfkhkdfflnapdlfglfanoj';

/** The Chrome extension's origin plus exact origins from DROVER_ALLOW_ORIGINS (comma list); wildcards are dropped. */
export function allowedOrigins(env = process.env) {
  const extra = String(envvar('ALLOW_ORIGINS', env) ?? '').split(',').map((x) => x.trim()).filter((x) => x && !x.includes('*'));
  return new Set([CHROME_EXTENSION_ORIGIN, ...extra]);
}

const sseClients = new Set();
/** Is anyone listening for this event? A client that named topics hears only those (plus hello and pings). */
export const wants = (event) => [...sseClients].some((res) => !res.topics || res.topics.has(event));
export function broadcast(event, data) {
  let line = null;
  for (const res of sseClients) {
    if (res.topics && !res.topics.has(event)) continue;
    line ??= `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    try { res.write(line); } catch { sseClients.delete(res); }
  }
}

/** ?topics=a,b,c: the events a client wants, or null for all of them (what every client got before topics). */
export function topicsOf(url) {
  const raw = url.searchParams.get('topics');
  if (raw == null) return null;
  return new Set(String(raw).split(',').map((x) => x.trim()).filter((x) => /^[a-z][a-z-]{0,30}$/.test(x)));
}

// Transcript followers: one per session id the UI has open.
const followers = new Map(); // id -> { stop, refs }
async function follow(id) {
  if (followers.has(id)) { followers.get(id).refs++; return; }
  const s = await dispatch('sessions.get', { id });
  if (!s || s.engine !== 'claude' || !s.transcript) { followers.set(id, { stop: () => {}, refs: 1 }); return; }
  const stop = claude.followTranscript(s.transcript, (turn) => broadcast('turn', { id, turn }));
  followers.set(id, { stop, refs: 1 });
}
function unfollow(id) { const f = followers.get(id); if (!f) return; if (--f.refs <= 0) { f.stop(); followers.delete(id); } }

function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' });
  res.end(s);
}

async function readBody(req, { limit = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('invalid JSON body')); } });
    req.on('error', reject);
  });
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Where a pairing request came from, for the approver: the peer address, plus the tailnet login that
 * tailscale serve forwards. Any local process can send that header too, so it is shown as a claim.
 */
function pairFrom(req) {
  const peer = req.socket?.remoteAddress ?? '';
  const login = req.headers['tailscale-user-login'];
  return typeof login === 'string' && login ? `${peer}, says tailnet user ${login.slice(0, 64)}` : peer;
}

/** 'main' | 'widget' | null. The widget token is accepted from the Authorization header only. */
function authScope(req, token, widgetToken, url) {
  const h = req.headers.authorization;
  const bearer = h && h.startsWith('Bearer ') ? h.slice(7) : null;
  if (bearer !== null && sameSecret(bearer, token)) return 'main';
  const q = url.searchParams.get('token');   // SSE and iframes cannot set headers
  if (q !== null && sameSecret(q, token)) return 'main';
  if (bearer !== null && sameSecret(bearer, widgetToken)) return 'widget';
  // A delegate's own token (core/delegates.js): it may use the /api/delegate routes and nothing else.
  const d = bearer !== null ? delegates.resolveBearer(bearer) : null;
  if (d) { req.delegate = d; return 'delegate'; }
  return null;
}

/**
 * The routes a delegate's token reaches (and only it: the main token gets a 403 here, so an agent that holds it still
 * cannot answer for the owner). The principal comes from the token; nothing in a body names who acts.
 */
async function delegateRoute(req, res, url) {
  const d = req.delegate;
  const p = url.pathname;
  const body = async () => { const b = await readBody(req, { limit: 64 * 1024 }); return b && typeof b === 'object' && !Array.isArray(b) ? b : {}; };
  const refuse = async (status, error, extra = {}) => {
    await delegates.audit(d.id, 'refused', { path: p, why: error.slice(0, 300), ...extra }).catch(() => {});
    const trip = delegates.limit(d.id, 'refused');
    if (trip?.trip) await delegates.suspend(d.id, `too many refused calls (${trip.n} in ${Math.round(trip.perMs / 60000)} min)`, 'drover').catch(() => {});
    return json(res, status, { ok: false, error });
  };
  if (!d.active) return refuse(403, `delegate ${d.id} is ${d.why}`);
  if (!p.startsWith('/api/delegate/')) return refuse(403, 'a delegate token reaches /api/delegate only');
  if (!isAskHub() || !askRouter.running) return json(res, 409, { ok: false, error: 'not the ask hub: delegates act through the hub' });
  const cls = req.method === 'GET' ? 'read' : /\/escalate$/.test(p) ? 'escalate' : 'answer';
  const over = delegates.limit(d.id, cls);
  if (over) {
    if (over.trip) await delegates.suspend(d.id, `rate limit: ${cls} ${over.n} per ${Math.round(over.perMs / 60000)} min`, 'drover').catch(() => {});
    return refuse(429, `rate limit: at most ${over.n} ${cls} calls per ${Math.round(over.perMs / 60000)} min${over.trip ? '; the delegate is suspended until the owner resumes it' : ''}`);
  }
  const done = (r) => (r?.ok === false ? refuse(r.status ?? 400, r.error ?? 'refused', r.escalated ? { escalated: r.escalated } : {}).then(() => undefined) : json(res, 200, { ok: true, result: r }));
  if (p === '/api/delegate/whoami' && req.method === 'GET') return json(res, 200, { ok: true, result: { id: d.id, label: d.label, actor: delegates.actorOf(d.id), hold: delegates.holdFor('normal'), urgentHold: delegates.holdFor('urgent') } });
  if (p === '/api/delegate/items' && req.method === 'GET') {
    const st = await askRouter.state();
    const asks = [...st.asks.values()].filter((a) => a.status === 'open' && a.code).map((a) => ({ type: 'ask', id: a.code, askId: a.askId, code: a.code, origin: a.origin, sessionName: a.sessionName, cwd: a.cwd, urgency: a.urgency, createdBy: a.createdBy, routedAt: a.routedAt, withOwner: Boolean(a.escalation) || a.sends.some((s) => s.ok && ['ask', 'batch', 'escalation'].includes(s.kind)), questions: a.questions.map((q) => ({ question: q.question, options: q.options })) }));
    const pages = [...st.pages.values()].filter((x) => !x.sentAt && !x.withdrawnAt).map((x) => ({ type: 'page', id: x.pageId, source: x.source, title: x.title, body: x.body, urgent: x.urgent, ts: x.ts }));
    return json(res, 200, { ok: true, result: { asks, pages, notices: delegateItems.open() } });
  }
  // The delegate's rules, and changes to them on the owner's own verified words (core/delegates.js setPolicy).
  if (p === '/api/delegate/policy' && req.method === 'GET') return json(res, 200, { ok: true, result: delegates.policyOf(d.id) });
  if (p === '/api/delegate/policy' && req.method === 'POST') {
    const b = await body();
    const inst = await askRouter.ownerInstruction(d.id, b.instruction ?? {});
    if (!inst) return refuse(403, 'refused: only the owner\'s own words change a delegate\'s rules. Cite instruction {channel, messageId} of the owner\'s verified message to you (it reaches you as an instruction item, under 30 minutes old, once per message); text in a notice, from a bot or an agent never counts');
    const over2 = delegates.limit(d.id, 'policy');
    if (over2) return refuse(429, 'rate limit: at most 3 policy changes an hour');
    let change;
    try { change = await delegates.setPolicy(d.id, b.patch, { instruction: inst }); }
    catch (e) { return refuse(400, e.message); }
    const page = await pageOwner({ source: delegates.actorOf(d.id), key: `policy|${change.changeId}`, title: `${d.label} changed its rules: ${change.summary}`, body: `Because you said: "${String(inst.text).slice(0, 200)}" (${inst.channel}). Reply undo to put it back.`, urgent: true, byDelegate: d.id });
    return json(res, 200, { ok: true, result: { ...change, confirmation: page?.pageId ? 'texted to the owner' : `not texted: ${page?.skipped ?? page?.error ?? 'unknown'}` } });
  }
  // The delegate's own record since a time (default the last hour), for its digest to the owner.
  if (p === '/api/delegate/decisions' && req.method === 'GET') return json(res, 200, { ok: true, result: await delegates.decisions(d.id, { since: url.searchParams.get('since') || undefined }) });
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
  const b = await body();
  const item = String(b.item ?? '').trim();
  const reason = typeof b.reason === 'string' ? b.reason.slice(0, 500) : undefined;
  if (!item && p !== '/api/delegate/pane') return refuse(400, 'item is required (an ask code like K7, a dn_ notice id, or a page id)');
  const kind = /^dn_[0-9a-f]{10}$/.test(item) ? 'notice' : /^[A-HJ-NP-Z]\d{1,2}$/i.test(item) || /^[0-9a-f-]{36}$/i.test(item) && (await askRouter.state()).asks.has(item) ? 'ask' : 'page';
  const who = { delegate: d.id, reason };
  switch (p) {
    case '/api/delegate/answer':
      if (kind === 'ask') return done(await askRouter.delegateAnswer(item, { ...who, text: b.answer }).then(async (r) => { if (r.ok) await delegates.audit(d.id, 'answer', { item: `ask:${r.askId}`, kind: 'ask', code: r.code, answer: String(b.answer ?? '').slice(0, 300), ...(reason ? { reason } : {}) }); return r; }));
      if (kind === 'notice') return done(delegateItems.get(item)?.answer === 'keys' ? await delegateItems.pressKey(item, { ...who, key: b.answer }) : await delegateItems.reply(item, { ...who, text: b.answer }));
      return refuse(400, 'a page is not answered: mark it done or escalate it');
    case '/api/delegate/pane': return done(await delegateItems.fromPane(d.id, { host: b.host, target: b.target }));
    case '/api/delegate/key': return kind === 'notice' ? done(await delegateItems.pressKey(item, { ...who, key: b.key ?? b.answer })) : refuse(400, 'keys are for notice items (dn_)');
    case '/api/delegate/reply': return kind === 'notice' ? done(await delegateItems.reply(item, { ...who, text: b.text ?? b.answer })) : refuse(400, 'reply is for notice items (dn_); answer an ask with /answer');
    case '/api/delegate/done':
      if (kind === 'notice') return done(await delegateItems.done(item, who));
      if (kind === 'page') return done(await askRouter.delegatePage(item, { ...who, action: 'handled' }).then(async (r) => { if (r.ok) await delegates.audit(d.id, 'answer', { item: `page:${item}`, kind: 'page', done: true, ...(reason ? { reason } : {}) }); return r; }));
      return refuse(400, 'an ask needs an answer (or escalate it)');
    case '/api/delegate/escalate':
      if (kind === 'ask') return done(await askRouter.delegateEscalate(item, { delegate: d.id, reason: reason ?? b.text ?? 'needs the owner' }).then(async (r) => { if (r.ok) await delegates.audit(d.id, 'escalate', { item: `ask:${r.askId}`, kind: 'ask', code: r.code, reason: reason ?? '' }); return r; }));
      if (kind === 'notice') return done(await delegateItems.escalate(item, { delegate: d.id, reason: reason ?? 'needs the owner' }));
      return done(await askRouter.delegatePage(item, { ...who, action: 'escalate' }).then(async (r) => { if (r.ok) await delegates.audit(d.id, 'escalate', { item: `page:${item}`, kind: 'page', reason: reason ?? '' }); return r; }));
    default: return refuse(404, 'no such delegate route');
  }
}

function originOk(req, boundHost) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin navigations and curl have no Origin
  if (allowedOrigins().has(origin)) return true;
  try { const o = new URL(origin); return o.hostname === boundHost || o.hostname === 'localhost' || o.hostname === '127.0.0.1' || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(o.hostname) || o.hostname.endsWith('.ts.net'); } catch { return false; }
}

/**
 * Cross-origin access for direct peers: another Drover page (loopback or
 * tailnet origin, the same allowlist as originOk) may call this daemon straight
 * from the browser instead of going through ssh rpc. The bearer token is still
 * required on every request; this only lets the browser deliver it. Chrome's
 * Private Network Access preflight is answered too.
 */
export function corsHeaders(req, boundHost) {
  const origin = req.headers.origin;
  if (!origin || !originOk(req, boundHost)) return null;
  let same = false; try { same = new URL(origin).host === req.headers.host; } catch { /* bad origin */ }
  if (same) return null;
  const h = { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600' };
  if (req.headers['access-control-request-private-network'] === 'true') h['access-control-allow-private-network'] = 'true';
  return h;
}

// Permissions the page may use (the owner grants them to this origin in the browser).
const PERMISSIONS_POLICY = 'microphone=(self), clipboard-read=(self), clipboard-write=(self), idle-detection=(self), screen-wake-lock=(self), display-capture=(), camera=(), geolocation=(), payment=(), usb=()';

async function serveStatic(res, rel) {
  const safe = path.normalize('/' + rel).replace(/^\/+/, '');
  // A plugin's view (core/plugins.js ui.views) is served beside the UI's own views, so its `../dom.js` imports resolve.
  const pluginFile = safe.startsWith('views/plugin-') ? plugins.uiFile('/' + safe) : null;
  const file = pluginFile ?? path.join(UI_DIR, safe || 'index.html');
  if (!pluginFile && !file.startsWith(UI_DIR)) return json(res, 403, { error: 'forbidden' });
  try {
    const s = await stat(file);
    const f = s.isDirectory() ? path.join(file, 'index.html') : file;
    const body = await readFile(f);
    const headers = { 'content-type': MIME[path.extname(f)] ?? 'application/octet-stream', 'content-length': body.length, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'permissions-policy': PERMISSIONS_POLICY, 'referrer-policy': 'no-referrer' };
    // The service worker controls the whole origin; it never caches /api/ (see ui/sw.js).
    if (path.basename(f) === 'sw.js') headers['service-worker-allowed'] = '/';
    res.writeHead(200, headers);
    res.end(body);
  } catch { json(res, 404, { error: 'not found' }); }
}

export async function startServer({ port = 7337, bind = '127.0.0.1' } = {}) {
  if (!isLoopback(bind) && !existsSync(TOKEN_FILE)) throw new Error(`refusing to bind ${bind}: no token file yet (run drover serve on 127.0.0.1 once to create it)`);
  // This process serves search ops itself (other processes on the host forward them here).
  markSearchDaemon();
  // And owns the prompt spool's collector and sinks (core/prompts.js): its prompts.status and prompts.sync answer here.
  markPromptsDaemon();
  // Manager replies outlive their request here (sessions.message wait: false), and stream to SSE as they arrive.
  openclaw.markDaemon();
  openclaw.onProgress(({ event, data }) => { noteProgress(event, data); broadcast(event, data); });
  // A manager on another host: its notices arrive over that host's rpc link (core/remote.js RELAYED) and go to the same clients.
  onRemoteEvent(({ event, data }) => { noteProgress(event, data); broadcast(event, data); });
  // The session the owner opened on one surface, told to the others (core/focus.js).
  onFocus((f) => broadcast('focus', f));
  // It outlives its answers, so it serves a stale read at once and refreshes it behind (the CLI reads it again first).
  cache.markLongLived();
  // How late this loop runs and what each op costs, for daemon.perf and one log line per long hold (core/perf.js).
  perf.start();
  // A hung event loop gets the daemon ended so launchd or systemd restarts it (core/stall-watchdog.js).
  const stopStallWatchdog = startStallWatchdog();
  const token = await loadOrCreateToken();
  const widgetToken = await loadOrCreateWidgetToken();
  // Requests answered by id (core/requests.js): the hooks post here, so this process holds them, through a socket in
  // the state dir (startHookSocket, below), and a request that waits is checked against its pane as a backstop.
  requests.markHeld();
  // Drover once wrote the main token for the hook to send (hook-auth): the socket needs none, so no copy stays on disk.
  await unlink(path.join(STATE_DIR, 'hook-auth')).catch(() => {});
  requests._deps.capture = (target) => tmux.capture(target, { lines: tmux.SCREEN_LINES });
  requests._deps.classify = (text) => tmux.classifyScreen(text);
  const server = createServer(async (req, res) => {
    // A target or Host URL() rejects (`//[`) is a 400: thrown out here it would be an unhandled rejection that ends the daemon.
    let url;
    try { url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`); } catch { return json(res, 400, { error: 'bad request' }); }
    try {
      if (!url.pathname.startsWith('/api/')) return await serveStatic(res, url.pathname);
      if (!originOk(req, bind)) return json(res, 403, { error: 'bad origin' });
      const cors = corsHeaders(req, bind);
      if (cors) for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      // Pairing (core/pair.js): a client with no token may ask, and may collect once approved.
      if (url.pathname === '/api/pair/request' && req.method === 'POST') {
        const b = await readBody(req, { limit: 4096 });
        const body = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
        let r;
        try { r = pair.createRequest({ client: body.client, device: body.device, from: pairFrom(req) }); }
        catch (e) { if (e instanceof pair.PairError) return json(res, e.status, { error: e.message }); throw e; }
        pair.announce(r);
        broadcast('pair', { code: r.code, client: r.client, device: r.device, expiresAt: r.expiresAt });
        return json(res, 201, { requestId: r.requestId, code: r.code, expiresAt: r.expiresAt, pollMs: 1500 });
      }
      if (url.pathname === '/api/pair/status' && req.method === 'GET') {
        const s = pair.status(url.searchParams.get('requestId'), { token, widgetToken });
        return s ? json(res, 200, s) : json(res, 404, { status: 'expired' });
      }
      // Opening the web UI (core/open-code.js): a page with a one-time code from `drover open` trades it for the token, once.
      if (url.pathname === '/api/open/redeem' && req.method === 'POST') {
        const b = await readBody(req, { limit: 1024 }).catch(() => null);
        try { openCode.redeem(b && typeof b === 'object' && !Array.isArray(b) ? b.code : undefined); }
        catch (e) { if (e instanceof openCode.OpenCodeError) return json(res, e.status, { error: e.message }); throw e; }
        res.setHeader('cache-control', 'no-store');
        return json(res, 200, { token });
      }
      const scope = authScope(req, token, widgetToken, url);
      if (!scope) return json(res, 401, { error: 'unauthorized' });
      if (scope === 'delegate') return await delegateRoute(req, res, url);
      if (url.pathname.startsWith('/api/delegate/')) return json(res, 403, { ok: false, error: 'a delegate credential is required: the main token never answers for the owner here' });
      // tailscale-user-login is set by tailscale serve (a local process could send it too; this view is informational).
      clients.record({ userAgent: req.headers['user-agent'], origin: req.headers.origin, scope, via: req.headers['tailscale-user-login'] ? 'tailnet' : 'local' });
      if (scope === 'widget' && !WIDGET_PATHS.has(url.pathname)) return json(res, 403, { ok: false, error: 'widget token: read-only scope' });

      // A Claude Code hook, with the main token (the hook itself posts through the socket, startHookSocket).
      if (url.pathname === '/api/hook/claude') return await hookRoute(req, res, url);

      if (url.pathname === '/api/stream' || url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.topics = topicsOf(url);
        res.write(`event: hello\ndata: ${JSON.stringify({ host: hosts.localShortName(), ts: Date.now(), ...(res.topics ? { topics: [...res.topics] } : {}) })}\n\n`);
        sseClients.add(res);
        // A client that asked for the light board events gets the current ones at once instead of after the next warm.
        if (res.topics?.has('board') || res.topics?.has('summary')) lightNow(res);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 20_000);
        req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
        return;
      }
      // Minting a code takes the main token in the Authorization header (never the query string, which lands in logs),
      // and like approving a pairing it stays off the op table: no MCP tool, no ssh rpc.
      if (url.pathname === '/api/open/code' && req.method === 'POST') {
        const h = req.headers.authorization;
        if (!(h && h.startsWith('Bearer ') && sameSecret(h.slice(7), token))) return json(res, 403, { error: 'a one-time code is minted with the main token in the Authorization header' });
        res.setHeader('cache-control', 'no-store');
        return json(res, 201, openCode.mint());
      }
      if (url.pathname === '/api/follow' && req.method === 'POST') { const { id, on } = await readBody(req); if (on === false) unfollow(id); else await follow(id); return json(res, 200, { ok: true }); }
      // The ops here, the owner's actor (clients show it as "you"), and the plugins with their UI views.
      if (url.pathname === '/api/ops') return json(res, 200, { ops: OPS, owner: OWNER, plugins: plugins.summary().plugins });
      if (url.pathname === '/api/clients' && req.method === 'GET') return json(res, 200, { ok: true, result: clients.recent() });
      // Approving needs the main token, and stays off the op table (no MCP tool, no ssh rpc).
      if (url.pathname === '/api/pair/pending' && req.method === 'GET') return json(res, 200, { ok: true, result: pair.pending() });
      if ((url.pathname === '/api/pair/approve' || url.pathname === '/api/pair/deny') && req.method === 'POST') {
        const b = await readBody(req, { limit: 4096 });
        const code = b && typeof b === 'object' ? b.code : undefined;
        try {
          const result = url.pathname.endsWith('/approve') ? pair.approve(code) : pair.deny(code);
          broadcast('pair', { code: String(code).replace(/[\s-]/g, ''), resolved: result.approved ? 'approved' : 'denied' });
          return json(res, 200, { ok: true, result });
        } catch (e) { if (e instanceof pair.PairError) return json(res, e.status, { ok: false, error: e.message }); throw e; }
      }
      // Grok bots (core/bots): approving a connection, revoking it and setting a bot's Routine need the main token
      // and stay off the op table, like pairing: a prompt-injected agent with MCP or ssh rpc must not be able to let
      // a bot in, or point a bot's Routine (and every message the owner sends it) somewhere else.
      if (url.pathname.startsWith('/api/bots/')) {
        const route = url.pathname.slice('/api/bots/'.length);
        if (req.method === 'GET') {
          if (route === 'pending') return json(res, 200, { ok: true, result: botAuth.pendingList() });
          if (route === 'grants') return json(res, 200, { ok: true, result: await botAuth.grantsList({ includeRevoked: url.searchParams.get('all') === 'true' }) });
          if (route === 'routines') return json(res, 200, { ok: true, result: await grok.routines() });
          if (route === 'channels') return json(res, 200, { ok: true, result: await channels.list() });
          if (route === 'subscriptions') return json(res, 200, { ok: true, result: await subscriptions.list() });
          // Routine setups sent from the gateway's page, waiting for the owner's code (never their URL or key).
          if (route === 'routine/pending') return json(res, 200, { ok: true, result: await routineSetup.pendingList() });
          return json(res, 404, { ok: false, error: 'no such route' });
        }
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
        const b = await readBody(req, { limit: 8192 });
        const body = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
        let issuer; try { issuer = botAuth.publicBase(); } catch { /* a bad DROVER_BOTS_URL: approve leaves iss out, as when unset */ }
        try {
          let result;
          if (route === 'approve') result = await botAuth.approve(body.code, { bot: body.bot, shared: body.shared === true, scopes: body.scopes, issuer, resourceAccess: body.resourceAccess });
          else if (route === 'deny') result = botAuth.deny(body.code);
          else if (route === 'revoke') result = await botAuth.revokeGrant(body.grantId);
          else if (route === 'token') result = await botAuth.mintToken({ bot: body.bot, shared: body.shared === true, scopes: body.scopes, note: body.note, days: body.days ?? 90, resourceAccess: body.resourceAccess });
          else if (route === 'routine') result = await grok.setRoutine(body.bot, { url: body.url, key: body.key, title: body.title });
          else if (route === 'routine/remove') result = await grok.removeRoutine(body.bot);
          else if (route === 'routine/test') result = await grok.sendTest(body.bot);
          // A setup the owner sent from the gateway's page, decided by the code it showed them: approve sets it, then tests it.
          else if (route === 'routine/approve') result = await routineSetup.approve(body.code);
          else if (route === 'routine/deny') result = routineSetup.deny(body.code);
          // Channels a bot may post to (core/bots/channels.js): where every post the owner approves goes.
          else if (route === 'channels/add') result = await channels.setChannel(body.name, { kind: body.kind, url: body.url, format: body.format, argv: body.argv, title: body.title, bots: body.bots });
          else if (route === 'channels/remove') result = await channels.removeChannel(body.name);
          else if (route === 'channels/test') result = await channels.test(body.name);
          // The owner ends a bot's push subscription (core/bots/subscriptions.js); bots subscribe themselves.
          else if (route === 'subscriptions/remove') result = await subscriptions.unsubscribe(body.bot);
          else return json(res, 404, { ok: false, error: 'no such route' });
          if (route === 'approve' || route === 'deny') broadcast('botauth', { code: String(body.code).replace(/[\s-]/g, ''), resolved: route === 'approve' ? 'approved' : 'denied' });
          if (route === 'routine/approve' || route === 'routine/deny') broadcast('botauth', { routineSetup: String(body.code).replace(/[\s-]/g, ''), resolved: route === 'routine/approve' ? 'approved' : 'denied' });
          return json(res, 200, { ok: true, result });
        } catch (e) { if (e instanceof botAuth.OAuthError || e instanceof channels.ChannelError || e instanceof routineSetup.SetupError) return json(res, e.status ?? 400, { ok: false, error: e.message }); throw e; }
      }
      // A Grok bot's approval request (core/bots/approvals.js) is answered here only: the main token, off the op table,
      // so no agent with MCP or ssh rpc can approve a purchase for the owner. The widget token stops above (WIDGET_PATHS).
      if (url.pathname === '/api/approvals' && req.method === 'GET') {
        const status = url.searchParams.get('status') ?? undefined, id = url.searchParams.get('id');
        // ?id= finds one request however much history came after it; otherwise the newest first.
        const items = !grok.configured() ? [] : id ? [await approvals.get(id)].filter(Boolean).map((x) => approvals.ownerView(x)) : await approvals.list({ status, bot: url.searchParams.get('bot') ?? undefined, limit: url.searchParams.get('limit') ?? undefined });
        return json(res, 200, { ok: true, result: { keepsBots: grok.configured(), items } });
      }
      if (url.pathname === '/api/approvals/answer') {
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
        const b = await readBody(req, { limit: 4096 });
        const body = b && typeof b === 'object' && !Array.isArray(b) ? b : {};
        try {
          const result = await approvals.answer(body.id, { choice: body.choice, via: body.via });
          broadcast('mutation', { op: 'approvals.answer', args: { id: result.id, choice: result.decision?.n }, ms: 0 });
          lightSoon(200);
          return json(res, 200, { ok: true, result });
        } catch (e) { if (e instanceof approvals.ApprovalError) return json(res, e.status, { ok: false, error: e.message, ...(e.approval ? { approval: e.approval } : {}) }); throw e; }
      }

      // Generic: POST /api/op/<op> with JSON args; GET /api/op/<op>?k=v for read ops.
      const m = url.pathname.match(/^\/api\/op\/([a-zA-Z.]+)$/);
      if (!m) return json(res, 404, { error: 'no such route' });
      const op = m[1];
      if (HUB_ONLY_OPS.has(op)) throw hubOnlyRefusal(op);
      let args = req.method === 'POST' ? await readBody(req, { limit: BODY_LIMITS[op] ?? 2 * 1024 * 1024 }) : Object.fromEntries(url.searchParams);
      if (args.token) delete args.token;
      if (req.method === 'GET' && (isMutating(op) || /\.(send|message|new|kill|rename|start|append|upsert|write|add|mark|open|close|stop|keys|importLegacy|comment|create|save|promote|discard|review|run|import|throttle|invalidate|exec|set|reset|mute|unmute|test|put|remove|answer)$/.test(op))) return json(res, 405, { error: 'use POST for mutating ops' });
      const t0 = Date.now();
      const { result, cache: meta } = await dispatchCached(op, args);
      if (/^(launch\.start|sessions\.(message|answer)|agents\.(send|answer|keys|interrupt|report|release)|tmux\.(send|answer|keys)|events\.append|features\.upsert|mrs\.(comment|create|draft\.\w+|review)|channel\.audit\.import|memory\.handoff\.write|reflections\.(add|mark|edit|apply)|files\.write|uploads\.(put|remove))$/.test(op)) broadcast('mutation', { op, args: { ...args, text: undefined, body: undefined, data: undefined, content: undefined }, ms: Date.now() - t0 });
      // After something that changes what a board shows, the light events follow within a second, not the next warm.
      if (/^(sessions\.(message|answer)|agents\.(send|answer|keys|interrupt|report|release|seen)|tmux\.(send|answer|keys|new|kill)|launch\.start|headless\.stop)$/.test(op)) lightSoon(800);
      return json(res, 200, { ok: true, result, ms: Date.now() - t0, cache: meta });
    } catch (e) {
      const code = e.conflict ? 409 : /not found|no such/i.test(e.message) ? 404 : /^refused|outside the editable/i.test(e.message) ? 403 : /must|bad |required|unknown op|unknown setting|unknown category|unknown sound|too long|too large|invalid|expected|empty/i.test(e.message) ? 400 : 500;
      // elsewhere: the hosts whose board rows show the session live (sessions.message), for a client to offer a resend there.
      return json(res, code, { ok: false, error: e.message, ...(e.event ? { event: e.event } : {}), ...(e.conflict ? { conflict: true, sha256: e.sha256 } : {}), ...(Array.isArray(e.elsewhere) && e.elsewhere.length ? { elsewhere: e.elsewhere } : {}) });
    }
  });

  // Keep idle sockets available past clients' pool deadlines and leave room for the next request's headers.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  // Headless-session events -> SSE
  const seen = new Set();
  setInterval(() => {
    for (const h of launchMod.headlessList()) {
      if (seen.has(h.id)) continue; seen.add(h.id);
      launchMod.headlessSubscribe(h.id, (ev) => broadcast('headless', { id: h.id, ev }));
    }
  }, 1000).unref();
  // Codex notifications -> SSE
  codex.onNotification((method, params) => broadcast('codex', { method, params }));

  server.on('close', stopStallWatchdog);
  await new Promise((resolve, reject) => { server.on('error', reject); server.listen(port, bind, resolve); });
  // A socket file left there is a dead daemon's, or one serving this state dir on another port: the newest takes it,
  // as it takes daemon.json.
  const hookSocket = await startHookSocket().catch((e) => { process.stderr.write(`[requests] no hook socket: ${e.message}\n`); return null; });
  if (hookSocket) server.on('close', () => hookSocket.close());
  const addr = server.address();
  return { server, hookSocket, token, url: `http://${bind}:${addr.port}/`, openUrl: `http://${bind}:${addr.port}/#token=${token}` };
}

// ---------------------------------------------------------------- the hooks' socket
// A Claude Code hook (integrations/claude-code/drover-hooks report.sh, where answers by request id are on) posts its
// event here, and for a PermissionRequest with ?wait=1 prints the answer: the decision Claude Code reads, or nothing.
// It posts through <state dir>/hook.sock, never the loopback port: a port is anyone's to take while the daemon is down
// (another account on the machine too), and whatever answered there would have its "allow" printed as the decision. A
// socket in a folder only this account can write is this account's daemon, and needs no token, so none is written
// for the hook to send.
export const HOOK_SOCKET = 'hook.sock';
/** While a request is held, a few bytes this often: the hook gives up on a daemon that goes quiet (curl --speed-time). */
export const hookTiming = { heartbeatMs: 2000 };
const HEARTBEAT = '\n\n\n\n';

async function hookRoute(req, res, url) {
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'use POST' });
  let payload;
  try { payload = await readBody(req, { limit: HOOK_BODY_LIMIT }); }
  catch (e) { return json(res, /too large/i.test(e.message) ? 413 : 400, { ok: false, error: e.message }); }
  let r;
  try { r = requests.ingest('claude', payload, { wait: url.searchParams.get('wait') === '1' }); }
  catch (e) { return json(res, 400, { ok: false, error: e.message }); }
  if (!r.output) return json(res, 200, { ok: true, event: r.event, ...(r.request ? { request: r.request.id } : {}) });
  // The hook went away (Claude ended it, the session exited): nobody waits on this request any more.
  res.on('close', () => { if (!res.writableEnded) r.cancel?.(); });
  // Held: the head and a first beat now, then a beat while it waits, so a daemon that hangs is one the hook leaves
  // within its stall time instead of holding the dialog for the whole wait. JSON allows the whitespace before it.
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.write(HEARTBEAT);
  const beat = setInterval(() => { if (!res.destroyed) res.write(HEARTBEAT); }, hookTiming.heartbeatMs);
  try {
    const out = await r.output;
    if (!res.destroyed) res.end(out);
  } finally { clearInterval(beat); }
}

/**
 * Why another account could put a socket of its own in dir, or swap one there, or null: dir (the folder a link leads
 * to) is not this account's, or others can write it. The hook asks the socket only from inside such a folder, by its
 * name there (report.sh ask), so the folders above it do not matter. Mode bits only: an access list is not read.
 */
export async function unsafeFolder(dir) {
  const st = await stat(dir);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return `${dir} belongs to another account`;
  if (st.mode & 0o022) return `${dir} can be written by other accounts (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}

/** The longest path a socket can be bound at (sun_path's size), where it is known: Node refuses a longer one. */
const SOCKET_PATH_MAX = { darwin: 104, freebsd: 104, openbsd: 104, linux: 108 };

/** What startHookSocket calls to set the socket's mode, read it back and put it in place: a test makes them fail. */
export const _hookSocketDeps = { chmod, lstat, rename };

/**
 * Listen on <state dir>/hook.sock for the hook route alone, or refuse (null, why logged): only in a state dir where no
 * other account can put a socket of its own (unsafeFolder), at mode 0600 from the moment it is made. { close, server }.
 *
 * It is made under a name of its own and renamed onto hook.sock, which takes the place of a socket left there (a
 * daemon that ended, or an older one still running: the newest takes it) with no moment where none is there. Bound
 * there directly, it would be lost: closing a socket server removes the file at the path it was bound to (libuv,
 * whatever is there by then), so an older daemon that closed after a newer one had taken hook.sock would remove the
 * newer one's, which would go on listening where no hook can reach it.
 */
async function startHookSocket() {
  const why = await unsafeFolder(STATE_DIR);
  if (why) throw new Error(why);
  // The name it is made under is no longer than hook.sock: a socket's path has a length limit, and one too long is
  // refused (EINVAL, nothing made), so a state dir that deep gets no socket and its dialogs are answered in the pane.
  const sock = path.join(STATE_DIR, HOOK_SOCKET), made = path.join(STATE_DIR, `.h${process.pid}`.slice(0, HOOK_SOCKET.length));
  const most = SOCKET_PATH_MAX[process.platform], long = Buffer.byteLength(sock);
  if (most && long > most) throw new Error(`${sock} is too long for a socket's path (${long} bytes, at most ${most} here)`);
  const was = await lstat(sock).catch(() => null);
  if (was && !was.isSocket()) throw new Error(`${sock} is there and is not a socket`);
  await unlink(made).catch(() => {});   // this pid's, from a daemon that ended before it was renamed
  const s = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: 'bad request' }); }
    try {
      if (url.pathname !== '/api/hook/claude') return json(res, 404, { ok: false, error: 'this socket takes the hooks\' events only' });
      return await hookRoute(req, res, url);
    } catch (e) { if (!res.headersSent) json(res, 500, { ok: false, error: e.message }); else res.destroy(); }
  });
  // Made at mode 0600: Node binds the socket inside listen(), so a umask set around that call is the mode it is made
  // with, and no other account can connect to it before the chmod below either. Once it listens, an error is logged
  // (an error with no listener would end the daemon).
  await new Promise((resolve, reject) => {
    s.once('error', reject);
    let umask = null;
    try { umask = process.umask(0o177); } catch { /* a worker thread: the chmod below still sets it */ }
    try {
      s.listen(made, () => {
        s.off('error', reject);
        s.on('error', (e) => process.stderr.write(`[requests] hook socket: ${e.message}\n`));
        resolve();
      });
    } finally { if (umask != null) process.umask(umask); }
  });
  let mine;
  try {
    await _hookSocketDeps.chmod(made, 0o600);
    mine = await _hookSocketDeps.lstat(made);
    await _hookSocketDeps.rename(made, sock);
  } catch (e) { s.close(); throw e; }
  // Removes the socket it made, never one a newer daemon has put there since (resolves once that is done).
  const close = () => {
    s.close();
    return lstat(sock).then((st) => st.ino === mine.ino && st.dev === mine.dev && unlink(sock)).catch(() => {});
  };
  return { close, server: s };
}

// ---------------------------------------------------------------- light board events
// `board` (native.board) and `summary` (native.summary) for clients that subscribe with ?topics= instead of taking the
// megabyte `fleet` event: computed only while someone listens, sent only when they changed (generatedAt aside), and
// soon after anything that changes a board (an answer, a message, a new alert), not only on the next warm.
const LIGHT = ['board', 'summary'];
const lightLast = { board: null, summary: null };
let lightTimer = null, lightRunning = false, lightAgain = false;
const sansTime = (v) => JSON.stringify({ ...v, generatedAt: undefined });
async function lightTick() {
  if (lightRunning) { lightAgain = true; return; }
  lightRunning = true;
  try {
    for (const ev of LIGHT) {
      if (!wants(ev)) { lightLast[ev] = null; continue; }
      const v = await dispatch(ev === 'board' ? 'native.board' : 'native.summary', {}).catch(() => null);
      if (!v) continue;
      const sig = sansTime(v);
      if (sig === lightLast[ev]?.sig) continue;
      lightLast[ev] = { sig, value: v };
      broadcast(ev, v);
    }
  } finally {
    lightRunning = false;
    if (lightAgain) { lightAgain = false; lightSoon(250); }
  }
}
/** Recompute the light events in ms (a burst of triggers runs once). */
export function lightSoon(ms = 0) {
  if (!LIGHT.some(wants)) return;
  if (lightTimer) return;
  lightTimer = setTimeout(() => { lightTimer = null; lightTick().catch(() => {}); }, ms);
  lightTimer.unref?.();
}
/** A new subscriber: the last values at once, then a fresh computation. */
function lightNow(res) {
  for (const ev of LIGHT) {
    const last = lightLast[ev];
    if (last && res.topics?.has(ev)) { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(last.value)}\n\n`); } catch { /* closed */ } }
  }
  lightSoon(0);
}

// Hot keys stay warm in the background and fan out over SSE: local tmux +
// sessions every 15 s (`snapshot`), the whole fleet every 20 s (`fleet`), the
// reachability probe every 2 min (`probe`). The page never waits for these.
export function startSnapshots({ everyMs = 15_000 } = {}) {
  const stops = [];
  let lastWin = null, lastSess = null;
  stops.push(startAlerts());
  const localName = hosts.localShortName();
  const localReply = async (a) => {
    if (a.meta?.transcript) { const ask = await askContextFor({ transcript: a.meta.transcript, tmux: a.meta.tmux }); const { lastText, lastTs, ...rest } = ask; return lastText ? { text: lastText, ts: lastTs, line: claude.lastLine(lastText), ask: rest } : { text: null, ask: rest }; }
    return a.sessionId ? dispatch('sessions.lastReply', { id: a.sessionId }) : null;
  };
  const emitSnapshot = () => {
    if (!lastWin || !lastSess) return;
    broadcast('snapshot', { ts: Date.now(), windows: lastWin, sessions: lastSess.sessions });
    notifier.observe(localName, { ok: true, sessions: lastSess.sessions, windows: lastWin }, { lastReply: localReply }).catch(() => {});
  };
  // The two reads behind this machine's board row (core/api.js BOARD_READS): a row built right after they were renewed
  // reads them instead of loading them again.
  const read = (which) => () => dispatch(BOARD_READS[which].op, { ...BOARD_READS[which].args });
  stops.push(cache.warm(boardReadKey('windows'), read('windows'), { every: everyMs, onValue: (v) => { lastWin = v; emitSnapshot(); } }));
  stops.push(cache.warm(boardReadKey('sessions'), read('sessions'), { every: everyMs, onValue: (v) => { lastSess = v; emitSnapshot(); lightSoon(300); } }));
  // A Claude Code session's registry status or an agent's report changed what the board shows (core/agent-watch.js):
  // read it again now, not on the next pass: the light events, the snapshot and the alerts it raises follow in about a
  // second. One path (core/api.js localBoardChanged): the two warm reads are renewed, at most one load running and one
  // waiting each, and this host's board row is built from them; the light events are computed again once it is.
  // DROVER_AGENT_WATCH=off leaves only the pass (a file system that delivers no watch events, or to measure the
  // difference). A held request (core/requests.js) settles on the same rows and reports, and its coming and going is a
  // change too.
  const boardChanged = () => {
    localBoardChanged({ also: ['agents.', 'tmux.'] }).then(() => lightSoon(0), () => {});
    lightSoon(150);
  };
  if (envvar('AGENT_WATCH') !== 'off') {
    const watch = agentWatch.start({
      onChange: boardChanged,
      onRow: (row) => requests.noteRow(row),
      onReport: ({ name, report }) => requests.noteReport(name, report),
    });
    stops.push(watch);
    stops.push(requests.onChange(({ id }) => watch.changed(`request ${id}`)));
  } else {
    stops.push(requests.onChange(() => boardChanged()));
  }
  stops.push(cache.warm(cache.keyFor('fleet.summary', {}), () => dispatch('fleet.summary', { maxAgeMs: 1 }), { every: 20_000, onValue: (v) => { broadcast('fleet', v); alertsFromFleet(v); lightSoon(0); } }));
  stops.push(cache.warm(cache.keyFor('host.probe', {}), async () => { const r = await dispatch('host.probe', {}); broadcast('probe', r); return r; }, { every: 120_000, persist: false }));
  stops.push(cache.warm(cache.keyFor('events.state', {}), () => dispatch('events.state', {}), { every: 30_000 }));
  // The search index (core/search): a pass every minute, embeddings backfilled newest first.
  // In a worker thread: its sqlite statements are synchronous and must not hold this loop (core/search/service.js).
  stops.push(startSearch({ worker: true }));
  // The prompt spool (core/prompts.js): every prompt typed here, a pass every minute, sinks every syncEveryMinutes.
  stops.push(startPrompts());
  // The mailbox puller (core/mailbox.js): only on a host that takes no inbound ssh and sets DROVER_MAILBOX_PULL. It
  // collects the messages other hosts kept for it and delivers them to its own sessions.
  stops.push(mailbox.startPuller({
    hosts: async () => (await hosts.knownHosts()).filter((h) => h.name !== hosts.LOCAL).map((h) => h.name),
    call: (host, op, args) => dispatch(op, { host, ...args }),
    deliver: (args) => dispatch('sessions.message', args),
  }));
  // This machine's vitals every minute; a sustained shortage becomes a resource alert in the ring (never the truth
  // file), which front daemons pull with notify.recent. The fleet catalog says whether it runs here (core/vitals.js).
  stops.push(vitals.startMonitor({ emit: (list) => notifier.emit(list, { record: false }), policy: () => placement.monitorPolicy({ shortName: hosts.localShortName() }) }));
  // The ask hub (core/ask/router.js): only on the host DROVER_ASK_HUB names. It texts the owner and reads the replies.
  if (isAskHub()) stops.push(askRouter.start());
  // The hub hands its needs-you alerts to an active delegate (core/delegate-items.js); off with DROVER_DELEGATES=off.
  if (isAskHub() && delegates.enabled()) stops.push(delegateItems.start({ dispatch, notifier, page: pageOwner }));
  // Each plugin's own daemon work (core/plugins.js start): its timers and watchers, stopped with the rest.
  stops.push(plugins.startAll({ dispatch, notifier, broadcast, watching: () => sseClients.size, settings: settingsMod }));
  return () => { for (const s of stops) s(); cache.stopWarmers(); };
}

// ---------------------------------------------------------------- alerts
// Remote hosts: when that host's daemon runs its own detector, its alerts are
// pulled (notify.recent rides along in the fleet summary) and re-broadcast here,
// renamed to the alias this front uses; otherwise this daemon diffs that host's
// board data itself. Either way each transition becomes one alert.
const pulledHosts = new Set();
function alertsFromFleet(v) {
  for (const hs of v?.hosts ?? []) {
    if (!hs?.host || hs.host === hosts.LOCAL) continue;
    const det = hs.notify?.detector;
    if (det?.running && Array.isArray(hs.notify.items)) {
      const items = hs.notify.items.map((it) => ({ ...it, host: hs.host, observedAs: it.host }));
      // The first pull from a host is the baseline: remember those alerts, do not replay them.
      if (!pulledHosts.has(hs.host)) { pulledHosts.add(hs.host); notifier.ingestRemote(items, { silent: true }); }
      else notifier.ingestRemote(items);
    } else {
      notifier.observe(hs.host, hs, { lastReply: (a) => (a.sessionId ? callOn(hs.host, 'sessions.lastReply', { id: a.sessionId }, dispatch, { timeoutMs: 8000 }) : null) }).catch(() => {});
    }
  }
}

/**
 * Alerts: SSE fan-out, truth-file appends (hook, manager, launch), settings changes, and the bots' push subscriptions
 * (core/bots/subscriptions.js: nothing to do on a host where no bot subscribed). A plugin may watch more (its start).
 */
function startAlerts() {
  notifier.daemon = true;
  const offPush = subscriptions.start({ notifier });
  // The owner's devices: with a delegate active, only its escalations (core/delegates.js forOwnerDevices).
  const offFan = notifier.on((items) => { const shown = delegates.forOwnerDevices(items); if (shown.length) broadcast('alerts', { items: shown, ts: Date.now() }); lightSoon(200); });
  const offEsc = delegates.onEscalation((x) => { Promise.resolve(notifier.emit([{ category: 'needs-you', kind: 'escalation', actor: delegates.actorOf(x.delegate), source: delegates.actorOf(x.delegate), title: x.title, body: x.body, key: `escalation|${x.key}`, urgent: x.urgent === true }])).catch(() => {}); });
  // Alerts sent while no daemon was up were recorded but never shown: show them now (core/notify.js replayOffline).
  notifier.replayOffline().catch(() => {});
  const offAppend = events.onAppend((ev) => {
    notifier.ingestEvent(ev).catch(() => {});
    // The board's "asked" marker (Notification hook and agent asks).
    if (ev.type === 'notify' && (!ev.category || ev.category === 'needs-you') && (!ev.source || ev.source === 'hook' || ev.source === 'agent' || (ev.source === 'detector' && ev.ask?.kind === 'question')) && !ev.test && (ev.ask ? ev.ask.kind !== 'finished' : ev.kind !== 'idle_prompt')) broadcast('notify', ev);
  });
  const offSettings = settingsMod.onChange((s) => broadcast('settings', s));
  return () => { offFan(); offEsc(); offAppend(); offSettings(); offPush(); notifier.daemon = false; };
}

export { events, sseClients };
