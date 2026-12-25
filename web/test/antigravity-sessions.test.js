// Antigravity CLI sessions (core/antigravity.js and its wiring): agy's own state read as Drover sessions. The pure
// shapes (workspace_uris -> cwd, busy-on-not_fully_idle, transcript records -> turns), the read-only reads of
// conversation_summaries.db (subagent conversations left out, a live presence lock folded in, stored/ended beyond),
// transcript.jsonl in every view, lastReply and message-via-tmux-pane, and the op table (sessions.list/get/transcript/
// lastReply/message, transcripts.list). Everything lives in a temp dir: ANTIGRAVITY_CLI_HOME, Drover's state and
// events, Claude and Codex homes; nothing here reads ~/.gemini.
// Run: node --test test/antigravity-sessions.test.js
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { writeFileSync, mkdirSync, rmSync, realpathSync, utimesSync, openSync, closeSync, symlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const tmp = realpathSync(await mkdtemp(path.join(tmpdir(), 'droveragy-sess-')));
const HOME = path.join(tmp, 'home');
const DIR = path.join(HOME, '.gemini', 'antigravity-cli');
// A temp HOME and none of this machine's Drover settings: a host's DROVER_PROFILES would hand launch.start its own
// profiles, and HOME holds ~/.df-profile, ~/.openclaw-manager and ~/.config/drover.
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
await mkdir(HOME, { recursive: true });
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), '');
// `claude agents --json` is part of the session list: a stand-in that lists nothing.
const bin = path.join(tmp, 'bin');
await mkdir(bin, { recursive: true });
writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const antigravity = await import('../core/antigravity.js');
const api = await import('../core/api.js');
const remote = await import('../core/remote.js');
const { classifyScreen, listWindows } = await import('../core/tmux.js');
const { startPrivateTmux, hasTmux } = await import('./private-tmux.js');

const NOW_MS = 1_800_000_000_000;   // fixed clock; rows are written relative to it
antigravity._deps.now = () => NOW_MS;
const realEnv = antigravity._deps.env;
let locks = new Map();     // full presence path -> { pid }
let scanCalls = [];        // the file lists _deps.scanLocks was called with
let wins = [];             // tmux windows
let procs = new Map();     // pid -> { ppid, pgid, tpgid }: the process table paneOf walks
let sent = [];             // messages written to a pane
let sendResult = { ok: true };
antigravity._deps.scanLocks = async (files) => { scanCalls.push(files); const m = new Map(); for (const f of files) if (locks.has(f)) m.set(f, locks.get(f)); return m; };
antigravity._deps.windows = async () => wins;
antigravity._deps.processes = async () => procs;
antigravity._deps.sendText = async (target, text, opts) => { sent.push({ target, text, opts }); return sendResult; };
beforeEach(() => { antigravity.clearCaches(); antigravity._deps.env = realEnv; locks = new Map(); scanCalls = []; wins = []; procs = new Map(); sent = []; sendResult = { ok: true }; });
after(async () => { remote.stopAll(); await rm(tmp, { recursive: true, force: true }); });

const id = (n) => `11111111-2222-3333-4444-${String(n).padStart(12, '0')}`;
const A = { running: id(1), idle: id(2), bg: id(3), stored: id(4), killed: id(5), sub: id(6), recent: id(7), full: id(8) };

/** The conversation_summaries table as agy 1.5.22 writes it, with the columns Drover reads. */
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
  for (const r of rows) ins.run(r.conversation_id, r.title ?? null, r.preview ?? null, r.step_count ?? 0, r.last_modified_time ?? NOW_MS - 60_000,
    JSON.stringify(r.workspaces ?? [`file://${dir}/proj`]), r.status ?? 'CASCADE_RUN_STATUS_IDLE', r.source ?? 'CLI', r.project_id ?? null,
    r.agent_name ?? 'antigravity', r.parent_conversation_id ?? '', r.nesting_depth ?? 0, r.not_fully_idle ?? 0, r.killed ?? 0,
    r.last_user_input_time ?? NOW_MS - 120_000, 1, dir, 'g1');
  db.close();
  return dir;
}
const presenceDir = (dir) => path.join(dir, 'presence');
const writeLock = (name, pid, dir = DIR) => { mkdirSync(presenceDir(dir), { recursive: true }); writeFileSync(path.join(presenceDir(dir), `${name}.lock`), `${pid}\n`); locks.set(path.join(presenceDir(dir), `${name}.lock`), { pid }); };
const writeTranscript = (name, records, file = 'transcript.jsonl') => {
  const logs = path.join(DIR, 'brain', name, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const f = path.join(logs, file);
  writeFileSync(f, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  utimesSync(f, new Date(NOW_MS), new Date(NOW_MS));   // the fixed clock, so recentTranscripts' days window holds
};
const envWith = (dir) => ({ ...process.env, ANTIGRAVITY_CLI_HOME: dir, HOME });

// ---------------------------------------------------------------- pure shapes

describe('pure: workspace_uris, timestamps, busy rule, turns', () => {
  test('workspace_uris -> the first file:// path, percent-decoded; null for nothing usable', () => {
    assert.equal(antigravity.workspaceCwd('["file:///home/me/proj","file:///other"]'), '/home/me/proj');
    assert.equal(antigravity.workspaceCwd(['file:///a%20b/c']), '/a b/c');
    assert.equal(antigravity.workspaceCwd(['file://localhost/work/x']), '/work/x');
    assert.equal(antigravity.workspaceCwd('[]'), null);
    assert.equal(antigravity.workspaceCwd('not json'), null);
    assert.equal(antigravity.workspaceCwd(['https://example.com/x']), null);
    assert.equal(antigravity.workspaceCwd(null), null);
  });

  test('a timestamp that is epoch seconds, epoch ms or ISO becomes ISO; msOf normalizes', () => {
    assert.equal(antigravity.msOf(1_800_000_000), 1_800_000_000_000);
    assert.equal(antigravity.msOf(1_800_000_000_000), 1_800_000_000_000);
    assert.equal(antigravity.isoOf(1_800_000_000), '2027-01-15T08:00:00.000Z');
    assert.equal(antigravity.isoOf('2027-01-15T08:00:00.000Z'), '2027-01-15T08:00:00.000Z');
    assert.equal(antigravity.isoOf('nonsense'), null);
    assert.equal(antigravity.isoOf(null), null);
  });

  test('busy while a turn runs OR a background task is not_fully_idle (even at status IDLE); idle when live otherwise', () => {
    // The trap this guards: a background command runs inside an IDLE-turn conversation, so status is IDLE while
    // not_fully_idle is 1. The session is busy, not idle.
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 1 }, true), 'busy');
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 0 }, true), 'busy');
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0 }, true), 'idle');
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_IDLE' }, true), 'idle', 'a missing not_fully_idle is 0');
  });

  test('not live: stored, or ended when killed or a terminal run status', () => {
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_IDLE' }, false), 'stored');
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_IDLE', killed: 1 }, false), 'ended');
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_CANCELLED' }, false), 'ended');
    assert.equal(antigravity.statusFor({ status: 'CASCADE_RUN_STATUS_COMPLETED', killed: 0 }, false), 'ended');
    assert.equal(antigravity.statusFor({}, false), 'stored');
  });

  test('transcript records -> turns: USER_INPUT and PLANNER_RESPONSE with its tool calls; GENERIC/SYSTEM dropped', () => {
    const turns = antigravity.linesToTurns([
      { type: 'USER_INPUT', step_index: 0, created_at: 1_800_000_000, content: 'do the thing' },
      { type: 'SYSTEM_MESSAGE', step_index: 1, content: 'system context' },
      { type: 'PLANNER_RESPONSE', step_index: 2, created_at: 1_800_000_010, content: 'On it.', model: 'gemini-4', thinking: 'hmm', tool_calls: [{ id: 'c1', name: 'Bash', args: { command: 'ls' } }] },
      { type: 'GENERIC', step_index: 3, content: 'chatter' },
      { type: 'PLANNER_RESPONSE', step_index: 4, created_at: 1_800_000_020, content: '', tool_calls: [] },
      { type: 'PLANNER_RESPONSE', step_index: 5, created_at: 1_800_000_030, content: '', tool_calls: [{ name: 'Read', args: { file_path: '/x' } }] },
    ]);
    assert.deepEqual(turns.map((t) => t.role), ['user', 'assistant', 'assistant']);
    assert.equal(turns[0].text, 'do the thing');
    assert.equal(turns[1].text, 'On it.'); assert.equal(turns[1].model, 'gemini-4'); assert.equal(turns[1].thinking, 'hmm');
    assert.deepEqual(turns[1].tools, [{ id: 'c1', name: 'Bash', input: { command: 'ls' }, summary: 'ls' }]);
    assert.equal(turns[2].text, ''); assert.equal(turns[2].tools[0].name, 'Read');   // a tool-only reply keeps its tools
  });
});

