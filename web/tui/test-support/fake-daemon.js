// A fake Drover daemon for the TUI's end-to-end tests: canned, synthetic op results, an SSE stream that honors
// ?topics=, a manager whose replies stream (start, deltas, done, turn events), and a record of every call. mode
// 'old' is a daemon from before the UX overhaul: no native.board, sessions.answer, agents.* or threads, topics ignored,
// and manager replies returned by the call itself. herd: a bigger fleet for the agent frame (a done agent, idle and
// working agents on a second host that is up), as the real-flow captures use. requests: demo-build's dialog is a
// request its hook holds (core/requests.js), answered by its id (agents.answer request) once; a second answer is refused.
// Raw keys (agents.keys, tmux.keys) and a forced paste are typed into a pretend pane: its captures end with what was
// typed (`› hi`), so a live terminal shows its own typing; held(id) makes the owner's delegate hold that agent's dialog,
// and its keys are refused as core/api.js refuses them.
//   node web/tui/test-support/fake-daemon.js --state DIR [--port N] [--old] [--herd] [--requests] [--log FILE]
//   (writes DIR/daemon.json and DIR/token; --log keeps FILE as every call so far, one JSON line each)
import { createServer } from 'node:http';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const now = () => new Date().toISOString();
const ago = (s) => new Date(Date.now() - s * 1000).toISOString();

export const HASH = 'feedc0de12345678';
/** demo-build's request (requests: true), as native.board carries it (native.js requestFields). */
export const REQUEST = { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', detail: 'npm test\n# Run the suite once', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], answer: 'hook' };
export const REPLY = 'Two sessions are waiting on you: demo-build wants to run the tests and demo-review asked about fixtures.';
export const CAPTURE = 'synthetic pane line one\nsynthetic pane line two\n$ npm test\n3 passing';
// The owner actor a current daemon names in GET /api/ops and records on the owner's own turns (core/owner.js OWNER).
export const OWNER_ACTOR = 'dana';

// The prompt spool (prompts.list): synthetic prompts on this machine and box-a, newest first, every via. `mine` is
// typed, queued, drover and manager, before any mark (core/prompts.js MINE); prompts.mark overrides it per id.
const VIAS = ['typed', 'typed', 'queued', 'drover', 'manager', 'peer', 'agent', 'headless', 'sdk'];
const MINE_VIA = new Set(['typed', 'queued', 'drover', 'manager']);
const WORDS = ['make the parser keep line numbers', 'run the tests and fix what fails', 'write the release notes', 'why is the build slow', 'rename the config flag', 'add a retry to the uploader'];
export function promptRecords(n = 230) {
  return Array.from({ length: n }, (_, i) => {
    const via = VIAS[i % VIAS.length]; const host = i % 3 === 2 ? 'box-a' : 'fakehost';
    const text = i === 0 ? 'Make the demo parser keep line numbers in its errors.\n\nKeep the old API:\n  parse(text) still returns the tree.' : `${WORDS[i % WORDS.length]} (#${i})`;
    return { v: 1, id: `p_${String(i).padStart(16, '0')}`, ts: new Date(Date.now() - (60 + i * 97) * 1000).toISOString(), host, engine: i % 4 === 3 ? 'codex' : 'claude', session: i % 5 === 0 ? 's-build' : `s-${i}`, cwd: '~/code/demo', project: 'demo', label: 'default', via, text };
  });
}
// A pane line with colours, as tmux capture-pane -e gives it (SGR only).
export const COLOR_PANE = '\x1b[1;32m✓\x1b[0m 3 passing\n\x1b[31m✗ 1 failing\x1b[0m: parser keeps line numbers\n\x1b[38;5;208m$\x1b[0m npm test\n';

// What a test changes about the world the board reports (cohesion fields of the server contract): attention, the hosts
// block (stale hosts with asOf), the manager block (reachable, lastSeenAt). Absent: the board as before.
const world = {};
function board() {
  const b = world.herd ? herdBase() : boardBase();
  if (world.attention) b.attention = world.attention;
  if (world.hosts) b.hosts = world.hosts;
  if (world.strips) { b.strips = world.strips; b.totals = { waiting: world.strips.filter((x) => x.lane === 'wait').length, working: world.strips.filter((x) => x.lane === 'work').length, idle: world.strips.filter((x) => x.lane === 'idle').length, hosts: 2 }; }
  if (world.manager) b.manager = { ...b.manager, ...world.manager };
  // A request its hook holds: on demo-build until it is answered; its keys press the request's card on older clients.
  if (world.requests && !world.answered?.has(REQUEST.id)) b.strips = b.strips.map((s) => (s.id === 's-build' ? { ...s, stateSource: 'report', stateWhy: 'it asks to run a command: npm test', reported: true, request: REQUEST, hash: REQUEST.id, keys: ['1', '2', 'Enter', 'Escape'], dialog: { question: 'Run a command: npm test', options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] } } : s));
  return b;
}
function boardBase() {
  return {
    generatedAt: now(),
    hosts: [{ name: 'local', up: true, waiting: 1, working: 1, idle: 1 }, { name: 'box-a', up: false, waiting: 0, working: 0, idle: 0, error: 'ssh: connect timed out' }],
    strips: [
      { key: 'local|s-build', id: 's-build', name: 'demo-build', host: 'local', engine: 'claude', lane: 'wait', state: 'blocked', stateSource: 'screen', stateWhy: 'a permission dialog is on its screen', channels: ['inbox', 'pane'], project: 'demo', status: 'idle', kind: 'session', headline: 'Do you want to proceed?', screen: 'dialog', tmux: 'work:1', cwd: '~/code/demo', since: ago(90),
        ask: { kind: 'decision', label: 'needs a decision', text: 'Do you want to proceed?', options: [] }, answer: 'keys', hash: HASH, keys: ['1', '2', '3', 'Enter', 'Escape'],
        dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: "Yes, and don't ask again for npm test" }, { n: 3, label: 'No' }] }, tail: ['Bash(npm test)', 'Do you want to proceed?'] },
      { key: 'local|s-work', id: 's-work', name: 'demo-work', host: 'local', engine: 'claude', lane: 'work', state: 'working', stateSource: 'engine', stateWhy: 'its engine reports busy', channels: ['inbox', 'pane'], project: 'demo', status: 'busy', kind: 'session', headline: 'Compiling the parser', tmux: 'work:2', cwd: '~/code/demo', since: ago(40), tail: ['Compiling the parser'] },
      { key: 'local|s-idle', id: 's-idle', name: 'demo-idle', host: 'local', engine: 'codex', lane: 'idle', state: 'idle', stateSource: 'engine', channels: ['inbox'], project: 'demo', status: 'idle', kind: 'session', headline: 'Done.', since: ago(600) },
    ],
    totals: { waiting: 1, working: 1, idle: 1, hosts: 2 },
    manager: { up: true, host: 'local', lastNoteAt: ago(120) },
  };
}

