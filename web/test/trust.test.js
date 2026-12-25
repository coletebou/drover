// core/trust.js and the launch's trust step: a tmux launch records its folder as trusted in the agent's own config,
// the way accepting the agent's first-run trust dialog would (Claude Code: ~/.claude.json projects[<key>]
// .hasTrustDialogAccepted; Codex: config.toml [projects."<root>"] trust_level), and changes nothing else.
// Everything runs in a temp HOME with fake configs; the git repositories and worktrees are real ones made there.
// Run: node --test test/trust.test.js
import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat, lstat, chmod, utimes, rmdir, rename } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const T = realpathSync(await mkdtemp(path.join(tmpdir(), 'drover-trust-')));   // macOS tmpdir is a symlink: keys are real paths
const HOME = path.join(T, 'home');
await mkdir(path.join(T, 'dotfiles', 'claude'), { recursive: true });
await mkdir(HOME, { recursive: true });
process.env.DROVER_PROFILES = path.join(T, 'profiles.json');
process.env.DROVER_STATE = path.join(T, 'state');
process.env.DROVER_DOTFILES = path.join(T, 'dotfiles');
process.env.DROVER_EVENTS = path.join(T, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.DROVER_CACHE = path.join(T, 'cache');
process.env.DROVER_HOST = 'testbox';
await writeFile(process.env.DROVER_PROFILES, JSON.stringify({
  claude: { models: [], profiles: [{ id: 'claude-skip', label: 'skip permissions', argv: ['--dangerously-skip-permissions'], env: {}, default: true }] },
  codex: { models: [], profiles: [{ id: 'codex-default', label: 'default', argv: [], env: {}, default: true }] },
}));

// No test here may reach the real security, tmux, claude or codex: stand-ins that record the call come first on PATH
// for the whole file (a test that wants one puts its own in front), and the last test checks that none was called.
const GUARD = path.join(T, 'guard'), GUARD_CALLS = path.join(T, 'guard-calls');
await mkdir(GUARD);
for (const cmd of ['security', 'tmux', 'claude', 'codex']) await writeFile(path.join(GUARD, cmd), `#!/bin/sh\necho "${cmd} $*" >> '${GUARD_CALLS}'\nexit 99\n`, { mode: 0o755 });
process.env.PATH = `${GUARD}:${process.env.PATH}`;

const trust = await import('../core/trust.js');
const launchMod = await import('../core/launch.js');
const codex = await import('../core/codex.js');
const logs = [];
trust._deps.home = () => HOME;
trust._deps.log = (m) => logs.push(m);
const NO_ENV = {};   // no CLAUDE_CONFIG_DIR or CODEX_HOME: the files under HOME
const CLAUDE = path.join(HOME, '.claude.json');
const CODEX = path.join(HOME, '.codex', 'config.toml');

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env: GIT_ENV, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const hasGit = spawnSync('git', ['--version']).status === 0;
let n = 0;
const freshDir = async (name = 'work') => { const d = path.join(T, `${name}-${++n}`); await mkdir(d, { recursive: true }); return d; };
async function repoWithWorktree() {
  const repo = await freshDir('repo'), wt = path.join(T, `wt-${n}`);
  git('init', '-q', repo); git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init'); git('-C', repo, 'worktree', 'add', '-q', wt, '-b', `wt-${n}`);
  return { repo, wt };
}
const readJson = async (f) => JSON.parse(await readFile(f, 'utf8'));
const modeOf = async (f) => (await stat(f)).mode & 0o777;

after(async () => { codex.sharedClient().stop(); await rm(T, { recursive: true, force: true }); });   // nothing may keep this process alive

describe('Claude Code: first-run onboarding, ~/.claude.json hasCompletedOnboarding', () => {
  test('the key is added; every other key and the file mode stay; a second call rewrites nothing', async () => {
    const original = { numStartups: 1, projects: { '/x': { hasTrustDialogAccepted: true } }, theme: 'dark' };
    await writeFile(CLAUDE, JSON.stringify(original, null, 2), { mode: 0o640 }); await chmod(CLAUDE, 0o640);
    assert.deepEqual(await trust.onboardClaude({ env: NO_ENV }), { file: '~/.claude.json', changed: true });
    assert.equal(await readFile(CLAUDE, 'utf8'), JSON.stringify({ ...original, hasCompletedOnboarding: true }, null, 2));
    assert.equal(await modeOf(CLAUDE), 0o640);
    assert.ok(!existsSync(`${CLAUDE}.lock`), 'the lock is released');
    const s1 = await stat(CLAUDE);
    assert.deepEqual(await trust.onboardClaude({ env: NO_ENV }), { file: '~/.claude.json', changed: false });
    const s2 = await stat(CLAUDE);
    assert.deepEqual([s2.ino, s2.mtimeMs], [s1.ino, s1.mtimeMs], 'already onboarded: the file is not touched');
  });

  test('a missing file is created 0600 with only the key; one that does not parse, or is not an object, is left byte for byte', async () => {
    await rm(CLAUDE, { force: true });
    assert.equal((await trust.onboardClaude({ env: NO_ENV })).changed, true);
    assert.deepEqual(await readJson(CLAUDE), { hasCompletedOnboarding: true });
    assert.equal(await modeOf(CLAUDE), 0o600);
    for (const text of ['{"projects": ', '[]', 'null']) {
      await writeFile(CLAUDE, text);
      const r = await trust.onboardClaude({ env: NO_ENV });
      assert.match(r.skipped, /does not parse|not a JSON object/, text);
      assert.equal(await readFile(CLAUDE, 'utf8'), text, 'never truncated or rewritten');
    }
  });
});

describe('Claude Code: ~/.claude.json projects[<key>].hasTrustDialogAccepted', () => {
  test('the key is added; every other key, project and the file mode stay; the layout is Claude Code\'s own', async () => {
    const dir = await freshDir();
    const original = { numStartups: 5, oauthAccount: { emailAddress: 'someone@example.com' }, projects: { '/elsewhere': { allowedTools: ['Bash'], hasTrustDialogAccepted: false, lastCost: 1.5 } }, tipsHistory: { a: 1 } };
    await writeFile(CLAUDE, JSON.stringify(original, null, 2), { mode: 0o640 }); await chmod(CLAUDE, 0o640);
    const r = await trust.trustFolder('claude', dir, { env: NO_ENV });
    assert.deepEqual(r, { engine: 'claude', key: dir, file: '~/.claude.json', changed: true });
    const want = { ...original, projects: { ...original.projects, [dir]: { hasTrustDialogAccepted: true } } };
    assert.equal(await readFile(CLAUDE, 'utf8'), JSON.stringify(want, null, 2), 'two-space JSON, no final newline, nothing else changed');
    assert.equal(await modeOf(CLAUDE), 0o640);
    assert.ok(!existsSync(`${CLAUDE}.lock`), 'the lock is released');
  });

  test('an existing entry keeps its other fields; a second launch there rewrites nothing', async () => {
    const dir = await freshDir();
    await writeFile(CLAUDE, JSON.stringify({ projects: { [dir]: { allowedTools: ['Read'], hasTrustDialogAccepted: false, lastSessionId: 's1' } } }, null, 2));
    assert.equal((await trust.trustClaude(dir, { env: NO_ENV })).changed, true);
    assert.deepEqual((await readJson(CLAUDE)).projects[dir], { allowedTools: ['Read'], hasTrustDialogAccepted: true, lastSessionId: 's1' });
    const s1 = await stat(CLAUDE);
    assert.equal((await trust.trustClaude(dir, { env: NO_ENV })).changed, false);
    const s2 = await stat(CLAUDE);
    assert.deepEqual([s2.ino, s2.mtimeMs], [s1.ino, s1.mtimeMs], 'already trusted: the file is not touched');
  });

  test('a file that does not parse, or is not an object, is left byte for byte and logged', async () => {
    const dir = await freshDir();
    for (const text of ['{"projects": {"/x": ', '[]', 'null', '{"projects": []}']) {
      await writeFile(CLAUDE, text);
      logs.length = 0;
      const r = await trust.trustFolder('claude', dir, { env: NO_ENV });
      assert.match(r.skipped, /does not parse|not a JSON object|projects in a shape/, text);
      assert.equal(r.changed, undefined);
      assert.equal(await readFile(CLAUDE, 'utf8'), text, 'never truncated or rewritten');
    }
    await writeFile(CLAUDE, '{"projects": {"/x": ');
    logs.length = 0;
    await trust.trustFolder('claude', dir, { env: NO_ENV });
    assert.ok(logs.some((l) => /does not parse/.test(l)), 'the skip is logged');
  });

  test('a missing file is created 0600; an empty one starts from {} and keeps its mode', async () => {
    const dir = await freshDir();
    await rm(CLAUDE, { force: true });
    assert.equal((await trust.trustClaude(dir, { env: NO_ENV })).changed, true);
    assert.deepEqual(await readJson(CLAUDE), { projects: { [dir]: { hasTrustDialogAccepted: true } } });
    assert.equal(await modeOf(CLAUDE), 0o600, 'Claude Code\'s own mode for a new config');
    await writeFile(CLAUDE, '', { mode: 0o644 }); await chmod(CLAUDE, 0o644);
    await trust.trustClaude(dir, { env: NO_ENV });
    assert.deepEqual(await readJson(CLAUDE), { projects: { [dir]: { hasTrustDialogAccepted: true } } });
    assert.equal(await modeOf(CLAUDE), 0o644);
  });

  test('a symlinked folder is keyed by its real path, and a trailing slash changes nothing', async () => {
    const dir = await freshDir(), link = path.join(T, `link-${n}`);
    await symlink(dir, link);
    assert.equal(trust.claudeKey(`${link}/`), dir);
    await writeFile(CLAUDE, '{}');
    assert.equal((await trust.trustClaude(`${link}/`, { env: NO_ENV })).key, dir);
    assert.deepEqual(Object.keys((await readJson(CLAUDE)).projects), [dir]);
  });

  test('the home folder is never written: Claude Code keeps that answer for one session', async () => {
    await writeFile(CLAUDE, '{}');
    const r = await trust.trustFolder('claude', HOME, { env: NO_ENV });
    assert.match(r.skipped, /the home folder/);
    assert.equal(await readFile(CLAUDE, 'utf8'), '{}');
  });

  test('a missing folder or a relative path is skipped, never thrown', async () => {
    assert.match((await trust.trustFolder('claude', path.join(T, 'nope', 'x'), { env: NO_ENV })).skipped, /ENOENT/);
    assert.deepEqual(await trust.trustFolder('claude', 'relative/dir', { env: NO_ENV }), { engine: 'claude', skipped: 'cwd is not an absolute path' });
  });

  test('CLAUDE_CONFIG_DIR and a legacy .config.json in use decide the file, as in Claude Code', async () => {
    const cfg = await freshDir('cfgdir');
    assert.equal(trust.claudeConfigFile({}, HOME), CLAUDE);
    assert.equal(trust.claudeConfigFile({ CLAUDE_CONFIG_DIR: cfg }, HOME), path.join(cfg, '.claude.json'));
    assert.equal(trust.claudeConfigFile({ CLAUDE_CONFIG_DIR: 'relative' }, HOME), CLAUDE, 'a relative CLAUDE_CONFIG_DIR is not used');
    await writeFile(path.join(cfg, '.config.json'), '{"numStartups": 1}');
    assert.equal(trust.claudeConfigFile({ CLAUDE_CONFIG_DIR: cfg }, HOME), path.join(cfg, '.config.json'), 'a non-empty legacy file is the one in use');
    const dir = await freshDir();
    await trust.trustClaude(dir, { env: { CLAUDE_CONFIG_DIR: cfg } });
    assert.deepEqual(await readJson(path.join(cfg, '.config.json')), { numStartups: 1, projects: { [dir]: { hasTrustDialogAccepted: true } } });
  });
});

describe('Claude Code\'s config lock (<file>.lock, proper-lockfile)', () => {
  test('a held lock is waited for, then taken and released', async () => {
    const dir = await freshDir();
    await writeFile(CLAUDE, '{}');
    await mkdir(`${CLAUDE}.lock`);
    const t0 = Date.now();
    setTimeout(() => rmdir(`${CLAUDE}.lock`), 200);
    assert.equal((await trust.trustClaude(dir, { env: NO_ENV })).changed, true);
    assert.ok(Date.now() - t0 >= 180, 'waited for the holder');
    assert.ok(!existsSync(`${CLAUDE}.lock`));
  });

  test('an abandoned lock (no refresh for 10 s) is taken, as Claude Code takes it', async () => {
    const dir = await freshDir();
    await writeFile(CLAUDE, '{}');
    await mkdir(`${CLAUDE}.lock`);
    const old = new Date(Date.now() - 20_000);
    await utimes(`${CLAUDE}.lock`, old, old);
    assert.equal((await trust.trustClaude(dir, { env: NO_ENV })).changed, true);
    assert.ok(!existsSync(`${CLAUDE}.lock`));
  });

  test('a lock held past lockWaitMs: nothing is written, the holder\'s lock stays, the launch is told', async () => {
    const dir = await freshDir(), wait = trust._deps.lockWaitMs;
    await writeFile(CLAUDE, '{}');
    await mkdir(`${CLAUDE}.lock`);
    trust._deps.lockWaitMs = 150;
    try {
      const r = await trust.trustFolder('claude', dir, { env: NO_ENV });
      assert.match(r.skipped, /held by another process/);
      assert.equal(await readFile(CLAUDE, 'utf8'), '{}');
      assert.ok(existsSync(`${CLAUDE}.lock`), 'a live holder\'s lock is not ours to remove');
    } finally { trust._deps.lockWaitMs = wait; await rmdir(`${CLAUDE}.lock`); }
  });
});

describe('a symlinked config: one identity for its lock, its read and its write', () => {
  const target = path.join(HOME, 'dotfiles-claude.json');
  after(async () => { await rm(CLAUDE, { force: true }); await rm(target, { force: true }); });

  test('Claude Code\'s lock on the path it uses and the target\'s lock are both held; the write lands in the target and the link stays', async () => {
    const dir = await freshDir();
    await rm(CLAUDE, { force: true });
    await writeFile(target, '{"numStartups": 3}', { mode: 0o600 });
    await symlink(target, CLAUDE);
    // Claude Code locks <the path it uses>.lock (it passes that lockfilePath to proper-lockfile); another path to the
    // same file is serialized by the target's lock. Either one held makes the step wait for it.
    for (const held of [`${CLAUDE}.lock`, `${target}.lock`]) {
      await writeFile(target, '{"numStartups": 3}');
      await mkdir(held);
      const t0 = Date.now();
      setTimeout(() => rmdir(held), 200);
      assert.equal((await trust.trustClaude(dir, { env: NO_ENV })).changed, true, held);
      assert.ok(Date.now() - t0 >= 180, `waited for ${path.basename(held)}`);
    }
    assert.ok((await lstat(CLAUDE)).isSymbolicLink(), 'still a link');
    assert.deepEqual(await readJson(target), { numStartups: 3, projects: { [dir]: { hasTrustDialogAccepted: true } } });
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(HOME).filter((f) => /lock$|\.tmp$/.test(f)), [], 'every lock released, no temp file left');
  });

  test('two config paths to one file (two CLAUDE_CONFIG_DIRs) queue on the target, so concurrent launches keep every key', async () => {
    const a = await freshDir('cfg-a'), b = await freshDir('cfg-b');
    await writeFile(target, '{}', { mode: 0o600 });
    await symlink(target, path.join(a, '.claude.json')); await symlink(target, path.join(b, '.claude.json'));
    const dirs = [];
    for (let i = 0; i < 6; i++) dirs.push(await freshDir());
    await Promise.all(dirs.map((d, i) => trust.trustClaude(d, { env: { CLAUDE_CONFIG_DIR: i % 2 ? a : b } })));
    assert.deepEqual(Object.keys((await readJson(target)).projects).sort(), [...dirs].sort());
  });

  test('a plain config under a symlinked folder (a CLAUDE_CONFIG_DIR linked into dotfiles) takes one lock: quick, never busy', async () => {
    const realDir = await freshDir('dotfiles-claude'), linkDir = path.join(T, `claude-config-${n}`);
    await symlink(realDir, linkDir);
    const config = path.join(realDir, '.claude.json'), env = { CLAUDE_CONFIG_DIR: linkDir };
    await writeFile(config, '{}', { mode: 0o600 });
    const dir = await freshDir(), t0 = Date.now();
    const r = await trust.trustFolder('claude', dir, { env });
    assert.equal(r.changed, true, JSON.stringify(r));
    assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms: the lock's two spellings are one directory, taken once`);
    assert.deepEqual((await readJson(config)).projects, { [dir]: { hasTrustDialogAccepted: true } });
    // It is the lock Claude Code takes through that folder: held by its link spelling, the step waits for it.
    await mkdir(path.join(linkDir, '.claude.json.lock'));
    setTimeout(() => rmdir(path.join(realDir, '.claude.json.lock')), 200);
    const t1 = Date.now();
    assert.equal((await trust.trustClaude(await freshDir(), { env })).changed, true);
    assert.ok(Date.now() - t1 >= 180, 'waited for Claude Code\'s lock');
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(realDir).filter((f) => /lock$|\.tmp$/.test(f)), [], 'released, no temp file left');
  });

  test('a symlinked config under a symlinked folder: Claude Code\'s lock and the target\'s are two directories, both held', async () => {
    const realDir = await freshDir('dotfiles-claude'), linkDir = path.join(T, `claude-config-${n}`);
    await symlink(realDir, linkDir);
    const targetFile = path.join(await freshDir('elsewhere'), 'claude.json'), env = { CLAUDE_CONFIG_DIR: linkDir };
    await writeFile(targetFile, '{}', { mode: 0o600 });
    await symlink(targetFile, path.join(realDir, '.claude.json'));
    for (const held of [path.join(linkDir, '.claude.json.lock'), `${targetFile}.lock`]) {
      await mkdir(held);
      setTimeout(() => rmdir(held), 200);
      const t0 = Date.now();
      assert.equal((await trust.trustClaude(await freshDir(), { env })).changed, true, held);
      assert.ok(Date.now() - t0 >= 180, `waited for ${held}`);
    }
    const t1 = Date.now();
    assert.equal((await trust.trustClaude(await freshDir(), { env })).changed, true);
    assert.ok(Date.now() - t1 < 1000, 'with nobody holding them, each is taken once and nothing reports busy');
    assert.ok((await lstat(path.join(realDir, '.claude.json'))).isSymbolicLink(), 'still a link');
    assert.equal(Object.keys((await readJson(targetFile)).projects).length, 3, 'every write landed in the target');
  });

  test('a link to a missing file is left as it is, not replaced by a file', async () => {
    await rm(CLAUDE, { force: true });
    await symlink(path.join(HOME, 'nowhere.json'), CLAUDE);
    const r = await trust.trustFolder('claude', await freshDir(), { env: NO_ENV });
    assert.match(r.skipped, /a link to a missing file; left as it is/);
    assert.ok((await lstat(CLAUDE)).isSymbolicLink()); assert.ok(!existsSync(path.join(HOME, 'nowhere.json')));
    await rm(CLAUDE, { force: true });
  });
});

