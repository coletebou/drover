import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Drawer, newerActivity } from '../ui/drawer.js';
import { Notifier } from '../ui/notifier.js';
import { Palette } from '../ui/palette.js';
import { mountWaiting } from '../ui/pip.js';
import board from '../ui/views/board.js';
import events from '../ui/views/events.js';
import features from '../ui/views/features.js';
import files from '../ui/views/files.js';
import launch from '../ui/views/launch.js';
import { promptsMine } from '../ui/views/prompts.js';
import search from '../ui/views/search.js';
import sessions from '../ui/views/sessions.js';
import survey from '../ui/views/survey.js';
import tmux from '../ui/views/tmux.js';

// A DOM fixture for mounting the actual views under Node. Events invoke the registered handlers;
// its small selector implementation covers the tag, class and attribute queries the views use.
class Element {
  constructor(tag = '', text = '') {
    this.tagName = tag.toUpperCase();
    this.text = text;
    this.nodes = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.classList = {
      add: (name) => this.classList.toggle(name, true),
      remove: (name) => this.classList.toggle(name, false),
      contains: (name) => this.className.split(/\s+/).includes(name),
      toggle: (name, on = !this.classList.contains(name)) => {
        const next = new Set(this.className.split(/\s+/).filter(Boolean));
        if (on) next.add(name); else next.delete(name);
        this.className = [...next].join(' ');
        return on;
      },
    };
  }
  get children() { return this.nodes.filter((x) => x.tagName); }
  get firstChild() { return this.nodes[0] ?? null; }
  get lastChild() { return this.nodes.at(-1) ?? null; }
  get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
  get options() { return this.querySelectorAll('option'); }
  get ownerDocument() { return document; }
  get value() {
    if (this.tagName === 'SELECT') return this.options.find((o) => o.value === this.inputValue)?.value ?? this.options.find((o) => o.selected)?.value ?? this.options[0]?.value ?? '';
    return this.inputValue ?? this.getAttribute('value') ?? (this.tagName === 'TEXTAREA' ? this.textContent : '');
  }
  set value(v) { this.inputValue = v; }
  get textContent() { return this.text + this.nodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.replaceChildren(); this.text = String(v); }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v);
    if (['disabled', 'hidden', 'selected', 'open'].includes(k)) this[k] = true;
  }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(...nodes) {
    for (const n of nodes) {
      const node = n instanceof Element ? n : new Element('', String(n));
      if (node.fragment) { this.append(...node.nodes); continue; }
      node.remove(); node.parent = this; this.nodes.push(node);
    }
  }
  prepend(...nodes) { for (const n of nodes.reverse()) this.insertBefore(n, this.firstChild); }
  insertBefore(node, ref) {
    if (node === ref) return;
    node.remove();
    this.nodes.splice(ref ? this.nodes.indexOf(ref) : this.nodes.length, 0, node); node.parent = this;
  }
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
  async fire(type, extra = {}) { for (const cb of this.listeners.get(type) ?? []) await cb({ currentTarget: this, target: this, ...keyEvent(this, extra.key), ...extra }); }
  dispatchEvent(e) { void this.fire(e.type, e); return true; }
  click() { return this.fire('click'); }
  focus() { document.activeElement = this; }
  select() {}
  scrollIntoView(options) { this.scroll = options; }
  getBoundingClientRect() { return { left: 0, width: 0 }; }
}

class Observer {
  constructor(cb) { this.cb = cb; }
  observe(el) { this.el = el; this.observed = (this.observed ?? 0) + 1; }
  unobserve() { this.el = null; }
  disconnect() { this.unobserve(); }
}