// ---------------------------------------------------------------- the database + presence

describe('state: listSessions, findSession, live locks, tmux match', () => {
  beforeEach(() => {
    makeDb(DIR, [
      { conversation_id: A.running, title: 'running one', status: 'CASCADE_RUN_STATUS_RUNNING', last_modified_time: NOW_MS - 1_000, workspaces: ['file:///work/a'] },
      { conversation_id: A.idle, title: 'idle one', status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, last_modified_time: NOW_MS - 2_000, workspaces: ['file:///work/b'] },
      { conversation_id: A.bg, title: 'idle turn, background task', status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 1, last_modified_time: NOW_MS - 3_000, workspaces: ['file:///work/b'] },
      { conversation_id: A.stored, title: 'finished long ago', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 5 * 86400_000 },
      { conversation_id: A.killed, title: 'killed one', status: 'CASCADE_RUN_STATUS_IDLE', killed: 1, last_modified_time: NOW_MS - 4_000 },
      { conversation_id: A.sub, title: 'a subagent', parent_conversation_id: id(1), nesting_depth: 1, status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 5_000 },
      { conversation_id: A.recent, title: 'recent, not live', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 6_000 },
    ]);
    writeLock(A.running, 5001); writeLock(A.idle, 5002); writeLock(A.bg, 5003);
  });

  test('configured() is true with a database, false without', () => {
    assert.equal(antigravity.configured(), true);
    assert.equal(antigravity.configured(envWith(path.join(tmp, 'nope'))), false);
  });

  test('a running turn and a not_fully_idle idle turn are busy; a live idle one is idle; a gone process is stored or ended', async () => {
    const list = await antigravity.listSessions({ days: 30 });   // wide enough to include the 5-day-old row
    const byId = new Map(list.map((s) => [s.id, s]));
    assert.equal(byId.get(A.running).status, 'busy'); assert.equal(byId.get(A.running).live, true);
    assert.equal(byId.get(A.idle).status, 'idle'); assert.equal(byId.get(A.idle).live, true); assert.equal(byId.get(A.idle).pid, 5002);
    assert.equal(byId.get(A.bg).status, 'busy', 'a background task inside an idle turn is busy');
    assert.equal(byId.get(A.stored).status, 'stored'); assert.equal(byId.get(A.stored).live, false);
    assert.equal(byId.get(A.killed).status, 'ended');
    assert.equal(byId.get(A.recent).status, 'stored');
    assert.ok(list.every((s) => s.engine === 'antigravity'));
    assert.equal(byId.get(A.running).cwd, '/work/a', 'workspace_uris -> cwd');
  });

  test('a subagent conversation is not listed on its own, but resolves by id', async () => {
    const list = await antigravity.listSessions({});
    assert.equal(list.find((s) => s.id === A.sub), undefined);
    assert.equal((await antigravity.findSession(A.sub))?.id, A.sub);
  });

  test('includeRecent false lists only live sessions; a conversation older than days is dropped', async () => {
    const live = await antigravity.listSessions({ includeRecent: false });
    assert.deepEqual(live.map((s) => s.id).sort(), [A.bg, A.idle, A.running].sort());
    const fresh = await antigravity.listSessions({ days: 2 });
    assert.equal(fresh.find((s) => s.id === A.stored), undefined, '5 days old, past the 2-day window');
  });

  test('includeRecent false reads only the live conversations\' rows, and lists what the full listing calls live', async () => {
    const stored = Array.from({ length: 300 }, (_, i) => ({ conversation_id: id(1000 + i), title: `stored ${i}`, last_modified_time: NOW_MS - 10_000 - i }));
    makeDb(DIR, [
      { conversation_id: A.running, title: 'running one', status: 'CASCADE_RUN_STATUS_RUNNING', last_modified_time: NOW_MS - 1_000 },
      { conversation_id: A.idle, title: 'idle live', last_modified_time: NOW_MS - 2_000 },
      { conversation_id: A.stored, title: 'live, untouched for 5 days', last_modified_time: NOW_MS - 5 * 86400_000 },
      { conversation_id: A.sub, title: 'a subagent', parent_conversation_id: A.running, last_modified_time: NOW_MS - 3_000 },
      ...stored,
    ]);
    locks = new Map();
    for (const [n, pid] of [[A.running, 5001], [A.idle, 5002], [A.stored, 5003], [A.sub, 5004]]) writeLock(n, pid);
    const full = (await antigravity.listSessions({ limit: 1000 })).filter((s) => s.live);
    let read = 0;
    const all = StatementSync.prototype.all;
    StatementSync.prototype.all = function (...args) { const r = all.apply(this, args); if (/FROM conversation_summaries/.test(this.sourceSQL)) read += r.length; return r; };
    try {
      const live = await antigravity.listSessions({ includeRecent: false });
      assert.equal(live.length, 4);
      assert.deepEqual(live, full, 'the same items, in the same order');
      assert.ok(read <= 4, `${read} rows read for 4 live conversations`);
      antigravity.clearCaches(); locks = new Map(); read = 0;
      assert.deepEqual(await antigravity.listSessions({ includeRecent: false }), []);
      assert.equal(read, 0, 'nothing is live: no row is read');
    } finally { StatementSync.prototype.all = all; }
  });

  test('findSession resolves by id and by exact title; unknown is null', async () => {
    assert.equal((await antigravity.findSession(A.running))?.title, 'running one');
    assert.equal((await antigravity.findSession('idle one'))?.id, A.idle);
    assert.equal(await antigravity.findSession('no such session'), null);
    assert.equal(await antigravity.findSession(''), null);
  });

  test('a live session is matched to its tmux window by the lock holder pid; two sharing a cwd are not pinned', async () => {
    wins = [
      { session: 'agents', windowId: '@1', panePid: 5001, cmd: 'agy', cwd: '/work/a' },
      { session: 'agents', windowId: '@2', panePid: 9999, cmd: 'agy', cwd: '/work/b' },   // the idle ones share /work/b
    ];
    const list = await antigravity.listSessions({});
    const byId = new Map(list.map((s) => [s.id, s]));
    assert.equal(byId.get(A.running).tmux, 'agents:@1', 'matched by pid');
    // Two conversations live in /work/b and one antigravity pane is free there: not a unique match, so neither is pinned.
    assert.equal(byId.get(A.idle).tmux, undefined);
    assert.equal(byId.get(A.bg).tmux, undefined);
  });

  test('a single live session in a cwd with one antigravity pane is matched by cwd (batch listing cross-checks)', async () => {
    locks = new Map([[path.join(presenceDir(DIR), `${A.idle}.lock`), { pid: 7777 }]]);   // pid 7777 is no pane
    wins = [{ session: 'work', windowId: '@9', panePid: 4242, cmd: 'agy', cwd: '/work/b' }];
    const list = await antigravity.listSessions({ includeRecent: false });
    assert.equal(list.find((s) => s.id === A.idle).tmux, 'work:@9');
  });

  test('a single-session findSession never uses the cwd heuristic (it cannot cross-check)', async () => {
    locks = new Map([[path.join(presenceDir(DIR), `${A.idle}.lock`), { pid: 7777 }]]);   // not a pane pid
    wins = [{ session: 'work', windowId: '@9', panePid: 4242, cmd: 'agy', cwd: '/work/b' }];
    const s = await antigravity.findSession(A.idle);
    assert.equal(s.live, true);
    assert.equal(s.tmux, undefined, 'no verified binding, and no cwd fallback for a single lookup');
  });

  test('agy typed into a pane\'s shell is in that pane: the holder descends from it and is its foreground job', async () => {
    // pane shell 4242 -> the agy launcher 7000 (the job, its own process group) -> antigravity 7001, which holds the lock.
    locks = new Map([[path.join(presenceDir(DIR), `${A.idle}.lock`), { pid: 7001 }]]);
    procs = new Map([[7001, { ppid: 7000, pgid: 7000, tpgid: 7000 }], [7000, { ppid: 4242, pgid: 7000, tpgid: 7000 }], [4242, { ppid: 1, pgid: 4242, tpgid: 7000 }]]);
    wins = [{ session: 'work', windowId: '@9', panePid: 4242, cmd: 'antigravity', cwd: '/elsewhere' }];   // not its cwd: no heuristic
    const list = await antigravity.listSessions({ includeRecent: false });
    assert.equal(list.find((s) => s.id === A.idle).tmux, 'work:@9');
    antigravity.clearCaches();
    assert.equal((await antigravity.findSession(A.idle)).tmux, 'work:@9', 'a single lookup, which never uses the cwd heuristic, finds it too');
  });

  test('an agy under a pane is not in it when it is a background or stopped job, or the pane runs another program', async () => {
    const lock = path.join(presenceDir(DIR), `${A.idle}.lock`);
    const cases = [
      ['a stopped or background job: the terminal\'s foreground group is the shell', 'antigravity', { ppid: 4242, pgid: 7001, tpgid: 4242 }],
      ['a headless agy started by a coding agent\'s tool, in that agent\'s foreground group', 'claude', { ppid: 4242, pgid: 4242, tpgid: 4242 }],
      ['no terminal at all (a daemon\'s child)', 'antigravity', { ppid: 4242, pgid: 7001, tpgid: 0 }],
    ];
    for (const [why, cmd, proc] of cases) {
      antigravity.clearCaches();
      locks = new Map([[lock, { pid: 7001 }]]);
      procs = new Map([[7001, proc], [4242, { ppid: 1, pgid: 4242, tpgid: proc.tpgid }]]);
      wins = [{ session: 'work', windowId: '@9', panePid: 4242, cmd, cwd: '/elsewhere' }];
      const s = (await antigravity.listSessions({ includeRecent: false })).find((x) => x.id === A.idle);
      assert.equal(s.live, true, why);
      assert.equal(s.tmux, undefined, why);
    }
  });

  test('the process table is read only when a holder is not itself a pane\'s process', async () => {
    let reads = 0;
    antigravity._deps.processes = async () => { reads++; return procs; };
    try {
      wins = [{ session: 'agents', windowId: '@1', panePid: 5001, cmd: 'agy', cwd: '/work/a' }, { session: 'agents', windowId: '@2', panePid: 5002, cmd: 'agy', cwd: '/work/b' }, { session: 'agents', windowId: '@3', panePid: 5003, cmd: 'agy', cwd: '/work/b' }];
      await antigravity.listSessions({});
      assert.equal(reads, 0, 'every holder is a pane\'s own process (the launch.start case): no ps');
    } finally { antigravity._deps.processes = async () => procs; }
  });

  test('paneAgents lists the live sessions that are in a tmux window, for tmux.windows', async () => {
    wins = [{ session: 'agents', windowId: '@1', panePid: 5001, cmd: 'agy', cwd: '/work/a' }];
    const a = await antigravity.paneAgents();
    assert.deepEqual(a, [{ target: 'agents:@1', sessionId: A.running, name: 'running one', status: 'busy', pid: 5001 }]);
  });

  test('the presence dir is scanned once per listing, not once per file', async () => {
    for (let i = 10; i < 20; i++) writeLock(id(i), 9000 + i);
    await antigravity.listSessions({});
    assert.equal(scanCalls.length, 1, 'one coalesced scan for the whole presence dir');
    assert.ok(scanCalls[0].length >= 10, 'every lock file was in that one call');
  });

  test('soft failures: a missing dir lists nothing; a broken database is swallowed; a missing presence dir is not live', async () => {
    // No app data dir at all.
    const empty = path.join(tmp, 'empty-home');
    await mkdir(empty, { recursive: true });
    antigravity._deps.env = () => envWith(empty);
    assert.equal(antigravity.configured(), false);
    assert.deepEqual(await antigravity.listSessions({}), []);
    assert.equal(await antigravity.findSession(A.running), null);
    // A database file that is not SQLite: configured() is true (the file exists) but every read yields nothing.
    const broken = path.join(tmp, 'broken');
    await mkdir(broken, { recursive: true });
    await writeFile(path.join(broken, 'conversation_summaries.db'), 'not a database');
    antigravity._deps.env = () => envWith(broken);
    antigravity.clearCaches();
    assert.equal(antigravity.configured(), true);
    assert.deepEqual(await antigravity.listSessions({}), []);
    assert.equal(await antigravity.findSession(A.running), null);
    // A database with an unrelated schema (no conversation_summaries table) lists nothing.
    const odd = path.join(tmp, 'odd');
    rmSync(odd, { recursive: true, force: true }); mkdirSync(odd, { recursive: true });
    const db = new DatabaseSync(path.join(odd, 'conversation_summaries.db')); db.exec('CREATE TABLE other (x TEXT);'); db.close();
    antigravity._deps.env = () => envWith(odd);
    antigravity.clearCaches();
    assert.deepEqual(await antigravity.listSessions({}), []);
    // A live lock with no presence dir to hold it: nothing is live, so the stored row stays stored.
    antigravity._deps.env = realEnv;
    antigravity.clearCaches();
    locks = new Map();   // the locks written in beforeEach are not held
    const list = await antigravity.listSessions({ includeRecent: false });
    assert.deepEqual(list, [], 'no lock is held, so no session is live');
  });
});

