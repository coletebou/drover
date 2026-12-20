// core/activity.js: hook events into live activity and requests answered by id (docs/specs/2026-12-20-one-session.md).
// The behaviour each case pins was verified against Claude Code 2.1.353 in a private tmux server: a PermissionRequest
// hook that prints a decision while the dialog is up closes it; a local answer wins and the hook is not killed; the
// registry says "waiting" while a dialog is on screen. Synthetic payloads only; a fake clock and timers.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as act from '../core/activity.js';

let now = 1_797_000_000_000;
let timers = [];
const realDeps = { ...act._deps };
function fakeTime() {
  now = 1_797_000_000_000; timers = [];
  act._deps.now = () => now;
  act._deps.setTimeout = (fn, ms) => { const t = { fn, at: now + ms, unref() {} }; timers.push(t); return t; };
  act._deps.clearTimeout = (t) => { timers = timers.filter((x) => x !== t); };
}
async function tick(ms) {
  const until = now + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    const t = timers[0];
    if (!t || t.at > until) break;
    timers.shift(); now = t.at;
    await t.fn();
  }
  now = until;
}
const SID = '11111111-2222-4333-8444-555555555555';
const base = { session_id: SID, cwd: '/home/dev/app', transcript_path: '/home/dev/.claude/projects/x/s.jsonl', permission_mode: 'default' };
const perm = (tool_name, tool_input) => ({ ...base, hook_event_name: 'PermissionRequest', tool_name, tool_input, permission_suggestions: [] });
const ev = (hook_event_name, extra = {}) => ({ ...base, hook_event_name, ...extra });

beforeEach(() => { act._reset(); Object.assign(act._deps, realDeps); fakeTime(); act._deps.capture = null; act._deps.classify = null; });

describe('approvals', () => {
  test('a PermissionRequest becomes a request; allow resolves the waiting hook with the decision JSON', async () => {
    const r = act.ingest('claude', perm('Bash', { command: 'npm test', description: 'Run the tests' }), { wait: true });
    assert.equal(r.request.kind, 'approval');
    assert.equal(r.request.tool, 'Bash');
    assert.equal(r.request.summary, 'npm test');
    assert.match(r.request.detail, /npm test\n# Run the tests/);
    assert.equal(r.request.answer, 'hook');
    assert.equal(r.request.hash, r.request.id);
    assert.deepEqual(r.request.choices.map((c) => c.id), ['allow', 'deny']);
    assert.equal(act.activityOf(SID).state, 'needs-you');
    const a = act.answer(SID, r.request.id, { decision: 'allow', by: 'owner' });
    assert.deepEqual(a, { ok: true, via: 'hook', request: r.request.id, decision: 'allow' });
    assert.deepEqual(JSON.parse(await r.output), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    assert.equal(act.activityOf(SID).request, undefined);
    assert.match(act.answer(SID, r.request.id, { decision: 'deny' }).reason, /already settled \(answered by owner\)/);
  });
  test('deny carries the note, and interrupt when asked', async () => {
    const r = act.ingest('claude', perm('Write', { file_path: '/home/dev/app/x.txt', content: 'hi' }), { wait: true });
    act.answer(SID, r.request.id, { decision: 'deny', message: 'not that file', interrupt: true });
    assert.deepEqual(JSON.parse(await r.output).hookSpecificOutput.decision, { behavior: 'deny', message: 'not that file', interrupt: true });
  });
  test('a bad decision throws; an approval refuses answers', () => {
    const r = act.ingest('claude', perm('Bash', { command: 'ls' }), { wait: true });
    assert.throws(() => act.answer(SID, r.request.id, { decision: 'always' }), /allow or deny/);
    assert.equal(act.answer(SID, r.request.id, { answers: { q: 'a' } }).refused, true);
  });
});

describe('questions (AskUserQuestion)', () => {
  const ask = { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] }, { question: 'Which sizes?', header: 'Size', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }] }] };
  test('answers go back as updatedInput with the original input and the answers (multi-select joined)', async () => {
    const r = act.ingest('claude', perm('AskUserQuestion', ask), { wait: true });
    assert.equal(r.request.kind, 'question');
    assert.equal(r.request.title, 'Color');
    assert.deepEqual(r.request.questions[0].options, [{ label: 'Red', description: 'warm' }, { label: 'Blue' }]);
    assert.deepEqual(r.request.dialog.options, [{ n: 1, label: 'Red' }, { n: 2, label: 'Blue' }]);
    const a = act.answer(SID, r.request.id, { answers: { 'Which color?': 'Blue', 'Which sizes?': ['S', 'L'] } });
    assert.equal(a.ok, true);
    const d = JSON.parse(await r.output).hookSpecificOutput.decision;
    assert.equal(d.behavior, 'allow');
    assert.deepEqual(d.updatedInput.questions, ask.questions);
    assert.deepEqual(d.updatedInput.answers, { 'Which color?': 'Blue', 'Which sizes?': 'S, L' });
  });
  test('a question that is not asked, an allow, or an empty answer is refused', () => {
    const r = act.ingest('claude', perm('AskUserQuestion', ask), { wait: true });
    assert.equal(act.answer(SID, r.request.id, { answers: { 'Something else?': 'x' } }).refused, true);
    assert.equal(act.answer(SID, r.request.id, { decision: 'allow' }).refused, true);
    assert.throws(() => act.answer(SID, r.request.id, { answers: { 'Which color?': '' } }), /non-empty/);
  });
});

