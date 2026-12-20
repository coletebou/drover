// End to end, the one-session TUI (docs/specs/2026-12-20-one-session.md): the real `drover tui` in a private tmux
// server against the fake daemon's full world (an approval, a question, a working session with a tool, a background
// job, an error, an agent window with no engine, a remote session), at 160x45 (sidebar, main, details), 100x30
// (sidebar and main; details as an overlay) and 50x30 (the phone), and against a daemon from before activity. Keys go in
// with send-keys (a pause after Esc, so it is never read as Alt with the next key), assertions read capture-pane and
// the calls the daemon received.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeDaemon, HASH } from '../tui/test-support/fake-daemon.js';
import { hasTmux, scratch, testEnv, server, waitFor } from '../tui/test-support/tmux-harness.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drover');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const lastArgs = (d, op) => d.callsOf(op).at(-1)?.args ?? null;
/** The bottom row of a capture (capture-pane ends with a newline). */
const bottom = (screen) => screen.replace(/\n+$/, '').split('\n').at(-1);

function start({ cols, rows, mode = 'new', full = true }) {
  const ctx = {};
  before(async () => {
    ctx.s = scratch();
    ctx.daemon = await startFakeDaemon({ mode, full });
    ctx.daemon.writeState(ctx.s.p('state'));
    ctx.tmux = server(`drover-tui-one-${process.pid}-${cols}-${mode}`, testEnv(ctx.s));
    const r = ctx.tmux.run(['-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', String(cols), '-y', String(rows), process.execPath, BIN, 'tui']);
    assert.equal(r.status, 0, r.stderr);
    ctx.screen = () => ctx.tmux.capture('t');
    ctx.until = (pred, what, timeout = 10_000) => waitFor(() => { const x = ctx.screen(); return pred(x) ? x : null; }, { timeout, what: `${what}\n--- screen ---\n${ctx.screen()}` });
    /** Keys one at a time, a beat apart (an Esc followed at once by [ would read as a CSI sequence). */
    ctx.keys = async (...ks) => { for (const k of ks) { ctx.tmux.keys('t', k); await pause(k === 'Escape' ? 90 : 40); } };
    ctx.type = (t) => ctx.tmux.type('t', t);
    /** Open a session by the go-to dialog (C-x g), the same from any mode. */
    ctx.open = async (words, ready) => { await ctx.keys('C-x', 'g'); await ctx.until((x) => /go to|switch/.test(x), 'the go-to dialog'); ctx.type(words); await pause(120); await ctx.keys('Enter'); return ctx.until(ready, `the session ${words}`); };
  });
  after(async () => { ctx.tmux?.kill(); await ctx.daemon?.close(); ctx.s?.rm(); });
  return ctx;
}

