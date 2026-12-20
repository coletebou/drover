// sessions.answer (core/api.js): a key pressed on the dialog a session shows, found by session id or window target,
// with tmux.answer's guards; and on a host whose Drover predates the op, the same press through sessions.get and
// tmux.answer. A private tmux server (its own TMUX_TMPDIR, no TMUX variable) and a fake Claude registry; nothing
// here reaches the user's tmux, sessions or hosts.
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasTmux, startPrivateTmux } from './private-tmux.js';
import { fakePeer } from './fake-peer.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-answer-'));
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');   // no Hermes sessions (the user's ~/.hermes is never read)
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'oldbox\n');
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
// `claude agents --json` is part of the session list: a stand-in that lists nothing.
const bin = path.join(tmp, 'bin');
await mkdir(bin);
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
await chmod(path.join(bin, 'claude'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { dispatch } = await import('../core/api.js');
const { capture, screenHash } = await import('../core/tmux.js');
const remote = await import('../core/remote.js');

const PERMISSION = '\n Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for npm commands\n   3. No, and tell Claude what to do differently (esc)\n\n Esc to cancel\n';
// An AskUserQuestion selector, which has "Enter to select" where a permission dialog has its question.
const QUESTION = 'Which approach should I take for the rebase?\n\n❯ 1. Rebase onto dev (Recommended)\n  2. Merge dev in\n  3. Stop here\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n';

describe('real tmux: sessions.answer presses one key on the dialog the session shows', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let server, tdir, tmuxCmd;
  const SESSION = 'drover-sa-test';
  before(async () => {
    server = await startPrivateTmux({ prefix: 'droversa-', session: SESSION, sessionArgs: ['-x', '120', '-y', '40'] });
    ({ dir: tdir, tmux: tmuxCmd } = server);
  });
  after(() => server?.stop());
  /** A window that draws a dialog (a permission prompt unless another screen is given) and logs every key; a registry entry for a session in it. */
  const dialogSession = async (name, sid, screen = PERMISSION) => {
    const log = path.join(tdir, `${name}.keys`), script = path.join(tdir, `${name}.cjs`);
    await writeFile(log, '');
    await writeFile(script, `const fs = require('node:fs'); process.stdout.write(${JSON.stringify(screen)}); process.stdin.setRawMode?.(true); process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(log)}, b)); setInterval(() => {}, 1000);`);
    assert.equal(tmuxCmd(['new-window', '-d', '-t', SESSION, '-n', name, process.execPath, script]).status, 0);
    const [winId, paneId] = tmuxCmd(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{window_id} #{pane_id}']).stdout.trim().split(' ');
    for (let i = 0; i < 100 && !(await capture(`${SESSION}:${name}`, { lines: 60 })).includes('Esc to cancel'); i++) await new Promise((r) => setTimeout(r, 50));
    if (sid) await writeFile(path.join(tmp, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: tdir, name, status: 'idle', tmux: `${SESSION}:${winId}.${paneId}` }));
    return { window: `${SESSION}:${winId}`, pane: `${SESSION}:${winId}.${paneId}`, keys: async () => { await new Promise((r) => setTimeout(r, 300)); return readFileSync(log, 'utf8'); } };
  };

  test('by session id, with the hash of the screen it was read on: the digit is typed', async () => {
    const s = await dialogSession('perm1', '11111111-1111-4111-8111-111111111111');
    const hash = screenHash(await capture(s.window, { lines: 60 }));
    const r = await dispatch('sessions.answer', { id: '11111111-1111-4111-8111-111111111111', key: '1', expect: hash });
    assert.equal(r.ok, true, r.reason);
    // The session's own pane from the registry (session:@win.%pane): a split window's active pane may be another one,
    // and the board's hash is read off the same pane (2026-12-20; before, the window's active pane was read and keyed).
    assert.equal(r.target, s.pane, 'the pane from the registry');
    assert.equal(r.dialog.question, 'Do you want to proceed?');
    assert.equal(await s.keys(), '1');
  });
  test('a split window whose active pane is another one: the key reaches the session\'s own pane only', async () => {
    const s = await dialogSession('split1', '33333333-3333-4333-8333-333333333333');
    const other = path.join(tdir, 'split1-other.keys'), otherScript = path.join(tdir, 'split1-other.cjs');
    await writeFile(other, '');
    await writeFile(otherScript, `const fs = require('node:fs'); process.stdout.write('$ '); process.stdin.setRawMode?.(true); process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(other)}, b)); setInterval(() => {}, 1000);`);
    // split-window without -d: the new pane (a shell-like prompt) becomes the window's active pane.
    assert.equal(tmuxCmd(['split-window', '-t', s.window, process.execPath, otherScript]).status, 0);
    await new Promise((r) => setTimeout(r, 300));
    const hash = screenHash(await capture(s.pane, { lines: 60 }));
    const r = await dispatch('sessions.answer', { id: '33333333-3333-4333-8333-333333333333', key: '1', expect: hash });
    assert.equal(r.ok, true, r.reason);
    assert.equal(await s.keys(), '1', 'the dialog\'s pane got the key');
    assert.equal(readFileSync(other, 'utf8'), '', 'the active pane beside it got nothing');
  });
  test('a screen that changed since it was read, and y on a Claude dialog: refused, nothing typed', async () => {
    const s = await dialogSession('perm2', '22222222-2222-4222-8222-222222222222');
    const stale = await dispatch('sessions.answer', { id: 'perm2', key: '1', expect: '0000000000000000' });
    assert.equal(stale.refused, true); assert.match(stale.reason, /screen changed/);
    assert.equal(stale.dialog.question, 'Do you want to proceed?', 'the dialog now on screen comes with the refusal');
    const yes = await dispatch('sessions.answer', { id: 'perm2', key: 'y' });
    assert.equal(yes.refused, true); assert.match(yes.reason, /does not take "y"/);
    assert.equal(await s.keys(), '');
  });
  test('by window target (an agent seen only as a window): Escape reaches a permission dialog, a digit a question\'s option', async () => {
    const s = await dialogSession('perm3', null);
    const r = await dispatch('sessions.answer', { id: s.window, key: 'Escape' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(await s.keys(), '\x1b');
    const q = await dialogSession('question', null, QUESTION);
    const a = await dispatch('sessions.answer', { id: q.window, key: '1', expect: screenHash(await capture(q.window, { lines: 60 })) });
    assert.equal(a.ok, true, a.reason);
    assert.equal(await q.keys(), '1');
  });
  test('a session without a pane, an unknown id and a bad key are errors', async () => {
    await writeFile(path.join(tmp, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: '33333333-3333-4333-8333-333333333333', cwd: tdir, name: 'paneless', status: 'idle', tmux: null }));
    await assert.rejects(dispatch('sessions.answer', { id: 'paneless', key: 'Enter' }), /no tmux pane; reply with a message instead/);
    await assert.rejects(dispatch('sessions.answer', { id: 'nobody-here', key: 'Enter' }), /session not found/);
    await assert.rejects(dispatch('sessions.answer', { id: `${SESSION}:@1`, key: 'q' }), /key must be one of/);
  });
});

/** A fake `ssh oldbox drover rpc` from before sessions.answer: it knows sessions.get and tmux.answer only. */
function oldPeer() {
  const calls = [];
  fakePeer(remote, ({ op, args }) => {
    calls.push({ op, args });
    return op === 'sessions.get' ? (args.id === 'cx1' ? { engine: 'codex', threadId: 'cx1', tmux: 'work:@8.%1' } : { engine: 'claude', sessionId: 'abc', tmux: 'work:@7.%9' })
      : op === 'tmux.answer' ? { ok: true, key: args.key, hash: 'h', dialog: { question: 'Go?', options: [] } }
      : `ERR:unknown op ${op}`;
  });
  return calls;
}

describe('sessions.answer on a host that predates it', () => {
  afterEach(() => remote.stopAll());
  test('falls back to sessions.get there and presses with tmux.answer on its window', async () => {
    const calls = oldPeer();
    const r = await dispatch('sessions.answer', { host: 'oldbox', id: 'abc', key: '2', expect: 'h' });
    assert.equal(r.ok, true);
    assert.equal(r.target, 'work:@7');
    const ops = calls.map((c) => c.op);
    assert.ok(ops.includes('sessions.answer'), 'the new op is tried first');
    assert.deepEqual(ops.filter((o) => o !== 'sessions.answer'), ['sessions.get', 'tmux.answer']);
    assert.deepEqual(calls.at(-1).args, { target: 'work:@7', key: '2', expect: 'h' });
  });
  test('a session that is not Claude names no pane there either: refused, nothing pressed', async () => {
    const calls = oldPeer();
    await assert.rejects(dispatch('sessions.answer', { host: 'oldbox', id: 'cx1', key: 'Enter' }), /no tmux pane; reply with a message instead/);
    assert.ok(!calls.some((c) => c.op === 'tmux.answer'));
  });
  test('a window target needs no lookup', async () => {
    const calls = oldPeer();
    const r = await dispatch('sessions.answer', { host: 'oldbox', id: 'work:3', key: 'Enter' });
    assert.equal(r.target, 'work:3');
    assert.ok(!calls.some((c) => c.op === 'sessions.get'));
  });
});
