import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Drawer } from '../ui/drawer.js';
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

// One composer, one send: the drawer asks agents.send and the daemon picks the channel, with or without a pane.
for (const tmuxTarget of [undefined, 'work:1']) {
  test(`Antigravity drawer sends through agents.send ${tmuxTarget ? 'even with a pane' : 'without a pane target'}`, async (t) => {
    const r = rig(t, {
      'sessions.get': { engine: 'antigravity', sessionId: 'agy-1', tmux: tmuxTarget, status: 'idle' },
      'sessions.transcript': { turns: [] },
      'agents.send': { ok: true, via: 'inbox', agent: { id: 'agy-1', name: 'agy-1', host: 'box-a', engine: 'antigravity', state: 'idle' } },
    });
    const panel = new Element('aside');
    r.root.append(panel);
    const drawer = new Drawer(panel, r.root, r.ctx);
    t.after(() => drawer.close());
    await drawer.open({ kind: 'session', id: 'agy-1', engine: 'antigravity', host: 'box-a' });
    assert.ok(drawer.ta);
    await drawer.send('Check the build');
    assert.deepEqual(r.calls.filter((c) => ['agents.send', 'sessions.message', 'tmux.send'].includes(c.op)), [
      { op: 'agents.send', args: { id: 'agy-1', text: 'Check the build' }, host: 'box-a' },
    ]);
    assert.equal(panel.querySelector('.send-receipt').textContent, 'sent · inbox');
  });
}

test('drawer keeps the draft on an inbox refusal and reports an offline mailbox without claiming delivery', async (t) => {
  let offline = false;
  const r = rig(t, {
    'sessions.get': { engine: 'antigravity', sessionId: 'agy-1', status: 'idle' },
    'sessions.transcript': { turns: [] },
    'agents.send': () => { if (!offline) throw new Error('the session has no live pane'); return { ok: false, queued: true, why: 'host is offline' }; },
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
  // Queued for an offline host is said on the receipt line under the box, not in a toast.
  assert.equal(r.toasts.length, 1);
  assert.equal(panel.querySelector('.send-receipt').textContent, 'queued: host is offline');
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
  assert.match(r.root.textContent, /working \(stale\)/);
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
  const r = rig(t, { 'agents.send': { ok: true, via: 'inbox', queuedBehindTurn: true, queued: true, resolvedTo: { name: 'successor' }, warning: 'Slash commands arrive as plain text.' } });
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
  assert.deepEqual(r.calls.filter((c) => c.op === 'agents.send').map((c) => [c.args.text, c.host]), [['first', 'box-a'], ['second', 'box-a'], ['third', 'box-a']]);
  assert.deepEqual(r.toasts.map(([text, kind]) => [text, kind]), Array.from({ length: 3 }, () => [
    ['Queued for successor after the current turn', 'info'],
    ['Slash commands arrive as plain text.', 'warning'],
  ]).flat());
});

// A board strip whose session's hook holds a request: Allow and Deny (or the question's options) answer it by its id,
// with no key buttons; one with more to read opens its card; a strip with no request keeps its keys exactly.
test('Lanes answers a request in place by its id, opens one with more to read, and keeps keys for a strip without one', async (t) => {
  const approval = { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', detail: 'npm test', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], answer: 'hook' };
  const long = { ...approval, id: 'rq_11112222', tool: 'Edit', title: 'Edit a file', summary: 'src/a.js', detail: Array.from({ length: 12 }, (_, i) => `+ line ${i}`).join('\n') };
  const question = { id: 'rq_99aa88bb', kind: 'question', tool: 'AskUserQuestion', title: 'Fruit', summary: 'Which fruit?', questions: [{ question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple' }, { label: 'Pear' }] }], answer: 'hook' };
  const asking = (id, request) => ({ ...live(id), key: `box-a|${id}`, host: 'box-a', sessionId: id, kind: 'session', lane: 'wait', state: 'blocked', reported: true, tmux: `work:${id}`, request, hash: request.id, keys: ['1', '2', 'Enter', 'Escape'], answer: 'keys', dialog: { question: `${request.title}: ${request.summary}`, options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] }, ask: { kind: 'decision', label: 'needs a decision', text: request.summary, options: [] } });
  const keysOnly = { ...live('k'), key: 'box-a|k', host: 'box-a', sessionId: 'k', kind: 'session', lane: 'wait', state: 'blocked', screen: 'dialog', tmux: 'work:k', hash: 'h-k', keys: ['1', '2', 'Enter', 'Escape'], answer: 'keys', dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] }, ask: { kind: 'decision', label: 'needs a decision', text: 'Do you want to proceed?', options: [] } };
  const strips = [asking('a', approval), asking('b', long), asking('q', question), keysOnly];
  const replies = [{ ok: false, refused: true, reason: 'that request was already settled (answered in the pane)' }, { ok: true, via: 'hook', decision: 'allow' }, { ok: true, via: 'hook', decision: 'allow' }];
  const r = rig(t, { 'native.board': { strips, hosts: [] }, 'events.state': {}, 'events.tail': [], 'agents.answer': () => replies.shift() }, { strips: () => strips, attention: () => ({ count: 4, waiting: 4, stalled: 0, items: [] }) });
  r.ctx.state.board = { strips, hosts: [] };
  r.mount(board);
  await settle();
  const stripEl = (id) => r.root.querySelectorAll('.strip').find((x) => x.getAttribute('data-key') === `box-a|${id}`);
  const labels = (id) => stripEl(id).querySelectorAll('.strip-keys button').map((b) => b.textContent);
  assert.deepEqual(labels('a'), ['Allow', 'Deny']);
  assert.match(stripEl('a').querySelector('.tail').textContent, /^Run a command: npm test$/);
  assert.deepEqual(labels('b'), ['Review and answer'], 'twelve lines of diff are read on the card');
  assert.deepEqual(labels('q'), ['Apple', 'Pear']);
  assert.deepEqual(labels('k'), ['1. Yes', '2. No', 'Enter', 'Esc'], 'no request: the dialog\'s keys, as before');
  // A refusal: said, nothing marked answered, the board read again.
  await button(stripEl('a'), 'Allow').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'agents.answer').map((c) => [c.args, c.host]), [[{ id: 'a', request: 'rq_0a1b2c3d', decision: 'allow' }, 'box-a']]);
  assert.deepEqual(r.toasts.at(-1), ['a: not answered, that request was already settled (answered in the pane)', 'error', 7000]);
  assert.deepEqual(labels('a'), ['Allow', 'Deny']);
  await button(stripEl('q'), 'Pear').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => c.op === 'agents.answer').at(-1).args, { id: 'q', request: 'rq_99aa88bb', answers: { 'Which fruit?': 'Pear' } });
  assert.match(stripEl('q').querySelector('.strip-keys').textContent, /Answered/);
  await button(stripEl('b'), 'Review and answer').click();
  assert.deepEqual(r.opened.at(-1), { kind: 'session', id: 'b', host: 'box-a', engine: 'claude', name: 'b', tmux: 'work:b', sessionId: 'b' });
  assert.equal(r.calls.some((c) => c.op === 'tmux.answer' || c.op === 'sessions.answer'), false, 'no key pressed for a request');
});

