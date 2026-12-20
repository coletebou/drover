// What the TUI shows the same way as every other surface (tui/cohesion.js) and how the manager view behaves around it:
// attention, freshness, identity, focus and the manager's states as pure functions; then the manager view against a
// scripted daemon: it waits for the first board before its first read (no "session not found" flash), keeps its
// transcript when the manager's host stops answering, shows the user's turn at once with a live elapsed time, streams
// deltas, falls back to polling when nothing streams, and words /sweep as requested, then accepted.
import { test, mock, describe, before, after } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { attentionOf, freshnessOf, ageText, hostStateText, identityOf, foreignFocus, focusHint, managerStatus, FRESH_MS, FOCUS_MS } from '../tui/cohesion.js';
import { alertToast, fromNativeBoard } from '../tui/board.js';
import { ManagerView, BOARD_WAIT_MS, STREAM_QUIET_MS, POLL_MS, elapsedText } from '../tui/views/manager.js';
import { Convo } from '../tui/convo.js';
import { rowText } from '../tui/screen.js';
import { startFakeDaemon } from '../tui/test-support/fake-daemon.js';
import { hasTmux, scratch, testEnv, server, waitFor } from '../tui/test-support/tmux-harness.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drover');

const T0 = Date.parse('2026-12-16T07:00:00.000Z');
const iso = (agoMs) => new Date(T0 - agoMs).toISOString();

test('attention: the daemon\'s block as it came (what is shown of it is its stalled count), the blocked lane when it has none', () => {
  // The counts the TUI shows come from the strips in the agents' words (herd-model.js countsText, needYou; tested in
  // tui-herd.test.js); from the daemon's attention only "stalled" is shown, its own word for work that stopped.
  const b = { totals: { waiting: 2 }, attention: { count: 7, waiting: 2, stalled: 5, oldestSince: iso(9e5), items: [{ id: 'a' }] } };
  assert.deepEqual(attentionOf(b), { count: 7, waiting: 2, stalled: 5, oldestSince: iso(9e5), items: [{ id: 'a' }], fromServer: true });
  const old = attentionOf({ totals: { waiting: 4 } });
  assert.deepEqual([old.count, old.waiting, old.stalled, old.fromServer], [4, 4, null, false], 'an older daemon: the blocked lane, nothing stalled');
  assert.deepEqual([attentionOf({ totals: {}, attention: { count: 0, waiting: 0, stalled: 0 } }).count, attentionOf({ totals: {}, attention: { count: 0, waiting: 0, stalled: 0 } }).stalled], [0, 0]);
  assert.equal(attentionOf(null).count, 0);
  // The board keeps the daemon's block as it came.
  assert.equal(fromNativeBoard({ strips: [], attention: b.attention }).attention.count, 7);
  assert.equal(fromNativeBoard({ strips: [] }).attention, null);
});