/** The herd fleet: the base board plus a done agent here, and a second host (up) with working and idle agents. */
function herdBase() {
  const b = boardBase();
  b.hosts = [{ name: 'local', up: true, waiting: 1, working: 1, idle: 2 }, { name: 'box-a', up: true, waiting: 0, working: 1, idle: 2 }];
  b.strips.push(
    { key: 'local|s-done', id: 's-done', name: 'api-migrate', host: 'local', engine: 'claude', lane: 'idle', state: 'done', stateSource: 'report', stateWhy: 'it finished its turn and you have not looked', channels: ['inbox', 'pane'], project: 'api', status: 'idle', kind: 'session', headline: 'Migrated the users table; 12 tests pass.', tmux: 'api:1', cwd: '~/code/api', since: ago(300) },
    { key: 'box-a|s-far1', id: 's-far1', name: 'web-lint', host: 'box-a', engine: 'claude', lane: 'work', state: 'working', stateSource: 'engine', channels: ['inbox', 'pane'], project: 'web', status: 'busy', kind: 'session', headline: 'Running eslint --fix', tmux: 'web:1', cwd: '~/code/web', since: ago(20) },
    { key: 'box-a|s-far2', id: 's-far2', name: 'web-docs', host: 'box-a', engine: 'codex', lane: 'idle', state: 'idle', stateSource: 'engine', channels: ['inbox'], project: 'web', status: 'idle', kind: 'session', headline: 'Ready.', cwd: '~/code/web', since: ago(3600) },
    { key: 'box-a|web:3', id: 'web:3', name: 'shell-tail', host: 'box-a', engine: 'shell', lane: 'idle', state: 'idle', stateSource: 'screen', channels: ['pane'], project: 'web', status: 'idle', kind: 'window', headline: 'tail -f server.log', tmux: 'web:3', cwd: '~/code/web', since: ago(7200) },
  );
  b.totals = { waiting: 1, working: 2, idle: 4, hosts: 2 };
  return b;
}