test('the waiting window answers a request by its id: Allow and Deny, never keys', async (t) => {
  const request = { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', detail: 'npm test', choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], answer: 'hook' };
  const strip = { ...live('a'), key: 'box-a|a', host: 'box-a', sessionId: 'a', kind: 'session', lane: 'wait', state: 'blocked', reported: true, tmux: 'work:a', request, hash: request.id, keys: ['1', '2', 'Enter', 'Escape'], answer: 'keys', dialog: { question: 'Run a command: npm test', options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] }, ask: { kind: 'decision', label: 'needs a decision', text: 'npm test', options: [] } };
  const r = rig(t, { 'agents.answer': { ok: true, via: 'hook', decision: 'deny' } });
  r.ctx.state.board = { hosts: [], strips: [strip] };
  r.ctx.strips = () => [strip];
  const pip = mountWaiting(r.root, r.ctx);
  t.after(() => pip.destroy());
  const acts = r.root.querySelector('.pip-acts');
  assert.deepEqual(acts.querySelectorAll('button').map((b) => b.textContent), ['Allow', 'Deny', 'Open']);
  await button(acts, 'Deny').click();
  await settle();
  assert.deepEqual(r.calls.filter((c) => /answer$/.test(c.op)).map((c) => [c.op, c.args, c.host]), [['agents.answer', { id: 'a', request: 'rq_0a1b2c3d', decision: 'deny' }, 'box-a']]);
  assert.match(r.root.querySelector('.pip-acts').textContent, /Answered/);
});
