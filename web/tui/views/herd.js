// Agents › Herd: the agent frame, where `drover tui` lands. Herdr's shape (a sidebar of every agent with its state
// rolled up, modes with a badge, a go-to picker) around one agent at a time (views/agent-pane.js), so an agent is one
// thing everywhere: one state word and glyph, one composer, one way a message travels.
//
//   sidebar  the fleet as glyph+count, the manager pinned first, ATTENTION (blocked, failed, done: most urgent first),
//            then GROUPS by project (g: host, tmux session), each with its rolled-up glyph and counts, collapsible
//   main     the selected agent: header, chat | term | info, and one composer (or, blocked, its ask in its place)
//
// Modes, named by the badge at the left of the footer:
//   NAVIGATE  the sidebar has focus: j/k move, Enter or l opens (and focuses the composer), h collapses, / filters,
//             b w d i toggle state filters, g groups, a jumps to its tmux pane, x interrupts (x again), s marks seen,
//             r refreshes, Tab chat/term/info, digits and the other global keys still switch workspaces
//   PROMPT    typing to the agent: Enter sends, Shift-Enter or Ctrl-J a new line, Esc back to NAVIGATE, PgUp/PgDn scroll
//   BLOCKED   the agent's ask in place of the composer: its digits, y/n, Enter and Escape answer it (only the ask the
//             last frame drew, with its screen hash; a request its hook holds by the request's id: y allow, n deny, a
//             question's digits, Esc dismiss), m writes a message instead, h or Left back to the sidebar
//   FILTER    typing the sidebar's filter
//   TERMINAL  the term tab live, typed into directly (live-term.js): Enter on the term tab (an empty composer's Enter,
//             or i on an ask) enters it; every key, Ctrl-C included, goes to the agent's pane through agents.keys, which
//             the daemon refuses on a dialog the owner's delegate holds (the reason in the footer, still TERMINAL);
//             Ctrl-\ then Esc leaves. Switching agents, leaving Herd or the agent leaving the board ends it.
// A phone (64 columns or fewer) shows the list or the agent, never both: Enter opens the agent full screen, Esc or the
// back button returns. Mouse: a click on a row selects and opens it, on a group folds it, on a tab switches it; the
// wheel scrolls what is under it; hover only highlights.
import { AgentPane } from './agent-pane.js';
import { sidebarRows, sidebarRow, summarySegs, keepCursor, moveCursor, selectable, herdLayout, glyphSet, nextGrouping, STATE_KEYS, GROUP_TITLE, agentStateOf, hasTerm } from '../herd-model.js';
import { PREFIX_LABEL } from '../live-term.js';
import { keysToAgent, markSeen, attachInfo } from '../agent-send.js';
import { jumpPlan } from '../jump.js';
import { stripKey } from '../board.js';
import { block, hints, keepVisible } from '../ui.js';
import { rowWidth } from '../screen.js';
import { strWidth, truncate, oneLine } from '../width.js';
import { stateGlyph } from '../../ui/agents.js';

const BADGE = { NAVIGATE: 'modeNav', PROMPT: 'modePrompt', BLOCKED: 'modeBlocked', FILTER: 'modeFilter', TERMINAL: 'modeTerm' };
const segsOf = (r) => (Array.isArray(r) ? r : r?.segs ?? []);
/** Segments cut to w columns, padded to exactly w, each carrying the row's background. */
function fitRow(r, w) {
  const bg = Array.isArray(r) ? null : r?.bg ?? null;
  const out = []; let used = 0;
  for (const [t, st, b] of segsOf(r)) {
    if (used >= w) break;
    const s = String(t ?? ''); const sw = strWidth(s);
    if (used + sw <= w) { out.push([s, st, b ?? bg]); used += sw; } else { const c = truncate(s, w - used); out.push([c, st, b ?? bg]); used += strWidth(c); }
  }
  if (used < w) out.push([' '.repeat(w - used), null, bg]);
  return out;
}

