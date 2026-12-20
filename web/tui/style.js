// Colors and attributes for the TUI as SGR escapes at the terminal's color depth: truecolor (COLORTERM), 256
// colors, 16, or none (NO_COLOR, TERM=dumb). With no color the attributes stay (bold, dim, reverse, underline),
// so selection and emphasis still read. Styles are named (THEME) or plain objects { fg, bg, bold, dim, italic,
// underline, reverse } with colors as #rrggbb. Pure; tests in test/tui-render.test.js.

/** 0 (no color), 4 (16 colors), 8 (256) or 24 (truecolor) for this environment. */
export function colorDepth(env = process.env) {
  const forced = String(env.DROVER_TUI_COLOR ?? '').toLowerCase();
  if (forced) return { none: 0, never: 0, '16': 4, '256': 8, truecolor: 24, '24bit': 24 }[forced] ?? 8;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 0;   // no-color.org: any non-empty value
  const term = String(env.TERM ?? '');
  if (!term || term === 'dumb') return 0;
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? '')) return 24;
  if (/256|^(tmux|screen|xterm-ghostty|xterm-kitty|alacritty|wezterm|foot)/.test(term)) return 8;
  return 4;
}

// One palette, readable on dark and light terminal backgrounds (foregrounds are mid-tone; the only backgrounds are
// the selection, the hover tint and the bars, which carry their own foreground).
const C = {
  text: null, faint: '#8a8f98', accent: '#5fa8d3', wait: '#e0a030', work: '#5f9fdf', idle: '#7fb069', err: '#e05d5d',
  you: '#5fa8d3', mgr: '#b48ead', code: '#c7a76c', link: '#5fa8d3', key: '#e0a030', barBg: '#30343c', barFg: '#d8dce3',
  selBg: '#3c4656', selFg: '#ffffff', tabOn: '#ffffff', tabOnBg: '#4a6a8a', okFg: '#7fb069',
  // Hover: a quieter band than the selection (darker, no blue), with its own light foreground so it reads on a light
  // terminal too; on the bars a step lighter than the bar.
  hoverBg: '#262c34', hoverFg: '#e6e9ee', barHoverBg: '#454d5a', subOnBg: '#3a4250',
  // The one-session frame (herder's tokens, mapped onto this palette): a state per activity-model STATE_TOKEN, the
  // panel a tool block sits on, the diff, the mode badges and the toasts.
  info: '#6fc3df', panelBg: '#1d2128', addFg: '#7fb069', delFg: '#e05d5d', addBg: '#1d2f24', delBg: '#3a1f26',
  badgeFg: '#111216', promptBg: '#5fa8d3', navBg: '#8a8f98', requestBg: '#e0a030', leaderBg: '#b48ead', termBg: '#7fb069',
};

