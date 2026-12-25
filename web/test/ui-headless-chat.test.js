// A headless Codex reply in the browser's chat: the daemon lists every streamed piece (item/agentMessage/delta) as a
// turn marked delta: true, then the whole message (item/completed). The chat shows the message once. Driven through
// sessions.transcript over the events the daemon records, and merged poll by poll as the drawer does.
import './isolate-cache.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = await mkdtemp(path.join(tmpdir(), 'drover-hc-'));
await mkdir(path.join(dir, 'state'));
process.env.DROVER_STATE = path.join(dir, 'state');   // no daemon.json: every read stays in this process
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
process.env.OPENCLAW_MANAGER_STATE_DIR = path.join(dir, 'openclaw');
process.env.CODEX_HOME = path.join(dir, 'codex-home');
process.env.HERMES_HOME = path.join(dir, 'hermes-home');
process.env.DROVER_EVENTS = path.join(dir, 'events.jsonl');
process.env.DROVER_DOTFILES = path.join(dir, 'dotfiles');
process.env.DROVER_HOST = 'testbox';
const api = await import('../core/api.js');
const launch = await import('../core/launch.js');
const { mergeTurns, rebase, chatItems } = await import('../ui/chat-model.js');
after(() => rm(dir, { recursive: true, force: true }));

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (ms) => new Date(T0 + ms).toISOString();
const threadId = 'thr-1';
const delta = (ms, text, itemId = 'msg-1') => ({ ts: at(ms), type: 'item/agentMessage/delta', params: { threadId, turnId: 't-1', itemId, delta: text } });
const whole = (ms, text, id = 'msg-1') => ({ ts: at(ms), type: 'item/completed', params: { threadId, turnId: 't-1', item: { type: 'agentMessage', id, text } } });
const said = (items) => items.map((i) => [i.kind, i.text]);

/**
 * The turns the drawer holds after reading the thread once per step (each step: the events recorded so far). A step
 * whose index is in `full` is a whole read again: the drawer back on Chat from another tab, or a stream reconnect.
 */
async function polled(steps, { full = [] } = {}) {
  const entry = { id: 'cx-1', engine: 'codex', name: 'codex-headless', cwd: '/w', profile: 'p', model: null, status: 'busy', startedAt: at(0), threadId, events: [], subscribers: new Set() };
  launch.headless.set(entry.id, entry);
  try {
    let turns = [];
    for (const [i, events] of steps.entries()) {
      entry.events.push(...events);
      const r = await api.dispatchLocal('sessions.transcript', { id: entry.id, since: i, limit: 300 });
      turns = i && !full.includes(i) && r.offset ? mergeTurns(turns, r.turns) : rebase(turns, r.turns);   // ui/drawer.js #loadChat
    }
    return turns;
  } finally { launch.headless.delete(entry.id); }
}

test('a streamed Codex reply shows once, as the whole message', async () => {
  const pieces = ['The', ' tests', ' pass', '.'];
  const steps = [
    [{ ts: at(0), type: 'user', text: 'run the tests' }, delta(10, pieces[0]), delta(20, pieces[1])],
    [delta(30, pieces[2]), delta(40, pieces[3]), whole(50, pieces.join(''))],
    [{ ts: at(60), type: 'user', text: 'thanks' }, whole(70, 'Any time.', 'msg-2')],
  ];
  const want = [['user', 'run the tests'], ['assistant', 'The tests pass.'], ['user', 'thanks'], ['assistant', 'Any time.']];
  assert.deepEqual(said(chatItems(await polled(steps))), want);
  // An export reads the transcript once and shows it without merging.
  const entry = { id: 'cx-2', engine: 'codex', cwd: '/w', status: 'idle', startedAt: at(0), threadId, events: steps.flat(), subscribers: new Set() };
  launch.headless.set(entry.id, entry);
  try { assert.deepEqual(said(chatItems((await api.dispatchLocal('sessions.transcript', { id: 'cx-2' })).turns)), want); } finally { launch.headless.delete('cx-2'); }
});

test('a long streamed reply does not push the question out of the turns the drawer shows', async () => {
  const words = Array.from({ length: 450 }, (_, i) => `word${i} `);
  const turns = await polled([
    [{ ts: at(0), type: 'user', text: 'explain it' }],
    words.slice(0, 250).map((w, i) => delta(10 + i, w)),
    words.slice(250).map((w, i) => delta(300 + i, w)),
    [whole(900, words.join(''))],
  ]);
  assert.deepEqual(said(chatItems(turns.slice(-400))), [['user', 'explain it'], ['assistant', words.join('')]]);   // ui/drawer.js #updateChat
});

// The daemon answers with the session's last 300 events, pieces included, so a long reply fills a whole read.
const history = [{ ts: at(0), type: 'user', text: 'first question' }, whole(5, 'First answer.', 'msg-0'), { ts: at(6), type: 'user', text: 'explain it' }];
const many = (from, n) => Array.from({ length: n }, (_, i) => delta(from + i, `word${from + i} `));
const known = [['user', 'first question'], ['assistant', 'First answer.'], ['user', 'explain it']];

test('a full read that holds nothing but streamed pieces keeps the conversation already shown', async () => {
  const turns = await polled([history, many(10, 200), many(210, 200)], { full: [2] });
  assert.deepEqual(said(chatItems(turns)), known);
});

test('a full read that holds pieces and the whole message keeps what came before and adds the message', async () => {
  const steps = [history, many(10, 200), [...many(210, 200), whole(900, 'The whole answer.')]];
  assert.deepEqual(said(chatItems(await polled(steps, { full: [2] }))), [...known, ['assistant', 'The whole answer.']]);
  // Read whole again, then polled: still one copy of everything.
  assert.deepEqual(said(chatItems(await polled([...steps, [], []], { full: [2, 3] }))), [...known, ['assistant', 'The whole answer.']]);
});

test('a message sent while a full read is under way stays under the older turns the read brings', async () => {
  const entry = { id: 'cx-3', engine: 'codex', cwd: '/w', status: 'busy', startedAt: at(0), threadId, events: [{ ts: at(0), type: 'user', text: 'old q' }, whole(5, 'old a', 'msg-0'), ...many(10, 20)], subscribers: new Set() };
  launch.headless.set(entry.id, entry);
  try {
    const echo = { role: 'user', text: 'my new question', ts: at(100), local: true, localId: 'local:1' };   // sent from here, not in the read
    const read = async () => (await api.dispatchLocal('sessions.transcript', { id: entry.id, limit: 300 })).turns;
    const old = [['user', 'old q'], ['assistant', 'old a']];
    let turns = rebase([echo], await read());   // the first read of a chat just opened
    assert.deepEqual(said(chatItems(turns)), [...old, ['user', 'my new question']]);
    // The reply that was streaming completes before the message reaches the session: a full read brings it above the echo.
    entry.events.push(whole(200, 'streamed a'));
    turns = rebase(turns, await read());
    assert.deepEqual(said(chatItems(turns)), [...old, ['assistant', 'streamed a'], ['user', 'my new question']]);
  } finally { launch.headless.delete(entry.id); }
});
