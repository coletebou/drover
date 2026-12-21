// The agent frame's main pane (views/herd.js): one agent. A header (its state as glyph and word, name, engine, host,
// tmux window, project, and the one-line why when the state is not obvious), the tabs chat | term | info, the body,
// and ONE composer: whatever is typed goes through the one send helper (agent-send.js: agents.send, which picks the
// inbox or the terminal by one rule), with a quiet receipt line under it for a few seconds. A blocked agent that keys
// answer has its composer replaced by the ask itself: the question, the numbered options and the keys; m writes a
// message instead, which waits in its inbox and is read once the dialog is answered. A request its hook holds is the
// request's ask (herd-model.js requestAsk): an approval's tool, summary and detail with y allow and n deny, a
// question's options with their digits and Esc to dismiss it, answered by the request's id (agents.answer request). A message sent to an agent that
// turned out to be blocked is delivered the same way: the receipt says so and the ask comes back in its place. chat
// reuses the session view's transcript (views/session.js), term reads its terminal (agents.read source screen, every
// 1.5 s while shown; tmux.capture on an older daemon), info shows agents.explain as lines a person reads. In TERMINAL
// mode (the frame's, views/herd.js) the term tab is the live pane instead, typed into directly (live-term.js), and the
// composer and the ask make way for one row that says how to leave.
import { SessionView } from './session.js';
import { Composer } from '../composer.js';
import { stripKey, notSentText } from '../board.js';
import { sendToAgent, answerAgent, answerRequest, readScreen, explainAgent, markSeen, seeFinish } from '../agent-send.js';
import { requestKey, requestToast } from '../../ui/answer-model.js';
import { agentStateOf, stateCell, STATE_STYLE, paneTabs, defaultTab, showWhy, askOf, explainLines, stripInfoLines, hasTerm, finishKey, nowLine, resumeCommand, ASK_DETAIL_LINES } from '../herd-model.js';
import { LiveTerm, PREFIX_LABEL } from '../live-term.js';
import { stateLabel } from '../../ui/agents.js';
import { block, rule, ago, tilde, hitAt, spansOf } from '../ui.js';
import { strWidth, truncate, oneLine, sanitize, wrap } from '../width.js';
import { wrapSegs } from '../markdown.js';

const RECEIPT_MS = 6000;
const TAB_LABEL = { chat: 'chat', term: 'term', info: 'info' };
const SV_TAB = { chat: 'chat', term: 'screen', info: 'info' };

/** The transcript half of a session view, reading its terminal through agents.read and leaving the ask to the pane. */
class AgentSession extends SessionView {
  constructor(app, target, pane) { super(app, target); this.pane = pane; this.noCard = true; this.seesFinish = false; }
  async loadScreen() {
    const s = this.pane.strip(); if (!s || !hasTerm(s)) return;
    if (this.busyScreen) return; this.busyScreen = true;
    try {
      const r = await readScreen(this.app, s, 400);
      this.screen = { text: sanitize(r?.text ?? '', { tabSize: 8 }), state: r?.screen?.state ?? 'unknown', reason: r?.screen?.reason ?? '', at: Date.now() };
      this.screenError = null;
    } catch (e) { this.screenError = e.message; }
    finally { this.busyScreen = false; }
    this.app.invalidate();
  }
}

/** The session-view target of a strip (what app.openStrip opens). */
const targetOf = (s) => ({ kind: s.kind === 'window' ? 'window' : 'session', id: s.kind === 'window' ? s.tmux ?? s.id : s.sessionId ?? s.id, host: s.host ?? 'local', name: s.name, engine: s.engine, tmux: s.tmux, sessionId: s.sessionId ?? (s.kind === 'session' ? s.id : undefined) });

export class AgentPane {
  constructor(app, herd) {
    this.app = app; this.herd = herd;
    this.sk = null; this.last = null; this.sv = null; this.tab = 'chat';
    this.composer = new Composer({ history: app.history('session') }); this.drafts = new Map();
    this.receipt = null; this.writing = false; this.override = null; this.drawnAsk = null;
    this.explain = null; this.explainError = null; this.opened = false; this.finish = { key: null }; this.hits = null;
    this.live = new LiveTerm(app);
  }
  /** TERMINAL mode: the term tab is the live pane and every key goes to it. */
  terminal() { return this.herd.focus === 'terminal' && this.live.active; }