export const THEME = {
  plain: {},
  bold: { bold: true },
  dim: { fg: C.faint },
  italic: { italic: true },
  under: { underline: true },
  accent: { fg: C.accent },
  accentBold: { fg: C.accent, bold: true },
  wait: { fg: C.wait }, waitBold: { fg: C.wait, bold: true },
  work: { fg: C.work }, idle: { fg: C.idle }, ok: { fg: C.okFg },
  err: { fg: C.err }, errBold: { fg: C.err, bold: true },
  you: { fg: C.you, bold: true }, mgr: { fg: C.mgr, bold: true }, other: { fg: C.wait, bold: true },
  code: { fg: C.code }, link: { fg: C.link, underline: true },
  key: { fg: C.key, bold: true },
  head: { bold: true, underline: true },
  bar: { fg: C.barFg, bg: C.barBg }, barDim: { fg: C.faint, bg: C.barBg }, barKey: { fg: C.key, bg: C.barBg, bold: true },
  barOk: { fg: C.okFg, bg: C.barBg }, barWait: { fg: C.wait, bg: C.barBg, bold: true }, barErr: { fg: C.err, bg: C.barBg, bold: true },
  tab: { fg: C.barFg, bg: C.barBg }, tabOn: { fg: C.tabOn, bg: C.tabOnBg, bold: true }, tabNum: { fg: C.faint, bg: C.barBg },
  sel: { fg: C.selFg, bg: C.selBg },
  hover: { fg: C.hoverFg, bg: C.hoverBg },
  barHover: { fg: C.selFg, bg: C.barHoverBg }, barKeyHover: { fg: C.key, bg: C.barHoverBg, bold: true }, barDimHover: { fg: C.barFg, bg: C.barHoverBg },
  tabHover: { fg: C.selFg, bg: C.barHoverBg }, tabOnHover: { fg: C.tabOn, bg: C.tabOnBg, bold: true, underline: true },
  sub: { fg: C.faint }, subOn: { fg: C.tabOn, bg: C.subOnBg, bold: true }, subHover: { fg: C.hoverFg, bg: C.hoverBg }, subOnHover: { fg: C.tabOn, bg: C.subOnBg, bold: true, underline: true },
  cursor: { reverse: true },
  rule: { fg: C.faint },
  // Activity states (web/ui/activity-model.js STATE_TOKEN -> stateStyle): a glyph in one of these, never colour alone.
  stateAttention: { fg: C.wait, bold: true }, stateError: { fg: C.err, bold: true }, stateInfo: { fg: C.info, bold: true },
  stateWorking: { fg: C.work }, stateIdle: { fg: C.idle }, stateMuted: { fg: C.faint },
  // The transcript (OpenCode's look): the owner's bar, a tool block's panel, a diff.
  userBar: { fg: C.you, bold: true }, toolBar: { fg: C.faint, bg: C.panelBg }, panel: { bg: C.panelBg }, panelDim: { fg: C.faint, bg: C.panelBg },
  panelErr: { fg: C.err, bg: C.panelBg }, diffAdd: { fg: C.addFg, bg: C.addBg }, diffDel: { fg: C.delFg, bg: C.delBg },
  badge: { fg: C.badgeFg, bg: C.navBg, bold: true }, badgePrompt: { fg: C.badgeFg, bg: C.promptBg, bold: true }, badgeNavigate: { fg: C.badgeFg, bg: C.navBg, bold: true },
  badgeRequest: { fg: C.badgeFg, bg: C.requestBg, bold: true }, badgeLeader: { fg: C.badgeFg, bg: C.leaderBg, bold: true }, badgeTerm: { fg: C.badgeFg, bg: C.termBg, bold: true },
  open: { bold: true }, openBar: { fg: C.accent, bold: true },
  toastBar: { fg: C.accent, bold: true }, toastOk: { fg: C.okFg, bold: true }, toastWarn: { fg: C.wait, bold: true }, toastErr: { fg: C.err, bold: true },
  toastText: { fg: C.hoverFg, bg: C.barBg }, button: { fg: C.barFg, bg: C.barBg }, buttonOn: { fg: C.tabOn, bg: C.tabOnBg, bold: true },
};

/** The style name for an activity state (needs-you, error, done, working, idle, ended, unknown): the STATE_TOKEN's. */
const STATE_STYLE = { 'needs-you': 'stateAttention', error: 'stateError', done: 'stateInfo', working: 'stateWorking', idle: 'stateIdle', ended: 'stateMuted', unknown: 'stateMuted' };
export const stateStyle = (state) => STATE_STYLE[state] ?? 'stateMuted';
// What a style becomes with no color: emphasis through attributes alone.
const MONO = { hover: { underline: true }, barHover: { underline: true }, barKeyHover: { bold: true, underline: true }, barDimHover: { underline: true }, tabHover: { underline: true }, tabOnHover: { reverse: true, bold: true, underline: true }, sub: { dim: true }, subOn: { reverse: true }, subHover: { underline: true }, subOnHover: { reverse: true, underline: true }, sel: { reverse: true }, tabOn: { reverse: true, bold: true }, bar: {}, barDim: { dim: true }, barKey: { bold: true }, barOk: {}, barWait: { bold: true }, barErr: { bold: true }, tab: {}, tabNum: { dim: true }, dim: { dim: true }, wait: { bold: true }, waitBold: { bold: true }, err: { bold: true }, errBold: { bold: true }, you: { bold: true }, mgr: { bold: true }, other: { bold: true }, link: { underline: true }, key: { bold: true },
  stateAttention: { bold: true, reverse: true }, stateError: { bold: true }, stateInfo: { bold: true }, stateWorking: {}, stateIdle: { dim: true }, stateMuted: { dim: true }, rule: { dim: true },
  userBar: { bold: true }, toolBar: { dim: true }, panel: {}, panelDim: { dim: true }, panelErr: { bold: true }, diffAdd: { bold: true }, diffDel: { dim: true },
  badge: { reverse: true, bold: true }, badgePrompt: { reverse: true, bold: true }, badgeNavigate: { reverse: true }, badgeRequest: { reverse: true, bold: true }, badgeLeader: { reverse: true, bold: true }, badgeTerm: { reverse: true, bold: true },
  toastBar: { bold: true }, toastOk: { bold: true }, toastWarn: { bold: true }, toastErr: { bold: true }, toastText: { reverse: true }, button: {}, buttonOn: { reverse: true, bold: true }, openBar: { bold: true } };