describe('one session at 160x45: sidebar, main, details', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const c = start({ cols: 160, rows: 45 });

  test('the frame: the sidebar by host with rolled-up glyphs and counts, the attention list, the mode bar, the details panel', async () => {
    const s = await c.until((x) => x.includes('thread main') && x.includes('remote-readme'), 'the first frame with the board');
    const lines = s.split('\n');
    assert.match(lines[0], /^ drover\s+2 waiting│/, 'the header: the attention number');
    assert.match(s, /▾ ◉ fakehost\s+2│/, 'this machine: rolled up to needs-you, 2 need you');
    assert.match(s, /▾ ● box-a\s+│/, 'box-a: working');
    assert.match(s, /◉ demo-build\s+c \d+[sm]│/); assert.match(s, /✗ demo-docs/); assert.match(s, /· cursor-pane\s+\$/);
    const att = lines.findIndex((l) => /^─ attention ─+ host │/.test(l));
    assert.ok(att > 0, 'the attention list under the tree');
    assert.deepEqual(lines.slice(att + 1, att + 6).map((l) => l.slice(1, 18).trim()), ['◉ demo-build', '◉ demo-fixtures', '✗ demo-docs', '● remote-readme', '● demo-work'], 'needs you (oldest first), the error, then working');
    assert.match(bottom(s), /^ {2}PROMPT  Enter send/, 'the mode bar: the badge, then the keys that work now');
    assert.match(bottom(s), /● fakehost ● box-a\s*$/, 'each host\'s connection');
    assert.match(s, /│ details\s*$/m, 'the details panel from 120 columns');
  });

  test('a request replaces the composer: the approval is answered with y by request id, and the panel goes', async () => {
    let s = await c.open('build', (x) => x.includes('△ Bash command · Bash'));
    assert.match(s, / REQUEST /, 'a waiting session takes the keys on its request');
    assert.match(s, /\[ allow \] {4}deny/);
    assert.ok(!s.includes('message demo-build'), 'no composer while it waits');
    await c.keys('y');
    const call = await waitFor(() => c.daemon.callsOf('sessions.answer').at(-1), { what: 'sessions.answer' });
    assert.deepEqual(call.args, { id: 's-build', request: 'rq_build_1', decision: 'allow' });
    s = await c.until((x) => !x.includes('△ Bash command') && x.includes('message demo-build') && x.includes('working'), 'the composer back, the session working');
    assert.match(s, / PROMPT /);
    assert.match(s, /allowed Bash · demo-build/, 'a toast says what was done');
  });

  test('one composer: Enter calls sessions.message {id, text}; the receipt and QUEUED; a slash command is typed by the daemon', async () => {
    c.type('run them again'); await c.keys('Enter');
    const call = await waitFor(() => c.daemon.callsOf('sessions.message').at(-1), { what: 'sessions.message' });
    assert.deepEqual(call.args, { id: 's-build', text: 'run them again' }, 'no mode, no target, no toggle: the daemon picks the transport');
    let s = await c.until((x) => /┃ run them again\s+QUEUED/.test(x) && x.includes('queued: it runs after the current turn'), 'the sent turn with its receipt');
    c.type('/comp');
    s = await c.until((x) => x.includes('/compact') && x.includes('Tab completes'), 'the slash popup above the composer');
    await c.keys('Tab');
    await c.until((x) => /┃ \/compact\s/.test(x), 'completed');
    await c.keys('Enter');
    await waitFor(() => lastArgs(c.daemon, 'sessions.message')?.text === '/compact', { what: 'the slash command sent' });
    assert.deepEqual(lastArgs(c.daemon, 'sessions.message'), { id: 's-build', text: '/compact' });
    s = await c.until((x) => x.includes('typed into the pane'), 'the receipt: the daemon typed it');
  });

  test('ctrl+c on an empty prompt while working stops the turn (sessions.interrupt)', async () => {
    await c.until((x) => /⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/.test(x) && x.includes('ctrl+c stop'), 'the spinner and ctrl+c stop under the composer');
    await c.keys('C-c');
    const call = await waitFor(() => c.daemon.callsOf('sessions.interrupt').at(-1), { what: 'sessions.interrupt' });
    assert.deepEqual(call.args, { id: 's-build' });
    await c.until((x) => !x.includes('ctrl+c stop') && /○ idle|Enter send/.test(x), 'stopped: idle');
  });

  test('the term tab: the live pane in colour, keys go straight to it, ctrl+] leaves', async () => {
    await c.keys('Escape', 't');
    let s = await c.until((x) => / TERM /.test(x) && x.includes('3 passing'), 'the pane');
    assert.ok(c.daemon.callsOf('tmux.captureMany').some((x) => x.args.escapes === true && x.args.targets[0] === 'work:@1.%1'), 'captured with its colours');
    assert.match(c.tmux.captureEscapes('t'), /\x1b\[[0-9;]*(32|38;5;\d+|38;2;13;188;121)[0-9;]*m✓/, 'the tick in green');
    c.type('ls'); await pause(120); await c.keys('Enter');
    await waitFor(() => c.daemon.callsOf('tmux.keys').some((x) => x.args.keys.join('') === 'Enter'), { what: 'tmux.keys Enter' });
    assert.deepEqual(c.daemon.callsOf('tmux.keys').map((x) => x.args.keys), [['l', 's'], ['Enter']], 'typed text batched, then the key by name');
    await c.keys('q');
    await waitFor(() => c.daemon.callsOf('tmux.keys').length === 3, { what: 'q goes to the pane too' });
    assert.ok(c.screen().includes(' TERM '), 'q did not quit: it is the pane\'s');
    await c.keys('C-]');
    s = await c.until((x) => / NAVIGATE /.test(x) && x.includes('i type in the pane'), 'ctrl+] leaves the terminal');
    await c.keys('t');
    await c.until((x) => x.includes('message demo-build') || x.includes('i to write'), 'back on chat');
  });

  test('a question: a digit answers it with the option\'s label', async () => {
    await c.open('fixtures', (x) => x.includes('? Which fixture set should the tests use?'));
    await c.keys('2');
    const call = await waitFor(() => c.daemon.callsOf('sessions.answer').find((x) => x.args.request === 'rq_ask_1'), { what: 'the question answered' });
    assert.deepEqual(call.args, { id: 's-ask', request: 'rq_ask_1', answers: { 'Which fixture set should the tests use?': 'full' } });
    await c.until((x) => !x.includes('? Which fixture set'), 'the question gone');
  });

  test('live: an activity event moves the sidebar at once; a request elsewhere and a finish elsewhere raise toasts', async () => {
    const at = new Date().toISOString();
    c.daemon.setActivity('local|s-work', { state: 'needs-you', since: at, source: 'hook', request: { id: 'rq_w', kind: 'approval', tool: 'Write', title: 'Write file', summary: 'notes.md', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] } });
    let s = await c.until((x) => /◉ demo-work/.test(x) && x.includes('demo-work · fakehost: asks to run Write: notes.md'), 'the sidebar glyph and the toast');
    c.daemon.setActivity('local|s-work', { state: 'working', since: new Date().toISOString(), source: 'hook' });
    await c.until((x) => /● demo-work/.test(x), 'working again');
    c.daemon.setActivity('local|s-work', { state: 'idle', since: new Date().toISOString(), source: 'hook' });
    s = await c.until((x) => /✓ demo-work/.test(x) && x.includes('demo-work finished · fakehost'), 'done (this client\'s own) and the toast');
    assert.ok(/─ attention ─[\s\S]*✓ demo-work/.test(s), 'done is in the attention list');
  });

  test('the leader: C-x b collapses the sidebar to glyphs and back; v groups by project; ? is the key tables', async () => {
    await c.keys('Escape', 'C-x', 'b');
    let s = await c.until((x) => /^ » │/.test(x.split('\n')[0]), 'the sidebar as a strip of glyphs');
    await c.keys('C-x', 'b');
    s = await c.until((x) => /^ drover/.test(x.split('\n')[0]), 'and back');
    await c.keys('Escape', 'v');
    s = await c.until((x) => /▾ \S demo\s/.test(x) && /▾ \S web-demo/.test(x) && x.includes('project'), 'grouped by the folder of each cwd');
    await c.keys('v');
    await c.until((x) => /▾ \S fakehost/.test(x), 'by host again');
    await c.keys('?');
    s = await c.until((x) => x.includes('Keys') && x.includes('Session: chat'), 'help, on the session\'s keys');
    assert.match(s, /\[ \]\s+the previous \/ next message or tool call/);
    await c.keys('Escape');
  });

  test('an agent window with no engine opens on its terminal; what is sent is typed into its pane (sessions.message by window)', async () => {
    await c.open('cursor-pane', (x) => x.includes('▸ cursor-pane') && x.includes('3 passing'));
    await c.keys('t');
    let s = await c.until((x) => x.includes('This window runs no agent Drover knows'), 'its chat says what a send does');
    await c.keys('i'); c.type('hello there'); await c.keys('Enter');
    await waitFor(() => lastArgs(c.daemon, 'sessions.message')?.id === 'work:5', { what: 'the send by window' });
    assert.deepEqual(lastArgs(c.daemon, 'sessions.message'), { id: 'work:5', text: 'hello there' });
    s = await c.until((x) => x.includes('typed into the pane'), 'the receipt');
  });

  test('a refusal other than a request says why, keeps the text, and ctrl+f sends it with force', async () => {
    c.daemon.world.inputHeld = 'a half-typed line';
    await c.open('work', (x) => x.includes('▸ demo-work'));
    c.type('/clear'); await pause(100); await c.keys('Enter');
    let s = await c.until((x) => x.includes('input box holds text that was not sent') && x.includes('C-f'), 'the reason and the way through');
    assert.match(s, /┃ \/clear/, 'the text is back in the composer');
    await c.keys('C-f');
    await waitFor(() => lastArgs(c.daemon, 'sessions.message')?.force === true, { what: 'the forced send' });
    assert.deepEqual(lastArgs(c.daemon, 'sessions.message'), { id: 's-work', text: '/clear', force: true });
    delete c.daemon.world.inputHeld;
  });
});

