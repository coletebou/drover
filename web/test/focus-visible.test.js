// Keyboard focus must stay visible (WCAG 2.4.7). ui/style.css draws one ring on :focus-visible; a rule that turns
// the outline off has to draw another indicator for that same element, and a control inside a box that clips its
// overflow has to draw the ring inward, or its edges are cut off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path, { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const css = (await readFile(path.join(UI, 'style.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');

/** Every innermost rule as { selectors, decls }; an @media prelude is left out, its rules are not. */
const rules = [...css.matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
  selectors: sel.split(',').map((x) => x.trim()),
  decls: Object.fromEntries(body.split(';').filter((d) => d.includes(':')).map((d) => { const i = d.indexOf(':'); return [d.slice(0, i).trim(), d.slice(i + 1).trim()]; })),
}));
const isOff = (v) => /^(none|0|0px)$/.test(v ?? '');
const draws = (d) => Boolean((d.outline && !isOff(d.outline)) || (d['box-shadow'] && !isOff(d['box-shadow'])));

/** The selectors that may stand in for `sel`: its own focus state, or :focus-within on a box around it. */
function standIns(sel) {
  const base = sel.replace(/:(focus-visible|focus|hover)\b/g, '');
  const parts = base.split(/\s+/);
  return [`${base}:focus-visible`, `${base}:focus`, ...parts.slice(0, -1).map((_, i) => `${parts.slice(0, i + 1).join(' ')}:focus-within`)];
}

test('the shared focus ring is there', () => {
  assert.ok(rules.some((r) => r.selectors.includes(':focus-visible') && draws(r.decls)));
});

test('a rule that turns the outline off has another focus indicator', () => {
  const bare = rules.filter((r) => isOff(r.decls.outline) || isOff(r.decls['outline-style'])).flatMap((r) => r.selectors)
    .filter((sel) => { const ok = standIns(sel); return !rules.some((r) => draws(r.decls) && r.selectors.some((x) => ok.includes(x))); });
  assert.deepEqual(bare, []);
});

test('no element turns its outline off inline, where the stylesheet cannot draw it back', async () => {
  const files = (await readdir(UI, { recursive: true })).filter((f) => f.endsWith('.js'));
  const found = [];
  for (const f of files) if (/outline(Style)?['"]?\s*[:=]\s*['"`]?(none|0)\b/.test(await readFile(path.join(UI, f), 'utf8'))) found.push(f);
  assert.deepEqual(found, []);
});

test('controls in a box that clips its overflow draw the ring inward', () => {
  for (const sel of ['.host:focus-visible', '.tab:focus-visible', '.seg button:focus-visible', '.files-side :focus-visible', '.space-canvas:focus-visible', '.palette input']) {
    const offset = rules.filter((r) => r.selectors.includes(sel)).map((r) => r.decls['outline-offset']).find(Boolean);
    assert.ok(parseFloat(offset) <= -2, `${sel} has outline-offset ${offset ?? 'unset'}`);
  }
});
