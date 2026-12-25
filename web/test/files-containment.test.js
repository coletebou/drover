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
  'credentials.bak', 'aws-credentials.ini', 'aws_credentials.yml', 'auth.json.bak', 'credentials.json.old', 'server.key~', 'application_default_credentials.json', 'credentials.json', '.credentials.json',
  // copies: by hand, by a file manager, by an editor
  'credentials-backup.json', 'credentials 2.json', 'credentials copy.json', 'credentials copy 2.json', 'credentials (1).json', 'Copy of credentials.json', 'auth-backup.json', 'auth 2.json',
  'credentials.json.20261201', 'credentials.json.bak1', 'credentials.json.bak-20261201', 'credentials.json.bak-before-move', 'auth.json.20261201', 'auth.json.tmp', 'auth.json.disabled',
  'credentials.json.bak-20261201T101500Z', 'credentials.json.20261201T101500Z', 'credentials.json.2026-12-01T10-15-00Z', 'credentials.json.2026-12-01T10:15:00Z', 'credentials.json.bak-2026-12-01T10-15-00Z',
  'auth.json.new', 'credentials-test.json', 'credentials-config.json', 'credentials-prod.json', 'credentials.prod.toml', 'aws_credentials_prod.ini', 'credentials-prod.json.bak',
  // Windows Explorer, GNOME Files, Firefox, cp --backup=numbered and Emacs, and a long note after .bak
  'credentials - Copy.json', 'auth - Copy (2).json', 'credentials (copy).json', 'auth (Copy 2).json', 'auth (another copy).json', 'auth (3rd copy).json', 'credentials(1).json', 'credentials_(1).json', 'Copy of auth.json',
  'Copy of Copy of auth.json', 'Copy (2) of auth.json', 'Copy (2) of Copy of id_rsa',
  // `.bak` earlier in the name, and the word that matters after it
  'server.bak-20261201-aws-credentials.json', 'notes.bak_from_the_old_laptop_credentials.json', 'app.bak-aws-credentials.json', 'server.bak-20261201-aws-credentials copy 2.json', 'credentials.bak-credentials x.json',
  'auth.json.~1~', 'credentials.json.~12~', 'credentials.json.bak-20261201-before-the-big-migration',
  'credentials.old.toml', 'credentials.local.yaml', 'credentials-backup', 'id_rsa.old', '.netrc.bak',
  '#auth.json#', 'auth.json.swp', '.auth.json.swp', '.auth.json.swo', '.auth.json.un~', '.credentials.json.swp', '.id_ed25519.swp'];
const ORDINARY_FILES = ['credentials.md', 'credentials.js', 'credentials.sh', 'credentials.test.js', 'credentials.md.bak', 'credentials-2.md', 'credentials-setup.sh', 'show-credentials', 'rotate-credentials.yml',
  'pick-credentials.test.js', 'README.old', 'notes.md.bak', 'notes.txt.bak', 'settings.json.bak', 'settings.json.20261201', 'settings.json.20261201T101500Z', 'settings.local.json', '.notes.md.swp', '#notes.md#',
  'auth-flow.json', 'authentication.json', 'oauth.json', 'authors.json.bak', 'author 2.json', 'credential-helper.json', 'credentials.example.toml',
  'credentials-notes.txt', 'credentials-readme.txt', 'credentials-schema.json', 'credentials-rotation.yml', 'credentials-setup.yml', 'credentials-check.yml', 'credentials-policy.yaml', 'credentials-helper.json',
  'credentials - Copy.md', 'notes (copy).md', 'Copy of notes.md', 'Copy of Copy of notes.md', 'settings.bak-20261201-from-old-laptop.json', 'notes.bak_from_the_old_laptop.md', 'settings - Copy.json', 'settings(1).json', 'settings.json.~1~',
  'credentials.dist.toml', 'settings.json.2026-12-01T10-15-00Z', 'notes.2026-12-01.md'];

