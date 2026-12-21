// The browser's side of the one agent model (ui/agent-view.js, ui/send-message.js, answer-model.js pressKey): one state
// word for any row a view draws, the words for what a send did, what a refused send offers, and the fallbacks for a
// daemon from before agents.*. Pure: a fake ctx stands in for the daemon. Synthetic hosts and ids only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentState, stateView, drawerState, refusalAnswerModel, screenAgentState, STATE_TONE, STRIP_TONE } from '../ui/agent-view.js';
import { sendToAgent, sendMessage, receiptFor, sendToast, refusalView, recipientOf } from '../ui/send-message.js';
import { pressKey } from '../ui/answer-model.js';
import { paletteIndex } from '../ui/palette.js';
import { STATES } from '../ui/agents.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');

test('every state has a tone and a strip edge; blocked and working keep the wait and work lane colours', () => {
  for (const s of STATES) { assert.ok(STATE_TONE[s], s); assert.ok(STRIP_TONE[s], s); }
  assert.deepEqual([STATE_TONE.blocked, STATE_TONE.working, STATE_TONE.done, STATE_TONE.error, STATE_TONE.idle, STATE_TONE.ended], ['wait', 'work', 'done', 'error', 'muted', 'muted']);
  assert.deepEqual([STRIP_TONE.blocked, STRIP_TONE.working, STRIP_TONE.done, STRIP_TONE.error, STRIP_TONE.idle], ['amber', 'steel', 'moss', 'brick', 'muted']);
});

test('stateView is a glyph and a word for every state, never colour alone; an unknown word is unknown', () => {
  assert.deepEqual(stateView('blocked', { why: 'a dialog is on its screen', source: 'screen' }), { state: 'blocked', label: 'needs you', glyph: '◉', tone: 'wait', title: 'a dialog is on its screen; decided by its screen' });
  assert.deepEqual(stateView('error'), { state: 'error', label: 'failed', glyph: '✗', tone: 'error' });
  assert.equal(stateView('busy').state, 'unknown');
  const glyphs = new Set(STATES.map((s) => stateView(s).glyph));
  assert.equal(glyphs.size, STATES.length, 'each state differs in shape');
});

test('agentState: a row that carries its state keeps it, whatever its lane or status says', () => {
  assert.equal(agentState({ state: 'done', lane: 'idle', status: 'idle' }), 'done');
  assert.equal(agentState({ state: 'error', lane: 'idle' }), 'error');
  // The board's strip, when the view has one, outranks the row the view read itself.
  assert.equal(agentState({ status: 'idle' }, { strip: { state: 'blocked', lane: 'wait' } }), 'blocked');
});

test('agentState: a strip from a daemon from before states says it by its lane, and how a background run ended', () => {
  assert.equal(agentState({ lane: 'wait', status: 'idle' }), 'blocked');
  assert.equal(agentState({ lane: 'work', status: 'busy' }), 'working');
  assert.equal(agentState({ lane: 'idle', status: 'idle' }), 'idle');
  assert.deepEqual(['done', 'failed', 'dead', 'stopped', 'blocked'].map((status) => agentState({ lane: 'idle', status })), ['done', 'error', 'ended', 'ended', 'ended']);
  assert.equal(agentState({ lane: 'work', status: 'failed' }), 'working', 'the lane says it still runs');
});

test('agentState: a sessions.list row and a tmux.windows row read with the shared rules', () => {
  assert.equal(agentState({ id: 's1', live: true, status: 'busy' }), 'working');
  assert.equal(agentState({ id: 's1', live: true, status: 'idle' }), 'idle');
  assert.equal(agentState({ id: 'bot', live: true, engine: 'grok', status: 'waiting' }), 'blocked', 'a bot that says it waits on its owner');
  assert.equal(agentState({ id: 's1', live: false, status: 'transcript' }), 'ended');
  assert.equal(agentState({ id: 's1', live: true, engine: 'claude', status: 'waiting', waitingFor: 'permission prompt' }), 'blocked', 'a Claude Code session whose record says what it waits for');
  assert.equal(agentState({ id: 's1', live: true, status: 'idle', pendingAsk: { question: 'Which one?' } }), 'blocked');
  // A window: its agent's status, then its screen.
  assert.equal(agentState({ target: 'work:1', agent: { engine: 'claude', status: 'idle' }, screen: { state: 'dialog' } }), 'blocked');
  assert.equal(agentState({ target: 'work:2', agent: { engine: 'codex', status: 'active' }, screen: { state: 'idle' } }), 'working');
  assert.equal(agentState({ target: 'work:3', cmd: 'zsh', screen: { state: 'idle' } }), 'idle', 'a plain shell at its prompt');
  assert.equal(agentState({ target: 'work:4', cmd: 'zsh', screen: { state: 'busy', inferred: true } }), 'unknown', 'an inferred screen was not read');
  assert.equal(agentState({ target: 'work:5', agent: { engine: 'claude' }, aiState: 'waiting-on-input' }), 'blocked', 'what its tooling reports, its screen not read');
  assert.equal(agentState({ target: 'work:5', agent: { engine: 'claude' }, screen: { state: 'idle' }, aiState: 'waiting-on-input' }), 'idle', 'a reported block whose screen shows no dialog was answered');
  assert.equal(agentState(null), 'unknown');
});

