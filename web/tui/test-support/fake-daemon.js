// A fake Drover daemon for the TUI's end-to-end tests: canned, synthetic op results, an SSE stream that honors
// ?topics=, a manager whose replies stream (start, deltas, done, turn events), and a record of every call. mode
// 'old' is a daemon from before the UX overhaul: no native.board, sessions.answer or threads, topics ignored, and
// manager replies returned by the call itself; it has no `activity` either (docs/specs/2026-12-20-one-session.md).
// A current daemon ('new') carries activity on every strip, answers requests by id (sessions.answer {request,
// decision | answers}), stops turns (sessions.interrupt), says how a message went (via, queuedBehindTurn, refused:
// "request") and streams `activity`. world 'full' adds a question, a background job, an error, an agent window with
// no engine and a session on box-a, for looking at every state at once.
//   node web/tui/test-support/fake-daemon.js --state DIR [--port N] [--old] [--full]   (writes DIR/daemon.json and DIR/token)
import { createServer } from 'node:http';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const now = () => new Date().toISOString();
const ago = (s) => new Date(Date.now() - s * 1000).toISOString();

export const HASH = 'feedc0de12345678';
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
// Activity per strip key (the one-session model), changed by answers, sends and interrupts as a daemon would.
const acts = new Map();
let fullWorld = false, oldWorld = false;
const APPROVAL = { id: 'rq_build_1', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'npm test -- --watch=false', detail: 'npm test -- --watch=false\n# runs the parser suites', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], via: 'hook', answer: 'hook', hash: HASH, keys: ['1', '2', '3', 'Enter', 'Escape'] };
const QUESTION = { id: 'rq_ask_1', kind: 'question', tool: 'AskUserQuestion', title: 'Question', summary: 'Which fixture set?', questions: [{ question: 'Which fixture set should the tests use?', header: 'Fixtures', multiSelect: false, options: [{ label: 'small', description: 'the 3 quick files' }, { label: 'full', description: 'every recorded session' }] }], via: 'hook', answer: 'hook', hash: 'rq_ask_1', keys: ['1', '2'] };
function initActs() {
  acts.clear();
  acts.set('local|s-build', { state: 'needs-you', since: ago(90), source: 'hook', hooks: true, request: { ...APPROVAL, askedAt: ago(90) } });
  acts.set('local|s-work', { state: 'working', since: ago(40), source: 'hook', hooks: true, turn: { startedAt: ago(40), prompt: 'Make the parser keep line numbers' }, tool: { name: 'Bash', summary: 'npm test', startedAt: ago(8) } });
  acts.set('local|s-idle', { state: 'idle', since: ago(600), source: 'app-server' });
  if (fullWorld) {
    acts.set('local|s-ask', { state: 'needs-you', since: ago(30), source: 'hook', hooks: true, request: { ...QUESTION, askedAt: ago(30) } });
    acts.set('local|s-bg', { state: 'idle', since: ago(200), source: 'registry', background: 1 });
    acts.set('local|s-err', { state: 'error', since: ago(15), source: 'hook', error: { kind: 'limit', text: 'rate limited: try again at 06:00' } });
    acts.set('local|work:5', { state: 'unknown', since: ago(300), source: 'screen' });
    acts.set('box-a|s-remote', { state: 'working', since: ago(120), source: 'hook', turn: { startedAt: ago(120) }, tool: { name: 'Edit', summary: '~/code/demo/README.md', startedAt: ago(3) } });
  }
}
const FULL_STRIPS = () => [
  { key: 'local|s-ask', id: 's-ask', name: 'demo-fixtures', host: 'local', engine: 'claude', lane: 'wait', status: 'idle', kind: 'session', headline: 'Which fixture set should the tests use?', tmux: 'work:3', cwd: '~/code/demo', since: ago(30), answer: 'request', hash: 'rq_ask_1', keys: ['1', '2'], ask: { kind: 'question', label: 'asks a question', text: 'Which fixture set should the tests use?' } },
  { key: 'local|s-bg', id: 's-bg', name: 'demo-server', host: 'local', engine: 'claude', lane: 'idle', status: 'shell', kind: 'session', headline: 'Started the dev server in the background.', tmux: 'work:4', cwd: '~/code/web-demo', since: ago(200) },
  { key: 'local|s-err', id: 's-err', name: 'demo-docs', host: 'local', engine: 'claude', lane: 'idle', status: 'idle', kind: 'session', headline: 'rate limited', tmux: 'work:6', cwd: '~/code/web-demo', since: ago(15) },
  { key: 'local|work:5', id: 'work:5', name: 'cursor-pane', host: 'local', engine: 'shell', lane: 'idle', status: 'idle', kind: 'window', tmux: 'work:5', windowName: 'cursor-pane', faded: true, headline: '$', since: ago(300) },
  { key: 'box-a|s-remote', id: 's-remote', name: 'remote-readme', host: 'box-a', engine: 'claude', lane: 'work', status: 'busy', kind: 'session', headline: 'Editing the README', tmux: 'main:1', cwd: '/srv/demo', since: ago(120) },
];
function withActs(strips) { return oldWorld ? strips : strips.map((x) => (acts.has(x.key) ? { ...x, activity: acts.get(x.key) } : x)); }
function board() {
  const b = boardBase();
  if (fullWorld) { b.strips.push(...FULL_STRIPS()); b.hosts[1] = { name: 'box-a', up: true, waiting: 0, working: 1, idle: 0 }; b.totals = { waiting: 2, working: 2, idle: 4, hosts: 2 }; }
  b.strips = withActs(b.strips);
  if (world.attention) b.attention = world.attention;
  if (world.hosts) b.hosts = world.hosts;
  if (world.strips) { b.strips = withActs(world.strips); b.totals = { waiting: world.strips.filter((x) => x.lane === 'wait').length, working: world.strips.filter((x) => x.lane === 'work').length, idle: world.strips.filter((x) => x.lane === 'idle').length, hosts: 2 }; }
  if (world.manager) b.manager = { ...b.manager, ...world.manager };
  return b;
}
function boardBase() {
  return {
    generatedAt: now(),
    hosts: [{ name: 'local', up: true, waiting: 1, working: 1, idle: 1 }, { name: 'box-a', up: false, waiting: 0, working: 0, idle: 0, error: 'ssh: connect timed out' }],
    strips: [
      { key: 'local|s-build', id: 's-build', name: 'demo-build', host: 'local', engine: 'claude', lane: 'wait', status: 'idle', kind: 'session', headline: 'Do you want to proceed?', screen: 'dialog', tmux: 'work:1', cwd: '~/code/demo', since: ago(90),
        ask: { kind: 'decision', label: 'needs a decision', text: 'Do you want to proceed?', options: [] }, answer: 'keys', hash: HASH, keys: ['1', '2', '3', 'Enter', 'Escape'],
        dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: "Yes, and don't ask again for npm test" }, { n: 3, label: 'No' }] }, tail: ['Bash(npm test)', 'Do you want to proceed?'] },
      { key: 'local|s-work', id: 's-work', name: 'demo-work', host: 'local', engine: 'claude', lane: 'work', status: 'busy', kind: 'session', headline: 'Compiling the parser', tmux: 'work:2', cwd: '~/code/demo', since: ago(40), tail: ['Compiling the parser'] },
      { key: 'local|s-idle', id: 's-idle', name: 'demo-idle', host: 'local', engine: 'codex', lane: 'idle', status: 'idle', kind: 'session', headline: 'Done.', since: ago(600) },
    ],
    totals: { waiting: 1, working: 1, idle: 1, hosts: 2 },
    manager: { up: true, host: 'local', lastNoteAt: ago(120) },
  };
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