test('freshness: live only while the stream is open, the last read worked and the data is under a minute old', () => {
  const host = (extra) => ({ name: 'box-a', up: true, asOf: iso(5000), ...extra });
  const board = (extra = {}) => ({ hosts: [host()], generatedAt: iso(2000), at: T0 - 2000, ...extra });
  assert.deepEqual(freshnessOf(board(), { stream: 'open', now: T0 }).state, 'live');
  assert.equal(freshnessOf(board({ loading: true, at: null, generatedAt: null, hosts: [] }), { stream: 'connecting', now: T0 }).state, 'loading', 'a first load in flight is loading, not empty');
  assert.equal(freshnessOf(board(), { stream: 'reconnecting', now: T0 }).text, 'reconnecting…');
  assert.equal(freshnessOf(board(), { stream: 'unauthorized', now: T0 }).state, 'unauthorized');
  const old = freshnessOf(board({ generatedAt: iso(FRESH_MS + 120_000), at: T0 - FRESH_MS - 120_000 }), { stream: 'open', now: T0 });
  assert.deepEqual([old.state, old.text], ['stale', 'last updated 3 min ago'], 'a payload from minutes ago is not live, whatever the stream says');
  assert.equal(freshnessOf(board({ hosts: [host({ asOf: iso(FRESH_MS + 120_000), stale: true })] }), { stream: 'open', now: T0 }).state, 'live', 'one host\'s old rows do not make a payload built a moment ago look old: that host is labelled on its own');
  const failed = freshnessOf(board({ error: 'no answer in 30 s' }), { stream: 'open', now: T0 });
  assert.equal(failed.state, 'stale', 'a failed read is never "live", and the last good rows stay');
  const lost = freshnessOf(board({ hosts: [host(), { name: 'box-b', up: false, stale: true, asOf: iso(180_000), error: 'box-b: sessions.list timed out' }] }), { stream: 'open', now: T0 });
  assert.equal(lost.staleHosts.length, 1);
  assert.equal(hostStateText(lost.staleHosts[0]), 'box-b: last known 3 min ago');
  assert.equal(hostStateText(lost.staleHosts[0], { why: true }), 'box-b: last known 3 min ago (box-b: sessions.list timed out)');
  assert.equal(hostStateText({ name: 'box-c', stale: false, ageMs: NaN }), 'box-c: did not answer');
  assert.deepEqual([ageText(2000), ageText(40_000), ageText(180_000), ageText(7_200_000), ageText(3 * 86_400_000), ageText(NaN)], ['just now', '40 s ago', '3 min ago', '2 h ago', '3 d ago', '']);
});

test('identity: the title first, then folder and host; the daemon\'s identity when the row has one, the row\'s own fields when it does not', () => {
  const strip = { name: 'old name', host: 'box-a', cwd: '/home/demo/code/demo-app', tmux: 'work:3', identity: { title: 'Tidy the release notes', folder: 'demo-app', host: 'box-a', window: 'work:3' } };
  const a = identityOf(strip);
  assert.deepEqual([a.primary, a.secondary], ['Tidy the release notes', 'demo-app · box-a'], 'identity.title beats the strip name');
  assert.equal(identityOf(strip, { withWindow: true }).secondary, 'demo-app · box-a · work:3');
  const bare = identityOf({ name: 'demo-build', host: 'local', cwd: '/home/demo/code/demo/', tmux: 'work:@1.%1' }, { frontHost: 'devbox', withWindow: true });
  assert.deepEqual([bare.primary, bare.secondary, bare.window], ['demo-build', 'demo · devbox · work:@1', 'work:@1'], 'no identity: from the fields, this machine by its name');
  assert.equal(identityOf({ sessionTitle: 'Fix the parser', project: 'demo', host: 'box-a', cwd: '/x/demo' }, { fallback: 'demo' }).primary, 'Fix the parser', 'a prompt row: sessionTitle first');
  assert.equal(identityOf({ project: 'demo', label: 'default' }, { fallback: 'demo' }).primary, 'demo', 'then what the row showed before');
  assert.equal(identityOf({ name: 'multi\nline' }).primary, 'multi line');
  assert.equal(identityOf(null).primary, '');
});

test('focus: another surface\'s is offered for a while, the TUI\'s own is ignored', () => {
  assert.equal(foreignFocus({ id: 's1', host: 'box-a', source: 'tui' }), null);
  assert.equal(foreignFocus({ source: 'mac' }), null, 'no id');
  const f = foreignFocus({ id: 's1', host: 'box-a', name: 'Fix the parser', source: 'mac', at: iso(1000) });
  assert.deepEqual([f.id, f.host, f.name, f.source], ['s1', 'box-a', 'Fix the parser', 'mac']);
  assert.equal(focusHint(f, f.at + 1000), 'Opened in mac: Fix the parser');
  assert.equal(focusHint(f, f.at + FOCUS_MS + 1), null);
  assert.equal(focusHint(null), null);
  assert.equal(foreignFocus({ id: 'abcdef123456', source: 'web' }).name, 'abcdef12', 'no name: the id\'s start');
});