describe('git: the canonical root', { skip: hasGit ? false : 'git is not installed here' }, () => {
  test('a subfolder of a checkout is keyed by the checkout; a linked worktree by its main checkout', async () => {
    const { repo, wt } = await repoWithWorktree();
    await mkdir(path.join(repo, 'sub', 'deep'), { recursive: true });
    await mkdir(path.join(wt, 'pkg'), { recursive: true });
    assert.equal(trust.claudeKey(path.join(repo, 'sub', 'deep')), repo);
    assert.equal(trust.claudeKey(wt), repo, 'accepting in a worktree trusts the repository, so writing the main checkout is what the dialog does');
    assert.equal(trust.claudeKey(path.join(wt, 'pkg')), repo);
    assert.deepEqual(trust.claudeKeys(path.join(wt, 'pkg')), [repo, wt], 'and the worktree root, for a version that keys worktrees apart');
    assert.deepEqual(trust.claudeKeys(path.join(repo, 'sub')), [repo]);
    assert.equal(trust.codexRoot(wt), repo);
    assert.equal(trust.codexRoot(path.join(repo, 'sub')), repo);
  });

  test('a worktree launch trusts the main checkout and the worktree root in one write; done once, it is left alone', async () => {
    const { repo, wt } = await repoWithWorktree();
    await writeFile(CLAUDE, JSON.stringify({ projects: { [repo]: { allowedTools: [], hasTrustDialogAccepted: false } } }, null, 2));
    assert.deepEqual(await trust.trustClaude(wt, { env: NO_ENV }), { engine: 'claude', key: repo, also: [wt], file: '~/.claude.json', changed: true });
    assert.deepEqual((await readJson(CLAUDE)).projects, { [repo]: { allowedTools: [], hasTrustDialogAccepted: true }, [wt]: { hasTrustDialogAccepted: true } });
    assert.equal((await trust.trustClaude(path.join(wt, '.'), { env: NO_ENV })).changed, false);
  });

  test('a worktree of a bare repository is keyed by the repository; a .git file that is not a worktree keeps its own root', async () => {
    const { repo } = await repoWithWorktree();
    const bare = path.join(T, `bare-${n}.git`), bwt = path.join(T, `bwt-${n}`);
    git('clone', '-q', '--bare', repo, bare); git('-C', bare, 'worktree', 'add', '-q', bwt);
    assert.deepEqual(trust.claudeKeys(bwt), [bare, bwt]);
    const sub = await freshDir('submodule-like');
    await mkdir(path.join(T, `modules-${n}`), { recursive: true });
    await writeFile(path.join(sub, '.git'), `gitdir: ${path.join(T, `modules-${n}`)}\n`);   // no commondir: a submodule's layout
    assert.deepEqual(trust.claudeKeys(sub), [sub]);
  });
});