export async function startFakeDaemon({ token = 'test-token', mode = 'new', port = 0, replyDelayMs = 120, full = false } = {}) {
  const calls = [], streams = [];
  const old = mode === 'old';
  oldWorld = old; fullWorld = full && !old; initActs();
  const sent = new Map();   // session id -> the user turns sessions.message brought (read back by sessions.transcript)
  const manager = { main: [] };
  let seq = 0;
  const emit = (type, data) => { for (const c of streams) if (!c.topics || c.topics.has(type)) c.res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
  for (const k of Object.keys(world)) delete world[k];
  const unknown = new Set(old ? ['focus.set', 'focus.get', 'native.board', 'sessions.answer', 'sessions.interrupt', 'openclaw.threads', 'prompts.list', 'tmux.captureMany', 'openclaw.settings', 'openclaw.settings.set', 'openclaw.settings.reset'] : []);
  /** Change a session's activity and stream it (topic activity), as the daemon does on a hook or registry change. */
  const setActivity = (key, activity) => { acts.set(key, activity); const [host, id] = key.split('|'); emit('activity', { host, id, activity }); };
  const keyOfId = (id, host) => `${host && host !== 'local' ? host : 'local'}|${id}`;
  function answer({ id, host, key, expect, request, decision, answers }) {
    if (request) {
      const k = keyOfId(id, host); const a = acts.get(k);
      if (!a?.request || a.request.id !== request) return { ok: false, refused: true, reason: 'that request was answered already (in the pane or by another client)' };
      if (a.request.kind === 'approval' && !['allow', 'deny'].includes(decision)) throw new Error('decision must be allow or deny');
      if (a.request.kind === 'question' && (!answers || typeof answers !== 'object')) throw new Error('answers is required for a question');
      setActivity(k, { state: 'working', since: now(), source: 'hook', hooks: true, turn: { startedAt: now() }, ...(decision === 'deny' ? {} : { tool: { name: a.request.tool, summary: a.request.summary, startedAt: now() } }) });
      return { ok: true, via: 'hook' };
    }
    return expect && expect !== HASH ? { ok: false, refused: true, reason: 'the screen changed since you read it; read it again', hash: HASH } : { ok: true, key, target: 'work:@1', dialog: board().strips[0].dialog, hash: HASH, screen: { state: 'dialog' } };
  }
  function message(a) {
    if (a.id === 'manager') return managerMessage(a);
    const k = keyOfId(a.id, a.host); const act = acts.get(k);
    if (old) return { ok: true, via: 'fake' };
    const typed = String(a.text).startsWith('/') || String(a.id).includes(':');
    // As core/api.js: a typed send is refused while a request is open; a plain inbox message is delivered and waits.
    if (act?.request && typed && !a.force) return { ok: false, refused: 'request', request: act.request, reason: 'it waits on approval (bash command: npm test): answer it first, or send with force' };
    if (world.inputHeld && typed && !a.force) return { ok: false, refused: 'input', input: world.inputHeld, reason: 'its input box holds text that was not sent; send or clear it first, or send with force' };
    const queued = act?.state === 'working' && !typed;
    const list = sent.get(a.id) ?? []; list.push({ role: 'user', uuid: `sent-${++seq}`, ts: now(), text: a.text, actor: OWNER_ACTOR, ...(queued ? { queued: true, via: 'drover' } : {}) }); sent.set(a.id, list);
    const waitingOn = act?.request && !typed ? { id: act.request.id, kind: act.request.kind, tool: act.request.tool, summary: act.request.summary } : null;
    return { ok: true, via: typed ? 'typed' : 'inbox', ...(queued ? { queuedBehindTurn: true } : {}), ...(waitingOn ? { waitingOn } : {}) };
  }
  function interrupt({ id, host }) {
    const k = keyOfId(id, host); const a = acts.get(k);
    if (a?.state !== 'working') return { ok: false, refused: true, reason: 'it was not working' };
    setActivity(k, { state: 'idle', since: now(), source: 'hook', hooks: true });
    return { ok: true, via: 'keys' };
  }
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

  const ops = {
    'native.board': () => board(),
    'fleet.summary': () => fleet(),
    'host.list': () => [{ name: 'local', display: 'fakehost', source: 'local' }, { name: 'box-a', display: 'box-a', source: 'fleet' }],
    'host.facts': () => ({ host: 'fakehost', ts: now(), uptime: 'up 3 days', node: 'v24', tmuxWindows: 3, identity: { DF_ROLE: 'test' } }),
    'sessions.list': () => ({ sessions: [
      { id: 's-build', sessionId: 's-build', kind: 'claude', engine: 'claude', name: 'demo-build', status: 'idle', live: true, tmux: 'work:@1.%1', cwd: '/home/demo/code/demo', statusUpdatedAt: Date.now() - 90_000 },
      { id: 's-work', sessionId: 's-work', kind: 'claude', engine: 'claude', name: 'demo-work', status: 'busy', live: true, tmux: 'work:@2.%2', cwd: '/home/demo/code/demo', statusUpdatedAt: Date.now() - 40_000 },
      { id: 'manager', kind: 'openclaw', engine: 'openclaw', name: 'manager', status: 'ready', live: true },
    ], codexError: null }),
    'sessions.get': ({ id, host }) => {
      if (id === 'manager') return { id: 'manager', name: 'manager', engine: 'openclaw', live: true, status: 'ready' };
      const st = board().strips.find((x) => x.id === id && (x.host === (host ?? 'local')));
      const win = { 's-work': 'work:@2.%2', 's-build': 'work:@1.%1', 's-ask': 'work:@3.%3', 's-bg': 'work:@4.%4', 's-err': 'work:@6.%6', 's-remote': 'main:@1.%1' }[id] ?? 'work:@1.%1';
      return { id, sessionId: id, engine: st?.engine ?? 'claude', name: st?.name ?? 'demo-build', status: id === 's-work' ? 'busy' : 'idle', live: true, tmux: win, cwd: '/home/demo/code/demo', model: 'claude-fake-1', pid: 4242, gitBranch: 'feat/parser-lines', ...(acts.has(keyOfId(id, host)) && !old ? { activity: acts.get(keyOfId(id, host)) } : {}) };
    },
    'sessions.transcript': ({ id, thread = 'main', since = 0 }) => {
      if (id === 'manager') { const turns = manager[old ? 'main' : thread] ?? []; return { engine: 'openclaw', thread, turns: since ? turns.slice(since) : turns, offset: turns.length }; }
      const extra = sent.get(id) ?? [];
      return { engine: 'claude', turns: since ? extra.slice(Math.max(0, since - 4242)) : [...SESSION_TURNS, ...extra], offset: 4242 + extra.length, summary: { firstPrompt: SESSION_TURNS[0].text } };
    },
    'sessions.message': (a) => message(a),
    'sessions.answer': (a) => answer(a),
    'sessions.interrupt': (a) => interrupt(a),
    'hooks.status': () => ({ claude: { installed: true, where: '~/.claude/settings.json', command: 'drover hook claude' }, codex: { installed: false }, sessions: Object.fromEntries([...acts].filter(([, a]) => a.hooks).map(([k]) => [k.split('|')[1], now()])) }),
    'tmux.answer': ({ target, key, expect }) => (expect && expect !== HASH ? { ok: false, refused: true, reason: 'the screen changed since you read it; read it again', hash: HASH } : { ok: true, key, target, dialog: board().strips[0].dialog, hash: HASH }),
    'tmux.capture': ({ target }) => ({ target, text: CAPTURE, screen: { state: 'idle', reason: 'claude prompt footer visible' } }),
    'tmux.windows': () => fleet().hosts[0].windows.map((w) => ({ ...w, index: Number(w.target.split(':')[1]), cmd: 'claude', cwd: '/home/demo/code/demo', panes: 1, activityTs: Date.now() - 5000 })),
    'tmux.send': () => ({ ok: true }), 'tmux.keys': () => ({ ok: true }),
    'sessions.lastReply': ({ id }) => (id === 's-idle' ? { id, name: 'demo-idle', engine: 'codex', text: 'Done. The parser **keeps line numbers** now, and the three suites pass.', line: 'Done.', ts: ago(600), ask: null } : { id, name: null, engine: 'claude', text: null, line: null, ask: null }),
    'tmux.captureMany': ({ targets = [], escapes = true }) => ({ captures: targets.slice(0, 64).map((target) => (target === 'gone:9' ? { target, ok: false, error: "can't find window: gone" } : { target, ok: true, text: escapes ? `${COLOR_PANE}\x1b[2m${target}\x1b[0m` : `${CAPTURE}\n${target}`, hash: `h-${target}` })) }),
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
    url, token, calls, emit, prompts, world, setActivity, activityOf: (key) => acts.get(key) ?? null,
    callsOf: (op) => calls.filter((c) => c.op === op),
    /** Write daemon.json and the token into a state dir, as `drover serve` would. */
    writeState(dir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ pid: process.pid, url })); writeFileSync(path.join(dir, 'token'), `${token}\n`, { mode: 0o600 }); },
    close: () => new Promise((resolve) => { for (const c of streams) c.res.end(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const dir = arg('state'); if (!dir) { process.stderr.write('usage: fake-daemon.js --state DIR [--port N] [--old] [--full]\n'); process.exit(2); }
  const d = await startFakeDaemon({ mode: process.argv.includes('--old') ? 'old' : 'new', full: process.argv.includes('--full'), port: Number(arg('port') ?? 0) });
  d.writeState(dir);
  process.stdout.write(`fake daemon on ${d.url} (state ${dir})\n`);
}