export class HerdView {
  constructor(app) {
    this.app = app; this.id = 'herd'; this.title = 'Herd';
    this.set = glyphSet(app.env ?? process.env);
    const kept = app.histories?.herd ?? {};
    this.groupBy = ['project', 'host', 'session'].includes(kept.groupBy) ? kept.groupBy : 'project';
    this.collapsed = new Set(Array.isArray(kept.collapsed) ? kept.collapsed : []);
    this.query = ''; this.states = new Set();
    this.atRow = 'manager'; this.lastKey = null; this.lastGid = null; this.lastIndex = 0;
    this.focus = 'side'; this.phoneOpen = false; this.top = 0; this.hoverRow = null;
    this.confirmX = null;
    this.pane = new AgentPane(app, this);
  }

  // ------------------------------------------------------------ state
  get inputActive() { return this.focus === 'filter' || this.focus === 'main' || this.focus === 'terminal'; }
  /** TERMINAL mode: the App hands every key here, its own global keys included. */
  get rawKeys() { return this.focus === 'terminal'; }
  mode() { return this.focus === 'terminal' ? 'TERMINAL' : this.focus === 'filter' ? 'FILTER' : this.focus === 'main' ? (this.pane.asking() ? 'BLOCKED' : 'PROMPT') : 'NAVIGATE'; }
  rows() {
    return sidebarRows(this.app.board.strips, { manager: this.app.board.manager, groupBy: this.groupBy, collapsed: this.collapsed, query: this.query, states: this.states });
  }
  /** The cursor's row, kept on the same agent (or its group, or its place) when the board re-sorts. */
  cursorRow(rows = this.rows()) {
    // Until the owner moves, the cursor starts on the most urgent agent (the first ATTENTION row), not the manager.
    if (!this.placed && rows.some((r) => r.kind === 'agent')) { this.placed = true; if (!this.atRow || this.atRow === 'manager') this.atRow = rows.find((r) => r.kind === 'agent')?.id ?? this.atRow; }
    this.atRow = keepCursor(rows, this.atRow, { key: this.lastKey, gid: this.lastGid, index: this.lastIndex });
    const i = rows.findIndex((r) => r.id === this.atRow);
    const r = rows[i] ?? null;
    if (r) { this.lastIndex = i; this.lastKey = r.kind === 'agent' ? r.key : null; this.lastGid = r.gid ?? null; }
    return r;
  }
  selectedStrip() { const r = this.cursorRow(); return r?.kind === 'agent' ? r.strip : null; }
  #saveView() { if (!this.app.histories) return; this.app.histories.herd = { groupBy: this.groupBy, collapsed: [...this.collapsed].slice(0, 200) }; this.app.saveHistory?.('herdMarker', []); }

  /** Move the cursor to a row id; an agent row selects that agent everywhere and shows it in the pane. */
  setCursor(id, { open = false } = {}) {
    this.atRow = id; this.placed = true;
    const r = this.cursorRow();
    if (r?.kind === 'agent') { this.app.selectAgent?.(r.key); this.pane.show(r.strip, { open }); }
    this.app.invalidate();
    return r;
  }
  /** Select an agent by strip key (the go-to picker, another view's selection): its group row, else its attention row. */
  selectKey(key, { open = false } = {}) {
    let rows = this.rows();
    let r = rows.find((x) => x.kind === 'agent' && x.key === key && x.where === 'group') ?? rows.find((x) => x.kind === 'agent' && x.key === key);
    if (!r) {
      // Hidden by a filter or a folded group: show it.
      const s = this.app.board.strips.find((x) => stripKey(x) === key);
      if (!s) return false;
      this.query = ''; this.states.clear();
      for (const g of [...this.collapsed]) if (rows.some((x) => x.kind === 'group' && x.gid === g)) this.collapsed.delete(g);
      rows = this.rows();
      r = rows.find((x) => x.kind === 'agent' && x.key === key && x.where === 'group') ?? rows.find((x) => x.kind === 'agent' && x.key === key);
      if (!r) return false;
    }
    this.setCursor(r.id, { open });
    return true;
  }
  /**
   * Open the agent under the cursor: shown in the pane, marked seen, the composer (or its ask) focused. terminal (Enter
   * in NAVIGATE): on the term tab, its terminal itself (TERMINAL mode) instead of the composer, which l still opens.
   */
  open({ terminal = false } = {}) {
    const r = this.cursorRow();
    if (!r) return;
    if (r.kind === 'manager') { this.app.go('manager'); return; }
    if (r.kind === 'group') { this.toggleGroup(r); return; }
    if (r.kind !== 'agent') return;
    this.pane.show(r.strip, { open: true });
    this.app.selectAgent?.(r.key);
    this.phoneOpen = true;
    // On the term tab the terminal itself is what Enter opens (TERMINAL mode); a blocked agent opens on its ask.
    if (terminal && this.pane.tab === 'term' && hasTerm(r.strip) && !this.pane.ask()) { this.enterTerminal(); return; }
    this.focusMain();
  }
  focusMain() { if (this.focus === 'terminal') this.leaveTerminal(); if (this.pane.strip()) { this.focus = 'main'; if (this.layout?.phone) this.phoneOpen = true; } this.app.invalidate(); }
  focusSide() { if (this.focus === 'terminal') this.leaveTerminal(); this.focus = 'side'; this.app.invalidate(); }
  /** Back to the list (a phone's back button and Esc). */
  back() { if (this.focus === 'terminal') this.leaveTerminal(); this.focus = 'side'; this.phoneOpen = false; this.app.invalidate(); }

