// The budget launch profile (core/budget.js, core/launch.js planBudget): a launch on a profile with a `budget` class
// asks agent-budget which route has room and launches as the pick says. A fake agent-budget executable answers from
// a scratch file, and records its argv, so the pick -> launch translation is tested with no real subscription, usage
// probe, tmux server or credential. Profiles, state, events and dotfiles point at scratch files through env.
// Run: node --test test/launch-budget.test.js
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(tmpdir(), 'droverbudget-'));
process.env.DROVER_PROFILES = path.join(dir, 'profiles.json');
process.env.DROVER_STATE = path.join(dir, 'state');
process.env.DROVER_DOTFILES = path.join(dir, 'dotfiles');
process.env.DROVER_EVENTS = path.join(dir, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.DROVER_CACHE = path.join(dir, 'cache');
process.env.DROVER_HOST = 'testbox';
process.env.DROVER_TEST_BEARER = 'x-fake-bearer-value-000001';
delete process.env.DROVER_CLAUDE_PROFILE;
delete process.env.DROVER_CODEX_PROFILE;
delete process.env.DROVER_CURSOR_PROFILE;
await mkdir(path.join(dir, 'dotfiles', 'claude'), { recursive: true });
const BIN = path.join(dir, 'bin');
await mkdir(BIN);
await writeFile(path.join(BIN, 'cursor-agent'), '#!/bin/sh\nexit 0\n');
await chmod(path.join(BIN, 'cursor-agent'), 0o755);
await writeFile(path.join(BIN, 'agy'), '#!/bin/sh\nexit 0\n');
await chmod(path.join(BIN, 'agy'), 0o755);

// The fake agent-budget: appends its argv to ARGV_FILE, then replies as ANSWER_FILE says ({ exit, stdout, stderr, sleep }).
const ANSWER = path.join(dir, 'answer.json');
const ARGV_FILE = path.join(dir, 'argv.jsonl');
const FAKE = path.join(dir, 'agent-budget');
await writeFile(FAKE, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(ARGV_FILE)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const a = JSON.parse(fs.readFileSync(${JSON.stringify(ANSWER)}, 'utf8'));
const done = () => { if (a.stdout !== undefined) process.stdout.write(typeof a.stdout === 'string' ? a.stdout : JSON.stringify(a.stdout)); if (a.stderr) process.stderr.write(a.stderr); process.exit(a.exit ?? 0); };
if (a.sleep) setTimeout(done, a.sleep); else done();
`);
await chmod(FAKE, 0o755);
const answer = (a) => writeFile(ANSWER, JSON.stringify(a));
const asked = async () => (existsSync(ARGV_FILE) ? (await readFile(ARGV_FILE, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const PROFILES = {
  claude: {
    models: [{ id: 'opus', label: 'Opus' }],
    profiles: [
      { id: 'claude-budget', label: 'b', argv: [], env: {}, budget: 'important', fallbackProfile: 'claude-bedrock', default: true },
      { id: 'claude-bedrock', label: 'fallback', argv: ['--dangerously-skip-permissions'], env: {}, route: 'commercial' },
      { id: 'claude-sub', label: 'Max', argv: ['--settings', '/s/max.json'], env: {}, route: 'subscription' },
      { id: 'claude-yub', label: 'Mantle', argv: ['--settings', '/s/mantle.json'], env: {}, route: 'commercial' },
      { id: 'claude-nofb', label: 'no fallback', argv: [], env: {}, budget: 'important' },
    ],
  },
  codex: { models: [], profiles: [{ id: 'codex-bedrock', label: 'cb', argv: ['-p', 'bedrock'], env: {}, default: true }, { id: 'codex-default', label: 'cd', argv: [], env: {} }] },
  cursor: { models: [], profiles: [{ id: 'cursor-default', label: 'c', argv: [], env: {}, default: true }, { id: 'cursor-yolo', label: 'cy', argv: ['--force'], env: {} }] },
  antigravity: { models: [], profiles: [{ id: 'antigravity-default', label: 'a', argv: [], env: {}, default: true }, { id: 'antigravity-yolo', label: 'ay', argv: ['--dangerously-skip-permissions'], env: {} }] },
  credentials: { pool: [{ id: 'main', label: 'Bedrock', route: 'commercial', env: { AWS_BEARER_TOKEN_BEDROCK: '$DROVER_TEST_BEARER' }, weight: 1, maxConcurrent: 50 }], default: 'auto', appliesTo: ['claude'] },
};
const writeProfiles = (p) => writeFile(process.env.DROVER_PROFILES, JSON.stringify(p));

const launchMod = await import('../core/launch.js');
const budget = await import('../core/budget.js');
const windows = [];
const started = [];
// No real claude runs for a headless launch: a stand-in that takes the prompt and exits when stopped.
class FakeHeadless {
  constructor(opts) { this.opts = opts; this.sessionId = opts.resume ?? 'sess-1'; this.argv = ['-p', '--fake']; this.sent = []; }
  send(text) { this.sent.push(text); }
  stop() { setTimeout(() => this.opts.onExit(0, null), 5).unref(); }
}
launchMod._deps.HeadlessClaude = FakeHeadless;
launchMod._deps.newWindow = async (opts) => { windows.push(opts); return { target: `agents:@${windows.length}` }; };
launchMod._deps.agentPath = async () => `${BIN}:${process.env.PATH}`;
launchMod._deps.trustFolder = async () => ({ skipped: 'test' });
launchMod._deps.onboardClaude = async () => ({ changed: false });
launchMod._deps.answerClaudeApiKey = async () => ({ changed: false });
launchMod._deps.startCodexThread = async (o) => { started.push(o); return { threadId: 'th-1' }; };
const lastEvent = async () => JSON.parse((await readFile(process.env.DROVER_EVENTS, 'utf8')).trim().split('\n').at(-1));

after(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  windows.length = 0; started.length = 0;
  await rm(ARGV_FILE, { force: true });
  process.env.DROVER_AGENT_BUDGET_BIN = FAKE;
  delete process.env.DROVER_AGENT_BUDGET_TIMEOUT_MS;
  await writeProfiles(PROFILES);
  await rm(process.env.DROVER_STATE, { recursive: true, force: true });
});

const pickClaudeSub = { route: 'claude-sub', engine: 'claude', profile: 'claude-sub', reason: 'Max has 80% left, resets in 2 h', considered: [] };
const launchArgs = { engine: 'claude', mode: 'tmux', cwd: dir, prompt: 'do it', name: 'job' };

describe('the shipped profiles', () => {
  test('claude-budget is the default Claude profile and names an existing fallback; claude-default stays', async () => {
    const real = JSON.parse(await readFile(new URL('../profiles.json', import.meta.url), 'utf8'));
    const budgeted = real.claude.profiles.filter((p) => p.budget);
    assert.deepEqual(budgeted.map((p) => p.id), ['claude-budget']);
    assert.equal(real.claude.profiles.find((p) => p.default).id, 'claude-budget');
    assert.equal(budgeted[0].budget, 'important');
    const fb = real.claude.profiles.find((p) => p.id === budgeted[0].fallbackProfile);
    assert.ok(fb && !fb.budget, 'fallbackProfile is another Claude profile with no budget');
    assert.ok(real.claude.profiles.some((p) => p.id === 'claude-default'));
  });
});

describe('a Claude pick', () => {
  test('a subscription pick launches Claude on that profile with no pool credential; the check was asked as the contract says', async () => {
    await answer({ stdout: pickClaudeSub });
    const r = await launchMod.launch({ ...launchArgs, model: 'opus', effort: 'high' }, { actor: 't' });
    assert.equal(r.ok, true);
    assert.equal(r.credential, null, 'a subscription launch gets no Bedrock key');
    assert.deepEqual(windows[0].argv.slice(0, 3), ['claude', '--settings', '/s/max.json']);
    assert.ok(!('AWS_BEARER_TOKEN_BEDROCK' in windows[0].env));
    assert.deepEqual(r.budget, { class: 'important', route: 'claude-sub', engine: 'claude', profile: 'claude-sub', reason: pickClaudeSub.reason, credential: 'none' });
    assert.ok(windows[0].argv.includes('opus') && windows[0].argv.includes('high'), 'model and effort stay on a Claude pick');
    assert.deepEqual(await asked(), [['pick', '--class', 'important', '--engines', 'claude,codex,cursor,antigravity', '--repo', dir, '--json']]);
    const ev = await lastEvent();
    assert.equal(ev.profile, 'claude-sub'); assert.deepEqual(ev.budget, r.budget);
    assert.equal(ev.credential, null);
  });

  test('a Mantle pick launches its profile with credential auto, which hands out a pool key on its route', async () => {
    await answer({ stdout: { route: 'claude-mantle', engine: 'claude', profile: 'claude-yub', credential: 'auto', reason: 'subscriptions are spent' } });
    const r = await launchMod.launch(launchArgs, { actor: 't' });
    assert.equal(r.credential, 'main');
    assert.equal(windows[0].env.AWS_BEARER_TOKEN_BEDROCK, process.env.DROVER_TEST_BEARER);
    assert.ok(windows[0].argv.includes('/s/mantle.json'));
    assert.equal(r.budget.route, 'claude-mantle'); assert.equal(r.budget.credential, 'auto');
    assert.ok(!JSON.stringify(await lastEvent()).includes(process.env.DROVER_TEST_BEARER), 'no value in the event');
  });

  test('an explicit credential: auto does not skip the check; a request for a subscription pick overrides the pool', async () => {
    await answer({ stdout: pickClaudeSub });
    const r = await launchMod.launch({ ...launchArgs, credential: 'auto' }, { actor: 't' });
    assert.equal(r.credential, null);
    assert.equal(r.budget.route, 'claude-sub');
    assert.equal((await asked()).length, 1);
  });

  test('headless: the check leaves out Cursor and Antigravity, and a resume or a done text keeps it on Claude', async () => {
    await answer({ stdout: pickClaudeSub });
    await launchMod.launch({ ...launchArgs, mode: 'headless', prompt: undefined, resume: undefined }, { actor: 't' }).then((r) => launchMod.headlessStop(r.headlessId));
    await launchMod.launch({ ...launchArgs, done: 'DONE' }, { actor: 't' });
    const engines = (await asked()).map((a) => a[a.indexOf('--engines') + 1]);
    assert.deepEqual(engines, ['claude,codex', 'claude']);
  });
});

describe('a Codex or Cursor pick switches engine', () => {
  test('Codex: the pick\'s profile on codex, same prompt, cwd, name and mode; model, effort and apiKey are dropped and said so', async () => {
    await answer({ stdout: { route: 'codex-sub', engine: 'codex', profile: 'codex-default', reason: 'Codex has 90% left' } });
    const r = await launchMod.launch({ ...launchArgs, model: 'opus', effort: 'max', apiKey: 'approve', tmuxSession: 'work' }, { actor: 't' });
    assert.equal(r.ok, true);
    assert.equal(windows[0].argv[0], 'codex');
    assert.equal(windows[0].session, 'work'); assert.equal(windows[0].cwd, dir);
    assert.equal(windows[0].argv.at(-1), 'do it');
    assert.ok(!windows[0].argv.some((a) => a === 'opus' || /effort/.test(a)), 'no Claude alias or effort reached codex');
    assert.equal(r.credential, null);
    assert.deepEqual(r.budget.engineSwitched, { from: 'claude', to: 'codex' });
    assert.deepEqual(r.budget.dropped, ['model', 'effort', 'apiKey']);
    assert.match(r.budget.note, /Claude-only/);
    const ev = await lastEvent();
    assert.equal(ev.engine, 'codex'); assert.equal(ev.profile, 'codex-default'); assert.equal(ev.model, null); assert.deepEqual(ev.budget, r.budget);
  });

  test('Codex headless: a thread starts, with no Claude model', async () => {
    await answer({ stdout: { route: 'codex-sub', engine: 'codex', profile: 'codex-default', reason: 'r' } });
    const r = await launchMod.launch({ ...launchArgs, mode: 'headless', model: 'opus' }, { actor: 't' });
    assert.equal(r.threadId, 'th-1'); assert.equal(started[0].model, undefined);
    assert.equal(r.budget.engineSwitched.to, 'codex');
  });

  test('Cursor: cursor-agent in cwd with the pick\'s profile, prompt kept', async () => {
    await answer({ stdout: { route: 'cursor-sub', engine: 'cursor', profile: 'cursor-yolo', reason: 'Cursor has room' } });
    const r = await launchMod.launch({ ...launchArgs, effort: 'high' }, { actor: 't' });
    assert.deepEqual(windows[0].argv.slice(0, 2), ['cursor-agent', '--force']);
    assert.equal(windows[0].argv.at(-1), 'do it');
    assert.deepEqual(r.budget.dropped, ['effort']);
    assert.equal((await lastEvent()).engine, 'cursor');
  });

  test('Antigravity: agy in cwd with the pick\'s profile, prompt kept, effort dropped', async () => {
    await answer({ stdout: { route: 'gemini-sub', engine: 'antigravity', profile: 'antigravity-yolo', reason: 'Google AI has room' } });
    const r = await launchMod.launch({ ...launchArgs, effort: 'high' }, { actor: 't' });
    assert.deepEqual(windows[0].argv, ['agy', '--dangerously-skip-permissions', '--prompt-interactive=do it']);
    assert.deepEqual(r.budget.dropped, ['effort']);
    assert.deepEqual(r.budget.engineSwitched, { from: 'claude', to: 'antigravity' });
    assert.equal(r.credential, null, 'a subscription launch gets no pool key');
    assert.equal((await lastEvent()).engine, 'antigravity');
  });

  test('a launch with no Claude-only fields drops nothing and says nothing about it', async () => {
    await answer({ stdout: { route: 'codex-sub', engine: 'codex', profile: 'codex-default', reason: 'r' } });
    const r = await launchMod.launch(launchArgs, { actor: 't' });
    assert.deepEqual(r.budget.engineSwitched, { from: 'claude', to: 'codex' });
    assert.ok(!('dropped' in r.budget));
  });
});

describe('when nothing fits, and when the check fails', () => {
  test('exit 3 refuses the launch with the reason; nothing starts, nothing is recorded as a launch', async () => {
    await answer({ exit: 3, stdout: { route: null, reason: 'every subscription is spent and Bedrock is not allowed here' } });
    const before = (await readFile(process.env.DROVER_EVENTS, 'utf8')).length;
    await assert.rejects(launchMod.launch(launchArgs, { actor: 't' }), /no route with room: every subscription is spent.*nothing was started/);
    assert.equal(windows.length, 0);
    assert.equal((await readFile(process.env.DROVER_EVENTS, 'utf8')).length, before, 'no launch event');
  });

  for (const [label, setup, why] of [
    ['a missing script', async () => { process.env.DROVER_AGENT_BUDGET_BIN = path.join(dir, 'nope'); }, /not runnable at .*nope \(ENOENT\)/],
    ['a script that errors', async () => answer({ exit: 2, stderr: 'boom: no usage file' }), /exited 2: boom: no usage file/],
    ['output that is not JSON', async () => answer({ stdout: 'hello' }), /printed no JSON answer/],
    ['an answer with no profile', async () => answer({ stdout: { route: 'claude-sub', engine: 'claude' } }), /without a route, engine and profile/],
    ['an engine the launch did not allow', async () => answer({ stdout: { route: 'x', engine: 'hermes', profile: 'p', reason: 'r' } }), /picked engine hermes/],
    ['a profile this host\'s file lacks', async () => answer({ stdout: { route: 'claude-grok', engine: 'claude', profile: 'claude-grok', reason: 'r' } }), /claude-grok, which this host's profiles file has no claude profile for/],
    ['a timeout', async () => { process.env.DROVER_AGENT_BUDGET_TIMEOUT_MS = '150'; await answer({ sleep: 2000, stdout: pickClaudeSub }); }, /did not answer within/],
  ]) {
    test(`${label}: the fallback profile launches, and the result says why`, async () => {
      await answer({ stdout: pickClaudeSub });
      await setup();
      const r = await launchMod.launch(launchArgs, { actor: 't' });
      assert.equal(r.ok, true);
      assert.ok(windows[0].argv.includes('--dangerously-skip-permissions'), 'claude-bedrock ran');
      assert.equal(r.budget.check, 'failed'); assert.equal(r.budget.profile, 'claude-bedrock');
      assert.match(r.budget.reason, /^budget check failed: /); assert.match(r.budget.reason, why);
      assert.equal(r.credential, 'main', 'the fallback is a Bedrock profile: the pool serves it as before');
      assert.equal((await lastEvent()).profile, 'claude-bedrock');
    });
  }

  test('a budget profile with no usable fallbackProfile refuses before the check runs', async () => {
    await answer({ stdout: pickClaudeSub });
    await assert.rejects(launchMod.launch({ ...launchArgs, profile: 'claude-nofb' }), /fallbackProfile must name another Claude profile without a budget/);
    assert.equal((await asked()).length, 0);
  });
});

describe('what the request decides', () => {
  test('an explicit profile bypasses the check: claude-yub still launches Mantle, and the script is never run', async () => {
    await answer({ stdout: pickClaudeSub });
    const r = await launchMod.launch({ ...launchArgs, profile: 'claude-yub' }, { actor: 't' });
    assert.ok(windows[0].argv.includes('/s/mantle.json'));
    assert.equal(r.credential, 'main');
    assert.ok(!('budget' in r));
    assert.equal((await asked()).length, 0);
  });

  test('an explicit credential id or none on the budget profile goes to the fallback profile as asked', async () => {
    await answer({ stdout: pickClaudeSub });
    const r = await launchMod.launch({ ...launchArgs, credential: 'main' }, { actor: 't' });
    assert.equal(r.credential, 'main');
    assert.deepEqual(r.budget, { class: 'important', skipped: 'credential main named in the request', profile: 'claude-bedrock' });
    const n = await launchMod.launch({ ...launchArgs, credential: 'none', name: 'j2' }, { actor: 't' });
    assert.equal(n.credential, null); assert.equal(n.budget.profile, 'claude-bedrock');
    assert.equal((await asked()).length, 0);
  });

  test('naming claude-budget is the same as omitting the profile; a Codex or Cursor engine request is not budgeted', async () => {
    await answer({ stdout: pickClaudeSub });
    const r = await launchMod.launch({ ...launchArgs, profile: 'claude-budget' }, { actor: 't' });
    assert.equal(r.budget.route, 'claude-sub');
    const c = await launchMod.launch({ engine: 'codex', mode: 'tmux', cwd: dir, prompt: 'p', name: 'c1' }, { actor: 't' });
    assert.ok(!('budget' in c));
    assert.equal((await asked()).length, 1);
  });

  test('a host that names its own default (DROVER_CLAUDE_PROFILE) never runs the check', async () => {
    process.env.DROVER_CLAUDE_PROFILE = 'claude-bedrock';
    try {
      await answer({ stdout: pickClaudeSub });
      const r = await launchMod.launch(launchArgs, { actor: 't' });
      assert.ok(!('budget' in r));
      assert.equal((await asked()).length, 0);
    } finally { delete process.env.DROVER_CLAUDE_PROFILE; }
  });
});

describe('core/budget.js', () => {
  test('budgetBin: DROVER_AGENT_BUDGET_BIN (with ~), else the dotfiles script', () => {
    assert.equal(budget.budgetBin({ HOME: '/h', DROVER_AGENT_BUDGET_BIN: '~/bin/ab' }), '/h/bin/ab');
    assert.equal(budget.budgetBin({ HOME: '/h' }), '/h/.dotfiles/scripts/agent-budget');
  });
  test('checkClass accepts a class word only', () => {
    assert.equal(budget.checkClass('p', 'grunt'), 'grunt');
    for (const bad of [1, '', 'Important', 'a b', '--x']) assert.throws(() => budget.checkClass('p', bad), /budget must be a class name/);
  });
  test('exit 3 without JSON is still "nothing fits", never a fallback', async () => {
    await answer({ exit: 3 });
    const r = await budget.runBudget({ cls: 'important', engines: ['claude'], repo: dir });
    assert.equal(r.status, 'none');
  });
});
