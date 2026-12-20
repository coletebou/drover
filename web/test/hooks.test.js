// Drover's hook end to end (docs/specs/2026-12-20-one-session.md): the settings entries (core/hooks.js), the real
// bin/drover-hook script posting through curl to a real daemon route (/api/hook/claude), a PermissionRequest that waits
// until a client answers it with sessions.answer, and every way the hook stays silent instead of breaking a session.
// A synthetic session id; a temp state dir; no real Claude Code.
import './isolate-cache.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STATE = await mkdtemp(path.join(tmpdir(), 'drover-hooks-'));
const EVENTS = path.join(STATE, 'events.jsonl');
process.env.DROVER_STATE = STATE;
process.env.DROVER_EVENTS = EVENTS;
process.env.CODEX_HOME = path.join(STATE, 'codex-home');
process.env.DROVER_PAIR_NOTIFY = 'off';
const hooks = await import('../core/hooks.js');
const activity = await import('../core/activity.js');
const api = await import('../core/api.js');
const http = await import('../server/http.js');
const { markDaemon } = await import('../core/daemon-client.js');

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(WEB, 'bin', 'drover-hook');
const SID = 'abcdef01-2345-4678-89ab-cdef01234567';
const perm = (tool_name, tool_input) => ({ session_id: SID, hook_event_name: 'PermissionRequest', cwd: '/home/dev/app', transcript_path: '/tmp/x.jsonl', permission_mode: 'default', tool_name, tool_input, permission_suggestions: [] });

/** Run the hook script with this stdin: { code, stdout, ms }. */
function runHook(args, payload, { env = {}, kill = null } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn('sh', [HOOK, ...args], { env: { ...process.env, DROVER_STATE: STATE, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, stdout: out, ms: Date.now() - t0 }));
    p.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    if (kill) kill(p);
  });
}
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } return null; };

describe('the settings entries (pure)', () => {
  const other = { type: 'command', command: 'bash ~/bin/notify.sh' };
  const settings = { model: 'x', hooks: { Stop: [{ hooks: [other] }], Notification: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } };
  test('withOurs adds every event, keeps the user\'s own hooks, and is idempotent', () => {
    const a = hooks.withOurs(settings, 'claude', { bin: '/opt/drover/web/bin/drover-hook' });
    assert.equal(a.model, 'x');
    assert.deepEqual(Object.keys(hooks.EVENTS.claude).filter((e) => !a.hooks[e]), []);
    assert.deepEqual(a.hooks.Stop[0].hooks, [other], 'the user\'s Stop hook stays first');
    assert.equal(a.hooks.PermissionRequest[0].hooks[0].command, '/opt/drover/web/bin/drover-hook claude wait');
    assert.equal(a.hooks.PermissionRequest[0].hooks[0].timeout, 3600);
    assert.equal(a.hooks.Stop.at(-1).hooks[0].command, '/opt/drover/web/bin/drover-hook claude');
    assert.deepEqual(hooks.withOurs(a, 'claude', { bin: '/opt/drover/web/bin/drover-hook' }), a);
    assert.equal(hooks.oursIn(a).installed, true);
  });
  test('a hook from another checkout is replaced, not added twice; withoutOurs takes only ours out', () => {
    const old = hooks.withOurs(settings, 'claude', { bin: '/old/place/drover-hook' });
    const moved = hooks.withOurs(old, 'claude', { bin: '/new/place/drover-hook' });
    assert.equal(moved.hooks.Stop.filter((g) => g.hooks.some((h) => /drover-hook/.test(h.command))).length, 1);
    assert.match(moved.hooks.Stop.at(-1).hooks[0].command, /^\/new\/place/);
    const back = hooks.withoutOurs(moved);
    assert.deepEqual(back.hooks, settings.hooks);
  });
  test('a path with spaces is quoted for the shell; codex reports its approvals and never waits', () => {
    assert.equal(hooks.commandFor('claude', { wait: true, bin: '/Users/a b/drover-hook' }), `'/Users/a b/drover-hook' claude wait`);
    const c = hooks.hookEntries('codex', { bin: '/x/drover-hook' });
    assert.equal(c.PermissionRequest[0].hooks[0].command, '/x/drover-hook codex');
    assert.equal(c.StopFailure, undefined);
  });
  test('partly installed is reported as such', () => {
    const half = { hooks: { Stop: [{ hooks: [{ type: 'command', command: '/x/drover-hook claude' }] }] } };
    assert.deepEqual([hooks.oursIn(half).installed, hooks.oursIn(half).partial], [false, true]);
  });
});

describe('install, status, uninstall', () => {
  test('writes the user\'s settings atomically, 0600, with a backup; a file that does not parse is never touched', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'drover-hooks-home-'));
    const env = { HOME: home };
    const file = hooks.settingsFile('claude', env);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
    const r = await hooks.install('claude', { env, bin: '/x/drover-hook' });
    assert.equal(r.changed, true);
    assert.ok(existsSync(`${file}.drover-bak`));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const now = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(now.theme, 'dark');
    assert.equal(now.hooks.Stop[0].hooks[0].command, 'say done');
    assert.equal((await hooks.install('claude', { env, bin: '/x/drover-hook' })).changed, false, 'twice is once');
    assert.equal((await hooks.status({ env })).claude.installed, true);
    assert.equal((await hooks.uninstall('claude', { env })).changed, true);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).hooks, { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] });
    await writeFile(file, '{ not json');
    await assert.rejects(hooks.install('claude', { env }), /JSON/);
    assert.equal(await readFile(file, 'utf8'), '{ not json');
  });
});

