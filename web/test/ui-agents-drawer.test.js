// The drawer as one agent (ui/drawer.js): Chat | Terminal | Info by what the agent has, its one state in the head, one
// composer that sends through agents.send (no "to session / to pane" toggle), a refused send shown with the dialog it
// names and two explicit resends, a receipt line for what went through, agents.seen once per opening, and the old ops
// when the daemon predates agents.*. Mounted under Node with a small DOM fixture (the one test/ui-drawer.test.js uses,
// trimmed to what the drawer touches). Synthetic hosts and ids only.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Drawer } from '../ui/drawer.js';

class Element {
  constructor(tag = '', text = '') {
    this.tagName = tag.toUpperCase(); this.text = text; this.nodes = []; this.attrs = new Map(); this.listeners = new Map(); this.dataset = {}; this.style = {}; this.className = '';
    this.classList = {
      add: (n) => this.classList.toggle(n, true), remove: (n) => this.classList.toggle(n, false), contains: (n) => this.className.split(/\s+/).includes(n),
      toggle: (n, on = !this.classList.contains(n)) => { const next = new Set(this.className.split(/\s+/).filter(Boolean)); if (on) next.add(n); else next.delete(n); this.className = [...next].join(' '); return on; },
    };
  }
  get children() { return this.nodes.filter((x) => x.tagName); }
  get firstChild() { return this.nodes[0] ?? null; }
  get lastChild() { return this.nodes.at(-1) ?? null; }
  get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
  get value() { return this.inputValue ?? this.getAttribute('value') ?? (this.tagName === 'TEXTAREA' ? this.textContent : ''); }
  set value(v) { this.inputValue = v; }
  get textContent() { return this.text + this.nodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.replaceChildren(); this.text = String(v); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v); if (['disabled', 'hidden', 'selected', 'open'].includes(k)) this[k] = true; }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(...nodes) { for (const n of nodes) { const node = n instanceof Element ? n : new Element('', String(n)); if (node.fragment) { this.append(...node.nodes); continue; } node.remove(); node.parent = this; this.nodes.push(node); } }
  prepend(...nodes) { for (const n of nodes.reverse()) this.insertBefore(n, this.firstChild); }
  insertBefore(node, ref) { if (node === ref) return; node.remove(); this.nodes.splice(ref ? this.nodes.indexOf(ref) : this.nodes.length, 0, node); node.parent = this; }
  removeChild(n) { this.nodes.splice(this.nodes.indexOf(n), 1); n.parent = null; }
  remove() { this.parent?.removeChild(this); }
  replaceWith(node) { this.parent?.insertBefore(node, this); this.remove(); }
  replaceChildren(...nodes) { for (const n of this.nodes) n.parent = null; this.nodes = []; this.text = ''; this.append(...nodes); }
  contains(n) { return n === this || Boolean(n?.parent && this.contains(n.parent)); }
  matches(sel) {
    const [leaf, ...ancestors] = sel.split(' ').reverse();
    const tag = leaf.match(/^[a-z][a-z0-9-]*/i)?.[0];
    const id = leaf.match(/#([\w-]+)/)?.[1];
    if (tag && this.tagName !== tag.toUpperCase() || id && this.getAttribute('id') !== id) return false;
    for (const [, cls] of leaf.matchAll(/\.([\w-]+)/g)) if (!this.classList.contains(cls)) return false;
    for (const [, k, v] of leaf.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) if (this.getAttribute(k) === null || (v !== undefined && this.getAttribute(k) !== v)) return false;
    return !ancestors.length || Boolean(this.parent?.closest(ancestors.reverse().join(' ')));
  }
  closest(s) { return this.matches(s) ? this : this.parent?.closest(s) ?? null; }
  querySelectorAll(s) { return this.children.flatMap((c) => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
  addEventListener(type, cb) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]); }
  removeEventListener(type, cb) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((x) => x !== cb)); }
  async fire(type, extra = {}) { for (const cb of this.listeners.get(type) ?? []) await cb({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {}, ...extra }); }
  dispatchEvent(e) { void this.fire(e.type, e); return true; }
  click() { return this.fire('click'); }
  focus() { document.activeElement = this; }
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, width: 0 }; }
}