  /** TERMINAL mode on the pane's agent: its term tab, live, every key to its pane. False for an agent with no terminal. */
  enterTerminal() {
    const s = this.pane.strip();
    if (!s) return false;
    if (!hasTerm(s)) { this.app.toast(`${oneLine(s.name ?? '')} has no terminal (it runs without a tmux pane): there is no TERMINAL mode for it`, 'wait', 4000); return false; }
    if (this.pane.tab !== 'term') this.pane.setTab('term');
    this.confirmX = null;
    this.focus = 'terminal';
    if (this.layout?.phone) this.phoneOpen = true;
    this.pane.sv?.hide();   // its read-only reads stop: the live ones take over
    this.pane.live.start(s);
    this.app.invalidate();
    return true;
  }
  /**
   * TERMINAL mode off: no more reads, no more keys. flush: what was typed just before still goes to the agent it was
   * typed for (dropped when that agent left the board). Back to the sidebar (on a phone: the agent, full screen).
   */
  leaveTerminal({ flush = true, rearm = true } = {}) {
    const was = this.focus === 'terminal' || this.pane.live.active;
    this.pane.live.stop({ flush });
    if (this.focus === 'terminal') this.focus = this.layout?.phone ? 'main' : 'side';
    if (was && rearm) this.pane.rearm();
    this.app.invalidate();
  }
  toggleGroup(r, shut = !r.collapsed) {
    if (shut) this.collapsed.add(r.gid); else this.collapsed.delete(r.gid);
    this.atRow = r.id; this.#saveView(); this.app.invalidate();
  }

  // ------------------------------------------------------------ view interface
  show() {
    this.pane.setVisible(true);
    const s = this.app.selectedStrip?.();
    if (s && s !== this.selectedStrip()) this.selectKey(stripKey(s));
    else { const cur = this.selectedStrip(); if (cur) this.pane.show(cur); }
    this.app.refreshBoardSoon?.(0);
  }
  hide() { if (this.focus === 'terminal') this.leaveTerminal({ rearm: false }); this.pane.setVisible(false); if (this.focus === 'filter') this.focus = 'side'; }
  onEvent(type, d) { this.pane.onEvent(type, d); }
  onBoard() {
    // TERMINAL mode ends when its agent leaves the board or loses its terminal: nothing more is typed.
    if (this.focus === 'terminal') {
      const t = this.app.board.strips.find((x) => stripKey(x) === this.pane.live.sk);
      if (!t || !hasTerm(t)) { const name = oneLine(this.pane.live.last?.name ?? 'the agent'); this.leaveTerminal({ flush: false }); this.app.toast(`${name} ${t ? 'has no terminal now' : 'left the board'}: TERMINAL mode ended, nothing more is typed`, 'wait', 6000); }
    }
    // The pane follows the cursor's agent; a re-sort never moves the cursor off it.
    const s = this.selectedStrip();
    if (s && stripKey(s) !== this.pane.sk) this.pane.show(s);
    this.pane.watchFinish(this.showingAgent());
  }
  /** The pane's agent is on screen: Herd in front (no session view over it), and on a phone the agent opened full screen. */
  showingAgent() { return this.pane.visible && this.app.front?.() === this && (!this.layout?.phone || this.phoneOpen); }
  onSelect(key) {
    if (!key || key === this.selectedStrip()?.key || key === this.lastKey) return;
    const r = this.rows().find((x) => x.kind === 'agent' && x.key === key);
    if (r) { this.atRow = r.id; this.lastKey = key; this.pane.show(r.strip); }
  }
  clearInput() {
    if (this.focus === 'main' && this.pane.clearInput()) return true;
    if (this.focus === 'filter' || this.query || this.states.size) { this.query = ''; this.states.clear(); this.focus = this.focus === 'filter' ? 'side' : this.focus; return true; }
    return false;
  }
  cursor() {
    if (this.focus === 'filter') return this.filterCursor ?? null;
    if (this.focus !== 'main' || !this.mainAt) return null;
    const c = this.pane.cursor();
    return c ? { row: c.row + this.mainAt.y, col: c.col + this.mainAt.x } : null;
  }

