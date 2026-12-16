// The fleet manager on another host: its ops find it without the caller naming a host (core/api.js managerHostFor),
// and its reply streams back over the rpc link (bin/drover rpc notices, core/remote.js RELAYED) so wait: false
// answers at once on every machine. The hop here is real: this process is the front, and the "other host" is a real
// `drover rpc` child with its own home, truth file and a fake gateway. Nothing leaves the machine.
import './isolate-cache.js';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakePeer } from './fake-peer.js';

const BIN = fileURLToPath(new URL('../bin/drover', import.meta.url));
const tmp = await mkdtemp(path.join(tmpdir(), 'drover-mgr-remote-'));
// The front: no manager of its own, and one known peer.
process.env.HOME = path.join(tmp, 'front');
// No real Codex here: on a machine that has one, the front would start `codex app-server` under this throwaway home
// and its files would still be landing while the home is removed. A stand-in that exits at once is what CI has anyway.
const bin = path.join(tmp, 'bin');
await mkdir(bin, { recursive: true });
await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.env.DROVER_STATE = path.join(tmp, 'front', 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'front', 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'front', 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.OPENCLAW_MANAGER_STATE_DIR = path.join(tmp, 'front', 'no-manager');
await mkdir(path.join(tmp, 'front', 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'front', 'dotfiles', 'claude', 'fleet-hosts.txt'), 'box-a\n');

// The other host's gateway: streams "manager here: <text>" in three pieces; "fail ..." answers 500.
const gw = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const text = JSON.parse(body || '{}').messages?.[0]?.content ?? '';
    if (/^fail /.test(text)) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'model overloaded' } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const parts = ['manager ', 'here: ', text];
    const chunk = (delta) => `data: ${JSON.stringify({ model: 'openclaw/default', choices: [{ index: 0, delta }] })}\n\n`;
    let i = 0;
    const tick = () => { if (i < parts.length) { res.write(chunk({ content: parts[i++] })); setTimeout(tick, 150); } else res.end('data: [DONE]\n\n'); };
    tick();
  });
});
await new Promise((r) => gw.listen(0, '127.0.0.1', r));

