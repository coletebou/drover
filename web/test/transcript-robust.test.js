// Transcript shapes a live session really writes that the exporter has to survive (core/transcript-export.js,
// core/toolcalls.js): whether a Codex call failed, read from the header of its output and never from what the command
// printed; lines that are not records; calls and results without their other half. Synthetic files in a temp dir.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as tx from '../core/transcript-export.js';
import { codexOutputFailed } from '../core/toolcalls.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-tx-robust-'));
after(() => rm(tmp, { recursive: true, force: true }));
const L = (o) => JSON.stringify(o);
const file = async (name, lines) => { const f = path.join(tmp, name); await writeFile(f, lines.map((l) => (typeof l === 'string' ? l : L(l))).join('\n') + '\n'); return f; };
const call = (id) => ({ type: 'response_item', payload: { type: 'function_call', name: 'shell_command', call_id: id, arguments: L({ command: 'npm test' }) } });
const output = (id, out, type = 'function_call_output') => ({ type: 'response_item', payload: { type, call_id: id, output: out } });

test('codex: a call that failed is an error in every header Codex writes, not only the unified exec one', async () => {
  const f = await file('failed.jsonl', [
    { type: 'session_meta', payload: { id: 't' } },
    call('shell'), output('shell', 'Exit code: 1\nWall time: 0.4 seconds\nOutput:\n1 failing'),
    call('exec'), output('exec', 'Chunk ID: 0a1b2c\nWall time: 0.4000 seconds\nProcess exited with code 1\nOriginal token count: 3\nOutput:\n1 failing'),
    call('json'), output('json', L({ output: '1 failing', metadata: { exit_code: 1, duration_seconds: 0.4 } }), 'custom_tool_call_output'),
    call('blocks'), output('blocks', [{ type: 'input_text', text: 'Exit code: 127\nWall time: 0 seconds\nOutput:\nnot found' }]),
  ]);
  const r = await tx.readEntries(f, 'codex', { format: 'full' });
  assert.deepEqual(r.entries.filter((e) => e.role === 'result').map((e) => [e.id, e.isError]), [['shell', true], ['exec', true], ['json', true], ['blocks', true]]);
});

test('codex: a call that succeeded is no error, whatever the output it printed says', async () => {
  const log = 'job 7 log:\nProcess exited with code 1\nExit code: 2';
  const f = await file('passed.jsonl', [
    { type: 'session_meta', payload: { id: 't' } },
    call('shell'), output('shell', `Exit code: 0\nWall time: 0.1 seconds\nTotal output lines: 3\nOutput:\n${log}`),
    call('json'), output('json', L({ output: log, metadata: { exit_code: 0, duration_seconds: 0.1 } })),
    call('running'), output('running', `Chunk ID: 0a1b2c\nWall time: 10.0 seconds\nProcess running with session ID 42\nOutput:\n${log}`),
    call('bare'), output('bare', log),
  ]);
  const r = await tx.readEntries(f, 'codex', { format: 'full' });
  assert.deepEqual(r.entries.filter((e) => e.role === 'result').map((e) => [e.id, e.isError]), [['shell', false], ['json', false], ['running', false], ['bare', false]]);
});

test('codexOutputFailed takes any output: none, JSON that is no command result, a signal\'s negative code', () => {
  for (const t of [null, undefined, '', 'null', '{"exit_code":', '[1]', '{"metadata":null}', '{"output":"x"}']) assert.equal(codexOutputFailed(t), false, String(t));
  assert.equal(codexOutputFailed('Process exited with code -1\nOutput:\n'), true);
});

test('a result with no call, a call with no result and a reused id stay in file order, none dropped or doubled', async () => {
  const use = (id, command) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const res = (id, content) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const f = await file('pairs.jsonl', [res('gone', 'from before'), '', 'null', '7', use('a', 'one'), res('a', 'out one'), use('a', 'two'),
    res('a', [{ type: 'text', text: 'out two' }, { type: 'image', source: {} }]), use('open', 'three')]);
  const want = [['result', 'gone', 'from before'], ['tool', 'a', 'one'], ['result', 'a', 'out one'], ['tool', 'a', 'two'], ['result', 'a', 'out two\n[image]'], ['tool', 'open', 'three']];
  for (const limit of [-1, 0, 1, 2, 5, 6, 100]) {
    const got = []; let since = 0;
    for (let n = 0; ; n++) { const r = await tx.readEntries(f, 'claude', { format: 'full', since, limit }); got.push(...r.entries); since = r.offset; if (!r.more) break; assert.ok(n < 20); }
    assert.deepEqual(got.map((e) => [e.role, e.id, e.text ?? e.input.command]), want, `limit ${limit}`);
  }
});

test('a line that is JSON but no record does not stop the engine being told or a rollout\'s head being read', async () => {
  const f = await file('null-first.jsonl', ['null', '7', { type: 'session_meta', payload: { id: 't', cwd: '/repo', originator: 'codex_exec' } }, output('x', 'ok')]);
  assert.equal(await tx.sniffEngine(f), 'codex');
  assert.deepEqual(await tx.codexHead(f), { cwd: '/repo', originator: 'codex_exec', kind: 'exec' });
});