  // ------------------------------------------------------------ which agent
  /** The agent shown: the board's strip now, a refused send's ask laid over it, else the last one seen. */
  strip() {
    const b = this.sk ? this.app.board.strips.find((s) => stripKey(s) === this.sk) ?? null : null;
    if (b) this.last = b;
    const s = b ?? this.last;
    if (!s) return null;
    // A send refused because a dialog came up shows that dialog until the board catches up with it.
    const o = this.override;
    if (o && o.key === this.sk && Date.now() - o.at < 30_000 && agentStateOf(s) !== 'blocked') return { ...s, ...o.fields };
    return s;
  }
  ask() {
    const a = askOf(this.strip());
    // A request answered here stays on the board until its next read: it is not asked again meanwhile.
    const x = this.answered;
    if (a?.request && x && x.key === this.sk && x.id === a.request.id && Date.now() - x.at < 20_000) return null;
    return a;
  }
  /** BLOCKED: the ask replaces the composer (until m writes a message instead). */
  asking() { return Boolean(this.ask()) && !this.writing; }
  typing() { return this.herd.focus === 'main' && !this.asking(); }

  /** Show an agent (null: none). open: the owner opened it (Enter, a click, the go-to picker): it is marked seen. */
  show(s, { open = false } = {}) {
    const k = s ? stripKey(s) : null;
    if (k !== this.sk) {
      // Another agent: TERMINAL mode ends (what was typed goes to the agent it was typed for).
      if (this.live.active) this.herd.leaveTerminal({ rearm: false });
      if (this.sk) this.drafts.set(this.sk, this.composer.value);
      this.sv?.hide(); this.sv = null;
      this.sk = k; this.last = s; this.writing = false; this.override = null; this.receipt = null; this.drawnAsk = null; this.answered = null;
      this.explain = null; this.explainError = null;
      // A done agent the cursor arrives on stays news; only a turn that finishes while it is on screen is seen.
      this.opened = false; this.finish = { key: finishKey(s) };
      this.composer.set(k ? this.drafts.get(k) ?? '' : '');
      if (s) {
        this.tab = defaultTab(s);
        this.sv = new AgentSession(this.app, { ...targetOf(s), tab: SV_TAB[this.tab] }, this);
        if (this.visible) this.#arm();
      }
    }
    if (open && s && !this.opened) { this.opened = true; this.finish.key = finishKey(s); markSeen(this.app, s).then((ok) => ok && this.app.refreshBoardSoon(800)); }
  }
  /** A new board while this agent is on screen (showing: the herd says so): a turn it finished is seen, once. */
  watchFinish(showing) {
    if (!showing || !this.sk) return false;
    const s = this.app.board.strips.find((x) => stripKey(x) === this.sk);
    return s ? seeFinish(this.app, s, this.finish) : false;
  }
  /** The pane is on screen (true) or not: timers only run while it is. */
  setVisible(on) {
    if (on === this.visible) return;
    this.visible = on;
    if (on) this.#arm(); else this.sv?.hide();
  }
  /** The read-only reads of its tab again (after TERMINAL mode, whose live reads replaced them). */
  rearm() { if (this.visible) this.#arm(); }
  #arm() {
    if (!this.sv) return;
    this.sv.tab = SV_TAB[this.tab];
    this.sv.show();   // its metadata, then the reads of its tab (chat every 3 s, its terminal every 1.5 s)
    if (this.tab === 'info') this.loadExplain();
  }
  hide() { this.sv?.hide(); this.visible = false; }

  tabs() { const s = this.strip(); return s ? paneTabs(s) : []; }
  setTab(tab) {
    if (!this.tabs().includes(tab)) return;
    if (tab !== 'term' && this.live.active) this.herd.leaveTerminal();
    this.tab = tab;
    if (this.sv) { this.sv.setTab(SV_TAB[tab]); if (tab === 'term') this.sv.sFollow = true; }
    if (tab === 'info') this.loadExplain();
    this.app.invalidate();
  }
  cycleTab(n = 1) { const t = this.tabs(); if (!t.length) return; this.setTab(t[(t.indexOf(this.tab) + n + t.length) % t.length]); }
  /** Ctrl-T: chat and term, back and forth. */
  flipTerm() { this.setTab(this.tab === 'term' ? 'chat' : 'term'); }
  refresh() { if (!this.sv) return; if (this.tab === 'chat') this.sv.loadChat(); else if (this.tab === 'term') this.sv.loadScreen(); else this.loadExplain(); }
  async loadExplain() {
    const s = this.strip(); if (!s) return;
    const key = this.sk;
    try { const x = await explainAgent(this.app, s); if (key !== this.sk) return; this.explain = x ?? { legacy: true }; this.explainError = null; }
    catch (e) { if (key === this.sk) this.explainError = e.message; }
    this.app.invalidate();
  }
  onEvent(type, d) { this.sv?.onEvent(type, d); }

