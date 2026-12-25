// How many tmux processes a listing starts, and what it answers when tmux fails: a fake tmux on PATH logs each call.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { listWindows, paneTtys, SEP } from '../core/tmux.js';

const WINDOW = ['work', '3', '@12', 'build', '1', '2', '%7', '4242', 'node', '/srv/demo', '1700000000', '1', 'busy', 'a gist'].join(SEP);
const PANE = ['/dev/pts/3', 'work:@12', '%7'].join(SEP);
const LISTINGS = [['list-windows', listWindows], ['list-panes', paneTtys]];
const PATH = process.env.PATH;
let dir, log;

/** The fake tmux: `probe` is the shell body of list-sessions, `list` of the listings. */
const fake = (probe, list) => writeFile(path.join(dir, 'tmux'), `#!/bin/sh
echo "$1" >> '${log}'
case "$1" in
  list-sessions) ${probe} ;;
  *) ${list} ;;
esac
`, { mode: 0o755 });
const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean);
const fail = (msg) => `echo '${msg}' >&2; exit 1`;

before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'drover-spawns-')); log = path.join(dir, 'calls'); });
beforeEach(async () => { process.env.PATH = `${dir}:${PATH}`; await writeFile(log, ''); });
after(async () => { process.env.PATH = PATH; await rm(dir, { recursive: true, force: true }); });

test('a listing is one tmux process, with every field', async () => {
  await fake('echo work', `if [ "$1" = list-windows ]; then echo '${WINDOW}'; else echo '${PANE}'; fi`);
  assert.deepEqual(await listWindows(), [{
    target: 'work:3', session: 'work', index: 3, windowId: '@12', name: 'build', active: true, panes: 2, paneId: '%7', panePid: 4242,
    cmd: 'node', cwd: '/srv/demo', activityTs: 1700000000000, sessionAttached: true, aiGist: 'a gist', aiState: 'busy',
  }]);
  assert.deepEqual(await paneTtys(), [{ tty: '/dev/pts/3', window: 'work:@12', paneId: '%7' }]);
  assert.deepEqual(await calls(), ['list-windows', 'list-panes']);
});

test('no tmux server is an empty listing, still one process', async () => {
  for (const msg of ['no server running on /tmp/tmux-1000/default', 'error connecting to /tmp/tmux-1000/default (No such file or directory)']) {
    await fake(fail(msg), fail(msg));
    for (const [cmd, list] of LISTINGS) {
      await writeFile(log, '');
      assert.deepEqual(await list(), []);
      assert.deepEqual(await calls(), [cmd]);
    }
  }
});

test('another failure throws while the server is up, and is an empty listing once it is gone', async () => {
  for (const [, list] of LISTINGS) {
    await fake('echo work', fail('no current target'));
    await assert.rejects(list(), /no current target/);
    await fake(fail('no server running on /tmp/tmux-1000/default'), fail('server exited unexpectedly'));
    assert.deepEqual(await list(), []);
  }
});

test('no tmux on PATH is an empty listing', async () => {
  process.env.PATH = path.join(dir, 'nothing-here');
  for (const [, list] of LISTINGS) assert.deepEqual(await list(), []);
});