test('manager states: connecting, up, down, and "host unreachable" with the last known host kept', () => {
  assert.equal(managerStatus({ loading: true, manager: null }).kind, 'connecting');
  assert.equal(managerStatus({ loading: false, at: 1, manager: null }).kind, 'unknown', 'a daemon with no manager block: ask it and see');
  assert.deepEqual(managerStatus({ at: 1, manager: { up: true, host: 'box-a' } }), { kind: 'up', host: 'box-a', text: 'up' });
  assert.equal(managerStatus({ at: 1, manager: { up: false, host: 'box-a' } }).kind, 'down');
  assert.equal(managerStatus({ at: 1, manager: { up: true, host: 'box-a', reachable: true } }).kind, 'up');
  const u = managerStatus({ at: 1, manager: { up: true, host: 'box-a', reachable: false, lastSeenAt: iso(1) } });
  assert.deepEqual([u.kind, u.host, u.text], ['unreachable', 'box-a', 'Manager host box-a unreachable, retrying']);
  assert.equal(managerStatus({ at: 1, manager: { up: false, host: null, reachable: false } }).text, 'Manager host unreachable, retrying');
});

test('alerts: a burst is one toast that says how many, the newest shown; test and muted ones never', () => {
  const a = (category, title, extra = {}) => ({ category, title, ...extra });
  assert.deepEqual(alertToast([a('needs-you', 'demo-build', { body: 'wants to run tests' })]), ['needs you: demo-build: wants to run tests', 'wait']);
  assert.deepEqual(alertToast([a('needs-you', 'one'), a('held', 'two'), a('needs-you', 'three')]), ['3 new, latest needs you: three', 'wait']);
  assert.equal(alertToast([a('needs-you', 'one'), a('error', 'boom')])[1], 'err');
  assert.equal(alertToast([a('finished', 'done'), a('needs-you', 'x', { test: true }), a('needs-you', 'y', { muted: true })]), null);
  assert.equal(alertToast([]), null);
});

test('the conversation model ignores sweep notices and unknown phases, and keeps a reply that is still awaited', () => {
  const c = new Convo('main');
  assert.equal(c.stream({ type: 'sweep', phase: 'requested', sweepId: 'sw-1', host: 'box-a' }), false);
  assert.equal(c.stream({ thread: 'main', phase: 'accepted' }), false, 'a phase that is not a reply\'s is not a reply');
  assert.equal(c.turns.length, 0, 'no phantom pending reply');
  const k = c.send('q'); c.sent(k, { pending: true, event: 'm1', turnId: 'pending:m1' });
  assert.equal(c.awaiting, 'm1');
  c.load([{ id: 'm1', role: 'user', text: 'q' }]);   // a transcript read that does not hold the reply yet
  assert.equal(c.awaiting, null, 'a reload drops the placeholder');
  assert.equal(c.ensurePending('m1'), true);
  assert.equal(c.awaiting, 'm1');
  assert.equal(c.ensurePending('m1'), false, 'not twice');
  c.server({ id: 'c1', role: 'assistant', text: 'a', inReplyTo: 'm1' });
  assert.equal(c.replied('m1'), true);
  assert.equal(c.ensurePending('m1'), false, 'never after the reply');
});