  // ------------------------------------------------------------ actions
  setReceipt(text, style = 'dim', ms = RECEIPT_MS) {
    this.receipt = { text: oneLine(text), style, until: Date.now() + ms };
    clearTimeout(this.receiptTimer); this.receiptTimer = setTimeout(() => this.app.invalidate(), ms + 20); this.receiptTimer.unref?.();
  }
  async send() {
    const s = this.strip(); if (!s) return;
    const text = this.composer.value; if (!text.trim()) return;
    const queue = this.writing && Boolean(this.ask());
    this.composer.commit(); this.app.saveHistory('session', this.composer.history); this.drafts.delete(this.sk);
    const key = this.sk;
    this.setReceipt('sending…', 'dim', 30_000);
    try {
      const r = await sendToAgent(this.app, s, text, { queue });
      if (key !== this.sk) { const [t, st] = r.receipt; this.app.toast(`${oneLine(s.name ?? '')}: ${t}`, st); return; }
      if (r.refused && r.blocked) {
        // The dialog came up after the row was drawn: show it here, keep the text for after.
        if (r.keys || r.dialog || r.ask || r.request) this.override = { key, at: Date.now(), fields: { state: 'blocked', lane: 'wait', answer: r.answer ?? 'keys', keys: r.keys, hash: r.hash, dialog: r.dialog ?? null, ask: r.ask ?? s.ask, request: r.request ?? null } };
        this.writing = false; this.composer.set(text);
        this.setReceipt('a dialog is on its screen: answer it, or m sends your message after it', 'wait', 10_000);
        this.app.refreshBoardSoon(0);
      } else if (r.ok === false) {
        this.composer.set(text); const [t, st] = r.receipt; this.setReceipt(t, st, 10_000);
      } else {
        const [t, st] = r.receipt; this.setReceipt(t, st === 'ok' ? 'dim' : st, r.blocked ? 10_000 : RECEIPT_MS);
        // Delivered to wait behind a dialog the board may not show yet: the ask takes the composer's place again.
        if (r.blocked && (r.keys || r.dialog || r.ask || r.request)) this.override = { key, at: Date.now(), fields: { state: 'blocked', lane: 'wait', answer: r.answer ?? 'keys', keys: r.keys, hash: r.hash, dialog: r.dialog ?? null, ask: r.ask ?? s.ask, request: r.request ?? null } };
        this.writing = false;
        setTimeout(() => this.refresh(), 600);
        this.app.refreshBoardSoon(1000);
      }
    } catch (e) { if (key === this.sk) { this.composer.set(text); this.setReceipt(`not sent: ${notSentText(e)}`, 'err', 10_000); } else this.app.toast(`not sent: ${notSentText(e)}`, 'err', 10_000); }
    this.app.invalidate();
  }
  /** A dialog key, only on the ask the last frame drew, carrying its screen hash. True when the key was an answer key. */
  answerKey(ev) {
    const d = this.drawnAsk;
    if (!d || d.key !== this.sk) return false;
    const k = keyFor(d.ask, ev);
    if (!k) return false;
    const now = this.ask();
    if (!now || keyFor(now, ev) !== k || (d.ask.request?.id ?? null) !== (now.request?.id ?? null)) { this.setReceipt(now ? 'the screen changed before that key; look again' : 'that dialog is gone; nothing was pressed', 'wait'); return true; }
    if (d.ask.request) this.answer(d.strip, d.ask.request, k);
    else this.press(d.strip, k);
    return true;
  }
  /** A key on a request's ask: answered by the request's id. A refusal says why, and the board is read again. */
  async answer(s, m, k) {
    const choice = requestKey(m, k);
    if (!choice) return;
    this.setReceipt(`${choice === 'allow' ? 'allowing' : choice === 'deny' ? (m.kind === 'question' ? 'dismissing' : 'denying') : 'answering'}…`, 'dim', 10_000);
    this.drawnAsk = null;
    try {
      const r = await answerRequest(this.app, s, m, choice);
      if (!r || r.ok === false || r.refused) { this.setReceipt(`not answered: ${oneLine(r?.reason ?? r?.error ?? 'refused')}`, 'err', 10_000); this.override = null; this.app.refreshBoardSoon(0); this.app.invalidate(); return; }
      this.override = null;
      this.answered = { key: this.sk, id: m.id, at: Date.now() };
      this.setReceipt(requestToast(m, choice, r)[0].replace(/^./, (c) => c.toLowerCase()), 'dim');
      this.app.refreshBoardSoon(400);
      setTimeout(() => this.refresh(), 500);
    } catch (e) { this.setReceipt(`answer: ${oneLine(e.message)}`, 'err', 8000); }
    this.app.invalidate();
  }
  async press(s, k) {
    const label = k === 'Escape' ? 'Esc' : k;
    this.setReceipt(`pressing ${label}…`, 'dim', 10_000);
    this.drawnAsk = null;
    try {
      const r = await answerAgent(this.app, s, k);
      if (r?.refused) { this.setReceipt(`refused: ${oneLine(r.reason ?? 'the screen changed')}`, 'err', 8000); this.override = null; this.app.refreshBoardSoon(0); return; }
      if (r?.ok === false) { this.setReceipt(`not answered: ${oneLine(r.error ?? r.reason ?? 'unknown')}`, 'err', 8000); return; }
      this.override = null;
      this.setReceipt(`pressed ${label}${r?.via === 'tmux.answer' ? ' (tmux.answer)' : ''}`, 'dim');
      this.app.refreshBoardSoon(400);
      setTimeout(() => this.refresh(), 500);
    } catch (e) { this.setReceipt(`answer: ${oneLine(e.message)}`, 'err', 8000); }
    this.app.invalidate();
  }

