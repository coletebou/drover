import test from 'node:test';
import assert from 'node:assert/strict';
import { agentState, stateLabel, stateGlyph, sendArgs, sendToAgent, refusalText, refusalActions, receipt, isUnknownAgentsOp } from '../lib/agents.js';
import { replyState, replyTone } from '../lib/board.js';
import { normalizeBoard } from '../lib/summary.js';

// A client that answers each op from a table, recording what it was asked. A function answer can throw.
function fakeClient(answers) {
  const calls = [];
  return {
    calls,
    async op(name, args) {
      calls.push([name, args]);
      const a = answers[name];
      if (a === undefined) throw new Error(`unknown op ${name}`);
      return typeof a === 'function' ? a(args) : a;
    },
  };
}

const BLOCKED = {
  ok: false, refused: true, blocked: true, via: 'inbox', reason: 'a dialog is on its screen: answer that first',
  agent: { id: 's1', name: 'demo-build', host: 'box-a', engine: 'claude', state: 'blocked' },
  ask: { kind: 'decision', text: 'Allow Bash?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] },
  answer: 'keys', keys: ['1', '2', 'Escape'], hash: 'h-demo-01',
  dialog: { question: 'Allow Bash?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] },
};

test('a strip carries the daemon state word; an older daemon strip reads it from its lane', () => {
  const b = normalizeBoard({ strips: [
    { id: 's1', host: 'box-a', lane: 'idle', state: 'done', stateWhy: 'its turn ended', channels: ['inbox', 'pane', 'bogus'], pane: 'work:3' },
    { id: 's2', lane: 'wait' },
    { id: 's3', lane: 'work', state: 'from-the-future' },
  ] });
  assert.equal(b.strips[0].state, 'done');
  assert.equal(b.strips[0].stateWhy, 'its turn ended');
  assert.deepEqual(b.strips[0].channels, ['inbox', 'pane']);
  assert.equal(b.strips[0].pane, 'work:3');
  assert.equal(b.strips[1].state, 'blocked');
  assert.equal(b.strips[2].state, 'working');
  assert.equal(agentState({ lane: 'idle' }), 'idle');
});

test('every state has a word and a glyph', () => {
  assert.equal(stateLabel('blocked'), 'needs you');
  assert.equal(stateLabel('error'), 'failed');
  assert.equal(stateLabel('nonsense'), 'unknown');
  for (const s of ['blocked', 'error', 'done', 'working', 'idle', 'unknown', 'ended']) assert.ok(stateGlyph(s).length > 0, s);
});

test('agents.send arguments leave out what was not asked', () => {
  assert.deepEqual(sendArgs({ id: 's1', host: 'box-a', text: 'hi', actor: 'owner' }), { id: 's1', text: 'hi', actor: 'owner', host: 'box-a' });
  assert.deepEqual(sendArgs({ id: 's1', text: 'hi', actor: 'owner', queue: true, force: true, via: 'pane' }),
    { id: 's1', text: 'hi', actor: 'owner', queue: true, force: true, via: 'pane' });
  assert.equal(sendArgs({ id: 's1', text: 'hi', via: 'auto' }).via, undefined);
});

test('a send goes through agents.send and reads its receipt', async () => {
  const c = fakeClient({ 'agents.send': { ok: true, via: 'inbox', queued: true, agent: { id: 's1', state: 'working' } } });
  const res = await sendToAgent(c, { id: 's1', host: 'box-a', text: 'hi', actor: 'owner' });
  assert.deepEqual(c.calls.map(([n]) => n), ['agents.send']);
  assert.equal(res.agentsOp, true);
  assert.equal(receipt(res), 'Queued: read at its next step');
  assert.deepEqual(replyState(null, { type: 'ok', result: res }), { phase: 'queued', message: 'Queued: read at its next step' });
  assert.equal(receipt({ ok: true, via: 'pane', command: '/compact' }), 'Ran /compact in its terminal');
  assert.equal(receipt({ ok: true, via: 'inbox' }), 'Sent');
  assert.deepEqual(replyState(null, { type: 'ok', result: { ok: true, via: 'inbox', routedTo: 'box-b', agentsOp: true } }),
    { phase: 'sent', message: 'Sent (on box-b)' });
});

test('a message to a blocked agent is delivered to wait in its inbox: queued, and not "at its next step"', async () => {
  const c = fakeClient({ 'agents.send': { ...BLOCKED, ok: true, refused: undefined, reason: undefined, queued: true } });
  const res = await sendToAgent(c, { id: 's1', text: 'after that, run the suite', actor: 'owner' });
  assert.equal(receipt(res), 'Queued: read once its question is answered');
  assert.deepEqual(replyState(null, { type: 'ok', result: res }), { phase: 'queued', message: 'Queued: read once its question is answered' });
  assert.equal(receipt({ ok: true, via: 'pane', blocked: true }), 'Sent', 'typed past it with force: not waiting in an inbox');
});

test('a refusal is a result: what the agent asks, and the ways to send anyway', async () => {
  const c = fakeClient({ 'agents.send': BLOCKED });
  const res = await sendToAgent(c, { id: 's1', text: 'hi', actor: 'owner' });
  assert.equal(res.ok, false);
  assert.equal(refusalText(res), 'Not sent: it is waiting on you. It asks: Allow Bash? (1 Yes · 2 No)');
  assert.deepEqual(refusalActions(res), { canQueue: true, canType: false });
  assert.deepEqual(refusalActions(res, { hasPane: true }), { canQueue: true, canType: true });
  assert.deepEqual(refusalActions({ ...res, via: 'pane' }), { canQueue: false, canType: true }, 'a pane-only agent has no inbox to queue in');
  const st = replyState(null, { type: 'refused', result: res, hasPane: true });
  assert.equal(st.phase, 'blocked');
  assert.equal(st.canQueue && st.canType, true);
  assert.equal(replyTone(st), 'warn');
  assert.equal(refusalText({ ok: false, refused: true, reason: 'no such agent' }), 'Not sent: no such agent');
});

test('an older daemon: sessions.message for a session, tmux.send when the terminal was asked for', async () => {
  assert.equal(isUnknownAgentsOp(new Error('unknown op agents.send')), true);
  assert.equal(isUnknownAgentsOp(new Error('unknown op sessions.message')), false);

  const c = fakeClient({ 'sessions.message': { ok: true, queuedBehindTurn: true } });
  const res = await sendToAgent(c, { id: 's1', host: 'box-a', text: 'hi', actor: 'owner', pane: 'work:3' });
  assert.deepEqual(c.calls.map(([n]) => n), ['agents.send', 'sessions.message']);
  assert.deepEqual(c.calls[1][1], { host: 'box-a', id: 's1', text: 'hi', actor: 'owner' });
  assert.equal(res.ok, true);
  assert.equal(res.legacy, true);
  assert.equal(replyState(null, { type: 'ok', result: res }).message, 'Queued: the session is busy', 'the old receipt, unchanged');

  const p = fakeClient({ 'tmux.send': { ok: false, refused: true, reason: 'a dialog is on screen' } });
  const typed = await sendToAgent(p, { id: 's1', text: 'hi', actor: 'owner', force: false, via: 'pane', pane: 'work:3' });
  assert.deepEqual(p.calls.map(([n]) => n), ['agents.send', 'tmux.send']);
  assert.equal(p.calls[1][1].target, 'work:3');
  assert.equal(typed.ok, false);
  assert.equal(typed.blocked, true);

  const other = fakeClient({ 'agents.send': () => { throw new Error('Cannot reach box-a'); } });
  await assert.rejects(sendToAgent(other, { id: 's1', text: 'hi' }), /Cannot reach/, 'other errors are not hidden by the fallback');
  assert.deepEqual(other.calls.map(([n]) => n), ['agents.send']);
});
