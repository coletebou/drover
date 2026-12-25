// core/proc.js (and core/remote.js, which spawns by itself): what a command that ended, was killed or could not be
// started may do to a process that lives for weeks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run, tryRun } from '../core/proc.js';

const PROC = new URL('../core/proc.js', import.meta.url).href;
const REMOTE = new URL('../core/remote.js', import.meta.url).href;
const INPUT = 8 << 20;   // far more than a pipe holds, so the write is still under way when the child exits

const realSetTimeout = setTimeout;   // polling goes on while a test mocks the global one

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

/**
 * Run a module body in a Node process of its own that may hold 128 descriptors (a limit set in that process only), and
 * return what it reports. exhaust() opens files until none is left and checks that spawn then fails as it does there
 * (EMFILE, no pipes); release() closes them. Skips the test, with the reason, and returns null where that state cannot
 * be reached: no sh, a limit that cannot be set or is not kept, a spawn that fails some other way.
 */
async function outOfDescriptors(t, body, env = {}) {
  const code = `
    import { closeSync, openSync } from 'node:fs';
    import { spawn } from 'node:child_process';
    const uncaught = [], held = [];
    process.on('uncaughtException', (e) => uncaught.push(e.message));
    const report = (o) => { release(); process.stdout.write(JSON.stringify(o), () => process.exit(0)); return new Promise(() => {}); };
    const release = () => { for (const fd of held.splice(0)) closeSync(fd); };
    const turns = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    const armed = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;
    const said = (e) => ({ name: e.constructor.name, code: e.code, message: e.message });
    async function exhaust() {
      let full = null;
      while (!full && held.length < 1000) try { held.push(openSync(process.execPath)); } catch (e) { full = e.code; }
      if (full !== 'EMFILE') await report({ skip: 'the descriptor limit was not kept: ' + (full ?? held.length + ' files open') });
      let how;
      try { const c = spawn('true', [], { stdio: ['pipe', 'pipe', 'pipe'] }); how = await new Promise((r) => { c.on('error', (e) => r(e.code)); c.on('close', () => r('no error')); }); } catch (e) { how = 'thrown ' + e.code; }
      if (how !== 'EMFILE') await report({ skip: 'spawn without descriptors ends otherwise here: ' + how });
    }
    ${body}`;
  const r = await new Promise((resolve) => {
    execFile('sh', ['-c', 'ulimit -n 128 2>/dev/null || exit 77; exec "$0" "$@"', process.execPath, '--input-type=module', '-e', code], { timeout: 20_000, env: { ...process.env, ...env } },
      (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
  });
  if (r.code === 'ENOENT' || r.code === 77) { t.skip(r.code === 77 ? 'sh cannot set ulimit -n here' : 'no sh here'); return null; }
  assert.equal(r.code, 0, `the caller died: ${r.stderr.slice(0, 600)}`);
  const out = JSON.parse(r.stdout);
  if (out.skip) { t.skip(out.skip); return null; }
  return out;
}

const EMFILE = { name: 'Error', code: 'EMFILE', message: 'spawn true EMFILE' };

test('run, out of file descriptors: a rejection with the spawn error, its timer cleared and nothing uncaught', async (t) => {
  const r = await outOfDescriptors(t, `
    const { run } = await import(${JSON.stringify(PROC)});
    await exhaust();
    const alone = await run('true', [], { input: 'x' }).then(() => 'resolved', said);
    const group = await run('true', [], { group: true }).then(() => 'resolved', said);
    await turns();
    await report({ alone, group, armed: armed(), uncaught });`);
  if (r) assert.deepEqual(r, { alone: EMFILE, group: EMFILE, armed: 0, uncaught: [] });
});

test('runCapped, out of file descriptors: the same rejection', async (t) => {
  const r = await outOfDescriptors(t, `
    const { runCapped } = await import(${JSON.stringify(PROC)});
    await exhaust();
    const capped = await runCapped('true', [], { input: 'x' }).then(() => 'resolved', said);
    await turns();
    await report({ capped, armed: armed(), uncaught });`);
  if (r) assert.deepEqual(r, { capped: EMFILE, armed: 0, uncaught: [] });
});

test('startLines, out of file descriptors: an exit, once, and what its caller writes meanwhile is discarded', async (t) => {
  const r = await outOfDescriptors(t, `
    const { startLines } = await import(${JSON.stringify(PROC)});
    await exhaust();
    const exits = []; let stderr = '', thrown = null, written = 0;
    try {
      const child = startLines('true', [], { onStderr: (d) => { stderr += d; }, onExit: (...a) => exits.push(a) });
      child.stdin.write('request\\n', (e) => { if (!e) written++; });   // the callers write at once, before any event
      await turns();   // from here on it is like any command that ended: a write fails, quietly
      child.stdin.write('later\\n');
      child.stdin.end('last\\n');
      child.stdin.write('after the end\\n');
    } catch (e) { thrown = said(e); }
    await turns();
    await report({ thrown, exits, stderr, written, uncaught });`);
  if (r) assert.deepEqual(r, { thrown: null, exits: [[null, 'EMFILE']], stderr: 'true: spawn true EMFILE\n', written: 1, uncaught: [] });
});

test('a remote peer, out of file descriptors: the call is a rejection and the next one gets a fresh child', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drover-proc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'dotfiles', 'claude'), { recursive: true });
  writeFileSync(path.join(dir, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'box-a\n');
  // Never ssh: a local command stands in for it, then a shell that answers the peer's second request.
  const r = await outOfDescriptors(t, `
    const remote = await import(${JSON.stringify(REMOTE)});
    remote._deps.spawn = (file, argv, opts) => spawn('true', [], opts);
    const peer = await remote.peer('box-a');
    await exhaust();
    let first;
    try { first = await peer.call('host.version').then(() => 'resolved', (e) => 'rejected: ' + e.message); } catch (e) { first = 'thrown: ' + e.message; }
    await turns();
    const left = armed();
    release();
    remote._deps.spawn = (file, argv, opts) => spawn('sh', ['-c', 'read -r line; echo \\'{"id":2,"ok":true,"result":"back"}\\''], opts);
    let second;
    try { second = await peer.call('host.version'); } catch (e) { second = 'failed: ' + e.message; }
    await report({ first, left, second, uncaught });`,
  { DROVER_CACHE: path.join(dir, 'cache'), DROVER_DOTFILES: path.join(dir, 'dotfiles'), DROVER_EVENTS: path.join(dir, 'dotfiles', 'claude', 'drover-events.jsonl') });
  if (r) assert.deepEqual(r, { first: 'rejected: ssh box-a drover rpc is not running', left: 0, second: 'back', uncaught: [] });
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
