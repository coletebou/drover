// core/requests.js: requests answered by id (docs/specs/2026-12-20-one-agent.md "Answers by request id"). The
// behaviour each case pins was verified against Claude Code 2.1.353 in a private tmux server: a PermissionRequest hook
// that prints a decision while the dialog is up closes it; a local answer wins and the hook is not killed; the registry
// says "waiting" while a dialog is on screen. Synthetic payloads only; a fake clock and timers.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as rq from '../core/requests.js';
import { dialogRegion } from '../core/tmux.js';
import { bashDialog, writeDialog, questionDialog, conversation } from './dialog-screens.js';

let now = 1_797_000_000_000;
let timers = [];
const realDeps = { ...rq._deps };
function fakeTime() {
  now = 1_797_000_000_000; timers = [];
  rq._deps.now = () => now;
  rq._deps.setTimeout = (fn, ms) => { const t = { fn, at: now + ms, unref() {} }; timers.push(t); return t; };
  rq._deps.clearTimeout = (t) => { timers = timers.filter((x) => x !== t); };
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
/** A report as core/agent-reports.js parses it: at in ms (report.sh writes whole seconds). */
const report = (event, extra = {}) => ({ session: SID, state: 'idle', event, at: Math.floor(now / 1000) * 1000, ...extra });

beforeEach(() => { rq._reset(); Object.assign(rq._deps, realDeps); fakeTime(); rq._deps.capture = null; rq._deps.classify = null; });

describe('approvals', () => {
  test('a PermissionRequest becomes a request; allow resolves the waiting hook with the decision JSON', async () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'npm test', description: 'Run the tests' }), { wait: true });
    assert.equal(r.request.kind, 'approval');
    assert.equal(r.request.tool, 'Bash');
    assert.equal(r.request.summary, 'npm test');
    assert.match(r.request.detail, /npm test\n# Run the tests/);
    assert.equal(r.request.answer, 'hook');
    assert.equal(r.request.hash, r.request.id);
    assert.match(r.request.id, rq.REQUEST_ID);
    assert.deepEqual(r.request.choices.map((c) => c.id), ['allow', 'deny']);
    assert.deepEqual(r.request.dialog.options, [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }]);
    assert.equal(rq.forSession(SID).id, r.request.id);
    const a = rq.answer(SID, r.request.id, { decision: 'allow', by: 'owner' });
    assert.deepEqual(a, { ok: true, via: 'hook', request: r.request.id, decision: 'allow' });
    assert.deepEqual(JSON.parse(await r.output), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    assert.equal(rq.forSession(SID), null);
    assert.match(rq.answer(SID, r.request.id, { decision: 'deny' }).reason, /already settled \(answered by owner\)/);
  });
  test('deny carries the note, and interrupt when asked; an approval never carries input', async () => {
    const r = rq.ingest('claude', perm('Write', { file_path: '/home/dev/app/x.txt', content: 'hi' }), { wait: true });
    rq.answer(SID, r.request.id, { decision: 'deny', message: 'not that file', interrupt: true });
    assert.deepEqual(JSON.parse(await r.output).hookSpecificOutput.decision, { behavior: 'deny', message: 'not that file', interrupt: true });
    const b = rq.ingest('claude', perm('Bash', { command: 'ls' }), { wait: true });
    rq.answer(SID, b.request.id, { decision: 'allow' });
    assert.equal('updatedInput' in JSON.parse(await b.output).hookSpecificOutput.decision, false, 'allow sends no input: a client cannot rewrite the command');
  });
  test('a bad decision throws; an approval refuses answers (the only way to send input)', () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'ls' }), { wait: true });
    assert.throws(() => rq.answer(SID, r.request.id, { decision: 'always' }), /allow or deny/);
    assert.equal(rq.answer(SID, r.request.id, { answers: { q: 'a' } }).refused, true);
  });
});

