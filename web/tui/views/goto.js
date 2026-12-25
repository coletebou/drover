// The go-to picker (Ctrl-G anywhere, Herdr's go-to): every agent on every host in a box over the screen, filtered as
// you type. Tab and Shift-Tab step the state filter (all, blocked, working, done, idle) and a click on a state chip
// toggles it. Not Herdr's "letters filter while the box is empty": agent names start with those letters (demo-*,
// web-*), and the first letter of a name must always type. Enter, or a click, selects the agent in Agents › Herd,
// opens it there and puts the cursor in its composer (or its ask, when it is blocked). The ranking is herd-model.js
// gotoMatches.
import { Composer } from '../composer.js';
import { boxOver, inside, clicked, score } from './overlays.js';
import { gotoMatches, stateCell, glyphSet, agentStateOf } from '../herd-model.js';
import { stateLabel, stateGlyph } from '../../ui/agents.js';
import { hints } from '../ui.js';
import { oneLine, strWidth, truncate } from '../width.js';

const CHIPS = ['blocked', 'working', 'done', 'idle'];

export class GotoPicker {
  constructor(app, { states = new Set() } = {}) {
    this.app = app; this.input = new Composer(); this.sel = 0; this.hoverIdx = -1; this.top = 0;
    this.states = new Set(states); this.set = glyphSet(app.env ?? process.env);
  }
  matches() { return gotoMatches(this.app.board.strips, { query: this.input.value, states: this.states, score, hostLabel: (h) => this.app.hostLabel?.(h) ?? h }); }
  pick(s) { this.app.closeModal(); if (s) this.app.gotoAgent(s); }
  key(ev) {
    const m = this.matches();
    if (ev.id === 'escape' || ev.id === 'C-c' || ev.id === 'C-g') { this.app.closeModal(); return; }
    if (ev.id === 'enter') { this.pick(m[Math.min(this.sel, m.length - 1)]); return; }
    if (ev.id === 'down' || ev.id === 'C-n') { this.sel = Math.min(m.length - 1, this.sel + 1); return; }
    if (ev.id === 'up' || ev.id === 'C-p') { this.sel = Math.max(0, this.sel - 1); return; }
    if (ev.id === 'tab' || ev.id === 'S-tab') { this.stepState(ev.id === 'tab' ? 1 : -1); return; }
    if (ev.id === 'pgdn') { this.sel = Math.min(m.length - 1, this.sel + 10); return; }
    if (ev.id === 'pgup') { this.sel = Math.max(0, this.sel - 10); return; }
    if (this.input.handle(ev) === true) this.sel = 0;
  }
  /** Tab: all, then one state at a time (blocked, working, done, idle), then all again. */
  stepState(n) {
    const order = [null, ...CHIPS];
    const cur = this.states.size === 1 ? [...this.states][0] : null;
    const next = order[(order.indexOf(cur) + n + order.length) % order.length];
    this.states = new Set(next ? [next] : []); this.sel = 0;
  }
  toggleState(st) { if (this.states.has(st)) this.states.delete(st); else this.states.add(st); this.sel = 0; }
  hints() { return hints([['type', 'to find'], ['Tab', 'state'], ['↑↓', 'choose'], ['Enter', 'open'], ['Esc', 'close']]); }
  #at(ev, m) {
    if (!this.box || !inside(this.box, ev)) return -1;
    const i = this.top + ev.y - (this.box.y0 + 1) - 3;
    return i >= this.top && ev.y < this.box.y0 + this.box.h - 1 && m[i] ? i : -1;
  }
  mouse(ev) {
    const m = this.matches();
    if (ev.kind === 'move') { const i = this.#at(ev, m); if (i === this.hoverIdx) return false; this.hoverIdx = i; return true; }
    if (ev.kind === 'wheel') { this.sel = Math.max(0, Math.min(m.length - 1, this.sel + ev.wheel)); return true; }
    if (!clicked(ev)) return false;
    if (!inside(this.box, ev)) { this.app.closeModal(); return true; }
    if (ev.y === this.box.y0 + 2) { const c = (this.chipHits ?? []).find((h) => ev.x >= h.x0 && ev.x < h.x1); if (c) { this.toggleState(c.st); return true; } return false; }
    const i = this.#at(ev, m);
    if (i < 0) return false;
    this.pick(m[i]); return true;
  }
  overlay(frame, cols, rows) {
    const m = this.matches();
    this.sel = Math.max(0, Math.min(this.sel, m.length - 1));
    const h = Math.max(3, Math.min(16, rows - 9));
    const top = Math.max(0, Math.min(this.sel - h + 1, m.length - h)); this.top = top;
    const w = Math.max(20, Math.min(84, cols - 4)); const inner = w - 4;
    const chips = []; const spans = []; let x = 2;
    for (const st of CHIPS) {
      const on = this.states.has(st); const label = `${on ? '[' : ' '}${stateGlyph(st, this.set)} ${st}${on ? ']' : ' '}`;
      chips.push([label, on ? 'accentBold' : 'dim'], [' ', null]); spans.push({ st, x0: x, x1: x + strWidth(label) }); x += strWidth(label) + 1;
    }
    const body = [[['› ', 'accent'], [this.input.value, null]], [['  ', null], ...chips, [this.states.size ? '' : '  all states · Tab steps', 'dim']], []];
    const hostOf = (s) => this.app.hostLabel?.(s.host ?? 'local') ?? s.host;
    m.slice(top, top + h).forEach((s, i) => {
      const on = top + i === this.sel;
      const st = agentStateOf(s);
      const [g, gs] = stateCell(st, this.set);
      const right = [stateLabel(st), hostOf(s), s.project].filter(Boolean).join(' · ');
      const name = truncate(oneLine(s.name ?? s.id ?? ''), Math.max(8, inner - 4 - Math.min(strWidth(right), Math.floor(inner / 2)) - 2));
      const room = Math.max(0, inner - 4 - strWidth(name));
      const r = truncate(right, Math.max(0, room - 2));
      const segs = [[on ? '▸ ' : '  ', 'accent'], [g, gs], [' ', null], [name, on ? 'bold' : null], [' '.repeat(Math.max(1, room - strWidth(r))), null], [r, 'dim']];
      body.push(on ? { segs, bg: 'sel' } : top + i === this.hoverIdx ? { segs, bg: 'hover' } : segs);
    });
    if (!m.length) body.push([[this.app.board.strips.length ? '  nothing matches' : '  no agents on the board yet', 'dim']]);
    const r = boxOver(frame, cols, rows, { title: `Go to an agent · ${m.length}`, body, width: w, top: 2 }); this.box = r;
    this.chipHits = spans.map((c) => ({ ...c, x0: r.left + 2 + c.x0, x1: r.left + 2 + c.x1 }));
    this.cur = { row: r.y0 + 1, col: r.left + 4 + this.input.layout(1000).cursorCol };
  }
  cursor() { return this.cur ?? null; }
}
