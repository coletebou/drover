// The Prompts section's paging buttons (ui/prompts.js), on just enough of a DOM to draw it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

class Node {
  constructor(tag) { Object.assign(this, { tag, childNodes: [], parent: null, dataset: {}, on: {}, className: '', value: '', textContent: '' }); this.classList = { toggle() {} }; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get children() { return this.childNodes; }
  append(...els) { for (const el of els) { el.parent = this; this.childNodes.push(el); } }
  remove() { this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 1); }
  setAttribute() {}
  addEventListener(type, fn) { this.on[type] = fn; }
  find(cls) { return this.className === cls ? this : this.childNodes.map((c) => c.find(cls)).find(Boolean); }
}
const saved = { Node: globalThis.Node, document: globalThis.document };
globalThis.Node = Node;
globalThis.document = { activeElement: null, createElement: (t) => new Node(t), createTextNode: (t) => Object.assign(new Node('#text'), { textContent: t }) };
test.after(() => Object.assign(globalThis, saved));

const { promptsSection } = await import('../ui/prompts.js');
const settle = () => new Promise((r) => setImmediate(r));
const page = (id) => ({ prompts: [{ id, ts: '2026-11-21T22:00:00Z', text: id }], more: true });

test('a refresh while older prompts load leaves "Older prompts" usable', async () => {
  let olderDone;
  const client = { origin: 'http://127.0.0.1:7337', op: async (op, args) => {
    if (op !== 'prompts.list') return null;
    return args.before ? new Promise((r) => { olderDone = () => r(page('p_0')); }) : page('p_1');
  } };
  const s = promptsSection({ getClient: async () => ({ client }), board: () => null, needsOptions: () => false });
  const older = s.el.find('pr-more');
  s.show();
  await settle();
  assert.equal(older.hidden, false);
  older.on.click();
  await settle();
  assert.equal(older.disabled, true, 'one page at a time');
  s.refresh();
  await settle();
  olderDone();
  await settle();
  assert.equal(older.hidden, false);
  assert.equal(older.disabled, false);
});