// ------------------------------------------------------------ the manager view against a scripted daemon
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
// Move the mocked clock in one-second steps: timers a step starts (the poll, started by the clock's own tick) fire on the next.
const advance = async (ms) => { for (let left = ms; left > 0; left -= 1000) { mock.timers.tick(Math.min(1000, left)); await flush(); } };
function stub({ board = { strips: [], hosts: [], totals: {}, manager: { up: true, host: 'box-a' }, loading: false, at: 1 }, call } = {}) {
  const calls = [];
  const a = {
    board, frontHost: 'devbox', popup: null, caps: {}, opts: {}, toast() {}, invalidate() {}, history: () => [], saveHistory() {}, go() {}, help() {},
    boardReady: Promise.resolve(),
    client: { call: async (op, args, opts) => { calls.push({ op, args, at: Date.now() }); return call(op, args, opts, calls); } },
  };
  return { a, calls };
}
const screen = (m, w = 100, h = 30) => m.render(w, h).map(rowText).join('\n');
const sys = (m) => m.convo.turns.filter((t) => t.role === 'system').map((t) => t.text);

test('the first read waits for the first board, shows "connecting to the manager…", and goes to the manager\'s host', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  let resolveBoard; const ready = new Promise((r) => { resolveBoard = r; });
  const { a, calls } = stub({ board: { strips: [], hosts: [], totals: {}, manager: null, loading: true }, call: async () => ({ turns: [{ id: 'm1', role: 'user', text: 'earlier question', ts: iso(60000), thread: 'main' }] }) });
  a.boardReady = ready;
  const m = new ManagerView(a);
  m.show(); await flush();
  assert.equal(calls.length, 0, 'nothing asked of the nearest daemon before the board says where the manager is');
  assert.match(screen(m), /connecting to the manager…/);
  assert.doesNotMatch(screen(m), /session not found/);
  a.board = { strips: [], hosts: [], totals: {}, manager: { up: true, host: 'box-a' }, loading: false, at: Date.now() }; resolveBoard(); a.board.manager && m.onBoard();
  await flush();
  assert.deepEqual(calls.map((c) => [c.op, c.args.host]), [['sessions.transcript', 'box-a']], 'one read, on the manager\'s host');
  assert.match(screen(m), /earlier question/);
});

test('the wait for the first board is bounded: after BOARD_WAIT_MS the read goes anyway', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  const { a, calls } = stub({ board: { strips: [], hosts: [], totals: {}, manager: null, loading: true }, call: async () => ({ turns: [] }) });
  a.boardReady = new Promise(() => {});   // the board never comes
  const m = new ManagerView(a); m.show(); await flush();
  mock.timers.tick(BOARD_WAIT_MS - 1); await flush();
  assert.equal(calls.length, 0);
  mock.timers.tick(1); await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.host, undefined, 'no host known: the daemon routes to the remembered manager itself');
});

test('"session not found" while the manager\'s host is not known is not shown: it connects and retries, then the conversation arrives', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  let n = 0;
  const { a, calls } = stub({ board: { strips: [], hosts: [], totals: {}, manager: { up: false, host: null }, loading: false, at: 1 }, call: async () => { if (++n === 1) throw new Error('session not found: manager'); return { turns: [{ id: 'm1', role: 'user', text: 'hello again', thread: 'main' }] }; } });
  const m = new ManagerView(a); m.show(); await flush();
  assert.doesNotMatch(screen(m), /session not found/);
  assert.match(screen(m), /reaching the manager…/);
  mock.timers.tick(2000); await flush();
  assert.equal(calls.length, 2, 'a retry');
  assert.match(screen(m), /hello again/);
  assert.doesNotMatch(screen(m), /could not read/);
  m.hide();
});

