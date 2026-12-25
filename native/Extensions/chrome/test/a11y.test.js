// Accessibility of the three pages' static markup and of the popup and options styles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const PAGES = ['options.html', 'popup.html', 'sidepanel.html'];
const css = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '');

const attr = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
const textOf = (html) => html.replace(/<[^>]*>/g, '').trim();

/** Controls in `html` with no accessible name. A placeholder or title does not count as one. */
function unnamed(html) {
  const labels = [...html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)];
  const out = [];
  for (const m of html.matchAll(/<(input|select|textarea|button)\b[^>]*>/g)) {
    const [tag, type] = m;
    if (attr(tag, 'type') === 'hidden') continue;
    if (attr(tag, 'aria-label')?.trim()) continue;
    const ref = attr(tag, 'aria-labelledby');
    if (ref && ref.split(/\s+/).every((id) => html.includes(` id="${id}"`))) continue;
    if (type === 'button') {
      const text = textOf(html.slice(m.index + tag.length, html.indexOf('</button>', m.index)));
      if (/[\p{L}\p{N}]/u.test(text)) continue;
    } else {
      const id = attr(tag, 'id');
      if (labels.some(([, a, body]) => textOf(body) && ((id && attr(` ${a}`, 'for') === id) || body.includes(tag)))) continue;
    }
    out.push(tag);
  }
  return out;
}

test('the name check itself catches unnamed controls', () => {
  assert.equal(unnamed('<input id="a" placeholder="x"><button title="x">⚙</button><select></select>').length, 3);
  assert.deepEqual(unnamed('<label for="a">A</label><input id="a"><label><input type="checkbox"> B</label><button>Go</button>'), []);
});

for (const page of PAGES) {
  test(`${page}: language, title, named controls, no positive tabindex`, () => {
    const html = read(page);
    assert.match(html, /<html[^>]*\slang="[a-z]/);
    assert.match(html, /<title>[^<]*\S[^<]*<\/title>/);
    assert.deepEqual(unnamed(html), []);
    assert.doesNotMatch(html, /\stabindex="[1-9]/);
  });
}

test('the notification error is an alert: it is unhidden with its text, which a polite status does not announce', () => {
  const tag = read('options.html').match(/<p id="notification-error"[^>]*>/)[0];
  assert.equal(attr(tag, 'role'), 'alert');
});

/** Custom properties of the dark (first) and light (second) :root block in ui/theme.css. */
function schemes() {
  const [dark, light] = [...css('ui/theme.css').matchAll(/:root\s*\{([^}]*)\}/g)]
    .map(([, body]) => Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)].map(([, k, v]) => [k, v])));
  return { dark, light: { ...dark, ...light } };
}

function contrast(a, b) {
  const lum = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const CHROME_PLACEHOLDER = '#757575'; // the browser's own colour, in both schemes, when a page sets none

// One rule in the shared theme covers the options page, the popup and the side panel.
for (const file of ['ui/theme.css']) {
  test(`${file}: placeholder text meets 4.5:1 on the field background`, () => {
    const name = css(file).match(/(?:^|\})\s*::placeholder\s*\{[^}]*color:\s*var\(--([\w-]+)\)/)?.[1];
    for (const [scheme, vars] of Object.entries(schemes())) {
      const ratio = contrast(name ? vars[name] : CHROME_PLACEHOLDER, vars['bg-4']);
      assert.ok(ratio >= 4.5, `${scheme}: ${ratio.toFixed(2)}:1`);
    }
  });
}

test('reduced motion also stops animated ::before and ::after, which the theme rule for * does not match', () => {
  for (const file of ['options.css', 'popup.css', 'sidepanel.css']) {
    const src = css(file);
    const reduced = [...src.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{((?:[^{}]*\{[^}]*\})*)\s*\}/g)].map((m) => m[1]).join('\n');
    for (const [, sel] of src.matchAll(/([^{}]+::(?:before|after))\s*\{[^}]*animation:(?!\s*none)[^}]*\}/g)) {
      assert.ok(reduced.replace(/\s+/g, ' ').includes(`${sel.trim()} { animation: none; }`), `${file}: ${sel.trim()}`);
    }
  }
});

test('no focus outline is removed', () => {
  for (const file of ['ui/theme.css', 'options.css', 'popup.css', 'sidepanel.css']) {
    assert.doesNotMatch(css(file), /outline(?:-style|-width)?:\s*(?:none|0)\b/, file);
  }
});
