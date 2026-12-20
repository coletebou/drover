// The dev world's one-session layer (test/devworld-activity.js): the activity, requests, answers, Stop and send
// receipts it plays for the pretend sessions, driven with a fake clock and fake panes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ActivityWorld, APPROVAL } from './devworld-activity.js';

function world() {
  let t = Date.parse('2026-12-20T06:00:00Z');
  const pressed = [], typed = [], notes = [], events = [];
  const w = new ActivityWorld({ now: () => t, front: 'studio', press: async (a, k) => pressed.push([a.name, k]), type: async (a, s) => typed.push([a.name, s]), note: (a, r) => notes.push([a.name, r.message.content]) });
  w.on('activity', (e) => events.push(e));
  for (const [id, script] of [['s-dialog', 'dialog'], ['s-question', 'question'], ['s-busy', 'busy'], ['s-idle', 'idle'], ['s-error', 'error']]) w.add({ id, name: script, host: 'studio', script });
  w.add({ id: 'work:6', tmux: 'work:6', name: 'demo-cli', host: 'studio', script: 'window', kind: 'window' });
  w.refresh();
  return { w, pressed, typed, notes, events, tick: (ms) => { t += ms; } };
}

test('each scripted agent has the activity it plays, "local" naming the front host', () => {
  const { w } = world();
  const act = (id) => w.activityOf(w.find('local', id));
  assert.equal(act('s-dialog').state, 'needs-you');
  assert.equal(act('s-dialog').request.kind, 'approval');
  assert.ok(act('s-dialog').request.detail.split('\n').length > 1, 'a multi-line command as the detail');
  assert.deepEqual(act('s-question').request.questions[0].options.map((o) => Boolean(o.description)), [true, true, true]);
  assert.equal(act('s-busy').state, 'working');
  assert.ok(act('s-busy').tool.name);
  assert.deepEqual([act('s-idle').state, act('s-idle').background], ['idle', 1]);
  assert.deepEqual([act('s-error').state, act('s-error').error.kind], ['error', 'limit']);
  assert.deepEqual([act('work:6').state, act('work:6').source, act('work:6').hooks], ['idle', 'screen', undefined]);
});

test('sessions.answer presses the request\'s key, clears it and refuses it a second time', async () => {
  const { w, pressed, events } = world();
  const rq = w.requestOf(w.find('studio', 's-dialog'));
  assert.deepEqual(await w.answer({ id: 's-dialog', host: 'studio', request: 'rq_nope', decision: 'allow' }).then((r) => r.refused), true);
  const r = await w.answer({ id: 's-dialog', host: 'studio', request: rq.id, decision: 'allow' });
  assert.deepEqual([r.ok, r.via], [true, 'hook']);
  assert.deepEqual(pressed, [['dialog', '1']]);
  assert.equal(w.activityOf(w.find('studio', 's-dialog')).state, 'working');
  assert.ok(events.some((e) => e.id === 's-dialog' && e.activity.state === 'working'), 'an activity event says so');
  assert.equal((await w.answer({ id: 's-dialog', host: 'studio', request: rq.id, decision: 'allow' })).refused, true);
  // A question: a label picks its option's key; anything else is "Type something".
  const q = w.requestOf(w.find('studio', 's-question'));
  await w.answer({ id: 's-question', host: 'studio', request: q.id, answers: { [q.questions[0].question]: 'Only the new ones' } });
  assert.deepEqual(pressed.at(-1), ['question', '2']);
});

test('a dialog drawn again is a new request with a new id', async () => {
  const { w, tick } = world();
  const a = w.find('studio', 's-dialog');
  const first = w.requestOf(a).id;
  await w.answer({ id: 's-dialog', host: 'studio', request: first, decision: 'deny', message: 'not now' });
  tick(5000); w.observe('s-dialog', { host: 'studio', dialog: false });
  tick(8000); w.observe('s-dialog', { host: 'studio', dialog: true });
  assert.notEqual(w.requestOf(a).id, first);
  assert.equal(APPROVAL.kind, 'approval');
});