test('a board that loses the manager, or a host that stops answering, never clears the conversation', async () => {
  const { a, calls } = stub({ call: async (op) => { if (calls.length > 1) throw new Error('manager host box-a is unreachable: connect timed out'); return { turns: [{ id: 'm1', role: 'user', text: 'question', thread: 'main', ts: iso(2000) }, { id: 'c1', role: 'assistant', text: 'the answer stays', inReplyTo: 'm1', thread: 'main' }] }; } });
  const m = new ManagerView(a); m.show(); await flush(); m.onBoard();
  assert.match(screen(m), /the answer stays/);
  // The board now says the manager's host did not answer; the view reads again and that read fails.
  a.board = { ...a.board, manager: { up: true, host: 'box-a', reachable: false, lastSeenAt: iso(1000) } };
  await m.load();
  const s = screen(m);
  assert.match(s, /the answer stays/, 'the transcript is still on screen');
  assert.match(s, /Manager host box-a unreachable, retrying/);
  assert.match(s, /could not refresh the conversation: manager host box-a is unreachable: connect timed out/, 'the daemon\'s own words');
  // The manager block disappears from a board entirely: reads still go where it was last seen, and nothing is cleared.
  a.board = { ...a.board, manager: null }; m.onBoard();
  assert.equal(m.host.host, 'box-a');
  assert.match(screen(m), /the answer stays/);
  // The text can be typed and sent: the composer is not locked.
  m.composer.set('still here'); assert.equal(m.composer.value, 'still here');
});

test('after a send: the turn is shown at once, with a live elapsed time; deltas stream into the reply; the final reply replaces it', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  let release; const gate = new Promise((r) => { release = r; });
  const { a, calls } = stub({ call: async (op) => { if (op === 'sessions.transcript') return { turns: [] }; await gate; return { ok: true, pending: true, event: 'm9', turnId: 'pending:m9', thread: 'main' }; } });
  const m = new ManagerView(a); m.show(); await flush();
  const sent = m.submit('who is waiting?'); await flush();
  assert.match(screen(m), /who is waiting\?/, 'the user\'s turn is on screen before the daemon has answered the send');
  release(); await sent; await flush();
  assert.deepEqual(calls.at(-1).args, { id: 'manager', text: 'who is waiting?', wait: false, thread: 'main', host: 'box-a' });
  assert.match(screen(m), /the manager is thinking… 0 s/);
  await advance(12_000);
  assert.match(screen(m), /the manager is thinking… 12 s/, 'the counter moves on its own');
  m.onEvent('manager', { thread: 'main', turnId: 'pending:m9', inReplyTo: 'm9', phase: 'start', text: '', host: 'box-a' });
  m.onEvent('manager', { thread: 'main', turnId: 'pending:m9', inReplyTo: 'm9', phase: 'delta', delta: 'Two sessions', text: 'Two sessions', host: 'box-a' });
  assert.match(screen(m), /Two sessions/);
  assert.match(screen(m), /replying… 12 s/);
  m.onEvent('manager', { thread: 'main', turnId: 'pending:m9', inReplyTo: 'm9', phase: 'delta', delta: ' wait.', text: 'Two sessions wait.', host: 'box-a' });
  m.onEvent('manager', { thread: 'main', turnId: 'pending:m9', inReplyTo: 'm9', phase: 'done', text: 'Two sessions wait.', id: 'c9', host: 'box-a' });
  const done = screen(m);
  assert.match(done, /Two sessions wait\./);
  assert.doesNotMatch(done, /replying…|thinking…/);
  assert.equal(m.tick, null, 'the clock stops with the reply');
  assert.equal(elapsedText(65_000), '1 min 5 s');
  // No transcript polling happened: the stream carried it.
  assert.equal(calls.filter((c) => c.op === 'sessions.transcript').length, 1);
});