describe('a request settles when the session moves on, and its hook is told "no decision"', () => {
  for (const [name, next] of [
    ['PostToolUse of that tool', ev('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: {} })],
    ['Stop', ev('Stop')], ['UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'next' })], ['SessionEnd', ev('SessionEnd', { reason: 'exit' })],
  ]) {
    test(name, async () => {
      const r = act.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
      act.ingest('claude', next);
      assert.equal(await r.output, '');
      assert.equal(act.openRequest(SID), null);
    });
  }
  test('a new dialog means the one before was answered in the pane', async () => {
    const a = act.ingest('claude', perm('Bash', { command: 'one' }), { wait: true });
    const b = act.ingest('claude', perm('Bash', { command: 'two' }), { wait: true });
    assert.equal(await a.output, '');
    assert.equal(act.activityOf(SID).request.id, b.request.id);
  });
  test('the registry: busy or idle written after the request settles it; waiting or an older row does not', async () => {
    const r = act.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
    act.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now - 5000 });
    act.noteRow({ sessionId: SID, status: 'waiting', alive: true, statusUpdatedAt: now + 100 });
    assert.ok(act.openRequest(SID));
    assert.equal(act.activityOf(SID).state, 'needs-you');
    now += 4000;
    act.noteRow({ sessionId: SID, status: 'idle', alive: true, statusUpdatedAt: now });
    assert.equal(await r.output, '');
    assert.equal(act.activityOf(SID).state, 'idle');
  });
  test('a row without a timestamp settles nothing; a dead session settles everything', async () => {
    const r = act.ingest('claude', perm('Bash', { command: 'x' }), { wait: true });
    act.noteRow({ sessionId: SID, status: 'idle', alive: true });
    assert.ok(act.openRequest(SID));
    act.noteRow({ sessionId: SID, status: 'dead', alive: false });
    assert.equal(await r.output, '');
  });
  test('the same dialog reported twice (two hooks) is one request; both hooks get the answer', async () => {
    const a = act.ingest('claude', perm('Bash', { command: 'make' }), { wait: true });
    const b = act.ingest('claude', perm('Bash', { command: 'make' }), { wait: true });
    assert.equal(a.request.id, b.request.id);
    act.answer(SID, a.request.id, { decision: 'allow' });
    assert.equal(await a.output, await b.output);
    assert.match(await b.output, /allow/);
  });
});

describe('when no hook holds the request', () => {
  test('its wait ran out: answer says keys, with the key that answers the dialog', async () => {
    const r = act.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true, waitSec: 5 });
    await tick(5000);
    assert.equal(await r.output, '');
    assert.equal(act.activityOf(SID).request.answer, 'keys');
    const a = act.answer(SID, r.request.id, { decision: 'allow' });
    assert.equal(a.keys, true);
    assert.deepEqual(act.keysFor(a.request, a.decision), ['1']);
    assert.deepEqual(act.keysFor(a.request, { behavior: 'deny' }), ['Escape']);
  });
  test('an AskUserQuestion with one question maps to its option digit', () => {
    const r = act.ingest('claude', perm('AskUserQuestion', { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] }));
    const req = act.openRequest(SID, r.request.id);
    assert.deepEqual(act.keysFor(req, { behavior: 'allow', updatedInput: { answers: { Pick: 'B' } } }), ['2']);
  });
});

test('an older client\'s keys on a request become decisions', () => {
  const a = act.ingest('claude', perm('Bash', { command: 'x' }));
  const r = act.openRequest(SID, a.request.id);
  assert.deepEqual([act.decisionForKey(r, '1'), act.decisionForKey(r, 'Enter'), act.decisionForKey(r, '2'), act.decisionForKey(r, 'Escape'), act.decisionForKey(r, '7')], [{ decision: 'allow' }, { decision: 'allow' }, { decision: 'deny' }, { decision: 'deny' }, null]);
  act._reset();
  const q = act.ingest('claude', perm('AskUserQuestion', { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] }));
  const qr = act.openRequest(SID, q.request.id);
  assert.deepEqual(act.decisionForKey(qr, '2'), { answers: { Pick: 'B' } });
  assert.equal(act.decisionForKey(qr, 'Escape').decision, 'deny');
});

