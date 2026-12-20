// The board: every live agent on every reachable host in three lanes (Waiting on you, Working, Idle), live from the
// `board` stream event (fleet.summary on an older daemon), with the selected strip's details beside it. A waiting
// strip shows its dialog; digits, Enter and Esc answer it (sessions.answer with the hash of the screen shown).
// Answer keys work only on a strip the owner selected themself, here: the selection that arms them starts empty
// whenever the board is shown, so a digit pressed to switch views never lands on a dialog. The agent selected in
// another view (List, Windows, Wall, Space: app.agentSel) is shown, hollow, but arms nothing until it is picked here
// (j/k, Enter or a click). The mouse keeps that: a click selects a strip (a second click opens it), the wheel scrolls
// the list without selecting anything, and hovering only highlights.
import { LANES, answerKeys, pressDrawn } from '../board.js';
import { answerCardRows, keyHints } from '../chat.js';
import { rule, hints, block, keepVisible, sideBySide, ago, tilde } from '../ui.js';
import { fit, truncate, oneLine, padStart, wrap, strWidth } from '../width.js';
import { attentionOf, attentionText, freshnessOf, identityOf, hostStateText, ageText } from '../cohesion.js';

const DOT = { wait: 'wait', work: 'work', idle: 'idle' };
const EMPTY = { wait: 'Nothing waits on you.', work: 'No one is working.', idle: 'Nothing idle.' };

export class BoardView {
  constructor(app) { this.app = app; this.id = 'board'; this.title = 'Lanes'; this.armed = null; this.hoverKey = null; this.top = 0; this.filter = ''; this.filtering = false; }
  get inputActive() { return this.filtering; }
  /** The selected agent, shared with every agent view (app.agentSel, a strip key). */
  get selKey() { return this.app.agentSel ?? null; }
  set selKey(k) { if (this.app.selectAgent) this.app.selectAgent(k); else this.app.agentSel = k; }
  /** Whether the selection was made here (answer keys act only then). */
  isArmed() { return Boolean(this.selKey) && this.armed === this.selKey; }
  pick(key) { this.selKey = key; this.armed = key; this.scrolled = false; }
  /** Shown fresh, nothing here is selected; back from a session it opened, the selection the owner made stays. */
  show({ back = false } = {}) { if (!back) this.armed = null; this.scrolled = false; this.app.refreshBoardSoon(0); }

  strips() {
    const q = this.filter.toLowerCase();
    return this.app.board.strips.filter((s) => !q || [s.name, s.host, s.engine, s.headline, s.cwd, s.tmux, s.windowName].join(' ').toLowerCase().includes(q));
  }
  selected() { return this.selKey ? this.strips().find((s) => s.key === this.selKey) ?? null : null; }
  move(n) {
    const list = this.strips(); if (!list.length) return;
    const cur = this.selKey ? list.findIndex((s) => s.key === this.selKey) : -1;
    const i = cur < 0 ? (n >= 1e6 ? list.length - 1 : 0) : Math.max(0, Math.min(list.length - 1, cur + n));
    this.pick(list[i].key);
  }

  /**
   * The wheel scrolls the list (the selection stays where it is, even out of view); a click selects, then opens; the
   * pointer moving over a strip highlights it (true when what is highlighted changed) and never selects.
   */
  mouse(ev) {
    const M = this.mm; if (!M) return false;
    const inList = ev.y >= M.y0 && ev.y < M.y0 + M.h && ev.x < M.w && ev.x >= 0;
    if (ev.kind === 'move') { const k = inList ? M.index[this.top + ev.y - M.y0] ?? null : null; if (k === this.hoverKey) return false; this.hoverKey = k; return true; }
    if (ev.kind === 'wheel') { this.top = Math.max(0, Math.min(M.total - 1, this.top + 3 * ev.wheel)); this.scrolled = true; return true; }
    if (ev.kind !== 'down' || ev.button !== 0 || this.filtering) return false;
    if (!inList) return false;
    const key = M.index[this.top + ev.y - M.y0];
    if (!key) return false;
    if (key === this.selKey && this.isArmed()) { const s = this.selected(); if (s) this.app.openStrip(s); return true; }
    this.pick(key); return true;
  }
  /** The hovered strip's last line, for the bottom bar. */
  hoverPreview() { const s = this.hoverKey ? this.app.board.strips.find((x) => x.key === this.hoverKey) : null; return s ? `${oneLine(s.name)}: ${oneLine(s.dialog?.question ?? s.ask?.text ?? (s.tail ?? []).filter(Boolean).at(-1) ?? s.headline ?? '')}` : null; }
  clearInput() { if (this.filtering || this.filter) { this.filter = ''; this.filtering = false; return true; } if (this.selKey) { this.selKey = null; return true; } return false; }

