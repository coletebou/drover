// The request panel: an approval, a question (one, several, multi-select, typed), a dialog read from the screen; what
// each key does, and how it is laid out (detail folded past 15 rows, `f` full).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestPanel, cardOf, cardId, DETAIL_ROWS } from '../tui/request.js';
import { requestAnswer } from '../ui/activity-model.js';
import { rowText } from '../tui/screen.js';

const k = (id) => ({ id, name: id, ch: id.length === 1 ? id : undefined });
const row = (request) => ({ id: 's1', sessionId: 's1', host: 'box-a', activity: { state: 'needs-you', since: new Date(Date.now() - 12_000).toISOString(), request } });
const APPROVAL = { id: 'rq_1', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'rm -rf dist', detail: Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'), askedAt: new Date(Date.now() - 12_000).toISOString(), choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] };
const QUESTION = { id: 'rq_2', kind: 'question', tool: 'AskUserQuestion', title: 'Question', questions: [{ question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] }] };

test('an approval: △ title · tool and the age, the summary, the detail folded at 15 rows, [ allow ]   deny; y, n, arrows then Enter', () => {
  const m = cardOf(row(APPROVAL));
  assert.equal(m.mode, 'request'); assert.equal(cardId(m), 'rq:rq_1');
  const p = new RequestPanel().set(m);
  const rows = p.rows(80, 40);
  const text = rows.map(rowText);
  assert.match(text[0], /^ ┃ △ Bash command · Bash\s+asked 12s ago$/);
  assert.match(text[1], /^ ┃ rm -rf dist$/);
  assert.equal(text.filter((r) => /^ ┃ {3}line \d+$/.test(r)).length, DETAIL_ROWS);
  assert.ok(text.some((r) => r.includes('… 15 more lines · f full')));
  assert.match(text.at(-1), /^ ┃ \[ allow \] {4}deny {2}\s+y allow · n deny · ←\/→ Enter$/);
  assert.deepEqual(p.key(k('y')), { answer: 'allow' });
  assert.deepEqual(p.key(k('n')), { answer: 'deny' });
  assert.deepEqual(p.key(k('enter')), { answer: 'allow' }, 'Enter presses the button under the cursor: allow first');
  p.key(k('right')); assert.deepEqual(p.key(k('enter')), { answer: 'deny' });
  assert.deepEqual(p.key(k('escape')), { navigate: true }, 'Esc: NAVIGATE, the request stays pending');
  assert.deepEqual(p.key(k('f')), { moved: true }); assert.equal(p.full, true);
  assert.ok(p.rows(80, 40).filter((r) => /line \d+/.test(rowText(r))).length > DETAIL_ROWS, 'f shows the whole detail');
  assert.deepEqual(p.key(k('escape')), { moved: true }, 'Esc first folds it back');
  assert.deepEqual(requestAnswer(m, 'allow'), { id: 's1', request: 'rq_1', decision: 'allow' });
  const btn = p.rows(80, 40) && p.hits.find((h) => h.button === 1);
  assert.ok(btn && btn.x1 > btn.x0, 'a click region per button');
});

test('a question: digits pick, Enter on "type an answer" goes to the prompt, several questions are asked in turn', () => {
  const m = cardOf(row(QUESTION));
  const p = new RequestPanel().set(m);
  const text = p.rows(80, 20).map(rowText);
  assert.match(text[0], /^ ┃ \? Which color\?/);
  assert.ok(text.some((r) => /▸ 1 Red {2}warm/.test(r)) && text.some((r) => /2 Blue/.test(r)) && text.some((r) => /or type an answer/.test(r)));
  assert.deepEqual(p.key(k('2')), { answer: { answers: { 'Which color?': 'Blue' } } });
  p.key(k('down')); p.key(k('down'));
  assert.deepEqual(p.key(k('enter')), { type: true, question: 'Which color?' });
  assert.deepEqual(p.typed('green, please'), { answer: { answers: { 'Which color?': 'green, please' } } });
  const two = new RequestPanel().set(cardOf(row({ ...QUESTION, id: 'rq_3', questions: [...QUESTION.questions, { question: 'Which size?', options: [{ label: 'S' }, { label: 'L' }] }] })));
  assert.deepEqual(two.key(k('1')), { moved: true, next: true });
  assert.match(rowText(two.rows(80, 20)[0]), /Which size\? \(2\/2\)/);
  assert.deepEqual(two.key(k('2')), { answer: { answers: { 'Which color?': 'Red', 'Which size?': 'L' } } }, 'every answer at once');
  const multi = new RequestPanel().set(cardOf(row({ ...QUESTION, id: 'rq_4', questions: [{ ...QUESTION.questions[0], multiSelect: true }] })));
  multi.key(k('1')); multi.key(k('2'));
  assert.ok(multi.rows(80, 20).map(rowText).some((r) => r.includes('[x] Red')));
  assert.deepEqual(multi.key(k('enter')), { answer: { answers: { 'Which color?': ['Red', 'Blue'] } } });
});

test('a dialog read from the screen (an older daemon): its question, options and keys in the same panel, the hash kept', () => {
  const strip = { id: 's1', host: 'local', kind: 'session', lane: 'wait', answer: 'keys', screen: 'dialog', hash: 'h1', keys: ['1', '2', 'Enter', 'Escape'], dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'No' }] } };
  const m = cardOf(strip);
  assert.equal(m.mode, 'keys'); assert.equal(m.hash, 'h1');
  const p = new RequestPanel().set(m);
  const text = p.rows(80, 20).map(rowText);
  assert.match(text[0], /△ Do you want to proceed\?\s+on screen$/);
  assert.ok(text.some((r) => /❯ 1 Yes/.test(r)));
  assert.ok(text.some((r) => / Enter .* Esc /.test(r)), 'its keys as buttons');
  assert.deepEqual(p.key(k('2')), { keys: '2' });
  assert.deepEqual(p.key(k('enter')), { keys: '1' }, 'Enter starts on the highlighted option');
  p.key(k('right')); assert.deepEqual(p.key(k('enter')), { keys: '2' });
  assert.equal(cardOf({ ...strip, screen: null, answer: null, keys: [], dialog: null }), null, 'nothing a key answers: no panel');
  assert.equal(cardId(cardOf({ ...strip, hash: 'h2' })) !== cardId(m), true, 'a new screen is a new card');
});