describe('one session at 100x30: sidebar and main; details as an overlay; an info tab', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const c = start({ cols: 100, rows: 30 });

  test('no details panel; the session has an info tab; C-x d draws the details over the main pane', async () => {
    let s = await c.until((x) => x.includes('thread main') && x.includes('remote-readme'), 'the first frame');
    assert.ok(!s.includes('│ details'), 'no details panel under 120 columns');
    assert.match(s.split('\n')[0], /1 Manager 2 Agents 3 Prompts 4 Work 5 Fleet 6 Find 7 Settings\s+live$/, 'every tab fits beside the sidebar');
    s = await c.open('work', (x) => / chat {3}term {3}info /.test(x));
    await c.keys('C-x', 'd');
    s = await c.until((x) => x.includes('╭ details ── Esc or C-x d closes') && /tool\s+Bash npm test/.test(x), 'the details overlay');
    await c.keys('Escape');
    s = await c.until((x) => !x.includes('╭ details'), 'Esc closes it');
    await c.keys('Escape', 'I');
    s = await c.until((x) => x.includes('▼ Activity') && /source\s+hook/.test(x), 'the info tab');
  });
});

describe('one session at 50x30: the phone', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const c = start({ cols: 50, rows: 30 });

  test('a two-row header, ASCII glyphs, the switcher full screen, a request answered from the button bar with Tab and Enter', async () => {
    let s = await c.until((x) => x.includes('| switch') && x.includes('2 need you'), 'the phone header');
    const lines = s.split('\n');
    assert.match(lines[1], /^ ! 2 need you - 1 error - 2 working\s+\|\s+!\s*$/, 'the attention summary, ASCII');
    assert.ok(!s.includes('│ details') && !/^ drover/.test(lines[0]), 'no sidebar, no details');
    await c.keys('BTab', 'Enter');
    s = await c.until((x) => x.includes('switch') && x.includes('! demo-build') && x.includes('attention'), 'the switcher');
    c.type('build'); await pause(120); await c.keys('Enter');
    s = await c.until((x) => x.includes('^ Bash command · Bash') && x.includes('[ allow ]'), 'the request on the phone');
    assert.match(s, /! demo-build - fakehost\s+\d+\/\d+ \| switch/, 'the header names the session and where it is in the list');
    assert.match(bottom(s), /REQUEST\s+ y allow\s+ n deny/, 'the button bar: the mode bar\'s hints as buttons');
    await c.keys('Tab', 'Enter');
    const call = await waitFor(() => c.daemon.callsOf('sessions.answer').at(-1), { what: 'answered from the button bar' });
    assert.deepEqual(call.args, { id: 's-build', request: 'rq_build_1', decision: 'allow' });
  });
});

