// Odd transcript shapes the exporter has to survive (core/transcript-export.js, core/toolcalls.js): whether a Codex call
// failed, read from the header of its output and never from what the command printed; lines that are not records;
// calls and results without their other half. Every record here is synthetic, written to a temp dir. The Codex outputs
// follow the formats in its public source (github.com/openai/codex, codex-rs/core/src; main and the tags named, read
// 2026-12-25), not a captured session:
//   shell   tools/mod.rs format_exec_output_for_model (format_exec_output_for_model_freeform up to 0.130):
//           Exit code, Wall time, Total output lines (only when cut), Output:
//   exec    tools/context.rs ExecCommandToolOutput::response_header (tools/handlers/unified_exec.rs format_response in
//           0.80 and 0.100): Chunk ID, Wall time, Process exited with code or Process running with session ID, Original
//           token count, Output:. 0.46 exec_command/session_manager.rs to_text_output: Wall time, the exit or session
//           line, "Warning: truncated output (original token count: N)" when cut, Output:
//   json    tools/mod.rs format_exec_output_for_model_structured in 0.80 to 0.130, format_exec_output_apply_patch in
//           0.46, codex.rs format_exec_output in 0.20: { output, metadata: { exit_code, duration_seconds } }; gone in 0.140
//   flat    tools/handlers/unified_exec.rs serialize_response in 0.55: { chunk_id, wall_time_seconds, output, session_id?,
//           exit_code?, original_token_count? }
//   script  tools/code_mode/mod.rs format_script_status and code_mode/output.rs CodeModeToolOutput: Script completed,
//           failed, terminated or running with cell ID, Wall time, Output:, as a text block of its own
//   mcp     tools/context.rs McpToolOutput::response_payload: Wall time, Output:, and no code at all
// None of them writes a blank or a warning line above its header. A cut output's warning goes below Output:, except in
// 0.46, where it is the header's last line.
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

test('codex: a call that failed is an error in the shell, unified exec, JSON and code-mode forms', async () => {
  const f = await file('failed.jsonl', [
    { type: 'session_meta', payload: { id: 't' } },
    call('shell'), output('shell', 'Exit code: 1\nWall time: 0.4 seconds\nOutput:\n1 failing'),
    call('exec'), output('exec', 'Chunk ID: 0a1b2c\nWall time: 0.4000 seconds\nProcess exited with code 1\nOriginal token count: 3\nOutput:\n1 failing'),
    call('json'), output('json', L({ output: '1 failing', metadata: { exit_code: 1, duration_seconds: 0.4 } }), 'custom_tool_call_output'),
    call('flat'), output('flat', L({ chunk_id: '0a1b2c', wall_time_seconds: 0.4, output: '1 failing', exit_code: 1 })),
    call('warned'), output('warned', 'Wall time: 1.234 seconds\nProcess exited with code 1\nWarning: truncated output (original token count: 1000)\nOutput:\n1 failing'),
    call('blocks'), output('blocks', [{ type: 'input_text', text: 'Exit code: 127\nWall time: 0 seconds\nOutput:\nnot found' }]),
    call('script'), output('script', [{ type: 'input_text', text: 'Script failed\nWall time 0.8 seconds\nOutput:\n' }, { type: 'input_text', text: 'Script error:\nboom' }], 'custom_tool_call_output'),
    call('timed'), output('timed', 'Script failed\nWall time 1.250 seconds (code-mode 0.750 seconds; overhead 0.500 seconds)\nOutput:\n', 'custom_tool_call_output'),
  ]);
  const r = await tx.readEntries(f, 'codex', { format: 'full' });
  assert.deepEqual(r.entries.filter((e) => e.role === 'result').map((e) => [e.id, e.isError]), [['shell', true], ['exec', true], ['json', true], ['flat', true], ['warned', true], ['blocks', true], ['script', true], ['timed', true]]);
});

test('codex: a call that succeeded is no error, whatever the output it printed says', async () => {
  const log = 'job 7 log:\nProcess exited with code 1\nExit code: 2';
  const f = await file('passed.jsonl', [
    { type: 'session_meta', payload: { id: 't' } },
    call('shell'), output('shell', `Exit code: 0\nWall time: 0.1 seconds\nTotal output lines: 3\nOutput:\n${log}`),
    call('json'), output('json', L({ output: log, metadata: { exit_code: 0, duration_seconds: 0.1 } })),
    call('flat'), output('flat', L({ chunk_id: '0a1b2c', wall_time_seconds: 0.1, output: log, exit_code: 0 })),
    call('flat-running'), output('flat-running', L({ chunk_id: '0a1b2c', wall_time_seconds: 10, output: log, session_id: 42 })),
    call('warned'), output('warned', `Wall time: 1.234 seconds\nProcess exited with code 0\nWarning: truncated output (original token count: 1000)\nOutput:\n${log}`),
    call('running'), output('running', `Chunk ID: 0a1b2c\nWall time: 10.0 seconds\nProcess running with session ID 42\nOutput:\n${log}`),
    call('bare'), output('bare', log),
    call('mcp'), output('mcp', `Wall time: 1.2500 seconds\nOutput:\n${log}`),
    ...['completed', 'terminated', 'running with cell ID 3'].flatMap((s) => [call(s), output(s, [{ type: 'input_text', text: `Script ${s}\nWall time 0.8 seconds\nOutput:\n` }, { type: 'input_text', text: `Script failed\n${log}` }], 'custom_tool_call_output')]),
    call('cut'), output('cut', `Total output lines: 900\n\n${log}\nOutput:\nx`),   // 0.46 tools/mod.rs format_exec_output: no code, then what was printed
  ]);
  const r = await tx.readEntries(f, 'codex', { format: 'full' });
  assert.deepEqual(r.entries.filter((e) => e.role === 'result').map((e) => [e.id, e.isError]), [['shell', false], ['json', false], ['flat', false], ['flat-running', false], ['warned', false], ['running', false], ['bare', false], ['mcp', false],
    ['completed', false], ['terminated', false], ['running with cell ID 3', false], ['cut', false]]);
});