describe('files containment', () => {
  let home; const realHome = process.env.HOME; const realAppend = files._deps.appendEvent;
  const at = (...p) => path.join(home, ...p);
  before(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'drover-files-'));
    process.env.HOME = home;
    files._deps.appendEvent = async (ev) => ({ id: 'f-1', ...ev });
    for (const d of [['.dotfiles', 'aws'], ['.claude', 'skills', 'credentials'], ['.claude', 'skills', 'credential-helper'], ['.codex'], ['code', 'webapp'], ['.claude-other'], ['outside', 'sub']]) await mkdir(at(...d), { recursive: true });
    for (const n of [...CREDENTIAL_FILES, ...ORDINARY_FILES]) await writeFile(at('.dotfiles', 'aws', n), MARK);
    await writeFile(at('.claude', 'skills', 'credentials', 'SKILL.md'), 'how to pick one\n');
    await writeFile(at('.claude', 'skills', 'credential-helper', 'SKILL.md'), 'helper\n');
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
    assert.equal((await files.read({ path: '~/.claude/skills/credential-helper/SKILL.md' })).text, 'helper\n');
  });
  test('a directory named credentials still shows in list and find', async () => {
    assert.ok((await files.list({ dir: '~/.claude/skills' })).entries.some((e) => e.name === 'credentials' && e.type === 'dir'));
    assert.deepEqual((await files.list({ dir: '~/.claude/skills/credentials' })).entries.map((e) => e.name), ['SKILL.md']);
    assert.deepEqual((await files.find({ query: 'skills credentials' })).items.map((i) => i.name), ['SKILL.md']);
  });

  test('no `.bak` note, whatever it says, hides that a name is a credentials file', () => {
    let seed = 20261201; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const words = ['credentials', 'credential', 'auth', 'token', 'secret', 'key', 'aws', 'old', 'copy', '2', '20261201', 'from', 'the', 'laptop', 'x', 'before'];
    const note = (max) => { let t = ''; for (let n = rnd(9); n > 0; n--) t += ['-', '_', ' '][rnd(3)] + words[rnd(words.length)]; return t.slice(0, rnd(max + 1)); };
    const known = CREDENTIAL_FILES.filter((n) => !n.startsWith('#'));
    const visible = [];
    for (let i = 0; i < 1500; i++) {
      for (const n of [`${known[rnd(known.length)]}.bak${note(40)}`, `credentials.bak${note(40)}.json`, `auth.bak${note(40)}.json`, `server.bak${note(45)}-aws-credentials.json`, `server.bak${note(45)}_credentials copy 2.toml`]) {
        if (!files.secretLooking(path.join(home, '.claude', n))) visible.push(n);
      }
    }
    assert.deepEqual(visible, []);
  });

  /** The quickest of up to five runs, in ms: on a loaded machine any single run can sit waiting for a CPU. Stops at a quick one, or after 2 s. */
  const quickest = async (fn) => {
    let best = Infinity; const began = performance.now();
    for (let i = 0; i < 5 && best > 50 && performance.now() - began < 2000; i++) { const t = performance.now(); await fn(); best = Math.min(best, performance.now() - t); }
    return best;
  };
  const KB100 = 100 * 1024;
  for (const [label, name] of [['~ repeated, then x', '~'.repeat(KB100) + 'x'], ['.bak repeated, then x', '.bak'.repeat(KB100 / 4) + 'x'], ['.bak repeated', '.bak'.repeat(KB100 / 4)],
    ['~ repeated', '~'.repeat(KB100)], ['a repeated', 'a'.repeat(KB100)], ['-credentials repeated, then .x', '-credentials'.repeat(KB100 / 12) + '.x'], ['-2 repeated, then .json', '-2'.repeat(KB100 / 2) + '.json']]) {
    test(`a 100 KB name is judged in linear time: ${label}`, async () => {
      const full = path.join(home, '.claude', name);
      const judged = await quickest(() => files.secretLooking(full));
      assert.ok(judged < 500, `secretLooking took ${Math.round(judged)} ms`);
      const read = await quickest(() => assert.rejects(() => files.read({ path: `~/.claude/${name}` }), /not found|looks like a secret/));
      assert.ok(read < 500, `files.read took ${Math.round(read)} ms`);
    });
  }

  test('a name far past what a file system allows costs next to nothing, and is just not found', async () => {
    const MB2 = 2 * 1024 * 1024;
    const names = ['-2'.repeat(MB2 / 2) + '.json', '.bak'.repeat(MB2 / 4) + 'x', '~'.repeat(MB2) + 'x', 'a'.repeat(MB2)];
    const full = names.map((n) => path.join(home, '.claude', n));   // joining 2 MB costs more than judging it
    const took = await quickest(() => { for (const p of full) files.secretLooking(p); });
    assert.ok(took < 200, `four names took ${Math.round(took)} ms`);
    await assert.rejects(() => files.read({ path: `~/.claude/${'a'.repeat(300)}.md` }), /^Error: not found: ~/);
    await assert.rejects(() => files.read({ path: '~/.claude/missing.md' }), /^Error: not found: ~\/\.claude\/missing\.md$/);
    await refused(() => files.read({ path: `~/.claude/${'a'.repeat(300)}.key` }), /looks like a secret/);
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