test('drawerState: the strip first, else the session record, the window and what the drawer read of the pane', () => {
  assert.equal(drawerState({ strip: { state: 'done' }, session: { status: 'busy' } }), 'done');
  assert.equal(drawerState({}), null, 'nothing known yet');
  assert.equal(drawerState({ session: { status: 'busy' } }), 'working');
  assert.equal(drawerState({ session: { status: 'idle' }, screen: 'dialog' }), 'blocked', 'its own read found a dialog');
  assert.equal(drawerState({ window: { agent: { status: 'idle' }, screen: { state: 'busy' } } }), 'working', 'a screen that shows a turn running');
  assert.equal(drawerState({ window: { agent: { status: 'idle' }, screen: { state: 'busy' } }, screen: 'idle' }), 'idle', "the drawer's own read is the newer screen");
  assert.equal(drawerState({ window: { screen: { state: 'busy' } } }), 'working');
  assert.equal(drawerState({ session: { live: false, status: 'idle' } }), 'ended');
  assert.deepEqual(['dialog', 'busy', 'idle', 'unknown', undefined].map(screenAgentState), ['blocked', 'working', 'idle', 'unknown', 'unknown']);
});

// A refusal as agents.send gives it now: words sent to the terminal by name while a dialog is up (a message with no via
// waits in the inbox instead: `waiting` below).
const refusal = {
  ok: false, refused: true, blocked: true, via: 'pane', channels: ['inbox', 'pane'], reason: 'a dialog is on its screen: answer that first (or send anyway: Enter would answer the dialog; or send it through its inbox, read once the dialog is answered)',
  agent: { id: 's1', name: 'api', host: 'devbox', engine: 'claude', state: 'blocked' },
  ask: { kind: 'permission', label: 'asks permission', text: 'Run npm test?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] },
  answer: 'keys', keys: ['1', '2', 'Enter', 'Escape'], hash: 'h-1', dialog: { question: 'Run npm test?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'No' }] },
};
// A message delivered to the same blocked agent: it waits in the inbox, and the result carries what it asks.
const { refused: _r, reason: _why, channels: _c, ...asks } = refusal;
const waiting = { ...asks, ok: true, via: 'inbox', queued: true, hint: 'it reads this once its dialog is answered: answer it with agents.answer' };

test('refusalAnswerModel: a refused send becomes the answer card for the dialog it names, pressed where the agent is', () => {
  const m = refusalAnswerModel(refusal, { kind: 'session', id: 's1', tmux: 'work:1', host: 'devbox', sessionId: 's1' });
  assert.equal(m.mode, 'keys');
  assert.equal(m.question, 'Run npm test?');
  assert.deepEqual(m.buttons.map((b) => b.key), ['1', '2', 'Enter', 'Escape']);
  assert.deepEqual([m.hash, m.id, m.target, m.host], ['h-1', 's1', 'work:1', 'devbox']);
  // Answered in words: the composer answers it.
  assert.deepEqual(refusalAnswerModel({ refused: true, blocked: true, answer: 'reply', ask: { text: 'Which branch?' } }, { kind: 'session', id: 's2' }), { mode: 'reply', question: 'Which branch?' });
  // Only the ask's words and no keys: the card is drawn from the ask as a dialog.
  assert.equal(refusalAnswerModel({ refused: true, blocked: true, answer: 'keys', ask: { text: 'Allow?', options: [] } }, {}).question, 'Allow?');
  assert.equal(refusalAnswerModel({ refused: true, reason: 'this agent has no terminal' }, {}), null, 'not a dialog');
  assert.equal(refusalAnswerModel({ ok: true }, {}), null);
  assert.equal(refusalAnswerModel({ ok: true, via: 'inbox', queued: true }, {}), null, 'queued mid-turn: nothing to answer');
  // Delivered to wait behind the dialog: the same card, so the owner can answer what holds it up.
  const w = refusalAnswerModel(waiting, { kind: 'session', id: 's1', tmux: 'work:1', host: 'devbox', sessionId: 's1' });
  assert.deepEqual([w.mode, w.question, w.buttons.map((b) => b.key), w.hash], ['keys', 'Run npm test?', ['1', '2', 'Enter', 'Escape'], 'h-1']);
});

test('refusalView: a dialog offers queue (inbox) and type (terminal) as explicit resends; a command is never queued', () => {
  const v = refusalView(refusal, { channels: ['inbox', 'pane'] });
  assert.equal(v.reason, refusal.reason);
  assert.deepEqual(v.actions.map((a) => [a.label, a.args]), [['Queue it anyway', { queue: true }], ['Type it anyway', { force: true, via: 'pane' }]]);
  assert.deepEqual(refusalView(refusal).actions.map((a) => a.id), ['queue', 'type'], "the refusal's own channels say it has an inbox");
  assert.equal(refusalView(waiting), null, 'delivered to wait in the inbox: nothing to resend');
  assert.deepEqual(refusalView({ ...refusal, channels: ['pane'] }, { channels: ['pane'] }).actions.map((a) => a.id), ['type'], 'no inbox: nothing to queue in');
  assert.deepEqual(refusalView({ ...refusal, via: 'pane', command: '/compact' }, { channels: ['inbox', 'pane'] }).actions.map((a) => a.id), ['type'], 'a queued /command would arrive as words');
  assert.deepEqual(refusalView({ ok: false, refused: true, reason: 'this agent has no terminal (it runs without a tmux pane)' }, { channels: ['inbox'] }).actions, [], 'not a dialog: nothing to resend past');
  assert.equal(refusalView({ ok: true, via: 'inbox' }), null);
});

test('receiptFor: one quiet line for each way a send goes through', () => {
  assert.equal(receiptFor({ ok: true, via: 'inbox' }), 'sent · inbox');
  assert.equal(receiptFor({ ok: true, via: 'pane' }), 'sent · terminal');
  assert.equal(receiptFor({ ok: true, via: 'inbox', queued: true }), 'queued: it reads it at its next step');
  assert.equal(receiptFor({ ok: true, via: 'pane', queued: true }), 'queued: it reads it at its next step');
  assert.equal(receiptFor({ ok: true, via: 'pane', command: '/compact' }), 'ran /compact in its terminal');
  assert.equal(receiptFor({ ok: true, via: 'inbox', command: '/compact', note: '...' }), 'sent · inbox: /compact went as plain words, not as a command');
  assert.equal(receiptFor({ ok: true, via: 'pane', fallback: { from: 'inbox', why: 'no messaging socket' } }), 'sent · terminal, because its inbox failed: no messaging socket');
  assert.equal(receiptFor({ ok: false, queued: true, why: 'host is offline' }), 'queued: host is offline');
  assert.equal(receiptFor({ ok: true, via: 'inbox', routedTo: { host: 'box-a', id: 's1' } }), 'sent · inbox (on box-a)');
  assert.equal(receiptFor({ ok: true, via: 'socket', legacy: 'old' }), 'sent · inbox', "an old daemon's transport word is still the inbox");
  assert.equal(receiptFor(refusal), null);
  assert.equal(receiptFor(waiting), 'queued: it reads it after its question is answered', 'blocked: not "at its next step"');
  assert.equal(receiptFor({ ...waiting, routedTo: { host: 'box-a' } }), 'queued: it reads it after its question is answered (on box-a)');
});

test('sendToast and recipientOf: the words the palette, the waiting window and notification replies toast', () => {
  assert.equal(recipientOf({ resolvedTo: { name: 'successor' }, agent: { name: 'api' } }, 'x'), 'successor');
  assert.equal(recipientOf({ agent: { name: 'api' } }, 'x'), 'api');
  assert.equal(recipientOf({}, 'x'), 'x');
  assert.deepEqual(sendToast({ ok: true, via: 'inbox' }, 'api'), ['Delivered to api via inbox', 'ok']);
  assert.deepEqual(sendToast({ ok: true, via: 'pane' }, 'api'), ["Typed into api's terminal", 'ok']);
  assert.deepEqual(sendToast({ ok: true, via: 'pane', command: '/compact' }, 'api'), ["Ran /compact in api's terminal", 'ok']);
  assert.deepEqual(sendToast({ ok: true, via: 'inbox', queued: true }, 'api'), ['Queued for api: it reads it at its next step', 'info']);
  assert.deepEqual(sendToast({ ok: true, via: 'bot inbox', queued: true }, 'bot'), ['Queued for bot via bot inbox', 'info']);
  assert.deepEqual(sendToast({ ok: true, via: 'inbox', queued: true, queuedBehindTurn: true }, 'api'), ['Queued for api after the current turn', 'info']);
  assert.equal(sendToast({ ok: true, via: 'pane', fallback: { why: 'no messaging socket' } }, 'api')[1], 'warning');
  assert.deepEqual(sendToast(waiting, 'api'), ['Queued for api: it is waiting on a question and reads it after that is answered (Run npm test?)', 'warning', 10_000]);
});

/** A fake daemon: answers by op, and an op it does not know as the old daemons do. */
function fakeCtx(ops) {
  const calls = []; const toasts = []; const opened = [];
  const ctx = {
    calls, toasts, opened,
    callQuiet: async (op, args, opts) => { calls.push({ op, args, host: opts?.host }); if (!(op in ops)) throw new Error(`unknown op ${op}`); return typeof ops[op] === 'function' ? ops[op](args) : ops[op]; },
    toast: (...a) => toasts.push(a), open: (x) => opened.push(x),
  };
  return ctx;
}

test('sendToAgent asks agents.send with only what was set, and returns a refusal as an answer, not an error', async () => {
  const ctx = fakeCtx({ 'agents.send': (a) => (a.force ? { ok: true, via: 'pane' } : refusal) });
  const r = await sendToAgent(ctx, { id: 's1', host: 'devbox', text: 'go on' });
  assert.equal(r.refused, true);
  await sendToAgent(ctx, { id: 's1', host: 'devbox', text: 'go on', force: true, via: 'pane', target: 'work:1' });
  await sendToAgent(ctx, { id: 's1', host: 'devbox', text: 'go on', queue: true });
  await sendToAgent(ctx, { id: 'work:1', host: 'devbox', text: 'ls', enter: false });
  assert.deepEqual(ctx.calls.map((c) => [c.op, c.args, c.host]), [
    ['agents.send', { id: 's1', text: 'go on' }, 'devbox'],
    ['agents.send', { id: 's1', text: 'go on', via: 'pane', force: true }, 'devbox'],
    ['agents.send', { id: 's1', text: 'go on', queue: true }, 'devbox'],
    ['agents.send', { id: 'work:1', text: 'ls', enter: false }, 'devbox'],
  ]);
});

test('sendToAgent on a daemon from before agents.*: sessions.message for a session, tmux.send for a window or a forced type', async () => {
  const ctx = fakeCtx({ 'sessions.message': { ok: true, via: 'socket' }, 'tmux.send': (a) => (a.force ? { ok: true } : { ok: false, refused: true, reason: 'a dialog is on screen', screen: { state: 'dialog' } }) });
  const a = await sendToAgent(ctx, { id: 's1', host: 'box-a', text: 'hi', target: 'work:1' });
  assert.deepEqual([a.ok, a.via, Boolean(a.legacy)], [true, 'socket', true]);
  const b = await sendToAgent(ctx, { id: 'work:1', host: 'box-a', text: 'ls' });
  assert.deepEqual([b.ok, b.refused, b.blocked, b.via, b.reason], [false, true, true, 'pane', 'a dialog is on screen']);
  const c = await sendToAgent(ctx, { id: 's1', host: 'box-a', text: 'yes', via: 'pane', force: true, target: 'work:1' });
  assert.deepEqual([c.ok, c.via], [true, 'pane']);
  assert.deepEqual(ctx.calls.map((x) => [x.op, x.args]), [
    ['agents.send', { id: 's1', text: 'hi' }], ['sessions.message', { id: 's1', text: 'hi' }],
    ['agents.send', { id: 'work:1', text: 'ls' }], ['tmux.send', { target: 'work:1', text: 'ls' }],
    ['agents.send', { id: 's1', text: 'yes', via: 'pane', force: true }], ['tmux.send', { target: 'work:1', text: 'yes', force: true }],
  ]);
  await assert.rejects(sendToAgent(ctx, { id: 's1', host: 'box-a', text: 'x', via: 'pane' }), /no terminal to type into/);
  // Any other error is the daemon's, as it gave it.
  const nf = fakeCtx({ 'agents.send': () => { throw new Error('agent not found: zz'); } });
  await assert.rejects(sendToAgent(nf, { id: 'zz', text: 'x' }), /agent not found/);
  assert.equal(nf.calls.length, 1);
});

test('sendMessage toasts a refusal with a way to open the agent, and throws so the caller keeps its draft', async () => {
  const ctx = fakeCtx({ 'agents.send': refusal });
  await assert.rejects(sendMessage(ctx, { id: 's1', host: 'devbox', name: 'api', text: 'go' }), (e) => e.refusal === refusal);
  assert.match(ctx.toasts[0][0], /^Not sent to api: a dialog is on its screen/);
  assert.equal(ctx.toasts[0][1], 'error');
  ctx.toasts[0][3].onClick();
  assert.deepEqual(ctx.opened, [{ kind: 'session', id: 's1', name: 'api', host: 'devbox', focusComposer: true }]);
  const ok = fakeCtx({ 'agents.send': { ok: true, via: 'pane', command: '/compact', agent: { name: 'api' } } });
  await sendMessage(ok, { id: 'work:1', text: '/compact' });
  assert.deepEqual(ok.toasts, [["Ran /compact in api's terminal", 'ok']]);
});

test('pressKey answers through agents.answer, then the older ops on an older daemon', async () => {
  const m = { id: 's1', target: 'work:1', host: 'devbox', hash: 'h-1' };
  const now = fakeCtx({ 'agents.answer': { ok: true } });
  await pressKey(now.callQuiet, m, '1');
  assert.deepEqual(now.calls.map((c) => [c.op, c.args, c.host]), [['agents.answer', { id: 's1', key: '1', expect: 'h-1' }, 'devbox']]);
  const older = fakeCtx({ 'sessions.answer': { ok: true } });
  await pressKey(older.callQuiet, m, 'Enter');
  assert.deepEqual(older.calls.map((c) => c.op), ['agents.answer', 'sessions.answer']);
  const oldest = fakeCtx({ 'tmux.answer': { ok: true } });
  await pressKey(oldest.callQuiet, m, 'Escape');
  assert.deepEqual(oldest.calls.map((c) => [c.op, c.args]), [['agents.answer', { id: 's1', key: 'Escape', expect: 'h-1' }], ['sessions.answer', { id: 's1', key: 'Escape', expect: 'h-1' }], ['tmux.answer', { target: 'work:1', key: 'Escape', expect: 'h-1' }]]);
  const refused = fakeCtx({ 'agents.answer': { ok: false, refused: true, reason: 'the screen changed' } });
  assert.equal((await pressKey(refused.callQuiet, m, '1')).refused, true, 'a refusal is an answer: no fallback');
  assert.equal(refused.calls.length, 1);
});

test('the palette carries the one state for every agent it lists; a plain window has none', () => {
  const strips = [
    { key: 'devbox|a', id: 'a', sessionId: 'a', kind: 'session', name: 'a', host: 'devbox', lane: 'idle', state: 'done', status: 'idle' },
    { key: 'devbox|b', id: 'b', sessionId: 'b', kind: 'session', name: 'b', host: 'devbox', lane: 'wait', status: 'idle' },
  ];
  const fleet = { hosts: [{ host: 'devbox', sessions: [{ id: 'c', live: true, status: 'busy' }], windows: [{ target: 'w:1', name: 'zsh', screen: { state: 'idle' } }, { target: 'w:2', name: 'cx', agent: { engine: 'codex', status: 'active' }, screen: { state: 'busy' } }] }] };
  const board = paletteIndex({ board: { strips }, fleet }, strips);
  assert.deepEqual(board.sessions.map((s) => [s.name, s.state, s.status]), [['a', 'done', 'idle'], ['b', 'blocked', 'waiting']]);
  assert.deepEqual(board.windows.map((w) => [w.target, w.state ?? null]), [['w:1', null], ['w:2', 'working']]);
  assert.deepEqual(paletteIndex({ fleet }, []).sessions.map((s) => s.state), ['working'], 'an older daemon: from the fleet summary');
});