describe('questions (AskUserQuestion)', () => {
  const ask = { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }] }, { question: 'Which sizes?', header: 'Size', multiSelect: true, options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }] }] };
  test('answers go back as updatedInput with the original input and the answers (multi-select joined)', async () => {
    const r = rq.ingest('claude', perm('AskUserQuestion', ask), { wait: true });
    assert.equal(r.request.kind, 'question');
    assert.equal(r.request.title, 'Color');
    assert.deepEqual(r.request.questions[0].options, [{ label: 'Red', description: 'warm' }, { label: 'Blue' }]);
    assert.deepEqual(r.request.dialog.options, [{ n: 1, label: 'Red' }, { n: 2, label: 'Blue' }]);
    const a = rq.answer(SID, r.request.id, { answers: { 'Which color?': 'Blue', 'Which sizes?': ['S', 'L'] } });
    assert.equal(a.ok, true);
    const d = JSON.parse(await r.output).hookSpecificOutput.decision;
    assert.equal(d.behavior, 'allow');
    assert.deepEqual(d.updatedInput.questions, ask.questions);
    assert.deepEqual(d.updatedInput.answers, { 'Which color?': 'Blue', 'Which sizes?': 'S, L' });
  });
  test('a question that is not asked, an allow, or an empty answer is refused', () => {
    const r = rq.ingest('claude', perm('AskUserQuestion', ask), { wait: true });
    assert.equal(rq.answer(SID, r.request.id, { answers: { 'Something else?': 'x' } }).refused, true);
    assert.equal(rq.answer(SID, r.request.id, { decision: 'allow' }).refused, true);
    assert.throws(() => rq.answer(SID, r.request.id, { answers: { 'Which color?': '' } }), /non-empty/);
  });
});

describe('two prompts at once (parallel subagents)', () => {
  test('a new prompt keeps the one before it open; each is answered by its own id', async () => {
    const a = rq.ingest('claude', perm('Bash', { command: 'one' }), { wait: true });
    const b = rq.ingest('claude', perm('Bash', { command: 'two' }), { wait: true });
    assert.notEqual(a.request.id, b.request.id);
    assert.equal(rq.forSession(SID).id, a.request.id, 'the oldest is the one shown first');
    assert.equal(rq.list()[SID].open, 2);
    rq.answer(SID, b.request.id, { decision: 'deny' });
    assert.match(await b.output, /deny/);
    rq.answer(SID, a.request.id, { decision: 'allow' });
    assert.match(await a.output, /allow/);
  });
  test('busy after the dialogs settles the oldest only: one dialog was answered', async () => {
    const a = rq.ingest('claude', perm('Bash', { command: 'one' }), { wait: true });
    now += 100;
    const b = rq.ingest('claude', perm('Bash', { command: 'two' }), { wait: true });
    now += 1000;
    rq.noteRow({ sessionId: SID, status: 'waiting', alive: true, statusUpdatedAt: now });   // the dialogs are up
    now += 1000;
    rq.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now });      // one answered in the pane
    assert.equal(await a.output, '');
    assert.equal(rq.forSession(SID).id, b.request.id);
  });
  test('busy with no dialog shown since the request (its parent still working, background agents asking) releases nothing', () => {
    rq.ingest('claude', perm('Bash', { command: 'touch e' }), { wait: true });
    now += 2000;
    rq.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now });
    assert.ok(rq.openRequest(SID));
  });
  test('a subagent\'s prompt (agent_id) is recorded but never held: its dialog is drawn only once the hook returns', async () => {
    const r = rq.ingest('claude', { ...perm('Bash', { command: 'touch sub' }), agent_id: 'a1d941ad122c12a24', agent_type: 'general-purpose' }, { wait: true });
    assert.equal(await r.output, '', 'the hook returns at once');
    const pr = rq.forSession(SID);
    assert.deepEqual([pr.id, pr.answer, pr.from], [r.request.id, 'keys', 'the general-purpose agent']);
    const a = rq.answer(SID, pr.id, { decision: 'allow' });
    assert.equal(a.keys, true, 'answered with the dialog\'s own keys');
    const other = rq.ingest('claude', { ...perm('Bash', { command: 'touch sub2' }), agent_id: 'b2', agent_type: 'general-purpose' }, { wait: true });
    assert.equal(rq.settle(SID, 'answered with keys', { only: pr.id }), 1, 'the one answered, and no other');
    assert.equal(rq.forSession(SID).id, other.request.id);
    // Its result reaching the parent is a new prompt there: the other subagent's dialog is still up.
    now += 1500;
    rq.noteReport(SID, report('prompt', { state: 'working' }));
    rq.ingest('claude', ev('UserPromptSubmit', { prompt: '<task-notification>' }));
    assert.equal(rq.forSession(SID).id, other.request.id);
  });
  test('the same dialog reported twice (two hooks) is one request; both hooks get the answer', async () => {
    const a = rq.ingest('claude', perm('Bash', { command: 'make' }), { wait: true });
    const b = rq.ingest('claude', perm('Bash', { command: 'make' }), { wait: true });
    assert.equal(a.request.id, b.request.id);
    rq.answer(SID, a.request.id, { decision: 'allow' });
    assert.equal(await a.output, await b.output);
    assert.match(await b.output, /allow/);
  });
});