let intersection;
beforeEach(() => {
  const values = new Map();
  const storage = { getItem: (k) => values.get(k) ?? null, setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) };
  const doc = new Element();
  Object.assign(doc, { body: new Element('body'), documentElement: new Element('html'), visibilityState: 'visible',
    createElement: (tag) => new Element(tag), createTextNode: (text) => new Element('', text),
    createDocumentFragment: () => Object.assign(new Element(), { fragment: true }),
  });
  const window = Object.assign(new Element(), { focus() {} });
  const globals = { document: doc, Node: Element, localStorage: storage, window,
    requestAnimationFrame: (fn) => fn(), ResizeObserver: Observer,
    IntersectionObserver: class extends Observer { constructor(cb) { super(cb); intersection = this; } },
  };
  intersection = null;
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => Promise.withResolvers();
const keyEvent = (target, key) => ({ target, key, preventDefault() {}, stopPropagation() {} });
const button = (root, label) => root.querySelectorAll('button').find((b) => b.textContent === label);
const field = (root, tag, label) => root.querySelectorAll(tag).find((x) => x.getAttribute('aria-label') === label);

function rig(t, responses = {}, extra = {}) {
  const root = new Element('main');
  document.body.append(root);
  const calls = [], opened = [], nav = [], toasts = [], hostChanges = [];
  let host = 'local'; let selected = null;
  const call = async (op, args, opts) => {
    calls.push({ op, args, host: opts?.host ?? host });
    return typeof responses[op] === 'function' ? responses[op](args, opts) : responses[op];
  };
  const ctx = {
    host: () => host, state: { frontHost: 'studio' }, hosts: () => ['local', 'box-a', 'box-b'].map((name) => ({ name, display: name })), hostUp: () => true,
    call, callQuiet: call, swr: async (op, args, cb, opts) => cb(await call(op, args, opts), {}),
    toast: (...a) => toasts.push(a), open: (x) => opened.push(x), nav: (...a) => nav.push(a),
    setHost: (next, opts) => { host = next; hostChanges.push([next, opts]); }, isLocal: () => host === 'local',
    setCount() {}, selected: () => selected, select: (k) => { selected = k; }, onSelect: () => () => {},
    strips: () => [], board: () => [], stripFor: () => null, follow: async () => {},
    manager: { store: { turns: () => [], state: () => 'down', on: () => () => {} }, registerDock: () => () => {} },
    ...extra,
  };
  const mount = (view, params = []) => {
    const ctrl = view.mount(root, ctx, params);
    t.after(() => ctrl.destroy());
    return ctrl;
  };
  return { ctx, root, calls, opened, nav, toasts, hostChanges, mount };
}

for (const tmuxTarget of [undefined, 'work:1']) {
  test(`Antigravity drawer sends to the session inbox ${tmuxTarget ? 'even with a pane' : 'without a pane target'}`, async (t) => {
    const r = rig(t, {
      'sessions.get': { engine: 'antigravity', sessionId: 'agy-1', tmux: tmuxTarget, status: 'idle' },
      'sessions.transcript': { turns: [] },
      'sessions.message': { ok: true, via: 'tmux' },
    });
    const panel = new Element('aside');
    r.root.append(panel);
    const drawer = new Drawer(panel, r.root, r.ctx);
    t.after(() => drawer.close());
    await drawer.open({ kind: 'session', id: 'agy-1', engine: 'antigravity', host: 'box-a' });
    assert.ok(drawer.ta);
    // One composer: no session/pane toggle, and no "press Enter" box beside it.
    assert.equal(panel.querySelector('.composer .seg'), null);
    assert.equal(panel.querySelector('.composer .keys'), null);
    await drawer.send('Check the build');
    assert.deepEqual(r.calls.filter((c) => ['sessions.message', 'tmux.send'].includes(c.op)), [
      { op: 'sessions.message', args: { id: 'agy-1', text: 'Check the build' }, host: 'box-a' },
    ]);
    // How it went is the sent turn's receipt, not a toast.
    assert.deepEqual(drawer.turns.at(-1).delivery, { text: 'sent', kind: 'ok' });
    assert.deepEqual(r.toasts, []);
  });
}

test('drawer keeps the draft on an inbox refusal and reports an offline mailbox without claiming delivery', async (t) => {
  let offline = false;
  const r = rig(t, {
    'sessions.get': { engine: 'antigravity', sessionId: 'agy-1', status: 'idle' },
    'sessions.transcript': { turns: [] },
    'sessions.message': () => { if (!offline) throw new Error('the session has no live pane'); return { ok: false, queued: true, why: 'host is offline' }; },
  });
  const panel = new Element('aside');
  r.root.append(panel);
  const drawer = new Drawer(panel, r.root, r.ctx);
  t.after(() => drawer.close());
  await drawer.open({ kind: 'session', id: 'agy-1', host: 'box-a' });
  await drawer.send('Try again');
  assert.equal(drawer.ta.value, 'Try again');
  assert.equal(drawer.turns[0].failed, 'the session has no live pane');
  assert.deepEqual(r.toasts[0], ['the session has no live pane', 'error']);
  offline = true;
  await drawer.send('Try again');
  assert.equal(drawer.ta.value, '');
  // Waiting in a mailbox is not a delivery: the turn says so (amber-free "queued"), with no toast claiming more.
  assert.deepEqual(drawer.turns.at(-1).delivery, { text: 'waiting in the mailbox until it is collected', kind: 'queued' });
  assert.equal(r.toasts.length, 1);
});

test('drawer Info uses the compact live status when the registry still says busy', async (t) => {
  const r = rig(t, {
    'sessions.get': { engine: 'claude', sessionId: 'session-1', status: 'busy' },
    'sessions.list': { sessions: [{ id: 'session-1', live: true, status: 'idle', statusReconciled: { from: 'busy', why: 'the pane is idle' } }] },
    'uploads.list': { items: [] },
  });
  const panel = new Element('aside');
  r.root.append(panel);
  const drawer = new Drawer(panel, r.root, r.ctx);
  t.after(() => drawer.close());
  await drawer.open({ kind: 'session', id: 'session-1', host: 'box-a', tab: 'info' });
  await settle();
  assert.match(panel.querySelector('.drawer-head .mark').textContent, /idle \(reconciled from busy\)/);
  assert.match(panel.querySelector('.drawer-body').textContent, /idle \(reconciled from busy\)/);
  assert.deepEqual(r.calls.find((c) => c.op === 'sessions.list').args, { includeRecent: false, compact: true });
});

test('Search shares one debounce across both inputs, skips short or dead queries and submits Enter once', async (t) => {
  const r = rig(t, { 'search.fleet': { results: [], perHost: [], ms: 1 } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctrl = r.mount(search);
  const input = r.root.querySelector('input');
  for (const value of ['one', 'one t', 'one two']) {
    ctrl.search(value);
    t.mock.timers.tick(100);
  }
  input.value = 'one two three';
  await input.fire('input');
  t.mock.timers.tick(449);
  assert.equal(r.calls.length, 0);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(r.calls.map((c) => c.args.query), ['one two three']);
  ctrl.search('new query');
  await input.fire('keydown', { key: 'Enter' });
  t.mock.timers.tick(450);
  assert.deepEqual(r.calls.map((c) => c.args.query), ['one two three', 'new query']);
  ctrl.search('should cancel');
  ctrl.search('x');
  t.mock.timers.tick(450);
  ctrl.search('also cancel');
  ctrl.destroy();
  t.mock.timers.tick(450);
  assert.equal(r.calls.length, 2);
});

test('Search ignores an old result as soon as the query is edited', async (t) => {
  const old = deferred();
  const r = rig(t, { 'search.fleet': ({ query }) => query === 'before' ? old.promise : { results: [], perHost: [], ms: 1 } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ctrl = r.mount(search, ['before']);
  ctrl.search('after');
  old.resolve({ results: [], perHost: [], ms: 1 });
  await settle();
  assert.deepEqual(r.nav, []);
  t.mock.timers.tick(450);
  await settle();
  assert.deepEqual(r.nav, [['search', 'after']]);
});

const profiles = (id) => ({ claude: { profiles: [{ id, label: id, default: true }] }, cwdSuggestions: [`/work/${id}`] });

test('Launch uses gate.movedTo before placement, shows the reason and opens the returned window on that host', async (t) => {
  const r = rig(t, {
    'launch.profiles': profiles('default'),
    'launch.start': { mode: 'tmux', target: 'work:@1', name: 'review', placement: { host: 'box-b' }, gate: { movedTo: 'box-a', reason: 'host is full' } },
  });
  r.mount(launch);
  await settle();
  await r.root.querySelector('form').fire('submit');
  assert.equal(r.calls.find((c) => c.op === 'launch.start').host, 'local');
  assert.deepEqual(r.hostChanges, [['box-a', { remount: false }]]);
  assert.deepEqual(r.opened, [{ kind: 'window', id: 'work:@1', host: 'box-a', name: 'review', engine: 'claude', tmux: 'work:@1' }]);
  assert.match(r.toasts[0][0], /on box-a \(host is full\)/);
  assert.match(r.root.querySelector('.notice').textContent, /on box-a \(host is full\)/);
});

test('Launch uses placement.host for a headless result and normalizes the front daemon to local', async (t) => {
  const r = rig(t, { 'launch.profiles': profiles('default'), 'launch.start': { mode: 'headless', headlessId: 'headless-1', placement: { host: 'studio' } } });
  r.ctx.setHost('box-b');
  r.mount(launch);
  await settle();
  await r.root.querySelector('form').fire('submit');
  assert.deepEqual(r.hostChanges.at(-1), ['local', { remount: false }]);
  assert.deepEqual(r.opened, [{ kind: 'session', id: 'headless-1', host: 'local', engine: 'claude', name: 'claude headless' }]);
  assert.match(r.toasts[0][0], /on local$/);
});

test('Launch ignores stale profiles and errors after switching away and back to the same host', async (t) => {
  const oldLocal = deferred(), remote = deferred(), newLocal = deferred();
  const requests = [oldLocal, remote, newLocal];
  const r = rig(t, { 'launch.profiles': () => requests.shift().promise });
  r.mount(launch);
  const host = field(r.root, 'select', 'Host');
  host.value = 'box-a'; await host.fire('change');
  host.value = 'local'; await host.fire('change');
  newLocal.resolve(profiles('new-local'));
  await settle();
  remote.reject(new Error('network error'));
  oldLocal.resolve(profiles('old-local'));
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'launch.profiles').map((c) => c.host), ['local', 'box-a', 'local']);
  assert.deepEqual(r.calls.filter((c) => c.op === 'launch.efforts').map((c) => c.host), ['local']);
  assert.deepEqual(field(r.root, 'select', 'Profile').options.map((o) => o.value), ['new-local']);
  assert.equal(r.root.querySelector('#l-cwd-list').querySelector('option').value, '/work/new-local');
});

const prompt = (id, day, extra = {}) => ({ id, ts: new Date(Date.UTC(2026, 0, day)).toISOString(), text: id, host: 'other-hostname', route: 'box-a', session: 'session-1', engine: 'openclaw', ...extra });

test('Prompts follows server more through short pages and stops at explicit false even for a full page', async (t) => {
  const first = prompt('newest', 10);
  const second = prompt('older', 9);
  const full = Array.from({ length: 200 }, (_, i) => prompt(`item-${i}`, 1));
  const replies = [{ prompts: [first], more: true }, { prompts: [second], more: true }, { prompts: full, more: false }];
  const r = rig(t, { 'prompts.list': () => replies.shift() });
  r.mount(promptsMine);
  await settle();
  assert.match(r.root.querySelector('.prompt-more').textContent, /loading older/);
  intersection.cb([{ isIntersecting: true }]);
  await settle();
  assert.equal(intersection.observed, 2, 'watch the sentinel again even if a short page leaves it in the viewport');
  intersection.cb([{ isIntersecting: true }]);
  await settle();
  intersection.cb([{ isIntersecting: true }]);
  assert.equal(intersection.el, null);
  assert.equal(r.root.querySelectorAll('.prompt-row').length, 202);
  assert.deepEqual(r.calls.filter((c) => c.op === 'prompts.list').map((c) => c.args.before), [undefined, 'newest', 'older']);
});

test('Prompts falls back to page length and routes its actions and host filter by daemon alias', async (t) => {
  const st = { host: 'box-a', kind: 'session', id: 'session-1', engine: 'openclaw' };
  const full = Array.from({ length: 200 }, (_, i) => prompt(`prompt-${i}`, 20 - Math.floor(i / 10)));
  const r = rig(t, { 'prompts.list': ({ before }) => ({ prompts: before ? [prompt('last', 1)] : full }) }, { board: () => [st] });
  r.mount(promptsMine);
  await settle();
  await r.root.querySelector('.prompt-row').click();
  await button(r.root, 'Open session').click();
  await button(r.root, 'Launch with this prompt').click();
  assert.equal(r.opened[0].host, 'box-a');
  assert.equal(r.nav[0].at(-1), 'box-a');
  intersection.cb([{ isIntersecting: true }]);
  await settle();
  assert.equal(intersection.el, null);
  const engine = field(r.root, 'select', 'engine');
  assert.deepEqual(engine.options.map((o) => o.value), ['', 'claude', 'codex', 'openclaw']);
  engine.value = 'openclaw'; await engine.fire('change');
  const host = field(r.root, 'select', 'host');
  host.value = 'local'; await host.fire('change');
  assert.deepEqual(r.calls.filter((c) => c.op === 'prompts.list').at(-1), { op: 'prompts.list', args: { limit: 200, who: 'mine', engine: 'openclaw', host: 'local' }, host: 'local' });
});

test('Lanes and the truth-file views fetch just their consumed state sections', async (t) => {
  const targets = [
    [board, [['notifies'], ['launches']]],
    [events, [['file', 'count']]],
    [features, [['features', 'notes', 'pins']]],
    [survey, [['surveys', 'surveyItems']]],
  ];
  for (const [view, keys] of targets) {
    const r = rig(t, { 'events.state': {}, 'fleet.summary': { hosts: [] }, 'events.tail': [] });
    r.ctx.state.boardOp = false;
    r.mount(view);
    await settle();
    assert.deepEqual(r.calls.filter((c) => c.op === 'events.state').map((c) => [c.args.keys, c.host]), keys.map((k) => [k, 'local']), view.id);
  }
});

test('the feature editor sends atomic additions without resubmitting unchanged notes or links', async (t) => {
  const feature = { fid: 'feature-1', state: 'in-progress', title: 'Build view', repo: 'demo', notes: 'Existing notes', links: ['#1'] };
  const r = rig(t, { 'events.state': { features: [feature], notes: {}, pins: [] } });
  r.mount(features);
  await settle();
  await button(r.root, 'Edit').click();
  const notes = field(r.root, 'textarea', 'Notes');
  assert.equal(notes.value, 'Existing notes');
  field(r.root, 'textarea', 'Append to notes').value = ' New note ';
  field(r.root, 'textarea', 'Add links').value = '#2\n\n branch-a ';
  await r.root.querySelector('form').fire('submit');
  assert.deepEqual(r.calls.find((c) => c.op === 'features.upsert')?.args, { fid: 'feature-1', appendNotes: 'New note', addLinks: ['#2', 'branch-a'] });
});

const live = (id, extra = {}) => ({ id, live: true, name: id, engine: 'claude', status: 'idle', ...extra });

test('Sessions Live skips recent transcripts, All fetches them and live status metadata updates in place', async (t) => {
  const busy = live('busy', { status: 'busy', statusStale: true });
  const corrected = live('corrected', { statusReconciled: { from: 'busy', why: 'the pane is idle' } });
  const r = rig(t, { 'sessions.list': ({ includeRecent }) => ({ sessions: [busy, corrected, ...(includeRecent ? [live('old', { live: false, status: 'transcript' })] : [])] }) });
  const ctrl = r.mount(sessions);
  await settle();
  assert.deepEqual(r.calls[0].args, { includeRecent: false });
  assert.match(r.root.textContent, /busy \(stale\)/);
  assert.match(r.root.textContent, /idle \(reconciled from busy\)/);
  ctrl.sse('snapshot', { sessions: [live('busy', { status: 'busy' }), corrected] });
  assert.doesNotMatch(r.root.textContent, /\(stale\)/);
  await button(r.root, 'All, incl. recent transcripts').click();
  await settle();
  assert.deepEqual(r.calls[1].args, { includeRecent: true });
  assert.match(r.root.textContent, /on disk/);
  await button(r.root, 'Live').click();
  assert.doesNotMatch(r.root.textContent, /on disk/);
  await button(r.root, 'Refresh').click();
  assert.deepEqual(r.calls.at(-1).args, { includeRecent: false });
});

for (const [view, selector, dataKey, ids] of [
  [board, '.strip', 'key', ['local|one', 'local|two']],
  [sessions, 'tr[tabindex]', 'id', ['one', 'two']],
  [tmux, '.row[tabindex]', 'target', ['work:1', 'work:2']],
]) {
  test(`${view.label} j/k moves selection and Enter opens exactly the selected row`, async (t) => {
    const strips = ['one', 'two'].map((id) => ({ ...live(id), kind: 'session', key: `local|${id}`, lane: 'idle', host: 'local', tail: [] }));
    const r = rig(t, {
      'native.board': {}, 'events.state': {}, 'events.tail': [], 'terminals.list': { items: [] },
      'sessions.list': { sessions: strips }, 'tmux.windows': ['1', '2'].map((id) => ({ target: `work:${id}`, session: 'work', cmd: 'sh', name: id })),
    }, { strips: () => strips });
    const ctrl = r.mount(view);
    await settle();
    const [one, two] = r.root.querySelectorAll(selector);
    ctrl.key(keyEvent(r.root, 'j'));
    assert.equal(one.getAttribute('aria-selected'), 'true');
    ctrl.key(keyEvent(one, 'j'));
    assert.equal(one.getAttribute('aria-selected'), 'false');
    assert.equal(two.getAttribute('aria-selected'), 'true');
    assert.equal(two.dataset[dataKey], ids[1]);
    assert.deepEqual(two.scroll, { block: 'nearest' });
    assert.equal(document.activeElement, two);
    assert.deepEqual(r.opened, []);
    ctrl.key(keyEvent(two, 'k'));
    assert.equal(document.activeElement, one);
    assert.equal(two.getAttribute('aria-selected'), 'false');
    assert.deepEqual(r.opened, []);
    await one.fire('keydown', { key: 'Enter' }); // focused row's own handler, followed by the document handler
    ctrl.key(keyEvent(one, 'Enter'));
    assert.deepEqual(r.opened.map((s) => s.id), [ids[0].replace(/^local\|/, '')]);
  });
}

test('Files only restores the remembered path for the same host and still honors explicit paths', async (t) => {
  const responses = { 'files.roots': { roots: [], picks: [] }, 'files.read': ({ path }) => ({ path, text: '' }) };
  for (const [host, params, expected] of [['box-a', [], []], ['local', [], ['/demo/AGENTS.md']], ['box-a', ['/box/AGENTS.md'], ['/box/AGENTS.md']]]) {
    localStorage.setItem('drover.files.last', JSON.stringify({ host: 'local', path: '/demo/AGENTS.md' }));
    const r = rig(t, responses, { host: () => host });
    r.mount(files, params);
    await settle();
    assert.deepEqual(r.calls.filter((c) => c.op === 'files.read').map((c) => c.args.path), expected);
  }
});

test('Palette keeps row identity on hover and keyboard navigation and renders Grok and OpenClaw badges', async (t) => {
  const r = rig(t, {}, { hosts: () => [] });
  r.ctx.state.snapshot = { sessions: [live('bot', { engine: 'grok' }), live('manager', { engine: 'openclaw' })] };
  const palette = new Palette(r.ctx, []);
  t.after(() => palette.close());
  await palette.open();
  const [first, second] = palette.results.children;
  assert.equal(first.querySelector('.engine.grok')?.textContent, 'GK');
  assert.equal(second.querySelector('.engine.openclaw')?.textContent, 'OC');
  await second.fire('mousemove');
  assert.equal(first.getAttribute('aria-selected'), 'false');
  assert.equal(second.getAttribute('aria-selected'), 'true');
  await palette.input.fire('keydown', { key: 'ArrowUp' });
  assert.equal(palette.results.children[0], first);
  assert.equal(palette.results.children[1], second);
  assert.equal(first.getAttribute('aria-selected'), 'true');
  assert.equal(second.getAttribute('aria-selected'), 'false');
});

test('Palette, waiting window and notification replies report the shared inbox outcomes', async (t) => {
  const r = rig(t, { 'sessions.message': { ok: true, queuedBehindTurn: true, resolvedTo: { name: 'successor' }, warning: 'Slash commands arrive as plain text.' } });
  const strip = { ...live('agent'), key: 'box-a|agent', host: 'box-a', sessionId: 'agent', kind: 'session', lane: 'wait', ask: { kind: 'question', text: 'Ready?' }, answer: 'reply' };
  r.ctx.state.board = { hosts: [], strips: [strip] };
  r.ctx.strips = () => [strip];
  const palette = new Palette(r.ctx, []);
  await palette.open('msg agent first');
  await palette.input.fire('keydown', { key: 'Enter' });
  await Notifier.prototype.handleAction.call({ ctx: r.ctx }, 'reply', { sessionId: 'agent', name: 'agent', host: 'box-a' }, 'second');
  const pip = mountWaiting(r.root, r.ctx);
  t.after(() => pip.destroy());
  const ta = r.root.querySelector('input');
  ta.value = 'third';
  await ta.fire('input');
  await button(r.root, 'Send').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.message').map((c) => [c.args.text, c.host]), [['first', 'box-a'], ['second', 'box-a'], ['third', 'box-a']]);
  assert.deepEqual(r.toasts.map(([text, kind]) => [text, kind]), Array.from({ length: 3 }, () => [
    ['Queued for successor after the current turn', 'info'],
    ['Slash commands arrive as plain text.', 'warning'],
  ]).flat());
});

// ---------------------------------------------------------------- one session (docs/specs/2026-12-20-one-session.md)
function drawerRig(t, responses, extra) {
  const r = rig(t, { 'sessions.transcript': { turns: [] }, 'uploads.list': { items: [] }, ...responses }, extra);
  const panel = new Element('aside');
  r.root.append(panel);
  const drawer = new Drawer(panel, r.root, r.ctx);
  t.after(() => drawer.close());
  return { ...r, panel, drawer };
}
const tabLabels = (panel) => panel.querySelectorAll('.drawer-tabs button').map((b) => b.textContent);
const approval = (detail) => ({ id: 'rq_1', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'npm test', detail, choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], askedAt: new Date().toISOString(), via: 'hook', answer: 'hook', hash: 'rq_1' });

test('drawer tabs are Chat, Terminal and Info; a window with no engine opens on Terminal with its keys and paste box there only', async (t) => {
  const r = drawerRig(t, {
    'tmux.windows': [{ target: 'work:3', name: 'demo-cli', cmd: 'demo-cli' }],
    'tmux.captureMany': { captures: [{ target: 'work:3', ok: true, text: '\x1b[32mready\x1b[0m >', screen: { state: 'idle' }, hash: 'h1' }] },
  });
  await r.drawer.open({ kind: 'window', id: 'work:3', host: 'local', name: 'demo-cli' });
  await settle();
  assert.deepEqual(tabLabels(r.panel), ['Chat', 'Terminal', 'Info']);
  assert.equal(r.drawer.tab, 'term');
  // The colour capture: SGR kept as a styled span, never raw escapes.
  const pre = r.panel.querySelector('.screen');
  assert.equal(pre.textContent, 'ready >');
  assert.equal(pre.querySelector('span').style.color, '#0dbc79');
  assert.deepEqual(r.panel.querySelectorAll('.drawer-foot .keys button').map((b) => b.textContent), ['Enter', 'Esc', '^C', '↑', '↓']);
  assert.ok(field(r.panel, 'textarea', 'Text to paste into the pane'));
  await button(r.panel, 'Chat').click();
  await settle();
  // In Chat: the one composer, and no key row beside it.
  assert.ok(field(r.panel, 'textarea', 'Message'));
  assert.equal(r.panel.querySelector('.drawer-foot .keys'), null);
});

test('drawer sends a window agent its message by window target, and pastes it only when an older daemon cannot find that id', async (t) => {
  let older = false;
  const r = drawerRig(t, {
    'tmux.windows': [{ target: 'work:3', name: 'demo-cli' }],
    'tmux.captureMany': { captures: [{ target: 'work:3', ok: true, text: '>', screen: { state: 'idle' } }] },
    'sessions.message': () => { if (older) throw Object.assign(new Error('session not found: work:3'), { status: 404 }); return { ok: true, via: 'typed' }; },
    'tmux.send': { ok: true },
  });
  await r.drawer.open({ kind: 'window', id: 'work:3', host: 'local', name: 'demo-cli', tab: 'chat' });
  await r.drawer.send('/help');
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.message').map((c) => c.args), [{ id: 'work:3', text: '/help' }]);
  assert.deepEqual(r.drawer.turns.at(-1).delivery, { text: 'typed into the pane', kind: 'ok' });
  older = true;
  await r.drawer.send('status');
  assert.deepEqual(r.calls.filter((c) => c.op === 'tmux.send').map((c) => c.args), [{ target: 'work:3', text: 'status', enter: true }]);
  assert.deepEqual(r.drawer.turns.at(-1).delivery, { text: 'typed into the pane', kind: 'ok' });
  assert.deepEqual(r.toasts, []);   // the fallback is not an error
});

test('drawer shows the request when a send is refused for one, and the reason with Send anyway for any other refusal', async (t) => {
  let refuse = 'request';
  const r = drawerRig(t, {
    'sessions.get': { engine: 'claude', sessionId: 's1', status: 'idle', tmux: 'work:1.0', activity: { state: 'idle', since: new Date(Date.now() - 5000).toISOString() } },
    'sessions.message': (args) => (args.force ? { ok: true, via: 'inbox' } : refuse === 'request' ? { ok: false, refused: 'request', reason: 'it waits on an approval', request: approval('npm test') } : { ok: false, refused: true, reason: 'the input box holds text' }),
  });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'local' });
  r.drawer.ta.value = 'run the tests';
  await r.drawer.send('run the tests');
  // The card replaces the composer; the draft is kept for when the request is done.
  assert.equal(r.drawer.card.model.mode, 'request');
  assert.equal(r.panel.querySelector('.drawer-foot textarea'), null);
  assert.ok(r.panel.querySelector('.drawer-foot .answer-card'));
  assert.equal(r.drawer.draft, 'run the tests');
  assert.equal(r.drawer.turns.length, 0);   // nothing was sent: no echo stays
  refuse = 'other';
  r.drawer.activity = { state: 'idle', since: new Date().toISOString() }; r.drawer.footSig = null;
  r.drawer.sse('activity', { host: 'studio', id: 's1', activity: { state: 'idle', since: new Date().toISOString() } });
  assert.equal(r.drawer.ta.value, 'run the tests');
  await r.drawer.send('run the tests');
  assert.match(r.panel.querySelector('.refusal').textContent, /Not sent: the input box holds text/);
  await button(r.panel, 'Send anyway').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.message').at(-1).args, { id: 's1', text: 'run the tests', force: true });
  assert.deepEqual(r.drawer.turns.at(-1).delivery, { text: 'sent', kind: 'ok' });
});