/** The same world as fleet.summary, for the old mode (ui/lanes.js turns it into the same strips). */
function fleet() {
  return { ts: now(), hosts: [{ host: 'local', ok: true, sessions: [
    { id: 's-build', sessionId: 's-build', live: true, status: 'idle', engine: 'claude', name: 'demo-build', tmux: 'work:@1.%1', cwd: '/home/demo/code/demo', statusUpdatedAt: Date.now() - 90_000 },
    { id: 's-work', sessionId: 's-work', live: true, status: 'busy', engine: 'claude', name: 'demo-work', tmux: 'work:@2.%2', statusUpdatedAt: Date.now() - 40_000 },
  ], windows: [
    { target: 'work:1', session: 'work', windowId: '@1', name: 'demo-build', agent: { engine: 'claude', sessionId: 's-build', name: 'demo-build' }, screen: { state: 'dialog' }, dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'No' }] }, hash: HASH, tail: ['Do you want to proceed?'] },
    { target: 'work:2', session: 'work', windowId: '@2', name: 'demo-work', agent: { engine: 'claude', sessionId: 's-work', name: 'demo-work' }, screen: { state: 'busy' }, tail: ['Compiling'] },
  ] }] };
}

const SESSION_TURNS = [
  { role: 'user', ts: ago(300), uuid: 'u1', text: 'Make the demo parser keep line numbers in its errors.' },
  { role: 'assistant', ts: ago(290), uuid: 'a1', text: 'I will read the parser first.', tools: [] },
  { role: 'assistant', ts: ago(280), uuid: 'a2', text: '', tools: [{ id: 't1', name: 'Read', input: { file_path: '/home/demo/code/demo/src/parser.js' }, summary: '~/code/demo/src/parser.js' }] },
  { role: 'tool_result', ts: ago(279), uuid: 'r1', results: [{ toolUseId: 't1', isError: false, text: 'export function parse(text) {\n  return build(tokenize(text));\n}' }] },
  { role: 'assistant', ts: ago(270), uuid: 'a3', text: '', tools: [{ id: 't2', name: 'Bash', input: { command: 'npm test' }, summary: 'npm test' }] },
  { role: 'tool_result', ts: ago(269), uuid: 'r2', results: [{ toolUseId: 't2', isError: true, text: '1 failing: parser keeps line numbers' }] },
];