// ---------------------------------------------------------------- transcripts

describe('transcripts: turns, offset/limit, lastReply, every format, recentTranscripts', () => {
  beforeEach(() => {
    makeDb(DIR, [{ conversation_id: A.full, title: 'with a transcript', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 1_000 }]);
    writeTranscript(A.full, [
      { type: 'USER_INPUT', step_index: 0, created_at: 1_800_000_000, content: 'first ask' },
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: 1_800_000_005, content: 'first answer', model: 'gemini-4', tool_calls: [{ name: 'Bash', args: { command: 'make' } }] },
      { type: 'USER_INPUT', step_index: 2, created_at: 1_800_000_010, content: 'second ask' },
      { type: 'PLANNER_RESPONSE', step_index: 3, created_at: 1_800_000_015, content: 'second answer' },
    ]);
    // A conversation whose only file is transcript_full.jsonl.
    writeTranscript(id(90), [
      { type: 'USER_INPUT', step_index: 0, created_at: 1_800_000_000, content: 'only the full log' },
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: 1_800_000_005, content: 'from the full log' },
    ], 'transcript_full.jsonl');
  });

  test('turns read oldest first, paged on a line offset, with the newest `limit`', async () => {
    const s = await antigravity.findSession(A.full);
    const t = antigravity.transcript(s, {});
    assert.deepEqual(t.turns.map((x) => x.text), ['first ask', 'first answer', 'second ask', 'second answer']);
    assert.equal(t.turns[0].role, 'user'); assert.equal(t.turns[1].role, 'assistant');
    assert.equal(t.offset, 4);
    const next = antigravity.transcript(s, { since: 2 });
    assert.deepEqual(next.turns.map((x) => x.text), ['second ask', 'second answer']);
    assert.deepEqual(antigravity.transcript(s, { limit: 1 }).turns.map((x) => x.text), ['second answer']);
    assert.equal(antigravity.transcript(s, { since: t.offset }).turns.length, 0, 'nothing new after the offset');
  });

  test('transcript_full.jsonl is read when transcript.jsonl is absent', () => {
    const t = antigravity.transcript({ id: id(90) }, {});
    assert.deepEqual(t.turns.map((x) => x.text), ['only the full log', 'from the full log']);
  });

  test('lastReply is the newest PLANNER_RESPONSE with text, skipping a tool-only reply', () => {
    writeTranscript(id(91), [
      { type: 'PLANNER_RESPONSE', step_index: 0, created_at: 1_800_000_000, content: 'the real answer', model: 'gemini-4' },
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: 1_800_000_010, content: '', tool_calls: [{ name: 'Bash', args: {} }] },
    ]);
    assert.deepEqual(antigravity.lastReply({ id: id(91) }), { text: 'the real answer', ts: '2027-01-15T08:00:00.000Z', model: 'gemini-4' });
    assert.equal(antigravity.lastReply({ id: id(92) }), null, 'no file');
  });

  test('the export views read the same file: messages, calls, full and raw', async () => {
    const s = await antigravity.findSession(A.full);
    const messages = await api.dispatch('sessions.transcript', { id: s.id, format: 'messages' });
    assert.deepEqual(messages.entries.map((e) => e.text), ['first ask', 'first answer', 'second ask', 'second answer']);
    const calls = await api.dispatch('sessions.transcript', { id: s.id, format: 'calls' });
    assert.ok(calls.entries.some((e) => e.role === 'tool' && e.name === 'Bash'));
    const full = await api.dispatch('sessions.transcript', { id: s.id, format: 'full' });
    assert.equal(full.entries.at(0).role, 'user');
    const raw = await api.dispatch('sessions.transcript', { id: s.id, format: 'raw' });
    assert.equal(raw.records, 4);
    assert.match(raw.jsonl, /PLANNER_RESPONSE/);
  });

  test('recentTranscripts lists the step logs newest first', () => {
    const r = antigravity.recentTranscripts({ days: 4 });
    assert.ok(r.some((x) => x.id === A.full && x.engine === 'antigravity'));
  });

  test('transcripts.list carries the Antigravity transcript with engine antigravity', async () => {
    const l = await api.dispatch('transcripts.list', { engine: 'antigravity' });
    assert.ok(l.transcripts.some((t) => t.id === A.full));
    assert.ok(l.transcripts.every((t) => t.engine === 'antigravity'));
  });
});