  // ------------------------------------------------------------ keys
  key(ev) {
    if (this.focus === 'terminal') return this.#terminalKey(ev);
    // A pending interrupt is confirmed by x and dropped by anything else.
    if (this.confirmX && ev.id !== 'x') { this.confirmX = null; this.app.toast('not interrupted', 'dim', 1200); }
    if (this.focus === 'filter') return this.#filterKey(ev);
    if (this.focus === 'main') {
      if (ev.id === 'escape' && this.layout?.phone && !this.pane.asking() && !(this.pane.writing && this.pane.ask())) { this.back(); return true; }
      if (this.layout?.phone && this.pane.asking() && (ev.id === 'h' || ev.id === 'left')) { this.back(); return true; }
      return this.pane.key(ev);
    }
    const rows = this.rows();
    const r = this.cursorRow(rows);
    const s = r?.kind === 'agent' ? r.strip : null;
    switch (ev.id) {
      case 'j': case 'down': this.setCursor(moveCursor(rows, this.atRow, 1)); return true;
      case 'k': case 'up': this.setCursor(moveCursor(rows, this.atRow, -1)); return true;
      case 'home': this.setCursor(moveCursor(rows, null, -1e6)); return true;
      case 'end': case 'G': this.setCursor(moveCursor(rows, this.atRow, 1e6)); return true;
      case 'enter': case 'l': case 'right': case 'o':
        if (r?.kind === 'group' && (ev.id === 'l' || ev.id === 'right')) { if (r.collapsed) this.toggleGroup(r, false); else this.setCursor(moveCursor(rows, this.atRow, 1)); return true; }
        this.open({ terminal: ev.id === 'enter' }); return true;
      case 'h': case 'left': {
        if (r?.kind === 'group') { if (!r.collapsed) this.toggleGroup(r, true); return true; }
        if (r?.kind === 'agent' && r.gid) { const g = rows.find((x) => x.kind === 'group' && x.gid === r.gid); if (g) { this.atRow = g.id; this.toggleGroup(g, true); } }
        return true;
      }
      case '/': this.focus = 'filter'; return true;
      case 'g': this.groupBy = nextGrouping(this.groupBy); this.#saveView(); this.app.toast(`grouped by ${this.groupBy === 'session' ? 'tmux session' : this.groupBy}`, 'dim', 1500); return true;
      case 'b': case 'w': case 'd': case 'i': { const st = STATE_KEYS[ev.id]; if (this.states.has(st)) this.states.delete(st); else this.states.add(st); return true; }
      case 'a': if (s) this.jump(s); else this.app.toast('select an agent first', 'dim', 1500); return true;
      case 'x': this.interrupt(s); return true;
      case 's': if (s) markSeen(this.app, s).then((ok) => { this.app.toast(ok ? `marked ${oneLine(s.name ?? '')} seen` : 'this daemon cannot mark agents seen', ok ? 'ok' : 'dim', 2000); if (ok) this.app.refreshBoardSoon(300); }); return true;
      case 'r': case 'R': case 'C-r': this.app.refreshBoardSoon(0, { toast: true }); this.pane.refresh(); return true;
      case 'tab': this.pane.cycleTab(1); return true;
      case 'S-tab': this.pane.cycleTab(-1); return true;
      case 'C-t': this.pane.flipTerm(); return true;
      case 'pgup': case 'pgdn': return this.pane.scroll(ev);
      case 'escape':
        if (this.query || this.states.size) { this.query = ''; this.states.clear(); return true; }
        if (this.layout?.phone && this.phoneOpen) { this.back(); return true; }
        return false;
      default: return false;
    }
  }
  /** TERMINAL: every key to the pane (live-term.js); after the prefix, Esc or q leaves and a jumps to the real pane. */
  #terminalKey(ev) {
    const r = this.pane.live.key(ev);
    if (r === 'leave') this.leaveTerminal();
    else if (r === 'jump') { const s = this.pane.strip(); this.leaveTerminal(); if (s) this.jump(s); }
    else if (r === 'cancel') this.app.toast(`${PREFIX_LABEL} then Esc leaves, a jumps to its pane, ${PREFIX_LABEL} sends ${PREFIX_LABEL}: nothing sent`, 'dim', 3000);
    return true;
  }
  #filterKey(ev) {
    if (ev.id === 'enter') { this.focus = 'side'; return true; }
    if (ev.id === 'escape') { this.query = ''; this.focus = 'side'; return true; }
    if (ev.id === 'backspace') { this.query = this.query.slice(0, -1); return true; }
    if (ev.id === 'paste') { this.query += oneLine(ev.text); return true; }
    if (ev.id === 'down' || ev.id === 'up') { this.focus = 'side'; return this.key(ev); }
    if (ev.ch && !ev.ctrl && !ev.alt) { this.query += ev.ch; return true; }
    return ev.id === 'tab' ? false : true;
  }

  /** x: Escape to its terminal (interrupt its turn), after one confirming x. */
  interrupt(s) {
    if (!s) { this.app.toast('select an agent first', 'dim', 1500); return; }
    // Only a running turn is stopped: at a prompt Escape clears what is typed there, and on a dialog it answers it.
    const st = agentStateOf(s);
    if (st !== 'working') { this.confirmX = null; this.app.toast(`${oneLine(s.name ?? '')} is not working (${st === 'blocked' ? 'it needs you: answer it' : st}): nothing to interrupt`, 'dim', 3000); return; }
    const k = stripKey(s);
    if (!this.confirmX || this.confirmX.key !== k || Date.now() - this.confirmX.at > 4000) {
      this.confirmX = { key: k, at: Date.now() };
      this.app.toast(`x again interrupts ${oneLine(s.name ?? '')} (Escape to its terminal); any other key cancels`, 'wait', 4000);
      return;
    }
    this.confirmX = null;
    keysToAgent(this.app, s, ['Escape']).then(
      () => { this.app.toast(`interrupted ${oneLine(s.name ?? '')}`, 'ok', 2500); this.app.refreshBoardSoon(500); },
      (e) => this.app.toast(`interrupt: ${oneLine(e.message)}`, 'err', 6000),
    );
  }

  /** a: put the owner's tmux client on the agent's terminal (jump.js). */
  async jump(s) {
    try {
      const where = await attachInfo(this.app, s);
      const local = this.app.isLocalHost?.(s.host) ?? (!s.host || s.host === 'local');
      const remote = local ? null : (s.host && s.host !== 'local' ? s.host : this.app.frontHost);
      const inTmux = Boolean(this.app.env?.TMUX);
      const popup = inTmux && this.app.popup ? await this.app.popupClient?.() : null;
      const plan = jumpPlan({ where, remote, inTmux, popup });
      if (plan.error) { this.app.toast(`cannot jump: ${plan.error}`, 'err'); return; }
      if (!plan.steps.length) { this.app.copy?.(plan.command, 'the command'); this.app.toast(`run: ${plan.command}  (copied)`, 'wait', 12_000); return; }
      for (const [i, argv] of plan.steps.entries()) {
        try { await this.app.tmux(argv); } catch (e) { if (argv[0] !== 'select-pane' || i === 0) throw e; }
      }
      this.app.toast(`jumped to ${oneLine(where.name ?? s.name ?? where.window)}`, 'ok', 2000);
      if (plan.hide) this.app.hide();
    } catch (e) { this.app.toast(`cannot jump: ${oneLine(e.message)}`, 'err', 8000); }
  }

  // ------------------------------------------------------------ mouse
  mouse(ev) {
    const L = this.layout; if (!L) return false;
    const inSide = L.phone ? !this.phoneOpen : ev.x < L.sideW;
    if (ev.kind === 'move') {
      const id = inSide && ev.y >= L.listY && ev.y < L.listY + L.listH ? this.visibleRows?.[this.top + ev.y - L.listY]?.id ?? null : null;
      if (id === this.hoverRow) return false;
      this.hoverRow = id; return true;
    }
    if (inSide) {
      if (ev.kind === 'wheel') { this.top = Math.max(0, this.top + 3 * ev.wheel); this.scrolled = true; return true; }
      if (ev.kind !== 'down' || ev.button !== 0) return false;
      if (ev.y < L.listY || ev.y >= L.listY + L.listH) return false;
      const r = this.visibleRows?.[this.top + ev.y - L.listY];
      if (!r || !selectable(r)) return false;
      this.scrolled = false;
      if (r.kind === 'group') { this.toggleGroup(r); return true; }
      this.setCursor(r.id);
      this.open();
      return true;
    }
    const mx = L.phone ? ev.x : ev.x - L.sideW - 1;
    if (L.phone && ev.kind === 'down' && ev.button === 0 && ev.y === 0 && ev.x < 8) { this.back(); return true; }
    return this.pane.mouse({ ...ev, x: mx });
  }
  hoverPreview() {
    const r = this.hoverRow ? this.visibleRows?.find((x) => x.id === this.hoverRow) : null;
    if (r?.kind !== 'agent') return null;
    const s = r.strip;
    return `${oneLine(s.name ?? '')}: ${oneLine(s.dialog?.question ?? s.ask?.text ?? s.stateWhy ?? s.headline ?? '')}`;
  }

  // ------------------------------------------------------------ footer
  hints() {
    const m = this.mode();
    const badge = [[` ${m} `, BADGE[m]], ['  ', 'bar']];
    if (m === 'FILTER') return [...badge, ...hints([['type', 'to filter'], ['Enter', 'keep'], ['Esc', 'clear']])];
    if (m === 'TERMINAL') {
      const live = this.pane.live;
      if (live.prefix) return [...badge, [`${PREFIX_LABEL} `, 'barKey'], ...hints([['Esc', 'leave'], ['a', 'jump to its pane'], [PREFIX_LABEL, `send ${PREFIX_LABEL}`], ['other', 'cancel']])];
      const no = live.refused();
      if (no) return [...badge, [`not typed: ${no}`, 'barErr'], ['  ', 'barDim'], ...hints([[`${PREFIX_LABEL} Esc`, 'leave']])];
      return [...badge, ...hints([['keys', 'go to its terminal'], [`${PREFIX_LABEL} Esc`, 'leave'], [`${PREFIX_LABEL} a`, 'jump to its pane']])];
    }
    if (m === 'BLOCKED') {
      const ask = this.pane.ask();
      const digits = ask.keys.filter((k) => /^[1-9]$/.test(k.key));
      const pairs = [];
      if (digits.length) pairs.push([digits.length > 1 ? `${digits[0].key}-${digits.at(-1).key}` : digits[0].key, 'pick']);
      for (const k of ask.keys) if (!/^[1-9]$/.test(k.key)) pairs.push([k.key === 'Escape' ? 'Esc' : k.key, k.hint ?? k.label]);
      pairs.push(['m', 'message'], ...(this.pane.tab === 'term' ? [['i', 'type in its terminal']] : []), ['h', this.layout?.phone ? 'back' : 'list']);
      return [...badge, ...hints(pairs)];
    }
    if (m === 'PROMPT') return [...badge, ...hints([['Enter', this.pane.writing && this.pane.ask() ? 'send after the dialog' : this.pane.tab === 'term' && !this.pane.composer.value.trim() ? 'type in its terminal' : 'send'], ['S-Enter', 'new line'], ['Esc', this.layout?.phone ? 'back' : 'navigate'], ['C-t', this.pane.tab === 'term' ? 'chat' : 'term'], ['PgUp/PgDn', 'scroll']])];
    const r = this.cursorRow();
    const pairs = r?.kind === 'group' ? [['j/k', 'move'], ['Enter', r.collapsed ? 'unfold' : 'fold']] : r?.kind === 'manager' ? [['j/k', 'move'], ['Enter', 'talk to the manager']] : [['j/k', 'move'], ['Enter', this.pane.tab === 'term' && hasTerm(r?.strip) && !this.pane.ask() ? 'its terminal' : 'open']];
    pairs.push(['/', 'filter'], ['b/w/d/i', 'states'], ['g', 'group']);
    if (r?.kind === 'agent') pairs.push(['a', 'jump'], ['x', 'stop'], ['Tab', this.pane.tab]);
    pairs.push(['C-g', 'go to']);
    return [...badge, ...hints(pairs)];
  }

  // ------------------------------------------------------------ drawing
  render(width, height) {
    const L = { ...herdLayout(width) };
    this.layout = L;
    const rows = this.rows();
    const cur = this.cursorRow(rows);
    // The pane shows the cursor's agent (an agent row); on the manager or a group it keeps the last one.
    if (cur?.kind === 'agent' && stripKey(cur.strip) !== this.pane.sk) this.pane.show(cur.strip);
    if (L.phone) {
      if (this.phoneOpen && this.pane.strip()) {
        this.mainAt = { x: 0, y: 0 };
        return block(this.pane.render(width, height, { phone: true, set: this.set, focused: this.focus === 'main' }), height).map((r) => fitRow(r, width));
      }
      if (this.focus === 'terminal') this.leaveTerminal();
      this.phoneOpen = false; if (this.focus === 'main') this.focus = 'side';
      return this.#sidebar(rows, width, height, L).map((r) => fitRow(r, width));
    }
    const side = this.#sidebar(rows, L.sideW, height, L);
    this.mainAt = { x: L.sideW + 1, y: 0 };
    const main = this.pane.render(L.mainW, height, { set: this.set, focused: this.focus === 'main' });
    const out = [];
    const div = this.focus === 'main' ? 'dim' : 'accent';
    for (let i = 0; i < height; i++) out.push([...fitRow(side[i] ?? [], L.sideW), ['│', i === 0 ? 'dim' : div], ...fitRow(main[i] ?? [], L.mainW)]);
    return out;
  }
  #sidebar(rows, width, height, L) {
    const out = [];
    const strips = this.app.board.strips.filter((s) => s.id !== 'manager' && s.engine !== 'openclaw');
    const sum = summarySegs(strips, { set: this.set });
    out.push([[' ', null], ...(sum.length ? sum : [[this.app.board.loading ? 'reading the fleet…' : 'no agents', 'dim']])]);
    // The filter and the state toggles, when any is on (or being typed).
    const filters = [];
    if (this.focus === 'filter' || this.query) filters.push(['/', 'accent'], [this.query, 'accent'], [this.focus === 'filter' ? '▍' : '', 'accent']);
    if (this.states.size) { if (filters.length) filters.push(['  ', null]); for (const st of this.states) filters.push([`${stateGlyph(st, this.set)}${st} `, 'accent']); }
    if (filters.length) { this.filterCursor = this.focus === 'filter' ? { row: 1, col: Math.min(width - 1, 2 + strWidth(this.query)) } : null; out.push([[' ', null], ...filters]); }
    const listY = out.length;
    const listH = Math.max(1, height - listY);
    const ci = rows.findIndex((r) => r.id === this.atRow);
    this.top = ci >= 0 && !this.scrolled ? keepVisible(ci, this.top, listH, rows.length) : Math.min(this.top, Math.max(0, rows.length - listH));
    if (this.focus !== 'side') this.scrolled = false;
    const now = Date.now();
    const hostLabel = (h) => this.app.hostLabel?.(h) ?? h;
    for (const r of rows.slice(this.top, this.top + listH)) out.push(sidebarRow(r, width, { set: this.set, cursor: r.id === this.atRow, focused: this.focus !== 'main', open: r.kind === 'agent' && r.key === this.pane.sk, groupBy: this.groupBy, hostLabel, now, hovered: r.id === this.hoverRow }));
    this.visibleRows = rows; L.listY = listY; L.listH = listH;
    return block(out, height);
  }
}

export { GROUP_TITLE, agentStateOf };
