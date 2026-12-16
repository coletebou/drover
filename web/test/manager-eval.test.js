// The manager eval (core/manager-eval.js): each level on a thread of its own with a per-conversation override, timed
// from the daemon's `manager` events and graded against the daemon's own answers. No daemon and no manager here:
// `op` and `subscribe` are stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runEval, summarize, formatReport, truthFrom, questionsFrom, QUESTIONS, DEFAULT_LEVELS } from '../core/manager-eval.js';

const SUMMARY = {
  totals: { waiting: 2, working: 1, idle: 9, hosts: 3 },
  hosts: [
    { name: 'local', up: true, idle: 5, working: 1, waiting: 2 },
    { name: 'box-a', up: true, idle: 3, working: 0, waiting: 1 },
    { name: 'box-b', up: false, idle: 1, working: 0, waiting: 0 },
  ],
};
const VERSION = { checkout: { commit: 'ABC1234def5678', branch: 'master' } };
const IDENTITY = { host: 'dev-mac' };

/**
 * A stand-in daemon and manager. answers: question key -> text (or a function of the level). refuse: levels the
 * gateway will not take. silent: levels whose questions never get a reply. Each reply arrives as start, one delta, done.
 */
function world({ answers = {}, refuse = [], silent = [], sendFails = [] } = {}) {
  const calls = [], asked = []; let listener = null; let closed = 0;
  const levelOf = (thread) => thread.split('-').slice(2).join('-');
  const op = async (name, args) => {
    calls.push([name, args]);
    if (name === 'native.summary') return SUMMARY;
    if (name === 'host.version') return VERSION;
    if (name === 'host.identity') return IDENTITY;
    if (name === 'openclaw.settings') return { effective: { model: 'provider/model-x', effort: 'max' } };
    if (name === 'openclaw.settings.set') {
      if (refuse.includes(args.effort)) throw new Error(`thinkingLevel "${args.effort}" is not supported for provider/model-x (use low|medium|high)`);
      return { effective: { model: 'provider/model-x', effort: args.effort } };
    }
    if (name === 'openclaw.settings.reset') return { ok: true };
    if (name === 'sessions.message') {
      const level = levelOf(args.thread);
      if (sendFails.includes(level)) throw new Error('manager host box-a is unreachable');
      if (silent.includes(level)) return { ok: true, pending: true };
      const q = QUESTIONS.find((x) => (typeof x.text === 'function' ? x.text(truthFrom(SUMMARY, VERSION, IDENTITY)) : x.text) === args.text) ?? { key: args.text };
      asked.push(args.text);
      const a = answers[q.key]; const text = typeof a === 'function' ? a(level) : a ?? 'no idea';
      setTimeout(() => {
        listener?.({ thread: 'someone-elses-thread', phase: 'done', text: 'not for this run' });
        listener?.({ thread: args.thread, phase: 'start', text: '' });
        listener?.({ thread: args.thread, phase: 'delta', text: text.slice(0, 1) });
        listener?.({ thread: args.thread, phase: 'done', text });
      }, 5);
      return { ok: true, pending: true };
    }
    throw new Error(`unexpected op ${name}`);
  };
  const subscribe = (fn) => { listener = fn; return () => { closed += 1; listener = null; }; };
  return { op, subscribe, calls, asked, closed: () => closed };
}

const RIGHT = { ack: 'ok', sum: '391', waiting: '2', commit: 'abc1234', judgement: 'The stalled build on box-a.' };

test('the truth is the host of this daemon: its name, its waiting count, its commit', () => {
  assert.deepEqual(truthFrom(SUMMARY, VERSION, IDENTITY), { host: 'dev-mac', waiting: 2, commit: 'abc1234' });
  assert.deepEqual(truthFrom({}, {}, {}), { host: 'this machine', waiting: null, commit: null }, 'an empty board grades nothing by accident');
  assert.deepEqual(truthFrom({ hosts: [{ name: 'box-a', waiting: 4 }] }, VERSION, IDENTITY).waiting, null, 'the count of another host is never taken for this one');
});

