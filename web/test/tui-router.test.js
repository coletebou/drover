// The key router, herdr style: an agent opens on its live terminal and every key goes to the pane (Esc included), the
// prefix (ctrl+x) is the way to the frame (j/k and digits switch agents, z zooms, c the chat, ctrl+x twice sends one),
// ctrl+] leaves the terminal for NAVIGATE, a request from the hook sits as a bar over the terminal and is answered by id,
// a dialog read only from the screen is answered by typing in the terminal, and Enter on a sidebar row jumps to the
// agent's real tmux window when it can (else opens its mirror). Pure: a fake client, no tmux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../tui/app.js';
import { stripKey } from '../tui/board.js';

const key = (id) => ({ name: id, id, ch: id.length === 1 ? id : undefined, ctrl: false, alt: false, shift: false });
const ctrl = (c) => ({ name: c, id: `C-${c}`, ctrl: true, alt: false, shift: false });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (id, name, extra = {}) => ({ key: `local|${id}`, id, sessionId: id, name, host: 'local', engine: 'claude', kind: 'session', lane: 'work', tmux: `work:@${id.length}`, since: '2026-12-20T06:00:00Z', ...extra });

function fakeApp({ cols = 160, rows = 45, env = {}, strips = [] } = {}) {
  const calls = [];
  const term = { active: true, mouse: true, writes: [], size: () => ({ cols, rows }), write(s) { this.writes.push(s); }, stop() {}, setMouse() {} };
  const results = {
    'tmux.captureMany': { captures: [{ ok: true, text: '$ ls\nREADME.md\n$ \n\n' }] },
    'sessions.get': null,
    'sessions.answer': { ok: true, via: 'hook' },
  };
  // Any other op (the board's included) answers the same strips, so a board read during an await changes nothing.
  const client = { base: { host: '127.0.0.1:7337' }, calls, call: async (op, args) => { calls.push([op, args]); return op in results ? results[op] : { strips, hosts: [], totals: {} }; }, stream: () => ({ close() {} }), close() {}, follow: async () => true };
  const app = new App({ client, term, env: { TERM: 'xterm-256color', ...env }, stateDir: '/nonexistent-drover-test' });
  app.start();
  app.board.strips = strips; app.board.loading = false;
  const stop = () => { clearInterval(app.boardTimer); clearTimeout(app.boardSoon); app.stream?.close(); app.overlay?.hide(); for (const v of app.views.values()) v.hide?.(); };
  const of = (op) => calls.filter(([o]) => o === op).map(([, a]) => a);
  return { app, calls, of, term, stop };
}

test('an agent with a pane opens on its terminal in TERM; typing, Esc and ctrl+c go to the pane; ctrl+] leaves', async () => {
  const A = strip('s-a', 'alpha');
  const { app, of, stop } = fakeApp({ strips: [A] });
  try {
    app.openStrip(A); app.draw();
    const v = app.overlay;
    assert.equal(v.tab, 'term', 'the terminal is the main view');
    assert.equal(v.mode, 'term');
    assert.equal(v.tabs()[0], 'term', 'its tab comes first');
    app.key(key('l')); app.key(key('s'));
    await sleep(60);
    assert.deepEqual(of('tmux.keys').at(-1), { target: A.tmux, keys: ['l', 's'] }, 'typed letters batched into one tmux.keys');
    app.key(key('escape'));
    await sleep(10);
    assert.deepEqual(of('tmux.keys').at(-1).keys, ['Escape'], 'Esc is the pane\'s, not the TUI\'s');
    app.key(ctrl('c'));
    await sleep(10);
    assert.deepEqual(of('tmux.keys').at(-1).keys, ['C-c']);
    app.key({ name: 'paste', id: 'paste', text: 'two\nlines' });
    await sleep(10);
    assert.deepEqual(of('tmux.send').at(-1), { target: A.tmux, text: 'two\nlines', enter: false, force: true }, 'a paste is one bracketed paste');
    app.key(ctrl(']'));
    assert.equal(v.mode, 'navigate', 'ctrl+] leaves the terminal');
    assert.equal(v.termMs(), 1000, 'once a second while the keys are elsewhere');
    v.mode = 'term';
    assert.equal(v.termMs(), 250, 'four times a second while it has the keys');
    app.focus = 'sidebar';
    assert.equal(v.termMs(), 1000, 'the sidebar has the keys: once a second');
  } finally { stop(); }
});

