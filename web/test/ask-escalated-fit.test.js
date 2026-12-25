// An ask a delegate sends on to the owner fits one text, with its question and reply line whole (pure: no send).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { askText, normalizeQuestions, forChannel, optionLine, TEXT_LIMITS } from '../core/ask/model.js';
import { parseReply } from '../core/ask/parse.js';

const OPTIONS = [[], ['yes', 'no'], ['red', 'green', 'blue'], ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']];
// The largest ask of this shape normalizeQuestions takes: grow the questions evenly until it refuses.
const fullSize = (n, first) => {
  let last = null;
  const make = (len) => normalizeQuestions({ questions: Array.from({ length: n }, (_, i) => ({ question: 'q'.repeat(len), options: OPTIONS[(first + i) % OPTIONS.length] })) });
  for (let len = 1; ; len++) { try { last = make(len); } catch { return last; } }
};
const REASONS = ['too big for me', 'r'.repeat(300), 'wait … then → go '.repeat(20), 'é\u0301 São '.repeat(60), '会议 😀 '.repeat(60)];
const NAMES = ['s', 'worker on the billing page with a name of fifty-nine letters', 'n'.repeat(120), 'n'.repeat(3000)];
const FORMS = [{}, { reminder: true }, { escalation: true }];
const ask = (over) => ({ askId: 'k', code: 'K99', status: 'open', closedAt: null, origin: 'box-a', sessionName: 's', urgency: 'urgent', expiresAt: '2026-01-01T12:00:00Z', escalation: { by: 'delegate:aide', reason: 'too big for me' }, ...over });

describe('an ask sent on by a delegate', () => {
  test('at any size: within the SMS limit as sent, the questions, options and reply line whole', () => {
    const over = [];
    for (let n = 1; n <= 9; n++) for (let first = 0; first < OPTIONS.length; first++) {
      const questions = fullSize(n, first);
      for (const reason of REASONS) for (const sessionName of NAMES) for (const form of FORMS) {
        const a = ask({ questions, sessionName, escalation: { by: `delegate:${'d'.repeat(31)}`, reason } });
        const t = forChannel(askText(a, { channel: 'sms', ...form }), 'sms');
        if (t.length > TEXT_LIMITS.sms) { over.push(t.length); continue; }
        assert.match(t, /Drover ask K99 /); assert.match(t, /sends this to you/);
        for (const q of questions) { assert.ok(t.includes(q.question)); assert.ok(t.includes(optionLine(q.options))); }
        const m = /^Reply(?: like)?: (.*?)(?: \(or .*| or any text)?$/m.exec(t);
        if (n === 1) { assert.equal(m[1], questions[0].options.length ? 'K99 a' : 'K99 <your answer>'); continue; }
        const got = parseReply(m[1], { asks: [a] });
        assert.deepEqual(got.answers[0].answers, questions.map((q, i) => (q.options.length ? { q: i, option: 1, text: '' } : { q: i, option: null, text: 'yes' })), m[1]);
      }
    }
    assert.equal(over.length, 0, `${over.length} texts over the limit, longest ${Math.max(...over)}`);
  });
  test('only what is needed is cut: a text that fits keeps its reason and its session\'s name', () => {
    const questions = [{ question: 'Ship?', options: ['yes', 'no'] }];
    for (const channel of ['sms', 'telegram', 'imessage']) {
      const t = askText(ask({ questions, sessionName: 'n'.repeat(120), escalation: { by: 'delegate:aide', reason: 'r'.repeat(200) } }), { channel });
      assert.ok(t.includes(`${'n'.repeat(120)} on box-a`)); assert.ok(t.includes(`(aide sends this to you: ${'r'.repeat(200)})`));
    }
    const big = askText(ask({ questions: fullSize(9, 0), escalation: { by: 'delegate:aide', reason: 'r'.repeat(200) } }), { channel: 'sms' });
    assert.ok(big.length > TEXT_LIMITS.sms - 5, `${big.length}: the reason takes the room there is`);
  });
});
