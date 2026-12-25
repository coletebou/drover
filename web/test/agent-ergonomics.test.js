// Agent ergonomics: feature queries instead of `events.state | jq`, additive feature edits, sessions.list status and
// live that never list an ended row, tmux.windows filters, sessions.message hints (another host, a slash command, a
// session that just started), bounded search answers and stale "busy" Claude sessions. Everything runs in a temp
// HOME with made-up hosts, sessions and features; no ssh, no real tmux server, no real agent.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes } from 'node:fs/promises';
import { createServer as netServer } from 'node:net';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-ergo-'));
const HOME = path.join(tmp, 'home');
process.env.HOME = HOME;
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.DROVER_PROFILES = path.join(tmp, 'profiles.json');
process.env.DROVER_HOST = 'box-a';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CODEX_HOME = path.join(tmp, 'codex');
process.env.OPENCLAW_MANAGER_STATE_DIR = path.join(tmp, 'openclaw');
process.env.HERMES_HOME = path.join(tmp, 'no-hermes');
await mkdir(path.join(HOME, '.ssh'), { recursive: true });
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
await mkdir(process.env.DROVER_STATE, { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'box-b\nbox-c\n');
await writeFile(path.join(HOME, '.ssh', 'config'), 'Host box-b\n  HostName 192.0.2.2\nHost box-c\n  HostName 192.0.2.3\n');
await writeFile(process.env.DROVER_EVENTS, '');
await writeFile(process.env.DROVER_PROFILES, JSON.stringify({ claude: { models: [], profiles: [{ id: 'claude-plain', label: 'plain', argv: [], env: {}, default: true }] }, codex: { models: [], profiles: [{ id: 'codex-plain', label: 'plain', argv: [], env: {}, default: true }] } }));
// `claude agents` and `codex` answer at once (nothing listed), so a session lookup never waits on a real CLI.
const bin = path.join(tmp, 'bin');
await mkdir(bin);
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const events = await import('../core/events.js');
const sf = await import('../core/session-filter.js');
const claude = await import('../core/claude.js');
const launchMod = await import('../core/launch.js');
const api = await import('../core/api.js');
const query = await import('../core/search/query.js');
const { Store } = await import('../core/search/store.js');
const mcp = await import('../mcp/server.js');
after(async () => { await rm(tmp, { recursive: true, force: true }); });

const T = (n) => `2026-12-0${n}T10:00:00.000Z`;
const feat = (fid, extra = {}) => ({ id: `e-${fid}-${extra.ts ?? 1}`, ts: extra.ts ?? T(1), type: 'feature', fid, ...extra });

// ---------------------------------------------------------------------------------------------------------------
describe('feature queries (events.filterFeatures, events.findFeature)', () => {
  const features = events.fold([
    feat('f-cache', { ts: T(1), state: 'in-progress', title: 'needs-owner: pick A or B for the cache key', repo: 'owner/drover', notes: 'Cache key choice. '.repeat(30), links: ['#12'] }),
    feat('f-ship', { ts: T(2), state: 'shipped', title: 'Board lanes', repo: 'drover', links: ['!40', 'feat/lanes'] }),
    feat('f-other', { ts: T(3), state: 'in-progress', title: 'Needs-Owner: rename the CLI', repo: 'webapp' }),
    feat('f-old', { ts: T(4), state: 'abandoned', title: 'old spike', repo: 'webapp', notes: 'the osprey parser' }),
  ]).features;

  test('each filter alone, and together; total is every feature, matched counts before limit; the fold order (newest update first) stays', () => {
    assert.deepEqual(events.filterFeatures(features, {}).features.map((f) => f.fid), ['f-old', 'f-other', 'f-ship', 'f-cache']);
    assert.deepEqual(events.filterFeatures(features, { state: 'in-progress' }).features.map((f) => f.fid), ['f-other', 'f-cache']);
    assert.deepEqual(events.filterFeatures(features, { state: 'shipped,abandoned' }).features.map((f) => f.fid), ['f-old', 'f-ship']);
    assert.deepEqual(events.filterFeatures(features, { repo: 'drover' }).features.map((f) => f.fid), ['f-ship', 'f-cache'], '"drover" also matches owner/drover');
    assert.deepEqual(events.filterFeatures(features, { repo: 'DROVER' }).features.map((f) => f.fid), ['f-ship', 'f-cache']);
    assert.deepEqual(events.filterFeatures(features, { titlePrefix: 'needs-owner:' }).features.map((f) => f.fid), ['f-other', 'f-cache'], 'any case');
    assert.deepEqual(events.filterFeatures(features, { q: 'osprey' }).features.map((f) => f.fid), ['f-old'], 'q looks in notes');
    assert.deepEqual(events.filterFeatures(features, { q: 'lanes !40' }).features.map((f) => f.fid), ['f-ship'], 'every word, in title and links');
    assert.deepEqual(events.filterFeatures(features, { fid: 'f-ship, f-old' }).features.map((f) => f.fid), ['f-old', 'f-ship']);
    const r = events.filterFeatures(features, { state: 'in-progress', titlePrefix: 'needs-owner:', repo: 'drover' });
    assert.deepEqual([r.features.map((f) => f.fid), r.total, r.matched], [['f-cache'], 4, 1]);
    const lim = events.filterFeatures(features, { state: 'in-progress', limit: 1 });
    assert.deepEqual([lim.features.map((f) => f.fid), lim.matched], [['f-other'], 2]);
  });
  test('compact cuts notes to 200 characters and keeps their full length; a short note is left as it is', () => {
    const r = events.filterFeatures(features, { compact: true });
    const cache = r.features.find((f) => f.fid === 'f-cache');
    assert.equal(cache.notes.length, 200); assert.ok(cache.notes.endsWith('…'));
    assert.equal(cache.notesChars, 'Cache key choice. '.repeat(30).length);
    assert.equal(r.features.find((f) => f.fid === 'f-old').notes, 'the osprey parser');
    assert.equal(r.features.find((f) => f.fid === 'f-old').notesChars, undefined);
  });
  test('a bad state or limit is an error that says what is allowed, never an empty answer', () => {
    assert.throws(() => events.filterFeatures(features, { state: 'done' }), /unknown feature state done; the states are not-started, in-progress, shipped, abandoned/);
    assert.throws(() => events.filterFeatures(features, { limit: -1 }), /limit must be a whole number/);
    assert.throws(() => events.filterFeatures(features, { limit: 'many' }), /limit must be a whole number/);
  });
  test('findFeature: the exact fid, else the one fid it starts; several or none is an error naming them', () => {
    assert.equal(events.findFeature(features, 'f-ship').title, 'Board lanes');
    assert.equal(events.findFeature(features, 'f-sh').fid, 'f-ship');
    assert.throws(() => events.findFeature(features, 'f-o'), (e) => /is the start of 2 features: f-old, f-other/.test(e.message) && e.candidates.length === 2);
    assert.throws(() => events.findFeature(features, 'nope'), /feature not found: "nope"/);
    assert.throws(() => events.findFeature(features, ''), /fid must be a non-empty string/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('additive feature edits (appendNotes, addLinks)', () => {
  test('older events fold exactly as before: notes replace, links join', () => {
    const legacy = [
      feat('f1', { ts: T(1), state: 'in-progress', title: 'one', notes: 'first', links: ['#1'] }),
      feat('f1', { ts: T(2), notes: 'second', links: ['#2', '#1'] }),
      feat('f1', { ts: T(3), state: 'shipped' }),
    ];
    assert.deepEqual(events.fold(legacy).features, [{ fid: 'f1', created: T(1), updated: T(3), state: 'shipped', title: 'one', repo: '', notes: 'second', links: ['#1', '#2'] }]);
  });
  test('appendNotes adds a line under the notes (or starts them); notes then appendNotes in one event replaces, then adds', () => {
    const f = (evs) => events.fold(evs).features[0];
    assert.equal(f([feat('f2', { ts: T(1), appendNotes: 'started' })]).notes, 'started');
    assert.equal(f([feat('f2', { ts: T(1), notes: 'plan' }), feat('f2', { ts: T(2), appendNotes: 'step 1 done' }), feat('f2', { ts: T(3), appendNotes: 'step 2 done' })]).notes, 'plan\nstep 1 done\nstep 2 done');
    assert.equal(f([feat('f2', { ts: T(1), notes: 'old' }), feat('f2', { ts: T(2), notes: 'new', appendNotes: 'and more' })]).notes, 'new\nand more');
    assert.equal(f([feat('f2', { ts: T(1), notes: 'kept' }), feat('f2', { ts: T(2), appendNotes: '' })]).notes, 'kept', 'an empty line adds nothing');
  });
  test('addLinks joins and deduplicates, like links, alone or with links', () => {
    const f = events.fold([feat('f3', { ts: T(1), links: ['#1'] }), feat('f3', { ts: T(2), addLinks: ['#2', '#1'] }), feat('f3', { ts: T(3), links: ['#3'], addLinks: ['#3', '#4'] })]).features[0];
    assert.deepEqual(f.links, ['#1', '#2', '#3', '#4']);
  });
  test('validateEvent refuses a non-string appendNotes and an addLinks that is not a list of strings', () => {
    assert.throws(() => events.validateEvent({ type: 'feature', fid: 'x', appendNotes: 3 }), /appendNotes must be a string/);
    assert.throws(() => events.validateEvent({ type: 'feature', fid: 'x', addLinks: '#1' }), /addLinks must be a list of strings/);
    assert.throws(() => events.validateEvent({ type: 'feature', fid: 'x', addLinks: [1] }), /addLinks must be a list of strings/);
    assert.doesNotThrow(() => events.validateEvent({ type: 'feature', fid: 'x', appendNotes: 'ok', addLinks: ['#1'] }));
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('features.list, features.get and the events.state feature filters through the op table', () => {
  before(async () => {
    await api.dispatchRecorded('features.upsert', { fid: 'op-a', state: 'in-progress', title: 'needs-owner: choose the port', repo: 'drover', notes: 'context', links: ['#7'], actor: 'tester' });
    await api.dispatchRecorded('features.upsert', { fid: 'op-b', state: 'shipped', title: 'Faster board', repo: 'webapp', actor: 'tester' });
  });
  test('features.upsert with appendNotes and addLinks adds to what is there without reading it; features.get reads the result', async () => {
    await api.dispatchRecorded('features.upsert', { fid: 'op-a', appendNotes: 'asked on 12-06', addLinks: ['#8', '#7'], actor: 'tester' });
    await api.dispatchRecorded('features.upsert', { fid: 'op-a', addLinks: '#9, #8', actor: 'tester' });
    const f = await api.dispatch('features.get', { fid: 'op-a' });
    assert.equal(f.notes, 'context\nasked on 12-06');
    assert.deepEqual(f.links, ['#7', '#8', '#9']);
    assert.equal(f.title, 'needs-owner: choose the port', 'fields not given stay');
    await assert.rejects(api.dispatch('features.get', { fid: 'op-' }), /is the start of 2 features/);
    await assert.rejects(api.dispatch('features.get', {}), /fid must be a non-empty string/);
  });
  test('features.list answers { features, total, matched } for the filters', async () => {
    const r = await api.dispatch('features.list', { titlePrefix: 'NEEDS-OWNER:', state: 'in-progress' });
    assert.deepEqual([r.features.map((f) => f.fid), r.total, r.matched], [['op-a'], 2, 1]);
    assert.equal((await api.dispatch('features.list', {})).features.length, 2);
  });
  test('events.state without feature filters is unchanged; with them it narrows features and says how many matched', async () => {
    const whole = await api.dispatch('events.state', {});
    assert.ok(['features', 'notes', 'pins', 'chats', 'launches', 'ops', 'count', 'file'].every((k) => k in whole));
    assert.equal(whole.featuresMatched, undefined);
    assert.deepEqual(Object.keys(await api.dispatch('events.state', { keys: 'features,pins' })), ['features', 'pins']);
    const narrowed = await api.dispatch('events.state', { state: 'shipped' });
    assert.deepEqual(Object.keys(narrowed).sort(), ['features', 'featuresMatched', 'featuresTotal'], 'filters without keys mean keys: features');
    assert.deepEqual([narrowed.features.map((f) => f.fid), narrowed.featuresTotal, narrowed.featuresMatched], [['op-b'], 2, 1]);
    const withPins = await api.dispatch('events.state', { keys: ['features', 'pins'], repo: 'drover' });
    assert.deepEqual([Object.keys(withPins).sort(), withPins.features.map((f) => f.fid)], [['features', 'featuresMatched', 'featuresTotal', 'pins'], ['op-a']]);
    await assert.rejects(api.dispatch('events.state', { state: 'nope' }), /unknown feature state nope/);
  });
  test('the daemon cache: a feature write drops cached features.list answers, so the next read sees it', async () => {
    const first = await api.dispatchCached('features.list', { q: 'tribble' });
    assert.equal(first.result.matched, 0);
    await api.dispatchRecorded('features.upsert', { fid: 'op-c', title: 'tribble count', actor: 'tester' });
    assert.equal((await api.dispatchCached('features.list', { q: 'tribble' })).result.matched, 1);
    await api.dispatchRecorded('events.append', { event: { type: 'feature', fid: 'op-d', title: 'tribble two' }, actor: 'tester' });
    assert.equal((await api.dispatchCached('features.list', { q: 'tribble' })).result.matched, 2);
  });
  test('MCP: drover_features_list and drover_features_get exist; drover_state and drover_feature_upsert take the new arguments', async () => {
    const calls = [];
    const s = mcp.createServer({ dispatch: async (op, args) => { calls.push({ op, args }); return { ok: true }; }, log: () => {} });
    const list = (await s.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
    const names = new Set(list.map((t) => t.name));
    assert.ok(names.has('drover_features_list') && names.has('drover_features_get'));
    const call = (name, args) => s.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
    await call('drover_state', { titlePrefix: 'needs-owner:', state: 'in-progress', limit: 5, compact: true });
    await call('drover_feature_upsert', { fid: 'x', appendNotes: 'line', addLinks: ['#1'] });
    await call('drover_features_list', { repo: 'drover' });
    assert.deepEqual(calls.map((c) => c.op), ['events.state', 'features.upsert', 'features.list']);
    assert.deepEqual(calls[0].args, { titlePrefix: 'needs-owner:', state: 'in-progress', limit: 5, compact: true });
    assert.deepEqual([calls[1].args.appendNotes, calls[1].args.addLinks], ['line', ['#1']]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('sessions: status filter, and live never lists an ended row', () => {
  const rows = [
    { id: 'a', engine: 'claude', live: true, status: 'busy', name: 'one' },
    { id: 'b', engine: 'claude', live: true, status: 'waiting', name: 'two' },
    { id: 'c', kind: 'headless', engine: 'claude', live: true, status: 'failed', name: 'three' },
    { id: 'd', kind: 'headless', engine: 'codex', live: true, status: 'Exited', name: 'four' },
    { id: 'e', engine: 'codex', live: false, status: 'rollout', name: 'five' },
  ];
  test('status: one or several, any case; live true leaves out a row whose status says it ended, live false takes it', () => {
    assert.deepEqual(sf.filterSessions(rows, { status: 'busy,WAITING' }).sessions.map((s) => s.id), ['a', 'b']);
    assert.deepEqual(sf.filterSessions(rows, { live: true }).sessions.map((s) => s.id), ['a', 'b']);
    assert.deepEqual(sf.filterSessions(rows, { live: 'false' }).sessions.map((s) => s.id), ['c', 'd', 'e']);
    assert.equal(sf.filtersGiven({ status: 'busy' }), true);
    for (const st of ['exited', 'stopped', 'dead', 'done', 'failed', 'error', 'crashed', 'killed', 'ended']) assert.equal(sf.endedStatus(st), true, st);
    for (const st of ['busy', 'idle', 'waiting', 'ready', 'starting', 'failover', 'transcript', undefined]) assert.equal(sf.endedStatus(st), false, String(st));
  });
  test('sessions.list: a headless agent that exited, or that was stopped, is not live, and compact plus live:true leaves it out', async () => {
    let seq = 0;
    class FakeHeadless {
      constructor(opts) { this.opts = opts; this.sessionId = `hl-${++seq}`; this.argv = ['-p']; FakeHeadless.last = this; }
      // stop() leaves the child to exit later, so the listing sees the entry as stopped (not yet exited).
      send() {} stop() {}
    }
    launchMod._deps.HeadlessClaude = FakeHeadless;
    launchMod._deps.agentPath = async () => process.env.PATH;
    launchMod._deps.trustFolder = async () => null;
    const running = await launchMod.launch({ engine: 'claude', mode: 'headless', cwd: tmp, name: 'hl-running' }, { actor: 't' });
    const crashed = await launchMod.launch({ engine: 'claude', mode: 'headless', cwd: tmp, name: 'hl-crashed' }, { actor: 't' });
    FakeHeadless.last.opts.onExit(1, null);
    const stopped = await launchMod.launch({ engine: 'claude', mode: 'headless', cwd: tmp, name: 'hl-stopped' }, { actor: 't' });
    launchMod.headlessStop(stopped.headlessId);
    const all = (await api.dispatch('sessions.list', { includeRecent: false })).sessions.filter((s) => s.kind === 'headless');
    const by = Object.fromEntries(all.map((s) => [s.id, s]));
    assert.deepEqual([by[running.headlessId].live, by[crashed.headlessId].live, by[stopped.headlessId].live], [true, false, false]);
    assert.deepEqual([by[crashed.headlessId].status, by[stopped.headlessId].status], ['exited', 'stopped']);
    const live = await api.dispatch('sessions.list', { includeRecent: false, compact: true, live: true });
    assert.deepEqual(live.sessions.filter((s) => s.kind === 'headless').map((s) => s.id), [running.headlessId]);
    const busy = await api.dispatch('sessions.list', { includeRecent: false, status: 'exited,stopped' });
    assert.deepEqual(busy.sessions.map((s) => s.id).sort(), [crashed.headlessId, stopped.headlessId].sort());
    launchMod.headlessStop(running.headlessId);
  });
  test('a `claude agents` entry with no pid whose state says it ended (done, failed) is not alive, so not live', async () => {
    const fake = path.join(bin, 'claude');
    await writeFile(fake, `#!/bin/sh\necho '${JSON.stringify([{ sessionId: 'cli-done-0001', state: 'done', cwd: '/w' }, { sessionId: 'cli-fail-0001', state: 'failed', cwd: '/w' }, { sessionId: 'cli-run-0001', state: 'running', cwd: '/w' }])}'\n`, { mode: 0o755 });
    try {
      claude.resetAgentsCliPause();
      const by = Object.fromEntries((await claude.listSessions()).map((s) => [s.sessionId, s.alive]));
      assert.deepEqual([by['cli-done-0001'], by['cli-fail-0001'], by['cli-run-0001']], [false, false, true]);
      const listed = (await api.dispatch('sessions.list', { includeRecent: false, live: true })).sessions.map((s) => s.id);
      assert.ok(listed.includes('cli-run-0001') && !listed.includes('cli-done-0001') && !listed.includes('cli-fail-0001'));
    } finally { await writeFile(fake, '#!/bin/sh\necho "[]"\n', { mode: 0o755 }); claude.resetAgentsCliPause(); }
  });
  test('sessions.list runs `claude agents` once for a minute of listings, with the login left alone, and fresh runs it again', async () => {
    const fake = path.join(bin, 'claude'), count = path.join(tmp, 'agents-runs');
    await writeFile(count, '');
    await writeFile(fake, `#!/bin/sh\necho "simple=$CLAUDE_CODE_SIMPLE" >> '${count}'\necho '${JSON.stringify([{ sessionId: 'cli-share-0001', state: 'running', cwd: '/w' }])}'\n`, { mode: 0o755 });
    const runs = async () => (await readFile(count, 'utf8')).split('\n').filter(Boolean);
    try {
      claude.resetAgentsCliPause();
      const ids = (r) => r.result.sessions.map((s) => s.id);
      assert.ok(ids(await api.dispatchCached('sessions.list', { includeRecent: false })).includes('cli-share-0001'));
      // other arguments are another op-cache key, so they reach the listing again: the CLI is still not run again
      assert.ok(ids(await api.dispatchCached('sessions.list', { includeRecent: false, compact: true })).includes('cli-share-0001'));
      assert.deepEqual(await runs(), ['simple=1']);
      await api.dispatchCached('sessions.list', { includeRecent: false, fresh: true });
      assert.deepEqual(await runs(), ['simple=1', 'simple=1'], 'fresh reaches the CLI');
    } finally { await writeFile(fake, '#!/bin/sh\necho "[]"\n', { mode: 0o755 }); claude.resetAgentsCliPause(); }
  });
  test('MCP drover_sessions applies status and live again over an answer from a host that ignored them', async () => {
    const s = mcp.createServer({ dispatch: async () => ({ sessions: rows, matched: rows.length }), log: () => {} });
    const r = await s.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drover_sessions', arguments: { live: true } } });
    assert.deepEqual(JSON.parse(r.result.content[0].text).sessions.map((x) => x.id), ['a', 'b']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('tmux.windows filters', () => {
  const wins = [
    { target: 'agents:1', session: 'agents', index: 1, windowId: '@1', name: 'Build-Fix', cmd: 'claude', cwd: '/w/a', activityTs: 3000, paneId: '%1', panePid: 11, panes: 1, sessionAttached: true, agent: { engine: 'claude', sessionId: 's1', name: 'build-fix', status: 'busy', pid: 11 }, screen: { state: 'busy', reason: 'esc to interrupt' }, tail: ['a', 'b', 'c'] },
    { target: 'agents:2', session: 'agents', index: 2, windowId: '@2', name: 'shell', cmd: 'zsh', cwd: '/w/b', activityTs: 9000, paneId: '%2', panePid: 12, panes: 1, sessionAttached: true, agent: null },
    { target: 'work:1', session: 'work', index: 1, windowId: '@3', name: 'review', cmd: 'codex', cwd: '/w/c', activityTs: 5000, paneId: '%3', panePid: 13, panes: 2, sessionAttached: false, agent: { engine: 'codex', status: 'unknown' }, screen: { state: 'dialog' }, dialog: { question: 'Allow?' }, hash: 'h1', tail: ['x'] },
  ];
  test('session, name, agentOnly and limit (most recently active first); nothing given is everything in tmux\'s order', () => {
    assert.deepEqual(sf.filterWindows(wins, {}).map((w) => w.target), ['agents:1', 'agents:2', 'work:1']);
    assert.deepEqual(sf.filterWindows(wins, { session: 'work' }).map((w) => w.target), ['work:1']);
    assert.deepEqual(sf.filterWindows(wins, { session: 'agents,work', name: 'BUILD' }).map((w) => w.target), ['agents:1']);
    assert.deepEqual(sf.filterWindows(wins, { agentOnly: true }).map((w) => w.target), ['agents:1', 'work:1']);
    assert.deepEqual(sf.filterWindows(wins, { limit: 2 }).map((w) => w.target), ['agents:2', 'work:1']);
    assert.equal(sf.windowFiltersGiven({ agentOnly: false }), false);
    assert.equal(sf.windowFiltersGiven({ name: 'x' }), true);
    assert.throws(() => sf.filterWindows(wins, { limit: 1.5 }), /limit must be a whole number/);
    assert.throws(() => sf.filterWindows(wins, { agentOnly: 'maybe' }), /agentOnly must be true or false/);
  });
  test('compact keeps where it is, its agent, the screen state and a dialog with its hash; pane lines and ids go', () => {
    const c = wins.map(sf.compactWindow);
    assert.deepEqual(c[0], { target: 'agents:1', session: 'agents', index: 1, windowId: '@1', name: 'Build-Fix', cmd: 'claude', cwd: '/w/a', activityTs: 3000, agent: wins[0].agent, screen: { state: 'busy' } });
    assert.deepEqual([c[2].dialog, c[2].hash], [{ question: 'Allow?' }, 'h1']);
    assert.ok(JSON.stringify(c).length < JSON.stringify(wins).length * 0.8);
  });
  test('MCP drover_tmux_windows sends the filters, and narrows an answer from a host that ignored them', async () => {
    const calls = [];
    const s = mcp.createServer({ dispatch: async (op, args) => { calls.push({ op, args }); return wins; }, log: () => {} });
    const r = await s.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drover_tmux_windows', arguments: { host: 'box-b', agentOnly: true, compact: true } } });
    assert.deepEqual(calls[0], { op: 'tmux.windows', args: { host: 'box-b', agentOnly: true, compact: true } });
    const out = JSON.parse(r.result.content[0].text);
    assert.deepEqual(out.map((w) => w.target), ['agents:1', 'work:1']);
    assert.equal(out[0].tail, undefined);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('sessions.message: another host, a slash command, a session that just started', () => {
  const SESS = path.join(tmp, 'claude', 'sessions');
  test('not here, but the board\'s cached rows show it live on box-b: the error names box-b and the session, with no ssh', async () => {
    await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-b' }), async () => ({ host: 'box-b', ok: true, ts: new Date().toISOString(), sessions: [
      { id: '7f3c9a10-aaaa-4bbb-8ccc-000000000001', engine: 'claude', name: 'deploy-fix', live: true, status: 'idle' },
      { id: '7f3c9a10-dead-4bbb-8ccc-000000000002', engine: 'claude', name: 'old-one', live: false, status: 'dead' },
    ] }), { fresh: true });
    await assert.rejects(api.local['sessions.message']({ id: 'deploy-fix', text: 'hello' }), (e) => {
      assert.match(e.message, /^session not found \(asked box-a\); the board last saw a live session "deploy-fix" \(claude 7f3c9a10-aaaa-4bbb-8ccc-000000000001, idle\) on box-b as of \d+s ago: resend with host "box-b"$/);
      assert.deepEqual(e.elsewhere.map((x) => [x.host, x.route, x.name]), [['box-b', 'box-b', 'deploy-fix']]);
      return true;
    });
    await assert.rejects(api.local['sessions.message']({ id: '7f3c9a10', text: 'hello' }), /"deploy-fix".*on box-b/, 'an id prefix of 4+ characters');
    await assert.rejects(api.local['sessions.message']({ id: 'old-one', text: 'hello' }), (e) => e.message === 'session not found' && !e.elsewhere, 'a dead row is no hint');
    await assert.rejects(api.local['sessions.message']({ id: 'nobody', text: 'hello' }), (e) => e.message === 'session not found');
  });
  test('with no host named, the message goes to the one host whose fresh row shows the session, and the result says so', async () => {
    const { fakePeer } = await import('./fake-peer.js');
    const remote = await import('../core/remote.js');
    const peers = fakePeer(remote, ({ op, args }) => (op === 'sessions.message' ? { ok: true, event: 'ev-far', session: { id: args.id, name: 'deploy-fix', status: 'idle' } } : `ERR:unexpected ${op}`));
    try {
      const r = await api.dispatch('sessions.message', { id: 'deploy-fix', text: 'hello' });
      assert.equal(r.event, 'ev-far');
      assert.deepEqual([r.routedTo.host, r.routedTo.id, r.routedTo.name], ['box-b', '7f3c9a10-aaaa-4bbb-8ccc-000000000001', 'deploy-fix']);
      assert.match(r.routedTo.why, /^not on this machine; live on box-b as of \d+ s ago, the only host that shows it$/);
      assert.deepEqual(peers.calls.map((c) => [c.host, c.op, c.args.id, c.args.text]), [['box-b', 'sessions.message', 'deploy-fix', 'hello']]);
      // The full id routes too; an id prefix is a guess and stays the error with its hint.
      assert.equal((await api.dispatch('sessions.message', { id: '7f3c9a10-aaaa-4bbb-8ccc-000000000001', text: 'again' })).routedTo.host, 'box-b');
      await assert.rejects(api.dispatch('sessions.message', { id: '7f3c9a10', text: 'hello' }), /resend with host "box-b"/);
      await assert.rejects(api.dispatch('sessions.message', { id: 'nobody', text: 'hello' }), (e) => e.message === 'session not found');
      assert.equal(peers.calls.length, 2, 'nothing was sent for the two that were refused');
      // Two hosts show a session of that name: nobody picks for the sender.
      await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-c' }), async () => ({ host: 'box-c', ok: true, ts: new Date().toISOString(), sessions: [{ id: '9a9a9a9a-aaaa-4bbb-8ccc-000000000009', engine: 'claude', name: 'deploy-fix', live: true, status: 'idle' }] }), { fresh: true });
      await assert.rejects(api.dispatch('sessions.message', { id: 'deploy-fix', text: 'hello' }), /^Error: session not found/);
      assert.equal(peers.calls.length, 2);
      api.cache.invalidate('fleet.host');
      // A row read long ago is not where the session is now.
      await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-b' }), async () => ({ host: 'box-b', ok: true, ts: new Date(Date.now() - 10 * 60_000).toISOString(), sessions: [{ id: '7f3c9a10-aaaa-4bbb-8ccc-000000000001', engine: 'claude', name: 'deploy-fix', live: true, status: 'idle' }] }), { fresh: true });
      await assert.rejects(api.dispatch('sessions.message', { id: 'deploy-fix', text: 'hello' }), /resend with host "box-b"/);
      assert.equal(peers.calls.length, 2);
      api.cache.invalidate('fleet.host');
      // A failed refresh keeps those sessions and stamps ts with the failure. That stamp is not a fresh read:
      // the message stays unsent, and the hint ages from asOf.
      const staleRead = new Date(Date.now() - 10 * 60_000).toISOString();
      const yes = Boolean(1);
      await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-b' }), async () => ({ host: 'box-b', ok: false, stale: yes, ts: new Date().toISOString(), asOf: staleRead, error: 'box-b: sessions.list timed out', sessions: [{ id: '7f3c9a10-aaaa-4bbb-8ccc-000000000001', engine: 'claude', name: 'deploy-fix', live: yes, status: 'idle' }] }), { fresh: yes });
      const staleHint = await api.elsewhereFromCache('deploy-fix');
      assert.equal(staleHint.length, 1);
      assert.ok(staleHint[0].seenAgoS >= 120, `a failed refresh must age from asOf, not ts (seen ${staleHint[0].seenAgoS}s ago)`);
      await assert.rejects(api.dispatch('sessions.message', { id: 'deploy-fix', text: 'hello' }), /resend with host "box-b"/);
      assert.equal(peers.calls.length, 2);
      api.cache.invalidate('fleet.host');
      // A row with no time at all is not a fresh read either: a missing age must not count.
      await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-b' }), async () => ({ host: 'box-b', ok: yes, sessions: [{ id: '7f3c9a10-aaaa-4bbb-8ccc-000000000001', engine: 'claude', name: 'deploy-fix', live: yes, status: 'idle' }] }), { fresh: yes });
      assert.equal((await api.elsewhereFromCache('deploy-fix'))[0].seenAgoS, null);
      await assert.rejects(api.dispatch('sessions.message', { id: 'deploy-fix', text: 'hello' }), /resend with host "box-b"/);
      assert.equal(peers.calls.length, 2);
      api.cache.invalidate('fleet.host');
      // A failed refresh of a read from the last two minutes still routes: asOf is inside the window.
      await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-b' }), async () => ({ host: 'box-b', ok: false, stale: yes, ts: new Date().toISOString(), asOf: new Date(Date.now() - 30_000).toISOString(), error: 'box-b: sessions.list timed out', sessions: [{ id: '7f3c9a10-aaaa-4bbb-8ccc-000000000001', engine: 'claude', name: 'deploy-fix', live: yes, status: 'idle' }] }), { fresh: yes });
      assert.equal((await api.dispatch('sessions.message', { id: 'deploy-fix', text: 'still here' })).routedTo.host, 'box-b');
      assert.equal(peers.calls.length, 3);
    } finally { remote.stopAll(); api.cache.invalidate('fleet.host'); }
  });
  test('a slash command delivered through a Claude session\'s inbox comes back with a warning; plain text does not', async () => {
    const sock = path.join(tmp, 'inbox.sock');
    const got = [];
    const server = netServer((c) => { let b = ''; c.on('data', (d) => { b += d; }); c.on('end', () => { got.push(b); c.end(); }); });
    await new Promise((r) => server.listen(sock, r));
    try {
      const sid = '0b1e2c3d-1111-4222-8333-444455556666';
      await writeFile(path.join(SESS, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: tmp, name: 'slash-target', status: 'idle', kind: 'interactive', startedAt: Date.now(), updatedAt: Date.now(), statusUpdatedAt: Date.now(), tmux: 'agents:@4.%9', messagingSocketPath: sock }));
      const sha = createHash('sha256').update(path.resolve(sock)).digest('hex');
      await writeFile(path.join(SESS, `${process.pid}.${sha}.key`), JSON.stringify({ peerToken: 'fake-peer-token' }));
      const slash = await api.local['sessions.message']({ id: 'slash-target', text: '  /goal finish the parser' });
      assert.equal(slash.ok, true);
      assert.match(slash.warning, /^\/goal was delivered through the session's inbox as plain user text: Claude Code does not run a slash command that arrives this way\. To run it, type it into the session's tmux pane with drover_tmux_send \/ tmux\.send \(its window is agents:@4\)\.$/);
      const plain = await api.local['sessions.message']({ id: 'slash-target', text: 'please finish /tmp/x' });
      assert.equal(plain.warning, undefined);
      assert.equal(got.length, 2);
    } finally { server.close(); await rm(path.join(SESS, `${process.pid}.json`), { force: true }); }
  });
  test('findSession reads the registry once more when a just-written pid file could not be read yet', async () => {
    const live = { pid: process.pid, alive: true, sessionId: '9a8b7c6d-0000-4000-8000-000000000001', name: 'fresh', tmux: null };
    let reads = 0;
    const registry = async () => (++reads === 1 ? [] : [live]);
    const found = await claude.findSession('9a8b7c6d', { registry, sessions: async () => [], windows: async () => [], unsettled: () => true, settleMs: 1 });
    assert.equal(found?.name, 'fresh'); assert.equal(reads, 2);
    reads = 0;
    assert.equal(await claude.findSession('9a8b7c6d', { registry, sessions: async () => [], windows: async () => [], unsettled: () => false }), null, 'a settled registry is believed');
    assert.equal(reads, 1);
  });
  test('the real registry: a half-written pid file from a second ago marks it unsettled; an old unreadable one does not', async () => {
    const torn = path.join(SESS, '999991.json');
    await writeFile(torn, '{"pid": 9999');
    await claude.listRegistry();
    assert.equal(claude.registryWasUnsettled(), true);
    const old = new Date(Date.now() - 60_000);
    await utimes(torn, old, old);
    await claude.listRegistry();
    assert.equal(claude.registryWasUnsettled(), false);
    await rm(torn);
  });
  test('the daemon cache never serves a cached "not found" for sessions.get: a session started since is found at once', async () => {
    const sid = '5e5e5e5e-1111-4222-8333-000000000005';
    assert.equal((await api.dispatchCached('sessions.get', { id: sid })).result, null);
    await writeFile(path.join(SESS, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: tmp, name: 'late', status: 'idle', startedAt: Date.now() }));
    try {
      const r = await api.dispatchCached('sessions.get', { id: sid });
      assert.equal(r.result?.sessionId, sid);
    } finally { await rm(path.join(SESS, `${process.pid}.json`), { force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('stale busy Claude sessions (claude.reconcileStaleBusy)', () => {
  const NOW = Date.parse('2026-12-06T12:00:00Z');
  const H = 3600_000;
  const base = { pid: process.pid, alive: true, status: 'busy', tmux: 'agents:@2.%5', transcript: '/t/s.jsonl' };
  const deps = (screen, { mtime = NOW - 3 * H } = {}) => { const seen = []; return { seen, opts: { now: NOW, capture: async (t) => { seen.push(t); return 'screen'; }, classify: () => ({ state: screen }), mtime: async () => mtime } }; };
  test('busy for hours with no transcript write and an idle screen: listed idle, saying why', async () => {
    claude._resetStaleBusy();
    const { seen, opts } = deps('idle');
    const [r] = await claude.reconcileStaleBusy([{ ...base, sessionId: 's1', statusUpdatedAt: NOW - 5 * H }], opts);
    assert.equal(r.status, 'idle');
    assert.deepEqual(r.statusReconciled.from, 'busy');
    assert.match(r.statusReconciled.why, /no status change or transcript write for 180 min, and the screen is idle/);
    assert.deepEqual(seen, ['agents:@2'], 'the window is read, not every pane');
  });
  test('left busy: a recent status, a recent transcript write, a busy screen (a long tool), a dialog, no pane, an ended process', async () => {
    claude._resetStaleBusy();
    const fresh = deps('idle');
    const keep = await claude.reconcileStaleBusy([{ ...base, sessionId: 's2', statusUpdatedAt: NOW - 10 * 60_000 }], fresh.opts);
    assert.equal(keep[0].status, 'busy'); assert.equal(fresh.seen.length, 0, 'not stale: no pane read');
    const writing = deps('idle', { mtime: NOW - 5 * 60_000 });
    assert.equal((await claude.reconcileStaleBusy([{ ...base, sessionId: 's3', statusUpdatedAt: NOW - 5 * H }], writing.opts))[0].status, 'busy');
    for (const screen of ['busy', 'dialog', 'unknown']) {
      const d = deps(screen);
      const [r] = await claude.reconcileStaleBusy([{ ...base, sessionId: `s-${screen}`, statusUpdatedAt: NOW - 5 * H }], d.opts);
      assert.deepEqual([r.status, r.statusStale], ['busy', true], screen);
    }
    const nopane = await claude.reconcileStaleBusy([{ ...base, sessionId: 's4', tmux: null, statusUpdatedAt: NOW - 5 * H }], deps('idle').opts);
    assert.deepEqual([nopane[0].status, nopane[0].statusStale], ['busy', true]);
    const dead = { ...base, sessionId: 's5', alive: false, statusUpdatedAt: NOW - 5 * H };
    assert.equal((await claude.reconcileStaleBusy([dead], deps('idle').opts))[0], dead, 'not running: as it was');
    const idle = { ...base, sessionId: 's6', status: 'idle', statusUpdatedAt: NOW - 5 * H };
    assert.equal((await claude.reconcileStaleBusy([idle], deps('idle').opts))[0], idle, 'not busy: the same object');
  });
  test('a pane is read once a minute per session, and again when the registry or transcript moves', async () => {
    claude._resetStaleBusy();
    const d = deps('idle');
    const s = { ...base, sessionId: 's7', statusUpdatedAt: NOW - 5 * H };
    await claude.reconcileStaleBusy([s], d.opts);
    await claude.reconcileStaleBusy([s], d.opts);
    assert.equal(d.seen.length, 1);
    await claude.reconcileStaleBusy([{ ...s, statusUpdatedAt: NOW - 4 * H }], d.opts);
    assert.equal(d.seen.length, 2);
    await claude.reconcileStaleBusy([s], { ...d.opts, now: NOW + 61_000 });
    assert.equal(d.seen.length, 3);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('bounded search answers (maxSnippetChars, compact)', () => {
  const long = `${'alpha bravo charlie delta echo foxtrot golf hotel india juliett '.repeat(40)} osprey nest count`;
  test('snippetMax clamps to 40..4000 and refuses junk', () => {
    assert.deepEqual([query.snippetMax(undefined), query.snippetMax(10), query.snippetMax('500'), query.snippetMax(99999)], [320, 40, 500, 4000]);
    assert.throws(() => query.snippetMax('lots'), /maxSnippetChars must be a number/);
  });
  test('search(): maxSnippetChars sets each snippet\'s length, longer or shorter than the default', async () => {
    const dir = await mkdtemp(path.join(tmp, 'idx-'));
    const store = new Store(path.join(dir, 'search.db'));
    try {
      store.upsertSource({ path: '/t/a.jsonl', kind: 'claude', session_id: 'sa', title: 'osprey work' });
      store.addChunks([{ path: '/t/a.jsonl', kind: 'claude', session_id: 'sa', role: 'assistant', ts: '2026-12-01T00:00:00Z', text: long }]);
      const lens = async (args) => (await query.search(store, null, { query: 'osprey nest', ...args })).results[0].snippet.length;
      assert.ok((await lens({})) <= 322);
      assert.ok((await lens({ maxSnippetChars: 80 })) <= 82);
      assert.ok((await lens({ maxSnippetChars: 2000 })) > 1000, 'more of the chunk when asked');
    } finally { store.close(); }
  });
  test('boundHits cuts snippets and, with compact, keeps only what opens a hit; neither given changes nothing', () => {
    const hits = [{ score: 0.5, kind: 'claude', host: 'box-a', hosts: ['box-a', 'box-b'], sessionId: 's', title: 't', ts: 'x', snippet: 'y'.repeat(320), hash: 'h', path: '/p', legs: { fts: 1, vec: null, exact: false }, origins: [{ cwd: '/w', host: 'box-a' }], provenance: { cwd: '/w', host: null }, ref: null }];
    assert.equal(query.boundHits(hits, {}), hits);
    const cut = query.boundHits(hits, { maxSnippetChars: 100 });
    assert.equal(cut[0].snippet.length, 100); assert.equal(cut[0].hash, 'h');
    const small = query.boundHits(hits, { maxSnippetChars: 100, compact: true })[0];
    assert.deepEqual(Object.keys(small).sort(), ['host', 'hosts', 'kind', 'path', 'score', 'sessionId', 'snippet', 'title', 'ts']);
    assert.ok(JSON.stringify(small).length < JSON.stringify(hits[0]).length / 2);
  });
  test('MCP: a fleet search asks for compact hits and 240-character snippets unless the call says otherwise', async () => {
    const calls = [];
    const s = mcp.createServer({ dispatch: async (op, args) => { calls.push(args); return { results: [] }; }, log: () => {} });
    const call = (args) => s.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drover_search_fleet', arguments: args } });
    await call({ query: 'a' });
    await call({ query: 'a', compact: false, maxSnippetChars: 2000 });
    assert.deepEqual([calls[0].compact, calls[0].maxSnippetChars, calls[1].compact, calls[1].maxSnippetChars], [true, 240, false, 2000]);
  });
});