describe('Codex: config.toml [projects."<root>"] trust_level = "trusted"', { skip: hasGit ? false : 'git is not installed here' }, () => {
  const head = 'model = "m"\napproval_policy = "never"\n\n[profiles.p]\nmodel = "x"\n\n[projects."/somewhere"]\ntrust_level = "trusted"\n';

  test('a table for the repository root is added at the end and nothing else changes; the mode stays', async () => {
    const { repo, wt } = await repoWithWorktree();
    await mkdir(path.dirname(CODEX), { recursive: true });
    await writeFile(CODEX, head, { mode: 0o600 });
    const r = await trust.trustFolder('codex', wt, { env: NO_ENV });
    assert.deepEqual(r, { engine: 'codex', key: repo, file: '~/.codex/config.toml', changed: true });
    assert.equal(await readFile(CODEX, 'utf8'), `${head}\n[projects.${trust.tomlString(repo)}]\ntrust_level = "trusted"\n`);
    assert.equal(await modeOf(CODEX), 0o600);
    assert.equal((await trust.trustCodex(wt, { env: NO_ENV })).changed, false, 'the second time it is already there');
  });

  test('a table already there is only read: its decision is kept, quoted keys too; one without a trust_level is left alone', async () => {
    const { repo, wt } = await repoWithWorktree();
    const table = `[projects.${trust.tomlString(repo)}]`;
    for (const [body, want] of [['trust_level = "untrusted"', /already records trust_level = "untrusted"/], ['"trust_level" = "untrusted"', /already records trust_level = "untrusted"/], ["'trust_level' = 'untrusted' # by hand", /already records trust_level = 'untrusted'/], ['note = 1', /has a table for it with no trust_level this reads/]]) {
      const text = `${head}\n${table}\n${body}\n\n[other]\nx = 1\n`;
      await writeFile(CODEX, text);
      assert.match((await trust.trustCodex(wt, { env: NO_ENV })).skipped, want, body);
      assert.equal(await readFile(CODEX, 'utf8'), text, `${body}: never edited`);
    }
    for (const body of ['trust_level = "trusted"', '"trust_level" = \'trusted\'']) {
      await writeFile(CODEX, `${table}\n${body}\n`);
      assert.equal((await trust.trustCodex(wt, { env: NO_ENV })).changed, false, body);
    }
  });

  test('projects written in any other form is left alone: a second definition would stop Codex from starting', async () => {
    const { repo, wt } = await repoWithWorktree();
    for (const text of [`[projects]\n${trust.tomlString(repo)} = { trust_level = "trusted" }\n`, 'projects = {}\n', '"projects" = { }\n', `projects.${trust.tomlString(repo)}.trust_level = "untrusted"\n`, `[projects.'${repo}']\nx = 1\n`,
      `["projects".${trust.tomlString(repo)}]\ntrust_level = "untrusted"\n`, `[ "projects" . '${repo}' ]\ntrust_level = "untrusted"\n`, `[sandbox_workspace_write]\nwritable_roots = [${trust.tomlString(repo)}]\n`]) {
      await writeFile(CODEX, text);
      assert.match((await trust.trustCodex(wt, { env: NO_ENV })).skipped, /in a form this does not edit/, text);
      assert.equal(await readFile(CODEX, 'utf8'), text);
    }
  });

  test('concurrent launches keep every entry, Codex and Claude alike, and leave no temp file or lock behind', async () => {
    const made = [];
    for (let i = 0; i < 5; i++) made.push(await repoWithWorktree());   // made one by one: the launches below run at once
    await writeFile(CODEX, head);
    const rs = await Promise.all(made.map(({ wt }) => trust.trustCodex(wt, { env: NO_ENV })));
    assert.deepEqual(rs.map((r) => r.changed), [true, true, true, true, true]);
    const text = await readFile(CODEX, 'utf8');
    for (const { repo } of made) assert.equal(text.split('\n').filter((l) => l === `[projects.${trust.tomlString(repo)}]`).length, 1, repo);
    assert.ok(text.startsWith(head), 'what was there is untouched');
    await writeFile(CLAUDE, '{}');
    await Promise.all(made.map(({ repo }) => trust.trustClaude(repo, { env: NO_ENV })));
    assert.deepEqual(Object.keys((await readJson(CLAUDE)).projects).sort(), made.map(({ repo }) => repo).sort());
    const { readdirSync } = await import('node:fs');
    for (const dir of [HOME, path.dirname(CODEX)]) assert.deepEqual(readdirSync(dir).filter((f) => /\.tmp$|lock$/.test(f)), [], dir);
  });

  test('outside git there is nothing to do; a missing config.toml is created 0600', async () => {
    await writeFile(CODEX, head);
    assert.deepEqual(await trust.trustFolder('codex', await freshDir(), { env: NO_ENV }), { engine: 'codex', skipped: 'not inside a git repository, where Codex does not ask' });
    assert.equal(await readFile(CODEX, 'utf8'), head);
    const { repo, wt } = await repoWithWorktree();
    await rm(CODEX);
    await trust.trustCodex(wt, { env: NO_ENV });
    assert.equal(await readFile(CODEX, 'utf8'), `[projects.${trust.tomlString(repo)}]\ntrust_level = "trusted"\n`);
    assert.equal(await modeOf(CODEX), 0o600);
    const home = await freshDir('codexhome');
    assert.equal(trust.codexConfigFile({ CODEX_HOME: home }, HOME), path.join(home, 'config.toml'));
  });

  test('a symlinked config.toml is written at its target, under the target\'s lock; the link stays a link', async () => {
    const { repo, wt } = await repoWithWorktree();
    const real = path.join(HOME, 'dotfiles-codex.toml');
    await writeFile(real, head, { mode: 0o600 });
    await rm(CODEX, { force: true }); await symlink(real, CODEX);
    try {
      await mkdir(`${real}.drover-lock`);
      const t0 = Date.now();
      setTimeout(() => rmdir(`${real}.drover-lock`), 200);
      assert.equal((await trust.trustCodex(wt, { env: NO_ENV })).changed, true);
      assert.ok(Date.now() - t0 >= 180, 'waited for the target\'s lock');
      assert.ok((await lstat(CODEX)).isSymbolicLink());
      assert.equal(await readFile(real, 'utf8'), `${head}\n[projects.${trust.tomlString(repo)}]\ntrust_level = "trusted"\n`);
    } finally { await rm(CODEX, { force: true }); await rm(real, { force: true }); }
  });

  test('tomlString writes a basic string, as Codex does', () => {
    assert.equal(trust.tomlString('/a/b'), '"/a/b"');
    assert.equal(trust.tomlString('/a "q" \\ b\tc\u0001'), '"/a \\"q\\" \\\\ b\\u0009c\\u0001"');
  });
});

