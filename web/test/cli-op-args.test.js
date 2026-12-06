import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const cli = fileURLToPath(new URL('../bin/drover', import.meta.url));
const dir = await mkdtemp(path.join(tmpdir(), 'drover-cli-op-'));
after(() => rm(dir, { recursive: true, force: true }));
const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir, DROVER_STATE: dir, DROVER_DOTFILES: dir, DROVER_HOST: 'testbox' };
const op = (...args) => promisify(execFile)(process.execPath, [cli, 'op', ...args], { env });

test('op help and invalid invocations exit 2 with usage and no stack trace', async () => {
  for (const args of [[], ['--help'], ['-h'], ['--bad'], ['host.identity', '--bad'], ['host.identity', '{}', '--bad'], ['host.identity', '{broken'], ['host.identity', '[]'], ['host.identity', 'null']]) {
    await assert.rejects(op(...args), (e) => {
      assert.equal(e.code, 2);
      assert.equal(e.stdout, '');
      assert.match(e.stderr, /usage: drover op <op> \[json-object\]/);
      assert.doesNotMatch(e.stderr, /SyntaxError|\n\s+at /);
      return true;
    }, JSON.stringify(args));
  }
});

test('op dispatches an object argument and normalizes a mixed-case self alias', async () => {
  const { stdout } = await op('host.identity', '{"host":"TESTBOX"}');
  assert.equal(JSON.parse(stdout).host, 'testbox');
});
