// Keyboard focus must stay visible (WCAG 2.4.7). ui/style.css draws one ring on :focus-visible; a rule that turns
// the outline off has to draw another indicator for that same element, and a control inside a box that clips its
// overflow has to draw the ring inward, or its edges are cut off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path, { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = path.join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const css = await readFile(path.join(UI, 'style.css'), 'utf8');

/** Split on `sep` (a regex for one character) where it is not inside parentheses or brackets. */
function splitTop(text, sep) {
  const out = ['']; let depth = 0;
  for (const c of text) {
    if (c === '(' || c === '[') depth++; else if (c === ')' || c === ']') depth--;
    if (!depth && sep.test(c)) out.push(''); else out[out.length - 1] += c;
  }
  return out.map((x) => x.trim()).filter(Boolean);
}
/** One selector as its plain alternatives: `:is(.a, .b) i` is `.a i` and `.b i` (:where() the same). */
function alternatives(sel) {
  const m = sel.match(/:(?:is|where)\(((?:[^()]|\([^()]*\))*)\)/);
  if (!m) return [splitTop(sel.replace(/\s*([>+])\s*/g, ' $1 '), /\s/).join(' ')];
  return splitTop(m[1], /,/).flatMap((x) => alternatives(sel.slice(0, m.index) + x + sel.slice(m.index + m[0].length)));
}
/** Every innermost rule, in order, as { selectors, decls }; an @media prelude is left out, its rules are not. */
function parse(text) {
  return [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: splitTop(sel, /,/).flatMap(alternatives),
    decls: Object.fromEntries(body.split(';').filter((d) => d.includes(':')).map((d) => { const i = d.indexOf(':'); return [d.slice(0, i).trim(), d.slice(i + 1).replace(/!\s*important/, '').trim()]; })),
  }));
}

const OFF = ['outline', 'outline-style', 'outline-width', 'outline-color'];
/** A value that leaves nothing to see; a colour function's own zeros (rgb(0 0 0)) do not count. */
const isOff = (v) => /(^|\s)(none|0[a-z]*|transparent|initial|unset)(\s|$)/.test((v ?? '').replace(/\([^)]*\)/g, ''));
const turnsOff = (d) => OFF.some((p) => isOff(d[p]));
const draws = (d) => Boolean((d.outline && !turnsOff(d)) || (d['box-shadow'] && d['box-shadow'] !== 'none'));

/** Does a ring on `x` show focus on `sel`? Its own focus state, a sibling drawn from it (a switch's track), or :focus-within on it or a box around it. */
function standsIn(x, sel) {
  const base = sel.replace(/:(focus-visible|focus-within|focus|hover)(?![\w-])/g, '');
  const parts = base.split(' ');
  return [`${base}:focus-visible`, `${base}:focus`].some((f) => x === f || x.startsWith(`${f} + `) || x.startsWith(`${f} ~ `))
    || parts.some((_, i) => x === `${parts.slice(0, i + 1).join(' ')}:focus-within`);
}
/** Selectors whose outline is turned off with nothing in its place. A focus rule that does it is excused only by itself or a later rule: it has already won over the earlier ones. */
function bareSelectors(rules) {
  return rules.flatMap((r, i) => (turnsOff(r.decls) ? r.selectors.map((sel) => ({ sel, i })) : []))
    .filter(({ sel }) => !sel.includes(':not(:focus-visible)'))
    .filter(({ sel, i }) => !rules.slice(sel.includes(':focus') ? i : 0).some((r) => draws(r.decls) && r.selectors.some((x) => standsIn(x, sel))))
    .map(({ sel }) => sel);
}
/** Controls in a box that clips its overflow: the ring has to go inward. */
const CLIPPED = ['.host:focus-visible', '.tab:focus-visible', '.seg button:focus-visible', '.files-side :focus-visible', '.space-canvas:focus-visible', '.palette input'];
const outward = (rules) => CLIPPED.filter((sel) => !(parseFloat(rules.filter((r) => r.selectors.includes(sel)).map((r) => r.decls['outline-offset']).filter(Boolean).at(-1)) <= -2));

const rules = parse(css);

test('the shared focus ring is there', () => {
  assert.ok(rules.some((r) => r.selectors.includes(':focus-visible') && draws(r.decls)));
});

test('a rule that turns the outline off has another focus indicator', () => {
  assert.deepEqual(bareSelectors(rules), []);
});

test('no element turns its outline off inline, where the stylesheet cannot draw it back', async () => {
  const files = (await readdir(UI, { recursive: true })).filter((f) => f.endsWith('.js'));
  const found = [];
  for (const f of files) if (/outline(Style)?['"]?\s*[:=]\s*['"`]?(none|0)\b/.test(await readFile(path.join(UI, f), 'utf8'))) found.push(f);
  assert.deepEqual(found, []);
});

test('controls in a box that clips its overflow draw the ring inward', () => {
  assert.deepEqual(outward(rules), []);
});

// The checker itself, on a small sheet with the shared ring, one inward ring and one row ring in it.
const SHEET = ':focus-visible { outline: 2px solid var(--steel); outline-offset: 1px; } .tbl tr[tabindex]:focus-visible { outline: 2px solid var(--steel); } .tab:focus-visible { outline-offset: -2px; }\n';
const bare = (extra) => bareSelectors(parse(SHEET + extra));

test('the checker flags a rule that hides focus', () => {
  for (const [extra, sel] of [
    ['.menu button:focus-visible { background: red; outline: none; }', '.menu button:focus-visible'],
    ['.cmd input { outline: 0; }', '.cmd input'],
    ['.tbl tr[tabindex]:focus-visible { outline: none; }', '.tbl tr[tabindex]:focus-visible'],
    [':focus-visible { outline: none; }', ':focus-visible'],
    ['.tab:focus-visible { outline: none !important; }', '.tab:focus-visible'],
    ['.btn:focus-visible { outline-width: 0; }', '.btn:focus-visible'],
    ['.btn:focus-visible { outline: 2px solid transparent; }', '.btn:focus-visible'],
    ['.btn:focus-visible { outline: 2px solid red; outline-width: 0; }', '.btn:focus-visible'],
    ['.cmd:focus-within { outline: 2px solid red; } .cmd:focus-within { outline: none; }', '.cmd:focus-within'],
  ]) assert.deepEqual(bare(extra), [sel], extra);
  assert.deepEqual(bare(':is(.a, .b) { outline: none; } .a:focus-visible { outline: 2px solid red; }'), ['.b']);
  assert.ok(!outward(parse(SHEET)).includes('.tab:focus-visible'));
  assert.ok(outward(parse(`${SHEET}.tab:focus-visible { outline-offset: 3px; }`)).includes('.tab:focus-visible'));
});

test('the checker accepts a rule that leaves focus visible', () => {
  for (const extra of [
    '.btn:focus:not(:focus-visible) { outline: none; }',
    '.sw input { outline: none; } .sw input:focus-visible + .track { outline: 2px solid red; }',
    '.cmd input { outline: 0; } .cmd:focus-within { outline: 2px solid red; }',
    '.row { outline: none; } .row:focus-visible { box-shadow: 0 0 0 2px red; }',
    '.row:focus-visible { outline: none; box-shadow: 0 0 0 2px red; }',
    ':is(.a, .b) { outline: none; } :is(.a, .b):focus-visible { outline: 2px solid red; }',
    '.btn:focus-visible { outline: 2px solid rgb(0 0 0); }',
  ]) assert.deepEqual(bare(extra), [], extra);
});
