// The Read last reply button (ui/read-button.js), the DOM around read-reply.js, against a small fake document: that
// it follows the reader and the settings, that a press toasts the reason when it cannot read, that it stops a reply
// whose key it no longer stands for, and above all that it lets go of what it subscribed to on dispose(), even when it
// never reached the page (the Wall used to build one and replace it before it was ever attached).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

class FakeNode { constructor() { this.parentNode = null; this.children = []; } get firstChild() { return this.children[0] ?? null; } get isConnected() { return this.parentNode?.isConnected ?? this.root === true; } append(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } } }
class FakeText extends FakeNode { constructor(t) { super(); this.textContent = t; } }
class FakeElement extends FakeNode {
  constructor(tag) { super(); this.tag = tag; this.attrs = {}; this.listeners = {}; this.hidden = false; this.title = ''; this.className = ''; this.classes = new Set(); this.classList = { toggle: (c, on) => { if (on) this.classes.add(c); else this.classes.delete(c); } }; this.dataset = {}; this.style = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  async click() { for (const f of this.listeners.click ?? []) await f({}); }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = [new FakeText(v)]; this.children[0].parentNode = this; }
}
const page = new FakeElement('body'); page.root = true;

const saved = Object.fromEntries(['document', 'Node', 'speechSynthesis', 'SpeechSynthesisUtterance'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
const define = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
const synth = { voices: [{ voiceURI: 'v', name: 'v', lang: 'en-US', localService: true, default: true }], getVoices() { return this.voices; }, addEventListener() {}, cancel() {}, speak() {}, speaking: false, pending: false };
let readButton;
before(async () => {
  define('document', { createElement: (t) => new FakeElement(t), createTextNode: (t) => new FakeText(t) });
  define('Node', FakeNode);
  define('speechSynthesis', synth);
  define('SpeechSynthesisUtterance', class { constructor(t) { this.text = t; } });
  ({ readButton } = await import('../ui/read-button.js'));
});
after(() => { for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });

/** A reader and a notifier that count who is subscribed, and a toast that keeps what it was told. */
function rig({ enabled = true, key = 'drawer:s1', hasText = true, text = async () => 'Some reply.' } = {}) {
  const subs = new Set(); const nsubs = new Set();
  const state = { enabled, reading: null, toggled: [], stopped: 0, toasts: [] };
  const reader = {
    enabled: () => state.enabled, isReading: (k) => state.reading === k,
    on: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    toggle: async (k, md) => { state.toggled.push([k, md]); if (state.reading === k) { state.reading = null; return 'stopped'; } state.reading = k; return 'started'; },
    stop: () => { state.stopped += 1; state.reading = null; },
  };
  const notifier = { settings: { speech: { localOnly: true } }, on: (fn) => { nsubs.add(fn); return () => nsubs.delete(fn); } };
  const ctx = { reader, notifier, toast: (...a) => state.toasts.push(a) };
  const cur = { key, hasText };
  const btn = readButton({ ctx, key: () => cur.key, text, hasText: () => cur.hasText });
  return { btn, subs, nsubs, state, cur, ctx, tell: () => { for (const f of [...subs]) f(state.reading); } };
}
const settle = () => new Promise((r) => setImmediate(r));

describe('read-button: subscriptions', () => {
  test('a button holds a reader and a notifier subscription, and dispose() releases both even if it never reached the page', async () => {
    const { btn, subs, nsubs } = rig();
    assert.equal(btn.el.isConnected, false);
    assert.equal(subs.size, 1); assert.equal(nsubs.size, 1);
    btn.dispose();
    assert.equal(subs.size, 0); assert.equal(nsubs.size, 0);
    btn.dispose();                                                            // twice is fine
  });

  test('after dispose() a reader event or a settings event does nothing', async () => {
    const { btn, subs, tell } = rig();
    await settle();
    btn.dispose();
    btn.el.hidden = 'untouched';
    tell();
    assert.equal(btn.el.hidden, 'untouched');
    assert.equal(subs.size, 0);
    btn.sync();
    assert.equal(btn.el.hidden, 'untouched', 'a late sync (a voice lookup that finished) leaves a disposed button alone');
  });

  test('a button that was on the page and then left it still lets go by itself', async () => {
    const { btn, subs, tell } = rig();
    await settle();
    page.append(btn.el);
    tell();
    assert.equal(subs.size, 1, 'still attached: still subscribed');
    page.children.splice(page.children.indexOf(btn.el), 1); btn.el.parentNode = null;
    tell();
    assert.equal(subs.size, 0, 'seen leaving the page: released');
  });

  test('building many buttons and disposing each leaves no subscription behind', () => {
    const r = rig();
    const more = Array.from({ length: 200 }, () => readButton({ ctx: r.ctx, key: () => 'wall:x', text: async () => '' }));
    assert.equal(r.subs.size, 201);
    for (const b of more) b.dispose();
    assert.equal(r.subs.size, 1);
  });
});

describe('read-button: how it looks and what a press does', () => {
  test('hidden while the setting is off, shown with the action name once on', async () => {
    const off = rig({ enabled: false });
    assert.equal(off.btn.el.hidden, true);
    const on = rig();
    await settle();
    assert.equal(on.btn.el.hidden, false);
    assert.equal(on.btn.el.firstChild.textContent, 'Read last reply');
    off.btn.dispose(); on.btn.dispose();
  });

  test('a press reads the reply for its key; the label turns into Stop while it is read, and a second press stops it', async () => {
    const r = rig();
    await settle();
    await r.btn.el.click();
    assert.deepEqual(r.state.toggled[0], ['drawer:s1', 'Some reply.']);
    assert.equal(r.btn.el.firstChild.textContent, 'Stop reading');
    await r.btn.el.click();
    assert.deepEqual(r.state.toggled[1], ['drawer:s1', '']);
    assert.equal(r.btn.el.firstChild.textContent, 'Read last reply');
    r.btn.dispose();
  });

  test('a session that has said nothing: aria-disabled, and a press says why instead of reading', async () => {
    const r = rig({ hasText: false });
    await settle();
    assert.equal(r.btn.el.getAttribute('aria-disabled'), 'true');
    await r.btn.el.click();
    assert.equal(r.state.toggled.length, 0);
    assert.match(r.state.toasts[0][0], /not said anything/);
    r.btn.dispose();
  });
});

describe('read-button: the reply it stands for', () => {
  test('when its key changes while its reply is being read (the session behind the chat changed), that reply is stopped', async () => {
    const r = rig();
    await settle();
    await r.btn.el.click();
    assert.equal(r.state.reading, 'drawer:s1');
    r.cur.key = 'drawer:s2';
    r.btn.sync();
    assert.equal(r.state.stopped, 1);
    assert.equal(r.state.reading, null);
    assert.equal(r.btn.el.firstChild.textContent, 'Read last reply');
    r.btn.dispose();
  });

  test('a key change while nothing of its own is being read stops nothing (an alert, or another control\'s reply)', async () => {
    const r = rig();
    await settle();
    r.state.reading = 'wall:other';
    r.cur.key = 'drawer:s2';
    r.btn.sync();
    assert.equal(r.state.stopped, 0);
    assert.equal(r.state.reading, 'wall:other');
    r.btn.dispose();
  });
});