  // ------------------------------------------------------------ keys (the herd sends them while the pane has focus)
  key(ev) {
    if (this.asking()) {
      if (this.answerKey(ev)) return true;
      if (ev.id === 'm') { this.writing = true; return true; }
      if (ev.id === 'i' && this.tab === 'term') { this.herd.enterTerminal(); return true; }
      if (ev.id === 'tab' || ev.id === 'S-tab') { this.cycleTab(ev.id === 'tab' ? 1 : -1); return true; }
      if (ev.id === 'C-t') { this.flipTerm(); return true; }
      if (ev.id === 'h' || ev.id === 'left' || ev.id === 'escape') { this.herd.focusSide(); return true; }
      if (this.scroll(ev)) return true;
      // Nothing else types or switches anything while a dialog is up: a stray digit never changes the workspace.
      return Boolean(ev.ch && !ev.ctrl) || ev.id === 'enter';
    }
    if (ev.id === 'escape') { if (this.writing && this.ask()) this.writing = false; else this.herd.focusSide(); return true; }
    if (ev.id === 'C-t') { this.flipTerm(); return true; }
    if (ev.id === 'tab' || ev.id === 'S-tab') { this.cycleTab(ev.id === 'tab' ? 1 : -1); return true; }
    if (ev.id === 'pgup' || ev.id === 'pgdn') return this.scroll(ev);
    // On the term tab an empty composer's Enter types into the terminal itself: TERMINAL mode.
    if (ev.id === 'enter' && this.tab === 'term' && !this.composer.value.trim() && !(this.writing && this.ask())) { this.herd.enterTerminal(); return true; }
    const r = this.composer.handle(ev, this.inputW ?? 60);
    if (r === 'submit') { this.send(); return true; }
    return r;
  }
  clearInput() { if (this.composer.value) { this.composer.clear(); return true; } return false; }
  /** PgUp/PgDn (and j/k, arrows in the terminal view) move the body. */
  scroll(ev) {
    if (!this.sv) return false;
    if (this.tab === 'chat' || this.tab === 'term') return this.sv.scrollKey({ ...ev, id: ev.id });
    if (this.tab === 'info') { const d = { pgdn: 10, pgup: -10 }[ev.id]; if (d === undefined) return false; this.infoTop = Math.max(0, (this.infoTop ?? 0) + d); return true; }
    return false;
  }
  wheel(n) {
    if (!this.sv) return;
    if (this.tab === 'chat') { this.sv.sel = -1; this.sv.follow = false; this.sv.top = Math.max(0, this.sv.top + 3 * n); }
    else if (this.tab === 'term') for (let i = 0; i < 3; i++) this.sv.scrollKey({ id: n < 0 ? 'k' : 'j' });
    else this.infoTop = Math.max(0, (this.infoTop ?? 0) + 3 * n);
  }

