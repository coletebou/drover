// The header's search box as assistive technology gets it (ui/index.html): a named field in a search landmark, never a
// field inside a button. What is inside a role="button" is presentational: a screen reader may not offer it at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
const VOID = new Set(['input', 'meta', 'link', 'br', 'hr', 'img']);

/** Every element of the page as { tag, attrs, parents } (parents from the outermost in); the page is plain, well-formed HTML. */
function elements() {
  const out = []; const open = [];
  for (const [, end, name, rest] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>/gi)) {
    const tag = name.toLowerCase();
    if (end) { assert.equal(open.pop()?.tag, tag, `</${tag}> closes the element that is open`); continue; }
    const attrs = Object.fromEntries([...rest.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? '']));
    const el = { tag, attrs, parents: [...open] };
    out.push(el);
    if (!VOID.has(tag)) open.push(el);
  }
  assert.deepEqual(open.map((x) => x.tag), [], 'every element is closed');
  return out;
}
const all = elements();
const byId = (id) => all.find((x) => x.attrs.id === id);

test('no form control or button sits inside a button', () => {
  const controls = all.filter((x) => ['input', 'select', 'textarea', 'button'].includes(x.tag));
  assert.ok(controls.length > 3, 'the header has its controls');
  const nested = controls.filter((x) => x.parents.some((p) => p.tag === 'button' || p.attrs.role === 'button'));
  assert.deepEqual(nested.map((x) => x.attrs.id), []);
});

test('the search field has a name of its own, in the words it shows', () => {
  const { attrs } = byId('q');
  assert.ok(attrs['aria-label']);
  assert.equal(attrs['aria-label'], attrs.placeholder);
});

test('the search field is in a search landmark that is not a Tab stop itself', () => {
  const box = byId('cmd');
  assert.equal(box.attrs.role, 'search');
  assert.equal(box.attrs.tabindex, undefined);
  assert.ok(byId('q').parents.includes(box));
});