describe('Claude Code: ~/.claude.json customApiKeyResponses (the "Detected a custom API key" question)', () => {
  const KEY = 'sk-ant-api03-' + 'Zq7' + 'xK2mPvB9wLd4TnRs8YfHc1UaEo6JgQ3iXyZ0Vk5';
  const SUFFIX = KEY.slice(-20);
  const OTHER = 'sk-ant-api03-' + 'A'.repeat(40);
  const seen = [];
  let tmuxEnv = null, subscription = false;
  const real = { tmux: trust._deps.tmuxGlobalEnv, sub: trust._deps.hasSubscription };
  before(() => { trust._deps.tmuxGlobalEnv = async () => tmuxEnv; trust._deps.hasSubscription = () => subscription; });
  after(() => { trust._deps.tmuxGlobalEnv = real.tmux; trust._deps.hasSubscription = real.sub; });
  const run = async (cfg, opts = {}) => {
    if (cfg === undefined) await rm(CLAUDE, { force: true }); else await writeFile(CLAUDE, typeof cfg === 'string' ? cfg : JSON.stringify(cfg, null, 2), { mode: 0o640 }); if (cfg !== undefined) await chmod(CLAUDE, 0o640);
    const r = await trust.answerClaudeApiKey({ env: NO_ENV, childEnv: { ANTHROPIC_API_KEY: KEY }, ...opts });
    seen.push(JSON.stringify(r));
    return r;
  };
  const responses = async () => (await readJson(CLAUDE)).customApiKeyResponses;

  test('a host that approves a key approves a rotated one; nothing else in the file changes', async () => {
    const original = { numStartups: 3, customApiKeyResponses: { approved: [OTHER.slice(-20)], rejected: [] }, theme: 'dark' };
    const r = await run(original);
    assert.deepEqual(r, { file: '~/.claude.json', answer: 'approved', changed: true, reason: 'this host already approves API keys' });
    assert.equal(await readFile(CLAUDE, 'utf8'), JSON.stringify({ ...original, customApiKeyResponses: { approved: [OTHER.slice(-20), SUFFIX], rejected: [] } }, null, 2), 'two-space JSON, no final newline');
    assert.equal(await modeOf(CLAUDE), 0o640);
    assert.ok(!existsSync(`${CLAUDE}.lock`));
  });

  test('a host that rejects keys rejects this one (its subscription stays in use)', async () => {
    const r = await run({ customApiKeyResponses: { approved: [], rejected: ['x'.repeat(20)] } });
    assert.deepEqual(r, { file: '~/.claude.json', answer: 'rejected', changed: true, reason: 'this host already rejects API keys (it uses its subscription)' });
    assert.deepEqual(await responses(), { approved: [], rejected: ['x'.repeat(20), SUFFIX] });
  });

  test('a fresh host rejects with a subscription login and approves without one', async () => {
    subscription = true;
    assert.equal((await run({})).answer, 'rejected');
    assert.deepEqual(await responses(), { approved: [], rejected: [SUFFIX] });
    subscription = false;
    const r = await run({});
    assert.deepEqual([r.answer, r.changed], ['approved', true]);
    assert.deepEqual(await responses(), { approved: [SUFFIX], rejected: [] });
    const r2 = await run(undefined);   // no config file at all
    assert.equal(r2.answer, 'approved');
    assert.equal(await modeOf(CLAUDE), 0o600);
  });

  test('a key that already has an answer is left alone, whatever the host does otherwise', async () => {
    for (const [cfg, answer] of [[{ customApiKeyResponses: { approved: [SUFFIX], rejected: ['y'.repeat(20)] } }, 'approved'], [{ customApiKeyResponses: { approved: [OTHER.slice(-20)], rejected: [SUFFIX] } }, 'rejected']]) {
      await run(cfg);
      const before = await stat(CLAUDE);
      const r = await trust.answerClaudeApiKey({ env: NO_ENV, childEnv: { ANTHROPIC_API_KEY: ` ${KEY}\n` }, apiKey: answer === 'approved' ? 'reject' : 'approve' });
      assert.equal(r.answer, answer); assert.equal(r.changed, false);
      const after = await stat(CLAUDE);
      assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], 'not rewritten; the key is trimmed before it is compared');
    }
  });

  test('an explicit apiKey wins over the host; moving a key between lists removes it from the other; ask leaves the file', async () => {
    const r = await run({ customApiKeyResponses: { approved: [OTHER.slice(-20)], rejected: [] } }, { apiKey: 'reject' });
    assert.deepEqual([r.answer, r.reason], ['rejected', 'requested by the launch']);
    assert.deepEqual(await responses(), { approved: [OTHER.slice(-20)], rejected: [SUFFIX] });
    const r2 = await run({ customApiKeyResponses: { approved: [], rejected: ['z'.repeat(20)] } }, { apiKey: 'approve' });
    assert.equal(r2.answer, 'approved');
    assert.deepEqual(await responses(), { approved: [SUFFIX], rejected: ['z'.repeat(20)] });
    const text = '{"a":1}';
    const r3 = await run(text, { apiKey: 'ask' });
    assert.match(r3.skipped, /ask/); assert.equal(await readFile(CLAUDE, 'utf8'), text);
  });

  test('no key anywhere: nothing is read or written; the key comes from the launch env, then the tmux server, then this process', async () => {
    const text = '{"keep":true}';
    for (const childEnv of [{}, { ANTHROPIC_API_KEY: '' }, { ANTHROPIC_API_KEY: '   ' }]) {
      await writeFile(CLAUDE, text);
      tmuxEnv = null;
      const r = await trust.answerClaudeApiKey({ env: NO_ENV, childEnv });
      assert.match(r.skipped, /no ANTHROPIC_API_KEY/); assert.equal(await readFile(CLAUDE, 'utf8'), text);
    }
    // a launch env that sets the empty string beats a key in tmux's global env (the child gets none)
    tmuxEnv = `PATH=/bin\nANTHROPIC_API_KEY=${KEY}\n`;
    assert.match((await trust.answerClaudeApiKey({ env: NO_ENV, childEnv: { ANTHROPIC_API_KEY: '' } })).skipped, /no ANTHROPIC_API_KEY/);
    // tmux up, key in its global env
    subscription = true;
    await writeFile(CLAUDE, '{}');
    assert.equal((await trust.answerClaudeApiKey({ env: NO_ENV, childEnv: {} })).answer, 'rejected');
    assert.deepEqual(await responses(), { approved: [], rejected: [SUFFIX] });
    // tmux up without the key: this process's env is not used (the window will not see it)
    tmuxEnv = 'PATH=/bin\n'; await writeFile(CLAUDE, '{}');
    assert.match((await trust.answerClaudeApiKey({ env: { ANTHROPIC_API_KEY: KEY }, childEnv: {} })).skipped, /no ANTHROPIC_API_KEY/);
    // no tmux server: the process env is what a new server (and so the child) inherits
    tmuxEnv = null;
    assert.equal((await trust.answerClaudeApiKey({ env: { ANTHROPIC_API_KEY: KEY }, childEnv: {} })).changed, true);
    subscription = false;
  });

  test('a config that does not parse, is not an object, or has customApiKeyResponses in another shape is left byte for byte', async () => {
    for (const text of ['{"customApiKeyResponses": ', '[]', 'null', '{"customApiKeyResponses":[]}', '{"customApiKeyResponses":{"approved":"x"}}', '{"customApiKeyResponses":{"rejected":[1]}}']) {
      const r = await run(text);
      assert.match(r.skipped, /does not parse|not a JSON object|shape this does not edit/, text);
      assert.equal(await readFile(CLAUDE, 'utf8'), text);
    }
  });

  test('the tmux lookup failing never throws', async () => {
    trust._deps.tmuxGlobalEnv = async () => { throw new Error('boom'); };
    try { assert.ok((await trust.answerClaudeApiKey({ env: NO_ENV, childEnv: {} })).skipped); } finally { trust._deps.tmuxGlobalEnv = async () => tmuxEnv; }
  });

  test('the Keychain lookup (macOS) holds neither the event loop nor the config lock while `security` is slow', async () => {
    const bin = await freshDir('bin'), saw = path.join(bin, 'saw'), platform = Object.getOwnPropertyDescriptor(process, 'platform'), PATH = process.env.PATH, stub = trust._deps.hasSubscription;
    const fake = (code) => writeFile(path.join(bin, 'security'), `#!/bin/sh\n[ -d '${CLAUDE}.lock' ] && echo locked > '${saw}' || echo "$*" > '${saw}'\nsleep 0.5\nexit ${code}\n`, { mode: 0o755 });
    let ticks = 0, timer;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      process.env.PATH = `${bin}:${PATH}`;
      trust._deps.hasSubscription = real.sub;
      for (const [code, answer] of [[0, 'rejected'], [44, 'approved']]) {   // 44: errSecItemNotFound
        await fake(code);
        ticks = 0; timer = setInterval(() => { ticks++; }, 10);
        const r = await run({});
        clearInterval(timer);
        assert.deepEqual([r.answer, r.changed], [answer, true]);
        assert.ok(ticks >= 10, `other work ran during the 500 ms lookup (${ticks} timer ticks)`);
        assert.equal((await readFile(saw, 'utf8')).trim(), 'find-generic-password -s Claude Code-credentials', 'existence only, and no lock held');
        await rm(saw);
        await run({ customApiKeyResponses: { approved: [], rejected: [SUFFIX] } });
        assert.ok(!existsSync(saw), 'a recorded answer needs no lookup');
      }
    } finally { clearInterval(timer); Object.defineProperty(process, 'platform', platform); process.env.PATH = PATH; trust._deps.hasSubscription = stub; }
  });

  describe('the Keychain lookup (macOS) approves only on a definite "item not found"', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform'), PATH = process.env.PATH, bound = trust._deps.keychainTimeoutMs;
    let bin, stub;
    before(async () => {
      bin = await freshDir('bin'); stub = trust._deps.hasSubscription;
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      process.env.PATH = `${bin}:${PATH}`;
      trust._deps.hasSubscription = real.sub;
    });
    after(() => { Object.defineProperty(process, 'platform', platform); process.env.PATH = PATH; trust._deps.hasSubscription = stub; });
    const fake = (body) => writeFile(path.join(bin, 'security'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const undecided = async (why) => {
      const r = await run({});
      assert.equal(r.answer, undefined, 'neither approved nor rejected');
      assert.match(r.skipped, why);
      assert.equal(await readFile(CLAUDE, 'utf8'), '{}', 'nothing recorded');
    };

    test('found: rejected', async () => { await fake('exit 0'); assert.equal((await run({})).answer, 'rejected'); assert.deepEqual((await responses()).rejected, [SUFFIX]); });
    test('exit 44 (item not found): approved', async () => { await fake('exit 44'); assert.equal((await run({})).answer, 'approved'); assert.deepEqual((await responses()).approved, [SUFFIX]); });
    describe('with a credentials file that does not parse', () => {
      const creds = path.join(HOME, '.claude', '.credentials.json');
      beforeEach(async () => { await mkdir(path.dirname(creds), { recursive: true }); await writeFile(creds, '{"claudeAiOauth":'); });
      after(() => rm(creds, { force: true }));
      test('a login in the Keychain still rejects', async () => { await fake('exit 0'); assert.equal((await run({})).answer, 'rejected'); assert.deepEqual((await responses()).rejected, [SUFFIX]); });
      test('none in the Keychain: skipped, nothing recorded (the file may have held one)', async () => { await fake('exit 44'); await undecided(/subscription login.*does not parse/); });
    });
    test('under CLAUDE_CONFIG_DIR the item Claude Code keeps for that folder is looked up', async () => {
      const dir = await freshDir('claude-config'), saw = path.join(bin, 'saw'), file = path.join(dir, '.claude.json');
      const suffix = createHash('sha256').update(dir).digest('hex').slice(0, 8);
      for (const [code, answer] of [[0, 'rejected'], [44, 'approved'], [36, undefined]]) {
        await writeFile(file, '{}');
        await fake(`echo "$*" > '${saw}'\nexit ${code}`);
        const r = await trust.answerClaudeApiKey({ env: { CLAUDE_CONFIG_DIR: dir }, childEnv: { ANTHROPIC_API_KEY: KEY } });
        assert.equal(r.answer, answer, `exit ${code}`);
        assert.equal((await readFile(saw, 'utf8')).trim(), `find-generic-password -s Claude Code-credentials-${suffix}`);
      }
      assert.equal(await readFile(file, 'utf8'), '{}', 'nothing recorded');
    });
    for (const code of [1, 36, 51]) test(`exit ${code}: skipped, nothing recorded`, async () => { await fake(`exit ${code}`); await undecided(/subscription login.*exited/); });
    test('killed by a signal: skipped, nothing recorded', async () => { await fake('kill -9 $$'); await undecided(/subscription login.*signal/); });
    test('a timeout: skipped, nothing recorded, and the lookup is killed', async () => {
      const pidFile = path.join(bin, 'pid');
      await fake(`echo $$ > '${pidFile}'\nexec sleep 30`);
      trust._deps.keychainTimeoutMs = 1000;
      try { await undecided(/subscription login.*timed out/); } finally { trust._deps.keychainTimeoutMs = bound; }
      const pid = Number(await readFile(pidFile, 'utf8')), alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
      for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(!alive(), 'the hung `security` is gone');
    });
    test('`security` not on PATH: skipped on macOS, approved elsewhere (no Keychain there)', async () => {
      process.env.PATH = await freshDir('empty');
      try {
        await undecided(/subscription login.*ENOENT/);
        Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
        assert.equal((await run({})).answer, 'approved');
      } finally { process.env.PATH = `${bin}:${PATH}`; Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' }); }
    });
  });

  describe('the credentials file approves only when it is absent or holds no login', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform'), CREDS = path.join(HOME, '.claude', '.credentials.json');
    const FAKE = 'fake-placeholder-token';
    let stub;
    before(async () => {
      stub = trust._deps.hasSubscription;
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      trust._deps.hasSubscription = real.sub;
      await mkdir(path.dirname(CREDS), { recursive: true });
    });
    beforeEach(() => rm(CREDS, { recursive: true, force: true }));
    after(async () => { await rm(CREDS, { recursive: true, force: true }); Object.defineProperty(process, 'platform', platform); trust._deps.hasSubscription = stub; });
    const undecided = async (why) => {
      const r = await run({});
      assert.equal(r.answer, undefined, 'neither approved nor rejected');
      assert.match(r.skipped, why);
      assert.equal(await readFile(CLAUDE, 'utf8'), '{}', 'nothing recorded');
      assert.ok(!`${r.skipped}\n${logs.join('\n')}`.includes(FAKE.slice(0, 8)), 'no part of the file in the result or the log');
    };

    test('absent: approved', async () => { assert.equal((await run({})).answer, 'approved'); assert.deepEqual((await responses()).approved, [SUFFIX]); });
    test('a login: rejected', async () => { await writeFile(CREDS, JSON.stringify({ claudeAiOauth: { accessToken: FAKE } })); assert.equal((await run({})).answer, 'rejected'); assert.deepEqual((await responses()).rejected, [SUFFIX]); });
    for (const text of ['{}', 'null', '{"claudeAiOauth":{}}']) test(`${text}, no login in it: approved`, async () => { await writeFile(CREDS, text); assert.equal((await run({})).answer, 'approved'); });
    for (const [name, text] of [['truncated', `{"claudeAiOauth":{"accessToken":"${FAKE}`], ['malformed', FAKE], ['empty', '']]) test(`${name}: skipped, nothing recorded`, async () => { await writeFile(CREDS, text); await undecided(/subscription login.*does not parse/); });
    test('a read error: skipped, nothing recorded', async () => { await mkdir(CREDS); await undecided(/subscription login.*EISDIR/); });
    test('a link to a missing file, or in a folder that is one: skipped, nothing recorded', async () => {
      await symlink(path.join(T, 'not-mounted', 'credentials.json'), CREDS); await undecided(/subscription login.*missing/);
      const dir = path.dirname(CREDS), aside = `${dir}-aside`;
      await rename(dir, aside); await symlink(path.join(T, 'not-mounted'), dir);
      try { await undecided(/subscription login.*missing/); } finally { await rm(dir); await rename(aside, dir); }
    });
    test('a login that has ended (Claude Code blanks its tokens and keeps the entry): skipped, nothing recorded', async () => { await writeFile(CREDS, JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0, scopes: [] } })); await undecided(/subscription login.*ended/); });
    test('no read permission: skipped, nothing recorded', { skip: process.getuid?.() === 0 && 'root reads it anyway' }, async () => { await writeFile(CREDS, '{}'); await chmod(CREDS, 0); await undecided(/subscription login.*EACCES/); });
  });

  describe('a subscription token in the tmux server\'s environment is a login: the window inherits it, whoever sets the key', () => {
    const token = 'fake-' + 'placeholder', platform = Object.getOwnPropertyDescriptor(process, 'platform'), PATH = process.env.PATH;
    const TOKEN = `CLAUDE_CODE_OAUTH_TOKEN=${token}\n`, own = { ANTHROPIC_API_KEY: KEY };
    let bin, saw, stub;
    before(async () => { bin = await freshDir('bin'); saw = path.join(bin, 'saw'); stub = trust._deps.hasSubscription; trust._deps.hasSubscription = real.sub; process.env.PATH = `${bin}:${PATH}`; });
    after(() => { Object.defineProperty(process, 'platform', platform); process.env.PATH = PATH; trust._deps.hasSubscription = stub; tmuxEnv = null; });
    // The last two rows have no token the window would see: there the host's own login decides. macOS asks a Keychain
    // that holds one, exactly once; every other row, and Linux, never runs `security`.
    for (const [os, noToken, asks] of [['linux', 'approved', null], ['darwin', 'rejected', 'find-generic-password -s Claude Code-credentials']]) test(os, async () => {
      Object.defineProperty(process, 'platform', { ...platform, value: os });
      await writeFile(path.join(bin, 'security'), `#!/bin/sh\necho "$*" >> '${saw}'\nexit 0\n`, { mode: 0o755 });
      for (const [env, childEnv, answer, call] of [[`ANTHROPIC_API_KEY=${KEY}\n${TOKEN}`, {}, 'rejected', null], [TOKEN, own, 'rejected', null],
        [TOKEN, { ...own, CLAUDE_CODE_OAUTH_TOKEN: '' }, noToken, asks], ['CLAUDE_CODE_OAUTH_TOKEN=\n', own, noToken, asks]]) {
        tmuxEnv = env; await rm(saw, { force: true });
        const r = await run({}, { childEnv }), row = env.replaceAll(KEY, 'KEY');
        assert.equal(r.answer, answer, row);
        assert.equal(existsSync(saw) ? (await readFile(saw, 'utf8')).trim() : null, call, `calls to security: ${row}`);
        assert.ok(!`${JSON.stringify(r)}\n${logs.join('\n')}`.includes(token));
      }
    });
  });

  describe('the tmux server\'s environment: no server is an answer, a tmux that does not reply is not', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform'), PATH = process.env.PATH, bound = trust._deps.tmuxTimeoutMs;
    const CREDS = path.join(HOME, '.claude', '.credentials.json');
    let bin, saved;
    before(async () => {
      bin = await freshDir('bin'); saved = { ...trust._deps };
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      Object.assign(trust._deps, { tmuxGlobalEnv: real.tmux, hasSubscription: real.sub });
    });
    beforeEach(() => { process.env.PATH = `${bin}:${PATH}`; });
    after(async () => { Object.defineProperty(process, 'platform', platform); process.env.PATH = PATH; Object.assign(trust._deps, saved, { tmuxTimeoutMs: bound }); await rm(CREDS, { force: true }); });
    const fake = (body) => writeFile(path.join(bin, 'tmux'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const undecided = async (why, opts) => {
      const r = await run({}, opts);
      assert.equal(r.answer, undefined, 'neither approved nor rejected');
      assert.match(r.skipped, why);
      assert.equal(await readFile(CLAUDE, 'utf8'), '{}', 'nothing recorded');
    };

    for (const [name, body] of [['hangs', 'exec sleep 30'], ['hangs and ignores SIGTERM', 'trap "" TERM\nsleep 3\nexit 1']]) test(`tmux ${name}: skipped, nothing recorded, whoever sets the key; a login on the host still rejects`, async () => {
      await fake(body); trust._deps.tmuxTimeoutMs = 100;
      try {
        await undecided(/subscription login.*tmux.*timed out/);
        await undecided(/subscription login.*tmux.*timed out/, { env: { ANTHROPIC_API_KEY: KEY }, childEnv: {} });
        await mkdir(path.dirname(CREDS), { recursive: true }); await writeFile(CREDS, JSON.stringify({ claudeAiOauth: { accessToken: 'fake-' + 'placeholder' } }));
        assert.equal((await run({})).answer, 'rejected');
      } finally { trust._deps.tmuxTimeoutMs = bound; await rm(CREDS, { force: true }); }
    });
    test('tmux killed by a signal, or printing more than the buffer holds: skipped, nothing recorded', async () => {
      await fake('kill -9 $$'); await undecided(/subscription login.*tmux.*signal/);
      await fake('head -c 5000000 /dev/zero'); await undecided(/subscription login.*tmux.*MAXBUFFER/);
    });
    test('no server (exit 1), or no tmux at all: the host\'s own login decides, as before', async () => {
      await fake('echo "no server running" >&2; exit 1');
      assert.equal((await run({})).answer, 'approved');
      assert.equal((await run({}, { env: { ANTHROPIC_API_KEY: KEY }, childEnv: {} })).answer, 'approved');
      process.env.PATH = await freshDir('empty');
      assert.equal((await run({})).answer, 'approved');
    });
  });

  test('an answer recorded while the subscription lookup runs is kept', async () => {
    const stub = trust._deps.hasSubscription;
    trust._deps.hasSubscription = async () => { await writeFile(CLAUDE, JSON.stringify({ customApiKeyResponses: { approved: [], rejected: [SUFFIX] } })); return false; };
    try { assert.deepEqual(await run({}), { file: '~/.claude.json', answer: 'rejected', changed: false, reason: 'already rejected' }); } finally { trust._deps.hasSubscription = stub; }
  });

  test('the key and its suffix appear in no result and no log line', () => {
    const all = seen.join('\n') + '\n' + logs.join('\n');
    assert.ok(seen.length > 5);
    for (const secret of [KEY, SUFFIX, KEY.slice(-8)]) assert.ok(!all.includes(secret), 'no secret in results or logs');
  });
});