  key(ev) {
    if (this.filtering) {
      if (ev.id === 'enter') { this.filtering = false; return true; }
      if (ev.id === 'escape') { this.filtering = false; this.filter = ''; return true; }
      if (ev.id === 'backspace') { this.filter = this.filter.slice(0, -1); return true; }
      if (ev.id === 'paste') { this.filter += oneLine(ev.text); return true; }
      if (ev.ch && !ev.ctrl && !ev.alt) { this.filter += ev.ch; this.selKey = null; return true; }
      return false;
    }
    const s = this.selected();
    // A dialog key presses exactly what the last frame drew, or nothing (board.js pressDrawn); only on a strip picked here.
    if (this.isArmed() && pressDrawn(this.app, s, this.drawn?.key === this.selKey ? this.drawn : null, ev)) return true;
    // A strip carried from another view is picked here by Enter (or a click), never answered by it.
    if (s && !this.isArmed() && (ev.id === 'enter' || ev.id === 'space')) { this.pick(s.key); return true; }
    switch (ev.id) {
      case 'j': case 'down': this.move(1); return true;
      case 'k': case 'up': this.move(-1); return true;
      case 'pgdn': this.move(10); return true;
      case 'pgup': this.move(-10); return true;
      case 'g': case 'home': this.selKey = null; this.move(1); return true;
      case 'G': case 'end': this.move(1e6); return true;
      case 'enter': if (!s) { this.move(1); return true; } this.app.openStrip(s); return true;
      case 'o': case 'right': case 'l': if (s) this.app.openStrip(s); return true;
      case 'r': if (s) this.app.replyTo(s); return true;
      case '/': this.filtering = true; return true;
      case 'R': case 'C-r': this.app.refreshBoardSoon(0, { toast: true }); return true;
      case 'escape': if (this.selKey) { this.selKey = null; return true; } return false;
      default: return false;
    }
  }

  hints() {
    if (this.filtering) return hints([['type', 'to filter'], ['Enter', 'keep'], ['Esc', 'clear']]);
    const s = this.selected();
    if (s && !this.isArmed()) return hints([['Enter', 'pick it here'], ['j/k', 'select'], ['o', 'open'], ['r', 'reply'], ['Esc', 'clear'], ['< >', 'views']]);
    const keys = answerKeys(s);
    if (keys.length) return [...keyHints(keys).map(([t, st]) => [t, st === 'key' ? 'barKey' : 'bar']), ['   ', 'barDim'], ...hints([['o', 'open'], ['r', 'reply'], ['j/k', 'move']])];
    return hints([['j/k', 'select'], ['Enter', s ? 'open' : 'select'], ['r', 'reply'], ['/', 'filter'], ['R', 'refresh'], ['< >', 'views'], ['?', 'help']]);
  }

