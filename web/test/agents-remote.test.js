// agents.* across machines (core/api.js agentRouted, core/agents.js legacy): a host that has the ops, a host whose
// Drover predates them (the same act through the ops it has), a host that cannot be reached (the message waits in the
// mailbox), and an agent named with no host that the board shows on another machine. A fake `ssh <host> drover rpc`
// (test/fake-peer.js); nothing here reaches a real host.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakePeer } from './fake-peer.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-agents-remote-'));
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
process.env.TMUX_TMPDIR = path.join(tmp, 'no-tmux');   // this machine has no tmux server and no sessions
delete process.env.TMUX; delete process.env.TMUX_PANE;
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'newbox\noldbox\ndownbox\n');
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
const bin = path.join(tmp, 'bin');
await mkdir(bin);
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
await chmod(path.join(bin, 'claude'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { dispatch } = await import('../core/api.js');
const remote = await import('../core/remote.js');

const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
/** One fake fleet: newbox has agents.*, oldbox answers "unknown op" for them, downbox is not reachable. */
function fleet() {
  const calls = [];
  fakePeer(remote, ({ host, op, args }) => {
    calls.push({ host, op, args });
    if (host === 'downbox') return { $exit: 255, stderr: 'ssh: connect to host downbox port 22: Connection refused\n' };
    if (op === 'sessions.list') return { sessions: host === 'newbox' ? [{ id: SID, sessionId: SID, engine: 'claude', name: 'reviewer', live: true, status: 'idle', tmux: 'work:@4.%9', socket: '/tmp/s.sock' }] : [] };
    if (op === 'tmux.windows') return [];
    if (op === 'notify.recent') return { items: [] };
    if (host === 'oldbox' && op.startsWith('agents.')) return `ERR:unknown op ${op}`;
    if (op === 'agents.send') return { ok: true, via: 'inbox', agent: { id: args.id, name: 'reviewer', host, engine: 'claude', state: 'idle' } };
    if (op === 'agents.get') return { id: args.id, name: 'reviewer', host, engine: 'claude', state: 'idle' };
    if (op === 'sessions.message') return { ok: true, authed: true, queuedBehindTurn: true, event: 'e1', session: { id: args.id, name: 'legacy', status: 'busy' } };
    if (op === 'tmux.send') return args.force ? { ok: true } : { ok: false, refused: true, screen: { state: 'dialog' } };
    if (op === 'sessions.answer' || op === 'tmux.answer') return { ok: true, key: args.key, target: 'work:@7' };
    if (op === 'tmux.keys') return { ok: true };
    if (op === 'sessions.waitReply') return { done: false, working: true, waitedMs: 1000, reply: null };
    if (op === 'sessions.lastReply') return { id: args.id, text: 'All green.', line: 'All green.', ts: '2026-12-20T05:00:00Z' };
    if (op === 'tmux.capture') return { target: args.target, text: '$ ', screen: { state: 'idle' } };
    return `ERR:unknown op ${op}`;
  });
  return calls;
}
const sent = (calls, host) => calls.filter((c) => c.host === host && !['sessions.list', 'tmux.windows', 'notify.recent'].includes(c.op)).map((c) => c.op);

describe('agents.* on other machines', () => {
  afterEach(() => remote.stopAll());

  test('a host that has the op runs it; the arguments travel as given', async () => {
    const calls = fleet();
    const r = await dispatch('agents.send', { host: 'newbox', id: 'reviewer', text: 'hello', queue: true, key: 'k1' });
    assert.deepEqual([r.ok, r.via, r.agent.host], [true, 'inbox', 'newbox']);
    assert.deepEqual(calls.at(-1), { host: 'newbox', op: 'agents.send', args: { id: 'reviewer', text: 'hello', queue: true, key: 'k1' } });
  });

  test('a host whose Drover predates agents.* gets the same act through the ops it has, and the answer says so', async () => {
    const calls = fleet();
    const bySession = await dispatch('agents.send', { host: 'oldbox', id: 'abc', text: 'hello' });
    assert.deepEqual([bySession.ok, bySession.via, bySession.queuedBehindTurn], [true, 'inbox', true]);
    assert.match(bySession.legacy, /oldbox runs Drover code from before agents/);
    const byWindow = await dispatch('agents.send', { host: 'oldbox', id: 'work:3', text: 'ls' });
    assert.deepEqual([byWindow.ok, byWindow.refused, byWindow.via], [false, true, 'pane'], 'its own dialog guard still answers');
    assert.equal((await dispatch('agents.send', { host: 'oldbox', id: 'work:3', text: 'ls', force: true })).ok, true);
    assert.equal((await dispatch('agents.answer', { host: 'oldbox', id: 'abc', key: '1', expect: 'h' })).ok, true);
    assert.equal((await dispatch('agents.answer', { host: 'oldbox', id: '%7', key: 'Enter' })).ok, true);
    assert.equal((await dispatch('agents.keys', { host: 'oldbox', id: 'work:3', keys: ['Escape'] })).ok, true);
    const w = await dispatch('agents.wait', { host: 'oldbox', id: 'abc', timeoutSec: 5 });
    assert.deepEqual([w.done, w.state], [false, 'working']);
    assert.match(w.legacy, /does not see a dialog/);
    assert.equal((await dispatch('agents.read', { host: 'oldbox', id: 'abc' })).text, 'All green.');
    assert.equal((await dispatch('agents.read', { host: 'oldbox', id: 'work:3' })).screen.state, 'idle');
    await assert.rejects(dispatch('agents.get', { host: 'oldbox', id: 'abc' }), /oldbox runs Drover code from before agents\.get: update Drover there/);
    const ops = sent(calls, 'oldbox').filter((op) => !op.startsWith('agents.'));
    assert.deepEqual(ops, ['sessions.message', 'tmux.send', 'tmux.send', 'sessions.answer', 'tmux.answer', 'tmux.keys', 'sessions.waitReply', 'sessions.lastReply', 'tmux.capture']);
  });

  test('a host that cannot be reached keeps a message in the mailbox', async () => {
    fleet();
    const r = await dispatch('agents.send', { host: 'downbox', id: 'abc', text: 'when you are back' });
    assert.deepEqual([r.ok, r.queued, r.via, typeof r.mailbox], [false, true, 'inbox', 'string']);
    assert.match(r.why, /downbox is not reachable/);
    await assert.rejects(dispatch('agents.answer', { host: 'downbox', id: 'abc', key: '1' }), /exited 255/, 'a key is never queued');
  });

  test('with no host, an agent this machine does not have is reached on the one host whose board shows it', async () => {
    const calls = fleet();
    await assert.rejects(dispatch('agents.send', { id: 'nobody-by-this-name', text: 'x' }), /agent not found/);
    await dispatch('fleet.summary', { hosts: ['newbox', 'oldbox'], fresh: true });   // the board reads the fleet
    const r = await dispatch('agents.send', { id: SID, text: 'found you' });
    assert.deepEqual([r.ok, r.via, r.routedTo.host, r.routedTo.id], [true, 'inbox', 'newbox', SID]);
    assert.match(r.routedTo.why, /not on this machine/);
    assert.deepEqual(calls.at(-1), { host: 'newbox', op: 'agents.send', args: { id: SID, text: 'found you' } });
    assert.equal((await dispatch('agents.get', { id: 'reviewer' })).host, 'newbox', 'by its exact name too');
    // A prefix is not enough to send a message somewhere else: the error names where it was seen.
    await assert.rejects(dispatch('agents.send', { id: SID.slice(0, 8), text: 'x' }), /agent not found.*newbox/s);
    // A tmux target with no host is this machine's.
    await assert.rejects(dispatch('agents.send', { id: 'work:4', text: 'x' }), /agent not found/);
  });
});
