// The shared activity model (ui/activity-model.js): one state per row from the daemon's activity or an older daemon's
// lane and status, the roll-up, "done since you looked", the one-line text, request cards and their sessions.answer
// arguments, and send receipts. Synthetic rows only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { stateOf, rollup, glyphOf, DoneTracker, elapsed, activityText, requestModel, requestAnswer, requestKey, pressRequest, receiptText, GLYPHS, STATES } from '../ui/activity-model.js';

const NOW = Date.parse('2026-12-20T06:00:00Z');
const approval = { id: 'rq_1', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'rm -rf dist', detail: 'rm -rf dist', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], via: 'hook', answer: 'hook', askedAt: '2026-12-20T05:59:00Z' };
const question = { id: 'rq_2', kind: 'question', tool: 'AskUserQuestion', questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] }], via: 'hook', answer: 'hook' };

describe('stateOf', () => {
  test('the daemon\'s activity wins over the lane', () => {
    assert.equal(stateOf({ lane: 'idle', activity: { state: 'working' } }), 'working');
    assert.equal(stateOf({ lane: 'work', activity: { state: 'needs-you', request: approval } }), 'needs-you');
  });
  test('an older daemon: the lane, then the status', () => {
    assert.equal(stateOf({ lane: 'wait' }), 'needs-you');
    assert.equal(stateOf({ lane: 'work' }), 'working');
    assert.equal(stateOf({ lane: 'idle' }), 'idle');
    assert.equal(stateOf({ status: 'busy' }), 'working');
    assert.equal(stateOf({ status: 'shell' }), 'idle');
    assert.equal(stateOf({ status: 'dead' }), 'ended');
    assert.equal(stateOf({ live: false, status: 'idle' }), 'ended');
    assert.equal(stateOf({}), 'unknown');
  });
  test('a "done" from a daemon is not trusted: done is per client', () => {
    assert.equal(stateOf({ lane: 'idle', activity: { state: 'done' } }), 'idle');
  });
});

describe('rollup and glyphs', () => {
  test('needs you beats error beats done beats working beats idle', () => {
    assert.equal(rollup(['idle', 'working', 'needs-you']), 'needs-you');
    assert.equal(rollup(['idle', 'done', 'working']), 'done');
    assert.equal(rollup(['idle', 'error', 'done']), 'error');
    assert.equal(rollup(['idle', 'ended']), 'idle');
    assert.equal(rollup([]), 'unknown');
  });
  test('every state has its own shape in both sets', () => {
    for (const set of [GLYPHS.unicode, GLYPHS.ascii]) assert.equal(new Set(STATES.map((s) => set[s])).size, STATES.length);
    assert.equal(glyphOf('needs-you'), '◉');
    assert.equal(glyphOf('needs-you', { ascii: true }), '!');
    assert.equal(glyphOf('nonsense'), '·');
  });
});

describe('DoneTracker', () => {
  test('working then idle is done until seen; a focused session is never done', () => {
    const d = new DoneTracker();
    d.observe('h|a', 'working');
    assert.equal(d.observe('h|a', 'idle'), 'done');
    assert.equal(d.shown('h|a', 'idle'), 'done');
    d.seen('h|a');
    assert.equal(d.shown('h|a', 'idle'), 'idle');
    d.observe('h|b', 'working');
    assert.equal(d.observe('h|b', 'idle', { focused: true }), 'idle');
  });
  test('idle from the start is not done; working again clears done; it survives a reload', () => {
    const d = new DoneTracker();
    assert.equal(d.observe('h|a', 'idle'), 'idle');
    d.observe('h|a', 'working'); d.observe('h|a', 'idle');
    const again = new DoneTracker(JSON.parse(JSON.stringify(d)));
    assert.equal(again.shown('h|a', 'idle'), 'done');
    again.observe('h|a', 'working');
    assert.equal(again.shown('h|a', 'idle'), 'idle');
  });
});

describe('activityText', () => {
  test('working with a tool and the turn\'s elapsed time', () => {
    const x = { activity: { state: 'working', since: '2026-12-20T05:58:48Z', turn: { startedAt: '2026-12-20T05:58:48Z' }, tool: { name: 'Bash', summary: 'npm test' } } };
    assert.equal(activityText(x, NOW), 'working · 1m 12s · Bash npm test');
  });
  test('requests, background jobs, errors', () => {
    assert.equal(activityText({ activity: { state: 'needs-you', request: approval } }, NOW), 'asks to run Bash: rm -rf dist');
    assert.equal(activityText({ activity: { state: 'needs-you', request: question } }, NOW), 'asks: Which color?');
    assert.equal(activityText({ activity: { state: 'idle', background: 1 } }, NOW), 'idle · 1 background job');
    assert.equal(activityText({ activity: { state: 'error', error: { kind: 'limit', text: 'usage limit reached' } } }, NOW), 'error: usage limit reached');
    assert.equal(activityText({ activity: { state: 'idle' } }, NOW), '');
  });
  test('elapsed is compact', () => {
    assert.deepEqual([elapsed(45_000), elapsed(185_000), elapsed(7_620_000), elapsed(-1)], ['45s', '3m 05s', '2h 07m', '']);
  });
});

