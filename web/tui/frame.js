// The frame (docs/specs/2026-12-20-one-session.md, after herder's tui-design.md §1 and §7): where each region of the
// screen goes at a width, and the row helpers that put regions side by side and draw a box or a toast over a row.
//   <= 64 columns: the phone, one full-width pane under a two-row header, a button bar at the bottom;
//   65-119: a sidebar (default 30, 22-44, or a strip of glyphs when collapsed), a rule, the main pane;
//   >= 120: and a details panel on the right (36-42).
// The last row is always the mode bar (its own row; it never covers content). Pure; tests in test/tui-frame.test.js.
import { clusters, clusterWidth, strWidth, truncate } from './width.js';

export const PHONE_MAX = 64;
export const DETAILS_MIN = 120;
export const SIDEBAR = Object.freeze({ min: 22, max: 44, def: 30, strip: 3 });
const MAIN_MIN = 30;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * The regions at a size. opts: sidebar (the owner's width), collapsed (the sidebar is a strip of glyphs), details
 * (false: the owner hid the panel). Returns { phone, rows, body, sidebar: {x, w} | null, main: {x, w},
 * details: {x, w} | null, rules: [x...] } with body = the rows above the mode bar.
 */
export function layout(cols, rows, { sidebar = SIDEBAR.def, collapsed = false, details = true, zoom = false } = {}) {
  const body = Math.max(1, rows - 1);
  if (cols <= PHONE_MAX) return { phone: true, cols, rows, body, sidebar: null, main: { x: 0, w: cols }, details: null, rules: [] };
  // Zoomed (prefix z): the main area alone, as herdr zooms a pane.
  if (zoom) return { phone: false, zoom: true, cols, rows, body, sidebar: null, main: { x: 0, w: cols }, details: null, rules: [] };
  const detW = details && cols >= DETAILS_MIN ? clamp(Math.round(cols / 4), 36, 42) : 0;
  let sbW = collapsed ? SIDEBAR.strip : clamp(Math.round(sidebar), SIDEBAR.min, SIDEBAR.max);
  // The main pane keeps room for a readable line: the sidebar gives way first, then the details panel goes.
  let room = cols - sbW - 1 - (detW ? detW + 1 : 0);
  if (room < MAIN_MIN && !collapsed) { sbW = Math.max(SIDEBAR.min, sbW - (MAIN_MIN - room)); room = cols - sbW - 1 - (detW ? detW + 1 : 0); }
  const dW = room < MAIN_MIN ? 0 : detW;
  const mainW = cols - sbW - 1 - (dW ? dW + 1 : 0);
  const out = { phone: false, cols, rows, body, sidebar: { x: 0, w: sbW }, main: { x: sbW + 1, w: mainW }, details: null, rules: [sbW] };
  if (dW) { out.details = { x: sbW + 1 + mainW + 1, w: dW }; out.rules.push(sbW + 1 + mainW); }
  return out;
}

/** Which region column x is in: 'sidebar', 'rule:<i>', 'main', 'details'. */
export function regionAt(L, x) {
  if (L.phone) return 'main';
  for (let i = 0; i < L.rules.length; i++) if (x === L.rules[i]) return `rule:${i}`;
  if (L.sidebar && x < L.sidebar.x + L.sidebar.w) return 'sidebar';
  if (L.details && x >= L.details.x) return 'details';
  return 'main';
}

/** The segments of a row ([[text, style, bg]], bg resolved from the row's own), no wider than w and padded to it. */
export function fitRow(row, w) {
  const segs = row == null ? [] : typeof row === 'string' ? [[row]] : Array.isArray(row) ? row : row.segs ?? [];
  const rowBg = row && typeof row === 'object' && !Array.isArray(row) ? row.bg ?? null : null;
  const out = []; let used = 0;
  for (const s of segs) {
    const [t0, style, bg] = typeof s === 'string' ? [s] : s;
    if (used >= w) break;
    let t = String(t0 ?? ''); if (!t) continue;
    let tw = strWidth(t);
    if (used + tw > w) { t = truncate(t, w - used); tw = strWidth(t); }
    out.push([t, style ?? null, bg ?? rowBg]); used += tw;
  }
  if (used < w) out.push([' '.repeat(w - used), null, rowBg]);
  return out;
}

/**
 * Regions side by side into full rows: parts = [{ rows, w }] left to right, or a rule { rule: true, style }. Each
 * region's row is cut and padded to its width and keeps its own background, so a selected row in the main pane
 * colours the main pane only. Returns h rows, each an array of segments.
 */
export function compose(parts, h) {
  const out = [];
  for (let y = 0; y < h; y++) {
    const row = [];
    for (const p of parts) {
      if (p.rule) row.push([p.char ?? '│', p.style ?? 'rule', null]);
      else row.push(...fitRow(p.rows[y], p.w));
    }
    out.push(row);
  }
  return out;
}

/** Columns [from, to) of a row's segments (bg resolved), a wide character cut in half becoming a space. */
export function sliceRow(row, from, to) {
  const out = []; let x = 0;
  const segs = row == null ? [] : typeof row === 'string' ? [[row]] : Array.isArray(row) ? row : row.segs ?? [];
  const rowBg = row && typeof row === 'object' && !Array.isArray(row) ? row.bg ?? null : null;
  for (const s of segs) {
    const [t0, style, bg] = typeof s === 'string' ? [s] : s;
    if (x >= to) break;
    let piece = '';
    for (const g of clusters(String(t0 ?? ''))) {
      const gw = clusterWidth(g);
      if (x >= from && x + gw <= to) piece += g;
      else if (x < to && x + gw > from) piece += ' '.repeat(Math.min(to, x + gw) - Math.max(from, x));
      x += gw;
      if (x >= to) break;
    }
    if (piece) out.push([piece, style ?? null, bg ?? rowBg]);
  }
  if (x < to && to !== Infinity) out.push([' '.repeat(to - Math.max(x, from)), null, rowBg]);
  return out;
}

/** A row with columns [x, x + w) replaced by segs (cut and padded to w): a box or a toast drawn over what is there. */
export function spliceRow(row, x, segs, w, total) {
  return [...sliceRow(row, 0, x), ...fitRow(segs, w), ...sliceRow(row, x + w, total)];
}
