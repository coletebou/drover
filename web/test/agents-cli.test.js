// `drover agent ...`, `drover agents`, `drover tmux` and `drover integration` (core/agent-cli.js, core/integration.js):
// what they ask the ops for, what they print, and their exit codes. A fake io stands in for the daemon and the terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentCli, parseArgs, formatList, formatSend, attachPlan, statusSegment, tmuxMenu, USAGE } from '../core/agent-cli.js';
import { mergeClaudeHooks, installedEvents, installClaude, claudeStatus, claudeHooks, CLAUDE_EVENTS, HOOK_SCRIPT } from '../core/integration.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-agentcli-'));
const BLOCKED = { ok: false, refused: true, blocked: true, via: 'pane', channels: ['inbox', 'pane'], reason: 'a dialog is on its screen: answer that first', agent: { id: 'abc12345', name: 'reviewer', host: 'box-a', engine: 'claude', state: 'blocked' }, ask: { kind: 'decision', text: 'Do you want to proceed?', options: [] }, dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] }, keys: ['1', '2', 'Enter', 'Escape'], hash: 'h1' };
const SENT = { ok: true, via: 'inbox', agent: { id: 'abc12345', name: 'reviewer', host: 'box-a', engine: 'claude', state: 'working' }, queued: true };
/** A fake io: answers[op] is the result (or a function of the args); calls records what was asked. */
const fake = (answers = {}, { tty = false, env = {}, stdin = '' } = {}) => {
  const io = { calls: [], text: '', errors: '', execs: [], tty, env, columns: 120,
    run: async (op, args, opts) => { io.calls.push([op, args, opts]); const a = answers[op]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(args) : a; },
    out: (s) => { io.text += s; }, err: (s) => { io.errors += s; }, stdin: async () => stdin, exec: async (argv, o) => { io.execs.push([argv, o]); return 0; }, tmuxInstall: async () => '/home/me/.config/drover/agents.tmux.conf' };
  return io;
};

test('parseArgs: flags with and without values, --flag=value, and -- ends the flags', () => {
  assert.deepEqual(parseArgs(['a', '--host', 'box-a', '--queue', 'b', '--via=pane', '--', '--not-a-flag'], ['host', 'via']), { flags: { host: 'box-a', queue: true, via: 'pane' }, words: ['a', 'b', '--not-a-flag'] });
});

