// The TUI against the daemon's newer answers: what a send came to (a slash-command warning, a newer generation, the
// mailbox, another host), Antigravity through the inbox (agents.send, sessions.message on an older daemon), a long prompt's cursor kept inside its box, the Prompts
// paging and host route, the launch toast naming where the agent landed, the narrowed events.state and search.fleet
// reads, and stale statuses in the Sessions table and a session's Info. Stub apps and a local HTTP stub; no daemon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { messageToast, notSentText } from '../tui/board.js';
import { Client, OpError } from '../tui/client.js';
import { SessionView } from '../tui/views/session.js';
import { Prompt, LaunchPrompt, PROMPT_ROWS } from '../tui/views/overlays.js';
import { PromptsView, PAGE, hostOf } from '../tui/views/prompts.js';
import { TABLES, searchHost } from '../tui/views/tables.js';
import { rowText } from '../tui/screen.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = (id, extra = {}) => ({ name: id, id, ch: id.length === 1 ? id : undefined, ctrl: false, alt: false, shift: false, ...extra });

function stubApp(answers = {}) {
  const app = {
    board: { strips: [], hosts: [], totals: {} }, frontHost: 'fakehost', hosts: [{ name: 'local' }, { name: 'box-a' }], caps: {}, opts: {},
    toasts: [], sessions: [], calls: [], modal: null,
    toast(text, style) { app.toasts.push([text, style]); }, invalidate() {}, history: () => [], saveHistory() {}, refreshBoardSoon() {},
    hostLabel: (h) => (h === 'local' ? 'fakehost' : h), openSession(t) { app.sessions.push(t); }, openStrip() {}, closeModal() { app.modal = null; },
    client: {
      async call(op, args) {
        app.calls.push({ op, args });
        const a = answers[op];
        if (a instanceof Error) throw a;
        return typeof a === 'function' ? a(args) : a ?? {};
      },
      follow: async () => true,
    },
  };
  return app;
}

test('messageToast: delivered, a caveat, a newer generation, behind a turn, the mailbox', () => {
  assert.deepEqual(messageToast({ ok: true }, 'demo'), ['sent to demo', 'ok']);
  assert.deepEqual(messageToast({ ok: true, via: 'uds' }, 'demo'), ['sent to demo via uds', 'ok']);
  assert.deepEqual(messageToast({ ok: true, warning: '/compact was delivered as plain user text.' }, 'demo'), ['sent to demo. /compact was delivered as plain user text.', 'wait']);
  assert.deepEqual(messageToast({ ok: true, resolvedTo: { id: 's-22', name: 'demo-2', gen: 2, chain: 'c' } }, 'demo'), ['sent to demo-2 (demo handed off to it)', 'ok']);
  assert.deepEqual(messageToast({ ok: true, resolvedTo: { id: '0123456789abcdef' } }, 'demo')[0], 'sent to 01234567 (demo handed off to it)');
  assert.deepEqual(messageToast({ ok: true, queuedBehindTurn: true }, 'demo'), ['queued for demo: it takes it after this turn', 'ok']);
  assert.deepEqual(messageToast({ ok: false, queued: true, why: 'box-a is not reachable from here' }, 'demo'), ['queued for demo, not delivered yet: box-a is not reachable from here', 'wait']);
  assert.deepEqual(messageToast({ ok: false, error: 'boom' }, 'demo'), ['not sent to demo: boom', 'err']);
});

test('notSentText: the structured elsewhere, the older words, or the error', () => {
  const e = new OpError('session not found (asked box-a); ...: resend with host "box-b"', { status: 404, elsewhere: [{ host: 'box-b', route: 'box-b', id: 's', name: 'n' }] });
  assert.equal(notSentText(e), 'not on that host: the board last saw it live on box-b; resend with host box-b');
  assert.equal(notSentText(new Error('session not found (asked box-a); the board last saw ...: resend with host "box-c"')), 'not on that host: the board last saw it live on box-c; resend with host box-c');
  assert.equal(notSentText(new Error('delivery failed')), 'delivery failed');
});

