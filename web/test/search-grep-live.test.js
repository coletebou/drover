// search.grep and the agents running now (core/search/live.js, core/search/grep.js): which agents count as running
// and which transcript files are theirs, the live label on every hit, the live and tmux scopes, Antigravity step logs,
// and Codex rollouts compressed in place (.jsonl.zst). Real ripgrep and zstd where installed, else those tests skip.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { grepTranscripts, findRg, lineParts, liveLabel, agentKey } from '../core/search/grep.js';
import { liveAgents, codexThreadArg, codexStateDb, codexThreads, isCodexAgent, codexInPane, _deps } from '../core/search/live.js';
import { formatGrep, liveLine } from '../core/search/format.js';

const rg = findRg();
const zstd = [...String(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].some((d) => d && existsSync(path.join(d, 'zstd')));
const j = (o) => JSON.stringify(o) + '\n';
const RUNNING = 'aaaaaaaa-1111-2222-3333-444444444444';    // a Claude session running in a tmux pane
const OUTSIDE = 'bbbbbbbb-1111-2222-3333-444444444444';    // a Claude session running outside tmux
const ENDED = 'cccccccc-1111-2222-3333-444444444444';      // a Claude session that has exited
const CODEX_LIVE = '019f8888-1111-72e2-84d4-f6fb9fd90225'; // a Codex TUI in a pane, its rollout compressed
const CODEX_OLD = '019f9999-1111-72e2-84d4-f6fb9fd90225';  // a Codex thread nobody runs
const AGY = 'dddddddd-1111-2222-3333-444444444444';        // an agy conversation holding its lock

describe('which agents run now (live.js)', () => {
  const saved = { ..._deps };
  after(() => Object.assign(_deps, saved));

  test('codexThreadArg reads the thread a Codex command line names, and nothing else', () => {
    assert.equal(codexThreadArg(`/x/bin/codex resume ${CODEX_LIVE}`), CODEX_LIVE);
    assert.equal(codexThreadArg(`codex fork --yolo ${CODEX_LIVE.toUpperCase()}`), CODEX_LIVE);
    assert.equal(codexThreadArg('codex --model gpt-6'), null);
    assert.equal(codexThreadArg('codex exec "resume the work"'), null);
  });

  test('a Codex agent is the binary or its npm launcher running a conversation, never its other commands', () => {
    assert.equal(isCodexAgent(`/x/vendor/aarch64-apple-darwin/bin/codex resume ${CODEX_LIVE}`), true);
    assert.equal(isCodexAgent('node /usr/lib/node_modules/@openai/codex/bin/codex.js --model gpt-6'), true, 'the launcher tmux shows as node on Linux');
    assert.equal(isCodexAgent('codex'), true);
    assert.equal(isCodexAgent('codex app-server --listen stdio'), false);
    assert.equal(isCodexAgent('codex-transcripts tail'), false);
    assert.equal(isCodexAgent('node /home/u/.dotfiles/scripts/claude-space -- --model x'), false);
  });
  test('a pane runs Codex when its process, child or grandchild is Codex; deeper is another agent\'s tool', () => {
    const procs = new Map([
      [10, { ppid: 1, args: '-zsh' }], [11, { ppid: 10, args: 'node /usr/lib/node_modules/@openai/codex/bin/codex.js' }], [12, { ppid: 11, args: '/usr/lib/codex/bin/codex' }],
      [20, { ppid: 1, args: 'node /home/u/.local/bin/claude-space -- --model x' }], [21, { ppid: 20, args: 'claude --settings s.json' }], [22, { ppid: 21, args: '/bin/bash -c codex exec review' }], [23, { ppid: 22, args: 'codex exec review' }],
    ]);
    const kids = new Map();
    for (const [pid, p] of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), pid]);
    assert.equal(codexInPane(10, procs, kids), 11, 'a shell, then the launcher: the launcher is the agent');
    assert.equal(codexInPane(20, procs, kids), null, 'codex exec three levels down is a tool a Claude session ran');
  });
  test('the Codex state database: the highest-numbered one, threads by id and newest first by directory, archived ones left out', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'drover-codexhome-'));
    try {
      for (const n of ['state_4.sqlite', 'state_12.sqlite', 'logs_2.sqlite']) await writeFile(path.join(home, n), '');
      assert.equal(codexStateDb(home), path.join(home, 'state_12.sqlite'));
      assert.equal(codexStateDb(path.join(home, 'none')), null);
      const f = path.join(home, 'state_13.sqlite');
      const db = new DatabaseSync(f);
      db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, updated_at_ms INTEGER, archived INTEGER)');
      const ins = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)');
      ins.run('t-old', '/r/old.jsonl', '/w', 100, 0); ins.run('t-new', '/r/new.jsonl', '/w', 300, 0); ins.run('t-gone', '/r/gone.jsonl', '/w', 900, 1);
      db.close();
      const t = codexThreads(f);
      assert.deepEqual(t.byId('t-old'), [{ id: 't-old', rolloutPath: '/r/old.jsonl' }]);
      assert.deepEqual(t.byCwd('/w', 5).map((r) => r.id), ['t-new', 't-old']);
      assert.deepEqual(t.byCwd('/elsewhere', 5), []);
      t.close();
      await writeFile(path.join(home, 'state_14.sqlite'), 'not a database');
      assert.equal(codexThreads(path.join(home, 'state_14.sqlite')), null, 'an unreadable database lists nothing, never throws');
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  test('running agents: live Claude processes, held agy locks, Codex TUIs in panes; ended or pid-less sessions are not running', async () => {
    const files = new Set(['/p/s/running.jsonl', '/p/s/running/subagents', '/p/s/outside.jsonl', '/agy/t.jsonl', '/r/live.jsonl.zst', '/r/guess.jsonl']);
    Object.assign(_deps, {
      env: () => ({ HOME: '/home/u', CODEX_HOME: '/home/u/.codex' }),
      claudeSessions: async () => [
        { sessionId: RUNNING, pid: 11, alive: true, status: 'busy', name: 'fixer', tmux: 'main:@1.%1', cwd: '/w', transcript: '/p/s/running.jsonl' },
        { sessionId: OUTSIDE, pid: 12, alive: true, status: 'idle', tmux: null, cwd: '/w', transcript: '/p/s/outside.jsonl' },
        { sessionId: ENDED, pid: 13, alive: false, status: 'dead', tmux: 'main:@3.%3', transcript: '/p/s/ended.jsonl' },
        // A background entry `claude agents` reported with no pid: nothing shows it runs.
        { sessionId: 'eeeeeeee-1111-2222-3333-444444444444', pid: null, alive: true, status: 'blocked', transcript: '/p/s/bg.jsonl' },
      ],
      agySessions: async () => [{ id: AGY, live: true, status: 'idle', name: 'agy one', tmux: 'main:@4', pid: 21 }, { id: 'stored-one', live: false }],
      agyTranscript: (s) => (s.id === AGY ? '/agy/t.jsonl' : null),
      panes: async () => [
        { target: 'main:@5.%5', panePid: 31, cmd: 'codex', cwd: '/w' },
        { target: 'main:@6.%6', panePid: 32, cmd: 'node', cwd: '/w2' },   // the npm launcher, as tmux names it on Linux
        { target: 'main:@7.%7', panePid: 33, cmd: 'zsh', cwd: '/w' },
        { target: 'main:@1.%1', panePid: 34, cmd: 'claude', cwd: '/w' },  // the Claude session's own pane
        { target: 'main:@8.%8', panePid: 35, cmd: 'codex', cwd: '/w' },   // a Codex server, no conversation
      ],
      processes: async () => new Map([
        [31, { ppid: 1, args: '-zsh' }], [131, { ppid: 31, args: `/bin/codex resume ${CODEX_LIVE}` }],
        [32, { ppid: 1, args: 'node /usr/lib/node_modules/@openai/codex/bin/codex.js' }], [132, { ppid: 32, args: '/usr/lib/codex/bin/codex' }],
        [33, { ppid: 1, args: '-zsh' }],
        [34, { ppid: 1, args: 'codex --model x' }],   // whatever runs there, the pane is the Claude session's
        [35, { ppid: 1, args: 'codex app-server --listen stdio' }],
      ]),
      codexThreads: () => ({
        byId: (id) => (id === CODEX_LIVE ? [{ id, rolloutPath: '/r/live.jsonl' }] : []),
        byCwd: (cwd) => (cwd === '/w2' ? [{ id: CODEX_OLD, rolloutPath: '/r/guess.jsonl' }] : []),
        close: () => {},
      }),
      exists: (f) => files.has(f) || f === '/home/u/.codex',
    });
    // codexStateDb reads the directory itself: point it at a real one holding a state database.
    const home = await mkdtemp(path.join(tmpdir(), 'drover-codexhome-'));
    try {
      await writeFile(path.join(home, 'state_5.sqlite'), '');
      _deps.env = () => ({ HOME: '/home/u', CODEX_HOME: home });
      const { agents, notes } = await liveAgents();
      assert.deepEqual(notes, []);
      const by = Object.fromEntries(agents.map((a) => [a.sessionId, a]));
      assert.deepEqual(Object.keys(by).sort(), [AGY, CODEX_LIVE, CODEX_OLD, OUTSIDE, RUNNING].sort());
      assert.deepEqual(by[RUNNING].files, ['/p/s/running.jsonl', '/p/s/running/subagents'], 'a Claude session brings its subagents folder');
      assert.equal(by[RUNNING].tmux, 'main:@1.%1'); assert.equal(by[OUTSIDE].tmux, null);
      assert.deepEqual(by[AGY], { engine: 'antigravity', sessionId: AGY, name: 'agy one', status: 'idle', tmux: 'main:@4', pid: 21, cwd: null, via: 'lock', files: ['/agy/t.jsonl'] });
      assert.deepEqual({ ...by[CODEX_LIVE] }, { engine: 'codex', sessionId: CODEX_LIVE, name: null, status: null, tmux: 'main:@5.%5', pid: 131, cwd: '/w', via: 'args', files: ['/r/live.jsonl.zst'] }, 'the rollout Codex compressed in place');
      assert.deepEqual({ via: by[CODEX_OLD].via, tmux: by[CODEX_OLD].tmux, pid: by[CODEX_OLD].pid }, { via: 'cwd', tmux: 'main:@6.%6', pid: 32 }, 'a launcher pane that names no thread is matched by its directory, and says so');
      assert.equal(agents.filter((a) => a.engine === 'codex').length, 2, 'not the Claude pane, the shell, or the server');
    } finally { await rm(home, { recursive: true, force: true }); Object.assign(_deps, saved); }
  });

  test('an engine that fails to list adds a note and no agents', async () => {
    Object.assign(_deps, { claudeSessions: async () => { throw new Error('registry gone'); }, agySessions: async () => [], panes: async () => [], processes: async () => new Map() });
    try {
      const r = await liveAgents();
      assert.deepEqual(r.agents, []);
      assert.match(r.notes[0], /Claude Code sessions not read: registry gone/);
    } finally { Object.assign(_deps, saved); }
  });
});