describe('a request settles when the session moves on, and its hook is told "no decision"', () => {
  for (const [name, next] of [
    ['PostToolUse of that tool', ev('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: {} })],
    ['Stop', ev('Stop')], ['UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'next' })], ['SessionEnd', ev('SessionEnd', { reason: 'exit' })],
  ]) {
    test(`a posted ${name}`, async () => {
      const r = rq.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
      rq.ingest('claude', next);
      await tick(rq.SETTLE_MS);   // a Stop settles after the grace (background agents may still ask)
      assert.equal(await r.output, '');
      assert.equal(rq.openRequest(SID), null);
    });
  }
  for (const [event, how] of [['stop', 'the turn ended'], ['prompt', 'a new prompt'], ['failed', 'the turn failed'], ['interrupt', 'interrupted'], ['idle', 'the turn ended']]) {
    test(`its report moved on: ${event}`, async () => {
      const r = rq.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
      now += 1500;
      rq.noteReport(SID, report(event));
      await tick(rq.SETTLE_MS);
      assert.equal(await r.output, '');
      assert.equal(rq.list()[SID].history.at(-1).how, how);
    });
  }
  test('a turn that ended while the registry says a dialog is up (background subagents ask on) releases nothing', async () => {
    rq.noteRow({ sessionId: SID, status: 'waiting', alive: true, statusUpdatedAt: now, tmux: 'w:@1.%1' });
    const a = rq.ingest('claude', perm('Bash', { command: 'touch a' }), { wait: true });
    const b = rq.ingest('claude', perm('Bash', { command: 'touch b' }), { wait: true });
    now += 1500;
    rq.noteReport(SID, report('stop'));
    await tick(rq.SETTLE_MS);
    assert.equal(rq.list()[SID].open, 2, 'the parent\'s Stop: its subagents\' dialogs are still up');
    // The registry going idle (the dialogs went) settles them, after the grace.
    now += 1000;
    rq.noteRow({ sessionId: SID, status: 'idle', alive: true, statusUpdatedAt: now });
    await tick(rq.SETTLE_MS);
    assert.equal(await a.output, '');
    assert.equal(await b.output, '');
  });
  test('its report went away: the session ended', async () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'x' }), { wait: true });
    rq.noteReport(SID, null);
    assert.equal(await r.output, '');
  });
  test('a question answered in the pane: the answered report settles it; the permission report (its own) does not', async () => {
    const r = rq.ingest('claude', perm('AskUserQuestion', { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] }), { wait: true });
    assert.equal(rq.noteReport(SID, report('permission', { state: 'blocked', message: 'AskUserQuestion' })), 0);
    now += 1500;
    assert.equal(rq.noteReport(SID, report('answered', { state: 'working', message: 'AskUserQuestion' })), 1);
    assert.equal(await r.output, '');
  });
  test('a report from before the request never settles it', () => {
    now += 10_000;
    const old = report('prompt', { at: now - 5000 });
    rq.ingest('claude', perm('Bash', { command: 'x' }), { wait: true });
    assert.equal(rq.noteReport(SID, old), 0);
    assert.ok(rq.openRequest(SID));
  });
  test('the registry: busy or idle written after the request settles it; waiting or an older row does not', async () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
    rq.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now - 5000 });
    rq.noteRow({ sessionId: SID, status: 'waiting', alive: true, statusUpdatedAt: now + 100 });
    assert.ok(rq.openRequest(SID));
    now += 4000;
    rq.noteRow({ sessionId: SID, status: 'idle', alive: true, statusUpdatedAt: now });
    await tick(rq.SETTLE_MS);
    assert.equal(await r.output, '');
    assert.equal(rq.list()[SID].history.at(-1).how, 'its status went idle');
  });
  test('background agents: their hooks fire, the parent stops (idle a moment), then their dialog is drawn: the requests stay', async () => {
    rq.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now, tmux: 'w:@1.%1' });
    rq.ingest('claude', perm('Bash', { command: 'touch c' }), { wait: true });
    rq.ingest('claude', perm('Bash', { command: 'touch d' }), { wait: true });
    now += 700;
    rq.noteRow({ sessionId: SID, status: 'idle', alive: true, statusUpdatedAt: now });
    rq.noteReport(SID, report('stop'));
    await tick(400);
    rq.noteRow({ sessionId: SID, status: 'waiting', alive: true, statusUpdatedAt: now });
    await tick(rq.SETTLE_MS * 2);
    assert.equal(rq.list()[SID].open, 2, 'a waiting status inside the grace keeps both');
  });
  test('a row without a timestamp settles nothing; a dead session settles everything', async () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'x' }), { wait: true });
    rq.noteRow({ sessionId: SID, status: 'idle', alive: true });
    assert.ok(rq.openRequest(SID));
    rq.noteRow({ sessionId: SID, status: 'dead', alive: false });
    assert.equal(await r.output, '');
  });
});

