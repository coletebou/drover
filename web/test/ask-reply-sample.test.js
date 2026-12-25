// The "Reply like" sample a text shows, sent back word for word, answers each question (or ask) with its own part.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { askText, batchText, normalizeQuestions, forChannel, TEXT_LIMITS } from '../core/ask/model.js';
import { parseReply } from '../core/ask/parse.js';

const KINDS = { free: [], yesno: ['yes', 'no'], letters: ['red', 'green', 'blue'] };
const shapes = (n) => (n === 0 ? [[]] : shapes(n - 1).flatMap((s) => Object.keys(KINDS).map((k) => [...s, k])));
const ask = (code, kinds) => ({ askId: `id-${code}`, code, status: 'open', closedAt: null, origin: 'box-a', sessionName: 'asker', urgency: 'normal', expiresAt: null, questions: kinds.map((k, i) => ({ question: `Question ${i + 1}?`, options: KINDS[k] })) });
const sampleOf = (text) => /^Reply like: (.*?)(?: \((?:;|or ).*)?$/m.exec(text)[1];

describe('the sample reply a text shows', () => {
  for (const n of [2, 3, 4, 5]) {
    test(`every shape of ${n} questions: with the code and without it`, () => {
      const wrong = [];
      for (const kinds of shapes(n)) for (const [code, channel] of [['A1', 'sms'], ['K7', 'telegram'], ['C3', 'imessage']]) {
        const a = ask(code, kinds);
        const sample = sampleOf(askText(a, { channel }));
        assert.ok(sample.startsWith(`${code} `), sample);
        const want = kinds.map((k, q) => (k === 'free' ? { q, option: null, text: 'yes' } : { q, option: 1, text: '' }));
        for (const reply of [sample, sample.slice(code.length + 1)]) {
          const got = parseReply(reply, { asks: [a] });
          try { assert.deepEqual(got.answers.map((x) => [x.code, x.answers]), [[code, want]]); } catch { wrong.push(`"${reply}" -> ${JSON.stringify(got.answers[0]?.answers ?? got)}`); }
        }
      }
      assert.equal(wrong.length, 0, `${wrong.length} samples misread, first: ${wrong[0]}`);
    });
  }
  test('several asks in one text: the sample answers both, whatever the first one takes', () => {
    for (const first of Object.keys(KINDS)) for (const second of Object.keys(KINDS)) {
      const list = [ask('K7', [first]), ask('M8', [second])];
      const sample = sampleOf(batchText(list, { channel: 'sms' }));
      const want = (k) => [k === 'free' ? { q: 0, option: null, text: 'yes' } : { q: 0, option: 0, text: '' }];
      assert.deepEqual(parseReply(sample, { asks: list }).answers.map((x) => [x.code, x.answers]), [['K7', want(first)], ['M8', want(second)]], sample);
    }
  });
  test('an ask of the longest questions allowed still fits one SMS, reminded or escalated', () => {
    const questions = normalizeQuestions({ questions: Array.from({ length: 9 }, () => ({ question: 'q'.repeat(109), options: ['yes', 'nooooo'] })) });
    const a = { ...ask('K99', []), code: 'K99', questions, urgency: 'urgent', sessionName: 's'.repeat(40), expiresAt: '2026-01-01T12:00:00Z' };
    for (const o of [{}, { reminder: true }, { escalation: true }]) {
      const t = forChannel(askText(a, { channel: 'sms', ...o }), 'sms');
      assert.ok(t.length <= TEXT_LIMITS.sms, `${t.length}`);
    }
  });
});
