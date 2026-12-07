import './isolate-cache.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(tmpdir(), 'drover-dc-'));
const STATE = path.join(dir, 'state');
await mkdir(STATE, { recursive: true });
process.env.DROVER_STATE = STATE;
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude'); // no Claude sessions
process.env.OPENCLAW_MANAGER_STATE_DIR = path.join(dir, 'openclaw');
process.env.CODEX_HOME = path.join(dir, 'codex-home');
process.env.HERMES_HOME = path.join(dir, 'hermes-home'); // no Hermes sessions
process.env.DROVER_EVENTS = path.join(dir, 'events.jsonl');
process.env.DROVER_DOTFILES = path.join(dir, 'dotfiles');
process.env.DROVER_HOST = 'testbox';

// A local `codex` that records each start, so a test can prove no local reader ran.
const MARK = path.join(dir, 'codex-started');
const bin = path.join(dir, 'bin');
await mkdir(bin);
await writeFile(path.join(bin, 'codex'), `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(MARK)}, 'start\\n');
process.stdin.setEncoding('utf8'); let buf='';
process.stdin.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i+1); if (!l.trim()) continue; const m = JSON.parse(l);
  if (m.method === 'thread/list') process.stdout.write(JSON.stringify({ id: m.id, result: { data: [{ id: 'local-1', cwd: '/l', status: 'idle' }] } }) + '\\n');
  else if (m.id !== undefined) process.stdout.write(JSON.stringify({ id: m.id, result: {} }) + '\\n');
} });
`);
await chmod(path.join(bin, 'codex'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const client = await import('../core/daemon-client.js');
const api = await import('../core/api.js');
const codex = await import('../core/codex.js');

// A daemon on a loopback port: host.identity always answers; `answer` serves every other op.
let answer = async () => ({ status: 200, body: { ok: true, result: null } });
const seen = [];
const srv = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  seen.push({ method: req.method, url: req.url, body: raw });
  if (req.headers.authorization !== 'Bearer tok-1') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"unauthorized"}'); }
  const { status, body, raw: rawBody, reset } = req.url === '/api/op/host.identity' ? { status: 200, body: { ok: true, result: { host: 'testbox' } } } : await answer(req, raw);
  if (reset) return req.socket.destroy();
  res.writeHead(status, { 'content-type': 'application/json' }); res.end(rawBody ?? JSON.stringify(body));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}/`;
// pid: a live process that is not this one, as the real daemon is.
async function daemonUp() {
  await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url, pid: process.ppid }));
  await writeFile(path.join(STATE, 'token'), 'tok-1\n');
  client.forgetEndpoint();
}
async function daemonGone() { await rm(path.join(STATE, 'daemon.json'), { force: true }); client.forgetEndpoint(); }
const localStarts = async () => (existsSync(MARK) ? (await readFile(MARK, 'utf8')).split('\n').filter(Boolean).length : 0);
const probes = () => seen.filter((s) => s.url === '/api/op/host.identity').length;
const codexSessions = (r) => r.sessions.filter((s) => s.engine === 'codex').map((s) => s.id);

after(() => { srv.close(); codex.stopReadClient(); codex.sharedClient().stop(); });

test('a daemon URL that is not local is refused; a literal tailnet address is accepted', async () => {
  await writeFile(path.join(STATE, 'token'), 'tok-1\n');
  for (const bad of ['http://example.com:7337/', 'http://100.attacker.example:7337/', 'http://100.200.1.1:7337/', 'http://100.63.0.1:7337/']) {
    await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url: bad, pid: 1 }));
    await assert.rejects(client.readEndpoint(), /is not local/, bad);
  }
  for (const good of ['http://100.64.1.2:7337/', 'http://100.127.255.255:7337/', 'http://127.0.0.1:7337/', 'http://[::1]:7337/']) {
    await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url: good, pid: 1 }));
    assert.equal((await client.readEndpoint()).url, good);
  }
});

test('a daemon.json naming this process is not a daemon to call', async () => {
  await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url, pid: process.pid }));
  client.forgetEndpoint();
  assert.equal(await client.daemonEndpoint(), null);
});

test('a found daemon is remembered; a miss is retried once the retry window passes', async () => {
  await daemonUp();
  const before = probes();
  assert.equal((await client.daemonEndpoint()).url, url);
  assert.equal((await client.daemonEndpoint()).url, url);
  assert.equal(probes() - before, 1, 'one host.identity probe for both calls');
  await daemonGone();
  assert.equal(await client.daemonEndpoint(), null);
  await daemonUp(); // forgets; then poison the cache with a miss inside the window
  await rm(path.join(STATE, 'daemon.json'));
  assert.equal(await client.daemonEndpoint(), null);
  await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url, pid: process.ppid }));
  assert.equal(await client.daemonEndpoint(), null, 'a miss is kept for the retry window');
  client._deps.retryMs = 0;
  try { assert.equal((await client.daemonEndpoint()).url, url, 'and probed again after it'); }
  finally { client._deps.retryMs = 30_000; }
});

test('callDaemon says why a call failed', async () => {
  await daemonUp();
  const ep = await client.daemonEndpoint();
  answer = async () => ({ status: 200, body: { ok: true, result: 'fine' } });
  assert.equal(await client.callDaemon(ep, 'x.op', { a: 1 }), 'fine');
  assert.deepEqual(JSON.parse(seen.at(-1).body), { a: 1 });
  answer = async () => ({ status: 500, body: { ok: false, error: 'boom' } });
  await assert.rejects(client.callDaemon(ep, 'x.op', {}), (e) => e.fromDaemon && e.status === 500 && /boom/.test(e.message));
  answer = async () => ({ status: 403, body: { ok: false, error: 'refused: outside the editable roots' } });
  await assert.rejects(client.callDaemon(ep, 'files.write', {}), (e) => e.fromDaemon && !e.unreachable, 'a 403 is an op refusal, not a bad token');
  await assert.rejects(client.callDaemon({ url, token: 'wrong' }, 'x.op', {}), (e) => e.unreachable && /token/.test(e.message));
  answer = async () => { await new Promise((r) => setTimeout(r, 300)); return { status: 200, body: { ok: true, result: 'late' } }; };
  await assert.rejects(client.callDaemon(ep, 'x.op', {}, { timeoutMs: 50 }), (e) => e.timedOut && !e.unreachable);
  // A 2xx whose body is cut off is an error, never a silent success; an unreadable error page stays fromDaemon.
  answer = async () => ({ status: 200, raw: '{"ok":true,"res' });
  await assert.rejects(client.callDaemon(ep, 'tmux.send', {}), (e) => e.incomplete && !e.unreachable && /cut off/.test(e.message));
  answer = async () => ({ status: 502, raw: '<html>bad gateway</html>' });
  await assert.rejects(client.callDaemon(ep, 'x.op', {}), (e) => e.fromDaemon && e.status === 502 && /HTTP 502/.test(e.message));
  // A port nobody listens on: unreachable, and the remembered endpoint is dropped.
  const closed = createServer(); await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const dead = `http://127.0.0.1:${closed.address().port}/`; await new Promise((r) => closed.close(r));
  const before = probes();
  await assert.rejects(client.callDaemon({ url: dead, token: 'tok-1' }, 'x.op', {}), (e) => e.unreachable);
  await client.daemonEndpoint();
  assert.equal(probes() - before, 1, 'the next daemonEndpoint probes again');
});