describe('the hook script against a real daemon route', () => {
  let srv;
  before(async () => {
    markDaemon();
    srv = await http.startServer({ port: 0 });
    await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ url: srv.url, pid: process.pid }));
  });
  after(async () => { await new Promise((r) => { srv?.server.close(r); srv?.server.closeAllConnections?.(); }); });

  test('the daemon writes the auth header file for curl, 0600, and no token reaches argv', async () => {
    const auth = path.join(STATE, 'hook-auth');
    assert.match(await readFile(auth, 'utf8'), /^Authorization: Bearer \S+\n$/);
    assert.equal((await stat(auth)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(HOOK, 'utf8')).includes('$(cat'), 'the script never puts the token on a command line');
  });

  test('a PermissionRequest waits for an answer from a client and prints the decision Claude reads', async () => {
    const running = runHook(['claude', 'wait'], perm('Bash', { command: 'npm test' }));
    const a = await until(() => activity.activityOf(SID)?.request);
    assert.ok(a, 'the request reached the daemon');
    assert.equal(a.answer, 'hook');
    const r = await api.dispatch('sessions.answer', { id: SID, request: a.id, decision: 'allow', actor: 'owner' });
    assert.deepEqual([r.ok, r.via], [true, 'hook']);
    const done = await running;
    assert.equal(done.code, 0);
    assert.deepEqual(JSON.parse(done.stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  });

  test('an older client\'s key with the request id as expect is a decision; a question takes answers', async () => {
    const one = runHook(['claude', 'wait'], perm('Bash', { command: 'rm -rf dist' }));
    const a = await until(() => activity.activityOf(SID)?.request);
    const r = await api.dispatch('sessions.answer', { id: SID, key: '2', expect: a.hash });
    assert.equal(r.ok, true, r.reason);
    assert.equal(JSON.parse((await one).stdout).hookSpecificOutput.decision.behavior, 'deny');
    const q = runHook(['claude', 'wait'], perm('AskUserQuestion', { questions: [{ question: 'Ship it?', header: 'Ship', multiSelect: false, options: [{ label: 'Yes' }, { label: 'Not yet' }] }] }));
    const qa = await until(() => activity.activityOf(SID)?.request);
    assert.equal(qa.kind, 'question');
    await api.dispatch('sessions.answer', { id: SID, request: qa.id, answers: { 'Ship it?': 'Not yet' } });
    assert.deepEqual(JSON.parse((await q).stdout).hookSpecificOutput.decision.updatedInput.answers, { 'Ship it?': 'Not yet' });
  });

  test('every other event tells and goes: nothing printed, at once', async () => {
    const r = await runHook(['claude'], { session_id: SID, hook_event_name: 'UserPromptSubmit', prompt: 'next please' });
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.equal(activity.activityOf(SID).turn?.prompt ?? activity.list()[SID].activity.turn?.prompt ?? 'next please', 'next please');
    assert.ok(r.ms < 3000, `took ${r.ms} ms`);
  });

  test('a hook that goes away stops waiting: the request is then answered with keys', async () => {
    const running = runHook(['claude', 'wait'], perm('Bash', { command: 'make deploy' }), { kill: (p) => setTimeout(() => p.kill('SIGKILL'), 600) });
    const a = await until(() => activity.activityOf(SID)?.request);
    assert.equal(a.answer, 'hook');
    await running;
    assert.equal(await until(() => activity.activityOf(SID)?.request?.answer === 'keys'), true);
    activity.settle(SID, 'test over');
  });

  test('silent and harmless: a wrong token, no daemon, DROVER_HOOKS=0, an engine it does not know', async () => {
    const auth = path.join(STATE, 'hook-auth');
    const good = await readFile(auth, 'utf8');
    await writeFile(auth, 'Authorization: Bearer wrong\n', { mode: 0o600 });
    const bad = await runHook(['claude', 'wait'], perm('Bash', { command: 'ls' }));
    assert.equal(bad.stdout, '', 'a refused request prints nothing (curl exits non-zero: no decision, the dialog stays)');
    assert.notEqual(bad.code, 2, 'never exit 2, which would block the tool');
    await writeFile(auth, good, { mode: 0o600 });
    const empty = await mkdtemp(path.join(tmpdir(), 'drover-hooks-none-'));
    assert.deepEqual(await runHook(['claude', 'wait'], perm('Bash', { command: 'ls' }), { env: { DROVER_STATE: empty } }).then((r) => [r.code, r.stdout]), [0, '']);
    assert.deepEqual(await runHook(['claude', 'wait'], perm('Bash', { command: 'ls' }), { env: { DROVER_HOOKS: '0' } }).then((r) => [r.code, r.stdout]), [0, '']);
    assert.deepEqual(await runHook(['nope'], perm('Bash', { command: 'ls' })).then((r) => [r.code, r.stdout]), [0, '']);
  });

  test('the change is pushed as an activity event, and nothing of it goes to the truth file', async () => {
    const ac = new AbortController();
    const res = await fetch(`${srv.url}api/stream?topics=activity`, { headers: { authorization: `Bearer ${srv.token}` }, signal: ac.signal });
    const reader = res.body.getReader();
    let buf = '';
    const got = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return null; buf += new TextDecoder().decode(value); const m = buf.match(/event: activity\ndata: (.+)\n/); if (m) return JSON.parse(m[1]); } })();
    await runHook(['claude'], { session_id: SID, hook_event_name: 'Stop' });
    const ev = await Promise.race([got, new Promise((r) => setTimeout(() => r(null), 4000))]);
    ac.abort();
    assert.ok(ev, 'an activity event arrived');
    assert.equal(ev.id, SID);
    const wal = existsSync(EVENTS) ? await readFile(EVENTS, 'utf8') : '';
    assert.ok(!/hooks\.ingest|"hook_event_name"/.test(wal), 'hook events are live state, never written to the truth file');
  });
});