describe('when no hook holds the request', () => {
  test('its wait ran out: answer says keys, with the key that answers the dialog', async () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true, waitSec: 5 });
    await tick(5000);
    assert.equal(await r.output, '');
    assert.equal(rq.forSession(SID).answer, 'keys');
    const a = rq.answer(SID, r.request.id, { decision: 'allow' });
    assert.equal(a.keys, true);
    assert.deepEqual(rq.keysFor(a.request, a.decision), ['1']);
    assert.deepEqual(rq.keysFor(a.request, { behavior: 'deny' }), ['Escape']);
  });
  test('the hook went away (cancel): the request stays, answered with keys', async () => {
    const r = rq.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
    r.cancel();
    assert.equal(await r.output, '');
    assert.equal(rq.forSession(SID).answer, 'keys');
  });
  test('an AskUserQuestion with one question maps to its option digit', () => {
    const r = rq.ingest('claude', perm('AskUserQuestion', { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] }));
    const req = rq.openRequest(SID, r.request.id);
    assert.deepEqual(rq.keysFor(req, { behavior: 'allow', updatedInput: { answers: { Pick: 'B' } } }), ['2']);
  });
});

describe('which dialog a pane shows: the one a key typed there answers', () => {
  const req = (tool, input) => rq.openRequest(SID, rq.ingest('claude', perm(tool, input)).request.id);
  const is = (r, screen) => rq.dialogIs(r, dialogRegion(screen));

  test('a command: the whole of it, between the dialog\'s rules, never the conversation that echoes other calls', () => {
    const push = req('Bash', { command: 'git push origin feat/x' });
    const test2 = req('Bash', { command: 'npm test' });
    // The conversation above shows both calls; the dialog shows one.
    const above = conversation('Bash(git push origin feat/x)', 'Bash(npm test)');
    assert.equal(is(push, bashDialog('git push origin feat/x', 'Push the branch', { above })), true);
    assert.equal(is(test2, bashDialog('git push origin feat/x', 'Push the branch', { above })), false, 'npm test is only in the conversation');
    // A command another one starts with is not it: "npm test" is not "npm test --watch".
    assert.equal(is(test2, bashDialog('npm test --watch')), false);
    assert.equal(is(req('Bash', { command: 'npm test --watch' }), bashDialog('npm test')), false);
    // Wrapped across lines, indented, with the home folder as the dialog shows it (the summary says ~).
    const long = `cd /Users/dev/code/app && ${'node scripts/check.mjs --all --strict '.repeat(4)}`;
    assert.equal(is(req('Bash', { command: long }), bashDialog(long)), true);
    assert.equal(is(req('Bash', { command: `${long} --and-more-after-the-first-120-characters` }), bashDialog(`${long} --and-more-after-the-first-120-characters`)), true);
  });

  test('a file: a line of the dialog names it, not a file whose name ends the same', () => {
    const r = req('Write', { file_path: '/Users/dev/code/app/src/notes.md', content: 'hello' });
    assert.equal(is(r, writeDialog('src/notes.md', ['hello'])), true);
    assert.equal(is(r, writeDialog('src/old-notes.md', ['hello'])), false);
    assert.equal(is(r, bashDialog('cat src/notes.md')), false, 'a command that names the file is not its dialog');
  });

  test('a question: its words and every option label, in order; another question with the same options is not it', () => {
    const opts = [{ label: 'probe-two', description: 'make probe 2' }, { label: 'probe-three', description: 'make probe 3' }, { label: 'none', description: 'stop here' }];
    const r = req('AskUserQuestion', { questions: [{ question: 'Which probe file should I make next?', header: 'Probe', multiSelect: false, options: opts }] });
    assert.equal(is(r, questionDialog('Which probe file should I make next?', opts)), true);
    assert.equal(is(r, questionDialog('Which probe file should I delete?', opts)), false);
    assert.equal(is(r, questionDialog('Which probe file should I make next?', [opts[0], opts[2]])), false, 'an option missing');
    assert.equal(is(r, bashDialog('touch probe-two')), false, 'an approval is never a question\'s dialog');
    assert.equal(is(req('Bash', { command: 'none' }), questionDialog('Which probe file should I make next?', opts)), false, 'nor the other way round');
  });

  test('no dialog, or nothing to tell it by: false', () => {
    const r = req('Bash', { command: 'npm test' });
    assert.equal(dialogRegion(conversation('Bash(npm test)')), null);
    assert.equal(rq.dialogIs(r, null), false);
    assert.equal(is(req('Bash', { command: '' }), bashDialog('npm test')), false, 'an empty command matches nothing');
  });
});

