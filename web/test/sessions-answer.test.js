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
process.env.CODEX_HOME = path.join(tmp, 'codex');     // no Codex threads (the user's ~/.codex is never read)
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
const requests = await import('../core/requests.js');
const codex = await import('../core/codex.js');
const { bashDialog, questionDialog, conversation, planDialog } = await import('./dialog-screens.js');

const PERMISSION = '\n Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for npm commands\n   3. No, and tell Claude what to do differently (esc)\n\n Esc to cancel\n';
// An AskUserQuestion selector, which has "Enter to select" where a permission dialog has its question.
const QUESTION = 'Which approach should I take for the rebase?\n\n❯ 1. Rebase onto dev (Recommended)\n  2. Merge dev in\n  3. Stop here\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n';

// The session list reads Codex threads through an app-server it starts: stop it, or it holds the process open until it idles out.
after(() => { codex.stopReadClient?.(); codex.sharedClient?.().stop?.(); });

describe('real tmux: sessions.answer presses one key on the dialog the session shows', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let server, tdir, tmuxCmd;
  const SESSION = 'drover-sa-test';
  before(async () => {
    server = await startPrivateTmux({ prefix: 'droversa-', session: SESSION, sessionArgs: ['-x', '120', '-y', '40'] });
    ({ dir: tdir, tmux: tmuxCmd } = server);
  });
  after(() => server?.stop());
  /** A window that draws a dialog (a permission prompt unless another screen is given) and logs every key; a registry entry for a session in it. */
  const dialogSession = async (name, sid, screen = PERMISSION, marker = 'Esc to cancel') => {
    const log = path.join(tdir, `${name}.keys`), script = path.join(tdir, `${name}.cjs`);
    await writeFile(log, '');
    await writeFile(script, `const fs = require('node:fs'); process.stdout.write(${JSON.stringify(screen)}); process.stdin.setRawMode?.(true); process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(log)}, b)); setInterval(() => {}, 1000);`);
    assert.equal(tmuxCmd(['new-window', '-d', '-t', SESSION, '-n', name, process.execPath, script]).status, 0);
    const [winId, paneId] = tmuxCmd(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{window_id} #{pane_id}']).stdout.trim().split(' ');
    for (let i = 0; i < 100 && !(await capture(`${SESSION}:${name}`, { lines: 60 })).includes(marker); i++) await new Promise((r) => setTimeout(r, 50));
    if (sid) await writeFile(path.join(tmp, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: tdir, name, status: 'idle', tmux: `${SESSION}:${winId}.${paneId}` }));
    return { window: `${SESSION}:${winId}`, keys: async () => { await new Promise((r) => setTimeout(r, 300)); return readFileSync(log, 'utf8'); } };
  };

  test('by session id, with the hash of the screen it was read on: the digit is typed', async () => {
    const s = await dialogSession('perm1', '11111111-1111-4111-8111-111111111111');
    const hash = screenHash(await capture(s.window, { lines: 60 }));
    const r = await dispatch('sessions.answer', { id: '11111111-1111-4111-8111-111111111111', key: '1', expect: hash });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.target, s.window, 'the window from the registry, not the pane');
    assert.equal(r.dialog.question, 'Do you want to proceed?');
    assert.equal(await s.keys(), '1');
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
  test('a request no hook holds any more is typed into its pane only when the dialog there is that request\'s', async () => {
    requests.markHeld();   // this process holds requests, as the daemon does
    const sid = '44444444-4444-4444-8444-444444444444';
    const ask = (tool, tool_input) => requests.ingest('claude', { session_id: sid, hook_event_name: 'PermissionRequest', tool_name: tool, tool_input, cwd: tdir }).request.id;
    const push = ask('Bash', { command: 'git push origin feat/x' });
    const unit = ask('Bash', { command: 'npm test' });
    // Both calls are in the conversation above; the dialog on screen is the push.
    const s = await dialogSession('keyed1', sid, bashDialog('git push origin feat/x', 'Push the branch', { above: conversation('Bash(npm test)', 'Bash(git push origin feat/x)') }), 'esc to cancel');
    const wrong = await dispatch('sessions.answer', { id: sid, request: unit, decision: 'allow' });
    assert.deepEqual([wrong.ok, wrong.refused], [false, true], JSON.stringify(wrong));
    assert.match(wrong.reason, /not this request/);
    assert.equal(wrong.dialog?.question, 'Do you want to proceed?', 'with what is on screen instead');
    assert.equal(await s.keys(), '', 'nothing typed into the other request\'s dialog');
    assert.ok(requests.openRequest(sid, unit), 'and that request is still open');
    const right = await dispatch('sessions.answer', { id: sid, request: push, decision: 'deny' });
    assert.deepEqual([right.ok, right.via, right.request], [true, 'keys', push], JSON.stringify(right));
    assert.equal(await s.keys(), '\x1b', 'deny is Escape on its own dialog');
    assert.equal(requests.openRequest(sid, push), null, 'that one is settled; the other still waits');
    assert.ok(requests.openRequest(sid, unit));
    requests.settle(sid, 'test over');
    // A question: by its words and options, then the digit of the label.
    const opts = [{ label: 'probe-two', description: 'make probe 2' }, { label: 'none', description: 'stop here' }];
    const qid = ask('AskUserQuestion', { questions: [{ question: 'Which probe file should I make next?', header: 'Probe', multiSelect: false, options: opts }] });
    const other = await dialogSession('keyed2', sid, questionDialog('Which probe file should I delete?', opts), 'esc to cancel');
    const no = await dispatch('sessions.answer', { id: sid, request: qid, answers: { 'Which probe file should I make next?': 'none' } });
    assert.match(no.reason ?? '', /not this request/, JSON.stringify(no));
    assert.equal(await other.keys(), '');
    const q = await dialogSession('keyed3', sid, questionDialog('Which probe file should I make next?', opts), 'esc to cancel');
    const yes = await dispatch('sessions.answer', { id: sid, request: qid, answers: { 'Which probe file should I make next?': 'none' } });
    assert.equal(yes.ok, true, JSON.stringify(yes));
    assert.equal(await q.keys(), '2');
    requests.settle(sid, 'test over');
  });
  test('a pane that shows no dialog this once leaves the request open; allow on a plan approval types the yes that turns nothing on', async () => {
    requests.markHeld();
    const sid = '55555555-5555-4555-8555-555555555555';
    const ask = (tool, tool_input) => requests.ingest('claude', { session_id: sid, hook_event_name: 'PermissionRequest', tool_name: tool, tool_input, cwd: tdir }).request.id;
    const build = ask('Bash', { command: 'npm run build' });
    // A redraw, copy mode, or a moment between dialogs: the screen shows the prompt, not the dialog.
    const rule = '─'.repeat(100);
    const idle = await dialogSession('nodialog', sid, [conversation('Bash(npm run build)'), rule, '❯ ', rule, '  ? for shortcuts', ''].join('\n'), '? for shortcuts');
    const none = await dispatch('sessions.answer', { id: sid, request: build, decision: 'allow' });
    assert.deepEqual([none.ok, none.refused], [false, true], JSON.stringify(none));
    assert.match(none.reason, /no dialog is on screen now/);
    assert.equal(await idle.keys(), '');
    assert.ok(requests.openRequest(sid, build), 'one read with no dialog does not settle it');
    const s = await dialogSession('dialogback', sid, bashDialog('npm run build'), 'esc to cancel');
    const back = await dispatch('sessions.answer', { id: sid, request: build, decision: 'allow' });
    assert.deepEqual([back.ok, back.via], [true, 'keys'], JSON.stringify(back));
    assert.equal(await s.keys(), '1');
    // A plan approval: its first option also turns on auto mode, so allow is its second.
    const plan = ask('ExitPlanMode', { plan: '# Tidy the build\n\n1. Remove the dead step' });
    const p = await dialogSession('plan', sid, planDialog(['Tidy the build', '1. Remove the dead step']), 'esc to cancel');
    const yes = await dispatch('sessions.answer', { id: sid, request: plan, decision: 'allow' });
    assert.equal(yes.ok, true, JSON.stringify(yes));
    assert.equal(await p.keys(), '2');
    requests.settle(sid, 'test over');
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
