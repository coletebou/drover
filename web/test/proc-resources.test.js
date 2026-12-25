// core/proc.js run(): what a finished or killed command may leave behind in a process that lives for weeks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { run, tryRun } from '../core/proc.js';

const PROC = new URL('../core/proc.js', import.meta.url).href;
const INPUT = 8 << 20;   // far more than a pipe holds, so the write is still under way when the child exits

const realSetTimeout = setTimeout, realClearTimeout = clearTimeout;   // polling goes on while a test mocks the global one

/** Poll for a condition; the deadline only bounds a failure, a pass ends as soon as it holds. */
async function until(cond, ms) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (cond()) return true; await new Promise((r) => realSetTimeout(r, 20)); }
  return cond();
}

/** Run a module in a process of its own, as the daemon would: an error event nobody hears ends it. */
const inOwnProcess = (code) => new Promise((resolve) => {
  execFile(process.execPath, ['--input-type=module', '-e', code], { timeout: 20_000 }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
});

test('run: a command that exits without reading its input does not end the calling process', async () => {
  const r = await inOwnProcess(`
    import { run } from ${JSON.stringify(PROC)};
    const input = 'x'.repeat(${INPUT});
    const ok = await run('sh', ['-c', 'echo out; exit 0'], { input });
    const bad = await run('sh', ['-c', 'echo refused >&2; exit 3'], { input }).catch((e) => e);
    console.log(JSON.stringify({ ok, bad: { name: bad.constructor.name, code: bad.code, stderr: bad.stderr } }));
  `);
  assert.equal(r.code, 0, `the caller died: ${r.stderr.slice(0, 600)}`);
  // The command's own exit still decides the answer, not the failed write.
  assert.deepEqual(JSON.parse(r.stdout), { ok: { code: 0, stdout: 'out\n', stderr: '' }, bad: { name: 'ProcError', code: 3, stderr: 'refused' } });
});

test('run: input reaches a command that does read it, whole', async () => {
  const { stdout } = await run('wc', ['-c'], { input: 'x'.repeat(INPUT) });
  assert.equal(Number(stdout), INPUT);
});

test('run: a missing command with input is still a rejection', async () => {
  await assert.rejects(run('drover-no-such-command', [], { input: 'x'.repeat(INPUT) }), { code: 'ENOENT' });
  assert.equal((await tryRun('drover-no-such-command', [], { input: 'x' })).code, -1);
});

test('run: out of file descriptors, when the child comes without pipes, is a rejection', async (t) => {
  // Node's own spawn runs up to the system call, which answers EMFILE here: no descriptor is used up, and the child
  // it hands back is the real one for that failure (no pid, no pipes, an 'error' on the next tick).
  const spawn = ChildProcess.prototype.spawn, armed = new Set();
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) { this._handle.spawn = () => -constants.errno.EMFILE; return spawn.call(this, options); });
  t.mock.method(globalThis, 'setTimeout', (...a) => { const timer = realSetTimeout(...a); armed.add(timer); return timer; });
  t.mock.method(globalThis, 'clearTimeout', (timer) => { armed.delete(timer); realClearTimeout(timer); });
  t.after(() => { for (const timer of armed) realClearTimeout(timer); });
  for (const group of [false, true]) {
    await assert.rejects(run('sh', ['-c', 'exit 0'], { input: 'x', group }), { code: 'EMFILE', syscall: 'spawn sh' });
    assert.equal(armed.size, 0, 'the timeout is disarmed');
  }
});

test('run: after a timeout it stops reading from what the command left running', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drover-proc-'));
  const pidFile = path.join(dir, 'pid'), gone = path.join(dir, 'gone');
  const loopPid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0);   // 0 until it is written
  t.after(() => {
    const pid = loopPid();
    if (pid > 1 && !existsSync(gone)) try { process.kill(pid, 'SIGKILL'); } catch { /* it ended */ }
    rmSync(dir, { recursive: true, force: true });
  });
  // Without group only the shell is killed. Its background loop keeps the stdout pipe and writes to it until nobody
  // reads (a failed write, SIGPIPE ignored), then says so in a file; it gives up by itself after 600 rounds.
  const loop = `trap '' PIPE; (i=0; while [ $i -lt 600 ]; do echo line 2>/dev/null || { : > "$2"; exit; }; i=$((i+1)); sleep 0.05; done) & echo $! > "$1"; wait`;
  // The timeout fires when the loop is known to run, however long a busy machine takes to start it.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = assert.rejects(run('sh', ['-c', loop, 'sh', pidFile, gone], { timeoutMs: 1000 }), { timedOut: true });
  const started = await until(() => loopPid() > 1, 10_000);
  t.mock.timers.tick(1000); t.mock.timers.reset();
  await call;
  assert.ok(started, 'the background loop started');
  assert.ok(await until(() => existsSync(gone), 10_000), 'the pipe of a timed-out command is still open and being buffered');
});