test('send: the op is asked once with what was typed; a refusal prints what it asks and exits 3', async () => {
  let io = fake({ 'agents.send': SENT });
  assert.equal(await agentCli('agent', ['send', 'reviewer', 'run', 'the', 'suite', '--host', 'box-a', '--key', 'k1'], io), 0);
  assert.deepEqual(io.calls[0].slice(0, 2), ['agents.send', { id: 'reviewer', text: 'run the suite', host: 'box-a', key: 'k1' }]);
  assert.match(io.text, /sent to reviewer@box-a through its inbox \(it is mid-turn/);
  io = fake({ 'agents.send': BLOCKED });
  assert.equal(await agentCli('agent', ['prompt', 'reviewer', 'yes'], io), 3, 'prompt is send');
  assert.match(io.text, /not sent: reviewer@box-a is blocked/);
  const typed = formatSend({ ok: false, refused: true, via: 'pane', typed: 'half a thought', reason: 'text is typed in its terminal and not sent', agent: BLOCKED.agent, command: '/compact' });
  assert.match(typed, /not sent: reviewer@box-a has unsent text\..*typed there: half a thought.*--force/s);
  assert.match(io.text, /Do you want to proceed\?\n {4}1 {2}Yes\n {4}2 {2}No\n.*keys: 1 2 Enter Escape/s);
  assert.match(io.text, /drover agent answer reviewer <key>/);
  assert.match(io.text, /or send anyway: {3}--via inbox \(waits in its inbox: read once the dialog is answered\) {3}--force/, 'words to an agent with an inbox: the inbox is the way that waits');
  assert.match(formatSend({ ...BLOCKED, command: '/compact' }), /or send anyway: {3}--force \(typed/, 'a command is never offered the inbox');
  assert.match(formatSend({ ...BLOCKED, channels: ['pane'] }), /or send anyway: {3}--force \(typed/, 'nor is an agent without one');
  // Delivered while blocked: it waits in the inbox (exit 0), and the question it waits on is shown with how to answer it.
  const { ok: _o, refused: _r, reason: _why, ...asks } = BLOCKED;
  io = fake({ 'agents.send': { ...asks, ok: true, via: 'inbox', queued: true, hint: 'it reads this once its dialog is answered' } });
  assert.equal(await agentCli('agent', ['send', 'reviewer', 'after that, run the suite'], io), 0);
  assert.match(io.text, /^sent to reviewer@box-a through its inbox: ◉ it is blocked, and reads it once its question is answered\n {2}Do you want to proceed\?\n {4}1 {2}Yes\n {4}2 {2}No\n {2}keys: 1 2 Enter Escape\n {2}answer it: {8}drover agent answer reviewer <key>\n$/);
  io = fake({ 'agents.send': { ...asks, ok: true, via: 'inbox', queued: true, waited: { done: true, state: 'blocked', ask: BLOCKED.ask, dialog: BLOCKED.dialog, keys: BLOCKED.keys, hash: 'h1' } } });
  assert.equal(await agentCli('agent', ['send', 'reviewer', '--wait', '5', 'after that'], io), 0);
  assert.equal(io.text.match(/Do you want to proceed/g).length, 1, 'still on the same question after --wait: shown once');
  // The ways past it, a slash command's receipt, stdin as the text, and --wait.
  io = fake({ 'agents.send': { ...SENT, via: 'pane', command: '/compact', queued: undefined } });
  await agentCli('agent', ['send', 'reviewer', '/compact', '--force', '--queue', '--via', 'pane'], io);
  assert.deepEqual(io.calls[0][1], { id: 'reviewer', text: '/compact', via: 'pane', queue: true, force: true });
  assert.equal(io.text, 'ran /compact in the terminal of reviewer@box-a\n');
  io = fake({ 'agents.send': SENT }, { stdin: 'from a pipe\n' });
  await agentCli('agent', ['send', 'reviewer', '-'], io);
  assert.equal(io.calls[0][1].text, 'from a pipe');
  io = fake({ 'agents.send': { ...SENT, waited: { done: true, state: 'idle', reply: { text: 'All green.' } } } });
  assert.equal(await agentCli('agent', ['send', 'reviewer', '--wait', 'status?'], io), 0);
  assert.deepEqual([io.calls[0][1].text, io.calls[0][1].waitFor], ['status?', 60], '--wait with no number waits a minute and takes no word');
  assert.match(io.text, /All green\./);
  io = fake({ 'agents.send': { ...SENT, waited: { done: false, state: 'working' } } });
  assert.equal(await agentCli('agent', ['send', 'reviewer', 'x', '--wait', '5'], io), 4);
  assert.equal(io.calls[0][1].waitFor, 5);
  assert.equal(await agentCli('agent', ['send', 'reviewer'], fake({}, { tty: true })), 2, 'no text on a terminal is a usage error');
  assert.equal(await agentCli('agent', ['send'], fake()), 2);
  assert.equal(await agentCli('agent', ['frobnicate', 'x'], fake()), 2);
});

test('answer, keys, interrupt, wait, read, get, seen ask the matching op', async () => {
  let io = fake({ 'agents.answer': { ok: true, agent: BLOCKED.agent, dialog: BLOCKED.dialog } });
  assert.equal(await agentCli('agent', ['answer', 'reviewer', '1', '--expect', 'h1'], io), 0);
  assert.deepEqual(io.calls[0].slice(0, 2), ['agents.answer', { id: 'reviewer', key: '1', expect: 'h1' }]);
  io = fake({ 'agents.answer': { ok: false, refused: true, reason: 'the screen changed' } });
  assert.equal(await agentCli('agent', ['answer', 'reviewer', '1'], io), 3);
  io = fake({ 'agents.keys': { ok: true, agent: SENT.agent }, 'agents.interrupt': { ok: true, interrupted: true, agent: SENT.agent } });
  assert.equal(await agentCli('agent', ['interrupt', 'reviewer'], io), 0);
  await agentCli('agent', ['keys', 'reviewer', 'C-c', 'Enter'], io);
  assert.deepEqual(io.calls.map((c) => [c[0], c[1].keys]), [['agents.interrupt', undefined], ['agents.keys', ['C-c', 'Enter']]]);
  assert.match(io.text, /^interrupted reviewer@box-a\n/);
  // An agent that is not working is not interrupted: Escape at its prompt would clear what is typed there.
  io = fake({ 'agents.interrupt': { ok: false, refused: true, reason: 'it is not working (it is idle): there is no turn to stop', agent: SENT.agent } });
  assert.equal(await agentCli('agent', ['interrupt', 'reviewer'], io), 3);
  assert.match(io.text, /not interrupted: it is not working/);
  io = fake({ 'agents.interrupt': { ok: true, agent: SENT.agent } });
  await agentCli('agent', ['interrupt', 'reviewer', '--force'], io);
  assert.deepEqual(io.calls[0][1], { id: 'reviewer', force: true });
  // Which way it went: through the agent's engine, or Escape in its terminal (after an engine that did not take it).
  io = fake({ 'agents.interrupt': { ok: true, interrupted: true, via: 'engine', how: 'turn/interrupt', agent: SENT.agent } });
  assert.equal(await agentCli('agent', ['interrupt', 'reviewer'], io), 0);
  assert.equal(io.text, 'interrupted reviewer@box-a through its engine (turn/interrupt)\n');
  io = fake({ 'agents.interrupt': { ok: true, interrupted: true, via: 'pane', agent: SENT.agent } });
  await agentCli('agent', ['interrupt', 'reviewer'], io);
  assert.equal(io.text, 'interrupted reviewer@box-a: Escape in its terminal\n');
  io = fake({ 'agents.interrupt': { ok: true, interrupted: true, via: 'pane', fallback: { from: 'engine', how: 'session.interrupt', why: 'no Hermes gateway runs this session' }, agent: SENT.agent } });
  await agentCli('agent', ['interrupt', 'reviewer'], io);
  assert.equal(io.text, 'interrupted reviewer@box-a: Escape in its terminal (its engine did not take it: no Hermes gateway runs this session)\n');
  io = fake({ 'agents.interrupt': { ok: false, refused: true, interrupted: false, via: 'engine', how: 'control_request', reason: 'refused: this dialog is with the owner\'s delegate (dn_1), which answers it first', agent: SENT.agent } });
  assert.equal(await agentCli('agent', ['interrupt', 'reviewer', '--force'], io), 3);
  assert.match(io.text, /^not interrupted: refused: this dialog is with the owner's delegate/);
  io = fake({ 'agents.interrupt': { ok: true, interrupted: true, via: 'engine', how: 'hook', agent: SENT.agent } });
  await agentCli('agent', ['interrupt', 'reviewer', '--json'], io);
  assert.deepEqual([JSON.parse(io.text).via, JSON.parse(io.text).how], ['engine', 'hook'], '--json gives the path as the op said it');
  io = fake({ 'agents.wait': { done: true, state: 'blocked', agent: BLOCKED.agent, ask: BLOCKED.ask, dialog: BLOCKED.dialog, keys: BLOCKED.keys } });
  assert.equal(await agentCli('agent', ['wait', 'reviewer', '--until', 'idle,blocked', '--timeout', '90'], io), 0);
  assert.deepEqual(io.calls[0][1], { id: 'reviewer', timeoutSec: 90, until: 'idle,blocked' });
  assert.ok(io.calls[0][2].timeoutMs >= 90_000, 'the call outlasts the wait');
  assert.match(io.text, /needs you {2}reviewer@box-a\n {2}Do you want to proceed/);
  assert.equal(await agentCli('agent', ['wait', 'reviewer'], fake({ 'agents.wait': { done: false, state: 'working', agent: SENT.agent } })), 4);
  io = fake({ 'agents.read': { ...SENT.agent, source: 'chat', reply: { text: 'All 12 tests pass.' } } });
  await agentCli('agent', ['read', 'reviewer', '--screen', '--lines', '80'], io);
  assert.deepEqual(io.calls[0][1], { id: 'reviewer', source: 'screen', lines: 80 });
  io = fake({ 'agents.seen': { ok: true, id: 'abc12345' } });
  assert.equal(await agentCli('agent', ['seen', 'reviewer'], io), 0);
});

test('agents: the list leads with what needs the owner; idle rows wait behind --all', async () => {
  const list = { summary: '', counts: { blocked: 1, working: 1, idle: 2 }, hosts: [{ name: 'box-a', up: true }, { name: 'devbox', up: false }], agents: [
    { id: '1', name: 'reviewer', host: 'box-a', engine: 'claude', state: 'blocked', tmux: 'work:3', ask: { text: 'Allow the deploy to staging?' }, headline: 'x' },
    { id: '2', name: 'api-refactor', host: 'box-a', engine: 'codex', state: 'working', headline: 'Bash: npm test' },
    { id: '3', name: 'docs', host: 'box-a', engine: 'claude', state: 'idle' }, { id: '4', name: 'old', host: 'box-a', engine: 'claude', lane: 'idle' }] };
  const text = formatList(list);
  assert.match(text, /^1 needs you · 1 working · 2 idle {3}1\/2 hosts\nnot answering: devbox\n\n◉ needs you {2}reviewer .*work:3 .*Allow the deploy to staging\?\n● working {4}api-refactor .*Bash: npm test\n\n2 idle: --all shows them\n$/s);
  assert.match(formatList(list, { all: true }), /○ idle {7}docs/);
  assert.doesNotMatch(text, /\x1b\[/, 'no colour unless asked');
  assert.match(formatList(list, { color: true }), /\x1b\[33;1m◉ needs you/);
  const io = fake({ 'agents.list': list });
  assert.equal(await agentCli('agents', ['--state', 'blocked,working', '--host', 'box-a', 'deploy', 'api'], io), 0);
  assert.deepEqual(io.calls[0][1], { state: 'blocked,working', host: 'box-a', q: 'deploy api' });
  assert.equal(await agentCli('agents', ['--state', 'sleeping'], fake()), 2);
  assert.equal(await agentCli('agent', [], fake({ 'agents.list': list })), 0, 'drover agent alone lists');
});

test('start: an agent in a tmux window here, headless, or placed on another machine; --wait follows its first turn', async () => {
  const started = { ok: true, target: 'work:@14', sessionId: 'feedbeef-0000-4000-8000-000000000001', name: 'fix-login', host: 'box-a' };
  let io = fake({ 'launch.start': started });
  io.cwd = () => '/home/me/code/app';
  assert.equal(await agentCli('agent', ['start', 'fix', 'the', 'login', 'test', '--name', 'fix-login', '--model', 'opus', '--effort', 'high'], io), 0);
  assert.deepEqual(io.calls[0].slice(0, 2), ['launch.start', { engine: 'claude', mode: 'tmux', cwd: '/home/me/code/app', name: 'fix-login', model: 'opus', effort: 'high', prompt: 'fix the login test' }]);
  assert.match(io.text, /^started claude fix-login on box-a in work:@14 {3}id feedbeef-/);
  assert.match(io.text, /drover agent attach fix-login/);
  // Another machine: this directory means nothing there, so no cwd is sent unless one is named. Headless, another engine.
  io = fake({ 'launch.start': { ok: true, mode: 'headless', headlessId: 'h-1', threadId: 't-1', placement: { host: 'devbox' } } });
  io.cwd = () => '/home/me/code/app';
  await agentCli('agent', ['start', '--host', 'auto', '--engine', 'codex', '--headless', '--cwd', '/srv/app', 'go'], io);
  assert.deepEqual(io.calls[0][1], { engine: 'codex', mode: 'headless', host: 'auto', cwd: '/srv/app', prompt: 'go' });
  assert.match(io.text, /^started codex on devbox \(headless\) {3}id h-1\n/, 'the fleet placed it; a headless agent is named by the id the daemon holds it under');
  io = fake({ 'launch.start': { ok: true, id: 'h-2' } });
  io.cwd = () => '/home/me/code/app';
  await agentCli('agent', ['start', '--host', 'devbox'], io);
  assert.deepEqual(io.calls[0][1], { engine: 'claude', mode: 'tmux', host: 'devbox' });
  // --wait: its first turn is followed to the end, or to the question it stops on (exit 4 when it is still going).
  io = fake({ 'launch.start': started, 'agents.wait': { done: true, state: 'blocked', ask: { text: 'Do you want to proceed?' }, keys: ['1', 'Escape'] } });
  io.cwd = () => '/home/me/code/app';
  assert.equal(await agentCli('agent', ['start', 'run the suite', '--wait'], io), 0);
  assert.deepEqual(io.calls[1].slice(0, 2), ['agents.wait', { id: started.sessionId, host: 'box-a', timeoutSec: 120 }]);
  assert.match(io.text, /needs you\n {2}Do you want to proceed\?/);
  io = fake({ 'launch.start': started, 'agents.wait': { done: false, state: 'working' } });
  io.cwd = () => '/home/me/code/app';
  assert.equal(await agentCli('agent', ['start', 'a long job', '--wait', '5'], io), 4);
});

test('attach: inside tmux the client switches; outside it attaches; another machine goes over ssh', async () => {
  const where = { window: 'work:@12', pane: '%40' };
  assert.deepEqual(attachPlan(where, { insideTmux: true }).map((s) => s.argv.join(' ')), ['tmux switch-client -t work:@12', 'tmux select-pane -t work:@12.%40']);
  assert.deepEqual(attachPlan(where, {}).map((s) => s.argv.join(' ')), ['tmux select-pane -t work:@12.%40', 'tmux attach-session -t work:@12']);
  assert.deepEqual(attachPlan(where, { remote: 'box-a' }).map((s) => s.argv.join(' ')), ['ssh -t box-a tmux attach-session -t work:@12']);
  const io = fake({ 'agents.attach': { ok: true, ...where, routedTo: { host: 'box-a' } } }, { env: { TMUX: '/tmp/x,1,0' } });
  assert.equal(await agentCli('agent', ['jump', 'reviewer'], io), 0);
  assert.deepEqual(io.execs.map((e) => e[0][0]), ['ssh'], 'the board found it on another machine');
});

test('tmux status: a few characters from the daemon only, and nothing at all when there is no daemon', async () => {
  assert.equal(statusSegment({ counts: { blocked: 2, error: 0, done: 1, working: 5, idle: 12 } }), '◉2 ✓1 ●5');
  assert.equal(statusSegment({ counts: { blocked: 1 } }, { long: true }), '◉ 1 needs you');
  assert.equal(statusSegment({ counts: { idle: 3 } }), '');
  let io = fake({ 'agents.list': { counts: { working: 3 } } });
  assert.equal(await agentCli('tmux', ['status'], io), 0);
  assert.deepEqual([io.text, io.calls[0][2].daemonOnly], ['●3\n', true]);
  io = fake({ 'agents.list': new Error('no daemon') });
  assert.equal(await agentCli('tmux', ['status'], io), 0);
  assert.equal(io.text, '\n', 'a status line never shows an error');
  io = fake();
  await agentCli('tmux', ['install', '--print'], io);
  assert.match(io.text, /status-right.*drover tmux status.*bind-key A run-shell -b 'drover tmux menu'.*bind-key a display-popup/s);
});

test('tmux menu: the agents that want you, most urgent first, each a jump to its own window', async () => {
  const rows = [
    { id: '1', name: 'reviewer', host: 'local', state: 'blocked', tmux: 'work:@12.%40', ask: { text: 'Allow the deploy to #staging?' } },
    { id: '2', name: "it's-done", host: 'box-a', state: 'done', tmux: 'api:@3', headline: 'All 12 tests pass.' },
    { id: '3', name: 'batch', host: 'local', state: 'working', headline: 'Bash: npm test' },
    { id: '4', name: 'quiet', host: 'local', state: 'idle', tmux: 'work:@9' },
  ];
  const m = tmuxMenu(rows);
  assert.deepEqual(m.slice(0, 2), ['display-menu', '-T']);
  assert.match(m[2], /Drover: 1 needs you · 1 done · 1 working · 1 idle/);
  const items = m.slice(7);
  assert.deepEqual(items, [
    '◉ reviewer  Allow the deploy to ##staging?', '1', "switch-client -t 'work:@12'",
    '',
    "✓ it's-done  @box-a  All 12 tests pass.", '2', `new-window -n 'it'\\''s-done' 'ssh -t box-a tmux attach-session -t '\\''api:@3'\\'''`,
    '',
    '-● batch  Bash: npm test', '3', '',
  ], 'a # is doubled for tmux, a quote survives the shell, a headless agent is listed and cannot be picked, idle ones are left out');
  assert.deepEqual(tmuxMenu([{ id: '4', name: 'quiet', state: 'idle' }]), []);
  assert.equal(tmuxMenu(Array.from({ length: 60 }, (_, i) => ({ id: String(i), name: `a${i}`, state: 'working', tmux: `w:@${i}` }))).filter((x) => x.startsWith('switch-client')).length, 24);
  // The command: inside tmux it hands the menu to tmux; with nothing to show it says so; outside tmux it explains.
  let io = fake({ 'agents.list': { agents: rows } }, { env: { TMUX: '/tmp/x,1,0' } });
  assert.equal(await agentCli('tmux', ['menu'], io), 0);
  assert.deepEqual([io.execs[0][0][0], io.execs[0][0][1], io.calls[0][2].daemonOnly], ['tmux', 'display-menu', true]);
  io = fake({ 'agents.list': { agents: [] } }, { env: { TMUX: '/tmp/x,1,0' } });
  await agentCli('tmux', ['menu'], io);
  assert.deepEqual(io.execs[0][0].slice(0, 2), ['tmux', 'display-message']);
  assert.equal(await agentCli('tmux', ['menu'], fake({}, { env: {} })), 1);
});

test('report and release write the report file themselves: a hook needs no daemon', async () => {
  process.env.DROVER_STATE = path.join(tmp, 'state');
  const reports = await import('../core/agent-reports.js');
  let io = fake({}, { env: { TMUX_PANE: '%9' } });
  assert.equal(await agentCli('agent', ['report', '--state', 'blocked', '--message', 'Bash', '--agent', 'codex', '{"type":"agent-turn-complete"}'], io), 0, 'a trailing argument (a notify payload) is ignored');
  assert.equal(io.calls.length, 0);
  assert.deepEqual(await reports.readReports().then((r) => [r.byPane.get('%9').state, r.byPane.get('%9').agent, r.byPane.get('%9').source]), ['blocked', 'codex', 'cli']);
  assert.equal(await agentCli('agent', ['report', '--session', 'abc-123', '--state', 'idle'], fake({}, { env: { TMUX_PANE: '%9' } })), 0);
  assert.equal((await reports.readReports()).bySession.get('abc-123').pane, undefined, 'a session named by hand is not tied to this pane');
  assert.equal(await agentCli('agent', ['report'], fake()), 2);
  assert.equal(await agentCli('agent', ['release'], fake({}, { env: { TMUX_PANE: '%9' } })), 0);
  assert.equal((await reports.readReports()).byPane.has('%9'), false);
});

test('integration: Drover\'s hooks go into a Claude Code settings file without touching anything else, and come out again', async () => {
  const mine = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: '~/bin/my-stop-hook.sh' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] }] } };
  const merged = mergeClaudeHooks(mine);
  assert.deepEqual(installedEvents(merged), CLAUDE_EVENTS.map(([e]) => e));
  assert.equal(merged.model, 'opus');
  assert.deepEqual(merged.hooks.Stop[0], mine.hooks.Stop[0], 'what was there stays first');
  assert.equal(merged.hooks.Stop.length, 2);
  assert.equal(merged.hooks.PreToolUse[1].matcher, 'AskUserQuestion|ExitPlanMode', 'only the tools that ask the owner: never every tool call');
  assert.deepEqual(mergeClaudeHooks(merged), merged, 'installing twice changes nothing');
  assert.deepEqual(mergeClaudeHooks(merged, { script: '/somewhere/else/drover-hooks/hooks/report.sh' }).hooks.Stop.length, 2, 'a moved checkout replaces its old entries');
  assert.deepEqual(mergeClaudeHooks(merged, { remove: true }), mine);
  assert.deepEqual(mergeClaudeHooks({}, { remove: true }), {});
  const every = Object.values(claudeHooks().hooks).flat().flatMap((g) => g.hooks);
  assert.equal(every.every((h) => h.type === 'command'), true);
  // The session end waits for its hook (the report goes before the process does), and so does a permission dialog: only
  // a hook Claude Code waits for can answer one (answers by request id). Every other hook holds no turn, 5 s at most.
  const waits = Object.entries(claudeHooks().hooks).filter(([, g]) => g[0].hooks[0].async !== true).map(([e]) => e).sort();
  assert.deepEqual(waits, ['PermissionRequest', 'SessionEnd']);
  assert.equal(claudeHooks().hooks.PermissionRequest[0].hooks[0].timeout, 3600, 'long enough to wait for an answer from any client');
  assert.equal(every.filter((h) => h.timeout !== 5).length, 1, 'every other hook ends within 5 s');
  // The command is the script in this checkout, quoted, and it runs.
  const cmd = claudeHooks().hooks.Stop[0].hooks[0].command;
  assert.equal(cmd, `'${HOOK_SCRIPT}' stop`);
  assert.equal(spawnSync('sh', ['-c', cmd], { input: '{}', env: { PATH: process.env.PATH, HOME: tmp, DROVER_STATE: path.join(tmp, 'hook-state'), DROVER_HOOKS_TMUX: '0' } }).status, 0);
  // On disk: a dated copy of the file as it was, then the merged file; status; uninstall restores the content.
  const file = path.join(tmp, 'settings.json');
  await writeFile(file, JSON.stringify(mine, null, 2));
  const io = fake();
  assert.equal(await agentCli('integration', ['install', 'claude', '--settings', file], io), 0);
  assert.match(io.text, /installed Drover's hooks in .*settings\.json\nthe file as it was: .*settings\.json\.bak-drover-\d{8}T\d{6}/);
  assert.equal((await readdir(tmp)).filter((n) => n.startsWith('settings.json.bak-drover-')).length, 1);
  assert.deepEqual(await claudeStatus({ file }).then((s) => [s.installed, s.missing]), [true, []]);
  assert.equal((await installClaude({ file })).changed, false);
  const st = fake();
  await agentCli('integration', ['status', '--settings', file], st);
  assert.match(st.text, /^claude {3}hooks installed in /);
  await agentCli('integration', ['uninstall', 'claude', '--settings', file], fake());
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), mine);
  // A file that is not plain JSON is left alone, with the way out.
  await writeFile(file, '{ // my comment\n }');
  await assert.rejects(installClaude({ file }), /not plain JSON.*--print/s);
  assert.equal(await readFile(file, 'utf8'), '{ // my comment\n }');
  const pr = fake();
  await agentCli('integration', ['install', 'claude', '--print'], pr);
  assert.equal(Object.keys(JSON.parse(pr.text).hooks).length, CLAUDE_EVENTS.length);
});