test('a socket closed before headers retries a known read on the real HTTP transport', async () => {
  const prior = answer;
  await daemonUp();
  const ep = await client.daemonEndpoint();
  let calls = 0;
  answer = async () => (++calls === 1 ? { reset: true } : { status: 200, body: { ok: true, result: 'recovered' } });
  try {
    assert.equal(await client.callDaemon(ep, 'host.list', {}), 'recovered');
    assert.equal(calls, 2);
    assert.equal(await client.daemonEndpoint(), ep, 'a successful retry keeps the endpoint');
  } finally { answer = prior; }
});

test('only known reads retry pre-response reset codes, once and under the original deadline', async () => {
  const ep = await client.daemonEndpoint();
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'ECONNREFUSED']) {
    for (const [op, args] of [['host.list', {}], ['files.write', {}], ['plugin.unknown', {}], ['fleet.place', { reserve: true }], ['sessions.lastReply', { seenBy: 'cli' }]]) {
      const requests = [];
      const fault = Object.assign(new Error('socket fault'), { code });
      const fetchFn = async (url, opts) => {
        requests.push(opts);
        throw code === 'EPIPE' ? fault : new TypeError('fetch failed', { cause: fault });
      };
      await assert.rejects(client.callDaemon(ep, op, args, { fetchFn }), (e) => e.unreachable && e.message.endsWith(code));
      assert.equal(requests.length, op === 'host.list' && code !== 'ECONNREFUSED' ? 2 : 1, `${op}: ${code}`);
      assert.equal(requests.at(-1).signal, requests[0].signal);
    }
  }
  assert.notEqual(await client.daemonEndpoint(), ep, 'exhaustion forgets the endpoint');
});