test('drawer Stop shows while the session works and interrupts it, with Escape on a daemon without sessions.interrupt', async (t) => {
  let older = false;
  const working = { state: 'working', since: new Date(Date.now() - 72_000).toISOString(), turn: { startedAt: new Date(Date.now() - 72_000).toISOString() }, tool: { name: 'Bash', summary: 'npm test', startedAt: new Date().toISOString() } };
  const r = drawerRig(t, {
    'sessions.get': { engine: 'claude', sessionId: 's1', status: 'busy', tmux: 'work:1.0', activity: working },
    'sessions.interrupt': () => { if (older) throw new Error('unknown op: sessions.interrupt'); return { ok: true, via: 'keys' }; },
    'tmux.keys': { ok: true },
  });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'local' });
  // The status line: glyph and what it is doing now.
  assert.match(r.panel.querySelector('.status-line').textContent, /working · 1m 1\ds · Bash npm test/);
  assert.equal(r.panel.querySelector('.status-line .glyph').textContent, '●');
  const stop = button(r.panel, 'Stop');
  assert.equal(stop.hidden, false);
  await stop.click();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.interrupt').map((c) => c.args), [{ id: 's1' }]);
  assert.deepEqual(r.toasts.at(-1), ['Stopped (Escape into the pane)', 'ok']);
  older = true;
  await r.drawer.stop();
  assert.deepEqual(r.calls.filter((c) => c.op === 'tmux.keys').map((c) => c.args), [{ target: 'work:1.0', keys: ['Escape'] }]);
  // An idle session has no Stop.
  r.drawer.sse('activity', { host: 'studio', id: 's1', activity: { state: 'idle', since: new Date().toISOString() } });
  assert.equal(button(r.panel, 'Stop').hidden, true);
  assert.match(r.panel.querySelector('.status-line').textContent, /idle/);
});