beforeEach(() => {
  const values = new Map();
  const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) };
  const doc = Object.assign(new Element(), { body: new Element('body'), documentElement: new Element('html'), visibilityState: 'visible', createElement: (tag) => new Element(tag), createTextNode: (text) => new Element('', text), createDocumentFragment: () => Object.assign(new Element(), { fragment: true }) });
  const globals = { document: doc, Node: Element, localStorage: storage, window: Object.assign(new Element(), { focus() {} }), requestAnimationFrame: (fn) => fn() };
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => { for (let i = 0; i < 8; i++) await settle(); };
const unknownOp = (op) => () => { throw new Error(`unknown op ${op}`); };
const buttons = (root, label) => root.querySelectorAll('button').filter((b) => b.textContent === label);
const tabs = (panel) => panel.querySelectorAll('.drawer-tabs button').map((b) => b.textContent);

/** A drawer on a fake daemon: responses by op (a function gets the args), every call recorded with its host. */
async function drawerOn(t, responses, target, extra = {}) {
  const root = new Element('main'); document.body.append(root);
  const panel = new Element('aside'); root.append(panel);
  const calls = [], toasts = [];
  const call = async (op, args, opts) => { calls.push({ op, args, host: opts?.host }); const r = responses[op]; return typeof r === 'function' ? r(args, opts) : r; };
  const ctx = { host: () => 'local', state: { frontHost: 'studio' }, call, callQuiet: call, toast: (...a) => toasts.push(a), stripFor: () => null, follow: async () => {}, isLocal: () => true, ...extra };
  const drawer = new Drawer(panel, root, ctx);
  t.after(() => drawer.close());
  await drawer.open(target);
  await flush();
  return { drawer, panel, calls, toasts };
}
const sends = (calls) => calls.filter((c) => ['agents.send', 'sessions.message', 'tmux.send'].includes(c.op)).map((c) => [c.op, c.args]);

const session = (extra = {}) => ({ 'sessions.get': { engine: 'claude', sessionId: 's1', tmux: 'work:1', status: 'busy', socket: '/tmp/s1.sock', ...extra }, 'sessions.transcript': { turns: [] }, 'tmux.capture': { text: '> ', screen: { state: 'busy' } } });

test('a session with a pane reads Chat | Terminal | Info, says its state as glyph and word, and is marked seen once', async (t) => {
  const { drawer, panel, calls } = await drawerOn(t, { ...session(), 'agents.seen': { ok: true } }, { kind: 'session', id: 's1', host: 'devbox' });
  assert.deepEqual(tabs(panel), ['Chat', 'Terminal', 'Info']);
  assert.equal(panel.querySelectorAll('.seg').length, 0, 'no "to session / to pane" toggle');
  const mark = panel.querySelector('.drawer-head .mark');
  assert.equal(mark.getAttribute('data-state'), 'working');
  assert.equal(mark.textContent, '●working');
  assert.deepEqual(calls.filter((c) => c.op === 'agents.seen').map((c) => [c.args, c.host]), [[{ id: 's1' }, 'devbox']]);
  await drawer.open({ kind: 'session', id: 's1', host: 'devbox', tab: 'info' });
  assert.equal(calls.filter((c) => c.op === 'agents.seen').length, 1, 'the same agent again is not a new look');
  // The board's strip, when it has the agent, decides the word: the same one Lanes shows.
  drawer.ctx.stripFor = () => ({ key: 'devbox|s1', id: 's1', sessionId: 's1', host: 'devbox', state: 'done', stateWhy: 'it finished and has not been looked at since', lane: 'idle', tmux: 'work:1', channels: ['inbox', 'pane'] });
  drawer.sse('board', {});
  assert.equal(panel.querySelector('.drawer-head .mark').textContent, '✓done');
  assert.match(panel.querySelector('.drawer-head .mark').getAttribute('title'), /not been looked at/);
});