test('each level runs on its own thread with its own override, and every override is cleared', async () => {
  const w = world({ answers: RIGHT });
  const notes = [], seen = [];
  const r = await runEval({ op: w.op, subscribe: w.subscribe, levels: ['low', 'high', 'default'], run: 'r1', onNote: (n) => notes.push(n), onRow: (row) => seen.push(`${row.q}:${row.level}`) });
  assert.deepEqual(r.threads, { low: 'eval-r1-low', high: 'eval-r1-high', default: 'eval-r1-default' });
  const sets = w.calls.filter(([n]) => n === 'openclaw.settings.set').map(([, a]) => a);
  assert.deepEqual(sets, [{ thread: 'eval-r1-low', effort: 'low' }, { thread: 'eval-r1-high', effort: 'high' }], 'session scope only: no scope, no host, never the main thread');
  assert.deepEqual(w.calls.filter(([n]) => n === 'openclaw.settings').map(([, a]) => a), [{ thread: 'eval-r1-default' }], '"default" reads the settings and overrides nothing');
  assert.deepEqual(w.calls.filter(([n]) => n === 'openclaw.settings.reset').map(([, a]) => a.thread), ['eval-r1-low', 'eval-r1-high'], 'only the overrides this run set are cleared');
  assert.ok(w.calls.every(([n, a]) => n !== 'sessions.message' || (a.id === 'manager' && a.wait === false && /^eval-r1-/.test(a.thread))), 'every question goes to the manager, without waiting, on an eval thread');
  assert.equal(r.rows.length, QUESTIONS.length * 3);
  assert.equal(seen.length, r.rows.length, 'each row is reported as it lands');
  assert.equal(seen[0], 'ack:low'); assert.equal(seen[1], 'ack:high'); assert.equal(seen[3], 'sum:low', 'question by question, level by level');
  assert.ok(w.asked.some((t) => t.includes('on the host dev-mac are waiting')) && w.asked.some((t) => t.includes('Drover daemon on the host dev-mac')), 'the fact questions name the machine the eval runs from');
  assert.equal(w.closed(), 1, 'the stream is closed');
  assert.ok(notes.some((n) => n.includes('eval-r1-default') && n.includes('provider/model-x at max')));
});

test('answers are graded against the daemon; the judgement question is timed and never graded', async () => {
  const w = world({ answers: { ...RIGHT, waiting: (level) => (level === 'low' ? 'About 7, I think' : 'There are 2.'), sum: (level) => (level === 'low' ? '391' : 'It is 381.') } });
  const r = await runEval({ op: w.op, subscribe: w.subscribe, levels: ['low', 'high'], run: 'r2' });
  const row = (q, level) => r.rows.find((x) => x.q === q && x.level === level);
  assert.equal(row('waiting', 'low').correct, false);
  assert.equal(row('waiting', 'high').correct, true, 'the number is read out of a sentence');
  assert.equal(row('sum', 'low').correct, true);
  assert.equal(row('sum', 'high').correct, false);
  assert.equal(row('commit', 'high').correct, true);
  assert.equal(row('judgement', 'low').correct, null);
  assert.equal(row('judgement', 'low').answer, RIGHT.judgement);
  assert.ok(r.rows.every((x) => x.error === null && x.doneMs >= 0 && x.firstMs !== null && x.firstMs <= x.doneMs && x.sentMs !== null), 'timings for every answer');
  const [low, high] = r.summary;
  assert.deepEqual([low.level, low.asked, low.answered, low.graded, low.correct], ['low', 5, 5, 4, 3]);
  assert.deepEqual([high.level, high.answered, high.graded, high.correct], ['high', 5, 4, 3]);
  const text = formatReport(r);
  assert.match(text, /^level\s+answered\s+correct/);
  assert.match(text, /waiting at low: answered "About 7, I think", which does not match the daemon/);
});

test('a level the gateway refuses is skipped with its reason and the others still run', async () => {
  const w = world({ answers: RIGHT, refuse: ['max'] });
  const r = await runEval({ op: w.op, subscribe: w.subscribe, levels: ['max', 'high'], run: 'r3' });
  assert.deepEqual(r.levels, ['high']);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].level, 'max');
  assert.match(r.skipped[0].reason, /is not supported for provider\/model-x/);
  assert.ok(r.rows.every((x) => x.level === 'high'));
  assert.deepEqual(w.calls.filter(([n]) => n === 'openclaw.settings.reset').map(([, a]) => a.thread), ['eval-r3-high'], 'nothing to clear for the refused level');
  assert.match(formatReport(r), /skipped max: .*is not supported/);
});