test('the client keeps an error\'s elsewhere', async () => {
  const srv = createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'session not found', elsewhere: [{ host: 'box-b', route: 'box-b', id: 's', name: 'n' }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const client = new Client({ url: `http://127.0.0.1:${srv.address().port}/`, token: 'invented-for-this-test' });
  try {
    const e = await client.call('sessions.message', { id: 'n', text: 'hi' }).catch((x) => x);
    assert.ok(e instanceof OpError);
    assert.deepEqual(e.elsewhere, [{ host: 'box-b', route: 'box-b', id: 's', name: 'n' }]);
    assert.equal(e.status, 404);
  } finally { client.close?.(); await new Promise((r) => srv.close(r)); }
});

test('an Antigravity session is messaged through its inbox, never a raw paste: agents.send, else sessions.message on an older daemon; the toast says what happened', async () => {
  // A current daemon picks the channel itself (agents.send); the view no longer has an inbox/pane mode to set.
  const app = stubApp({ 'agents.send': { ok: true, via: 'inbox', agent: 'agy-1', note: 'careful' } });
  const v = new SessionView(app, { kind: 'session', id: 'agy-1', host: 'local', engine: 'antigravity', name: 'agy-run', tmux: 'work:@3.%1' });
  await v.send('hello');
  assert.deepEqual(app.calls.map((c) => [c.op, c.args]), [['agents.send', { id: 'agy-1', text: 'hello' }]]);
  assert.deepEqual(app.toasts.at(-1), ['agy-run: sent · inbox. careful', 'wait']);
  // A daemon from before agents.send: the same rule, decided here, still reaches Antigravity through sessions.message.
  const old = stubApp({ 'agents.send': new OpError('unknown op agents.send'), 'sessions.message': { ok: true, warning: 'careful' } });
  const w = new SessionView(old, { kind: 'session', id: 'agy-1', host: 'local', engine: 'antigravity', name: 'agy-run', tmux: 'work:@3.%1' });
  await w.send('hello');
  assert.deepEqual(old.calls.map((c) => c.op), ['agents.send', 'sessions.message']);
  assert.deepEqual(old.calls.at(-1).args, { id: 'agy-1', text: 'hello' });
  assert.deepEqual(old.toasts.at(-1), ['agy-run: sent · inbox. careful', 'wait']);
  await w.send('more');
  assert.deepEqual(old.calls.slice(2).map((c) => c.op), ['sessions.message'], 'the unknown op is asked once');
  app.client.call = async () => { throw new OpError('session not found', { elsewhere: [{ host: 'box-b', route: 'box-b' }] }); };
  await v.send('again');
  assert.match(app.toasts.at(-1)[0], /^not sent: not on that host: the board last saw it live on box-b; resend with host box-b$/);
  assert.equal(v.composer.value, 'again', 'the text comes back to edit');
  v.hide(); w.hide();
});

test('a session\'s Info and head say when its status is stale or was corrected', () => {
  const app = stubApp();
  const v = new SessionView(app, { kind: 'session', id: 's1', host: 'local', engine: 'claude', name: 'old' });
  v.session = { id: 's1', sessionId: 's1', engine: 'claude', status: 'busy', statusStale: true };
  v.tab = 'info';
  let text = v.render(120, 30).map(rowText).join('\n');
  assert.match(text, /busy \(stale\)/);
  assert.match(text, /status\s+busy \(stale: nothing moved for a long while/);
  v.session = { id: 's1', sessionId: 's1', engine: 'claude', status: 'idle', statusReconciled: { from: 'busy', why: 'no write for 180 min and the screen is idle' } };
  text = v.render(120, 30).map(rowText).join('\n');
  assert.match(text, /reconciled\s+busy → idle: no write for 180 min/);
  v.hide();
});

for (const Kind of [Prompt, LaunchPrompt]) {
  test(`${Kind.name}: a cursor moved up a long text stays inside the box`, () => {
    const app = stubApp();
    const p = Kind === Prompt ? new Prompt(app, { title: 'Reply', onSubmit() {} }) : new LaunchPrompt(app, { onLaunch() {} });
    p.input.set(Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n'));
    const frame = () => Array.from({ length: 40 }, () => []);
    const inBox = () => { const f = frame(); p.overlay(f, 120, 40); return [p.cur.row > p.box.y0 && p.cur.row <= p.box.y0 + PROMPT_ROWS, f]; };
    assert.equal(inBox()[0], true, 'at the end');
    for (let i = 0; i < 19; i++) p.key(key('up'));
    const [ok, f] = inBox();
    assert.equal(ok, true, 'at the first line, the cursor is on the box\'s first row');
    assert.equal(p.cur.row, p.box.y0 + 1);
    assert.match(rowText(f[p.box.y0 + 1]), /line 1\b/, 'and the first line is drawn there');
    for (let i = 0; i < 10; i++) p.key(key('down'));
    assert.equal(inBox()[0], true, 'back down the middle');
  });
}

test('Prompts: more comes from the daemon, Ctrl-C reads again without the words, Enter opens on the record\'s route', async () => {
  const page = (n, extra = {}) => ({ prompts: Array.from({ length: n }, (_, i) => ({ id: `p${i}`, ts: new Date(Date.UTC(2026, 11, 6, 12, 0, 60 - i)).toISOString(), text: `t${i}`, host: 'box-a.example', route: 'box-a', session: `s${i}`, engine: 'codex', project: 'demo' })), ...extra });
  let answer = page(3, { more: true });
  const app = stubApp({ 'prompts.list': () => answer });
  const v = new PromptsView(app);
  v.show();
  for (let i = 0; i < 100 && v.loading !== false; i++) await sleep(5);
  assert.equal(v.more, true, 'a short page the daemon says has more');
  answer = page(PAGE);
  v.load(); for (let i = 0; i < 100 && v.loading; i++) await sleep(5);
  assert.equal(v.more, true, 'an older daemon: a full page means more');
  answer = page(PAGE, { more: false });
  v.load(); for (let i = 0; i < 100 && v.loading; i++) await sleep(5);
  assert.equal(v.more, false, 'the daemon\'s word wins');

  v.filter = 'deploy'; v.asked = 'deploy';
  const before = app.calls.length;
  assert.equal(v.clearInput(), true);
  for (let i = 0; i < 100 && v.loading; i++) await sleep(5);
  assert.equal(app.calls.length, before + 1, 'read again');
  assert.equal(app.calls.at(-1).args.q, undefined, 'without the words');
  assert.equal(v.clearInput(), false, 'nothing to clear: no read');

  v.sel = 0; v.key(key('enter'));
  assert.deepEqual(app.sessions.at(-1), { kind: 'session', id: 's0', host: 'box-a', engine: 'codex', name: 'demo' });
  assert.equal(hostOf({ host: 'fakehost', route: 'local' }, app), 'local');
  assert.equal(hostOf({ host: 'fakehost' }, app), 'local');
  v.hide();
});

test('Prompts: the launch toast names where the agent landed', async () => {
  let out = { ok: true, target: 'work:@7', gate: { movedTo: 'box-b' } };
  const app = stubApp({ 'launch.start': () => out, 'prompts.list': { prompts: [{ id: 'p', ts: new Date().toISOString(), text: 'fix it', host: 'fakehost', route: 'local', engine: 'claude' }] } });
  const v = new PromptsView(app);
  v.show(); for (let i = 0; i < 100 && v.loading !== false; i++) await sleep(5);
  const launch = async () => { v.key(key('l')); app.modal.key(key('enter')); for (let i = 0; i < 100 && !/launched/.test(app.toasts.at(-1)?.[0] ?? ''); i++) await sleep(5); return app.toasts.at(-1)[0]; };
  assert.equal(await launch(), 'launched claude on box-b in work:@7 (moved off fakehost: busy)');
  out = { ok: true, target: 'work:@8', placement: { host: 'box-c' } };
  assert.equal(await launch(), 'launched claude on box-c in work:@8');
  out = { ok: true, target: 'work:@9' };
  assert.equal(await launch(), 'launched claude on fakehost in work:@9');
  v.hide();
});

test('tables: Features reads only its sections, Search is compact and opens on the route, Sessions shows stale', async () => {
  const def = (id) => TABLES.find((t) => t.id === id);
  const app = stubApp();
  await def('features').load(app, {});
  assert.deepEqual(app.calls.at(-1), { op: 'events.state', args: { keys: ['features', 'notes', 'pins'] } });
  await def('search').load(app, { query: ' deploy ' });
  assert.deepEqual(app.calls.at(-1), { op: 'search.fleet', args: { query: 'deploy', limit: 40, compact: true } });

  def('search').enter({ kind: 'codex', sessionId: 'abcdef0123', host: 'box-a.example', route: 'box-a', title: 'fix' }, app);
  assert.deepEqual(app.sessions.at(-1), { kind: 'session', id: 'abcdef0123', host: 'box-a', name: 'fix', engine: 'codex' });
  def('search').enter({ kind: 'openclaw', sessionId: 'oc-1', host: 'fakehost' }, app);
  assert.deepEqual(app.sessions.at(-1), { kind: 'session', id: 'oc-1', host: 'local', name: 'oc-1', engine: 'openclaw' });
  def('search').enter({ kind: 'antigravity', sessionId: 'agy-1', host: 'box-a' }, app);
  assert.equal(app.sessions.at(-1).engine, 'antigravity');
  assert.equal(searchHost({ host: 'fakehost' }, app), 'local');

  const state = def('sessions').columns.find((c) => c.title === 'state');
  assert.deepEqual(state.get({ live: true, status: 'busy', statusStale: true }), ['busy (stale)', 'dim']);
  assert.equal(state.get({ live: true, status: 'idle', statusReconciled: { from: 'busy', why: 'x' } })[0], 'idle (fixed)');
  assert.equal(state.get({ live: true, status: 'busy' })[0], 'busy');
  const detail = def('sessions').detail({ id: 's', live: true, status: 'idle', engine: 'claude', statusReconciled: { from: 'busy', why: 'no write for 180 min' } }, 100).map(rowText).join('\n');
  assert.match(detail, /reconciled\s+busy → idle: no write for 180 min/);
});