// ---------------------------------------------------------------- acting on a session

describe('acting: message and answer reach the tmux pane', () => {
  beforeEach(() => {
    makeDb(DIR, [{ conversation_id: A.running, title: 'live one', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 1_000, workspaces: ['file:///work/a'] }]);
    writeLock(A.running, 6001);
    wins = [{ session: 'agents', windowId: '@1', paneId: '%11', panePid: 6001, cmd: 'agy', cwd: '/work/a' }];
  });

  test('a message is pasted into the session\'s tmux pane (by pane id) and Enter pressed', async () => {
    const s = await antigravity.findSession(A.running);
    assert.equal(s.tmux, 'agents:@1');
    const r = await antigravity.send(s, 'keep going');
    assert.equal(r.ok, true); assert.equal(r.via, 'tmux paste'); assert.equal(r.target, '%11', 'the pane id, so a focus change cannot redirect the paste');
    assert.deepEqual(sent, [{ target: '%11', text: 'keep going', opts: { enter: true } }]);
  });

  test('a refused pane (a dialog on screen) comes back refused, not ok', async () => {
    sendResult = { ok: false, refused: true, preview: 'Do you want to proceed?' };
    const s = await antigravity.findSession(A.running);
    const r = await antigravity.send(s, 'hi');
    assert.equal(r.ok, false); assert.equal(r.refused, true); assert.match(r.error, /dialog/);
  });

  test('a stored session is refused before any lookup: its message never lands in another agy in the same cwd', async () => {
    // The trap: a stored conversation whose cwd happens to hold one live agy. The cwd heuristic must not be used to send.
    makeDb(DIR, [
      { conversation_id: A.running, title: 'live one', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 1_000, workspaces: ['file:///work/a'] },
      { conversation_id: A.recent, title: 'stored one', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 2_000, workspaces: ['file:///work/a'] },
    ]);
    const stored = await antigravity.findSession(A.recent);
    assert.equal(stored.live, false);
    await assert.rejects(antigravity.send(stored, 'go'), /not running, so nothing can be typed into it/);
    assert.deepEqual(sent, [], 'nothing was typed');
  });

  test('a live session whose pane cannot be proven is refused, never matched by cwd', async () => {
    // One antigravity pane in the session\'s cwd, but its pid is not the session\'s lock holder: no verified binding.
    wins = [{ session: 'agents', windowId: '@1', paneId: '%11', panePid: 4242, cmd: 'agy', cwd: '/work/a' }];
    const s = await antigravity.findSession(A.running);
    assert.equal(s.live, true);
    await assert.rejects(antigravity.send(s, 'hello'), /no tmux pane is running this Antigravity session/);
    assert.deepEqual(sent, []);
  });

  test('a message reaches agy typed into the pane\'s shell, since the pane\'s keystrokes go to that foreground job', async () => {
    wins = [{ session: 'agents', windowId: '@1', paneId: '%11', panePid: 4242, cmd: 'antigravity', cwd: '/work/a' }];
    procs = new Map([[6001, { ppid: 4242, pgid: 6001, tpgid: 6001 }], [4242, { ppid: 1, pgid: 4242, tpgid: 6001 }]]);
    const r = await antigravity.send(await antigravity.findSession(A.running), 'carry on');
    assert.equal(r.ok, true);
    assert.deepEqual(sent, [{ target: '%11', text: 'carry on', opts: { enter: true } }]);
  });

  test('a stopped agy job under the pane\'s shell is refused: what is typed would reach the foreground program instead', async () => {
    wins = [{ session: 'agents', windowId: '@1', paneId: '%11', panePid: 4242, cmd: 'antigravity', cwd: '/work/a' }];   // another agy in front
    procs = new Map([[6001, { ppid: 4242, pgid: 6001, tpgid: 6100 }], [6100, { ppid: 4242, pgid: 6100, tpgid: 6100 }]]);
    await assert.rejects(antigravity.send(await antigravity.findSession(A.running), 'hello'), /no tmux pane is running this Antigravity session/);
    assert.deepEqual(sent, [], 'nothing was typed into the other agy');
  });

  test('sent.rejects on an empty message', async () => {
    const s = await antigravity.findSession(A.running);
    await assert.rejects(antigravity.send(s, '   '), /empty message/);
  });

  test('sessions.message records the delivery for the op table', async () => {
    const r = await api.dispatchRecorded('sessions.message', { id: A.running, text: 'via drover', actor: 'tester' });
    assert.equal(r.ok, true);
    assert.equal(sent.at(-1).text, 'via drover');
    assert.equal(sent.at(-1).target, '%11');
  });

  test('sessions.answer refuses (NO_PANE) for an agy session whose pane is not verified — never a heuristic window', async () => {
    wins = [{ session: 'work', windowId: '@9', paneId: '%99', panePid: 4242, cmd: 'agy', cwd: '/work/a' }];   // a pane in its cwd, but not its pid
    await assert.rejects(api.dispatchRecorded('sessions.answer', { id: A.running, key: 'Enter', actor: 't' }), /no tmux pane/);
  });
});