  #listRows(width) {
    const rows = []; const index = [];
    const list = this.strips();
    const nameW = Math.max(10, Math.min(28, Math.floor(width * 0.24)));
    // folder · host: the one identity every surface shows under a session's title (cohesion.js identityOf).
    const hostW = Math.max(6, Math.min(30, Math.floor(width * 0.22)));
    for (const [lane, title] of LANES) {
      const items = list.filter((s) => s.lane === lane);
      rows.push([[` ${title}`, lane === 'wait' ? 'waitBold' : 'bold'], [items.length ? ` ${items.length}` : '', 'dim']]); index.push(null);
      if (!items.length) { rows.push([['   ' + EMPTY[lane], 'dim']]); index.push(null); }
      for (const s of items) {
        const on = s.key === this.selKey; const armed = on && this.isArmed();
        const who = identityOf(s, { frontHost: this.app.frontHost });
        const old = s.faded || s.stale;   // faded: not recently active; stale: its host did not answer, this is the last good read
        const dot = s.status === 'dead' ? 'err' : old ? 'dim' : DOT[s.lane];
        const head = oneLine(s.dialog?.question ?? s.ask?.text ?? s.headline ?? '');
        const segs = [[armed ? '▌' : on ? '▹' : ' ', 'accent'], [s.lane === 'work' ? '◐ ' : '● ', dot], [fit(who.primary, nameW), old ? 'dim' : on ? 'bold' : null], [' ', null], [fit(who.secondary, hostW), 'dim'], [' ', null], [fit(s.engine ?? '', 7), 'dim'], [padStart(ago(s.since), 4), 'dim'], ['  ', null], [head, s.lane === 'wait' ? 'wait' : 'dim']];
        // Selected here: the selection band. Carried from another view: hollow. Under the pointer: the hover tint.
        rows.push(armed ? { segs, bg: 'sel' } : s.key === this.hoverKey ? { segs, bg: 'hover' } : segs); index.push(s.key);
      }
      rows.push([]); index.push(null);
    }
    return { rows, index };
  }

  /** " (3 min ago)" for a host's last good read, from the board's hosts; "" when it is not known. */
  #hostAge(host) {
    const h = (this.app.board.hosts ?? []).find((x) => x.name === host);
    const t = Date.parse(h?.asOf ?? '');
    return Number.isFinite(t) ? ` (${ageText(Date.now() - t)})` : '';
  }

  #detailRows(s, width) {
    if (!s) {
      const t = this.app.board.totals ?? {};
      const out = [[[' Select an agent with j/k', 'dim']], [], [[` ${t.waiting ?? 0} waiting, ${t.working ?? 0} working, ${t.idle ?? 0} idle`, null]]];
      const now = Date.now();
      for (const h of this.app.board.hosts ?? []) {
        const asOf = Date.parse(h.asOf ?? '');
        const state = h.stale ? hostStateText({ name: h.name, stale: true, ageMs: Number.isFinite(asOf) ? now - asOf : NaN }).replace(/^[^:]*: /, '') : '';
        out.push([[`  ${h.up === false ? '○' : '●'} `, h.up === false ? 'err' : 'idle'], [fit(h.name === 'local' ? this.app.frontHost ?? 'local' : h.name, 18), null], [`${h.waiting ?? 0} waiting  ${h.working ?? 0} working  ${h.idle ?? 0} idle`, 'dim'], [h.error ? `  ${truncate(oneLine(h.error), 40)}` : '', 'err'], [state ? `  ${state}` : '', 'wait']]);
      }
      return out;
    }
    const who = identityOf(s, { frontHost: this.app.frontHost, withWindow: true });
    const host = s.host === 'local' ? this.app.frontHost ?? 'local' : s.host;
    const out = [[[` ${who.primary}`, 'bold'], [`  ${s.engine ?? ''} on ${host}`, 'dim']]];
    if (who.folder || who.window) out.push([[` ${[who.folder, who.window].filter(Boolean).join(' · ')}`, 'dim']]);
    if (s.stale) out.push([[` this host did not answer: this is its last known state${this.#hostAge(s.host)}`, 'wait']]);
    out.push([[` ${s.lane === 'wait' ? (s.ask?.label ?? 'waiting on you') : s.lane === 'work' ? 'working' : s.status === 'dead' ? 'dead' : 'idle'}`, s.lane === 'wait' ? 'waitBold' : s.lane === 'work' ? 'work' : 'idle'], [s.since ? `  since ${ago(s.since)} ago` : '', 'dim']]);
    out.push([]);
    if (!this.isArmed()) out.push([[' selected in another view: Enter or a click picks it here, then its keys answer', 'dim']], []);
    if (s.lane === 'wait') { out.push(...answerCardRows(s, answerKeys(s), width)); out.push([]); }
    const kv = [['tmux', s.tmux ? `${s.tmux}${s.windowName && s.windowName !== s.name ? `  (${s.windowName})` : ''}` : null], ['cwd', s.cwd ? tilde(s.cwd) : null], ['session', s.sessionId ?? (s.kind === 'session' ? s.id : null)], ['status', s.status ?? null]];
    for (const [k, v] of kv) if (v) out.push([[` ${fit(k, 9)}`, 'dim'], [truncate(String(v), Math.max(4, width - 11)), null]]);
    if (s.finished?.text) { out.push([], [[' finished: ', 'idle'], [truncate(oneLine(s.finished.text), Math.max(4, width - 12)), null]]); }
    const tail = (s.tail ?? []).filter(Boolean);
    if (tail.length) { out.push([], [[' last lines', 'dim']]); for (const l of tail.slice(-6)) for (const w of wrap(oneLine(l), Math.max(8, width - 3), { words: false }).slice(0, 2)) out.push([['   ', null], [w, 'dim']]); }
    out.push([], [[' ', null], ...keyHintsPlain(s)]);
    return out;
  }

  render(width, height) {
    const b = this.app.board;
    const t = b.totals ?? {};
    const att = attentionOf(b);
    const fr = freshnessOf(b, { stream: this.app.live });
    // The number is the daemon's (attention); what is old is said so, with the last good rows kept below it.
    const meta = b.loading && !b.strips.length && !b.error ? 'reading the fleet…' : `${attentionText(att)} · ${t.working ?? 0} working · ${t.idle ?? 0} idle on ${b.hosts?.length ?? t.hosts ?? 0} hosts`;
    const note = b.source === 'fleet.summary' ? ' (fleet.summary: this daemon has no native.board)' : '';
    const old = fr.state === 'stale' ? `  ·  ${fr.text}${b.error ? `: ${oneLine(b.error)}` : ''}` : fr.state === 'reconnecting' ? '  ·  reconnecting…' : '';
    const lost = fr.staleHosts.map((x) => hostStateText(x)).join('  ·  ');
    const filt = this.filtering || this.filter ? [['   filter: ', 'dim'], [this.filter, 'accent'], [this.filtering ? '▍' : '', 'accent']] : [];
    // A host that did not answer is named whole: on the header's row when it fits, else on a row of its own under it.
    const one = [[' Lanes  ', 'bold'], [meta, 'dim'], [note, 'dim'], [old, 'wait'], ...(lost ? [[`  ·  ${lost}`, 'wait']] : []), ...filt];
    const fits = one.reduce((n, [t]) => n + strWidth(t), 0) <= width;
    const second = [...(note ? [[note.trim(), 'dim']] : []), ...(lost ? [[`${note ? '  ·  ' : ''}${lost}`, 'wait']] : [])];
    const hdr = fits || !second.length ? [one] : [[[' Lanes  ', 'bold'], [meta, 'dim'], [old, 'wait'], ...filt], [[' ', null], ...second]];
    const { rows, index } = this.#listRows(width >= 110 ? Math.floor(width * 0.56) : width);
    const s = this.selected();
    this.drawn = s && this.isArmed() ? { key: s.key, strip: s } : null;
    const selRow = s ? index.indexOf(s.key) : -1;
    const bodyH = height - 1 - hdr.length;
    const y0 = hdr.length + 1;
    if (width >= 110) {
      const lw = Math.floor(width * 0.56);
      this.top = selRow >= 0 && !this.scrolled ? keepVisible(selRow, this.top, bodyH, rows.length) : Math.min(this.top, Math.max(0, rows.length - bodyH));
      this.mm = { y0, h: bodyH, w: lw, index, total: rows.length };
      const left = rows.slice(this.top, this.top + bodyH);
      const right = this.#detailRows(s, width - lw - 3);
      return block([...hdr, rule(width), ...sideBySide(left, right, lw, width, bodyH)], height);
    }
    // Narrow (the main pane beside the sidebar): the selected strip's details under the list, or, with none selected,
    // the one line that says what to do and what the hosts are.
    const detail = this.#detailRows(s, width);
    const dh = s ? Math.min(detail.length + 1, Math.floor(bodyH / 2)) : Math.min(detail.length + 1, Math.max(2, Math.floor(bodyH / 4)));
    const lh = bodyH - dh;
    this.top = selRow >= 0 && !this.scrolled ? keepVisible(selRow, this.top, lh, rows.length) : Math.min(this.top, Math.max(0, rows.length - lh));
    this.mm = { y0, h: lh, w: width, index, total: rows.length };
    return block([...hdr, rule(width), ...block(rows.slice(this.top, this.top + lh), lh), ...(dh ? [rule(width), ...detail.slice(0, dh - 1)] : [])], height);
  }
}

function keyHintsPlain(s) {
  const keys = answerKeys(s);
  return [...(keys.length ? [...keyHints(keys), [' · ', 'dim']] : []), ['o', 'key'], [' open', 'dim'], [' · ', 'dim'], ['r', 'key'], [' reply', 'dim']];
}
