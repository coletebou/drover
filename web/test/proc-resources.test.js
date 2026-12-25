// core/proc.js run(): what a finished or killed command may leave behind in a process that lives for weeks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run, tryRun } from '../core/proc.js';

const PROC = new URL('../core/proc.js', import.meta.url).href;
const INPUT = 8 << 20;   // far more than a pipe holds, so the write is still under way when the child exits

/** Poll for a condition; the deadline only bounds a failure, a pass ends as soon as it holds. */
async function until(cond, ms) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (cond()) return true; await new Promise((r) => setTimeout(r, 20)); }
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

test('run: after a timeout it stops reading from what the command left running', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drover-proc-'));
  const pidFile = path.join(dir, 'pid'), gone = path.join(dir, 'gone');
  t.after(() => {
    if (existsSync(pidFile) && !existsSync(gone)) try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* it ended */ }
    rmSync(dir, { recursive: true, force: true });
  });
  // Without group only the shell is killed. Its background loop keeps the stdout pipe and writes to it until nobody
  // reads (a failed write, SIGPIPE ignored), then says so in a file; it gives up by itself after 600 rounds.
  const loop = `trap '' PIPE; (i=0; while [ $i -lt 600 ]; do echo line 2>/dev/null || { : > "$2"; exit; }; i=$((i+1)); sleep 0.05; done) & echo $! > "$1"; wait`;
  await assert.rejects(run('sh', ['-c', loop, 'sh', pidFile, gone], { timeoutMs: 1000 }), { timedOut: true });
  assert.ok(existsSync(pidFile), 'the background loop started');
  assert.ok(await until(() => existsSync(gone), 4000), 'the pipe of a timed-out command is still open and being buffered');
});