// ---------------------------------------------------------------- the launch

const windows = [];
launchMod._deps.newWindow = async (opts) => {
  // What the agent will read when it starts: the config as it is when the window opens.
  windows.push({ ...opts, configThen: existsSync(CLAUDE) ? await readFile(CLAUDE, 'utf8') : null });
  return { target: `agents:${windows.length}` };
};
launchMod._deps.agentPath = async () => process.env.PATH;
const lastEvent = async () => JSON.parse((await readFile(process.env.DROVER_EVENTS, 'utf8')).trim().split('\n').at(-1));

describe('Antigravity CLI: ~/.gemini/antigravity-cli/settings.json trustedWorkspaces', () => {
  const AGY = path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json');

  test('the folder is appended in agy\'s own layout; every other key and the mode stay; the second time nothing changes', async () => {
    const dir = await freshDir('agy');
    await mkdir(path.dirname(AGY), { recursive: true });
    await writeFile(AGY, `${JSON.stringify({ theme: 'terminal', trustedWorkspaces: ['/somewhere'] }, null, 2)}\n`, { mode: 0o600 });
    const r = await trust.trustFolder('antigravity', dir);
    assert.deepEqual(r, { engine: 'antigravity', key: dir, file: '~/.gemini/antigravity-cli/settings.json', changed: true });
    assert.equal(await readFile(AGY, 'utf8'), `${JSON.stringify({ theme: 'terminal', trustedWorkspaces: ['/somewhere', dir] }, null, 2)}\n`);
    assert.equal(await modeOf(AGY), 0o600);
    assert.equal((await trust.trustAntigravity(dir)).changed, false);
  });

  test('a symlinked folder records both paths: agy matches its cwd exactly, and asks again for a link to a trusted folder', async () => {
    await rm(AGY, { force: true });
    const dir = await freshDir('agy-real');
    const link = path.join(T, `agy-link-${Date.now()}`);
    await symlink(dir, link);
    const r = await trust.trustAntigravity(link);
    assert.deepEqual([r.key, r.also], [link, [dir]]);
    assert.deepEqual(JSON.parse(await readFile(AGY, 'utf8')).trustedWorkspaces, [link, dir]);
  });

  test('a missing settings file (and folder) is created 0600; a file in a shape this does not edit is left as it is', async () => {
    await rm(path.join(HOME, '.gemini'), { recursive: true, force: true });
    const dir = await freshDir('agy');
    assert.equal((await trust.trustAntigravity(dir)).changed, true);
    assert.equal(await modeOf(AGY), 0o600);
    for (const [body, why] of [['{ not json', /does not parse/], ['[]', /is not a JSON object/], ['{"trustedWorkspaces": "x"}', /shape this does not edit/], ['{"trustedWorkspaces": [1]}', /shape this does not edit/]]) {
      await writeFile(AGY, body);
      assert.match((await trust.trustFolder('antigravity', dir)).skipped, why);
      assert.equal(await readFile(AGY, 'utf8'), body, 'left as it is');
    }
    await rm(AGY);
  });
});