test('drawer request card: an approval folds its detail past 15 lines, Allow answers by request id, Deny carries a note', async (t) => {
  const detail = Array.from({ length: 20 }, (_, i) => `step ${i + 1}`).join('\n');
  const r = drawerRig(t, {
    'sessions.get': { engine: 'claude', sessionId: 's1', status: 'idle', tmux: 'work:1.0', activity: { state: 'needs-you', since: new Date().toISOString(), request: approval(detail) } },
    'sessions.answer': { ok: true, via: 'hook' },
  });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'box-a' });
  const card = r.panel.querySelector('.drawer-foot .answer-card');
  assert.ok(card, 'the card is in the foot');
  assert.equal(r.panel.querySelector('.drawer-foot textarea'), null, 'it replaces the composer');
  assert.equal(r.panel.querySelectorAll('.drawer-foot .composer').length, 0, 'no nudges either');
  assert.equal(card.querySelector('.ac-detail').textContent.split('\n').length, 15);
  await button(card, 'Show all 20 lines').click();
  assert.equal(r.panel.querySelector('.ac-detail').textContent.split('\n').length, 20);
  await button(r.panel.querySelector('.answer-card'), 'Deny with a note…').click();
  const note = field(r.panel, 'input', 'Note sent with Deny');
  note.value = 'use npm run test:unit';
  await note.fire('input', { target: { value: 'use npm run test:unit' } });
  await button(r.panel.querySelector('.answer-card'), 'Deny').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.answer').map((c) => [c.args, c.host]), [[{ id: 's1', request: 'rq_1', decision: 'deny', message: 'use npm run test:unit' }, 'box-a']]);
  assert.deepEqual(r.toasts.at(-1).slice(0, 2), ['Denied Bash (through the hook)', 'ok']);
  // Answered here: the card goes and the composer is back, even while a lagging copy of the request still arrives.
  r.drawer.sse('activity', { host: 'box-a', id: 's1', activity: { state: 'needs-you', since: new Date().toISOString(), request: approval(detail) } });
  assert.equal(r.panel.querySelector('.drawer-foot .answer-card'), null);
  assert.ok(field(r.panel, 'textarea', 'Message'));
});

