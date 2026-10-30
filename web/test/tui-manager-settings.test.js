// The manager composer's settings commands (tui/views/manager.js settings(), ui/manager-commands.js): /model, /effort and
// its aliases /think and /thinking, /settings. Against a stub app that records the daemon calls: each command becomes
// exactly one openclaw.settings* op for the thread the view is on, never a chat message; a refusal is shown as a refusal;
// a line that does not parse never reaches the daemon; Tab completes names and choices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ManagerView, COMMANDS } from '../tui/views/manager.js';
import { parseSettingsCommand, settingsOp, completeSettingsArg, SETTINGS_USAGE } from '../ui/manager-commands.js';

function app(reply = () => ({ configured: true, text: 'DEFAULT   fake/manager at max effort\nEFFECTIVE fake/manager at max effort in the main conversation\nOVERRIDE  none: this conversation inherits the defaults', catalog: [{ ref: 'fake/manager' }, { ref: 'amazon-bedrock-mantle/openai.gpt-6-luna' }], effective: { efforts: ['low', 'medium', 'high', 'max'] }, changed: ['model'] })) {
  const calls = [];
  const a = {
    board: { strips: [], hosts: [], totals: {}, manager: { up: true } }, frontHost: 'fakehost', popup: null, caps: {}, opts: {},
    toast() {}, invalidate() {}, history: () => [], saveHistory() {}, go() {}, help() {},
    client: { call: async (op, args) => { calls.push({ op, args }); return reply(op, args); } },
  };
  return { a, calls };
}
const texts = (m) => m.convo.turns.filter((t) => t.role === 'system').map((t) => t.text);
const last = (m) => texts(m).at(-1);
const typeLine = (m, s) => { m.composer.set(s); const ev = { id: 'tab' }; return m.key(ev); };
const ch = (c) => ({ id: c, ch: c, name: c });

test('/model with no name shows DEFAULT and EFFECTIVE for this thread; nothing is sent to the manager', async () => {
  const { a, calls } = app(); const m = new ManagerView(a, { thread: 'popup' });
  await m.submit('/model');
  assert.deepEqual(calls, [{ op: 'openclaw.settings', args: { thread: 'popup' } }]);
  assert.match(last(m), /DEFAULT   fake\/manager at max effort\nEFFECTIVE .*\nOVERRIDE  none/);
  assert.ok(!calls.some((c) => c.op === 'sessions.message'), 'a slash command is never chat text');
});

test('/model <name> and /effort <level> change this conversation only: one set op carrying the thread', async () => {
  const { a, calls } = app(); const m = new ManagerView(a, { thread: 'popup' });
  await m.submit('/model luna');
  await m.submit('/effort high');
  await m.submit('/think max');
  await m.submit('/thinking medium');
  await m.submit('/think:low');
  assert.deepEqual(calls.map((c) => [c.op, c.args]), [
    ['openclaw.settings.set', { scope: 'session', model: 'luna', thread: 'popup' }],
    ['openclaw.settings.set', { scope: 'session', effort: 'high', thread: 'popup' }],
    ['openclaw.settings.set', { scope: 'session', effort: 'max', thread: 'popup' }],
    ['openclaw.settings.set', { scope: 'session', effort: 'medium', thread: 'popup' }],
    ['openclaw.settings.set', { scope: 'session', effort: 'low', thread: 'popup' }],
  ]);
  assert.match(last(m), /^model is now set for this conversation only/);
});

test('the thread follows /thread: a change after switching names the new thread, main stays untouched', async () => {
  const { a, calls } = app(); const m = new ManagerView(a);
  a.client.call = async (op, args) => { calls.push({ op, args }); return op === 'sessions.transcript' ? { turns: [] } : { configured: true, text: 'ok', changed: ['effort'], catalog: [], effective: { efforts: [] } }; };
  await m.submit('/effort low');
  await m.command('/thread side');
  await m.submit('/effort high');
  const sets = calls.filter((c) => c.op === 'openclaw.settings.set');
  assert.deepEqual(sets.map((c) => [c.args.thread, c.args.effort]), [['main', 'low'], ['side', 'high']]);
});

test('default and reset clear the override; a host the manager is on is passed along', async () => {
  const { a, calls } = app(); a.board.manager = { up: true, host: 'box-b' }; const m = new ManagerView(a);
  await m.submit('/model default'); await m.submit('/effort reset'); await m.submit('/settings reset'); await m.submit('/settings reset model');
  assert.deepEqual(calls.map((c) => [c.op, c.args]), [
    ['openclaw.settings.set', { scope: 'session', model: 'default', thread: 'main', host: 'box-b' }],
    ['openclaw.settings.set', { scope: 'session', effort: 'default', thread: 'main', host: 'box-b' }],
    ['openclaw.settings.reset', { scope: 'session', what: 'all', thread: 'main', host: 'box-b' }],
    ['openclaw.settings.reset', { scope: 'session', what: 'model', thread: 'main', host: 'box-b' }],
  ]);
  assert.match(texts(m).at(-1), /override cleared for this conversation/);
});

