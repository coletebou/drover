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

test('a reserved actor (the owner, an owner client, the delegate) is refused from a script or an agent, before anything runs', async () => {
  for (const actor of ['owner', 'OWNER', 'web', 'tui', 'delegate:sam']) {
    await assert.rejects(op('host.identity', JSON.stringify({ actor })), (e) => {
      assert.equal(e.code, 2, actor);
      assert.equal(e.stdout, '');
      assert.match(e.stderr, /takes it only from a person at an interactive terminal/);
      assert.doesNotMatch(e.stderr, /\n\s+at /);
      return true;
    }, actor);
  }
  // An automation's own name, and no actor at all, run as before.
  assert.equal(JSON.parse((await op('host.identity', '{"actor":"nightly-sync"}')).stdout).host, 'testbox');
  assert.equal(JSON.parse((await op('host.identity', '{}')).stdout).host, 'testbox');
});

test('at an interactive terminal the owner may still name themselves (web/README.md: manager defaults)', async () => {
  const { reservedActorRefusal } = await import('../core/cli-op.js');
  assert.equal(reservedActorRefusal({ actor: 'owner' }, { interactive: () => true }), null);
  assert.equal(reservedActorRefusal({ actor: 'delegate:sam' }, { interactive: () => true }), null);
  assert.equal(reservedActorRefusal({ actor: 'owner' }, { interactive: () => false }).code, 'RESERVED_ACTOR');
  assert.equal(reservedActorRefusal({ actor: 'mcp' }, { interactive: () => false }), null);
  assert.equal(reservedActorRefusal({}, { interactive: () => false }), null);
});