describe('Antigravity step-log lines', () => {
  test('USER_INPUT is user, PLANNER_RESPONSE its text, thinking and tool calls, GENERIC a tool result, the rest meta', () => {
    assert.deepEqual(lineParts({ type: 'USER_INPUT', content: 'do it' }, 'antigravity').map((p) => [p.role, p.text]), [['user', 'do it']]);
    const plan = lineParts({ type: 'PLANNER_RESPONSE', content: 'On it.', thinking: 'hmm', tool_calls: [{ name: 'Bash', args: { command: 'ls' } }] }, 'antigravity');
    assert.deepEqual(plan.map((p) => [p.role, p.tool ?? null]), [['assistant', null], ['thinking', null], ['tool_use', 'Bash']]);
    const asText = lineParts({ type: 'PLANNER_RESPONSE', content: '', tool_calls: JSON.stringify([{ function: { name: 'Read', arguments: JSON.stringify({ file_path: '/x' }) } }]) }, 'antigravity');
    assert.deepEqual(asText.map((p) => [p.role, p.tool ?? null, p.text]).at(-1), ['tool_use', 'Read', '{"file_path":"/x"}'], 'tool_calls written as JSON text');
    assert.equal(lineParts({ type: 'GENERIC', content: 'exit 0' }, 'antigravity')[0].role, 'tool_result');
    assert.equal(lineParts({ type: 'SYSTEM_MESSAGE', content: 'ctx' }, 'antigravity')[0].role, 'meta');
  });
  test('a live label keeps only what it has; agentKey files a subagent under its Claude session, any case', () => {
    assert.deepEqual(liveLabel({ engine: 'codex', sessionId: 'x', status: null, name: null, tmux: 'm:@1.%1', pid: 4, via: 'args', files: ['/f'] }), { engine: 'codex', tmux: 'm:@1.%1', pid: 4, via: 'args' });
    assert.equal(agentKey('subagent', 'ABC'), 'claude:abc');
    assert.equal(agentKey('codex', null), null);
  });
  test('the formatter says where a running agent is and never offers to resume it', () => {
    assert.equal(liveLine({ tmux: 'main:@1.%1', status: 'busy', name: 'fixer' }), 'running in tmux main:@1.%1  ·  busy  ·  "fixer"');
    assert.equal(liveLine({ pid: 9, via: 'cwd' }), 'running outside tmux (pid 9) (matched by its working directory only)');
    const out = formatGrep({ host: 'devbox', ms: 5, scope: 'tmux', liveAgents: 2, results: [
      { kind: 'claude', sessionId: RUNNING, role: 'user', ts: '2026-12-20T08:00:00Z', snippet: 'kestrel', live: { tmux: 'main:@1.%1', status: 'busy' } },
      { kind: 'claude', sessionId: ENDED, role: 'user', ts: '2026-12-19T08:00:00Z', snippet: 'kestrel' },
    ] });
    assert.match(out, /^2 hits among agents running in tmux on devbox, 2 running in 5 ms/);
    assert.match(out, /● running\n.*kestrel\n.*session aaaaaaaa[^\n]*\n {4}running in tmux main:@1\.%1/);
    assert.doesNotMatch(out, new RegExp(`claude --resume ${RUNNING}`));
    assert.match(out, new RegExp(`claude --resume ${ENDED}`), 'an ended session is still offered for resuming');
  });
});