// ---------------------------------------------------------------- the op table

describe('ops: sessions.list/get/transcript/lastReply and paneAgents reach Antigravity', () => {
  beforeEach(() => {
    makeDb(DIR, [
      { conversation_id: A.running, title: 'op running', status: 'CASCADE_RUN_STATUS_RUNNING', last_modified_time: NOW_MS - 1_000, workspaces: ['file:///work/a'] },
      { conversation_id: A.full, title: 'op transcript', status: 'CASCADE_RUN_STATUS_IDLE', last_modified_time: NOW_MS - 2_000 },
    ]);
    writeLock(A.running, 7001);
    writeTranscript(A.full, [
      { type: 'USER_INPUT', step_index: 0, created_at: 1_800_000_000, content: 'q' },
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: 1_800_000_005, content: 'the op answer' },
    ]);
    wins = [{ session: 'agents', windowId: '@5', panePid: 7001, cmd: 'agy', cwd: '/work/a' }];
  });

  test('sessions.list folds Antigravity sessions in with engine antigravity', async () => {
    const r = await api.dispatch('sessions.list', { includeRecent: true });
    const agy = r.sessions.filter((s) => s.engine === 'antigravity');
    assert.ok(agy.some((s) => s.id === A.running && s.status === 'busy'));
    assert.ok(agy.some((s) => s.id === A.full));
  });

  test('the engine filter keeps only antigravity sessions', async () => {
    const r = await api.dispatch('sessions.list', { engine: 'antigravity', includeRecent: true });
    assert.ok(r.sessions.length >= 1);
    assert.ok(r.sessions.every((s) => s.engine === 'antigravity'));
  });

  test('sessions.get and sessions.transcript and sessions.lastReply answer for agy', async () => {
    assert.equal((await api.dispatch('sessions.get', { id: 'op running' })).id, A.running);
    const t = await api.dispatch('sessions.transcript', { id: A.full });
    assert.deepEqual(t.turns.map((x) => x.text), ['q', 'the op answer']);
    const last = await api.dispatch('sessions.lastReply', { id: A.full });
    assert.equal(last.text, 'the op answer'); assert.equal(last.engine, 'antigravity');
  });

  test('paneAgents gives the tmux.windows agent for the window running it', async () => {
    const a = await antigravity.paneAgents();
    assert.deepEqual(a, [{ target: 'agents:@5', sessionId: A.running, name: 'op running', status: 'busy', pid: 7001 }]);
  });

  test('the real tmux.windows op runs with agy configured (no throw) and returns its window list', async () => {
    // Regression: paneAgents must not be called with the window list inside the Promise.all that declares it — that reads
    // `wins` in its own temporal dead zone and threw ReferenceError as soon as agy was configured.
    const r = await api.dispatch('tmux.windows', { classify: false });
    assert.ok(Array.isArray(r));
  });

  // The list filters (core/session-filter.js) hold for Antigravity rows too: status and live on sessions.list, and
  // session, name, agentOnly, limit and compact on tmux.windows, whose agent comes from the lock holder's pane.
  test('sessions.list status and live filters: a running agy session is busy and live, a stored one is neither', async () => {
    const busy = await api.dispatch('sessions.list', { engine: 'antigravity', status: 'busy', includeRecent: true });
    assert.deepEqual(busy.sessions.map((s) => s.id), [A.running]);
    const live = await api.dispatch('sessions.list', { engine: 'antigravity', live: true, includeRecent: true });
    assert.deepEqual(live.sessions.map((s) => s.id), [A.running]);
    const done = await api.dispatch('sessions.list', { engine: 'antigravity', live: false, includeRecent: true });
    assert.ok(done.sessions.some((s) => s.id === A.full) && !done.sessions.some((s) => s.id === A.running));
    const stored = await api.dispatch('sessions.list', { engine: 'antigravity', status: 'STORED', includeRecent: true });
    assert.ok(stored.sessions.length >= 1 && stored.sessions.every((s) => s.status === 'stored' && s.live === false));
  });

  test('tmux.windows agentOnly, session, name, limit and compact keep the antigravity pane and its agent', async () => {
    // A stand-in tmux on PATH for this test only: list-sessions succeeds, list-windows prints two windows in
    // tmux.listWindows' format, the agy pane (pid 7001 holds the running session's lock) and a plain shell.
    const fake = path.join(tmp, 'fake-tmux');
    mkdirSync(fake, { recursive: true });
    const row = (f) => f.join('<|>');
    writeFileSync(path.join(fake, 'windows.txt'), [
      row(['agents', '5', '@5', 'agy-work', '1', '1', '%50', '7001', 'agy', '/work/a', '1800000000', '1']),
      row(['other', '6', '@6', 'shell', '1', '1', '%60', '8000', 'zsh', '/work/z', '1800000100', '0']),
    ].join('\n') + '\n');
    writeFileSync(path.join(fake, 'tmux'), `#!/bin/sh\ncase "$1" in\n  list-sessions) echo "agents: 1 windows"; exit 0 ;;\n  list-windows) cat "${path.join(fake, 'windows.txt')}"; exit 0 ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
    const PATH0 = process.env.PATH;
    process.env.PATH = `${fake}:${PATH0}`;
    try {
      const all = await api.dispatch('tmux.windows', { classify: false });
      assert.deepEqual(all.map((w) => w.target), ['agents:5', 'other:6'], 'no filter: every window, as before');
      const agents = await api.dispatch('tmux.windows', { classify: false, agentOnly: true });
      assert.deepEqual(agents.map((w) => w.target), ['agents:5']);
      assert.deepEqual(agents[0].agent, { engine: 'antigravity', sessionId: A.running, name: 'op running', status: 'busy', pid: 7001 });
      assert.deepEqual((await api.dispatch('tmux.windows', { classify: false, session: 'agents' })).map((w) => w.target), ['agents:5']);
      assert.deepEqual((await api.dispatch('tmux.windows', { classify: false, name: 'AGY' })).map((w) => w.target), ['agents:5']);
      assert.deepEqual((await api.dispatch('tmux.windows', { classify: false, limit: 1 })).map((w) => w.target), ['other:6'], 'most recently active first');
      const compact = await api.dispatch('tmux.windows', { classify: false, agentOnly: true, compact: true });
      assert.equal(compact.length, 1);
      assert.equal(compact[0].agent.engine, 'antigravity');
      assert.equal(compact[0].paneId, undefined, 'compact drops pane ids');
      assert.equal(compact[0].cwd, '/work/a');
    } finally { process.env.PATH = PATH0; }
  });
});

// ---------------------------------------------------------------- the presence scan itself (real /proc/locks)

describe('scan: reads lock state, not openers, in one bounded pass', () => {
  const scanDir = path.join(tmp, 'scan');
  const flockBin = spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0;
  const lsofAvailable = spawnSync('lsof', ['-h'], { stdio: 'ignore' }).error == null;

  test('32 open files with no lock are reported as held by nobody, in one bounded scan', { skip: process.platform !== 'linux' }, async () => {
    rmSync(scanDir, { recursive: true, force: true }); mkdirSync(scanDir, { recursive: true });
    const files = [], fds = [];
    for (let i = 0; i < 32; i++) { const f = path.join(scanDir, `c${i}.lock`); writeFileSync(f, ''); fds.push(openSync(f, 'r')); files.push(f); }
    try {
      const t0 = Date.now();
      const held = await antigravity.defaultScanLocks(files);
      const ms = Date.now() - t0;
      assert.equal(held.size, 0, 'an open fd is not a lock: a merely-open file is not held');
      assert.ok(ms < 1_000, `one bounded scan, not one spawn per file (32 files took ${ms} ms)`);
    } finally { for (const fd of fds) closeSync(fd); }
  });

  test('a file held under flock is reported with its holder pid', { skip: process.platform !== 'linux' || !flockBin }, async () => {
    rmSync(scanDir, { recursive: true, force: true }); mkdirSync(scanDir, { recursive: true });
    const f = path.join(scanDir, 'held.lock');
    writeFileSync(f, '');
    const child = spawn('flock', ['-x', f, 'sleep', '3'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));   // let flock take the lock
      antigravity.clearCaches();                      // drop the /proc/locks cache the fixed test clock would pin
      const held = await antigravity.defaultScanLocks([f]);
      assert.ok(held.has(f), 'the held file is reported');
      assert.equal(held.get(f).pid, child.pid, 'with the holder pid');
    } finally { child.kill('SIGKILL'); }
  });

  test('Darwin probes with lockf (flock(2)) and reads EX_TEMPFAIL as contention; other Unixes use util-linux flock', () => {
    const d = antigravity.lockProbe('darwin');
    assert.equal(d.file, '/usr/bin/lockf');
    assert.equal(d.heldCode, 75, 'EX_TEMPFAIL');
    assert.deepEqual(d.argvFor('/p/x.lock'), ['-k', '-n', '-t', '0', '/p/x.lock', '/usr/bin/true']);
    const l = antigravity.lockProbe('linux');
    assert.equal(l.file, 'flock');
    assert.equal(l.heldCode, 1);
    assert.deepEqual(l.argvFor('/p/x.lock'), ['-n', '/p/x.lock', '-c', 'true']);
  });

  test('probeLocks reports a file as held exactly when its probe exits with the contention code', async () => {
    // The Darwin shape (exit 75 = held), run through a stand-in probe so it is exercised on any platform.
    const dir = path.join(tmp, 'probe');
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    const held = path.join(dir, 'held.lock'), free = path.join(dir, 'free.lock');
    writeFileSync(held, ''); writeFileSync(free, '');
    const bin = path.join(dir, 'lockf');
    writeFileSync(bin, '#!/bin/sh\ncase "$*" in *held.lock*) exit 75;; esac\nexit 0\n', { mode: 0o755 });
    const out = await antigravity.probeLocks([held, free], { file: bin, argvFor: (f) => ['-k', '-n', '-t', '0', f, '/usr/bin/true'], heldCode: 75 });
    assert.ok(out.has(held), 'the contended file is reported');
    assert.equal(out.has(free), false, 'the free file is not');
  });

  test('two openers of a held lock are ambiguous: no owner pid, so message routing must refuse', { skip: !lsofAvailable }, async () => {
    const dir = path.join(tmp, 'ambig');
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'held.lock');
    writeFileSync(f, '');
    const bin = path.join(dir, 'lockf');
    writeFileSync(bin, '#!/bin/sh\nexit 75\n', { mode: 0o755 });   // always contends, as a held lock would
    const probe = { file: bin, argvFor: (x) => ['-k', '-n', '-t', '0', x, '/usr/bin/true'], heldCode: 75 };
    // One ordinary opener is this test process; a second is a real child that holds the file open (exec'd, so the
    // shell does not also inherit the fd).
    const child = spawn('sh', ['-c', `exec sleep 3 <"${f}"`], { stdio: 'ignore' });
    const fd = openSync(f, 'r');
    try {
      await new Promise((r) => setTimeout(r, 300));
      const out = await antigravity.probeLocks([f], probe);
      const entry = out.get(f);
      assert.ok(entry, 'the file is reported held');
      assert.equal(entry.ambiguous, true, 'more than one opener');
      assert.equal(entry.pid, null, 'no single owner, so nothing is routed');
      assert.equal(entry.pids.length, 2, 'both openers are kept, and a later one did not replace the holder');
    } finally { closeSync(fd); child.kill('SIGKILL'); }
  });

  test('a single opener of a held lock gives its pid (unambiguous)', { skip: !lsofAvailable }, async () => {
    const dir = path.join(tmp, 'single');
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'held.lock');
    writeFileSync(f, '');
    const bin = path.join(dir, 'lockf');
    writeFileSync(bin, '#!/bin/sh\nexit 75\n', { mode: 0o755 });
    const probe = { file: bin, argvFor: (x) => ['-k', '-n', '-t', '0', x, '/usr/bin/true'], heldCode: 75 };
    const child = spawn('sh', ['-c', `exec sleep 3 <"${f}"`], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const out = await antigravity.probeLocks([f], probe);
      assert.equal(out.get(f).ambiguous, false);
      assert.equal(out.get(f).pid, child.pid);
    } finally { child.kill('SIGKILL'); }
  });

  test('with several presence files a held one keeps its pid, under a symlinked path too', { skip: !lsofAvailable }, async () => {
    // lsof exits 1 when any file it is asked about is open nowhere, the usual case (most conversations have ended),
    // and names each file by its real path: neither may cost the held file its owner.
    const dir = path.join(tmp, 'several');
    rmSync(dir, { recursive: true, force: true }); mkdirSync(path.join(dir, 'real'), { recursive: true });
    symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
    const held = path.join(dir, 'link', 'held.lock'), ended = path.join(dir, 'link', 'ended.lock');
    writeFileSync(held, ''); writeFileSync(ended, '');
    const bin = path.join(dir, 'lockf');
    writeFileSync(bin, '#!/bin/sh\ncase "$*" in *held.lock*) exit 75;; esac\nexit 0\n', { mode: 0o755 });
    const probe = { file: bin, argvFor: (x) => ['-k', '-n', '-t', '0', x, '/usr/bin/true'], heldCode: 75 };
    const child = spawn('sh', ['-c', `exec sleep 3 <"${held}"`], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const out = await antigravity.probeLocks([held, ended], probe);
      assert.deepEqual(out.get(held), { pid: child.pid, pids: [child.pid], ambiguous: false });
      assert.equal(out.has(ended), false);
    } finally { child.kill('SIGKILL'); }
  });

  test('a second ordinary opener never replaces the real flock holder', { skip: process.platform !== 'linux' || !flockBin }, async () => {
    // The Linux lock table names the true holder even while another process merely has the file open.
    rmSync(scanDir, { recursive: true, force: true }); mkdirSync(scanDir, { recursive: true });
    const f = path.join(scanDir, 'held.lock');
    writeFileSync(f, '');
    const holder = spawn('flock', ['-x', f, 'sleep', '3'], { stdio: 'ignore' });
    const fd = openSync(f, 'r');
    try {
      await new Promise((r) => setTimeout(r, 300));
      antigravity.clearCaches();
      const held = await antigravity.defaultScanLocks([f]);
      assert.equal(held.get(f).pid, holder.pid, 'the flock holder, not the ordinary opener');
      assert.equal(held.get(f).ambiguous, false);
    } finally { closeSync(fd); holder.kill('SIGKILL'); }
  });
});

// ---------------------------------------------------------------- a real pane

describe('a real tmux pane: agy typed into its shell', () => {
  const cc = spawnSync('sh', ['-c', 'command -v cc'], { encoding: 'utf8' }).stdout.trim();
  const lsofOk = process.platform === 'linux' || spawnSync('lsof', ['-h'], { stdio: 'ignore' }).error == null;
  const skip = !hasTmux || !cc || !lsofOk || !['linux', 'darwin'].includes(process.platform);

  test('is found in that pane and can be messaged; stopped with ctrl-z, it is in no pane', { skip, timeout: 30_000 }, async () => {
    const dir = path.join(tmp, 'real-pane'), app = path.join(dir, 'agy');
    mkdirSync(path.join(app, 'presence'), { recursive: true });
    // A stand-in for the agy binary: one process named antigravity that takes its presence lock and waits, as agy does.
    const src = path.join(dir, 'hold.c'), holder = path.join(dir, 'antigravity');
    writeFileSync(src, '#include <fcntl.h>\n#include <sys/file.h>\n#include <unistd.h>\nint main(int c, char **v) { int fd = c > 1 ? open(v[1], O_RDWR | O_CREAT | O_CLOEXEC, 0644) : -1; if (fd < 0 || flock(fd, LOCK_EX | LOCK_NB)) return 1; for (;;) pause(); }\n');
    const built = spawnSync(cc, ['-o', holder, src], { encoding: 'utf8' });
    assert.equal(built.status, 0, built.stderr);
    const sid = id(90), lock = path.join(app, 'presence', `${sid}.lock`);
    // The pane runs an interactive shell (job control on), so what is typed at it runs as its own foreground job.
    const t = await startPrivateTmux({ session: 'agy', cmd: ['sh', '-i'], restoreEnv: true });
    const seams = { ...antigravity._deps };
    Object.assign(antigravity._deps, { env: () => envWith(app), windows: () => listWindows(), processes: () => antigravity.processTable(), scanLocks: (files) => antigravity.defaultScanLocks(files) });
    const find = async () => { antigravity.clearCaches(); return antigravity.findSession(sid); };
    const until = async (ok) => { for (let i = 0; i < 50; i++) { const s = await find(); if (ok(s)) return s; await new Promise((r) => setTimeout(r, 100)); } return find(); };
    let pid = null;
    try {
      t.tmux(['send-keys', '-t', '=agy:', `${holder} ${lock}`, 'Enter']);
      const s = await until((x) => x?.live && x.tmux);
      pid = s?.pid ?? null;
      const [windowId, paneId, panePid] = t.tmux(['display', '-p', '-t', '=agy:', '#{window_id} #{pane_id} #{pane_pid}']).stdout.trim().split(' ');
      assert.ok(Number.isInteger(s?.pid) && s.pid !== Number(panePid), 'the lock holder is a job under the pane\'s shell, not the pane\'s own process');
      assert.equal(s.tmux, `agy:${windowId}`, 'a single lookup, so this is the process tree, never the cwd heuristic');
      assert.equal(await antigravity.verifiedPane(s), paneId);
      t.tmux(['send-keys', '-t', '=agy:', 'C-z']);   // stopped: the shell is the foreground job again
      const stopped = await until((x) => x?.live && !x.tmux);
      assert.equal(stopped?.live, true, 'still holding its lock');
      assert.equal(stopped.tmux, undefined);
      assert.equal(await antigravity.verifiedPane(stopped), null, 'nothing would be typed into it');
    } finally {
      Object.assign(antigravity._deps, seams);
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      await t.stop();
    }
  });
});

// ---------------------------------------------------------------- the Antigravity TUI

describe('classifyScreen: the Antigravity TUI', () => {
  test('a running background task line reads busy; a bare > prompt reads idle', () => {
    assert.equal(classifyScreen('● [12:34:56] npm run build running\n\n>').state, 'busy');
    assert.equal(classifyScreen('Some reply text\n\n>').state, 'idle');
    assert.equal(classifyScreen('● [12:34:56] npm run build done\n\n>').state, 'idle', 'a finished task line is not busy');
  });
});