describe('activityOf', () => {
  test('the registry decides working and idle; the hook adds the turn and the tool', () => {
    act.ingest('claude', ev('UserPromptSubmit', { prompt: 'run the tests please' }));
    now += 1000;
    act.ingest('claude', ev('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' }));
    act.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now });
    const a = act.activityOf(SID);
    assert.equal(a.state, 'working');
    assert.equal(a.hooks, true);
    assert.equal(a.turn.prompt, 'run the tests please');
    assert.deepEqual([a.tool.name, a.tool.summary], ['Bash', 'npm test']);
  });
  test('waiting with no hook is needs-you from the registry, with no request', () => {
    act.noteRow({ sessionId: 'other', status: 'waiting', alive: true, statusUpdatedAt: now });
    assert.deepEqual(act.activityOf('other'), { state: 'needs-you', since: new Date(now).toISOString(), source: 'registry' });
  });
  test('shell is idle with a background job; dead is ended; a failed turn is error until the next prompt', () => {
    act.noteRow({ sessionId: 'a', status: 'shell', alive: true, statusUpdatedAt: now });
    assert.deepEqual([act.activityOf('a').state, act.activityOf('a').background], ['idle', 1]);
    act.noteRow({ sessionId: 'b', status: 'dead', alive: false });
    assert.equal(act.activityOf('b').state, 'ended');
    act.ingest('claude', ev('StopFailure', { error: { message: 'API Error: 429 rate limited' } }));
    act.noteRow({ sessionId: SID, status: 'idle', alive: true, statusUpdatedAt: now });
    assert.deepEqual([act.activityOf(SID).state, act.activityOf(SID).error.kind], ['error', 'limit']);
    act.ingest('claude', ev('UserPromptSubmit', { prompt: 'again' }));
    act.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now + 10 });
    assert.equal(act.activityOf(SID).state, 'working');
  });
  test('nothing known: null', () => { assert.equal(act.activityOf('nope'), null); });
});

describe('the screen backstop', () => {
  test('a pane that shows no dialog after the grace settles the request; a dialog or an unreadable screen does not', async () => {
    let state = 'dialog';
    act._deps.capture = async () => 'screen';
    act._deps.classify = () => ({ state });
    act.noteRow({ sessionId: SID, status: 'waiting', alive: true, statusUpdatedAt: now, tmux: 'work:@3.%7' });
    const r = act.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
    await tick(4000);
    assert.ok(act.openRequest(SID), 'a dialog on screen keeps it');
    state = 'unknown';
    await tick(2000);
    assert.ok(act.openRequest(SID), 'a screen it cannot read keeps it');
    state = 'busy';
    await tick(2000);
    assert.equal(await r.output, '');
    assert.equal(act.openRequest(SID), null);
  });
});

test('changes are announced once per burst, a new request at once', async () => {
  const seen = [];
  act.onChange((c) => seen.push(c.activity?.state ?? null));
  act.ingest('claude', perm('Bash', { command: 'x' }));
  assert.deepEqual(seen, ['needs-you']);
  act.ingest('claude', ev('Stop'));
  act.ingest('claude', ev('UserPromptSubmit', { prompt: 'p' }));
  await tick(300);
  assert.equal(seen.length, 2);
});

test('what a request shows is redacted and cut', () => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const r = act.ingest('claude', perm('Bash', { command: `curl -H "Authorization: token ${secret}" https://example.com`, description: 'x'.repeat(10) }));
  assert.ok(!JSON.stringify(r.request).includes(secret));
  const w = act.ingest('claude', perm('Write', { file_path: '/home/dev/app/big.txt', content: 'y'.repeat(20_000) }));
  assert.ok(w.request.detail.length <= act.DETAIL_MAX);
  assert.ok(!('input' in w.request), 'the raw input never leaves the daemon');
});

test('payloads that are not a hook event are refused', () => {
  assert.throws(() => act.ingest('claude', null), /payload/);
  assert.throws(() => act.ingest('claude', { hook_event_name: 'Stop' }), /session_id/);
  assert.throws(() => act.ingest('claude', { session_id: SID }), /hook_event_name/);
  assert.throws(() => act.ingest('claude', { session_id: SID, hook_event_name: 'PermissionRequest' }), /tool_name/);
});