describe('one session against a daemon from before activity', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const c = start({ cols: 160, rows: 45, mode: 'old', full: false });

  test('state from lanes; a screen dialog in the same panel, answered with its keys and hash (tmux.answer); Stop falls back to Esc', async () => {
    let s = await c.until((x) => x.includes('thread main') && x.includes('demo-work'), 'the first frame');
    assert.match(s, /◉ demo-build/, 'needs-you from the waiting lane');
    s = await c.open('build', (x) => x.includes('△ Do you want to proceed?'));
    assert.match(s, /❯ 1 Yes/);
    await c.keys('2');
    const call = await waitFor(() => c.daemon.callsOf('tmux.answer').at(-1), { what: 'tmux.answer' });
    assert.deepEqual(call.args, { target: 'work:1', key: '2', expect: HASH }, 'the screen hash the panel showed');
    s = await c.open('work', (x) => x.includes('▸ demo-work') && x.includes('ctrl+c stop'));
    await c.keys('C-c');
    const esc = await waitFor(() => c.daemon.callsOf('tmux.keys').at(-1), { what: 'Escape into the pane' });
    assert.deepEqual(esc.args, { target: 'work:@2.%2', keys: ['Escape'] });
    assert.equal(c.daemon.callsOf('sessions.interrupt').length, 1, 'sessions.interrupt was tried once');
    await c.until((x) => x.includes('sent Esc to the pane'), 'it says how it stopped (the toast wraps its reason)');
  });
});