test('an agent with no transcript opens on Terminal with no Chat tab; one with no terminal has no Terminal tab', async (t) => {
  const win = await drawerOn(t, { 'tmux.windows': [{ target: 'work:2', name: 'zsh', session: 'work', screen: { state: 'idle' } }], 'tmux.capture': { text: '$ ', screen: { state: 'idle', reason: 'a shell prompt' } }, 'agents.seen': unknownOp('agents.seen') }, { kind: 'window', id: 'work:2', host: 'devbox' });
  assert.deepEqual(tabs(win.panel), ['Terminal', 'Info']);
  assert.equal(win.drawer.tab, 'terminal');
  assert.match(win.panel.querySelector('#scr-state').textContent, /^○idle · its screen: a shell prompt$/);
  assert.ok(win.drawer.ta, 'an older daemon without agents.seen still opens the agent');
  const headless = await drawerOn(t, { 'sessions.get': { engine: 'claude', sessionId: 'h1', headless: true, kind: 'headless', status: 'idle' }, 'sessions.transcript': { turns: [] } }, { kind: 'session', id: 'h1', host: 'devbox' });
  assert.deepEqual(tabs(headless.panel), ['Chat', 'Info']);
  // A notification still asks for the old Screen tab by its old id.
  const old = await drawerOn(t, session(), { kind: 'session', id: 's1', host: 'devbox', tab: 'screen' });
  assert.equal(old.drawer.tab, 'terminal');
});

