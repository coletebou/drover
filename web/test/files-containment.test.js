// What files.* keeps in and out: credential files under every usual name (not only
// credentials.json), symlinks out of the roots at the leaf and mid-path, and
// siblings that share a root's prefix. Everything lives in a temp home.
import './isolate-cache.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as files from '../core/files.js';

const MARK = 'EXAMPLE_private_value';
const CREDENTIAL_FILES = ['credentials', '.credentials', 'credential', 'credentials.toml', 'credentials.yaml', 'credentials.ini', 'Credentials.csv',
  'credentials.bak', 'aws-credentials.ini', 'auth.json.bak', 'credentials.json.old', 'server.key~', 'application_default_credentials.json', 'credentials.json', '.credentials.json'];
const ORDINARY_FILES = ['credentials.md', 'credentials.js', 'credentials-setup.sh', 'show-credentials', 'notes.md.bak', 'pick-credentials.test.js'];

describe('files containment', () => {
  let home; const realHome = process.env.HOME; const realAppend = files._deps.appendEvent;
  const at = (...p) => path.join(home, ...p);
  before(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'drover-files-'));
    process.env.HOME = home;
    files._deps.appendEvent = async (ev) => ({ id: 'f-1', ...ev });
    for (const d of [['.dotfiles', 'aws'], ['.claude', 'skills', 'credentials'], ['.codex'], ['code', 'webapp'], ['.claude-other'], ['outside', 'sub']]) await mkdir(at(...d), { recursive: true });
    for (const n of [...CREDENTIAL_FILES, ...ORDINARY_FILES]) await writeFile(at('.dotfiles', 'aws', n), MARK);
    await writeFile(at('.claude', 'skills', 'credentials', 'SKILL.md'), 'how to pick one\n');
    await writeFile(at('.claude-other', 'notes.md'), MARK);
    await writeFile(at('outside', 'target.md'), MARK);
    await symlink(at('outside'), at('.claude', 'out'));
    await symlink(at('outside', 'target.md'), at('code', 'webapp', 'CLAUDE.md'));
    await symlink(at('.dotfiles', 'aws', 'credentials'), at('.claude', 'plain.md'));
  });
  after(async () => {
    process.env.HOME = realHome; files._deps.appendEvent = realAppend;
    await rm(home, { recursive: true, force: true });
  });

  /** The op must refuse, and its message must not carry what the file holds. */
  const refused = (fn, re) => assert.rejects(fn, (e) => { assert.match(e.message, re); assert.ok(!e.message.includes(MARK)); return true; });

  for (const name of CREDENTIAL_FILES) test(`${name} is refused for reading and writing`, async () => {
    const p = `~/.dotfiles/aws/${name}`;
    await refused(() => files.read({ path: p }), /looks like a secret/);
    await refused(() => files.write({ path: p, content: 'x' }), /looks like a secret/);
    assert.equal(await readFile(at('.dotfiles', 'aws', name), 'utf8'), MARK, 'left alone');
  });
  test('a harmless-looking link to a credentials file is refused too', () => refused(() => files.read({ path: '~/.claude/plain.md' }), /looks like a secret/));
  test('list and find leave credential files out and keep docs and code about credentials', async () => {
    const listed = (await files.list({ dir: '~/.dotfiles/aws' })).entries.map((e) => e.name).sort();
    assert.deepEqual(listed, [...ORDINARY_FILES].sort());
    const found = (await files.find({ query: 'aws credential' })).items.map((i) => i.name).sort();
    assert.deepEqual(found, ORDINARY_FILES.filter((n) => n.includes('credential')).sort());
    for (const n of ORDINARY_FILES) assert.equal((await files.read({ path: `~/.dotfiles/aws/${n}` })).text, MARK);
    assert.equal((await files.read({ path: '~/.claude/skills/credentials/SKILL.md' })).text, 'how to pick one\n');
  });
  test('a directory named credentials still shows in list and find', async () => {
    assert.ok((await files.list({ dir: '~/.claude/skills' })).entries.some((e) => e.name === 'credentials' && e.type === 'dir'));
    assert.deepEqual((await files.list({ dir: '~/.claude/skills/credentials' })).entries.map((e) => e.name), ['SKILL.md']);
    assert.deepEqual((await files.find({ query: 'skills credentials' })).items.map((i) => i.name), ['SKILL.md']);
  });

  test('a linked directory inside a root does not open what it points to', async () => {
    await refused(() => files.read({ path: '~/.claude/out/target.md' }), /resolves outside/);
    await refused(() => files.list({ dir: '~/.claude/out' }), /resolves outside/);
    await refused(() => files.write({ path: '~/.claude/out/target.md', content: 'x' }), /resolves outside/);
    await refused(() => files.write({ path: '~/.claude/out/sub/new.md', content: 'x', create: true }), /resolves outside/);
    assert.deepEqual(await readdir(at('outside', 'sub')), []);
    assert.equal(await readFile(at('outside', 'target.md'), 'utf8'), MARK);
    assert.deepEqual((await files.find({ query: 'target.md' })).items, []);
  });
  test('a repo CLAUDE.md that links outside is refused', () => refused(() => files.read({ path: '~/code/webapp/CLAUDE.md' }), /resolves outside/));
  test('a sibling that shares a root\'s prefix is outside', async () => {
    await refused(() => files.read({ path: '~/.claude-other/notes.md' }), /outside the editable roots/);
    await refused(() => files.list({ dir: '~/.claude-other' }), /outside the editable roots/);
  });
  test('empty names and NUL bytes are refused', async () => {
    await refused(() => files.read({ path: ' ' }), /non-empty/);
    await refused(() => files.read({ path: '~/.claude/a\0.md' }), /NUL/);
  });
});