  /** A click in the pane at (x, y) from its top-left: a tab, an option of the ask, the composer, a phone button. */
  mouse(ev) {
    const H = this.hits; if (!H) return false;
    // TERMINAL mode: a tab or a button still works; a click or the wheel on the terminal stays in it (nothing is sent).
    if (this.terminal()) {
      if (ev.kind !== 'down' || ev.button !== 0) return ev.kind === 'wheel';
      if (ev.y === H.tabsY) { const t = hitAt(H.tabs, ev.x); if (t) this.setTab(t.id); return true; }
      if (ev.y === H.buttonsY) { const b = hitAt(H.buttons, ev.x); if (b) b.run(); return true; }
      return true;
    }
    if (ev.kind === 'wheel') { if (ev.y >= H.bodyY && ev.y < H.bodyY + H.bodyH) { this.wheel(ev.wheel); return true; } return false; }
    if (ev.kind !== 'down' || ev.button !== 0) return false;
    if (ev.y === H.tabsY) { const t = hitAt(H.tabs, ev.x); if (t) { this.setTab(t.id); return true; } return false; }
    if (ev.y === H.buttonsY) { const b = hitAt(H.buttons, ev.x); if (b) { b.run(); return true; } return false; }
    if (H.askOptions && this.herd.focus === 'main') { const o = H.askOptions.find((x) => x.y === ev.y); if (o) { this.answerKey({ id: o.key, ch: o.key }); return true; } }
    if (H.inStart != null && ev.y >= H.inStart - 1 && ev.y < H.inStart + H.inRows) {
      this.herd.focusMain();
      if (ev.y >= H.inStart && !this.asking()) this.composer.moveTo(H.inTop + ev.y - H.inStart, ev.x - 2, this.inputW);
      return true;
    }
    if (ev.y >= H.bodyY && ev.y < H.bodyY + H.bodyH) { this.herd.focusMain(); return true; }
    return false;
  }