test('the help text names every verb the command takes', () => {
  for (const v of ['agents', 'agent start', 'agent send', 'agent answer', 'agent keys', 'agent interrupt', 'agent read', 'agent wait', 'agent get', 'agent attach', 'agent seen', 'agent report', 'agent release', 'integration status', 'tmux status', 'tmux menu', 'tmux install']) assert.match(USAGE, new RegExp(`drover ${v}`), v);
  const bin = fileURLToPath(new URL('../bin/drover', import.meta.url));
  const help = spawnSync(process.execPath, [bin, 'help'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp } });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /drover agent send <agent>/);
});

test('integration answers: answers by request id are off until turned on, per machine, and status says which', async () => {
  const state = path.join(tmp, 'answers-state');
  const env = { DROVER_STATE: state };
  let io = fake({}, { env });
  assert.equal(await agentCli('integration', ['answers'], io), 0);
  assert.match(io.text, /answers by request id: off/);
  io = fake({}, { env });
  assert.equal(await agentCli('integration', ['answers', 'on'], io), 0);
  assert.match(io.text, /answers by request id on on this machine\n/);
  assert.match(io.text, /the dialog stays usable in the pane/);
  const { answersFile, answersOn } = await import('../core/integration.js');
  assert.equal(answersOn(env), true);
  assert.equal((await stat(answersFile(env))).mode & 0o777, 0o600);
  io = fake({}, { env });
  await agentCli('integration', ['answers', 'on'], io);
  assert.match(io.text, /\(it already was\)/);
  io = fake({}, { env });
  await agentCli('integration', ['status'], io);
  assert.match(io.text, /answers  on: a permission dialog is answered by its id/);
  io = fake({}, { env });
  assert.equal(await agentCli('integration', ['answers', 'off'], io), 0);
  assert.equal(answersOn(env), false);
  assert.equal(await agentCli('integration', ['answers', 'maybe'], fake({}, { env })), 2);
});