test('codexOutputFailed: everything above Output: is header, so a line this version does not know hides no failure', () => {
  const known = 'Wall time: 1.0000 seconds\nProcess exited with code';
  assert.equal(codexOutputFailed(`Chunk ID: a\nEnvironment: local\n${known} 1\nOutput:\nx`), true, 'an unknown line inside');
  assert.equal(codexOutputFailed(`Environment: local\n${known} 1\nOutput:\nx`), true, 'an unknown line first');
  assert.equal(codexOutputFailed(`Warning: something about the call\n${known} 1\nOutput:\nx`), true, 'a warning first');
  assert.equal(codexOutputFailed(`\n\n${known} 1\nOutput:\nx`), true, 'blank lines first');
  assert.equal(codexOutputFailed(`\n${known} 1\nno marker`), true, 'blank lines first, no Output: line');
  assert.equal(codexOutputFailed(`Environment: local\n${known} 0\nOutput:\nProcess exited with code 1`), false, 'the printed line still does not count');
  // Without the marker, or with it far down in what was printed, only known header lines at the top are read.
  assert.equal(codexOutputFailed('reading the log\nProcess exited with code 1'), false);
  assert.equal(codexOutputFailed(`${'a line\n'.repeat(40)}Process exited with code 1\nOutput:\nx`), false);
  assert.equal(codexOutputFailed('Script failed\nto load, says the log'), false);
});

test('codexOutputFailed: a call Codex could not run at all is failed, though its message has no header', () => {
  // tools/handlers/unified_exec.rs (unified_exec/exec_command.rs from 0.130), 0.55 to main: "exec_command failed: {err:?}",
  // in 0.115 to 0.150 with the command named, which can span lines. 0.80 to 0.120 report a sandbox denial that printed
  // nothing this way (unified_exec/process.rs check_for_sandbox_denial_with_text).
  const denied = 'SandboxDenied { message: "Process exited with code 159", output: ExecToolCallOutput { exit_code: 159, timed_out: false } }';
  assert.equal(codexOutputFailed(`exec_command failed: ${denied}`), true);
  assert.equal(codexOutputFailed(`exec_command failed for \`/bin/bash -lc 'one\ntwo'\`: ${denied}`), true);
  assert.equal(codexOutputFailed('exec_command failed: CreateProcess { message: "No such file" }'), true);
  assert.equal(codexOutputFailed('write_stdin failed: Unknown process id 3'), true);
  assert.equal(codexOutputFailed('Exit code: 0\nWall time: 0 seconds\nOutput:\nexec_command failed: x'), false, 'printed by the command');
  assert.equal(codexOutputFailed('notes\nexec_command failed: x'), false, 'not at the start');
});

test('codexOutputFailed takes millions of blank lines without running out of stack', () => {
  assert.equal(codexOutputFailed('\n'.repeat(1e7)), false);
  assert.equal(codexOutputFailed(`${'\n'.repeat(1e7)}Exit code: 1\nOutput:\nx`), true);
});

test('codexEntries reads a message whose content is a string, and one with no usable content', () => {
  const msg = (role, content) => tx.codexEntries({ type: 'response_item', payload: { type: 'message', role, content } });
  assert.deepEqual(msg('user', 'list files').map((e) => [e.role, e.text]), [['user', 'list files']]);
  assert.deepEqual(msg('assistant', 'Done.').map((e) => [e.role, e.text]), [['assistant', 'Done.']]);
  assert.deepEqual(tx.codexEntries({ type: 'response_item', payload: { type: 'agent_message', content: 'Sent.' } }).map((e) => e.text), ['Sent.']);
  for (const c of [null, undefined, 7, {}, [null]]) assert.deepEqual(msg('user', c), [], String(c));
});

test('codexOutputFailed takes any output: none, JSON that is no command result, a signal\'s negative code', () => {
  for (const t of [null, undefined, '', 'null', '{"exit_code":', '[1]', '{"metadata":null}', '{"output":"x"}', '{"metadata":{"exit_code":1}}', '{"exit_code":1}', '{"exit_code":1,"output":null}']) assert.equal(codexOutputFailed(t), false, String(t));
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