test('/settings default ...: the manager\'s defaults, through the same ops with scope default', async () => {
  const { a, calls } = app(); const m = new ManagerView(a);
  await m.submit('/settings default model luna'); await m.submit('/settings default effort high'); await m.submit('/settings default reset effort'); await m.submit('/settings default');
  assert.deepEqual(calls.map((c) => [c.op, c.args]), [
    ['openclaw.settings.set', { scope: 'default', model: 'luna', thread: 'main' }],
    ['openclaw.settings.set', { scope: 'default', effort: 'high', thread: 'main' }],
    ['openclaw.settings.reset', { scope: 'default', what: 'effort', thread: 'main' }],
    ['openclaw.settings', { thread: 'main' }],
  ]);
  assert.match(texts(m)[0], /^default changed: saved, and applied to the live config/);
});

test('a refusal is shown as an error and no success line is made up', async () => {
  const { a } = app(() => { throw new Error('openclaw.settings.set: amazon-bedrock-mantle/openai.gpt-6-luna does not take effort max; it takes low, medium, high'); });
  const m = new ManagerView(a);
  await m.submit('/effort max');
  const turn = m.convo.turns.filter((t) => t.role === 'system').at(-1);
  assert.match(turn.text, /^\/effort: .*does not take effort max; it takes low, medium, high/);
  assert.equal(m.convo.chatTurns().at(-1).style, 'err');
  assert.ok(!texts(m).some((t) => /is now set/.test(t)));
  // A daemon that predates the ops says so.
  const old = app(() => { throw Object.assign(new Error('unknown op openclaw.settings'), { unknownOp: true }); });
  const m2 = new ManagerView(old.a); await m2.submit('/model');
  assert.match(last(m2), /this daemon predates model and effort settings/);
});

test('input that does not parse never reaches the daemon', async () => {
  const { a, calls } = app(); const m = new ManagerView(a);
  await m.submit('/settings bogus'); await m.submit('/settings default model'); await m.submit('/settings default wat x'); await m.submit(`/model ${'x'.repeat(300)}`);
  assert.deepEqual(calls, []);
  assert.deepEqual(texts(m).map((t) => t.slice(0, 30)), ['/settings takes default, reset', '/settings default model needs ', '/settings default takes model ', 'that is too long for a model; ']);
  await m.submit('/model help');
  assert.equal(last(m), SETTINGS_USAGE);
});

test('shell-looking and quoting characters in a name travel as plain text to the op', async () => {
  const { a, calls } = app(); const m = new ManagerView(a);
  await m.submit('/model x; rm -rf / $(id) `id`');
  assert.equal(calls[0].args.model, 'x; rm -rf / $(id) `id`', 'the daemon refuses it (core/manager-settings.js resolveModel); the TUI neither runs nor rewrites it');
});

test('Tab completes the command, then the model and effort choices from the last answer', async () => {
  const { a, calls } = app(); const m = new ManagerView(a);
  m.composer.set('/mo'); m.key({ id: 'tab' });
  assert.equal(m.composer.value, '/model ');
  m.composer.set('/sett'); m.key({ id: 'tab' });
  assert.equal(m.composer.value, '/settings ');
  // No choices yet: the first Tab asks the daemon (and does nothing else), the next completes.
  m.composer.set('/model lu'); m.key({ id: 'tab' });
  assert.equal(m.composer.value, '/model lu');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls.at(-1), { op: 'openclaw.settings', args: { thread: 'main' } });
  m.key({ id: 'tab' });
  assert.equal(m.composer.value, '/model amazon-bedrock-mantle/openai.gpt-6-luna ');
  m.composer.set('/effort h'); m.key({ id: 'tab' });
  assert.equal(m.composer.value, '/effort high ');
  m.composer.set('/effort '); m.key({ id: 'tab' });
  assert.match(last(m), /^5 choices: default, low, medium, high, max$/);
  m.composer.set('/settings default m'); m.key({ id: 'tab' });
  assert.equal(m.composer.value, '/settings default model ');
});

test('the commands are in the help list, and the parser has one meaning for each spelling', () => {
  assert.deepEqual(COMMANDS.map(([c]) => c).filter((c) => /^\/(model|effort|settings)$/.test(c)), ['/model', '/effort', '/settings']);
  assert.deepEqual(parseSettingsCommand('/thinking high'), parseSettingsCommand('/effort high'));
  assert.deepEqual(parseSettingsCommand('/think:high'), parseSettingsCommand('/effort high'));
  assert.equal(parseSettingsCommand('/modelfoo'), null);
  assert.equal(parseSettingsCommand('model luna'), null);
  assert.deepEqual(settingsOp({ kind: 'help' }), null);
  assert.deepEqual(completeSettingsArg('/model ', { models: ['a/b'] }).matches, ['default', 'a/b']);
});
