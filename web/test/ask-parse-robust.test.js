// Replies whose answers are themselves numbers, and texts cut to the SMS limit (pure: no channel, no settings, no send).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseReply } from '../core/ask/parse.js';
import { pageText, directPageText, forChannel, TEXT_LIMITS } from '../core/ask/model.js';

const ask = (over = {}) => ({ askId: 'k7', code: 'K7', status: 'open', closedAt: null, questions: [{ question: 'Ship?', options: ['yes', 'no'] }], ...over });
const multi = (over = {}) => ask({ questions: [{ question: 'Wait how long?', options: [] }, { question: 'Ship?', options: ['yes', 'no'] }, { question: 'Which region?', options: ['east', 'west', 'north', 'south'] }], ...over });
const one = (r) => r.answers.map((x) => [x.code, x.answers.map((y) => [y.q, y.option, y.text])]);

describe('a sub-question whose answer starts with a number', () => {
  test('the number after "1" is question 1\'s words, never a jump to question 2', () => {
    for (const s of ['1 2 days; 2 b', 'K7 1 2 days; 2 b', '1: 2 days\n2: b', '1) 2 days\n2) no']) {
      assert.deepEqual(one(parseReply(s, { asks: [multi()] })), [['K7', [[0, null, '2 days'], [1, 1, '']]]], s);
    }
    assert.deepEqual(one(parseReply('1 2 days', { asks: [multi()] })), [['K7', [[0, null, '2 days']]]], 'question 2 stays open');
    assert.deepEqual(one(parseReply('1 2 a day; 2 a', { asks: [multi()] })), [['K7', [[0, null, '2 a day'], [1, 0, '']]]]);
    assert.deepEqual(one(parseReply('1 2 days; 2 b', { asks: [multi(), ask({ askId: 'b2', code: 'B2' })], target: 'k7' })), [['K7', [[0, null, '2 days'], [1, 1, '']]]], 'bound to its message, with another ask open');
  });
  test('a bare number, the question\'s own number and a number with a unit are answers too', () => {
    assert.deepEqual(one(parseReply('1 3; 2 a; 3 b', { asks: [multi()] })), [['K7', [[0, null, '3'], [1, 0, ''], [2, 1, '']]]]);
    assert.deepEqual(one(parseReply('1 1 day; 2 a', { asks: [multi()] })), [['K7', [[0, null, '1 day'], [1, 0, '']]]]);
    assert.deepEqual(one(parseReply('K7 1 2h; 2 a', { asks: [multi()] })), [['K7', [[0, null, '2h'], [1, 0, '']]]]);
    const n = ask({ questions: [{ question: 'Replicas?', options: ['1', '2', '3'] }, { question: 'Retries?', options: ['2', '3'] }] });
    assert.deepEqual(one(parseReply('1 2; 2 3', { asks: [n] })), [['K7', [[0, 1, ''], [1, 1, '']]]], 'number labels pick their options');
  });
  test('when the number could as well name a question and its option, nothing is answered', () => {
    for (const s of ['1 2b', '1 3d; 2 a', '1 2 b', '1 2 yes', 'K7 1 2 b 3 a']) {
      const r = parseReply(s, { asks: [multi()] });
      assert.deepEqual(r.answers, [], s); assert.deepEqual(r.ambiguous?.codes, ['K7'], s);
    }
  });
  test('what already named a question still does: after a code, a chosen option, a comma, a separator', () => {
    assert.deepEqual(one(parseReply('K7 2 b', { asks: [multi()] })), [['K7', [[1, 1, '']]]]);
    assert.deepEqual(one(parseReply('2a 3 b', { asks: [multi()] })), [['K7', [[1, 0, ''], [2, 1, '']]]]);
    assert.deepEqual(one(parseReply('1, 2 yes', { asks: [multi()] })), [['K7', [[1, 0, '']]]]);
    const a1 = ask({ code: 'A1', questions: [{ question: 'Ship?', options: ['yes', 'no'] }, { question: 'Tag?', options: ['x', 'y'] }] });
    assert.deepEqual(one(parseReply('1 1a 2b', { asks: [a1] })), [['A1', [[0, 0, ''], [1, 1, '']]]], 'ask 1, by number, then its questions');
    assert.deepEqual(one(parseReply('1 soon\n2 b', { asks: [multi()] })), [['K7', [[0, null, 'soon'], [1, 1, '']]]]);
  });
});

describe('a page cut to the SMS limit', () => {
  const max = TEXT_LIMITS.sms;
  const sent = (t) => forChannel(t, 'sms');   // the form the hub sends: "…" is three characters there
  test('fits as sent, after the marks take their GSM forms', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ title: `bot ${i}`, body: 'x'.repeat(290) }));
    assert.ok(sent(pageText(many)).length <= max, `${sent(pageText(many)).length}`);
    for (const body of ['x'.repeat(1500), '→ step … '.repeat(166), `${'… '.repeat(745)}✅`]) {
      const t = sent(directPageText({ title: 'T'.repeat(100), body }));
      assert.ok(t.length <= max, `${t.length}`); assert.match(t, /No reply needed/);
    }
  });
  test('a text that fits is not cut', () => {
    assert.ok(directPageText({ title: 'T', body: 'x'.repeat(1400) }).includes('x'.repeat(1400)));
  });
});