test('a reply that never comes times out, a message that is not sent says so, and both count as unanswered', async () => {
  const w = world({ answers: RIGHT, silent: ['low'], sendFails: ['medium'] });
  const r = await runEval({ op: w.op, subscribe: w.subscribe, levels: ['low', 'medium', 'high'], questions: QUESTIONS.slice(0, 2), timeoutMs: 40, run: 'r4' });
  const by = (level) => r.rows.filter((x) => x.level === level);
  assert.ok(by('low').every((x) => x.error === 'timed out' && x.correct === null && x.doneMs === null));
  assert.ok(by('medium').every((x) => /^not sent: manager host box-a is unreachable/.test(x.error)));
  assert.ok(by('high').every((x) => x.error === null && x.correct === true));
  assert.deepEqual(r.summary.map((s) => [s.level, s.answered, s.asked]), [['low', 0, 2], ['medium', 0, 2], ['high', 2, 2]]);
  assert.equal(r.summary[0].medianDoneMs, null);
  assert.equal(w.calls.filter(([n]) => n === 'openclaw.settings.reset').length, 3, 'overrides are cleared after failures too');
});

test('overrides are cleared and the stream closed when the run itself fails', async () => {
  const w = world({ answers: RIGHT });
  const op = async (name, args) => { if (name === 'native.summary') throw new Error('the daemon is not answering'); return w.op(name, args); };
  await assert.rejects(runEval({ op, subscribe: w.subscribe, levels: ['low'], run: 'r5' }), /the daemon is not answering/);
  assert.deepEqual(w.calls.filter(([n]) => n === 'openclaw.settings.reset').map(([, a]) => a.thread), ['eval-r5-low']);
  assert.equal(w.closed(), 1);
});

test('questions from a file: an expect pattern grades, none only times', async () => {
  const qs = questionsFrom([{ key: 'greet', text: 'Say hello.', expect: '^hello\\b' }, { key: 'open', text: 'Anything else?' }]);
  const w = world({ answers: { 'Say hello.': 'Hello there', 'Anything else?': 'No.' } });
  const r = await runEval({ op: w.op, subscribe: w.subscribe, levels: ['default'], questions: qs, run: 'r6' });
  assert.deepEqual(r.rows.map((x) => [x.q, x.correct]), [['greet', true], ['open', null]]);
  assert.throws(() => questionsFrom([]), /non-empty array/);
  assert.throws(() => questionsFrom([{ key: 'x' }]), /needs a key and a text/);
  assert.throws(() => questionsFrom([{ key: 'x', text: 'y', expect: '(' }]), /not a regular expression/);
});

test('summarize: medians and the worst case, per level', () => {
  const rows = [
    { level: 'low', q: 'a', error: null, correct: true, firstMs: 100, doneMs: 300 },
    { level: 'low', q: 'b', error: null, correct: false, firstMs: 500, doneMs: 900 },
    { level: 'low', q: 'c', error: null, correct: null, firstMs: 200, doneMs: 400 },
    { level: 'low', q: 'd', error: 'timed out', correct: null, firstMs: null, doneMs: null },
  ];
  assert.deepEqual(summarize(rows, ['low', 'high']), [
    { level: 'low', asked: 4, answered: 3, graded: 2, correct: 1, medianFirstMs: 200, medianDoneMs: 400, maxDoneMs: 900 },
    { level: 'high', asked: 0, answered: 0, graded: 0, correct: 0, medianFirstMs: null, medianDoneMs: null, maxDoneMs: null },
  ]);
  assert.ok(DEFAULT_LEVELS.includes('default'), 'the installed setting is always one of the rows');
});

test('runEval refuses to start without its two connections or without levels', async () => {
  await assert.rejects(runEval({ levels: ['low'] }), /needs op and subscribe/);
  await assert.rejects(runEval({ op: async () => ({}), subscribe: () => () => {}, levels: [] }), /no levels/);
});