test('sessions.message: typed for a slash command and a window (refused while a request waits, unless force), else the inbox', async () => {
  const { w, typed, notes } = world();
  const refused = await w.message({ id: 's-dialog', host: 'studio', text: '/compact' });
  assert.deepEqual([refused.ok, refused.refused, refused.request.kind], [false, 'request', 'approval']);
  assert.deepEqual(await w.message({ id: 's-dialog', host: 'studio', text: '/compact', force: true }), { ok: true, via: 'typed' }, 'forced: typed anyway');
  // A plain message to a waiting session still queues (the daemon's inbox), naming the request it waits behind.
  assert.equal(await w.message({ id: 's-question', host: 'studio', text: 'go on' }), null);
  assert.equal(w.decorateSend({ id: 's-question', host: 'studio' }, { ok: true, via: 'inbox' }).waitingOn.kind, 'question');
  assert.deepEqual(await w.message({ id: 's-idle', host: 'studio', text: '/compact keep notes' }), { ok: true, via: 'typed' });
  assert.match(notes.at(-2)[1], /<command-name>\/compact<\/command-name>/);
  assert.deepEqual(await w.message({ id: 'work:6', text: 'list issues' }), { ok: true, via: 'typed' });
  assert.deepEqual(typed, [['dialog', '/compact'], ['idle', '/compact keep notes'], ['demo-cli', 'list issues']]);
  assert.equal(w.activityOf(w.find('studio', 'work:6')).state, 'working');
  assert.equal(await w.message({ id: 's-idle', host: 'studio', text: 'hello' }), null);
  assert.deepEqual(w.decorateSend({ id: 's-busy', host: 'studio' }, { ok: true }), { ok: true, via: 'inbox', queuedBehindTurn: true });
  assert.deepEqual(w.decorateSend({ id: 's-idle', host: 'studio' }, { ok: true, via: 'inbox' }), { ok: true, via: 'inbox' });
});

test('sessions.interrupt stops a working agent and refuses an idle one', async () => {
  const { w, pressed, notes } = world();
  assert.deepEqual(await w.interrupt({ id: 's-busy', host: 'studio' }), { ok: true, via: 'keys' });
  assert.deepEqual(pressed, [['busy', 'Escape']]);
  assert.equal(notes.at(-1)[1], '[Request interrupted by user]');
  assert.equal(w.activityOf(w.find('studio', 's-busy')).state, 'idle');
  assert.equal((await w.interrupt({ id: 's-idle', host: 'studio' })).ok, false);
  assert.equal(await w.interrupt({ id: 'someone-else', host: 'studio' }), null, 'not scripted: the daemon\'s to answer');
});

test('native.board strips get activity, the lane it means and the request headline; a missing window agent is added', () => {
  const { w } = world();
  const b = w.decorateBoard({ strips: [
    { key: 'local|s-dialog', id: 's-dialog', host: 'local', lane: 'idle', kind: 'session' },
    { key: 'local|s-busy', id: 's-busy', host: 'local', lane: 'idle', kind: 'session', ask: { label: 'old' }, dialog: { question: 'old' } },
    { key: 'local|other', id: 'other', host: 'local', lane: 'idle', kind: 'session' },
  ] }, 'studio');
  const by = Object.fromEntries(b.strips.map((s) => [s.id, s]));
  assert.deepEqual([by['s-dialog'].lane, by['s-dialog'].answer], ['wait', 'request']);
  assert.match(by['s-dialog'].headline, /asks to run Bash: npm test/);
  assert.equal(by['s-busy'].lane, 'work');
  assert.equal(by['s-busy'].ask, undefined, 'out of needs-you: the old dialog is not on it');
  assert.equal(by.other.activity, undefined, 'an agent not scripted here is left as the daemon sent it');
  assert.deepEqual([by['work:6'].kind, by['work:6'].host, by['work:6'].engine], ['window', 'local', null]);
});
