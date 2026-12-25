// Uploads stay in their session's folder, never replace or lose one another, and
// uploads.remove deletes only what is under the uploads root. Temp dirs only.
import './isolate-cache.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as uploads from '../core/uploads.js';

const b64 = (s) => Buffer.from(s).toString('base64');

describe('uploads containment', () => {
  let base; let root; const prev = process.env.DROVER_UPLOADS; const realAppend = uploads._deps.appendEvent;
  before(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'drover-uploads-')));
    root = path.join(base, 'uploads');
    await mkdir(root); await mkdir(path.join(base, 'uploads-other')); await mkdir(path.join(base, 'outside'));
    await writeFile(path.join(base, 'uploads-other', 'keep.txt'), 'keep');
    await writeFile(path.join(base, 'outside', 'keep.txt'), 'keep');
    process.env.DROVER_UPLOADS = root;
    uploads._deps.appendEvent = async (ev) => ev;
  });
  after(async () => {
    if (prev === undefined) delete process.env.DROVER_UPLOADS; else process.env.DROVER_UPLOADS = prev;
    uploads._deps.appendEvent = realAppend;
    await rm(base, { recursive: true, force: true });
  });

  test('files of one name uploaded at the same moment are all kept', async () => {
    const bodies = Array.from({ length: 8 }, (_, i) => `picture ${i}`);
    const done = await Promise.all(bodies.map((b) => uploads.put({ session: 'paste', name: 'image.png', mime: 'image/png', data: b64(b) })));
    assert.equal(new Set(done.map((r) => r.path)).size, bodies.length, 'a path each');
    assert.deepEqual(await Promise.all(done.map((r) => readFile(r.path, 'utf8'))), bodies);
  });
  test('no name climbs out of the session folder', async () => {
    for (const name of ['../../x.txt', '..\\..\\x.txt', '/srv/data/x.txt', '..', '.', '', 'a/..', 'x\0.txt', '\u2025/x.txt', '..\uff0f..\uff0fx.txt']) {
      const r = await uploads.put({ session: 'names', name, data: b64('x') });
      assert.equal(path.dirname(r.path), path.join(root, 'names'), JSON.stringify(name));
    }
    for (const session of ['..', '.', '/', '../..']) await assert.rejects(() => uploads.put({ session, name: 'x.txt', data: b64('x') }), /session/);
  });
  test('a session folder that links out of the root is refused', async () => {
    await symlink(path.join(base, 'outside'), path.join(root, 'linked'));
    await assert.rejects(() => uploads.put({ session: 'linked', name: 'x.txt', data: b64('x') }), /escapes the uploads root/);
    await assert.rejects(() => uploads.remove({ path: path.join(root, 'linked', 'keep.txt') }), /not an upload/);
    assert.ok(existsSync(path.join(base, 'outside', 'keep.txt')));
  });
  test('remove refuses a sibling that shares the root\'s prefix, a traversal and the root itself', async () => {
    for (const p of [path.join(base, 'uploads-other', 'keep.txt'), `${root}/../outside/keep.txt`, root, `${root}/`, `${root}/nope.txt`]) {
      await assert.rejects(() => uploads.remove({ path: p }), /not an upload/, p);
    }
    assert.ok(existsSync(path.join(base, 'uploads-other', 'keep.txt')) && existsSync(path.join(base, 'outside', 'keep.txt')));
  });
});