const hex = (c) => { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const CUBE = [0, 95, 135, 175, 215, 255];
function to256([r, g, b]) {
  const near = (v) => CUBE.reduce((best, x, i) => (Math.abs(x - v) < Math.abs(CUBE[best] - v) ? i : best), 0);
  const ci = 16 + 36 * near(r) + 6 * near(g) + near(b);
  const cc = [CUBE[near(r)], CUBE[near(g)], CUBE[near(b)]];
  const avg = Math.round((r + g + b) / 3); const gi = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const gv = 8 + gi * 10;
  const d = (a) => (a[0] - r) ** 2 + (a[1] - g) ** 2 + (a[2] - b) ** 2;
  return d([gv, gv, gv]) < d(cc) ? 232 + gi : ci;
}
const BASIC = [[0, 0, 0], [205, 49, 49], [13, 188, 121], [229, 229, 16], [36, 114, 200], [188, 63, 188], [17, 168, 205], [229, 229, 229],
  [102, 102, 102], [241, 76, 76], [35, 209, 139], [245, 245, 67], [59, 142, 234], [214, 112, 214], [41, 184, 219], [255, 255, 255]];
function to16(rgb) {
  let best = 0, bd = Infinity;
  BASIC.forEach((c, i) => { const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2; if (d < bd) { bd = d; best = i; } });
  return best;
}
function colorCode(c, depth, bg) {
  const rgb = hex(c);
  if (depth === 24) return `${bg ? 48 : 38};2;${rgb.join(';')}`;
  if (depth === 8) return `${bg ? 48 : 38};5;${to256(rgb)}`;
  const i = to16(rgb); return String((i < 8 ? 30 : 90) + (i % 8) + (bg ? 10 : 0));
}

// With 16 colors the hover band maps to plain black, which a dark terminal does not show: it underlines too.
const LOW = { hover: { fg: C.hoverFg, bg: C.hoverBg, underline: true }, subHover: { fg: C.hoverFg, bg: C.hoverBg, underline: true } };
const named = (style, depth) => (depth === 0 && MONO[style]) || (depth === 4 && LOW[style]) || THEME[style] || {};

/** The hover variant of a named style (a bar segment keeps its bar look, a step lighter); 'hover' for the rest. */
export const hoverOf = (style) => (typeof style === 'string' && THEME[`${style}Hover`] ? `${style}Hover` : 'hover');

/** The style object for a name or object, with the line background merged in (a segment's own bg wins). */
export function resolve(style, depth, bg) {
  const base = typeof style === 'string' ? named(style, depth) : (style ?? {});
  if (!bg) return base;
  const back = typeof bg === 'string' ? named(bg, depth) : bg;
  return { ...back, ...base, bg: base.bg ?? back.bg, fg: base.fg ?? back.fg, reverse: base.reverse || back.reverse };
}

/** The SGR escape that sets exactly this style from a reset state ('' for the plain style). */
export function sgr(st, depth) {
  const p = [];
  if (st.bold) p.push('1'); if (st.dim) p.push('2'); if (st.italic) p.push('3'); if (st.underline) p.push('4'); if (st.reverse) p.push('7');
  if (depth > 0 && st.fg) p.push(colorCode(st.fg, depth, false));
  if (depth > 0 && st.bg) p.push(colorCode(st.bg, depth, true));
  return p.length ? `\x1b[${p.join(';')}m` : '';
}