describe('requestModel and requestAnswer', () => {
  const strip = (request) => ({ key: 'box-a|s1', host: 'box-a', id: 's1', sessionId: 's1', lane: 'wait', activity: { state: 'needs-you', request } });
  test('an approval: allow and deny, answered by request id with a decision', () => {
    const m = requestModel(strip(approval));
    assert.equal(m.mode, 'request');
    assert.deepEqual(m.choices.map((c) => c.id), ['allow', 'deny']);
    assert.deepEqual(requestAnswer(m, 'allow'), { id: 's1', request: 'rq_1', decision: 'allow' });
    assert.deepEqual(requestAnswer(m, 'deny', { message: 'not now' }), { id: 's1', request: 'rq_1', decision: 'deny', message: 'not now' });
    assert.throws(() => requestAnswer(m, 'always'), /not a choice/);
  });
  test('a question: options numbered from 1, answered with the label; free text too', () => {
    const m = requestModel(strip(question));
    assert.deepEqual(m.questions[0].options.map((o) => [o.n, o.label]), [[1, 'Red'], [2, 'Blue']]);
    assert.deepEqual(requestAnswer(m, { n: 2 }), { id: 's1', request: 'rq_2', answers: { 'Which color?': 'Blue' } });
    assert.deepEqual(requestAnswer(m, { text: 'Green' }), { id: 's1', request: 'rq_2', answers: { 'Which color?': 'Green' } });
    assert.deepEqual(requestAnswer(m, { answers: { 'Which color?': ['Red', 'Blue'] } }).answers, { 'Which color?': ['Red', 'Blue'] });
    assert.throws(() => requestAnswer(m, { n: 3 }), /not an option/);
  });
  test('keys map onto choices', () => {
    const a = requestModel(strip(approval)), q = requestModel(strip(question));
    assert.deepEqual([requestKey(a, 'y'), requestKey(a, 'Enter'), requestKey(a, 'n'), requestKey(a, 'Escape'), requestKey(a, '1')], ['allow', 'allow', 'deny', 'deny', null]);
    assert.deepEqual(requestKey(q, '1'), { n: 1 });
    assert.equal(requestKey(q, '7'), null);
  });
  test('no request: the screen-dialog card from answer-model', () => {
    const m = requestModel({ id: 's1', kind: 'session', host: 'local', lane: 'wait', screen: 'dialog', tmux: 'w:@1', hash: 'h', dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }] } });
    assert.equal(m.mode, 'keys');
  });
  test('pressRequest calls sessions.answer on the request\'s host', async () => {
    const calls = [];
    const r = await pressRequest(async (op, args, o) => { calls.push([op, args, o]); return { ok: true, via: 'hook' }; }, requestModel(strip(approval)), 'allow');
    assert.deepEqual(r, { ok: true, via: 'hook' });
    assert.deepEqual(calls, [['sessions.answer', { id: 's1', request: 'rq_1', decision: 'allow' }, { host: 'box-a' }]]);
  });
});

describe('receiptText', () => {
  test('each transport says what happened', () => {
    assert.deepEqual(receiptText({ ok: true, via: 'typed' }), ['typed into the pane', 'ok']);
    assert.deepEqual(receiptText({ ok: true, via: 'tmux paste' }), ['typed into the pane', 'ok'], 'an engine\'s own method names are read too');
    assert.deepEqual(receiptText({ ok: true, via: 'codex queue' }), ['queued for the thread', 'queued']);
    assert.deepEqual(receiptText({ ok: true, via: 'hermes prompt.submit', status: 'queued' }), ['queued: it runs after the current turn', 'queued']);
    assert.deepEqual(receiptText({ ok: true, via: 'inbox', queuedBehindTurn: true }), ['queued: it runs after the current turn', 'queued']);
    assert.deepEqual(receiptText({ ok: false, queued: true, mailbox: 'm1', host: 'box-b' }), ["waiting in box-b's mailbox until it is collected", 'queued']);
    assert.deepEqual(receiptText({ ok: true, warning: 'arrived as text' }), ['arrived as text', 'warn']);
    assert.equal(receiptText({ ok: false, refused: 'request', request: approval })[1], 'refused');
    assert.deepEqual(receiptText({ ok: true }), ['sent', 'ok']);
    assert.deepEqual(receiptText(null), ['sent', 'ok']);
  });
});