test('drawer request card: a question answers with an option, or in words through the composer', async (t) => {
  const question = { id: 'rq_2', kind: 'question', title: 'Question', summary: 'Which fixtures?', questions: [{ question: 'Which fixtures?', header: 'Fixtures', multiSelect: false, options: [{ label: 'All', description: 'every fixture' }, { label: 'New only' }, { label: 'None' }] }], via: 'hook', answer: 'hook', askedAt: new Date().toISOString() };
  const r = drawerRig(t, {
    'sessions.get': { engine: 'claude', sessionId: 's1', status: 'idle', activity: { state: 'needs-you', since: new Date().toISOString(), request: question } },
    'sessions.answer': { ok: true, via: 'hook' },
  });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'local' });
  const card = r.panel.querySelector('.answer-card');
  assert.match(card.textContent, /Which fixtures\?/);
  assert.match(card.textContent, /every fixture/);
  await button(card, 'Type something else').click();
  assert.equal(field(r.panel, 'textarea', 'Your answer').getAttribute('aria-label'), 'Your answer');
  assert.match(r.panel.querySelector('.answering-head').textContent, /Answering: Which fixtures\?/);
  await r.drawer.send('Only the parser ones');
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.answer').map((c) => c.args), [{ id: 's1', request: 'rq_2', answers: { 'Which fixtures?': 'Only the parser ones' } }]);
  assert.equal(r.calls.filter((c) => c.op === 'sessions.message').length, 0, 'an answer is never a message');
  // A new question: one click on an option answers it.
  r.drawer.sse('activity', { host: 'studio', id: 's1', activity: { state: 'needs-you', since: new Date().toISOString(), request: { ...question, id: 'rq_3' } } });
  const opt = r.panel.querySelector('.answer-card').querySelectorAll('button').find((b) => b.textContent.includes('New only'));
  await opt.click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.answer').at(-1).args, { id: 's1', request: 'rq_3', answers: { 'Which fixtures?': 'New only' } });
});

