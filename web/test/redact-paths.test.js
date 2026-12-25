// A path is not a secret. The long-run rule of core/redact.js reads / as a token character (base64 has it), so a path
// with 32 characters between two dots and a digit anywhere (a worktree named after a short commit) went whole. The
// path must stay readable while a secret in it, or next to it, still goes. Every "secret" here is made up at runtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, redactArgv, redactCommand, redactEnvText } from '../core/redact.js';

const MODES = [{}, { hexSafe: true }];
const HEX40 = 'deadbeef00'.repeat(4);
const HEX32 = 'deadbeef'.repeat(3) + '00000000';
const UUID = ['b71e3f00', '1a11', '4b22', '8c33', '4d4d4d4d4d4d'].join('-');
const MIXED = 'Xy9Kq2Zw'.repeat(5);             // one long base64-like segment
const SLASHED = ['wJaLrXuT0', 'K7mDeNg', 'bPxRfIcY'].join('/') + 'FakeFake0Fake';   // base64 with slashes in it

test('a path with a short commit in a folder name stays whole', () => {
  for (const p of [
    '/home/dev/code/proj/.claude/worktrees/fix-b71e3f0/src/x.js',
    '/home/dev/code/proj/worktrees/fix-b71e3f0/src/x.js',
    '/home/dev/code/proj/worktrees/b71e3f0/src/lib/x.js',
    '/home/dev/code/proj/.claude/worktrees/agent-a0b1c2d3e4f5a6b7c/web/core',
    'worktrees/fix-login-redirect-b71e3f0/src/x.js',
    '/tmp/build-b71e3f0/out.log',
    'https://box-a.example/dev/proj/commit/b71e3f0a1b2c/src/lib/x.js',
  ]) for (const mode of MODES) assert.equal(redactSecrets(p, mode), p, `${p} ${JSON.stringify(mode)}`);
});

test('a path with any other digit in it stays whole in the default mode too', () => {
  for (const p of ['/home/dev/code/project2/src/lib/util/index.js', '/home/dev/code/webapp-3847-rebase-20260107/web']) {
    for (const mode of MODES) assert.equal(redactSecrets(p, mode), p, p);
  }
});

test('the command and error-text forms keep the path as well', () => {
  const p = '/home/dev/code/proj/worktrees/fix-b71e3f0/src/x.js';
  assert.deepEqual(redactArgv(['node', p]), ['node', p]);
  assert.deepEqual(redactCommand(['node', p]), { argv: ['node', p], hidden: [] });
  assert.equal(redactEnvText(`cannot open ${p}: no such file`), `cannot open ${p}: no such file`);
});

test('a secret next to a path goes, the path stays', () => {
  const p = '/home/dev/code/proj/worktrees/fix-b71e3f0/src/x.js';
  for (const mode of MODES) {
    for (const secret of [HEX40, HEX32, MIXED, SLASHED]) assert.equal(redactSecrets(`${p} ${secret}`, mode), `${p} [redacted]`, secret);
    assert.equal(redactSecrets(`${p} Bearer ${'fake'.repeat(3)}`, mode), `${p} [redacted]`);
    assert.equal(redactSecrets(`cat ${p} --password hunter2`, mode), `cat ${p} --password [redacted]`);
    assert.equal(redactSecrets(`API_KEY=hunter2 ${p}`, mode), `API_KEY=[redacted] ${p}`);
  }
  assert.equal(redactEnvText(`run -e FAKE=hunter2hunter2 --cwd ${p}`), `run -e FAKE=[redacted] --cwd ${p}`);
});

test('a secret inside a path goes: a long hex segment on its own, any other token with the run it is in', () => {
  for (const mode of MODES) {
    assert.equal(redactSecrets(`/home/dev/worktrees/fix-b71e3f0/${HEX40}/x.js`, mode), '/home/dev/worktrees/fix-b71e3f0/[redacted]/x.js');
    assert.equal(redactSecrets(`/home/dev/hooks/${HEX32}`, mode), '/home/dev/hooks/[redacted]');
    for (const secret of [MIXED, SLASHED, 'Xy9Kq2ZwXy9Kq2Zw']) {
      const out = redactSecrets(`/home/dev/hooks/incoming/${secret}/src`, mode);
      for (const part of secret.split('/')) assert.ok(!out.includes(part), `${secret}: ${out}`);
    }
    // Hex in groups is a key's shape, not a commit's, and so is a bare hex segment longer than a short commit.
    const groups = Array(4).fill('d0e1a2b3').join('-');
    assert.ok(!redactSecrets(`/home/dev/hooks/incoming/${groups}`, mode).includes('d0e1a2b3'));
    assert.ok(!redactSecrets(`/home/dev/hooks/incoming/${'deadbeef00'.repeat(2)}`, mode).includes('deadbeef00'));
  }
  // After a folder that names a credential a short value can be one: such a run goes whole, as before.
  assert.equal(redactSecrets('/home/dev/project/access_key/fake1234/x'), '[redacted]');
  // A session id in a path is judged as it is alone: kept for the search index, redacted by default.
  assert.equal(redactSecrets(`/home/dev/sessions/${UUID}.jsonl`, { hexSafe: true }), `/home/dev/sessions/${UUID}.jsonl`);
  assert.equal(redactSecrets(`/home/dev/sessions/${UUID}.jsonl`), '/home/dev/sessions/[redacted].jsonl');
});

test('long tokens that are in no path go as before', () => {
  for (const mode of MODES) for (const secret of [HEX40, HEX32, MIXED, SLASHED, `/${SLASHED}`, `${SLASHED}+/==`]) assert.equal(redactSecrets(secret, mode), '[redacted]', secret);
  assert.equal(redactSecrets('project_1234_importance_triage_mr5678_20260107'), '[redacted]', 'no slash: the strict default');
});

test('200 KB runs of path-like text cost linear time', () => {
  for (const unit of ['/', 'a/', 'fix-b71e3f0/', 'b71e3f0-', 'aA', 'abcdef0', '/home/dev', '-_/', 'Aa0/']) {
    for (const end of ['', '+', '!']) {
      const s = unit.repeat(Math.ceil(200_000 / unit.length)) + end;
      const t0 = Date.now();
      for (const mode of MODES) redactSecrets(s, mode);
      const ms = Date.now() - t0;
      assert.ok(ms < 800, `${JSON.stringify(unit)}…${end}: ${ms} ms`);
    }
  }
});
