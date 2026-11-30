// An MCP reply too large for the client must cost one call, never the connection: Claude Code drops a stdio server
// that writes 16 MB without a line break, and a whole events.state passes that on a busy fleet. Also covers the keys
// filter that lets events.state answer with only the sections asked for.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-reply-size-'));
Object.assign(process.env, {
  HOME: tmp, DROVER_STATE: path.join(tmp, 'state'), DROVER_DOTFILES: path.join(tmp, 'dotfiles'), DROVER_EVENTS: path.join(tmp, 'events.jsonl'),
  DROVER_PLUGINS: '', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), CODEX_HOME: path.join(tmp, 'codex'), DROVER_PAIR_NOTIFY: 'off',
  DROVER_FLEET_CATALOG: path.join(tmp, 'no-catalog.json'),
});
delete process.env.DROVER_MCP_MAX_REPLY_BYTES;
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
await writeFile(process.env.DROVER_EVENTS, '');

const { createServer, serve, RPC, MAX_REPLY_BYTES, tooLargeMessage } = await import('../mcp/server.js');
const { dispatch } = await import('../core/api.js');

const quiet = () => {};
const req = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const big = (bytes) => 'x'.repeat(bytes);
const fake = (results) => { const calls = []; const fn = async (op, args) => { calls.push({ op, args }); return typeof results[op] === 'function' ? results[op](args) : results[op]; }; fn.calls = calls; return fn; };

describe('oversized replies', () => {
  test('the cap leaves room under the 16 MB a stdio client allows', () => {
    assert.ok(MAX_REPLY_BYTES >= 1024 * 1024 && MAX_REPLY_BYTES <= 12 * 1024 * 1024, String(MAX_REPLY_BYTES));
  });

  test('a tool result over the cap is an isError answer naming its size and largest keys, not a transport error', async () => {
    const result = { chats: big(MAX_REPLY_BYTES), features: [{ fid: 'f1' }], pins: [] };
    const s = createServer({ dispatch: fake({ 'events.state': result }), log: quiet });
    const r = await s.handleMessage(req(7, 'tools/call', { name: 'drover_state', arguments: {} }));
    assert.equal(r.id, 7);
    assert.equal(r.error, undefined);
    assert.equal(r.result.isError, true);
    const text = r.result.content[0].text;
    assert.match(text, /^drover_state answered \d+\.\d MB, over the \d+\.\d MB one MCP reply may carry/);
    assert.match(text, /largest top-level keys: chats 8\.0 MB, features /);
    assert.match(text, /take keys/);
    assert.ok(Buffer.byteLength(JSON.stringify(r)) < 4096, 'the error itself is small');
  });

  test('a result just under the cap still goes through whole', async () => {
    const payload = big(MAX_REPLY_BYTES / 2);
    const s = createServer({ dispatch: fake({ 'events.state': { notes: payload } }), log: quiet });
    const r = await s.handleMessage(req(1, 'tools/call', { name: 'drover_state', arguments: {} }));
    assert.equal(r.result.isError, false);
    assert.equal(JSON.parse(r.result.content[0].text).notes.length, payload.length);
  });

  test('escaping counts: a result whose JSON-RPC line would pass the cap is refused even if its raw text is under it', async () => {
    // Every quote doubles once escaped into the reply line.
    const s = createServer({ dispatch: fake({ 'events.state': { q: '"'.repeat(Math.ceil(MAX_REPLY_BYTES * 0.6)) } }), log: quiet });
    const r = await s.handleMessage(req(1, 'tools/call', { name: 'drover_state', arguments: {} }));
    assert.equal(r.result.isError, true);
  });

  test('a resource over the cap is a JSON-RPC error with its size', async () => {
    const s = createServer({ dispatch: fake({ 'events.state': { chats: big(MAX_REPLY_BYTES) } }), log: quiet });
    const r = await s.handleMessage(req(2, 'resources/read', { uri: 'drover://state' }));
    assert.equal(r.error.code, RPC.INTERNAL);
    assert.match(r.error.message, /^drover:\/\/state answered/);
    assert.equal(r.error.data.uri, 'drover://state');
    assert.ok(r.error.data.bytes > MAX_REPLY_BYTES);
  });

  test('over stdio, an oversized reply the handlers did not catch becomes an error line for that id and the server keeps serving', async () => {
    const tools = [{ name: 'huge', title: 'huge', description: big(MAX_REPLY_BYTES + 10), inputSchema: { type: 'object', properties: {} }, run: async () => 'ok' },
      { name: 'small', title: 'small', description: 'small', inputSchema: { type: 'object', properties: {} }, run: async () => 'fine' }];
    const input = new PassThrough(), output = new PassThrough();
    const lines = [];
    let buf = '';
    output.setEncoding('utf8');
    output.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    const done = serve({ dispatch: fake({}), tools, log: quiet, input, output, exit: () => {}, shutdown: async () => {} });
    input.write(JSON.stringify(req(1, 'tools/list', {})) + '\n');
    input.write(JSON.stringify(req(2, 'tools/call', { name: 'small', arguments: {} })) + '\n');
    input.end();
    await done;
    assert.equal(lines.length, 2);
    for (const l of lines) assert.ok(Buffer.byteLength(l) < MAX_REPLY_BYTES);
    const byId = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((m) => [m.id, m]));
    assert.equal(byId[1].error.code, RPC.INTERNAL);
    assert.match(byId[1].error.message, /^this request answered/);
    assert.equal(byId[2].result.content[0].text, '"fine"');
  });

  test('tooLargeMessage describes lists and plain values too', () => {
    assert.match(tooLargeMessage('x', 9 * 1024 * 1024, [1, 2, 3]), /a list of 3 items/);
    assert.doesNotMatch(tooLargeMessage('x', 9 * 1024 * 1024, 'text'), /largest|list of/);
  });
});

describe('events.state keys', () => {
  test('drover_state passes keys through to events.state', async () => {
    const d = fake({ 'events.state': { features: [] } });
    const s = createServer({ dispatch: d, log: quiet });
    const r = await s.handleMessage(req(1, 'tools/call', { name: 'drover_state', arguments: { keys: ['features'], host: 'box-a' } }));
    assert.equal(r.result.isError, false);
    assert.deepEqual(d.calls, [{ op: 'events.state', args: { host: 'box-a', keys: ['features'] } }]);
  });

  test('the op returns only the sections named, as a list or a comma string', async () => {
    const whole = await dispatch('events.state', {});
    assert.ok(Object.hasOwn(whole, 'features') && Object.hasOwn(whole, 'file'));
    assert.deepEqual(Object.keys(await dispatch('events.state', { keys: ['features'] })), ['features']);
    assert.deepEqual(Object.keys(await dispatch('events.state', { keys: 'features, file' })), ['features', 'file']);
    assert.deepEqual(await dispatch('events.state', { keys: ['features'] }), { features: whole.features });
  });

  test('an unknown key fails and lists the real ones', async () => {
    await assert.rejects(dispatch('events.state', { keys: ['features', 'nope'] }), (e) => /unknown events\.state key nope; the keys are .*features/.test(e.message));
  });
});