// The other host: a home with a configured manager. Its `drover rpc` is the real one.
const far = path.join(tmp, 'far');
await mkdir(path.join(far, 'dotfiles', 'claude'), { recursive: true });
await mkdir(path.join(far, 'manager'), { recursive: true });
await writeFile(path.join(far, 'manager', 'openclaw.json'), '{}\n');
const farEnv = {
  PATH: process.env.PATH, HOME: far, DROVER_STATE: path.join(far, 'state'), DROVER_CACHE: path.join(far, 'cache'), DROVER_DOTFILES: path.join(far, 'dotfiles'),
  DROVER_EVENTS: path.join(far, 'dotfiles', 'claude', 'drover-events.jsonl'), DROVER_SECRETS_FILE: path.join(far, 'no-secrets'), DROVER_SEARCH: 'off',
  OPENCLAW_MANAGER_STATE_DIR: path.join(far, 'manager'), OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${gw.address().port}`, OPENCLAW_GATEWAY_TOKEN: 'EXAMPLE_gateway_token',
};

const remote = await import('../core/remote.js');
const api = await import('../core/api.js');
const realSpawn = remote._deps.spawn;
const useRealRpc = () => { remote._deps.spawn = () => spawn(process.execPath, [BIN, 'rpc'], { env: farEnv, stdio: ['pipe', 'pipe', 'pipe'] }); };
const saved = { ...api._managerDeps };
const heard = [];
let off;
before(() => { off = remote.onRemoteEvent((e) => heard.push(e)); });
afterEach(() => { remote.stopAll(); Object.assign(api._managerDeps, saved); heard.length = 0; remote._deps.spawn = realSpawn; });
after(async () => { off(); gw.close(); await rm(tmp, { recursive: true, force: true }); });

const until = async (ok, what, ms = 20_000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 25)); } };

test('isManagerOp: openclaw ops and session ops on the manager id, nothing else', () => {
  assert.equal(api.isManagerOp('openclaw.status', {}), true);
  assert.equal(api.isManagerOp('sessions.message', { id: 'manager' }), true);
  assert.equal(api.isManagerOp('sessions.transcript', { id: 'OpenClaw' }), true);
  assert.equal(api.isManagerOp('sessions.message', { id: 'abc123' }), false);
  assert.equal(api.isManagerOp('sessions.list', { id: 'manager' }), false);
  assert.equal(api.isManagerOp('tmux.send', { id: 'manager' }), false);
});

test('a manager nobody has seen: a session op says so, and an openclaw op still answers for this host', async () => {
  api._managerDeps.where = async () => null;
  await assert.rejects(api.dispatch('sessions.message', { id: 'manager', text: 'hello' }), /^Error: the manager's host is not known yet$/);
  await assert.rejects(api.dispatch('sessions.transcript', { id: 'manager' }), /the manager's host is not known yet/);
  const st = await api.dispatch('openclaw.status', {});
  assert.equal(st.configured, false);
});

test('with no host named, a manager op goes to the host the manager was last seen on', async () => {
  api._managerDeps.where = async () => ({ host: 'box-a', status: 'ready', seenAt: new Date().toISOString() });
  const peers = fakePeer(remote, ({ op, args }) => (op === 'sessions.transcript' ? { engine: 'openclaw', turns: [{ role: 'user', text: 'earlier' }], got: args } : op === 'openclaw.threads' ? [{ thread: 'main' }] : `ERR:unexpected ${op}`));
  const t = await api.dispatch('sessions.transcript', { id: 'manager', limit: 5 });
  assert.equal(t.turns[0].text, 'earlier');
  assert.deepEqual(t.got, { id: 'manager', limit: 5 }, 'the host argument is not passed on');
  assert.deepEqual(await api.dispatch('openclaw.threads', {}), [{ thread: 'main' }]);
  assert.deepEqual(peers.calls.map((c) => [c.host, c.op]), [['box-a', 'sessions.transcript'], ['box-a', 'openclaw.threads']]);
  // A session that is not the manager is not routed anywhere.
  await assert.rejects(api.dispatch('sessions.transcript', { id: 'not-a-session-anywhere' }), /session not found/);
  assert.equal(peers.calls.length, 2);
});

test('a host with its own manager keeps its manager ops', async () => {
  api._managerDeps.configured = () => true;
  api._managerDeps.where = async () => ({ host: 'box-a' });
  const peers = fakePeer(remote, () => 'ERR:must not be asked');
  await api.dispatch('openclaw.status', {}).catch(() => null);
  assert.equal(peers.calls.length, 0);
});

test('a manager host that does not answer is named, with the cause; what the host itself answers passes as it is', async () => {
  api._managerDeps.where = async () => ({ host: 'box-a' });
  fakePeer(remote, ({ op }) => (op === 'sessions.transcript' ? { $exit: 255, stderr: 'ssh: connect to host box-a port 22: Operation timed out\n' } : 'ERR:the manager is restarting'));
  await assert.rejects(api.dispatch('sessions.transcript', { id: 'manager' }), /^Error: manager host box-a is unreachable: ssh box-a drover rpc exited 255: ssh: connect to host box-a port 22: Operation timed out$/);
  await assert.rejects(api.dispatch('sessions.message', { id: 'manager', text: 'hi' }), /^Error: the manager is restarting$/);
  await assert.rejects(api.dispatch('openclaw.sweep', { host: 'box-a' }), /^Error: the manager is restarting$/);
});

test('across a real rpc hop: wait:false answers when the message is recorded, and the reply streams back as notices', { timeout: 60_000 }, async () => {
  api._managerDeps.where = async () => ({ host: 'box-a' });
  api._managerDeps.isDaemon = () => true;
  useRealRpc();
  const t0 = Date.now();
  const r = await api.dispatch('sessions.message', { id: 'manager', text: 'status please', wait: false });
  assert.equal(r.ok, true); assert.equal(r.pending, true); assert.equal(r.host, 'box-a'); assert.equal(r.thread, 'main');
  assert.match(r.event, /\S/); assert.equal(r.turnId, `pending:${r.event}`);
  assert.deepEqual(r.session, { id: 'manager', name: 'manager', status: 'busy' });
  const pendingAt = Date.now() - t0;
  await until(() => heard.some((e) => e.event === 'manager' && e.data.phase === 'done'), 'the done notice');
  const mgr = heard.filter((e) => e.event === 'manager').map((e) => e.data);
  assert.deepEqual([...new Set(mgr.map((m) => m.phase))], ['start', 'delta', 'done'], 'start, then the text as it grows, then done');
  assert.ok(mgr.filter((m) => m.phase === 'delta').length >= 2, 'more than one piece arrived before the end');
  assert.ok(mgr.every((m) => m.host === 'box-a' && m.turnId === r.turnId && m.inReplyTo === r.event), 'named by the front\'s name for the host, tied to this turn');
  assert.equal(mgr.at(-1).text, 'manager here: status please');
  const doneAt = Date.now() - t0;
  assert.ok(doneAt - pendingAt >= 250, `the call answered before the reply ended (pending at ${pendingAt} ms, done at ${doneAt} ms)`);
  // The reply turn is its own notice, sent right after "done": wait for it (on a slow runner "done" was read first
  // and the turn was still in the pipe).
  await until(() => heard.some((e) => e.event === 'turn' && e.data.turn.role === 'assistant'), 'the reply turn');
  const turns = heard.filter((e) => e.event === 'turn').map((e) => e.data.turn.role);
  assert.deepEqual(turns, ['user', 'assistant']);
  // The transcript on that host has both turns, read through the same routing.
  const tx = await api.dispatch('sessions.transcript', { id: 'manager' });
  assert.deepEqual(tx.turns.map((t) => [t.role, t.text]), [['user', 'status please'], ['assistant', 'manager here: status please']]);
});

test('across the hop: a waiting call still gets the whole reply, and its notices are relayed too', { timeout: 60_000 }, async () => {
  api._managerDeps.where = async () => ({ host: 'box-a' });
  api._managerDeps.isDaemon = () => true;
  useRealRpc();
  const r = await api.dispatch('sessions.message', { id: 'manager', text: 'second', thread: 'side' });
  assert.equal(r.reply, 'manager here: second'); assert.equal(r.pending, undefined); assert.equal(r.thread, 'side');
  assert.ok(heard.some((e) => e.event === 'manager' && e.data.phase === 'done' && e.data.thread === 'side'));
});

test('across the hop: a turn the gateway fails is an error notice after the pending answer, not a hung call', { timeout: 60_000 }, async () => {
  api._managerDeps.where = async () => ({ host: 'box-a' });
  api._managerDeps.isDaemon = () => true;
  useRealRpc();
  const r = await api.dispatch('sessions.message', { id: 'manager', text: 'fail now', wait: false });
  assert.equal(r.pending, true);
  await until(() => heard.some((e) => e.event === 'manager' && e.data.phase === 'error'), 'the error notice');
  const err = heard.find((e) => e.event === 'manager' && e.data.phase === 'error').data;
  assert.match(err.error, /model overloaded/); assert.equal(err.linkLost, undefined); assert.equal(err.turnId, r.turnId);
  await new Promise((res) => setTimeout(res, 200));   // the failed call settles; nothing is left unhandled
});

test('a process that is not the daemon waits for the reply even with wait:false', { timeout: 60_000 }, async () => {
  api._managerDeps.where = async () => ({ host: 'box-a' });
  api._managerDeps.isDaemon = () => false;
  useRealRpc();
  const r = await api.dispatch('sessions.message', { id: 'manager', text: 'cli', wait: false });
  assert.equal(r.reply, 'manager here: cli'); assert.equal(r.pending, undefined);
});

test('a link that dies under a streaming reply is said once, as an error notice that the reply may still land', async () => {
  api._managerDeps.where = async () => ({ host: 'box-a' });
  api._managerDeps.isDaemon = () => true;
  fakePeer(remote, ({ req, child }) => {
    child.stdout.write(JSON.stringify({ event: 'turn', req: req.id, data: { id: 'manager', host: 'far-name', thread: 'main', turn: { id: 'ev-1', role: 'user', text: 'x' } } }) + '\n');
    child.stdout.write(JSON.stringify({ event: 'notify', req: req.id, data: { title: 'not a relayed event' } }) + '\n');
    return new Promise((res) => setTimeout(() => res({ $exit: 255, stderr: 'Connection to box-a closed by remote host.\n' }), 60));
  });
  const r = await api.dispatch('sessions.message', { id: 'manager', text: 'x', wait: false });
  assert.equal(r.event, 'ev-1');
  await until(() => heard.some((e) => e.event === 'manager' && e.data.phase === 'error'), 'the link-lost notice', 5000);
  const lost = heard.filter((e) => e.event === 'manager');
  assert.equal(lost.length, 1);
  assert.equal(lost[0].data.linkLost, true); assert.equal(lost[0].data.turnId, 'pending:ev-1'); assert.match(lost[0].data.error, /lost the link to box-a/);
  assert.ok(heard.every((e) => e.event !== 'notify'), 'a host does not get to name events for this daemon\'s clients');
  assert.equal(heard.find((e) => e.event === 'turn').data.host, 'box-a', 'the host is this machine\'s name for it');
});