test('drawer drops a request card that was answered elsewhere and reads the session again', async (t) => {
  let gets = 0;
  const r = drawerRig(t, {
    'sessions.get': () => { gets++; return { engine: 'claude', sessionId: 's1', status: 'idle', activity: gets === 1 ? { state: 'needs-you', since: new Date().toISOString(), request: approval('npm test') } : { state: 'working', since: new Date().toISOString() } }; },
    'sessions.answer': { ok: false, refused: true, reason: 'answered in the pane' },
  });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'local' });
  await button(r.panel.querySelector('.answer-card'), 'Allow').click();
  await settle();
  assert.deepEqual(r.toasts.at(-1), ['Not answered: answered in the pane', 'error', 7000]);
  assert.equal(r.panel.querySelector('.drawer-foot .answer-card'), null);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(gets, 2, 'read again at once');
});

test('drawer follows activity events for its own session only, and a daemon without activity keeps the screen dialog card', async (t) => {
  const strip = { key: 'local|s1', id: 's1', sessionId: 's1', host: 'local', kind: 'session', engine: 'claude', lane: 'wait', screen: 'dialog', dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] }, hash: 'abc', keys: ['1', '2', 'Enter', 'Escape'], tmux: 'work:1' };
  const r = drawerRig(t, {
    'sessions.get': { engine: 'claude', sessionId: 's1', status: 'idle', tmux: 'work:1.0' },
    'tmux.capture': { text: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel', screen: { state: 'dialog' } },
  }, { stripFor: () => strip });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'local' });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.drawer.card.model.mode, 'keys');
  assert.ok(r.panel.querySelector('.drawer-foot .answer-card'), 'the screen dialog card takes the composer\'s place too');
  // Another session's event, or this id on another host: nothing changes.
  r.drawer.sse('activity', { host: 'box-b', id: 's1', activity: { state: 'working', since: new Date().toISOString() } });
  r.drawer.sse('activity', { host: 'studio', id: 's2', activity: { state: 'working', since: new Date().toISOString() } });
  assert.equal(r.drawer.activity, null);
  r.drawer.sse('activity', { host: 'studio', id: 's1', activity: { state: 'working', since: new Date().toISOString() } });
  assert.equal(r.drawer.activity.state, 'working');
  assert.equal(r.drawer.card.model, null, 'a daemon that reports activity says what the session waits on');
});

