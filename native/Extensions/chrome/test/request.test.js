// A request a session's hook holds (lib/request.js): validated from native.board (whole) and native.summary (its id
// and one line), drawn as the side panel's request card, answered by its id with agents.answer (sessions.answer on a
// daemon from before it). A strip without a request keeps its keys. Synthetic ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestFields, requestPlan, requestArgs, answerRequest, DETAIL_LINES } from '../lib/request.js';
import { normalizeBoard, normalizeSummary } from '../lib/summary.js';
import { answerPlan } from '../lib/answer.js';

const APPROVAL = { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', detail: 'npm test\n# Run the suite', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], askedAt: '2026-12-20T10:00:00.000Z', answer: 'hook' };
const QUESTION = { id: 'rq_99aa88bb', kind: 'question', tool: 'AskUserQuestion', title: 'Fruit', summary: 'Which fruit?', questions: [{ question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple', description: 'red' }, { label: 'Pear' }] }], answer: 'keys' };
const strip = (request, extra = {}) => ({ key: 'box-a|s1', id: 's1', host: 'box-a', lane: 'wait', state: 'blocked', tmux: 'work:1', request, hash: request?.id ?? 'h1', keys: ['1', '2', 'Enter', 'Escape'], answer: 'keys', dialog: { question: 'Run a command: npm test', options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] }, ...extra });

test('native.board keeps a strip\'s request whole; native.summary keeps its id and line; anything else is no request', () => {
  const b = normalizeBoard({ strips: [strip(APPROVAL), strip(undefined, { key: 'box-a|s2', id: 's2', hash: 'h2' })] }).strips;
  assert.deepEqual(b[0].request, { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', detail: 'npm test\n# Run the suite', questions: [], choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], answer: 'hook', from: null, askedAt: '2026-12-20T10:00:00.000Z' });
  assert.equal(b[1].request, undefined);
  assert.deepEqual(answerPlan(b[1]).buttons.map((x) => x.key), ['1', '2', 'Enter', 'Escape'], 'no request: the keys, as before');
  const w = normalizeSummary({ waiting: [{ id: 's1', host: 'box-a', request: { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', summary: 'npm test' } }] }).waiting[0];
  assert.deepEqual([w.request.id, w.request.title, w.request.summary, w.request.detail], ['rq_0a1b2c3d', 'Use Bash', 'npm test', null]);
  assert.equal(requestFields({ id: 'rq_1', kind: 'other' }), null);
  assert.equal(requestFields(null), null);
});

test('a request card\'s plan: where it is answered, and a long detail folded', () => {
  const p = requestPlan(normalizeBoard({ strips: [strip(APPROVAL)] }).strips[0]);
  assert.deepEqual([p.sessionId, p.host, p.detailLines, p.folded], ['s1', 'box-a', 2, null]);
  const long = requestPlan(normalizeBoard({ strips: [strip({ ...APPROVAL, detail: Array.from({ length: 20 }, (_, i) => `+ ${i}`).join('\n') })] }).strips[0]);
  assert.equal(long.detailLines, 20);
  assert.equal(long.folded.split('\n').length, DETAIL_LINES);
  assert.equal(requestPlan(strip(undefined)), null);
});

test('Allow, Deny with a note, an option and the owner\'s words become agents.answer fields for that request', () => {
  const a = requestPlan(normalizeBoard({ strips: [strip(APPROVAL)] }).strips[0]);
  assert.deepEqual(requestArgs(a, 'allow'), { id: 's1', host: 'box-a', request: 'rq_0a1b2c3d', actor: 'chrome', decision: 'allow' });
  assert.deepEqual(requestArgs(a, 'deny', { message: ' not on prod ', actor: 'safari' }), { id: 's1', host: 'box-a', request: 'rq_0a1b2c3d', actor: 'safari', decision: 'deny', message: 'not on prod' });
  assert.throws(() => requestArgs(a, { n: 1 }), /Not a choice/);
  const q = requestPlan(normalizeBoard({ strips: [strip(QUESTION)] }).strips[0]);
  assert.deepEqual(requestArgs(q, { n: 2 }).answers, { 'Which fruit?': 'Pear' });
  assert.deepEqual(requestArgs(q, { text: 'a mango' }).answers, { 'Which fruit?': 'a mango' });
  assert.equal(requestArgs(q, 'deny').decision, 'deny');
  assert.throws(() => requestArgs(q, { n: 5 }), /Not an option/);
});

test('answerRequest: agents.answer first, sessions.answer on an older daemon; a refusal is an outcome with its reason', async () => {
  const calls = [];
  const a = requestPlan(normalizeBoard({ strips: [strip(APPROVAL)] }).strips[0]);
  const ok = await answerRequest({ op: async (op, args) => { calls.push([op, args]); return { ok: true, via: 'hook', decision: 'allow' }; } }, a, 'allow');
  assert.deepEqual(calls, [['agents.answer', { id: 's1', host: 'box-a', request: 'rq_0a1b2c3d', actor: 'chrome', decision: 'allow' }]]);
  assert.deepEqual(ok, { ok: true, refused: false, message: 'Allowed.' });
  calls.length = 0;
  const old = await answerRequest({ op: async (op, args) => { calls.push(op); if (op === 'agents.answer') throw new Error('unknown op agents.answer'); return { ok: false, refused: true, reason: 'that request was already settled (answered in the pane).' }; } }, a, 'deny');
  assert.deepEqual(calls, ['agents.answer', 'sessions.answer']);
  assert.deepEqual(old, { ok: false, refused: true, message: 'Not answered: that request was already settled (answered in the pane).' });
  const q = requestPlan(normalizeBoard({ strips: [strip(QUESTION)] }).strips[0]);
  assert.equal((await answerRequest({ op: async () => ({ ok: true, via: 'keys' }) }, q, { n: 1 })).message, 'Answered: Apple (typed into its dialog).');
  await assert.rejects(answerRequest({ op: async () => { throw new Error('offline'); } }, a, 'allow'), /offline/);
});
