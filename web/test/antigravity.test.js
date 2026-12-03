// The Antigravity engine (core/antigravity.js): agy's tmux argv, finding the binary, and launch() refusing what it
// cannot run (headless, a host with no agy, an effort agy does not take) before anything starts. A fake agy on a
// scratch PATH stands in, and the trust step writes to a scratch HOME; no tmux server, Google login or settings
// file of the user is touched.
// Run: node --test test/antigravity.test.js
import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = realpathSync(await mkdtemp(path.join(tmpdir(), 'droveragy-')));
process.env.DROVER_PROFILES = path.join(dir, 'profiles.json');
process.env.DROVER_STATE = path.join(dir, 'state');
process.env.DROVER_DOTFILES = path.join(dir, 'dotfiles');
process.env.DROVER_EVENTS = path.join(dir, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.DROVER_CACHE = path.join(dir, 'cache');
process.env.DROVER_HOST = 'testbox';
delete process.env.DROVER_AGY_BIN;
delete process.env.DROVER_ANTIGRAVITY_PROFILE;
await mkdir(path.join(dir, 'dotfiles', 'claude'), { recursive: true });
const HOME = path.join(dir, 'home');
const WORK = path.join(dir, 'work');
await mkdir(HOME); await mkdir(WORK);
const BIN = path.join(dir, 'bin');
await mkdir(BIN);
await writeFile(path.join(BIN, 'agy'), '#!/bin/sh\nexit 0\n');
await chmod(path.join(BIN, 'agy'), 0o755);

// A fleet file written before Antigravity existed: it has no antigravity section, so the shipped one is used.
const PROFILES = {
  claude: { models: [], profiles: [{ id: 'claude-skip', label: 's', argv: ['--dangerously-skip-permissions'], env: {}, default: true }] },
  codex: { models: [], profiles: [{ id: 'codex-default', label: 'c', argv: [], env: {}, default: true }] },
  credentials: { pool: [], default: 'auto', appliesTo: ['claude'] },
};
const writeProfiles = (p) => writeFile(process.env.DROVER_PROFILES, JSON.stringify(p));

const antigravity = await import('../core/antigravity.js');
const trust = await import('../core/trust.js');
const launchMod = await import('../core/launch.js');
trust._deps.home = () => HOME;
const windows = [];
let agentPath = BIN;
launchMod._deps.newWindow = async (opts) => { windows.push(opts); return { target: `agents:@${windows.length}` }; };
launchMod._deps.agentPath = async () => agentPath;
const realTrust = launchMod._deps.trustFolder;
launchMod._deps.trustFolder = async (engine, d, o) => { assert.equal(engine, 'antigravity'); return realTrust(engine, d, o); };
launchMod._deps.onboardClaude = async () => { throw new Error('not a Claude launch'); };
launchMod._deps.answerClaudeApiKey = async () => { throw new Error('not a Claude launch'); };
const lastEvent = async () => (existsSync(process.env.DROVER_EVENTS) ? JSON.parse((await readFile(process.env.DROVER_EVENTS, 'utf8')).trim().split('\n').at(-1)) : null);
const SETTINGS = path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json');

after(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => { windows.length = 0; agentPath = BIN; delete process.env.DROVER_AGY_BIN; await writeProfiles(PROFILES); await rm(SETTINGS, { force: true }); });

describe('antigravity.interactiveArgv', () => {
  test('profile argv, then model, effort and the prompt as --flag=value, so a prompt that starts with a dash stays a prompt', () => {
    assert.deepEqual(antigravity.interactiveArgv({ argv: ['--mode=plan'] }, { model: 'gemini-4-neon-high', effort: 'low', prompt: '--do it' }),
      ['agy', '--mode=plan', '--model=gemini-4-neon-high', '--effort=low', '--prompt-interactive=--do it']);
    assert.deepEqual(antigravity.interactiveArgv({ argv: [] }, {}), ['agy']);
  });
  test('resume continues a conversation and drops the prompt', () => {
    assert.deepEqual(antigravity.interactiveArgv({ argv: [] }, { resume: 'c1', prompt: 'ignored' }), ['agy', '--conversation=c1']);
  });
  test('DROVER_AGY_BIN names the binary; findBin looks on the given PATH, and an absolute bin must exist', () => {
    assert.equal(antigravity.agyBin({ DROVER_AGY_BIN: '/opt/a/agy' }), '/opt/a/agy');
    assert.equal(antigravity.interactiveArgv({ argv: [] }, { env: { DROVER_AGY_BIN: '/opt/a/agy' } })[0], '/opt/a/agy');
    assert.equal(antigravity.findBin(`/nonexistent${path.delimiter}${BIN}`, {}), path.join(BIN, 'agy'));
    assert.equal(antigravity.findBin('/nonexistent', {}), null);
    assert.equal(antigravity.findBin('', { DROVER_AGY_BIN: path.join(BIN, 'agy') }), path.join(BIN, 'agy'));
    assert.equal(antigravity.findBin('', { DROVER_AGY_BIN: path.join(BIN, 'nope') }), null);
  });
});

describe('launch() with engine antigravity', () => {
  test('the shipped antigravity profiles fill in for a fleet file that has none; antigravity-default is the default', async () => {
    const all = await launchMod.loadProfiles();
    assert.deepEqual(all.antigravity.profiles.map((p) => p.id), ['antigravity-default', 'antigravity-plan', 'antigravity-yolo']);
    assert.equal((await launchMod.resolveProfile('antigravity')).id, 'antigravity-default');
    assert.deepEqual((await launchMod.resolveProfile('antigravity', 'antigravity-yolo')).argv, ['--dangerously-skip-permissions']);
  });

  test('tmux: the window runs agy in cwd with the prompt; cwd is trusted in agy\'s settings first; no pool credential', async () => {
    const r = await launchMod.launch({ engine: 'antigravity', mode: 'tmux', profile: 'antigravity-yolo', cwd: WORK, prompt: 'Read brief.md', name: 'impl-a', effort: 'high', credential: 'none' }, { actor: 't' });
    const want = ['agy', '--dangerously-skip-permissions', '--effort=high', '--prompt-interactive=Read brief.md'];
    assert.deepEqual(windows[0].argv, want);
    assert.equal(windows[0].cwd, WORK);
    assert.equal(r.ok, true);
    assert.equal(r.credential, null);
    assert.deepEqual(r.trust, { engine: 'antigravity', key: WORK, file: '~/.gemini/antigravity-cli/settings.json', changed: true });
    assert.deepEqual(JSON.parse(await readFile(SETTINGS, 'utf8')).trustedWorkspaces, [WORK]);
    const ev = await lastEvent();
    assert.equal(ev.engine, 'antigravity'); assert.equal(ev.profile, 'antigravity-yolo'); assert.deepEqual(ev.argv, want);
  });

  test('trust: false writes nothing', async () => {
    const r = await launchMod.launch({ engine: 'antigravity', mode: 'tmux', cwd: WORK, prompt: 'p', name: 'a2', trust: false }, { actor: 't' });
    assert.ok(!('trust' in r));
    assert.equal(existsSync(SETTINGS), false);
  });

  test('refused before anything starts: headless mode, no agy on the PATH, an effort agy does not take', async () => {
    await assert.rejects(launchMod.launch({ engine: 'antigravity', mode: 'headless', cwd: WORK, prompt: 'p' }), /tmux window only/);
    agentPath = '/nonexistent';
    await assert.rejects(launchMod.launch({ engine: 'antigravity', mode: 'tmux', cwd: WORK, prompt: 'p', name: 'a3' }), /agy is not on this host's PATH/);
    agentPath = BIN;
    await assert.rejects(launchMod.launch({ engine: 'antigravity', mode: 'tmux', cwd: WORK, prompt: 'p', name: 'a4', effort: 'ultra' }), /not valid for antigravity/);
    assert.equal(windows.length, 0, 'no window opened');
  });
});
