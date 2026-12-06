import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(tmpdir(), 'drover-host-routing-'));
after(() => rm(dir, { recursive: true, force: true }));
process.env.HOME = dir;
process.env.DROVER_DOTFILES = path.join(dir, 'dotfiles');
process.env.DROVER_HOST = 'LocalShort.example';
await mkdir(path.join(dir, '.ssh'));
await mkdir(path.join(process.env.DROVER_DOTFILES, 'claude'), { recursive: true });
await writeFile(path.join(dir, '.df-profile'), 'export DF_MACHINE="LocalAlias"\n');
await writeFile(path.join(dir, '.ssh', 'config'), 'Host localALIAS box-a Box-B\n');
await writeFile(path.join(process.env.DROVER_DOTFILES, 'claude', 'fleet-hosts.txt'), 'LOCALSHORT\nBox-A\nbox-a\n');

const { assertKnownHost, knownHosts, LOCAL } = await import('../core/hosts.js');
const remote = await import('../core/remote.js');

test('self aliases resolve to local and remote aliases keep their canonical casing', async () => {
  for (const alias of [undefined, null, '', 'lOcAl', 'localshort', 'LOCALALIAS']) assert.equal(await assertKnownHost(alias), LOCAL);
  assert.equal(await assertKnownHost('box-a'), 'Box-A');
  assert.equal(await assertKnownHost('bOX-b'), 'Box-B');
  await assert.rejects(assertKnownHost('box-missing'), /not in fleet-hosts/);
  const hosts = await knownHosts({ includeSsh: true });
  assert.deepEqual(hosts.map((h) => [h.name, h.inSshConfig]), [['local', false], ['Box-A', true], ['Box-B', true]]);
  assert.equal(await remote.peer('box-B'), await remote.peer('Box-B'), 'case variants share the same peer');
});

test('callOn sends self aliases to the local dispatcher without opening SSH', async (t) => {
  const spawn = t.mock.method(remote._deps, 'spawn', () => { assert.fail('SSH to self'); });
  const args = { example: true };
  const local = t.mock.fn((op, values) => ({ op, values }));
  for (const host of ['LOCAL', 'localAlias', 'LOCALSHORT']) {
    assert.deepEqual(await remote.callOn(host, 'host.identity', args, local), { op: 'host.identity', values: args });
    assert.equal(await remote.peer(host), null);
  }
  assert.equal(local.mock.callCount(), 3);
  assert.equal(spawn.mock.callCount(), 0);
});
