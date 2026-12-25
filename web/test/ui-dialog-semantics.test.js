// What a keyboard or a screen reader gets from the web UI's overlays: the command palette is a modal combobox that
// names its highlighted row, the drawer takes the focus and gives it back, and a redraw does not drop the focus.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Palette } from '../ui/palette.js';
import { Drawer } from '../ui/drawer.js';
import { mountWaiting } from '../ui/pip.js';

// A small DOM whose focus works as a browser's does: an element taken out of the page loses it, to the body.
let active = null;
class El {
  constructor(tag = '', text = '') {
    this.tagName = tag.toUpperCase(); this.text = text; this.nodes = []; this.attrs = {}; this.on = {}; this.dataset = {}; this.style = {}; this.className = '';
    const has = (c) => this.className.split(' ').includes(c);
    this.classList = { contains: has, add: (c) => { if (!has(c)) this.className += ` ${c}`; }, remove: (c) => { this.className = this.className.split(' ').filter((x) => x !== c).join(' '); }, toggle: (c, v = !has(c)) => this.classList[v ? 'add' : 'remove'](c) };
  }
  get children() { return this.nodes.filter((n) => n.tagName); }
  get firstChild() { return this.nodes[0] ?? null; }
  get isConnected() { return this === document.body || Boolean(this.parent?.isConnected); }
  get ownerDocument() { return document; }
  get textContent() { return this.text + this.nodes.map((n) => n.textContent).join(''); }
  set textContent(v) { this.nodes = []; this.text = String(v); }
  get value() { return this.typed ?? this.attrs.value ?? ''; }
  set value(v) { this.typed = v; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  insertBefore(n, ref) { n.remove(); this.nodes.splice(ref ? this.nodes.indexOf(ref) : this.nodes.length, 0, n); n.parent = this; }
  replaceChildren(...list) { while (this.firstChild) this.removeChild(this.firstChild); this.append(...list); }
  append(...list) { for (const x of list) this.insertBefore(x instanceof El ? x : new El('', String(x)), null); }
  removeChild(n) { this.nodes.splice(this.nodes.indexOf(n), 1); n.parent = null; if (active && !active.isConnected) active = document.body; }
  remove() { this.parent?.removeChild(this); }
  contains(n) { for (let x = n; x; x = x.parent) if (x === this) return true; return false; }
  matches(sel) {
    return sel.split(', ').some((one) => {
      const parts = one.split(' '); const leaf = parts.pop();
      const tag = leaf.match(/^[a-z0-9]+/)?.[0]; const id = leaf.match(/#([\w-]+)/)?.[1];
      return (!tag || this.tagName === tag.toUpperCase()) && (!id || this.attrs.id === id)
        && [...leaf.matchAll(/\.([\w-]+)/g)].every(([, c]) => this.classList.contains(c))
        && [...leaf.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].every(([, k, v]) => k in this.attrs && (v === undefined || this.attrs[k] === v))
        && (!parts.length || Boolean(this.parent?.closest(parts.join(' '))));
    });
  }
  closest(s) { return this.matches(s) ? this : this.parent?.closest(s) ?? null; }
  querySelectorAll(s) { return this.children.flatMap((c) => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
  addEventListener(type, fn) { (this.on[type] ??= []).push(fn); }
  removeEventListener() {}
  dispatchEvent() { return true; }
  /** Bubbles to the page; returns the event, with whether it was stopped or its default prevented. */
  fire(type, props = {}) {
    const e = { type, target: this, preventDefault() { e.prevented = true; }, stopPropagation() { e.stopped = true; }, ...props };
    for (let x = this; x && !e.stopped; x = x.parent) { e.currentTarget = x; for (const fn of x.on[type] ?? []) fn(e); }
    return e;
  }
  click() { return this.fire('click'); }
  focus() { if (this.isConnected) active = this; }
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, width: 0 }; }
}

let main, button;
beforeEach(() => {
  const doc = new El('html');
  Object.assign(doc, { body: new El('body'), documentElement: new El('html'), visibilityState: 'visible', createElement: (t) => new El(t), createTextNode: (t) => new El('', t) });
  doc.append(doc.body);
  Object.defineProperty(doc, 'activeElement', { get: () => active });
  const globals = { document: doc, Node: El, window: new El(), localStorage: { getItem: () => null, setItem() {} }, requestAnimationFrame: (fn) => fn() };
  for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  active = doc.body;
  main = new El('main'); main.setAttribute('id', 'main');
  button = new El('button'); main.append(button); doc.body.append(main);
});

const session = (id) => ({ id, name: id, live: true, engine: 'claude', status: 'idle' });
const makeCtx = (extra = {}) => ({
  state: { frontHost: 'studio', snapshot: { sessions: [session('webapp'), session('parser')], windows: [] } },
  host: () => 'local', hosts: () => [], isLocal: () => true, strips: () => [], stripFor: () => null, toast() {}, follow: async () => {},
  callQuiet: async (op) => ({ 'sessions.get': session('webapp'), 'sessions.transcript': { turns: [] }, 'sessions.message': { ok: true } })[op], ...extra,
});
const byText = (root, tag, text) => root.querySelectorAll(tag).find((x) => x.textContent === text);

test('the palette is a modal combobox: its input names the highlighted row as the arrow keys move', async () => {
  const p = new Palette(makeCtx(), []);
  await p.open();
  const box = document.querySelector('[role="dialog"]');
  assert.equal(box.getAttribute('aria-modal'), 'true');
  assert.equal(p.input.getAttribute('role'), 'combobox');
  assert.ok(p.input.getAttribute('aria-label'));
  const list = document.querySelector('[role="listbox"]');
  assert.equal(p.input.getAttribute('aria-controls'), list.getAttribute('id'));
  assert.equal(p.input.getAttribute('aria-expanded'), 'true');
  const named = () => list.querySelector(`#${p.input.getAttribute('aria-activedescendant')}`);
  assert.deepEqual(list.children.map((x) => x.getAttribute('role')), ['option', 'option']);
  assert.equal(named(), list.children[0]);
  p.input.fire('keydown', { key: 'ArrowDown' });
  assert.equal(named(), list.children[1]);
  assert.equal(named().getAttribute('aria-selected'), 'true');
  // No result: said in a live region that was there before, and no row is named.
  const status = box.querySelector('[role="status"]');
  assert.equal(status.textContent, '');
  p.input.value = 'zzz'; p.input.fire('input');
  assert.equal(status.textContent, 'Nothing matches');
  assert.equal(p.input.getAttribute('aria-expanded'), 'false');
  assert.equal(p.input.getAttribute('aria-activedescendant'), null);
});

test('the palette keeps Tab inside, and Escape closes only it and gives the focus back', async () => {
  const p = new Palette(makeCtx(), []);
  button.focus();
  await p.open();
  assert.equal(document.activeElement, p.input);
  for (const shiftKey of [false, true]) {
    assert.ok(p.input.fire('keydown', { key: 'Tab', shiftKey }).prevented);
    assert.equal(document.activeElement, p.input);
  }
  assert.ok(p.input.fire('keydown', { key: 'Escape' }).stopped, 'app.js would close the manager popup with the same key');
  assert.equal(p.isOpen, false);
  assert.equal(document.activeElement, button);
});

async function openDrawer(t, ctx = makeCtx()) {
  const stage = new El('div'); const panel = new El('aside'); stage.append(panel); document.body.append(stage);
  const d = new Drawer(panel, stage, ctx);
  t.after(() => d.close());   // it polls while open
  await d.open({ kind: 'session', id: 'webapp', engine: 'claude', host: 'local' });
  return { d, panel };
}

test('the drawer takes the focus when it opens and gives it back when it closes', async (t) => {
  button.focus();
  const { d, panel } = await openDrawer(t);
  assert.equal(document.activeElement, panel);
  assert.match(panel.querySelector('#drawerTitle').textContent, /webapp/);
  d.close();
  assert.equal(document.activeElement, button);
});

test('the drawer gives the focus to the selected row when the row that opened it was redrawn', async (t) => {
  button.focus();
  const { d } = await openDrawer(t);
  button.remove();
  const row = new El('tr'); row.setAttribute('tabindex', 0); row.setAttribute('aria-selected', 'true'); main.append(row);
  d.close();
  assert.equal(document.activeElement, row);
});

test('closing the drawer leaves the focus alone when the owner is typing elsewhere', async (t) => {
  button.focus();
  const { d } = await openDrawer(t);
  const search = new El('input'); document.body.append(search); search.focus();
  d.close();
  assert.equal(document.activeElement, search);
});

test('the drawer keeps the focus on the tab just pressed and in the message box after a send', async (t) => {
  const { d, panel } = await openDrawer(t);
  byText(panel, 'button', 'Info').focus();
  byText(panel, 'button', 'Info').click();
  assert.equal(document.activeElement, byText(panel, 'button', 'Info'));
  assert.equal(document.activeElement.getAttribute('aria-current'), 'page');
  const before = d.ta; before.focus();
  await d.send('Check the build');
  assert.notEqual(d.ta, before, 'the composer was rebuilt');
  assert.equal(document.activeElement, d.ta);
});

test('a repaint of the waiting board keeps the focus on the same session\'s button', () => {
  const strip = (name) => ({ key: `local|${name}`, id: name, sessionId: name, kind: 'session', name, host: 'local', engine: 'claude', lane: 'wait', answer: 'reply', ask: { kind: 'question', text: 'Ready?' } });
  const ctx = makeCtx(); ctx.state.board = { hosts: [], strips: [strip('webapp'), strip('parser')] };
  const view = mountWaiting(main, ctx);
  const open = (name) => byText(main.querySelectorAll('article').find((x) => x.textContent.includes(name)), 'button', 'Open');
  open('parser').focus();
  view.update();
  assert.equal(document.activeElement, open('parser'));
});

test('the search box in the header is a labelled field, not one inside a button', () => {
  const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html.match(/<div class="cmd"[^>]*>/)[0], /role="button"/);
  assert.match(html.match(/<input id="q"[^>]*>/)[0], /aria-label="/);
});