  // ------------------------------------------------------------ drawing
  /** The pane as `height` rows of `width` columns. phone: the two-row header and the button bar. */
  render(width, height, { phone = false, set = 'unicode', focused = false } = {}) {
    const s = this.strip();
    this.hits = null;
    if (!s) return block([[], [[' Select an agent: j/k, then Enter or l opens it.', 'dim']], [[' Ctrl-G finds any agent on any host.', 'dim']]], height);
    const st = agentStateOf(s);
    const [g, gs] = stateCell(st, set);
    const host = this.app.hostLabel?.(s.host ?? 'local') ?? s.host;
    const win = s.tmux ? String(s.tmux).replace(/\.%\d+$/, '') : null;
    const out = [];
    const tabs = this.tabs(); if (!tabs.includes(this.tab)) this.tab = tabs[0];
    const tabSegs = [[' ', null]]; const tabIds = [null];
    for (const t of tabs) { tabSegs.push([` ${TAB_LABEL[t]} `, t === this.tab ? 'tabOn' : 'dim']); tabIds.push(t); tabSegs.push([' ', null]); tabIds.push(null); }
    const tabHits = (x0) => spansOf(tabSegs, x0).map(([a, b], i) => (tabIds[i] ? { x0: a, x1: b, id: tabIds[i] } : null)).filter(Boolean);
    let tabsY;
    if (phone) {
      out.push([[' ‹ back ', 'accent'], [' ', null], [g, gs], [' ', null], [truncate(oneLine(s.name ?? ''), Math.max(4, width - 12)), 'bold']]);
      const meta = [stateLabel(st), s.engine, host].filter(Boolean).join(' · ');
      const room = width - tabSegs.reduce((n, [t]) => n + strWidth(t), 0) - 1;
      out.push([[` ${truncate(meta, Math.max(0, room))}`, STATE_STYLE[st] === 'dim' ? 'dim' : null], [' '.repeat(Math.max(0, room - strWidth(truncate(meta, Math.max(0, room))) - 1)), null], ...tabSegs]);
      tabsY = 1;
      this.backHit = { y: 0, x0: 0, x1: 8 };
    } else {
      const parts = [s.engine, host, win, s.project].filter(Boolean).join(' · ');
      out.push([[' ', null], [g, gs], [` ${stateLabel(st)}`, STATE_STYLE[st] === 'dim' ? 'dim' : STATE_STYLE[st]], ['  ', null], [oneLine(s.name ?? s.id ?? ''), 'bold'], [`  ${parts}`, 'dim']]);
      if (showWhy(s)) out.push([[`   ${s.stateWhy}${s.stateSource ? `  (decided by its ${s.stateSource})` : ''}`, 'dim']]);
      const doing = nowLine(s);
      if (doing) out.push([['   ', null], [truncate(doing, Math.max(4, width - 4)), STATE_STYLE[st] === 'dim' ? 'dim' : STATE_STYLE[st] ?? 'dim']]);
      out.push(tabSegs);
      tabsY = out.length - 1;
    }
    // The bottom: the ask (BLOCKED) or the composer (in TERMINAL mode one row instead), the receipt, and on a phone the
    // button bar.
    const live = this.terminal();
    const ask = this.ask();
    const showAsk = ask && !this.writing && !live;
    const bottom = [];
    let inStart = null, inTop = 0, inRows = 0, askOptions = null;
    const receipt = this.receipt && this.receipt.until > Date.now() ? this.receipt : null;
    if (live) {
      this.drawnAsk = null;
      if (!phone) bottom.push(rule(width, `typing into its terminal · ${PREFIX_LABEL} then Esc leaves`, 'accent'));
    } else if (showAsk) {
      const rows = askRows(ask, s, width, { armed: focused, set, kept: Boolean(this.composer.value.trim()) });
      const cap = Math.max(3, Math.floor(height / 2));
      const shown = rows.rows.length > cap ? [...rows.rows.slice(0, cap - 1), rows.rows.at(-1)] : rows.rows;
      bottom.push(...shown);
      askOptions = rows.options.filter((o) => o.row < shown.length - 1).map((o) => ({ ...o, rel: o.row }));
      this.drawnAsk = focused ? { key: this.sk, strip: s, ask } : null;
    } else {
      this.drawnAsk = null;
      const inputW = Math.max(10, width - 3); this.inputW = inputW;
      const L = this.composer.layout(inputW);
      const maxIn = Math.max(1, Math.min(6, Math.floor(height / 4)));
      inTop = Math.max(0, Math.min(L.rows.length - maxIn, L.cursorRow - maxIn + 1));
      const rows = L.rows.slice(inTop, inTop + maxIn);
      const typing = focused;
      const label = this.writing && ask ? `message for after the dialog · ${oneLine(s.name ?? '')}` : `to ${oneLine(s.name ?? '')}`;
      bottom.push(rule(width, label, typing ? 'accent' : 'dim'));
      inRows = rows.length;
      rows.forEach((r, i) => bottom.push([[i === 0 && inTop === 0 ? '› ' : '  ', typing ? 'accent' : 'dim'], [r, null]]));
      if (!this.composer.value) bottom[bottom.length - 1] = [['› ', typing ? 'accent' : 'dim'], [typing ? `message ${oneLine(s.name ?? '')}${this.tab === 'term' ? ' (Enter on an empty line: type into its terminal)' : ''}` : this.tab === 'term' && hasTerm(s) ? 'Enter types into its terminal · l writes a message here' : 'Enter or l to type here', 'dim']];
      inStart = true;   // where it starts is known once the body is laid out
      this.layout = { L, inTop };
    }
    if (receipt) bottom.push([['  ', null], [truncate(receipt.text, width - 3), receipt.style === 'ok' ? 'dim' : receipt.style]]);
    let buttons = null;
    if (phone) {
      const b = []; const segs = [];
      const put = (text, run, style = 'tab') => { b.push({ text, run }); segs.push([text, style], [' ', null]); };
      if (live) put(` ‹ leave (${PREFIX_LABEL} Esc) `, () => this.herd.leaveTerminal(), 'barKey');
      else put(' ‹ back ', () => this.herd.back());
      if (!live && tabs.includes('chat') && tabs.includes('term')) put(this.tab === 'term' ? ' chat ' : ' term ', () => this.flipTerm());
      // A button presses only on the ask this frame drew armed (the pane has focus on a phone once it is open).
      if (showAsk) for (const k of ask.keys) put(` ${ask.request && !/^[1-9]$/.test(k.key) ? k.label : k.key === 'Escape' ? 'Esc' : k.key} `, () => this.answerKey({ id: k.key === 'Enter' ? 'enter' : k.key === 'Escape' ? 'escape' : k.key, ch: k.key }), 'barKey');
      else if (!live) put(' type ', () => this.herd.focusMain());
      buttons = { segs, b };
      bottom.push(segs);
    }
    const bodyY = out.length;
    const bodyH = Math.max(1, height - out.length - bottom.length);
    out.push(...this.body(s, width, bodyH, set));
    const bottomY = out.length;
    out.push(...bottom);
    // Click regions, in rows from the pane's top.
    const H = { tabsY, tabs: tabHits(0), bodyY, bodyH };
    if (inStart !== null) { H.inStart = bottomY + 1; H.inRows = inRows; H.inTop = inTop; }
    if (askOptions) H.askOptions = askOptions.map((o) => ({ y: bottomY + o.rel, key: o.key }));
    if (buttons) { H.buttonsY = out.length - 1; H.buttons = spansOf(buttons.segs).filter((_, i) => i % 2 === 0).map(([x0, x1], i) => ({ x0, x1, run: buttons.b[i].run })); }
    if (phone) H.backY = 0;
    this.hits = H;
    return block(out, height);
  }
  cursor() {
    if (!this.typing() || !this.layout || !this.hits?.inStart) return null;
    const { L, inTop } = this.layout;
    return { row: this.hits.inStart + (L.cursorRow - inTop), col: 2 + L.cursorCol };
  }