test('Lanes shows each strip\'s state as a glyph, a request\'s summary as its headline, and answers a one-tap request by its id', async (t) => {
  const now = new Date().toISOString();
  const strips = [
    { ...live('ask'), kind: 'session', key: 'local|ask', host: 'local', lane: 'wait', tail: ['old pane line'], activity: { state: 'needs-you', since: now, request: { id: 'rq_9', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'npm test', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], via: 'hook', answer: 'hook' } } },
    { ...live('long'), kind: 'session', key: 'local|long', host: 'local', lane: 'wait', tail: [], activity: { state: 'needs-you', since: now, request: { id: 'rq_10', kind: 'approval', tool: 'Bash', summary: 'deploy', detail: 'set -e\nnpm run build\nnpm run deploy', via: 'hook', answer: 'hook' } } },
    { ...live('busy', { status: 'busy' }), kind: 'session', key: 'local|busy', host: 'local', lane: 'work', tail: [], activity: { state: 'working', since: now, tool: { name: 'Bash', summary: 'npm run build', startedAt: now } } },
    { ...live('quiet'), kind: 'session', key: 'local|quiet', host: 'local', lane: 'idle', tail: [], activity: { state: 'idle', since: now } },
  ];
  const r = rig(t, { 'native.board': {}, 'events.state': {}, 'events.tail': [], 'sessions.answer': { ok: true, via: 'hook' } },
    { strips: () => strips, state: { frontHost: 'studio', board: { hosts: [], strips } }, shownState: (s) => (s.id === 'quiet' ? 'done' : undefined) ?? (s.activity?.state ?? 'idle') });
  r.mount(board);
  await settle();
  const el = (id) => r.root.querySelector(`.strip[data-key="local|${id}"]`);
  assert.deepEqual(['ask', 'busy', 'quiet'].map((id) => el(id).querySelector('.glyph').textContent), ['◉', '●', '✓']);
  assert.equal(el('ask').querySelector('.glyph').getAttribute('aria-label'), 'needs you');
  assert.match(el('ask').querySelector('.tail').textContent, /asks to run Bash: npm test/);
  assert.match(el('busy').querySelector('.work-line').textContent, /Bash npm run build/);
  assert.match(el('quiet').textContent, /done since you looked/);
  // A command with more to it than its summary is reviewed on its card.
  await button(el('long'), 'Review and answer').click();
  assert.equal(r.opened.at(-1).id, 'long');
  await button(el('ask'), 'Allow').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'sessions.answer').map((c) => c.args), [{ id: 'ask', request: 'rq_9', decision: 'allow' }]);
  assert.match(r.toasts.at(-1)[0], /ask: Allowed Bash \(through the hook\)/);
});

