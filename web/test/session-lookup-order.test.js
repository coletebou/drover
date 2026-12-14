// A session lookup (sessionById, behind sessions.get/lastReply/transcript) asks the cheap local backends before Codex's
// thread list, gives that list a short limit of its own, and does not wait for it twice. `codex` here is a stand-in:
// it either never answers (a host whose thread/list hangs) or answers with one thread; a marker file says whether it
// was started at all. Everything lives in a temp dir.
// Run: node --test test/session-lookup-order.test.js
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { writeFileSync, mkdirSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = realpathSync(await mkdtemp(path.join(tmpdir(), 'droverlookup-')));
const HOME = path.join(tmp, 'home');
const DIR = path.join(HOME, '.gemini', 'antigravity-cli');
for (const k of Object.keys(process.env)) if (/^(DROVER|APXW)_/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.ANTIGRAVITY_CLI_HOME = DIR;
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'events.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CODEX_HOME = path.join(tmp, 'codex');
process.env.DROVER_HOST = 'testbox';
process.env.DROVER_CODEX_LOOKUP_MS = '600';
await mkdir(HOME, { recursive: true });
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), '');

const MARKER = path.join(tmp, 'codex-started');
const MODE = path.join(tmp, 'codex-mode');
const THREAD = 'cccccccc-2222-3333-4444-555555555555';
const bin = path.join(tmp, 'bin');
await mkdir(bin, { recursive: true });
writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
// `codex app-server`: JSON lines in and out. In "hang" mode it reads and never answers; in "ok" mode it lists one thread.
writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(MARKER)}, 'started\\n');
const hang = () => fs.readFileSync(${JSON.stringify(MODE)}, 'utf8').trim() === 'hang';
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || hang()) continue;
    const result = m.method === 'thread/list' ? { data: [{ id: ${JSON.stringify(THREAD)}, cwd: '/work/x', preview: 'p', status: 'idle' }] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  }
});
setTimeout(() => process.exit(0), 30_000);
`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const antigravity = await import('../core/antigravity.js');
const codex = await import('../core/codex.js');
const api = await import('../core/api.js');
const remote = await import('../core/remote.js');

antigravity._deps.scanLocks = async () => new Map();
antigravity._deps.windows = async () => [];

const AGY = '11111111-2222-3333-4444-000000000001';
const MISSING = '99999999-2222-3333-4444-000000000009';

function makeDb(dir, rows) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
    last_modified_time INTEGER, workspace_uris TEXT, status TEXT, source TEXT, project_id TEXT, agent_name TEXT,
    parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER, killed INTEGER, last_user_input_time INTEGER,
    last_user_input_step_index INTEGER, app_data_dir TEXT, group_id TEXT);`);
  const ins = db.prepare(`INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, app_data_dir, group_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of rows) ins.run(r.id, r.title, null, 1, Date.now() - 60_000, JSON.stringify([`file://${dir}/proj`]), 'CASCADE_RUN_STATUS_IDLE', 'CLI', null, 'antigravity', '', 0, 0, 0, Date.now() - 120_000, 1, dir, 'g1');
  db.close();
}
function writeTranscript(name, text) {
  const logs = path.join(DIR, 'brain', name, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  writeFileSync(path.join(logs, 'transcript.jsonl'), [
    { type: 'USER_INPUT', step_index: 0, created_at: 1_800_000_000, content: 'q' },
    { type: 'PLANNER_RESPONSE', step_index: 1, created_at: 1_800_000_005, content: text },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
}
const timed = async (fn) => { const t0 = Date.now(); let value, error; try { value = await fn(); } catch (e) { error = e; } return { ms: Date.now() - t0, value, error }; };

beforeEach(() => {
  codex.stopReadClient(); codex.clearListCache(); antigravity.clearCaches(); api._resetCodexLookup();
  rmSync(MARKER, { force: true });
  writeFileSync(MODE, 'hang');
  makeDb(DIR, [{ id: AGY, title: 'lookup agy' }]);
  writeTranscript(AGY, 'the agy answer');
});
after(async () => { codex.stopReadClient(); remote.stopAll(); await rm(tmp, { recursive: true, force: true }); });

describe('sessionById: the cheap local backends come before the Codex thread list', () => {
  test('an Antigravity session answers without Codex being asked, even when thread/list would hang', async () => {
    const r = await timed(() => api.dispatch('sessions.lastReply', { id: AGY }));
    assert.equal(r.error, undefined);
    assert.equal(r.value.engine, 'antigravity');
    assert.equal(r.value.text, 'the agy answer');
    assert.equal(existsSync(MARKER), false, 'codex app-server was not even started');
    assert.ok(r.ms < 400, `answered in ${r.ms} ms, not after the Codex wait`);
  });

  test('an Antigravity session is also found by its exact title', async () => {
    assert.equal((await api.dispatch('sessions.get', { id: 'lookup agy' })).id, AGY);
    assert.equal(existsSync(MARKER), false);
  });
});

describe('sessionById: a hung Codex thread list costs one short wait, once', () => {
  test('an unknown id waits for the Codex limit, not for the 30 s the list is given, and comes back null', async () => {
    const r = await timed(() => api.dispatch('sessions.get', { id: MISSING }));
    assert.equal(r.error, undefined);
    assert.equal(r.value, null);
    assert.ok(r.ms >= 500, `waited the lookup limit (${r.ms} ms)`);
    assert.ok(r.ms < 5_000, `and not much longer (${r.ms} ms)`);
  });

  test('a second look right after does not wait again (lastReply on an unknown id looks twice: the session, then a subagent transcript)', async () => {
    await api.dispatch('sessions.get', { id: MISSING });
    const again = await timed(() => api.dispatch('sessions.get', { id: MISSING }));
    assert.equal(again.value, null);
    assert.ok(again.ms < 300, `second lookup took ${again.ms} ms`);
    const last = await timed(() => api.dispatch('sessions.lastReply', { id: MISSING }));
    assert.match(last.error?.message ?? '', /session not found/);
    assert.ok(last.ms < 300, `lastReply on the unknown id took ${last.ms} ms`);
  });

  test('the first lookup of an unknown id through lastReply pays the wait once, not once per lookup', async () => {
    const r = await timed(() => api.dispatch('sessions.lastReply', { id: MISSING }));
    assert.match(r.error?.message ?? '', /session not found/);
    assert.ok(r.ms >= 500 && r.ms < 1_100, `one wait of about 600 ms, took ${r.ms} ms`);
  });
});

describe('sessionById: Codex threads are still found when the list answers', () => {
  test('a Codex thread resolves by id and by prefix', async () => {
    writeFileSync(MODE, 'ok');
    const s = await api.dispatch('sessions.get', { id: THREAD });
    assert.equal(s.engine, 'codex');
    assert.equal(s.threadId, THREAD);
    codex.clearListCache(); api._resetCodexLookup();
    assert.equal((await api.dispatch('sessions.get', { id: THREAD.slice(0, 8) })).threadId, THREAD);
  });
});