test('a read with response headers and a reset body is not retried', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response(new ReadableStream({ start(c) { c.error(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' })); } }));
  };
  await assert.rejects(client.callDaemon({ url, token: 'tok-1' }, 'host.list', {}, { fetchFn }), (e) => e.incomplete && !e.unreachable);
  assert.equal(calls, 1);
});

test('callDaemon refuses a name that is not an op, so it can never reach another route', async () => {
  await daemonUp();
  const ep = await client.daemonEndpoint();
  answer = async () => ({ status: 200, body: { ok: true, result: 'fine' } });
  const before = seen.length; const probesBefore = probes();
  // Unchecked, URL resolution sends most of these to POST /api/pair/approve (or /deny) with the main token.
  const bad = ['../pair/approve', '%2e%2e/pair/approve', '%2E%2E/pair/approve', '..\\pair\\approve', 'pair/../../api/pair/approve',
    'sessions.list/../../pair/deny', '..', '.', 'a..b', '.x', 'x.', '', 'a/b', 'a b', 'sessions.list?x=1', 'sessions.list#x', 'séssions.list'];
  for (const op of bad) {
    await assert.rejects(client.callDaemon(ep, op, { code: '123456' }), (e) => e.badOp && !e.unreachable && !e.fromDaemon && /not an op name/.test(e.message), JSON.stringify(op));
  }
  for (const op of [undefined, null, 42, { toString: () => '../pair/approve' }]) {
    await assert.rejects(client.callDaemon(ep, op, {}), (e) => e.badOp, String(op));
  }
  assert.deepEqual(seen.slice(before), [], 'nothing was sent for any of them');
  await client.daemonEndpoint();
  assert.equal(probes(), probesBefore, 'a refused name does not forget the daemon');
  for (const op of ['sessions.list', 'codex.threads', 'host.identity']) await client.callDaemon(ep, op, {});
  assert.deepEqual(seen.slice(before).map((s) => s.url), ['/api/op/sessions.list', '/api/op/codex.threads', '/api/op/host.identity']);
});

test('every op the daemon serves is a valid op name', () => {
  for (const op of api.OPS) assert.match(op, client.OP_NAME, op);
});

test('the browser client refuses a name that is not an op before fetching', async () => {
  const ui = await import('../ui/api.js');
  assert.equal(ui.OP_NAME.source, client.OP_NAME.source, 'the two copies of the rule agree');
  const realFetch = globalThis.fetch; const fetched = [];
  globalThis.fetch = async (...a) => { fetched.push(String(a[0])); throw new Error('not in this test'); };
  try {
    for (const op of ['../pair/approve', '%2e%2e/pair/approve', '..\\pair\\approve', 'a..b', '']) {
      await assert.rejects(ui.call(op, { code: '1' }, { host: 'local' }), (e) => e.badOp && /not an op name/.test(e.message), JSON.stringify(op));
    }
  } finally { globalThis.fetch = realFetch; }
  assert.deepEqual(fetched, []);
});

test('sessions.list asks the daemon for codex threads and starts no local reader', async () => {
  codex.clearListCache(); await daemonUp();
  answer = async (req) => (req.url === '/api/op/codex.threads'
    ? { status: 200, body: { ok: true, result: [{ threadId: 'from-daemon', status: 'idle', loaded: false }] } }
    : { status: 404, body: { ok: false, error: 'no such route' } });
  const starts = await localStarts();
  const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
  assert.deepEqual(codexSessions(r), ['from-daemon']);
  assert.equal(r.codexError, null);
  assert.deepEqual(JSON.parse(seen.filter((s) => s.url === '/api/op/codex.threads').at(-1).body), { limit: 60 });
  assert.equal(await localStarts(), starts, 'no local codex app-server was started');
});

test('a daemon too old to know codex.threads falls back to a local reader', async () => {
  codex.clearListCache(); await daemonUp();
  answer = async () => ({ status: 400, body: { ok: false, error: 'unknown op codex.threads' } });
  const starts = await localStarts();
  const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
  assert.deepEqual(codexSessions(r), ['local-1']);
  assert.ok(await localStarts() > starts, 'the local reader ran');
});

test('a daemon read that fails is reported, not repeated on a second local reader', async () => {
  codex.clearListCache(); codex.stopReadClient(); await daemonUp();
  answer = async () => ({ status: 500, body: { ok: false, error: 'thread/list timed out' } });
  const starts = await localStarts();
  const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
  assert.equal(r.codexError, 'thread/list timed out');
  assert.equal(await localStarts(), starts);
});

test('with no daemon running the read happens locally', async () => {
  codex.clearListCache(); await daemonGone();
  const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
  assert.deepEqual(codexSessions(r), ['local-1']);
});

test('the codex.threads and codex.thread ops ask the daemon too when run outside it', async () => {
  codex.clearListCache(); await daemonUp();
  answer = async (req) => (req.url === '/api/op/codex.threads'
    ? { status: 200, body: { ok: true, result: [{ threadId: 'from-daemon' }] } }
    : req.url === '/api/op/codex.thread' ? { status: 200, body: { ok: true, result: { thread: { id: 'from-daemon', turns: [] } } } }
      : { status: 404, body: { ok: false, error: 'no such route' } });
  const starts = await localStarts();
  assert.deepEqual((await api.dispatchLocal('codex.threads', { limit: 5 })).map((t) => t.threadId), ['from-daemon']);
  assert.deepEqual(JSON.parse(seen.filter((s) => s.url === '/api/op/codex.threads').at(-1).body), { limit: 5, includeArchived: false });
  assert.equal((await api.dispatchLocal('codex.thread', { threadId: 'from-daemon' })).thread.id, 'from-daemon');
  assert.equal(await localStarts(), starts, 'neither op started a local reader');
});

test('with no daemon the codex.threads op reads locally, and codex.thread checks its input', async () => {
  codex.clearListCache(); await daemonGone();
  const threads = await api.dispatchLocal('codex.threads', { limit: '5' });
  assert.deepEqual(threads.map((t) => t.threadId), ['local-1']);
  await assert.rejects(api.dispatchLocal('codex.thread', {}), /threadId/);
});

test('headless agents the daemon holds are seen outside it: headless.list/get and every sessions read', async () => {
  codex.clearListCache(); await daemonUp();
  const agent = { id: 'hl-1', engine: 'claude', name: 'corpus-e2e', cwd: '/r', status: 'idle', eventCount: 2 };
  const events = [{ type: 'user', ts: 't1', text: 'find the 1890 birth' },
    { type: 'assistant', ts: 't2', message: { content: [{ type: 'text', text: 'Born 19 Mar 1890.' }] } }];
  answer = async (req, raw) => {
    if (req.url === '/api/op/headless.list') return { status: 200, body: { ok: true, result: [agent] } };
    if (req.url === '/api/op/headless.get') return { status: 200, body: { ok: true, result: JSON.parse(raw).id === 'hl-1' ? { ...agent, events } : null } };
    if (req.url === '/api/op/codex.threads') return { status: 200, body: { ok: true, result: [] } };
    return { status: 404, body: { ok: false, error: 'no such route' } };
  };
  assert.deepEqual((await api.dispatchLocal('headless.list', {})).map((h) => h.id), ['hl-1']);
  assert.deepEqual(JSON.parse(seen.filter((s) => s.url === '/api/op/headless.list').at(-1).body), { fresh: true }, 'live, not the cached list');
  assert.equal((await api.dispatchLocal('headless.get', { id: 'hl-1' })).events.length, 2);
  assert.equal(await api.dispatchLocal('headless.get', { id: 'hl-2' }), null);
  const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
  assert.deepEqual(r.sessions.filter((s) => s.kind === 'headless').map((s) => [s.id, s.live]), [['hl-1', true]]);
  assert.deepEqual((await api.dispatchLocal('sessions.transcript', { id: 'hl-1' })).turns.map((t) => t.role), ['user', 'assistant']);
  assert.equal((await api.dispatchLocal('sessions.lastReply', { id: 'hl-1' })).text, 'Born 19 Mar 1890.');
});

test('agents this process holds stay visible while a daemon answers, beside the daemon\'s', async () => {
  // A peer's rpc front runs launch.start here, and an MCP server may have launched before a daemon came up.
  const launch = await import('../core/launch.js');
  codex.clearListCache(); await daemonUp();
  launch.headless.set('own-1', { id: 'own-1', engine: 'claude', name: 'rpc-launched', cwd: '/o', profile: 'p', model: null,
    status: 'idle', startedAt: 't0', subscribers: new Set(),
    events: [{ type: 'assistant', ts: 't1', message: { content: [{ type: 'text', text: 'Held here.' }] } }] });
  answer = async (req) => (req.url === '/api/op/headless.list'
    ? { status: 200, body: { ok: true, result: [{ id: 'hl-1', engine: 'claude', status: 'idle' }] } }
    : req.url === '/api/op/codex.threads' ? { status: 200, body: { ok: true, result: [] } }
      : { status: 200, body: { ok: true, result: null } });
  try {
    assert.deepEqual((await api.dispatchLocal('headless.list', {})).map((h) => h.id), ['own-1', 'hl-1']);
    const asked = seen.filter((s) => s.url === '/api/op/headless.get').length;
    assert.equal((await api.dispatchLocal('headless.get', { id: 'own-1' })).name, 'rpc-launched');
    assert.equal(seen.filter((s) => s.url === '/api/op/headless.get').length, asked, 'its own agent needs no daemon call');
    assert.equal((await api.dispatchLocal('sessions.lastReply', { id: 'own-1' })).text, 'Held here.');
    const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
    assert.deepEqual(r.sessions.filter((s) => s.kind === 'headless').map((s) => s.id), ['own-1', 'hl-1']);
  } finally { launch.headless.delete('own-1'); }
});

test('a daemon that cannot answer a headless read leaves this process\'s own agents, and so does no daemon', async () => {
  codex.clearListCache(); await daemonUp();
  answer = async (req) => (req.url === '/api/op/codex.threads'
    ? { status: 200, body: { ok: true, result: [] } } : { status: 500, body: { ok: false, error: 'busy' } });
  const r = await api.dispatchLocal('sessions.list', { includeRecent: false });
  assert.deepEqual(r.sessions.filter((s) => s.kind === 'headless'), [], 'sessions.list still answers');
  await daemonGone();
  assert.deepEqual(await api.dispatchLocal('headless.list', {}), []);
  assert.equal(await api.dispatchLocal('headless.get', { id: 'hl-1' }), null);
});

test('a follow-up or a stop reaches the daemon that holds the agent; this process\'s own stay here', async () => {
  const launch = await import('../core/launch.js');
  codex.clearListCache(); await daemonUp();
  const stopped = [];
  launch.headless.set('own-2', { id: 'own-2', engine: 'codex', name: 'mine', cwd: '/o', status: 'idle', startedAt: 't0', subscribers: new Set(),
    events: [], threadId: null, unsub: () => stopped.push('own-2') });
  answer = async (req, raw) => {
    if (req.url === '/api/op/headless.get') return { status: 200, body: { ok: true, result: JSON.parse(raw).id === 'hl-1' ? { id: 'hl-1', engine: 'claude', status: 'idle', events: [] } : null } };
    if (req.url === '/api/op/headless.send' || req.url === '/api/op/headless.stop') return { status: 200, body: { ok: true, result: { ok: true, by: 'daemon' } } };
    if (req.url === '/api/op/codex.threads') return { status: 200, body: { ok: true, result: [] } };
    return { status: 200, body: { ok: true, result: null } };
  };
  try {
    assert.deepEqual(await api.dispatchLocal('headless.send', { id: 'hl-1', text: 'and the 1891 census?' }), { ok: true, by: 'daemon' });
    assert.deepEqual(JSON.parse(seen.filter((s) => s.url === '/api/op/headless.send').at(-1).body), { id: 'hl-1', text: 'and the 1891 census?' });
    assert.deepEqual(await api.dispatchLocal('headless.stop', { id: 'hl-1' }), { ok: true, by: 'daemon' });
    const asked = seen.filter((s) => s.url === '/api/op/headless.stop').length;
    assert.deepEqual(await api.dispatchLocal('headless.stop', { id: 'own-2' }), { ok: true });
    assert.deepEqual(stopped, ['own-2'], 'its own agent is stopped here');
    assert.equal(seen.filter((s) => s.url === '/api/op/headless.stop').length, asked, 'and the daemon is not asked');
  } finally { launch.headless.delete('own-2'); }
  await daemonGone();
  await assert.rejects(api.dispatchLocal('headless.send', { id: 'hl-1', text: 'x' }), /no such headless session/);
});

// Last: marking is one-way for the process.
test('the daemon process never forwards to itself', async () => {
  await daemonUp();
  client.markDaemon();
  assert.equal(await client.daemonEndpoint(), null);
});