test('no manager event within 20 s of a send: the transcript is read every 3 s, the timer stays honest, and an event stops the polling', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
  t.after(() => mock.timers.reset());
  let replyLanded = false;
  const { a, calls } = stub({ call: async (op) => {
    if (op === 'sessions.message') return { ok: true, pending: true, event: 'm5', turnId: 'pending:m5', thread: 'main' };
    return { turns: [{ id: 'm5', role: 'user', text: 'slow one', thread: 'main' }, ...(replyLanded ? [{ id: 'c5', role: 'assistant', text: 'a late answer', inReplyTo: 'm5', thread: 'main' }] : [])] };
  } });
  const m = new ManagerView(a); m.show(); await flush();
  await m.submit('slow one'); await flush();
  const reads = () => calls.filter((c) => c.op === 'sessions.transcript').length;
  const before = reads();
  await advance(STREAM_QUIET_MS - 1000);
  assert.equal(reads(), before, 'quiet for less than 20 s: no polling yet');
  await advance(1000 + POLL_MS);
  assert.ok(reads() > before, 'polling began');
  const s = screen(m);
  assert.match(s, /the manager is thinking… 2[34] s · checking for the reply every 3 s/, s);
  assert.match(s, /slow one/, 'the placeholder survives each read');
  const n = reads();
  await advance(POLL_MS * 2);
  assert.equal(reads(), n + 2, 'every 3 s');
  replyLanded = true;
  await advance(POLL_MS);
  assert.match(screen(m), /a late answer/);
  assert.doesNotMatch(screen(m), /thinking…/);
  const after = reads();
  await advance(POLL_MS * 4);
  assert.equal(reads(), after, 'polling stops once the reply is in');
  m.hide();
});

test('/sweep: "requested" from the answer, "accepted" or "failed" from the manager events, once each, and the notice is never a reply', async () => {
  const { a, calls } = stub({ call: async (op) => (op === 'openclaw.sweep' ? { ok: true, queued: 'sweep now', sweepId: 'sw-1', requestedAt: iso(0), host: 'box-a' } : { turns: [] }) });
  const m = new ManagerView(a); m.show(); await flush();
  await m.submit('/sweep');
  assert.deepEqual(calls.at(-1), { op: 'openclaw.sweep', args: { host: 'box-a' }, at: calls.at(-1).at }, 'the sweep goes to the manager\'s host');
  assert.deepEqual(sys(m), ['Sweep requested on box-a (sw-1)']);
  m.onEvent('manager', { type: 'sweep', phase: 'requested', sweepId: 'sw-1', host: 'box-a', at: iso(0) });
  assert.equal(sys(m).length, 1, 'the broadcast of the same phase is not a second line');
  m.onEvent('manager', { type: 'sweep', phase: 'accepted', sweepId: 'sw-1', host: 'box-a', at: iso(0) });
  assert.match(sys(m).at(-1), /^Sweep accepted by the manager on box-a/);
  m.onEvent('manager', { type: 'sweep', phase: 'failed', sweepId: 'sw-2', host: 'box-a', error: 'gateway refused it' });
  assert.equal(sys(m).at(-1), 'Sweep failed on box-a: gateway refused it');
  assert.ok(!sys(m).join('\n').includes('is sweeping'), 'never claims a sweep before the manager accepted it');
  assert.ok(!m.convo.turns.some((x) => x.role === 'assistant'), 'no phantom manager reply from a sweep event');
  // An older daemon answers { ok: true } with no id: still worded as a request.
  const old = stub({ call: async () => ({ ok: true }) }); const m2 = new ManagerView(old.a);
  await m2.submit('/sweep');
  assert.match(sys(m2)[0], /^Sweep requested;/);
  // A failing call says so.
  const bad = stub({ call: async () => { throw new Error('the manager\'s host is not known yet'); } }); const m3 = new ManagerView(bad.a);
  await m3.submit('/sweep');
  assert.equal(sys(m3)[0], 'sweep: the manager\'s host is not known yet');
});