export async function startFakeDaemon({ token = 'test-token', mode = 'new', port = 0, replyDelayMs = 120, herd = false, requests = false } = {}) {
  const calls = [], streams = [];
  const old = mode === 'old';
  const manager = { main: [] };
  let seq = 0;
  const emit = (type, data) => { for (const c of streams) if (!c.topics || c.topics.has(type)) c.res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
  for (const k of Object.keys(world)) delete world[k];
  if (herd) world.herd = true;
  if (requests) { world.requests = true; world.answered = new Set(); }
  world.typed = new Map(); world.held = new Set();
  const unknown = new Set(old ? ['agents.send', 'agents.answer', 'agents.keys', 'agents.read', 'agents.seen', 'agents.explain', 'agents.attach', 'agents.get', 'focus.set', 'focus.get', 'native.board', 'sessions.answer', 'openclaw.threads', 'prompts.list', 'tmux.captureMany', 'openclaw.settings', 'openclaw.settings.set', 'openclaw.settings.reset'] : []);
  const prompts = promptRecords();
  const marks = new Map();   // id -> true | false, from prompts.mark; absent = automatic (MINE_VIA)
  const mineOf = (p) => (marks.has(p.id) ? marks.get(p.id) : MINE_VIA.has(p.via));
  const WHO = {
    mine: (p) => mineOf(p), manager: (p) => p.via === 'manager', agents: (p) => p.via === 'peer' || p.via === 'agent',
    programs: (p) => p.via === 'headless' || p.via === 'sdk', 'not-mine': (p) => !mineOf(p), all: () => true,
  };
  function listPrompts({ q, hosts, who, via, limit = 200, before }) {
    const words = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const pred = who ? WHO[who] ?? WHO.mine : Array.isArray(via) ? (p) => via.includes(p.via) : WHO.mine;
    let list = prompts.map((p) => ({ ...p, mine: mineOf(p), marked: marks.has(p.id) }))
      .filter((p) => pred(p) && (!hosts?.length || hosts.includes(p.host)) && words.every((w) => p.text.toLowerCase().includes(w)));
    const total = list.length;
    if (before) { const i = list.findIndex((p) => p.id === before); list = i >= 0 ? list.slice(i + 1) : list; }
    return { prompts: list.slice(0, Math.min(2000, limit)).map((p) => ({ ...p, route: p.host === 'fakehost' ? 'local' : p.host })), perHost: [{ host: 'fakehost', ok: true, count: total }, { host: 'box-a', ok: true, count: 0 }], coverage: { covered: ['fakehost', 'box-a'], notCovered: [] }, total };
  }
  function markPrompts({ ids, mine }) {
    const list = Array.isArray(ids) ? ids : [ids];
    for (const id of list) { if (mine === null) marks.delete(id); else marks.set(id, Boolean(mine)); }
    return { ok: true, ids: list, mine, event: `ev-mark-${++seq}` };
  }
  // The settings contract of core/manager-settings.js in miniature: a catalog with efforts per model, the default, and an
  // override per thread. A bad model or a model/effort pair the catalog does not allow is a 500 with the reason, as the real op does.
  const catalog = [{ ref: 'fake/manager', efforts: ['low', 'medium', 'high', 'max'] }, { ref: 'fake/small', efforts: ['low', 'medium', 'high'] }, { ref: 'fake/plain', efforts: ['off'] }];
  const defaults = { model: 'fake/manager', effort: 'max' };
  const overrides = {};
  const settingsView = (thread, extra = {}) => {
    const o = overrides[thread] ?? null; const model = o?.model ?? defaults.model; const row = catalog.find((r) => r.ref === model);
    const effort = o?.effort ?? defaults.effort; const ok = row.efforts.includes(effort);
    const v = { configured: true, host: 'fakehost', thread, defaults, override: o, effective: { model, effort: ok ? effort : row.efforts.at(-1), efforts: row.efforts }, catalog };
    return { ...v, text: `DEFAULT   ${defaults.model} at ${defaults.effort} effort\nEFFECTIVE ${v.effective.model} at ${v.effective.effort} effort in ${thread === 'main' ? 'the main conversation' : `thread ${thread}`}\n${o ? `OVERRIDE  active here: ${Object.entries(o).map(([k, x]) => `${k} ${x}`).join(', ')}` : 'OVERRIDE  none: this conversation inherits the defaults'}`, ...extra };
  };
  const settingsSet = ({ scope = 'session', thread = 'main', model, effort }) => {
    const row = (ref) => catalog.find((r) => r.ref === ref);
    if (scope === 'default') { const m = model ?? defaults.model; if (!row(m)) throw new Error(`no model "${model}"`); if (effort && !row(m).efforts.includes(effort)) throw new Error(`${m} does not take effort ${effort}`); Object.assign(defaults, { model: m, effort: effort ?? defaults.effort }); return settingsView(thread, { ok: true, scope, changed: ['default'] }); }
    const o = { ...(overrides[thread] ?? {}) };
    if (model === 'default') delete o.model; else if (model) { const r = catalog.find((c) => c.ref.includes(model)); if (!r) throw new Error(`no model "${model}" in this manager's catalog; choices: ${catalog.map((c) => c.ref).join(', ')}`); o.model = r.ref; }
    if (effort === 'default') delete o.effort; else if (effort) o.effort = effort;
    const m = row(o.model ?? defaults.model);
    if (o.effort && !m.efforts.includes(o.effort)) throw new Error(`${m.ref} does not take effort ${o.effort}; it takes ${m.efforts.join(', ')}`);
    if (Object.keys(o).length) overrides[thread] = o; else delete overrides[thread];
    return settingsView(thread, { ok: true, changed: [model && 'model', effort && 'effort'].filter(Boolean) });
  };

  function managerMessage({ text, thread = 'main', wait }) {
    const th = old ? 'main' : thread;
    const id = `ev-${++seq}`;
    const user = { id, uuid: id, role: 'user', ts: now(), text, actor: old ? 'owner' : OWNER_ACTOR, thread: th };
    (manager[th] ??= []).push(user);
    const replyText = /^echo /.test(text) ? text.slice(5) : REPLY;
    const reply = { id: `chat-${seq}`, uuid: `chat-${seq}`, role: 'assistant', ts: now(), text: replyText, inReplyTo: id, thread: th, model: 'fake/manager' };
    if (old) return new Promise((resolve) => setTimeout(() => { manager[th].push(reply); resolve({ ok: true, reply: replyText, model: 'fake/manager', via: 'fake', event: id }); }, 400));
    emit('turn', { id: 'manager', host: 'fakehost', thread: th, turn: user });
    const note = { host: 'fakehost', thread: th, turnId: `pending:${id}`, inReplyTo: id };
    const words = replyText.split(/(?<= )/);
    let sofar = '';
    setTimeout(() => emit('manager', { ...note, phase: 'start', text: '' }), replyDelayMs);
    words.forEach((w, i) => setTimeout(() => { sofar += w; emit('manager', { ...note, phase: 'delta', delta: w, text: sofar }); }, replyDelayMs * (i + 2)));
    setTimeout(() => { manager[th].push(reply); emit('manager', { ...note, phase: 'done', text: replyText, id: reply.id }); emit('turn', { id: 'manager', host: 'fakehost', thread: th, turn: reply }); }, replyDelayMs * (words.length + 3));
    if (wait === false) return { ok: true, pending: true, event: id, turnId: `pending:${id}`, thread: th };
    return new Promise((resolve) => setTimeout(() => resolve({ ok: true, reply: replyText, event: id, thread: th }), replyDelayMs * (words.length + 4)));
  }

  // The agents.* ops of core/agents.js in miniature: one id (session id, name or tmux target) for every agent.
  const agentOf = (id) => board().strips.find((s) => (s.sessionId ?? s.id) === id || s.id === id || s.name === id || s.tmux === id) ?? null;
  // The pretend pane: what raw keys typed into it, by tmux target. Enter ends a line; BSpace takes a character back.
  const typeInto = (target, keys) => {
    let t = world.typed.get(target) ?? '';
    for (const k of keys) t = k === 'Space' ? `${t} ` : k === 'BSpace' ? t.slice(0, -1) : k === 'Enter' ? `${t}\n` : [...k].length === 1 ? t + k : t;
    world.typed.set(target, t.split('\n').slice(-3).join('\n'));
  };
  const typedLines = (target) => { const t = world.typed.get(target); return t == null ? '' : `\n${t.split('\n').map((l) => `› ${l}`).join('\n')}`; };
  const HELD = (id) => `refused: this dialog is with the owner's delegate (dg_${id}), which answers it first`;
  const askOf = (s) => ({ ask: s.ask ?? null, answer: s.answer ?? null, keys: s.keys ?? null, hash: s.hash ?? null, dialog: s.dialog ?? null });
  const agentOps = {
    // As sendPlan: past a dialog a message waits in the inbox (blocked, with the ask); what would be typed is refused.
    'agents.send': ({ id, text, queue, force, via = 'auto' }) => {
      const s = agentOf(id); if (!s) throw new Error(`no agent ${id}`);
      const command = /^\/[a-z]/i.test(String(text ?? '').trim()) ? String(text).trim().split(/\s+/)[0] : null;
      const inbox = (s.channels ?? ['inbox']).includes('inbox');
      const typed = via === 'pane' || (via !== 'inbox' && command && (s.channels ?? []).includes('pane')) || !inbox;
      if (s.state === 'blocked' && typed && !force) return { ok: false, refused: true, blocked: true, via: 'pane', channels: s.channels ?? [], reason: 'a dialog is open on its screen: answer it first', ...askOf(s), hint: 'agents.answer' };
      if (s.state === 'blocked' && !typed) return { ok: true, via: 'inbox', agent: s.id, queued: true, blocked: true, ...askOf(s), hint: 'agents.answer' };
      if (command && (s.channels ?? []).includes('pane') && via !== 'inbox') return { ok: true, via: 'pane', agent: s.id, command };
      return { ok: true, via: inbox && via !== 'pane' ? 'inbox' : 'pane', agent: s.id, ...(s.state === 'working' || queue ? { queued: true } : {}) };
    },
    'agents.answer': ({ id, key, expect, request, decision, answers }) => {
      // By request id (core/requests.js answer): once; a request already answered, or one it never held, is refused.
      if (request || decision || answers != null) {
        if (request !== REQUEST.id || !world.requests) return { ok: false, refused: true, reason: 'no such request: it was answered, or the session moved on' };
        if (world.answered.has(request)) return { ok: false, refused: true, reason: 'that request was already settled (answered)' };
        world.answered.add(request); emit('board', board());
        return { ok: true, via: 'hook', request, decision: decision ?? 'allow', agent: agentOf(id)?.id ?? id };
      }
      return expect && expect !== HASH ? { ok: false, refused: true, reason: 'the screen changed since you read it; read it again', hash: HASH } : { ok: true, key, agent: agentOf(id)?.id ?? id, hash: HASH };
    },
    'agents.keys': ({ id, keys }) => {
      const s = agentOf(id); const aid = s?.id ?? id;
      if (world.held.has(aid)) return { ok: false, refused: true, reason: HELD(aid), agent: { id: aid } };
      if (s?.tmux) typeInto(s.tmux, keys);
      return { ok: true, agent: aid, keys };
    },
    'agents.read': ({ id, source = 'chat' }) => (source === 'screen' ? { ok: true, agent: agentOf(id)?.id ?? id, source, text: CAPTURE + typedLines(agentOf(id)?.tmux), screen: { state: agentOf(id)?.state === 'blocked' ? 'dialog' : 'idle', reason: 'claude prompt footer visible' } } : { ok: true, source, turns: SESSION_TURNS }),
    'agents.seen': ({ id }) => ({ ok: true, agent: agentOf(id)?.id ?? id }),
    'agents.get': ({ id }) => agentOf(id),
    'agents.explain': ({ id }) => {
      const s = agentOf(id) ?? {};
      return { agent: s.id ?? id, decided: { state: s.state ?? 'unknown', by: s.stateSource ?? 'engine', why: s.stateWhy ?? 'its engine reports it', verified: s.state === 'blocked' }, evidence: { engine: { status: s.status ?? 'idle', since: s.since ?? null }, report: null, transcript: { writtenAgoS: 42, openTool: s.state === 'blocked' ? 'Bash' : null, pendingAsk: null }, screen: s.tmux ? { state: s.state === 'blocked' ? 'dialog' : 'idle', reason: 'claude prompt footer visible', question: s.dialog?.question ?? null } : null, seenAt: null }, boardReadsItsScreen: { yes: Boolean(s.tmux), why: s.tmux ? 'it runs in a tmux pane on this host' : 'it has no terminal' }, reach: { channels: s.channels ?? [], aMessage: { channel: (s.channels ?? ['inbox'])[0], why: 'its engine takes messages in its inbox' }, aCommand: { channel: 'pane', why: 'a /command is typed into its terminal' } }, scrape: null };
    },
    'agents.attach': ({ id }) => { const s = agentOf(id) ?? {}; const t = String(s.tmux ?? 'work:1'); const [sess, w] = t.split(':'); return { ok: true, id: s.id ?? id, name: s.name ?? id, host: s.host ?? 'local', session: sess, window: `${sess}:@${w}`, pane: `%${w}`, target: `${sess}:@${w}.%${w}` }; },
  };

  const ops = {
    ...agentOps,
    'native.board': () => board(),
    'fleet.summary': () => fleet(),
    'host.list': () => [{ name: 'local', display: 'fakehost', source: 'local' }, { name: 'box-a', display: 'box-a', source: 'fleet' }],
    'host.facts': () => ({ host: 'fakehost', ts: now(), uptime: 'up 3 days', node: 'v24', tmuxWindows: 3, identity: { DF_ROLE: 'test' } }),
    'sessions.list': () => ({ sessions: [
      { id: 's-build', sessionId: 's-build', kind: 'claude', engine: 'claude', name: 'demo-build', status: 'idle', live: true, tmux: 'work:@1.%1', cwd: '/home/demo/code/demo', statusUpdatedAt: Date.now() - 90_000 },
      { id: 's-work', sessionId: 's-work', kind: 'claude', engine: 'claude', name: 'demo-work', status: 'busy', live: true, tmux: 'work:@2.%2', cwd: '/home/demo/code/demo', statusUpdatedAt: Date.now() - 40_000 },
      { id: 'manager', kind: 'openclaw', engine: 'openclaw', name: 'manager', status: 'ready', live: true },
    ], codexError: null }),
    'sessions.get': ({ id }) => (id === 'manager' ? { id: 'manager', name: 'manager', engine: 'openclaw', live: true, status: 'ready' } : { id, sessionId: id, engine: 'claude', name: id === 's-work' ? 'demo-work' : 'demo-build', status: id === 's-work' ? 'busy' : 'idle', live: true, tmux: id === 's-work' ? 'work:@2.%2' : 'work:@1.%1', cwd: '/home/demo/code/demo' }),
    'sessions.transcript': ({ id, thread = 'main', since = 0 }) => {
      if (id === 'manager') { const turns = manager[old ? 'main' : thread] ?? []; return { engine: 'openclaw', thread, turns: since ? turns.slice(since) : turns, offset: turns.length }; }
      return { engine: 'claude', turns: since ? [] : SESSION_TURNS, offset: 4242, summary: { firstPrompt: SESSION_TURNS[0].text } };
    },
    'sessions.message': (a) => (a.id === 'manager' ? managerMessage(a) : { ok: true, via: 'inbox', queuedBehindTurn: false }),
    'sessions.answer': ({ id, key, expect }) => (expect && expect !== HASH ? { ok: false, refused: true, reason: 'the screen changed since you read it; read it again', hash: HASH } : { ok: true, key, target: 'work:@1', dialog: board().strips[0].dialog, hash: HASH, screen: { state: 'dialog' } }),
    'tmux.answer': ({ target, key, expect }) => (expect && expect !== HASH ? { ok: false, refused: true, reason: 'the screen changed since you read it; read it again', hash: HASH } : { ok: true, key, target, dialog: board().strips[0].dialog, hash: HASH }),
    'tmux.capture': ({ target }) => ({ target, text: CAPTURE, screen: { state: 'idle', reason: 'claude prompt footer visible' } }),
    'tmux.windows': () => fleet().hosts[0].windows.map((w) => ({ ...w, index: Number(w.target.split(':')[1]), cmd: 'claude', cwd: '/home/demo/code/demo', panes: 1, activityTs: Date.now() - 5000 })),
    'tmux.send': ({ target, text, force }) => { const s = agentOf(target); if (force && s && world.held.has(s.id)) return { ok: false, refused: true, reason: HELD(s.id) }; if (force) typeInto(target, [...String(text ?? '')].map((c) => (c === ' ' ? 'Space' : c === '\n' ? 'Enter' : c))); return { ok: true }; },
    'tmux.keys': ({ target, keys }) => { const s = agentOf(target); if (s && world.held.has(s.id)) return { ok: false, refused: true, reason: HELD(s.id) }; typeInto(target, keys ?? []); return { ok: true }; },
    'sessions.lastReply': ({ id }) => (id === 's-idle' ? { id, name: 'demo-idle', engine: 'codex', text: 'Done. The parser **keeps line numbers** now, and the three suites pass.', line: 'Done.', ts: ago(600), ask: null } : { id, name: null, engine: 'claude', text: null, line: null, ask: null }),
    'tmux.captureMany': ({ targets = [], escapes = true }) => ({ captures: targets.slice(0, 64).map((target) => (target === 'gone:9' ? { target, ok: false, error: "can't find window: gone" } : { target, ok: true, text: escapes ? `${COLOR_PANE}\x1b[2m${target}\x1b[0m${typedLines(target)}` : `${CAPTURE}\n${target}${typedLines(target)}`, hash: `h-${target}` })) }),
    'prompts.list': (a) => listPrompts(a),
    'prompts.status': () => ({ files: 2, records: prompts.length, oldest: prompts.at(-1).ts, newest: prompts[0].ts, lastScan: now(), scanning: false, sinks: [] }),
    'prompts.mark': (a) => markPrompts(a),
    'launch.start': ({ engine, mode = 'tmux' }) => ({ ok: true, mode, target: 'work:@7', name: `${engine}-launch` }),
    'events.tail': () => [{ id: 'e1', ts: ago(60), host: 'fakehost', actor: 'owner', type: 'note', about: 'demo', text: 'a synthetic note' }],
    'openclaw.status': () => ({ configured: true, host: 'fakehost', actor: 'manager-test', unit: { active: 'active', uptimeSec: 7200 }, gateway: { up: true, url: 'http://127.0.0.1:1' }, health: { ok: true }, model: { primary: 'fake/manager' }, automations: {}, cost: { todayUsd: 0.12 }, wal24h: { notes: 3, pins: 1, chats: 2 } }),
    'openclaw.threads': () => Object.entries(manager).map(([thread, turns]) => ({ thread, turns: turns.length, lastTs: turns.at(-1)?.ts ?? null, lastText: turns.at(-1)?.text ?? '' })),
    // The sweep contract: an id back at once, then `manager` events (requested, accepted). A daemon without ids answers { ok: true }.
    'openclaw.sweep': () => {
      if (old || world.sweepWithoutId) return { ok: true };
      const sweepId = `sw-${++seq}`; const at = now();
      setTimeout(() => emit('manager', { type: 'sweep', phase: 'requested', sweepId, host: 'fakehost', at }), 20);
      setTimeout(() => emit('manager', { type: 'sweep', phase: 'accepted', sweepId, host: 'fakehost', at: now() }), 200);
      return { ok: true, queued: 'sweep now', sweepId, requestedAt: at, host: 'fakehost' };
    },
    'focus.set': ({ id, host, source, name }) => { world.focus = { id, host, name: name ?? null, source, at: now() }; emit('focus', world.focus); return { ok: true, focus: world.focus }; },
    'focus.get': () => ({ focus: world.focus ?? null }),
    'openclaw.settings': ({ thread = 'main' }) => settingsView(thread),
    'openclaw.settings.set': (a) => settingsSet(a),
    'openclaw.settings.reset': ({ thread = 'main', scope = 'session' }) => { if (scope === 'default') Object.assign(defaults, { model: 'fake/manager', effort: 'max' }); else delete overrides[thread]; return settingsView(thread, { ok: true }); },
  };

  const json = (res, code, body) => { const s = JSON.stringify(body); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) }); res.end(s); };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const auth = req.headers.authorization === `Bearer ${token}` || url.searchParams.get('token') === token;
    if (!auth) return json(res, 401, { error: 'unauthorized' });
    // A daemon from before the owner was configuration names none.
    if (url.pathname === '/api/ops' && req.method === 'GET') return json(res, 200, { ops: Object.keys(ops), ...(old ? {} : { owner: OWNER_ACTOR }), plugins: [] });
    if (url.pathname === '/api/stream') {
      const raw = url.searchParams.get('topics');
      const topics = old || raw == null ? null : new Set(raw.split(','));
      calls.push({ op: 'stream', args: { topics: raw } });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(`event: hello\ndata: ${JSON.stringify({ host: 'fakehost', ts: Date.now(), ...(topics ? { topics: [...topics] } : {}) })}\n\n`);
      const c = { res, topics };
      streams.push(c);
      if (!topics || topics.has('board')) { if (!old) res.write(`event: board\ndata: ${JSON.stringify(board())}\n\n`); }
      if (old) res.write(`event: fleet\ndata: ${JSON.stringify(fleet())}\n\n`);
      req.on('close', () => { const i = streams.indexOf(c); if (i >= 0) streams.splice(i, 1); });
      return;
    }
    let body = '';
    req.on('data', (ch) => { body += ch; });
    req.on('end', async () => {
      let args = {}; try { args = body ? JSON.parse(body) : {}; } catch { return json(res, 400, { ok: false, error: 'invalid JSON body' }); }
      if (url.pathname === '/api/follow') { calls.push({ op: 'follow', args }); return json(res, 200, { ok: true }); }
      const m = url.pathname.match(/^\/api\/op\/([a-zA-Z.]+)$/);
      if (!m) return json(res, 404, { error: 'no such route' });
      const op = m[1];
      calls.push({ op, args, at: Date.now() });
      if (unknown.has(op) || !ops[op]) return json(res, 400, { ok: false, error: `unknown op ${op}` });
      try { return json(res, 200, { ok: true, result: await ops[op](args) }); }
      catch (e) { return json(res, 500, { ok: false, error: e.message }); }
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    url, token, calls, emit, prompts, world,
    callsOf: (op) => calls.filter((c) => c.op === op),
    /** The owner's delegate holds (on: true) or lets go of this agent's dialog: its raw keys are refused meanwhile. */
    held: (id, on = true) => { if (on) world.held.add(id); else world.held.delete(id); },
    typed: (target) => world.typed.get(target) ?? null,
    /** Write daemon.json and the token into a state dir, as `drover serve` would. */
    writeState(dir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, url })); writeFileSync(path.join(dir, 'token'), `${token}\n`, { mode: 0o600 }); },
    close: () => new Promise((resolve) => { for (const c of streams) c.res.end(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const dir = arg('state'); if (!dir) { process.stderr.write('usage: fake-daemon.js --state DIR [--port N] [--old]\n'); process.exit(2); }
  const d = await startFakeDaemon({ mode: process.argv.includes('--old') ? 'old' : 'new', port: Number(arg('port') ?? 0), herd: process.argv.includes('--herd'), requests: process.argv.includes('--requests') });
  d.writeState(dir);
  const log = arg('log');
  if (log) setInterval(() => writeFileSync(log, d.calls.map((c) => JSON.stringify(c)).join('\n') + '\n'), 200);
  process.stdout.write(`fake daemon on ${d.url} (state ${dir})\n`);
}