describe('grepTranscripts with the agents running now', { skip: !rg && 'ripgrep is not installed' }, () => {
  let dir, roots, agents;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'drover-grep-live-'));
    roots = { claude: path.join(dir, 'projects'), codex: path.join(dir, 'sessions'), antigravity: path.join(dir, 'brain') };
    const proj = path.join(roots.claude, '-w');
    await mkdir(path.join(proj, RUNNING, 'subagents'), { recursive: true });
    const said = (sid, text, ts) => j({ type: 'user', sessionId: sid, cwd: '/w', timestamp: ts, message: { content: text } });
    await writeFile(path.join(proj, `${RUNNING}.jsonl`), said(RUNNING, 'the kestrel plan, running in a pane', '2026-12-20T08:00:00Z'));
    await writeFile(path.join(proj, RUNNING, 'subagents', 'agent-a1b2c3.jsonl'), said(RUNNING, 'a subagent read the kestrel notes', '2026-12-20T08:01:00Z'));
    await writeFile(path.join(proj, `${OUTSIDE}.jsonl`), said(OUTSIDE, 'kestrel outside tmux', '2026-12-20T07:00:00Z'));
    // An ended session that quoted the running one: its words show up, but nobody runs it.
    await writeFile(path.join(proj, `${ENDED}.jsonl`), said(ENDED, 'yesterday the kestrel plan was quoted here', '2026-12-19T08:00:00Z'));
    const day = path.join(roots.codex, '2026', '12', '20');
    await mkdir(day, { recursive: true });
    const rollout = [j({ type: 'session_meta', payload: { id: CODEX_LIVE, cwd: '/w/codex' } }), j({ type: 'response_item', timestamp: '2026-12-20T06:00:00Z', payload: { type: 'message', role: 'user', content: [{ text: 'codex kestrel task' }] } })].join('');
    await writeFile(path.join(day, `rollout-2026-12-20T06-00-00-${CODEX_LIVE}.jsonl.zst`), zstdCompressSync(Buffer.from(rollout)));
    await writeFile(path.join(day, `rollout-2026-12-20T05-00-00-${CODEX_OLD}.jsonl`), [j({ type: 'session_meta', payload: { id: CODEX_OLD, cwd: '/w/old' } }), j({ type: 'response_item', timestamp: '2026-12-20T05:00:00Z', payload: { type: 'message', role: 'user', content: [{ text: 'old codex kestrel' }] } })].join(''));
    const logs = path.join(roots.antigravity, AGY, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    const steps = [j({ type: 'USER_INPUT', step_index: 0, created_at: 1797760000, content: 'agy kestrel question' }), j({ type: 'GENERIC', step_index: 1, created_at: 1797760010, content: 'tool printed kestrel.txt' })].join('');
    await writeFile(path.join(logs, 'transcript.jsonl'), steps);
    await writeFile(path.join(logs, 'transcript_full.jsonl'), steps);   // the same steps again: read once
    await writeFile(path.join(roots.antigravity, AGY, 'notes.jsonl'), j({ type: 'USER_INPUT', content: 'kestrel in a file that is no transcript' }));
    const list = [
      { engine: 'claude', sessionId: RUNNING, status: 'busy', name: 'fixer', tmux: 'main:@1.%1', pid: 11, via: 'registry', files: [path.join(proj, `${RUNNING}.jsonl`), path.join(proj, RUNNING, 'subagents')] },
      { engine: 'claude', sessionId: OUTSIDE, status: 'idle', tmux: null, pid: 12, via: 'registry', files: [path.join(proj, `${OUTSIDE}.jsonl`)] },
      { engine: 'codex', sessionId: CODEX_LIVE, tmux: 'main:@5.%5', pid: 31, via: 'args', files: [path.join(day, `rollout-2026-12-20T06-00-00-${CODEX_LIVE}.jsonl.zst`)] },
      { engine: 'antigravity', sessionId: AGY, status: 'idle', tmux: 'main:@4', pid: 21, cwd: '/w/agy', via: 'lock', files: [path.join(logs, 'transcript.jsonl')] },
    ];
    agents = async () => ({ agents: list, notes: [] });
    // grep reads the newest files first, by mtime: each file is as old as its last line, as when an agent wrote it.
    const at = (f, ts) => utimes(f, new Date(ts), new Date(ts));
    await Promise.all([
      at(path.join(proj, `${RUNNING}.jsonl`), '2026-12-20T08:00:00Z'), at(path.join(proj, RUNNING, 'subagents', 'agent-a1b2c3.jsonl'), '2026-12-20T08:01:00Z'),
      at(path.join(proj, `${OUTSIDE}.jsonl`), '2026-12-20T07:00:00Z'), at(path.join(proj, `${ENDED}.jsonl`), '2026-12-19T08:00:00Z'),
      at(path.join(day, `rollout-2026-12-20T06-00-00-${CODEX_LIVE}.jsonl.zst`), '2026-12-20T06:00:00Z'), at(path.join(day, `rollout-2026-12-20T05-00-00-${CODEX_OLD}.jsonl`), '2026-12-20T05:00:00Z'),
      at(path.join(logs, 'transcript.jsonl'), '2026-12-20T09:46:50Z'), at(path.join(logs, 'transcript_full.jsonl'), '2026-12-20T09:46:50Z'),
    ]);
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });
  const grep = (q, o = {}) => grepTranscripts({ pattern: 'kestrel', perSession: 10, ...q }, { roots, rg, env: process.env, agents, ...o });
  const ids = (r) => r.results.map((h) => `${h.kind}:${h.sessionId.slice(0, 8)}:${h.live ? h.live.tmux ?? 'no pane' : '-'}`).sort();

  test('every transcript, each hit from a running agent labelled with where it runs, an ended one not', { skip: !zstd && 'zstd is not installed' }, async () => {
    const r = await grep({});
    assert.equal(r.scope, 'all'); assert.equal(r.liveAgents, 4);
    assert.deepEqual(ids(r), [
      'antigravity:dddddddd:main:@4', 'antigravity:dddddddd:main:@4',
      'claude:aaaaaaaa:main:@1.%1', 'claude:bbbbbbbb:no pane', 'claude:cccccccc:-',
      'codex:019f8888:main:@5.%5', 'codex:019f9999:-', 'subagent:aaaaaaaa:main:@1.%1',
    ]);
    const z = r.results.find((h) => h.sessionId === CODEX_LIVE);
    assert.equal(z.cwd, '/w/codex', 'the working directory of a compressed rollout comes from its session_meta');
    assert.deepEqual(r.results.filter((h) => h.kind === 'antigravity').map((h) => [h.role, h.ts, h.cwd]).sort(), [['tool_result', '2026-12-20T09:46:50.000Z', '/w/agy'], ['user', '2026-12-20T09:46:40.000Z', '/w/agy']]);
  });
  test('live reads only the running agents\' transcripts; tmux only those in a pane', { skip: !zstd && 'zstd is not installed' }, async () => {
    const live = await grep({ live: true });
    assert.equal(live.scope, 'live');
    assert.deepEqual(ids(live), ['antigravity:dddddddd:main:@4', 'antigravity:dddddddd:main:@4', 'claude:aaaaaaaa:main:@1.%1', 'claude:bbbbbbbb:no pane', 'codex:019f8888:main:@5.%5', 'subagent:aaaaaaaa:main:@1.%1']);
    const pane = await grep({ tmux: 'true' });
    assert.equal(pane.scope, 'tmux'); assert.equal(pane.liveAgents, 3);
    assert.ok(pane.results.every((h) => h.live?.tmux), 'every hit runs in a pane');
    assert.ok(!pane.results.some((h) => h.sessionId === OUTSIDE));
    const codexOnly = await grep({ tmux: true, kinds: ['codex'] });
    assert.deepEqual(ids(codexOnly), ['codex:019f8888:main:@5.%5']); assert.equal(codexOnly.liveAgents, 1);
  });
  test('live with nothing running, or with no way to know, finds nothing and says why', async () => {
    const none = await grep({ tmux: true }, { agents: async () => ({ agents: [], notes: [] }) });
    assert.deepEqual(none.results, []); assert.match(none.notes.join(), /no agents running in a tmux pane/);
    const unknown = await grep({ live: true }, { agents: null });
    assert.deepEqual(unknown.results, []); assert.match(unknown.notes.join(), /could not be read/);
    const broken = await grep({ live: true }, { agents: async () => { throw new Error('boom'); } });
    assert.match(broken.notes.join(), /which agents run now is not known: boom/);
    const all = await grep({ kinds: ['claude'] }, { agents: null });
    assert.equal(all.results.length, 3, 'without the list a plain grep still answers, unlabelled'); assert.ok(all.results.every((h) => !h.live));
  });
  test('each root is searched on its own: the newest hits of the merged list survive a small limit', { skip: !zstd && 'zstd is not installed' }, async () => {
    const r = await grep({ limit: 2, perSession: 1 });
    assert.equal(r.truncated, true);
    assert.deepEqual(r.results.map((h) => h.ts), ['2026-12-20T09:46:50.000Z', '2026-12-20T08:01:00Z']);
  });
});