// ------------------------------------------------------------ the real TUI in a private tmux against the fake daemon
describe('the real TUI: the daemon\'s attention number, stale hosts, a focus from another surface, the sweep, an unreachable manager', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let s, daemon, tmux;
  before(async () => {
    s = scratch();
    daemon = await startFakeDaemon();
    daemon.writeState(s.p('state'));
    tmux = server(`drover-tui-test-${process.pid}-coh`, testEnv(s));
    // Started as the manager popup starts it (--manager): a plain run lands on Agents › Herd.
    const r = tmux.run(['-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', '160', '-y', '45', process.execPath, BIN, 'tui', '--manager']);
    assert.equal(r.status, 0, r.stderr);
  });
  after(async () => { tmux?.kill(); await daemon?.close(); s?.rm(); });
  const until = (pred, what) => waitFor(() => { const x = tmux.capture('t'); return pred(x) ? x : null; }, { what: `${what}\n--- screen ---\n${tmux.capture('t')}` });

  test('the status line shows one count in the agents\' words (the frame\'s own), never "waiting", and says when data is old', async () => {
    const first = await until((x) => x.includes('thread main') && x.split('\n')[0].includes('◉1 needs you'), 'the first frame: the blocked agent, in the agents\' words');
    assert.ok(!/waiting/.test(first.split('\n')[0]), 'one count, one vocabulary: no "waiting" beside it');
    // The daemon now sends attention: 1 waiting + 2 stalled, and box-a's rows are the last good read from 3 minutes ago.
    const asOf = new Date(Date.now() - 180_000).toISOString();
    daemon.world.attention = { count: 3, waiting: 1, stalled: 2, oldestSince: asOf, items: [] };
    daemon.world.hosts = [{ name: 'local', up: true, waiting: 1, working: 1, idle: 1, asOf: new Date().toISOString() }, { name: 'box-a', up: false, stale: true, waiting: 0, working: 1, idle: 3, asOf, error: 'box-a: sessions.list timed out' }];
    tmux.keys('t', 'C-r');   // not bound in the manager: the next board event comes from the daemon
    // The strips: one blocked, one failed, one done, one working; the tab bar counts what the frame's sidebar counts.
    const strips = [
      { key: 'local|s-b', id: 's-b', name: 'b', host: 'local', engine: 'claude', lane: 'wait', state: 'blocked', kind: 'session' },
      { key: 'local|s-f', id: 's-f', name: 'f', host: 'local', engine: 'headless', lane: 'idle', state: 'error', kind: 'session' },
      { key: 'local|s-d', id: 's-d', name: 'd', host: 'local', engine: 'claude', lane: 'idle', state: 'done', kind: 'session' },
      { key: 'local|s-w', id: 's-w', name: 'w', host: 'local', engine: 'claude', lane: 'work', state: 'working', kind: 'session' },
    ];
    daemon.emit('board', { generatedAt: new Date().toISOString(), hosts: daemon.world.hosts, strips, totals: { waiting: 1, working: 1, idle: 2, hosts: 2 }, attention: daemon.world.attention, manager: { up: true, host: 'local' } });
    const x = await until((y) => y.split('\n')[0].includes('◉1 needs you · ✗1 failed · ✓1 done'), 'the one count in the tab bar');
    assert.ok(!/waiting|stalled/.test(x.split('\n')[0]), 'not the daemon\'s attention split in another vocabulary');
    // Nothing blocked: the bar says so, and the manager view says what the daemon's attention includes that no strip shows.
    daemon.emit('board', { generatedAt: new Date().toISOString(), hosts: daemon.world.hosts, strips: [], totals: { waiting: 1, working: 1, idle: 1, hosts: 2 }, attention: daemon.world.attention, manager: { up: true, host: 'local' } });
    const y0 = await until((y) => y.includes('2 stalled (Agents'), 'the stalled count where the manager shows what needs you');
    assert.match(y0.split('\n')[0], /nothing needs you\s*$/);
    assert.match(y0, / nothing needs you · 2 stalled \(Agents › Herd\)/, 'stalled work is found in the frame, in the daemon\'s word');
  });

  test('Agents › Lanes: the header counts in the agents\' words with the daemon\'s stalled count, a host that did not answer is named with its age, the rows are kept', async () => {
    daemon.world.strips = [
      { key: 'local|s-work', id: 's-work', name: 'demo-work', host: 'local', engine: 'claude', lane: 'work', status: 'busy', kind: 'session', headline: 'Compiling', since: new Date().toISOString(), identity: { title: 'Fix the parser', folder: 'demo', host: 'local', window: 'work:2' } },
      { key: 'box-a|s-old', id: 's-old', name: 'old-one', host: 'box-a', engine: 'claude', lane: 'idle', status: 'idle', kind: 'session', headline: 'Done.', stale: true, since: new Date(Date.now() - 600_000).toISOString() },
    ];
    tmux.keys('t', 'Escape'); tmux.keys('t', '2'); tmux.keys('t', '>');   // Agents opens on Herd; Lanes is the next sub-view
    const x = await until((y) => y.includes('Lanes') && y.includes('Fix the parser'), 'the identity title instead of the strip name');
    assert.match(x, / Lanes {2}1 working · 1 idle on 2 hosts · 2 stalled/, 'the strips\' counts as the frame says them, and what stalled in the daemon\'s word');
    assert.match(x, / Needs you\s/, 'the first lane, in the agents\' words');
    assert.ok(!/waiting/i.test(x), 'no "waiting" anywhere on the screen');
    assert.match(x, /box-a: last known 3 min ago/);
    assert.match(x, /old-one/, 'the stale host\'s row is still listed');
    assert.match(x, /Fix the parser\s+demo · fakehost/, 'title, then folder · host');
  });

  test('a session another surface opened is offered in the status line; Ctrl-O jumps there and tells the daemon', async () => {
    daemon.emit('focus', { id: 's-work', host: 'local', name: 'Fix the parser', source: 'mac', at: new Date().toISOString() });
    await until((y) => y.includes('Opened in mac: Fix the parser') && y.includes('Ctrl-O jumps'), 'the hint');
    // Its own focus is ignored: the TUI never offers itself a jump.
    tmux.keys('t', 'C-o');
    await until((y) => y.includes('▸ demo-work') || y.includes('▸ Fix the parser'), 'the session opened');
    const set = await waitFor(() => daemon.callsOf('focus.set').at(-1), { what: 'focus.set' });
    assert.deepEqual([set.args.id, set.args.source], ['s-work', 'tui']);
    assert.ok(!tmux.capture('t').includes('Opened in mac'), 'the hint is gone once taken');
    tmux.keys('t', 'Escape');
  });

  test('/sweep: "requested", then "accepted by the manager" from the events; never "is sweeping"', async () => {
    tmux.keys('t', '1');
    await until((y) => y.includes('thread main'), 'the manager');
    tmux.keys('t', 'i'); tmux.type('t', '/sweep'); tmux.keys('t', 'Enter');
    const x = await until((y) => /Sweep accepted by the manager/.test(y), 'the sweep accepted');
    assert.match(x, /Sweep requested on fakehost \(sw-\d+\)/);
    assert.ok(!x.includes('is sweeping'));
    assert.equal((x.match(/Sweep requested/g) ?? []).length, 1, 'requested once, though the answer and the event both say it');
  });

  test('a manager host that stops answering: the conversation stays, the rule says so, and the composer still takes text', async () => {
    tmux.type('t', 'who is waiting?'); tmux.keys('t', 'Enter');
    await until((y) => y.includes('Two sessions are waiting on you'), 'a reply to keep on screen');
    daemon.world.manager = { reachable: false, lastSeenAt: new Date().toISOString() };
    daemon.emit('board', { generatedAt: new Date().toISOString(), hosts: daemon.world.hosts, strips: [], totals: {}, attention: daemon.world.attention, manager: { up: true, host: 'fakehost', reachable: false } });
    const x = await until((y) => y.includes('Manager host fakehost unreachable, retrying'), 'the unreachable state');
    assert.ok(x.includes('Two sessions are waiting on you'), 'the transcript is still on screen');
    tmux.type('t', 'typing anyway');
    await until((y) => y.includes('typing anyway'), 'the composer works');
  });
});