// A refused send as agents.send gives it now: words sent to the terminal by name while a dialog is up (a message with no
// via is delivered to wait in the inbox instead: the next test).
const refusal = {
  ok: false, refused: true, blocked: true, via: 'pane', channels: ['inbox', 'pane'], reason: 'a dialog is on its screen: answer that first (or send anyway: Enter would answer the dialog; or send it through its inbox, read once the dialog is answered)',
  agent: { id: 's1', name: 'api', host: 'devbox', engine: 'claude', state: 'blocked' },
  ask: { kind: 'permission', label: 'asks permission', text: 'Run npm test?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] },
  answer: 'keys', keys: ['1', '2', 'Enter', 'Escape'], hash: 'h-1', dialog: { question: 'Run npm test?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'No' }] },
};

for (const [action, args, receipt] of [['Queue it anyway', { queue: true }, 'queued: it reads it at its next step'], ['Type it anyway', { via: 'pane', force: true }, 'sent · terminal']]) {
  test(`a send a dialog refused shows the ask with its keys, keeps the text, and "${action}" resends it`, async (t) => {
    const r = await drawerOn(t, { ...session(), 'agents.send': (a) => (a.queue ? { ok: true, via: 'inbox', queued: true } : a.force ? { ok: true, via: 'pane' } : refusal) }, { kind: 'session', id: 's1', host: 'devbox' });
    await r.drawer.send('run the tests');
    assert.equal(r.drawer.ta.value, 'run the tests', 'the text stays in the box');
    assert.equal(r.drawer.turns.length, 0, 'nothing was sent: no echo stands in Chat');
    assert.match(r.panel.querySelector('.send-refused').textContent, /^Not sent: a dialog is on its screen/);
    const card = r.panel.querySelector('.answer-card');
    assert.equal(card.hidden, false);
    assert.match(card.textContent, /Run npm test\?/);
    assert.deepEqual(buttons(card, '❯1. Yes').length + buttons(card, '2. No').length, 2, 'its options are buttons');
    assert.deepEqual(r.panel.querySelectorAll('.composer .keys button').map((b) => b.textContent), ['1', '2', 'Enter', 'Esc'], 'the key row is the dialog\'s keys');
    assert.deepEqual(r.panel.querySelectorAll('.send-refused button').map((b) => b.textContent), ['Queue it anyway', 'Type it anyway', 'Dismiss']);
    assert.deepEqual(r.toasts, [], 'said in place, not in a toast');
    await buttons(r.panel, action)[0].click();
    await flush();
    assert.deepEqual(sends(r.calls), [['agents.send', { id: 's1', text: 'run the tests' }], ['agents.send', { id: 's1', text: 'run the tests', ...args }]]);
    assert.equal(r.drawer.ta.value, '');
    assert.equal(r.panel.querySelector('.send-refused'), null);
    assert.equal(r.panel.querySelector('.send-receipt').textContent, receipt);
  });
}

test('a message to a blocked agent is delivered to wait in its inbox: the receipt says so, and the dialog card stays to answer', async (t) => {
  const { refused: _r, reason: _why, channels: _c, ...asks } = refusal;
  const r = await drawerOn(t, { ...session(), 'agents.send': { ...asks, ok: true, via: 'inbox', queued: true } }, { kind: 'session', id: 's1', host: 'devbox' });
  await r.drawer.send('after that, run the suite');
  assert.equal(r.drawer.ta.value, '', 'delivered: the box is empty');
  assert.deepEqual(r.drawer.turns.map((x) => x.text), ['after that, run the suite'], 'its echo stands in Chat');
  assert.equal(r.panel.querySelector('.send-refused'), null, 'nothing to resend');
  assert.equal(r.panel.querySelector('.send-receipt').textContent, 'queued: it reads it after its question is answered');
  const card = r.panel.querySelector('.answer-card');
  assert.equal(card.hidden, false, 'the question it waits on is shown');
  assert.match(card.textContent, /Run npm test\?/);
  assert.deepEqual(r.panel.querySelectorAll('.composer .keys button').map((b) => b.textContent), ['1', '2', 'Enter', 'Esc'], 'with the dialog\'s keys');
  assert.deepEqual(r.toasts, []);
});

test('receipts: a slash command runs in the terminal (no echo), "//" sends a literal slash, a fallback says why', async (t) => {
  const replies = [{ ok: true, via: 'pane', command: '/compact' }, { ok: true, via: 'inbox' }, { ok: true, via: 'pane', fallback: { from: 'inbox', why: 'no messaging socket' } }];
  const r = await drawerOn(t, { ...session(), 'agents.send': () => replies.shift() }, { kind: 'session', id: 's1', host: 'devbox' });
  await r.drawer.send('/compact');
  assert.equal(r.panel.querySelector('.send-receipt').textContent, 'ran /compact in its terminal');
  assert.equal(r.drawer.turns.length, 0);
  await r.drawer.send('//compact is a word here');
  assert.equal(r.panel.querySelector('.send-receipt').textContent, 'sent · inbox');
  assert.deepEqual(r.drawer.turns.map((x) => x.text), ['/compact is a word here'], 'the echo is what the agent reads');
  await r.drawer.send('status?');
  assert.equal(r.panel.querySelector('.send-receipt').textContent, 'sent · terminal, because its inbox failed: no messaging socket');
  assert.deepEqual(sends(r.calls).map(([, a]) => a.text), ['/compact', '//compact is a word here', 'status?']);
});

test('a daemon from before agents.send: a session through sessions.message, a window through tmux.send, Type it anyway forces', async (t) => {
  const s = await drawerOn(t, { ...session(), 'agents.send': unknownOp('agents.send'), 'sessions.message': { ok: true, via: 'socket' } }, { kind: 'session', id: 's1', host: 'box-a' });
  await s.drawer.send('hello');
  assert.deepEqual(sends(s.calls), [['agents.send', { id: 's1', text: 'hello' }], ['sessions.message', { id: 's1', text: 'hello' }]]);
  assert.equal(s.panel.querySelector('.send-receipt').textContent, 'sent · inbox');
  const w = await drawerOn(t, {
    'tmux.windows': [{ target: 'work:2', name: 'zsh', session: 'work', screen: { state: 'dialog' } }], 'tmux.capture': { text: '$ ', screen: { state: 'dialog' } },
    'agents.send': unknownOp('agents.send'), 'tmux.send': (a) => (a.force ? { ok: true } : { ok: false, refused: true, reason: 'a dialog is on screen' }),
  }, { kind: 'window', id: 'work:2', host: 'box-a' });
  await w.drawer.send('y');
  assert.equal(w.drawer.ta.value, 'y');
  assert.deepEqual(w.panel.querySelectorAll('.send-refused button').map((b) => b.textContent), ['Type it anyway', 'Dismiss'], 'a window has no inbox to queue in');
  await buttons(w.panel, 'Type it anyway')[0].click();
  await flush();
  assert.deepEqual(sends(w.calls), [
    ['agents.send', { id: 'work:2', text: 'y' }], ['tmux.send', { target: 'work:2', text: 'y' }],
    ['agents.send', { id: 'work:2', text: 'y', via: 'pane', force: true }], ['tmux.send', { target: 'work:2', text: 'y', force: true }],
  ]);
  assert.equal(w.panel.querySelector('.send-receipt').textContent, 'sent · terminal');
});

test('an error keeps the text, marks the echo failed and toasts it; keys go through agents.keys, tmux.keys on an older daemon', async (t) => {
  const r = await drawerOn(t, { ...session(), 'agents.send': () => { throw new Error('agent not found: s1'); }, 'agents.keys': unknownOp('agents.keys'), 'tmux.keys': { ok: true } }, { kind: 'session', id: 's1', host: 'devbox' });
  await r.drawer.send('anyone there?');
  assert.equal(r.drawer.ta.value, 'anyone there?');
  assert.equal(r.drawer.turns[0].failed, 'agent not found: s1');
  assert.deepEqual(r.toasts, [['agent not found: s1', 'error']]);
  assert.equal(r.panel.querySelector('.send-receipt').textContent, '');
  await r.drawer.keys('Escape');
  assert.deepEqual(r.calls.filter((c) => /keys$/.test(c.op)).map((c) => [c.op, c.args]), [['agents.keys', { id: 'work:1', keys: ['Escape'] }], ['tmux.keys', { target: 'work:1', keys: ['Escape'] }]]);
});

// ---------------------------------------------------------------- request cards (a request the session's hook holds)
const APPROVAL = { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', detail: 'npm test\n# Run the suite', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], answer: 'hook' };
const QUESTION = { id: 'rq_99aa88bb', kind: 'question', tool: 'AskUserQuestion', title: 'Fruit', summary: 'Which fruit?', questions: [{ question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple', description: 'red' }, { label: 'Pear' }] }], answer: 'hook' };
/** The board's strip for s1 with a request: the keys that would press its card stay on it for clients that do not know requests. */
const requestStrip = (request) => ({ key: 'devbox|s1', id: 's1', sessionId: 's1', host: 'devbox', kind: 'session', lane: 'wait', state: 'blocked', stateSource: 'report', reported: true, tmux: 'work:1', channels: ['inbox', 'pane'],
  request, hash: request.id, keys: request.kind === 'question' ? ['1', '2', 'Escape'] : ['1', '2', 'Enter', 'Escape'], answer: 'keys', dialog: { question: `${request.title}: ${request.summary}`, options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] }, ask: { kind: 'decision', label: 'needs a decision', text: request.summary, options: [] } });
const answersSent = (calls) => calls.filter((c) => /answer$/.test(c.op)).map((c) => [c.op, c.args, c.host]);

test('a request card in place of the keys: Allow answers the request by its id on its host, and the card goes', async (t) => {
  const r = await drawerOn(t, { ...session({ status: 'waiting' }), 'agents.answer': { ok: true, via: 'hook', request: APPROVAL.id, decision: 'allow' } }, { kind: 'session', id: 's1', host: 'devbox' }, { stripFor: () => requestStrip(APPROVAL) });
  const card = r.panel.querySelector('.answer-card');
  assert.equal(card.hidden, false);
  assert.ok(card.classList.contains('request'));
  assert.match(card.textContent, /Run a command/);
  assert.match(card.querySelector('.ac-detail').textContent, /# Run the suite/, 'the whole command, not just its summary');
  assert.deepEqual(card.querySelectorAll('button').map((b) => b.textContent), ['Allow', 'Deny', 'Deny with a note…']);
  assert.deepEqual(r.panel.querySelectorAll('.composer .keys button').map((b) => b.textContent), [], 'no key buttons answer the same dialog a second way');
  assert.equal(r.panel.querySelector('.composer .keys .keys-label').textContent, 'answered on the card above');
  await buttons(card, 'Allow')[0].click();
  await flush();
  assert.deepEqual(answersSent(r.calls), [['agents.answer', { id: 's1', request: 'rq_0a1b2c3d', decision: 'allow' }, 'devbox']]);
  assert.equal(r.calls.some((c) => c.op === 'tmux.answer' || c.op === 'agents.keys'), false, 'no key typed');
  assert.deepEqual(r.toasts.map((x) => x.slice(0, 2)), [['Allowed Bash', 'ok']]);
  assert.equal(card.hidden, true, 'answered: the board still shows it for a moment, the drawer does not');
  r.drawer.sse('board', {});
  await flush();
  assert.equal(card.hidden, true, 'a board that has not caught up yet brings back neither the card nor keys for it');
  assert.equal(answersSent(r.calls).length, 1);
});

test('Deny with a note sends the note; a refusal stays on the card with its reason and the board is read again', async (t) => {
  let refreshed = 0;
  const replies = [{ ok: false, refused: true, held: true, reason: 'the owner\'s delegate holds this dialog' }, { ok: true, via: 'hook', decision: 'deny' }];
  const r = await drawerOn(t, { ...session({ status: 'waiting' }), 'agents.answer': () => replies.shift() }, { kind: 'session', id: 's1', host: 'devbox' }, { stripFor: () => requestStrip(APPROVAL), refreshBoard: async () => { refreshed++; } });
  const card = r.panel.querySelector('.answer-card');
  await buttons(card, 'Deny with a note…')[0].click();
  const note = card.querySelector('.ac-note-in');
  note.value = 'use the dev database instead';
  await note.fire('input');
  await buttons(card, 'Deny')[0].click();
  await flush();
  assert.deepEqual(answersSent(r.calls)[0], ['agents.answer', { id: 's1', request: 'rq_0a1b2c3d', decision: 'deny', message: 'use the dev database instead' }, 'devbox']);
  assert.equal(card.hidden, false, 'refused: the card stays');
  assert.match(card.querySelector('.ac-reason').textContent, /^Not answered: the owner's delegate holds this dialog\./);
  assert.equal(refreshed, 1, 'and asks the board what it waits on now');
  assert.deepEqual(r.toasts.at(-1), ['Not answered: the owner\'s delegate holds this dialog', 'error', 7000]);
  await buttons(card, 'Deny')[0].click();
  await flush();
  assert.equal(answersSent(r.calls).length, 2);
  assert.equal(card.hidden, true);
});

test('a question card: an option answers it by its label; the owner may answer in their own words', async (t) => {
  const r = await drawerOn(t, { ...session({ status: 'waiting' }), 'agents.answer': { ok: true, via: 'hook', decision: 'allow' } }, { kind: 'session', id: 's1', host: 'devbox' }, { stripFor: () => requestStrip(QUESTION) });
  const card = r.panel.querySelector('.answer-card');
  assert.match(card.textContent, /Which fruit\?/);
  assert.deepEqual(card.querySelectorAll('.ac-opt').map((b) => b.textContent), ['1Apple red', '2Pear']);
  await card.querySelectorAll('.ac-opt')[1].click();
  await flush();
  assert.deepEqual(answersSent(r.calls), [['agents.answer', { id: 's1', request: 'rq_99aa88bb', answers: { 'Which fruit?': 'Pear' } }, 'devbox']]);
  // The same question again (another drawer): its own words.
  const o = await drawerOn(t, { ...session({ status: 'waiting' }), 'agents.answer': { ok: true, via: 'keys' } }, { kind: 'session', id: 's1', host: 'devbox' }, { stripFor: () => requestStrip(QUESTION) });
  const c2 = o.panel.querySelector('.answer-card');
  await buttons(c2, 'Answer in your own words…')[0].click();
  const own = c2.querySelector('.ac-own-in');
  own.value = 'a ripe mango';
  await own.fire('input');
  await buttons(c2, 'Send')[0].click();
  await flush();
  assert.deepEqual(answersSent(o.calls), [['agents.answer', { id: 's1', request: 'rq_99aa88bb', answers: { 'Which fruit?': 'a ripe mango' } }, 'devbox']]);
  assert.deepEqual(o.toasts.map((x) => x.slice(0, 2)), [['Answered: a ripe mango (typed into its dialog)', 'ok']]);
});

test('a refused send names the request it waits on: the drawer shows that request\'s card, not keys', async (t) => {
  const r = await drawerOn(t, { ...session(), 'agents.send': { ...refusal, request: APPROVAL, hash: APPROVAL.id } }, { kind: 'session', id: 's1', host: 'devbox' });
  await r.drawer.send('run the tests');
  const card = r.panel.querySelector('.answer-card');
  assert.equal(card.hidden, false);
  assert.ok(card.classList.contains('request'));
  assert.deepEqual(card.querySelectorAll('button').map((b) => b.textContent), ['Allow', 'Deny', 'Deny with a note…']);
  assert.deepEqual(r.panel.querySelectorAll('.composer .keys button').map((b) => b.textContent), []);
});