test('the prefix: j/k and digits switch agents in sidebar order, z zooms, c the chat, ctrl+x twice sends one, Esc cancels', async () => {
  const A = strip('s-a', 'alpha'); const B = strip('s-bb', 'beta'); const C = strip('s-ccc', 'gamma');
  const { app, of, stop } = fakeApp({ strips: [C, A, B] });
  try {
    app.draw();
    const order = app.agentOrder().map((s) => s.key);
    assert.deepEqual(order, [A.key, B.key, C.key], 'the sidebar\'s order: by title in the host group');
    app.key(ctrl('x'));
    assert.ok(app.leader, 'ctrl+x arms the prefix');
    app.key(key('j'));
    assert.equal(app.openKey(), A.key, 'nothing open: j opens the first agent');
    app.key(ctrl('x')); app.key(key('j'));
    assert.equal(app.openKey(), B.key);
    app.key(ctrl('x')); app.key(key('k')); app.key(ctrl('x')); app.key(key('k'));
    assert.equal(app.openKey(), C.key, 'k wraps around');
    app.key(ctrl('x')); app.key(key('2'));
    assert.equal(app.openKey(), B.key, 'a digit: the Nth agent');
    app.draw();
    assert.ok(app.L.sidebar, 'a sidebar at 160 columns');
    app.key(ctrl('x')); app.key(key('z')); app.draw();
    assert.equal(app.L.sidebar, null, 'zoomed: the terminal alone');
    assert.equal(app.L.main.w, 160);
    app.key(ctrl('x')); app.key(key('z')); app.draw();
    assert.ok(app.L.sidebar, 'and back');
    const v = app.overlay;
    app.key(ctrl('x')); app.key(key('c'));
    assert.equal(v.tab, 'chat'); assert.equal(v.mode, 'prompt', 'the chat opens on its composer');
    app.key(ctrl('x')); app.key(key('c'));
    assert.equal(v.tab, 'term'); assert.equal(v.mode, 'term', 'and back to the terminal');
    app.key(ctrl('x')); app.key(ctrl('x'));
    await sleep(10);
    assert.deepEqual(of('tmux.keys').at(-1).keys, ['C-x'], 'the prefix twice sends it to the pane');
    const before = of('tmux.keys').length;
    app.key(ctrl('x')); app.key(key('escape'));
    await sleep(10);
    assert.equal(of('tmux.keys').length, before, 'prefix then Esc: cancelled, nothing sent');
    assert.equal(v.mode, 'term');
    app.key(ctrl('x')); app.key(key('w'));
    assert.equal(app.focus, 'sidebar', 'w: the sidebar takes the keys');
    app.key(key('j'));
    assert.equal(app.sbCursor, C.key, 'bare letters move in the sidebar');
  } finally { stop(); }
});

test('a request from the hook sits over the terminal and takes y; a screen dialog with no request is typed in the terminal', async () => {
  const A = strip('s-a', 'alpha', { activity: { state: 'needs-you', since: '2026-12-20T06:00:00Z', request: { id: 'rq_1', kind: 'approval', tool: 'Bash', summary: 'npm test', detail: 'npm test' } } });
  const D = strip('s-d', 'delta', { lane: 'wait', answer: 'keys', hash: 'h-1', keys: ['1', '2', 'Escape'], dialog: { question: 'Trust this folder?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'No' }] } });
  const { app, of, stop } = fakeApp({ strips: [A, D] });
  try {
    app.openStrip(A); app.draw();
    const v = app.overlay;
    assert.equal(v.tab, 'term');
    assert.equal(v.mode, 'request', 'the request takes the keys');
    assert.ok(v.layout.panelY != null, 'drawn as a bar over the bottom of the terminal');
    app.key(key('y'));
    await sleep(10);
    assert.deepEqual(of('sessions.answer').at(-1), { id: 's-a', request: 'rq_1', decision: 'allow' }, 'answered by request id');

    app.openStrip(D); app.draw();
    const w = app.overlay;
    assert.equal(w.tab, 'term');
    assert.equal(w.mode, 'term', 'a dialog read from the screen does not take the keys on the terminal');
    assert.equal(w.layout.panelY, null, 'no bar: the dialog is right there in the pane');
    app.key(key('1'));
    await sleep(60);
    assert.deepEqual(of('tmux.keys').at(-1), { target: D.tmux, keys: ['1'] }, 'typed into the pane');
    assert.equal(of('tmux.answer').length, 0);
  } finally { stop(); }
});

test('Enter on a sidebar row: outside tmux (or for another host) it opens the agent\'s terminal here and says why', async () => {
  const A = strip('s-a', 'alpha'); const R = strip('s-r', 'remote', { key: 'box-a|s-r', host: 'box-a' });
  const { app, stop } = fakeApp({ strips: [A, R] });
  try {
    app.draw();
    app.focus = 'sidebar'; app.sbCursor = A.key;
    app.key(key('enter'));
    assert.equal(app.openKey(), A.key, 'not inside tmux: the mirror');
    assert.match(app.toastMsg?.text ?? '', /not inside tmux/);
    app.focus = 'sidebar'; app.sbCursor = R.key;
    app.key(key('enter'));
    assert.equal(app.openKey(), stripKey(R));
    assert.equal(app.overlay.tab, 'term', 'a remote agent: its mirror, on the terminal');
  } finally { stop(); }
});

test('a finished turn and a new request ring the terminal bell (once), unless DROVER_TUI_BELL=0', () => {
  for (const [env, want] of [[{}, 2], [{ DROVER_TUI_BELL: '0' }, 0]]) {
    const A = strip('s-a', 'alpha', { activity: { state: 'working', since: '2026-12-20T06:00:00Z' } });
    const { app, term, stop } = fakeApp({ strips: [A], env });
    try {
      app.caps.activity = true;
      app.draw();
      app.applyActivity({ host: 'local', id: 's-a', activity: { state: 'needs-you', since: '2026-12-20T06:01:00Z', request: { id: 'rq_2', kind: 'approval', tool: 'Edit', summary: 'a.js' } } });
      app.applyActivity({ host: 'local', id: 's-a', activity: { state: 'working', since: '2026-12-20T06:02:00Z' } });
      // The wire says idle when a turn ends; done is this client's (working, then idle, while it looked elsewhere).
      app.applyActivity({ host: 'local', id: 's-a', activity: { state: 'idle', since: '2026-12-20T06:03:00Z' } });
      assert.equal(term.writes.filter((w) => w === '\x07').length, want, JSON.stringify(env));
    } finally { stop(); }
  }
});
