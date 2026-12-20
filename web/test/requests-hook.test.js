// Answers by request id, end to end in one process: the drover-hooks plugin's real report.sh, run as Claude Code runs
// a PermissionRequest hook, against a real daemon (server/http.js on a free port), answered through the real ops
// (sessions.answer, agents.answer). State, truth file and cache are temporary; no Claude Code and no tmux are needed.
import './isolate-cache.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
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

  test('the auth header file is the daemon\'s token, mode 0600, never an argument', async () => {
    const { stat } = await import('node:fs/promises');
    const st = await stat(path.join(STATE, 'hook-auth'));
    assert.equal(st.mode & 0o777, 0o600);
    const token = (await readFile(path.join(STATE, 'token'), 'utf8')).trim();
    assert.equal((await readFile(path.join(STATE, 'hook-auth'), 'utf8')).trim(), `Authorization: Bearer ${token}`);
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
      // Once that hold names the session in its pane, no hold can be SID's: an agent (the manager here) answers it.
      items._reset(fixture.map((it) => (it.id === 'dl_test' ? { ...it, sessionId: HELD } : it)));
      const byManager = await dispatch('sessions.answer', { id: SID, request: req.id, decision: 'deny', actor: 'manager' });
      assert.equal(byManager.ok, true, JSON.stringify(byManager));
      assert.match((await a.done).out, /"deny"/);
    } finally { items._reset(fixture); requests.settle(SID, 'test over'); await a.done; }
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

  test('no daemon listening: the hook gives up within a second, prints nothing, exits 0', async () => {
    await setAnswers(true);
    const dead = await freePort();
    const daemonFile = path.join(STATE, 'daemon.json');
    const real = await readFile(daemonFile, 'utf8');
    await writeFile(daemonFile, JSON.stringify({ url: `http://127.0.0.1:${dead}/`, pid: 1 }));
    try {
      const r = await hook('permission', perm(SID, 'Bash', { command: 'touch nobody.txt' })).done;
      assert.equal(r.code, 0);
      assert.equal(r.out, '');
      assert.ok(r.ms < 1500, `gave up in ${r.ms} ms`);
    } finally { await writeFile(daemonFile, real); }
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