test('drawer: a session that needs you with no request (a dialog only its screen shows) gets the keys card', async (t) => {
  const strip = { key: 'local|s1', id: 's1', sessionId: 's1', host: 'local', kind: 'session', engine: 'claude', lane: 'wait', answer: 'keys', screen: 'dialog', dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] }, hash: 'abc', keys: ['1', '2', 'Enter', 'Escape'], tmux: 'work:1', activity: { state: 'needs-you', since: new Date().toISOString(), source: 'screen' } };
  const r = drawerRig(t, {
    'sessions.get': { engine: 'claude', sessionId: 's1', status: 'idle', tmux: 'work:1.0', activity: strip.activity },
    'tmux.capture': { text: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel', screen: { state: 'dialog' } },
  }, { stripFor: () => strip });
  await r.drawer.open({ kind: 'session', id: 's1', host: 'local' });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.drawer.card.model?.mode, 'keys');
  assert.ok(r.panel.querySelector('.drawer-foot .answer-card'));
  assert.match(r.panel.querySelector('.status-line').textContent, /needs you/);
});

test('the drawer shows the newer activity, and of two as new the stronger state', () => {
  const at = (s) => new Date(Date.parse('2026-12-20T06:00:00Z') + s * 1000).toISOString();
  const idle = { state: 'idle', since: at(0), source: 'registry' };
  assert.equal(newerActivity(idle, { state: 'needs-you', since: at(0), source: 'screen' }).state, 'needs-you');
  assert.equal(newerActivity({ state: 'idle', since: at(5) }, { state: 'working', since: at(1) }).state, 'idle');
  assert.equal(newerActivity({ state: 'working', since: at(1), tool: { name: 'Bash', startedAt: at(9) } }, { state: 'idle', since: at(5) }).state, 'working');
  assert.equal(newerActivity(null, idle), idle);
});
