import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run } from '../core/proc.js';

// A command that starts a grandchild and then hangs on it, like `claude` waiting on a `security` child that a wedged
// securityd never answers (Mac mini, 2026-11-10). The grandchild's pid lands in a file so the test can check on it.
const hangOnGrandchild = (pidFile) => ['-c', `sleep 30 & echo $! > '${pidFile}'; wait`];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const settle = () => new Promise((r) => setTimeout(r, 200));

async function grandchildAfterTimeout(opts) {
  const dir = await mkdtemp(path.join(tmpdir(), 'drover-proc-'));
  const pidFile = path.join(dir, 'pid');
  const err = await run('sh', hangOnGrandchild(pidFile), { timeoutMs: 300, ...opts }).then(() => null, (e) => e);
  await settle();
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  return { err, pid };
}

test('run() without group: a timeout kills only the child and leaves its grandchild running (the leak)', async () => {
  const { err, pid } = await grandchildAfterTimeout({});
  assert.equal(err?.timedOut, true);
  try { assert.equal(alive(pid), true, 'control: a pid-only kill should leave the grandchild behind'); }
  finally { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
});

test('run() with group: a timeout kills the whole process group, grandchild included', async () => {
  const { err, pid } = await grandchildAfterTimeout({ group: true });
  assert.equal(err?.timedOut, true);
  assert.match(err.message, /timed out after 300ms/);
  assert.equal(alive(pid), false, 'the grandchild must die with its group');
});

test('run() with group still returns output and exit codes normally', async () => {
  const r = await run('sh', ['-c', 'echo hi; echo err >&2'], { group: true });
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, 'hi\n', 'err\n']);
  await assert.rejects(run('sh', ['-c', 'exit 3'], { group: true }), (e) => e.code === 3 && !e.timedOut);
});

test('listAgentsCli pauses the CLI after a timeout, doubling the pause, and resets on success', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'drover-cc-'));
  process.env.CLAUDE_CONFIG_DIR = home;
  await mkdir(path.join(home, 'sessions'), { recursive: true });
  const claude = await import('../core/claude.js');
  claude.resetAgentsCliPause();
  let t = 1_000_000, calls = 0, mode = 'hang';
  const now = () => t;
  const runner = async (file, argv, opts) => {
    calls++;
    assert.equal(file, 'claude'); assert.deepEqual(argv, ['agents', '--json', '--all']);
    assert.equal(opts.group, true, 'claude must run in its own process group');
    assert.equal(opts.env.CLAUDE_CODE_SIMPLE, '1', 'the poll must not read or refresh the login');
    if (mode === 'hang') throw Object.assign(new Error('timed out'), { timedOut: true });
    if (mode === 'fail') throw Object.assign(new Error('exit 1'), { code: 1 });
    return { stdout: JSON.stringify([{ sessionId: 's1' }]) };
  };
  // fresh: the one-minute shared answer is tested below; this test is about the pause.
  const list = () => claude.listAgentsCli({ runner, now, fresh: true });

  assert.deepEqual(await list(), []); assert.equal(calls, 1);
  t += 59_000; assert.deepEqual(await list(), []); assert.equal(calls, 1, 'paused for 1 min after the first timeout');
  t += 2_000; await list(); assert.equal(calls, 2, 'retries once the pause ends');
  t += 119_000; await list(); assert.equal(calls, 2, 'second timeout doubles the pause to 2 min');
  t += 2_000; mode = 'ok';
  assert.deepEqual(await list(), [{ sessionId: 's1' }]); assert.equal(calls, 3);
  mode = 'fail'; await list(); await list(); assert.equal(calls, 5, 'a non-timeout failure does not pause');
  mode = 'hang'; await list(); t += 61_000; await list(); assert.equal(calls, 7, 'success reset the pause back to 1 min');
  for (let i = 0; i < 10; i++) { t += 16 * 60_000; await list(); }
  const before = calls; t += 14 * 60_000; await list(); assert.equal(calls, before, 'pause caps at 15 min');
  t += 2 * 60_000; await list(); assert.equal(calls, before + 1);
  claude.resetAgentsCliPause();
});

test('listAgentsCli runs claude with CLAUDE_CODE_SIMPLE=1 on top of the inherited environment, and does not change this process\'s', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'drover-cc-'));
  process.env.CLAUDE_CONFIG_DIR = home;
  process.env.DROVER_TEST_INHERITED = 'kept';
  delete process.env.CLAUDE_CODE_SIMPLE;
  const claude = await import('../core/claude.js');
  claude.resetAgentsCliPause();
  let seen;
  try {
    await claude.listAgentsCli({ runner: async (_f, _a, opts) => { seen = opts.env; return { stdout: '[]' }; } });
    assert.equal(seen.CLAUDE_CODE_SIMPLE, '1');
    assert.equal(seen.DROVER_TEST_INHERITED, 'kept');
    assert.equal(seen.CLAUDE_CONFIG_DIR, home);
    assert.equal(process.env.CLAUDE_CODE_SIMPLE, undefined);
  } finally { delete process.env.DROVER_TEST_INHERITED; claude.resetAgentsCliPause(); }
});

test('listAgentsCli shares one run between concurrent callers and keeps its answer for a minute; fresh runs again', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'drover-cc-'));
  process.env.CLAUDE_CONFIG_DIR = home;
  const claude = await import('../core/claude.js');
  claude.resetAgentsCliPause();
  let t = 5_000_000, calls = 0, mode = 'ok';
  const now = () => t;
  let release;
  const gate = new Promise((r) => { release = r; });
  const runner = async () => {
    calls++;
    await gate;
    if (mode === 'fail') throw Object.assign(new Error('exit 1'), { code: 1 });
    return { stdout: JSON.stringify([{ sessionId: `s${calls}` }]) };
  };
  const list = (extra) => claude.listAgentsCli({ runner, now, ...extra });

  const callers = Promise.all([list(), list(), list()]);   // three peers at once, while the first run is still going
  release();
  assert.deepEqual(await callers, [[{ sessionId: 's1' }], [{ sessionId: 's1' }], [{ sessionId: 's1' }]]);
  assert.equal(calls, 1, 'concurrent callers share one run');

  t += 59_000; assert.deepEqual(await list(), [{ sessionId: 's1' }]); assert.equal(calls, 1, 'answer kept for a minute');
  assert.deepEqual(await list({ fresh: true }), [{ sessionId: 's2' }]); assert.equal(calls, 2, 'fresh runs again');
  t += 59_000; assert.deepEqual(await list(), [{ sessionId: 's2' }]); assert.equal(calls, 2, 'and its answer is the one shared now');
  t += 2_000; assert.deepEqual(await list(), [{ sessionId: 's3' }]); assert.equal(calls, 3, 'a run starts again once the minute is up');

  mode = 'fail'; t += 61_000;
  assert.deepEqual(await list(), []); assert.deepEqual(await list(), []); assert.equal(calls, 4, 'a failed run is shared too, not repeated on every poll');
  claude.resetAgentsCliPause();
});