test('a key pressed on a request\'s card becomes a decision', () => {
  const a = rq.ingest('claude', perm('Bash', { command: 'x' }));
  const r = rq.openRequest(SID, a.request.id);
  assert.deepEqual([rq.decisionForKey(r, '1'), rq.decisionForKey(r, 'Enter'), rq.decisionForKey(r, '2'), rq.decisionForKey(r, 'Escape'), rq.decisionForKey(r, '7')], [{ decision: 'allow' }, { decision: 'allow' }, { decision: 'deny' }, { decision: 'deny' }, null]);
  rq._reset();
  const q = rq.ingest('claude', perm('AskUserQuestion', { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] }));
  const qr = rq.openRequest(SID, q.request.id);
  assert.deepEqual(rq.decisionForKey(qr, '2'), { answers: { Pick: 'B' } });
  assert.equal(rq.decisionForKey(qr, 'Escape').decision, 'deny');
});

describe('the screen backstop', () => {
  test('a pane that shows no dialog after the grace settles the request; a dialog or an unreadable screen does not', async () => {
    let state = 'dialog';
    rq._deps.capture = async () => 'screen';
    rq._deps.classify = () => ({ state });
    // The registry has not said waiting (a stale or slow one): the screen is what says the dialog went.
    rq.noteRow({ sessionId: SID, status: 'busy', alive: true, statusUpdatedAt: now - 10_000, tmux: 'work:@3.%7' });
    const r = rq.ingest('claude', perm('Bash', { command: 'npm test' }), { wait: true });
    await tick(4000);
    assert.ok(rq.openRequest(SID), 'a dialog on screen keeps it');
    state = 'unknown';
    await tick(2000);
    assert.ok(rq.openRequest(SID), 'a screen it cannot read keeps it');
    state = 'busy';
    await tick(2000 + rq.SETTLE_MS);   // through the grace: the registry did not say waiting again
    assert.equal(await r.output, '');
    assert.equal(rq.openRequest(SID), null);
  });
});

test('changes are announced once per burst, a new request and an answer at once', async () => {
  const seen = [];
  rq.onChange((c) => seen.push(c.request?.id ?? null));
  const a = rq.ingest('claude', perm('Bash', { command: 'x' }), { wait: true });
  assert.deepEqual(seen, [a.request.id], 'a new request at once');
  rq.answer(SID, a.request.id, { decision: 'allow' });
  assert.deepEqual(seen, [a.request.id, null], 'an answer at once');
  rq.ingest('claude', perm('Bash', { command: 'y' }));
  rq.ingest('claude', ev('Stop'));
  rq.ingest('claude', ev('UserPromptSubmit', { prompt: 'p' }));
  await tick(300);
  assert.equal(seen.length, 4, 'the Stop and the prompt after it: one announcement');
});

test('held here: only the process that receives the hooks says so', () => {
  assert.equal(rq.heldHere(), false);
  rq.markHeld();
  assert.equal(rq.heldHere(), true);
});

test('what a request shows is redacted and cut, and never its raw input', () => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const r = rq.ingest('claude', perm('Bash', { command: `curl -H "Authorization: token ${secret}" https://example.com`, description: 'x'.repeat(10) }));
  assert.ok(!JSON.stringify(r.request).includes(secret));
  const w = rq.ingest('claude', perm('Write', { file_path: '/home/dev/app/big.txt', content: 'y'.repeat(20_000) }));
  assert.ok(w.request.detail.length <= rq.DETAIL_MAX);
  assert.ok(!('input' in w.request), 'the raw input never leaves the daemon');
  assert.ok(!JSON.stringify(rq.list()).includes(secret));
});

test('payloads that are not a hook event are refused', () => {
  assert.throws(() => rq.ingest('claude', null), /payload/);
  assert.throws(() => rq.ingest('claude', { hook_event_name: 'Stop' }), /session_id/);
  assert.throws(() => rq.ingest('claude', { session_id: SID }), /hook_event_name/);
  assert.throws(() => rq.ingest('claude', { session_id: SID, hook_event_name: 'PermissionRequest' }), /tool_name/);
});
