import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, safeMessage } from '../lib/api.js';
import { deliveryError, replyState, replyTone } from '../lib/board.js';
import { normalizeBoard, normalizeSummary, engineLabel, followableClaude, workingStrip } from '../lib/summary.js';
import { canIncrement, mergeTranscript } from '../lib/transcript.js';
import { toolGroupLabel } from '../lib/chat.js';
import { pressKey, UNSUPPORTED } from '../lib/answer.js';
import { approvalOutcome, canQuickApprove } from '../lib/approval.js';
import { openPanelWindow, openSessionPanel } from '../ext/panel.js';

const approval = { id: 'ap_000000000001', bot: 'demo', question: 'Continue?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }], complete: true };
const strip = { id: 'a', host: 'local', kind: 'window', engine: 'cursor', lane: 'wait', answer: 'approval', approval, unread: 2, moreApprovals: 1,
  reported: true, statusStale: true, statusReconciled: { from: 'busy', why: 'The screen is idle.' } };

test('board and summary preserve engine-specific metadata and window strips', () => {
  const board = normalizeBoard({ strips: [strip] }).strips[0];
  const summary = normalizeSummary({ waiting: [strip] }).waiting[0];
  for (const row of [board, summary]) {
    for (const field of ['reported', 'unread', 'moreApprovals', 'statusStale', 'statusReconciled', 'engine', 'answer']) {
      assert.deepEqual(row[field], strip[field]);
    }
    assert.equal(row.approval.id, approval.id);
    assert.equal(engineLabel(row.engine), 'Cursor');
  }
  assert.equal(board.kind, 'window');
  assert.equal(engineLabel('antigravity'), 'AGY');
  assert.equal(workingStrip({ lane: 'work' }), true);
  assert.equal(workingStrip({ lane: 'idle', status: 'busy' }), false);
});

test('only live local interactive Claude targets qualify for the follower', () => {
  const t = { id: 'demo', engine: 'claude', host: 'local' };
  const transcript = { engine: 'claude' };
  assert.equal(followableClaude(t, null, null, true), false);
  assert.equal(followableClaude(t, null, transcript, true), true);
  assert.equal(followableClaude(t, { kind: 'window', id: 'demo', tmux: 'dev:1' }, transcript, true), true);
  assert.equal(followableClaude(t, { kind: 'window', id: 'demo', tmux: 'demo' }, transcript, true), false);
  assert.equal(followableClaude(t, { entrypoint: 'sdk-cli' }, transcript, true), false);
  assert.equal(followableClaude(t, null, transcript, false), false);
  assert.equal(followableClaude(t, null, { engine: 'claude', headless: true }, true), false);
  assert.equal(followableClaude({ ...t, host: 'box-b' }, null, transcript, true), false);
  for (const engine of ['antigravity', 'codex', 'hermes', 'grok', 'cursor']) {
    assert.equal(followableClaude({ ...t, engine }, null, { engine }, true), false);
  }
});

test('Antigravity numeric step IDs, including zero, dedupe and Hermes keeps cursor history', () => {
  for (const engine of ['antigravity', 'hermes', 'claude']) {
    const from = (id, text) => ({ id, role: 'assistant', text });
    const first = mergeTranscript(null, { engine, offset: 2, turns: [from(0, 'First'), from(1, 'Typing')] });
    assert.equal(canIncrement(first), true);
    assert.equal(first.turns[0].id, '0');
    const next = mergeTranscript(first, { engine, offset: 3, turns: [from(1, 'Complete'), from(2, 'Last')] }, { since: 2 });
    assert.deepEqual(next.turns.map((t) => [t.id, t.text]), [['0', 'First'], ['1', 'Complete'], ['2', 'Last']]);
    assert.equal(canIncrement({ ...next, headless: true }), false);
  }
  assert.equal(canIncrement({ engine: 'codex', offset: 3 }), false);
});

test('Antigravity and Hermes tool names group by action', () => {
  const names = ['run_command', 'terminal', 'view_file', 'read_file', 'replace_file_content', 'patch', 'grep_search', 'search_files', 'read_url_content', 'web_extract', 'delegate_task', 'todo'];
  assert.equal(toolGroupLabel(names.map((name) => ({ name }))), 'Ran 2 commands, read 2 files, edited 2 files, searched 2 times, fetched 2 pages, ran 1 agent, updated the todo list');
});

test('a Hermes reported prompt never falls back to a pane', async () => {
  const calls = [];
  const client = { op: async (op, args) => {
    calls.push({ op, args });
    if (op === 'sessions.answer') throw new Error('unknown op sessions.answer');
    return { ok: true };
  } };
  const dialog = { id: 'demo', keys: ['1'], hash: 'shown', tmux: 'dev:1' };
  assert.equal(await pressKey(client, { ...dialog, reported: true }, '1'), UNSUPPORTED);
  assert.deepEqual(calls.map((x) => x.op), ['sessions.answer']);
  assert.equal((await pressKey(client, dialog, '1')).ok, true);
  assert.deepEqual(calls.at(-1), { op: 'tmux.answer', args: { target: 'dev:1', host: 'local', key: '1', actor: 'chrome', expect: 'shown' } });
});

test('reply outcomes distinguish offline and busy queues, handoff targets and slash warnings', () => {
  const id = '11111111-aaaa-4bbb-8ccc-000000000002';
  const warning = replyState(null, { type: 'ok', result: { warning: 'Sent as a message. Use the pane to run commands.', resolvedTo: { id } } });
  assert.match(warning.message, new RegExp(id));
  assert.match(warning.message, /Use the pane/);
  assert.equal(replyTone(warning), 'warn');
  assert.equal(replyState(null, { type: 'ok', result: { queued: true } }).message, 'Queued for delivery');
  assert.equal(replyState(null, { type: 'ok', result: { queuedBehindTurn: true } }).message, 'Queued: the session is busy');
  const message = 'x '.repeat(115) + `Found ${id} on box-b. Resend there.`;
  assert.equal(safeMessage(message), message);
  assert.equal(safeMessage('x '.repeat(250)).length, 450);
  assert.equal(safeMessage('x'.repeat(32)), '[redacted]');
  assert.equal(deliveryError({ message: 'Session not found', elsewhere: [{ host: 'box-b' }] }), 'Session not found Try box-b.');
});

test('short complete approvals can be answered inline, details and posts require Review, and outcomes are accurate', () => {
  assert.equal(canQuickApprove(approval), true);
  for (const change of [{ complete: undefined }, { complete: false }, { details: 'Entire terms' }, { kind: 'post' }]) {
    assert.equal(canQuickApprove({ ...approval, ...change }), false);
  }
  assert.equal(approvalOutcome({ status: 'decided', outcome: { ok: true } }), 'Decision recorded. Posted.');
  assert.match(approvalOutcome({ status: 'decided', outcome: { unknown: true } }), /unconfirmed/);
  assert.match(approvalOutcome({ status: 'decided', delivery: { queued: true } }), /queued/);
});

test('approval read and answer use authenticated HTTP routes and preserve conflict status', async () => {
  const requests = [];
  const client = createClient({
    baseUrl: 'http://box-a:7337', token: 'test-token',
    fetch: async (url, init) => {
      requests.push({ url, init });
      return init.method === 'GET'
        ? Response.json({ ok: true, result: { items: [approval] } })
        : Response.json({ ok: false, error: 'Already answered' }, { status: 409 });
    },
  });
  assert.deepEqual(await client.readApproval(approval.id), approval);
  await assert.rejects(client.answerApproval(approval.id, 1, 'chrome'), { status: 409, message: 'Already answered' });
  assert.equal(new URL(requests[0].url).pathname, '/api/approvals');
  assert.equal(new URL(requests[0].url).searchParams.get('id'), approval.id);
  assert.equal(requests[0].init.headers.authorization, 'Bearer test-token');
  assert.equal(new URL(requests[1].url).pathname, '/api/approvals/answer');
  assert.deepEqual(JSON.parse(requests[1].init.body), { id: approval.id, choice: 1, via: 'chrome' });
});

test('detached Chat opens after the storage handoff, and detached Prompts keeps its mode', async (t) => {
  const events = [];
  let store;
  globalThis.chrome = {
    storage: { session: { set: (writes) => new Promise((resolve) => { store = () => { events.push(writes); resolve(); }; }) } },
    runtime: { getURL: (url) => `https://extension.invalid/${url}` },
    windows: { create: async ({ url }) => { events.push(new URL(url)); } },
  };
  t.after(() => { delete globalThis.chrome; });
  const opening = openSessionPanel({}, { id: 'demo', host: 'local', engine: 'hermes' }, 'draft');
  assert.deepEqual(events, []);
  store();
  await opening;
  assert.equal(events[0].panelMode, 'chat');
  assert.equal(events[0].draft.text, 'draft');
  assert.equal(events[1].searchParams.get('mode'), 'chat');
  assert.equal(events[1].searchParams.get('id'), 'demo');
  await openPanelWindow(null, 'prompts');
  assert.equal(events[2].search, '?mode=prompts');
  chrome.windows.create = async () => { throw new Error('Popup windows are unavailable'); };
  chrome.tabs = { create: async ({ url }) => { events.push(new URL(url)); } };
  await openPanelWindow({ id: 'manager' });
  assert.equal(events[3].searchParams.get('id'), 'manager');
  assert.equal(events[3].searchParams.get('mode'), 'chat');
});