describe('launch.start in tmux', () => {
  before(() => {
    launchMod._deps.trustFolder = (engine, dir, opts) => trust.trustFolder(engine, dir, { ...opts, env: NO_ENV });
    launchMod._deps.onboardClaude = (opts) => trust.onboardClaude({ ...opts, env: NO_ENV });
    launchMod._deps.answerClaudeApiKey = async () => ({ skipped: 'stubbed: these tests are not about the API key' });
  });

  test('a launch whose environment holds an API key answers its dialog before the window opens; the result and event never carry the key', async () => {
    const KEY = 'sk-ant-api03-' + 'Qw9' + 'e'.repeat(37);
    const dir = await freshDir();
    await writeFile(CLAUDE, JSON.stringify({ customApiKeyResponses: { approved: ['q'.repeat(20)], rejected: [] } }));
    const saved = launchMod._deps.answerClaudeApiKey, calls = [];
    launchMod._deps.answerClaudeApiKey = (opts) => { calls.push(opts.apiKey); return trust.answerClaudeApiKey({ ...opts, env: { ...opts.env, ...NO_ENV }, childEnv: { ANTHROPIC_API_KEY: KEY } }); };
    try {
      const r = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't-key' }, { actor: 't' });
      assert.deepEqual(r.apiKey, { file: '~/.claude.json', answer: 'approved', changed: true, reason: 'this host already approves API keys' });
      assert.deepEqual(JSON.parse(windows.at(-1).configThen).customApiKeyResponses.approved, ['q'.repeat(20), KEY.slice(-20)], 'on disk before the agent starts');
      const ev = await lastEvent();
      assert.deepEqual(ev.apiKey, r.apiKey);
      assert.ok(!JSON.stringify([r, ev]).includes(KEY.slice(-20)), 'no key suffix in the result or the event');
      const again = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't-key2' }, { actor: 't' });
      assert.ok(!('apiKey' in again), 'already answered: nothing reported');
      // ask: the step is skipped; trust: false does not skip it; a Codex launch never asks
      calls.length = 0;
      await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't-key3', apiKey: 'ask' }, { actor: 't' });
      assert.equal(calls.length, 0);
      await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't-key4', trust: false, apiKey: 'reject' }, { actor: 't' });
      assert.deepEqual(calls, ['reject']);
    } finally { launchMod._deps.answerClaudeApiKey = saved; }
  });

  test('trusts cwd before the window opens; the result and the launch event say what was done', async () => {
    const dir = await freshDir();
    await writeFile(CLAUDE, '{}');
    const r = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't1' }, { actor: 't' });
    const want = { engine: 'claude', key: dir, file: '~/.claude.json', changed: true };
    assert.deepEqual(r.trust, want);
    assert.deepEqual(JSON.parse(windows.at(-1).configThen).projects[dir], { hasTrustDialogAccepted: true }, 'on disk before the agent starts');
    const ev = await lastEvent();
    assert.equal(ev.type, 'launch'); assert.deepEqual(ev.trust, want); assert.equal(ev.id, r.event);
  });

  test('a config that never finished onboarding is finished before the window opens; the result says so only when it wrote', async () => {
    const dir = await freshDir();
    await writeFile(CLAUDE, '{}');
    const r = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't-onb' }, { actor: 't' });
    assert.deepEqual(r.onboarding, { file: '~/.claude.json', changed: true });
    assert.equal(JSON.parse(windows.at(-1).configThen).hasCompletedOnboarding, true, 'on disk before the agent starts');
    assert.deepEqual((await lastEvent()).onboarding, r.onboarding);
    const again = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't-onb2' }, { actor: 't' });
    assert.ok(!('onboarding' in again), 'nothing to do: nothing reported');
  });

  test('trust: false (or "false") leaves the config alone and says nothing about it', async () => {
    const dir = await freshDir();
    for (const off of [false, 'false']) {
      await writeFile(CLAUDE, '{}');
      const r = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't2', trust: off }, { actor: 't' });
      assert.equal(await readFile(CLAUDE, 'utf8'), '{}');
      assert.ok(!('trust' in r)); assert.ok(!('trust' in (await lastEvent())));
    }
  });

  test('a Codex launch trusts its repository in config.toml; a headless launch trusts nothing (it never asks)', async () => {
    const { repo, wt } = await repoWithWorktree();
    await writeFile(CODEX, '');
    const r = await launchMod.launch({ engine: 'codex', mode: 'tmux', cwd: wt, credential: 'none', name: 't3' }, { actor: 't' });
    assert.deepEqual(r.trust, { engine: 'codex', key: repo, file: '~/.codex/config.toml', changed: true });
    let called = 0;
    const real = launchMod._deps.trustFolder;
    launchMod._deps.trustFolder = async () => { called++; return null; };
    launchMod._deps.startCodexThread = async () => ({ threadId: 'thread-x' });
    try {
      const h = await launchMod.launch({ engine: 'codex', mode: 'headless', cwd: wt, credential: 'none' }, { actor: 't' });
      assert.equal(called, 0); assert.ok(!('trust' in h));
      h.headlessId && launchMod.headless.get(h.headlessId)?.unsub?.(); launchMod.headless.delete(h.headlessId);
    } finally { launchMod._deps.trustFolder = real; }
  });

  test('a trust step that fails does not fail the launch', async () => {
    const dir = await freshDir();
    await writeFile(CLAUDE, '{"projects": ');
    const r = await launchMod.launch({ engine: 'claude', mode: 'tmux', cwd: dir, credential: 'none', name: 't4' }, { actor: 't' });
    assert.equal(r.ok, true); assert.match(r.trust.skipped, /does not parse/);
    assert.equal(await readFile(CLAUDE, 'utf8'), '{"projects": ');
  });
});

test('no test in this file ran security, tmux, claude or codex past its own stand-in', async () => {
  assert.equal(existsSync(GUARD_CALLS) ? await readFile(GUARD_CALLS, 'utf8') : '', '');
});
