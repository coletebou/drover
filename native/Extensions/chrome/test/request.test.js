// One session in the side panel (lib/request.js): a strip's activity and request, answered by id, the receipt of a
// send, Stop with its Escape fallback, and live activity events.
import test from 'node:test';
import assert from 'node:assert/strict';
import { activityFields, requestPlan, requestArgs, answerRequest, receiptText, stopSession, applyActivity, isWorking, DETAIL_LINES } from '../lib/request.js';
import { normalizeBoard } from '../lib/summary.js';
import { routeEvent, PANEL_TOPICS } from '../lib/topics.js';

const detail = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
const approval = { id: 'rq_1', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'npm test', detail, via: 'hook', answer: 'hook' };
const question = { id: 'rq_2', kind: 'question', title: 'Question', summary: 'Which fixtures?', questions: [{ question: 'Which fixtures?', header: 'Fixtures', options: [{ label: 'All', description: 'every one' }, { label: 'New only' }] }] };
const strip = (act, extra = {}) => ({ id: 's1', host: 'box-a', kind: 'session', engine: 'claude', lane: 'wait', name: 'demo', tmux: 'work:1', activity: act, ...extra });
const fakeClient = (answers) => { const calls = []; return { calls, op: async (op, args) => { calls.push([op, args]); const a = answers[op]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(args) : a; } }; };

test('the board keeps a strip\'s activity, validated; a daemon that sends none leaves it out', () => {
  const b = normalizeBoard({ strips: [strip({ state: 'needs-you', since: '2026-12-20T06:00:00Z', source: 'hook', request: approval, hooks: true }), { id: 's2', host: 'box-a' }, strip({ state: 'sleeping' }, { id: 's3' })] });
  assert.equal(b.strips[0].activity.request.id, 'rq_1');
  assert.equal(b.strips[0].activity.hooks, true);
  assert.equal(b.strips[1].activity, undefined);
  assert.equal(b.strips[2].activity.state, 'unknown', 'a state this client does not know reads as unknown');
  assert.equal(activityFields({ state: 'working', request: { id: 'x', kind: 'nope' } }).request, undefined);
});

test('a request plan folds a long detail and names the session to answer', () => {
  const p = requestPlan(strip(activityFields({ state: 'needs-you', request: approval })));
  assert.deepEqual([p.id, p.sessionId, p.host, p.kind], ['rq_1', 's1', 'box-a', 'approval']);
  assert.equal(p.folded.split('\n').length, DETAIL_LINES);
  assert.equal(p.detailLines, 20);
  assert.deepEqual(p.choices.map((c) => c.id), ['allow', 'deny'], 'Allow and Deny when the daemon lists none');
  assert.equal(requestPlan(strip(activityFields({ state: 'idle' }))), null);
});

test('answers go to sessions.answer by request id: a decision with its note, an option, or words', async () => {
  const p = requestPlan(strip(activityFields({ state: 'needs-you', request: approval })));
  assert.deepEqual(requestArgs(p, 'deny', { message: 'not now', actor: 'owner' }), { id: 's1', host: 'box-a', request: 'rq_1', actor: 'owner', decision: 'deny', message: 'not now' });
  assert.throws(() => requestArgs(p, 'maybe'));
  const q = requestPlan(strip(activityFields({ state: 'needs-you', request: question })));
  assert.deepEqual(requestArgs(q, { n: 2 }).answers, { 'Which fixtures?': 'New only' });
  assert.deepEqual(requestArgs(q, { text: 'the parser ones' }).answers, { 'Which fixtures?': 'the parser ones' });
  const c = fakeClient({ 'sessions.answer': { ok: true, via: 'hook' } });
  assert.deepEqual(await answerRequest(c, p, 'allow'), { ok: true, refused: false, message: 'Allowed through the hook.' });
  assert.equal(c.calls[0][1].decision, 'allow');
  assert.deepEqual(await answerRequest(fakeClient({ 'sessions.answer': { ok: false, refused: true, reason: 'answered in the pane' } }), p, 'allow'), { ok: false, refused: true, message: 'Not answered: answered in the pane.' });
});

test('a send\'s receipt says how the daemon delivered it', () => {
  assert.deepEqual(receiptText({ ok: true, via: 'typed' }), ['Typed into the pane.', 'ok']);
  assert.deepEqual(receiptText({ ok: true, via: 'inbox', queuedBehindTurn: true }), ['Queued: it runs after the current turn.', 'queued']);
  assert.deepEqual(receiptText({ ok: false, queued: true, why: 'offline' }), ['Waiting in the mailbox until it is collected.', 'queued']);
  assert.deepEqual(receiptText({ ok: false, refused: 'request', reason: 'it waits on an approval' }), ['Not sent: it waits on an approval.', 'refused']);
  assert.equal(receiptText({ ok: true, warning: 'Slash commands arrive as text.' })[1], 'warn');
});

test('Stop interrupts, and presses Escape in the pane on a daemon without sessions.interrupt', async () => {
  const t = { id: 's1', host: 'box-a' };
  const c = fakeClient({ 'sessions.interrupt': { ok: true, via: 'keys' } });
  assert.deepEqual(await stopSession(c, t, strip(null)), { ok: true, message: 'Stopped (Escape into the pane).' });
  const old = fakeClient({ 'sessions.interrupt': new Error('unknown op sessions.interrupt'), 'tmux.keys': { ok: true } });
  assert.equal((await stopSession(old, t, strip(null))).ok, true);
  assert.deepEqual(old.calls[1], ['tmux.keys', { target: 'work:1', keys: ['Escape'], host: 'box-a', actor: 'chrome' }]);
  await assert.rejects(stopSession(old, t, strip(null, { tmux: null })), /unknown op/);
  assert.equal(isWorking({ activity: { state: 'working' } }), true);
  assert.equal(isWorking({ lane: 'work' }), true, 'an older daemon: its lane');
  assert.equal(isWorking({ lane: 'work', activity: { state: 'idle' } }), false);
});

test('an activity event moves its strip at once; the panel asks for the topic', () => {
  const board = normalizeBoard({ strips: [strip(undefined, { host: 'local', lane: 'idle' })] });
  assert.ok(PANEL_TOPICS.includes('activity'));
  const ev = routeEvent('activity', { host: 'studio', id: 's1', activity: { state: 'needs-you', request: question } }, PANEL_TOPICS);
  assert.equal(ev.kind, 'activity');
  assert.equal(routeEvent('activity', { id: 's1' }, PANEL_TOPICS).kind, 'ignore');
  const s = applyActivity(board, ev.data, 'studio');
  assert.deepEqual([s.lane, s.activity.request.id], ['wait', 'rq_2']);
  assert.equal(applyActivity(board, { host: 'other', id: 's1', activity: { state: 'idle' } }, 'studio'), null);
});