  body(s, width, h, set) {
    if (!this.sv) return block([], h);
    if (this.tab === 'chat') { this.sv.bodyH = h; return this.sv.chatBody(width, h); }
    if (this.tab === 'term') return this.terminal() ? this.live.render(width, h, { glyph: stateCell(agentStateOf(s), set) }) : this.term(width, h, set);
    return this.info(s, width, h);
  }
  term(width, h, set) {
    const sv = this.sv;
    sv.bodyH = Math.max(1, h - 1);
    if (!sv.screen) return block([[[sv.screenError ? ` could not read its terminal: ${sv.screenError}` : ' reading its terminal…', sv.screenError ? 'err' : 'dim']]], h);
    const lines = sv.screen.text.split('\n');
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    const word = { dialog: 'blocked', busy: 'working', idle: 'idle' }[sv.screen.state] ?? 'unknown';
    const [g, gs] = stateCell(word, set);
    const head = [[' ', null], [g, gs], [` its screen: ${sv.screen.state}`, 'dim'], [sv.screen.reason ? ` · ${sv.screen.reason}` : '', 'dim'], [` · ${ago(sv.screen.at) || '0s'} ago`, 'dim'], [sv.screenError ? `  ${sv.screenError}` : '', 'err']];
    const bh = h - 1;
    sv.screenRows = lines.length;
    const max = Math.max(0, lines.length - bh);
    if (sv.sFollow) sv.sTop = max; else sv.sTop = Math.min(sv.sTop, max);
    const view = lines.slice(sv.sTop, sv.sTop + bh).map((l) => [[' ', null], [truncate(l, width - 1, ''), null]]);
    return block([head, ...view], h);
  }
  info(s, width, h) {
    const rows = [];
    const x = this.explain;
    const lines = x && !x.legacy ? explainLines(x) : stripInfoLines(s, { hostLabel: (hh) => this.app.hostLabel?.(hh) ?? hh });
    // Where it runs and how to pick it up in a terminal of your own (the one-session TUI's details).
    if (x && !x.legacy) { if (s.tmux) lines.push(['tmux', s.tmux]); const sid = s.sessionId ?? (s.kind === 'session' ? s.id : null); if (sid) lines.push(['session', sid]); }
    const resume = resumeCommand(s);
    if (resume) lines.push(['resume', resume, 'code']);
    const kw = Math.min(14, Math.max(6, ...lines.map(([k]) => strWidth(k))) + 2);
    for (const [k, v, st] of lines) {
      const parts = wrap(oneLine(String(v)), Math.max(8, width - kw - 2));
      parts.forEach((p, i) => rows.push([[' ', null], [i ? ' '.repeat(kw) : k.padEnd(kw), 'dim'], [p, i ? null : st ?? null]]));
    }
    if (x?.legacy) rows.push([], [[' this daemon predates agents.explain: what the board says of it', 'dim']]);
    else if (!x && !this.explainError) rows.push([], [[' asking the daemon why…', 'dim']]);
    if (this.explainError) rows.push([], [[` ${this.explainError}`, 'err']]);
    if (s.cwd) rows.push([], [[' cwd'.padEnd(kw + 1), 'dim'], [tilde(s.cwd), null]]);
    const top = Math.max(0, Math.min(this.infoTop ?? 0, Math.max(0, rows.length - h)));
    this.infoTop = top;
    return block(rows.slice(top), h);
  }
}

/** The dialog key an event is on this ask (digits, y/n, Enter, Escape, Space where it takes them), or null. */
function keyFor(ask, ev) {
  if (!ask || !ev) return null;
  const k = ev.id === 'enter' ? 'Enter' : ev.id === 'escape' ? 'Escape' : ev.id === 'space' || ev.id === ' ' ? 'Space' : /^[1-9yn]$/.test(ev.id ?? '') ? ev.id : /^(Enter|Escape)$/.test(ev.id ?? '') ? ev.id : null;
  return k && ask.keys.some((x) => x.key === k) ? k : null;
}

/** The ask as rows: the label and age, the question, the options with their digits, the keys. options: [{ row, key }]. */
export function askRows(ask, s, width, { armed = false, set = 'unicode', kept = false } = {}) {
  const W = Math.max(16, width - 1);
  const bar = set === 'ascii' ? '|' : '│';
  const rows = []; const options = [];
  rows.push([[set === 'ascii' ? ' + ' : ' ┌ ', 'wait'], [ask.label, 'waitBold'], [s.since ? ` · ${ago(s.since)}` : '', 'dim'], [armed ? '' : '   Enter or l, then its keys answer', 'dim']]);
  if (ask.question) for (const r of wrapSegs([[ask.question, 'bold']], W, { first: [[` ${bar} `, 'wait']], rest: [[` ${bar} `, 'wait']] })) rows.push(r);
  // A request's detail (the whole command, the diff, the plan), as many lines as fit; the rest in its terminal.
  const detail = ask.detail ?? [];
  for (const l of detail.slice(0, ASK_DETAIL_LINES)) rows.push([[` ${bar}   `, 'wait'], [truncate(l.replace(/\t/g, '  '), Math.max(4, W - 5)), 'dim']]);
  if (detail.length > ASK_DETAIL_LINES) rows.push([[` ${bar}   `, 'wait'], [`… ${detail.length - ASK_DETAIL_LINES} more lines (C-t its terminal)`, 'dim']]);
  if (ask.note) rows.push([[` ${bar} `, 'wait'], [ask.note, 'dim']]);
  for (const o of ask.options) {
    const at = rows.length;
    rows.push(...wrapSegs([[oneLine(o.label), o.selected ? 'bold' : null]], W, { first: [[` ${bar} `, 'wait'], [o.selected ? (set === 'ascii' ? '> ' : '❯ ') : '  ', 'accent'], [`${o.n} `, 'key']], rest: [[` ${bar}     `, 'wait']] }));
    if (/^[1-9]$/.test(String(o.n))) options.push({ row: at, key: String(o.n) });
  }
  const digits = ask.keys.filter((k) => /^[1-9]$/.test(k.key));
  const parts = [];
  if (digits.length) parts.push([digits.length > 1 ? `${digits[0].key}-${digits.at(-1).key}` : digits[0].key, 'pick']);
  for (const k of ask.keys) if (!/^[1-9]$/.test(k.key)) parts.push([k.key === 'Escape' ? 'Esc' : k.key, k.hint ?? k.label]);
  parts.push(['m', kept ? 'send your kept message after it' : 'write a message instead']);
  const segs = [[set === 'ascii' ? ' + ' : ' └ ', 'wait']];
  parts.forEach(([k, what], i) => { if (i) segs.push([' · ', 'dim']); segs.push([k, 'key'], [` ${what}`, 'dim']); });
  rows.push(segs);
  return { rows, options };
}
