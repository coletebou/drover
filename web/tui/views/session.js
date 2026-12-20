// One agent in the main pane, herdr style (docs/specs/2026-12-20-one-session.md): its live terminal first. Tabs: term
// (a colour mirror of its tmux pane, local or on another host: tmux.captureMany with escapes about 4 times a second while
// it has the keys, once a second otherwise; what you type goes to the pane), chat (the transcript, OpenCode style:
// transcript.js, with one composer: Enter calls sessions.message {id, text}, the daemon picks the transport and says which
// in `via`, shown as the receipt under the sent turn) and info where no details panel is drawn. A session with no pane
// (headless) opens on the chat. What the agent waits on through its hook (an approval, a question: activity.request) sits
// as a bar over the bottom of the terminal, answered by request id with one key; a dialog read only from its screen is
// answered in the terminal itself (on the chat tab it is a panel, request.js).
//
// Modes: TERM (the term tab focused: every key goes to the pane, Esc included; the prefix ctrl+x and ctrl+] leave),
// PROMPT (the chat's composer), NAVIGATE (bare letters are commands: ctrl+] from the terminal, Esc on an empty prompt;
// i or Enter goes back), REQUEST (the bar or panel; Esc leaves it pending). The keys are keymap.js's tables.
import { Composer } from '../composer.js';
import { transcriptItems, transcriptRows, itemText } from '../transcript.js';
import { RequestPanel, cardOf, cardId } from '../request.js';
import { lookup, barHints } from '../keymap.js';
import { detailsOf, detailsRows } from './details.js';
import { lineSegs } from './wall.js';
import { stateOf, activityText, receiptText, pressRequest, glyphOf } from '../../ui/activity-model.js';
import { pressKey as pressDialogKey } from '../../ui/answer-model.js';
import { parseAnsi } from '../../ui/ansi.js';
import { notSentText } from '../board.js';
import { block, hints, hitAt, spansOf } from '../ui.js';
import { sanitize, truncate, oneLine, strWidth } from '../width.js';
import { stateStyle } from '../style.js';

// Turns kept beyond what was asked for (limit): a session view left open on a busy agent must not grow without end.
export const KEEP_EXTRA = 500;
/** Claude Code's common slash commands, offered above the composer as a convenience (they are sent as typed). */
export const SLASH = ['/compact', '/clear', '/model', '/effort', '/goal', '/context', '/cost', '/usage', '/resume', '/rewind', '/review', '/init', '/memory', '/agents', '/mcp', '/hooks', '/permissions', '/config', '/status', '/todos', '/export', '/help', '/exit'];
const SPIN = { unicode: '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏', ascii: '|/-\\' };
/** TUI key ids to tmux key names, for the terminal tab. */
const TERM_KEY = { enter: 'Enter', escape: 'Escape', tab: 'Tab', 'S-tab': 'BTab', backspace: 'BSpace', 'M-backspace': 'M-BSpace', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pgup: 'PPage', pgdn: 'NPage', delete: 'DC', insert: 'IC', space: 'Space', 'S-up': 'S-Up', 'S-down': 'S-Down', 'S-left': 'S-Left', 'S-right': 'S-Right', 'C-up': 'C-Up', 'C-down': 'C-Down', 'C-left': 'C-Left', 'C-right': 'C-Right', 'M-enter': 'M-Enter', 'S-enter': 'S-Enter' };
for (let i = 1; i <= 12; i++) TERM_KEY[`f${i}`] = `F${i}`;
const winTarget = (t) => { const m = String(t ?? '').match(/^(.+?):(@\d+)/); return m ? `${m[1]}:${m[2]}` : (t || null); };
// As the web UI's turnKey (ui/chat-model.js): without an id, a turn's calls and results are part of what it is, so two
// tool-only turns (Codex's thread/read gives them no id and maybe no time) stay two.
const keyOf = (t) => {
  if (t.uuid ?? t.id) return t.uuid ?? t.id;
  const tools = Array.isArray(t.tools) ? t.tools.map((u) => u.id ?? u.name).join(',') : '';
  const res = Array.isArray(t.results) ? t.results.map((r) => r.toolUseId ?? '').join(',') : '';
  return `${t.role}|${t.ts ?? ''}|${String(t.text ?? '').slice(0, 160)}|${tools}|${res}`;
};
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const BLOCKING = new Set(['request', 'keys']);
// Capture rates of the terminal: while it has the keys (herdr redraws as you type), and otherwise.
export const TERM_MS = { focused: 250, idle: 1000 };
const blank = (runs) => !(runs ?? []).some((r) => (r.bg && r.bg !== 'default') || /\S/.test(r.text ?? ''));

export class SessionView {
  constructor(app, target) {
    this.app = app; this.t = { host: 'local', ...target }; this.id = 'session';
    this.session = null; this.window = null;
    this.turns = []; this.seen = new Set(); this.offset = 0; this.limit = 300; this.chatLoaded = false; this.chatError = null;
    this.sent = []; this.receipts = new Map(); this.sendSeq = 0;
    this.expanded = new Map(); this.sel = -1; this.top = 0; this.follow = true; this.items = [];
    this.composer = new Composer({ history: app.history?.('session') ?? [], collapse: true });
    this.panel = new RequestPanel(); this.lastCardId = null; this.armedUntil = 0; this.typedAt = 0;
    this.pendingRequest = null; this.refused = null; this.answering = null; this.slashSel = 0; this.slashClosed = null;
    this.term = { lines: null, error: null, at: 0, top: 0, follow: true, plain: false, want: 0 }; this.termBuf = ''; this.folded = new Set();
    // herdr: an agent opens on its live terminal, typing into it; one with no pane (headless) on its chat.
    this.tab = target.tab ?? (this.win() ? 'term' : 'chat');
    this.mode = this.tab === 'term' ? 'term' : 'prompt';
    this.timers = []; this.followed = null; this.caps = app.caps ?? {};
  }
  get title() { return oneLine(this.t.name ?? this.session?.name ?? this.strip()?.name ?? this.t.id); }
  /** Every key goes to the view while it is in PROMPT, REQUEST or TERM (the App's letters and digits wait for NAVIGATE). */
  get inputActive() { return this.mode === 'prompt' || this.mode === 'term' || this.mode === 'request'; }
  get hostArg() { return this.t.host && this.t.host !== 'local' && this.t.host !== this.app.frontHost ? { host: this.t.host } : {}; }
  /** An agent window with no session Drover knows (Cursor, an unknown CLI): its id is its window; what is sent is typed. */
  get windowOnly() { return !this.sid() && Boolean(this.win()); }
  sid() { return this.t.kind === 'session' ? this.t.id : this.t.sessionId ?? this.session?.sessionId ?? this.window?.agent?.sessionId ?? null; }
  win() { return this.t.kind === 'window' ? this.t.id : winTarget(this.session?.tmux ?? this.t.tmux ?? this.strip?.()?.tmux); }
  engine() { return this.session?.engine ?? this.t.engine ?? this.window?.agent?.engine ?? null; }
  isLocal() { const h = this.t.host; return !h || h === 'local' || h === this.app.frontHost; }
  /**
   * This session's strip on the board: on its own host only (two hosts can both have a work:1), the session itself
   * first, its window only when no strip names the session.
   */
  strip() {
    const sid = this.t.kind === 'session' ? this.t.id : this.t.sessionId ?? this.session?.sessionId ?? null;
    const win = this.t.kind === 'window' ? this.t.id : winTarget(this.session?.tmux ?? this.t.tmux);
    const host = this.#hostKey(this.t.host);
    const here = (this.app.board?.strips ?? []).filter((s) => this.#hostKey(s.host) === host);
    return (sid && here.find((s) => s.sessionId === sid || s.id === sid)) || (win && here.find((s) => s.tmux && winTarget(s.tmux) === win)) || null;
  }
  #hostKey(h) { return !h || h === 'local' || h === this.app.frontHost ? 'local' : h; }
  /** The freshest row for this session: its strip (activity patched in by the stream), else what sessions.get said. */
  row() {
    const st = this.strip(); const s = this.session ?? {};
    const live = this.liveActivity && (!st?.activity || Date.parse(this.liveActivity.since ?? 0) >= Date.parse(st.activity.since ?? 0)) ? this.liveActivity : null;
    return { ...s, ...(st ?? {}), id: st?.id ?? s.id ?? this.t.id, sessionId: st?.sessionId ?? s.sessionId ?? this.sid(), host: st?.host ?? this.t.host, activity: live ?? st?.activity ?? s.activity ?? null };
  }
  state() { return stateOf(this.row()); }
  /** The card the session waits on (a request, a screen dialog, a question asked in text), or null. */
  card() {
    const row = this.row();
    if (this.pendingRequest && !row.activity?.request) return cardOf({ ...row, activity: { ...(row.activity ?? {}), state: 'needs-you', request: this.pendingRequest } });
    if (stateOf(row) !== 'needs-you') return null;
    return cardOf(row);
  }

  // ------------------------------------------------------------ lifecycle and data
  show() { this.loadMeta(); this.#arm(); }
  hide() { this.hidden = true; for (const t of this.timers) clearInterval(t); this.timers = []; clearTimeout(this.termLoop); if (this.followed) { this.app.client.follow?.(this.followed, false); this.followed = null; } this.app.animate?.(this, 0); clearTimeout(this.termTimer); }
  #arm() {
    for (const t of this.timers) clearInterval(t); this.timers = []; clearTimeout(this.termLoop); this.hidden = false;
    if (this.tab === 'chat' || this.tab === 'info') { this.loadChat(); this.timers.push(setInterval(() => this.loadChat({ incremental: true }), 3000)); }
    if (this.tab === 'term') { this.loadTerm(); this.#termTick(); }
  }
  /** How often the terminal is read now: often while it has the keys, once a second while they are elsewhere. */
  termMs() { return this.mode === 'term' && (this.app.focus ?? 'main') === 'main' ? TERM_MS.focused : TERM_MS.idle; }
  // Scrolled up, the mirror holds still (as tmux's copy mode does) and End follows again.
  #termTick() { clearTimeout(this.termLoop); this.termLoop = setTimeout(() => { if (this.hidden || this.tab !== 'term') return; if (this.term.follow) this.loadTerm(); this.#termTick(); }, this.termMs()); }
  setTab(tab) { this.tabTouched = true; if (tab === this.tab) return; this.tab = tab; if (tab !== 'term' && this.mode === 'term') this.mode = 'navigate'; this.#arm(); this.app.invalidate(); }

  async loadMeta() {
    try {
      if (this.t.kind === 'session') { const s = await this.app.client.call('sessions.get', { id: this.t.id, ...this.hostArg }); if (s) this.session = s; }
      else { const wins = await this.app.client.call('tmux.windows', { classify: false, ...this.hostArg }); this.window = (wins ?? []).find((w) => w.target === this.t.id || `${w.session}:${w.windowId}` === this.t.id) ?? null; }
    } catch (e) { this.metaError = e.message; }
    // The pane became known only now (sessions.get names it): open on it, as if it had been known at once.
    if (!this.t.tab && !this.tabTouched && this.tab === 'chat' && this.win() && this.composer.empty && this.mode === 'prompt') { this.tab = 'term'; this.mode = 'term'; this.#arm(); }
    if (this.tab === 'chat' && !this.chatLoaded) this.loadChat();
    this.app.invalidate();
  }

  async loadChat({ incremental = false } = {}) {
    const sid = this.sid(); if (!sid) return;
    if (this.busyChat) return; this.busyChat = true;
    try {
      // A Grok bot's replies shown here are read by the owner (read receipts, web/README.md).
      const seen = this.engine() === 'grok' ? { seenBy: 'tui' } : {};
      const r = await this.app.client.call('sessions.transcript', { id: sid, since: incremental ? this.offset : 0, limit: this.limit, ...this.hostArg, ...seen });
      if (!incremental) { this.turns = []; this.seen = new Set(); }
      let added = 0;
      for (const t of r?.turns ?? []) if (this.take(t)) added++;
      this.trim();
      if (r?.offset !== undefined) this.offset = r.offset;
      this.summary = r?.summary ?? this.summary;
      this.chatLoaded = true; this.chatError = null;
      if (!incremental && !this.followed && this.engine() === 'claude' && !this.hostArg.host) { this.followed = sid; this.app.client.follow?.(sid, true); }
      if (added || !incremental) this.app.invalidate();
    } catch (e) { if (!incremental) { this.chatError = e.message; this.app.invalidate(); } }
    finally { this.busyChat = false; }
  }

  /** The live pane with its colours (tmux.captureMany with escapes; plain tmux.capture on a daemon without it). */
  async loadTerm() {
    const win = this.t.kind === 'window' ? this.t.id : this.session?.tmux ?? this.t.tmux ?? this.strip()?.tmux ?? null;
    if (!win || this.busyTerm) return; this.busyTerm = true;
    const lines = Math.min(3000, Math.max(80, (this.bodyH ?? 40) + 60, this.term.want));
    try {
      let text = null;
      if (this.caps.captureMany !== false) {
        try { const r = await this.app.client.call('tmux.captureMany', { targets: [win], lines, escapes: true, ...this.hostArg }); const c = r?.captures?.[0]; if (c && !c.ok) throw new Error(c.error ?? 'the pane is gone'); text = c?.text ?? ''; this.term.plain = false; }
        catch (e) { if (!e.unknownOp) throw e; this.caps.captureMany = false; }
      }
      if (text === null) { const r = await this.app.client.call('tmux.capture', { target: win, lines, ...this.hostArg }); text = r?.text ?? ''; this.term.plain = true; }
      const parsed = parseAnsi(text, { maxLines: 3000, maxCols: 600 });
      // A pane taller than the screen shows its bottom; its empty rows under the cursor are not what anyone looks for.
      while (parsed.length > 1 && blank(parsed.at(-1))) parsed.pop();
      const before = this.term.lines?.length ?? 0;
      if (!this.term.follow && before) this.term.top += Math.max(0, parsed.length - before);
      this.term.lines = parsed;
      this.term.error = null; this.term.at = Date.now();
    } catch (e) { this.term.error = e.message; }
    finally { this.busyTerm = false; }
    this.app.invalidate();
  }

  onEvent(type, d) {
    if (type === 'turn' && d?.id && d.id === this.sid() && d.turn) {
      if (!this.take(d.turn)) return;
      this.trim(); this.app.invalidate();
    }
    if (type === 'activity' && d?.activity && (d.id === this.sid() || (d.id && d.id === this.win())) && this.#hostKey(d.host) === this.#hostKey(this.t.host)) {
      this.liveActivity = d.activity;
      if (d.activity.request) this.pendingRequest = null;
      this.app.invalidate();
    }
  }

  /** Add a turn unless it is already here (an incremental read and a turn event can both bring it). */
  take(t) {
    const k = keyOf(t); if (this.seen.has(k)) return false; this.seen.add(k); this.turns.push(t);
    // The owner's own message is now in the transcript: its echo goes, its receipt stays on the real turn.
    if (t.role === 'user') { const i = this.sent.findIndex((e) => norm(e.text) === norm(t.text) && !e.error); if (i >= 0) { const [e] = this.sent.splice(i, 1); if (e.receipt) this.receipts.set(norm(t.text), e.receipt); } }
    return true;
  }
  /**
   * Keep the newest limit + KEEP_EXTRA turns and forget the ids of the rest (`since` reads never bring them back).
   * Not while the owner is scrolled up: what they are reading stays until they are back at the bottom.
   */
  trim() {
    const cap = this.limit + KEEP_EXTRA;
    if (this.turns.length <= cap || !this.follow || this.sel >= 0) return;
    for (const t of this.turns.splice(0, this.turns.length - cap)) this.seen.delete(keyOf(t));
  }

  // ------------------------------------------------------------ actions
  #call(op, args, opts) { return this.app.client.call(op, { ...args, ...this.hostArg }, opts); }
  /** call(op, args, { host }) as activity-model and answer-model take it. */
  #hostCall() { return (op, args, { host } = {}) => this.app.client.call(op, { ...args, ...(host && host !== 'local' && host !== this.app.frontHost ? { host } : {}) }); }

  /**
   * Send what the composer holds. Always sessions.message {id, text}: the daemon picks the transport (inbox, typed for a
   * slash command or an agent with no inbox, queue, gateway, mailbox) and says which in `via`, shown under the turn. A
   * refusal because the session waits on a request shows the request; any other says why and offers C-f (force).
   */
  async send(text, { force = false } = {}) {
    if (!text.trim()) return;
    const id = this.sid() ?? this.win();
    if (!id) { this.app.toast('nothing to send to: this session has no id and no pane', 'err'); return; }
    const echo = { key: `local-${++this.sendSeq}`, text, ts: new Date().toISOString(), pending: true, receipt: null, queued: false, error: null };
    this.sent.push(echo); this.follow = true; this.sel = -1; this.app.invalidate();
    const back = () => { const i = this.sent.indexOf(echo); if (i >= 0) this.sent.splice(i, 1); if (this.composer.empty) this.composer.set(text); };
    try {
      const r = await this.#call('sessions.message', { id, text, ...(force ? { force: true } : {}) }, { timeoutMs: this.engine() === 'openclaw' ? 16 * 60_000 : 30_000 });
      echo.pending = false;
      if (r?.refused === 'request' || (r?.refused && r?.request)) {
        back(); this.pendingRequest = r.request ?? null;
        this.app.toast(receiptText(r)[0], 'wait', 8000); this.app.refreshBoardSoon?.(0);
        return r;
      }
      if (r?.refused) { back(); this.refused = { text, reason: receiptText(r)[0] }; this.app.toast(`${this.refused.reason} · C-f sends it anyway`, 'wait', 10_000); return r; }
      if (r?.ok === false && !r.queued) { echo.error = r.error ?? r.why ?? 'not delivered'; back(); this.app.toast(`not sent: ${echo.error}`, 'err', 10_000); return r; }
      // A plain message to a session that waits on a request is delivered and runs once the request is answered.
      echo.receipt = r?.waitingOn && !r.warning ? [`queued: it runs after ${r.waitingOn.kind === 'question' ? 'the question' : `the ${r.waitingOn.tool ?? 'tool'} request`} is answered`, 'queued'] : receiptText(r);
      echo.queued = Boolean(r?.queuedBehindTurn || r?.waitingOn);
      this.refused = null;
      if (echo.receipt[1] === 'warn') this.app.toast(echo.receipt[0], 'wait', 8000);
      setTimeout(() => this.loadChat({ incremental: true }), 600);
      if (this.tab === 'term') setTimeout(() => this.loadTerm(), 300);
      this.app.invalidate();
      return r;
    } catch (e) {
      echo.pending = false;
      // An agent window on an older daemon: sessions.message knows no window target. Type it into the pane.
      if (!this.sid() && this.win() && /not found|unknown|no such|session/i.test(e.message ?? '')) {
        try { const r = await this.#call('tmux.send', { target: this.win(), text, enter: true }); if (r?.refused) { echo.error = 'a dialog is on its screen'; back(); this.refused = { text, reason: 'a dialog is on its screen' }; } else echo.receipt = ['typed into the pane', 'ok']; this.app.invalidate(); return r; }
        catch (e2) { echo.error = notSentText(e2); back(); this.app.invalidate(); return null; }
      }
      echo.error = notSentText(e); back(); this.app.toast(`not sent: ${echo.error}`, 'err', 10_000); this.app.invalidate(); return null;
    }
  }
  /** Stop the running turn: sessions.interrupt; a daemon without it gets Escape in the session's window. */
  async stop() {
    const id = this.sid() ?? this.win();
    try {
      if (this.caps.interrupt === false) throw Object.assign(new Error('unknown op sessions.interrupt'), { unknownOp: true });
      const r = await this.#call('sessions.interrupt', { id });
      if (r?.ok === false) this.app.toast(`not stopped: ${r.reason ?? r.error ?? 'refused'}`, 'wait', 8000);
      else this.app.toast(`stopping ${this.title}${r?.via ? ` (${r.via})` : ''}`, 'ok', 3000);
    } catch (e) {
      if (!e.unknownOp) { this.app.toast(`stop: ${e.message}`, 'err', 8000); return; }
      this.caps.interrupt = false;
      // The agent's own pane (a split window holds others), else its window.
      const win = this.session?.tmux ?? this.t.tmux ?? this.strip()?.tmux ?? this.win(); if (!win) { this.app.toast('this daemon cannot stop a turn and the session has no pane', 'err'); return; }
      try { await this.#call('tmux.keys', { target: win, keys: ['Escape'] }); this.app.toast('sent Esc to the pane (this daemon has no sessions.interrupt)', 'ok', 4000); }
      catch (e2) { this.app.toast(`stop: ${e2.message}`, 'err', 8000); }
    }
    this.app.refreshBoardSoon?.(800);
  }
  /** Answer the request card the last frame drew (never another: a card that changed since is refused here). */
  async answer(card, choice) {
    if (cardId(card) !== cardId(this.drawnCard)) { this.app.toast('the request changed before that key; look again', 'wait'); return null; }
    try {
      const r = await pressRequest(this.#hostCall(), card, choice);
      if (r?.refused || r?.ok === false) { this.app.toast(`not answered: ${r.reason ?? r.error ?? 'refused'}`, 'wait', 8000); this.pendingRequest = null; this.app.refreshBoardSoon?.(0); return r; }
      const said = typeof choice === 'string' ? `${choice === 'allow' ? 'allowed' : 'denied'}${card.tool ? ` ${card.tool}` : ''}` : 'answered';
      this.app.toast(`${said} · ${this.title}${r?.via ? ` (${r.via})` : ''}`, 'ok', 4000);
      this.pendingRequest = null; this.answering = null;
      this.app.markAnswered?.(this.row(), card);
      this.app.refreshBoardSoon?.(400);
      setTimeout(() => this.loadChat({ incremental: true }), 700);
      return r;
    } catch (e) { this.app.toast(`answer: ${e.message}`, 'err', 8000); return null; }
  }
  /** Press a key on a dialog read from the screen, with the hash the panel showed (a changed screen is refused). */
  async pressDialog(card, key) {
    if (cardId(card) !== cardId(this.drawnCard)) { this.app.toast('the screen changed before that key; look again', 'wait'); return null; }
    try {
      const r = await pressDialogKey(this.#hostCall(), card, key);
      if (r?.refused || r?.ok === false) { this.app.toast(`refused: ${r.reason ?? r.error ?? 'the screen changed'}`, 'wait', 8000); this.app.refreshBoardSoon?.(0); return r; }
      this.app.toast(`pressed ${key === 'Escape' ? 'Esc' : key} on ${this.title}`, 'ok', 3000);
      this.app.refreshBoardSoon?.(400);
      if (this.tab === 'term') setTimeout(() => this.loadTerm(), 300);
      return r;
    } catch (e) { this.app.toast(`answer: ${e.message}`, 'err', 8000); return null; }
  }
  /** J / prefix o: the real tmux window, when this TUI runs inside tmux on the agent's own machine (app.jumpTo). */
  jump() {
    const target = this.session?.tmux ?? this.t.tmux ?? this.strip()?.tmux ?? (this.t.kind === 'window' ? this.t.id : null);
    this.app.jumpTo({ ...(this.strip() ?? {}), tmux: target, host: this.t.host });
  }

  /** C-c: clear the prompt; empty while working, stop the turn; in the terminal it is the pane's. False: nothing here took it. */
  ctrlC() {
    if (this.mode === 'term') { this.#termSend({ keys: ['C-c'] }); return true; }
    if ((this.mode === 'prompt' || this.mode === 'navigate') && !this.composer.empty) { this.composer.clear(); this.answering = null; return true; }
    if (this.answering) { this.answering = null; return true; }
    if (this.state() === 'working') { this.stop(); return true; }
    return false;
  }
  clearInput() { return this.ctrlC(); }

  // ------------------------------------------------------------ keys
  /** Does this card take the keys here? A screen dialog with no request is answered in the terminal on the term tab. */
  blocking(card) { return Boolean(card && BLOCKING.has(card.mode) && (card.mode === 'request' || this.tab !== 'term')); }
  key(ev) {
    const card = this.drawnCard;
    if (this.mode === 'request') {
      if (this.blocking(card)) return this.#requestKey(ev, card);
      this.mode = this.tab === 'term' && this.win() ? 'term' : 'prompt';
    }
    if (this.mode === 'term') return this.#termKey(ev);
    if (this.mode === 'prompt') return this.#promptKey(ev);
    return this.navKey(ev);
  }
  #promptKey(ev) {
    this.typedAt = Date.now();
    const slash = this.#slashMatches();
    if (ev.id === 'escape') { if (slash.length) { this.slashClosed = this.composer.value; return true; } this.mode = 'navigate'; return true; }
    if (ev.id === 'backspace' && this.composer.empty) { if (this.answering) { this.answering = null; this.mode = 'request'; return true; } this.mode = 'navigate'; return true; }
    if (ev.id === 'C-f' && this.refused) { const { text } = this.refused; this.refused = null; this.composer.clear(); this.send(text, { force: true }); return true; }
    if (ev.id === 'pgup' || ev.id === 'pgdn') { this.page(ev.id === 'pgup' ? -1 : 1); return true; }
    if (slash.length && (ev.id === 'tab' || ev.id === 'down' || ev.id === 'up')) {
      if (ev.id === 'tab') { const pick = slash[Math.min(this.slashSel, slash.length - 1)]; if (pick === this.composer.value) this.slashSel = (this.slashSel + 1) % slash.length; else this.composer.set(pick); return true; }
      this.slashSel = (this.slashSel + (ev.id === 'down' ? 1 : -1) + slash.length) % slash.length; return true;
    }
    if (slash.length && ev.id === 'enter' && this.slashSel > 0 && slash[this.slashSel] !== this.composer.value) { this.composer.set(slash[this.slashSel]); this.slashSel = 0; return true; }
    const r = this.composer.handle(ev, this.inputW ?? 80);
    if (r === 'submit') {
      const v = this.composer.commit();
      this.app.saveHistory?.('session', this.composer.history);
      this.slashSel = 0; this.slashClosed = null;
      if (this.answering) { const card = this.drawnCard; const a = this.panel.typed(v); this.answering = null; if (a?.answer && card) this.answer(card, a.answer); else this.mode = 'request'; return true; }
      this.send(v);
      return true;
    }
    if (r && ev.id !== 'up' && ev.id !== 'down') this.slashSel = 0;
    return r;
  }
  #requestKey(ev, card) {
    if (this.armedUntil > Date.now() && (ev.ch || ev.id === 'enter')) { this.app.toast('a request just arrived: read it, then answer', 'wait', 2000); return true; }
    const r = this.panel.key(ev);
    if (!r) return Boolean(ev.ch && /^[\w ]$/.test(ev.ch) && !/^[/:?g]$/.test(ev.ch));   // a stray letter answers nothing and quits nothing
    // Esc: the request stays pending (its bar stays) and the keys go back to the terminal, or to NAVIGATE in the chat.
    if (r.navigate) { this.mode = this.tab === 'term' && this.win() ? 'term' : 'navigate'; return true; }
    if (r.answer) { this.answer(card, r.answer); return true; }
    if (r.keys) { this.pressDialog(card, r.keys); return true; }
    if (r.type) { this.answering = { question: r.question }; this.mode = 'prompt'; return true; }
    return true;
  }
  /** NAVIGATE: the chat table (keymap.js), on the chat, term or info tab. Exposed for the leader (C-x <key>). */
  navKey(ev) {
    const e = lookup('chat', ev);
    if (!e) { if (ev.id === 'paste') { this.mode = 'prompt'; this.composer.handle(ev); return true; } return false; }
    return this.#do(e.action, ev);
  }
  #do(action, ev) { const f = CHAT_ACTIONS[action]; return f ? f(this, ev) !== false : false; }
  scrollBy(d) { this.sel = -1; const max = Math.max(0, (this.chatRows ?? 0) - (this.bodyH ?? 20)); const cur = this.follow ? max : this.top; this.top = Math.max(0, Math.min(max, cur + d)); this.follow = this.top >= max; if (this.top === 0 && d < 0) this.older(); }
  page(dir) { this.scrollBy(dir * Math.max(3, (this.bodyH ?? 20) - 3)); }
  older() { if (this.limit < 3000 && this.turns.length >= this.limit * 0.9) { this.limit *= 3; this.loadChat(); } }
  /** Scroll the mirror (the wheel, j/k in NAVIGATE). At the top it reads more of the pane's scrollback. */
  termScroll(d) {
    const max = Math.max(0, (this.term.lines?.length ?? 0) - (this.bodyH ?? 20)); const cur = this.term.follow ? max : this.term.top;
    this.term.top = Math.max(0, Math.min(max, cur + d)); this.term.follow = this.term.top >= max;
    if (this.term.follow) this.loadTerm();
    else if (this.term.top === 0 && d < 0 && (this.term.lines?.length ?? 0) >= Math.max(80, this.term.want) - 2 && this.term.want < 3000) { this.term.want = Math.min(3000, Math.max(400, (this.term.lines?.length ?? 0) * 2)); this.loadTerm(); }
    return true;
  }

  /** TERM: every key goes to the pane (typed characters batched into one tmux.keys call), ctrl+] leaves. */
  #termKey(ev) {
    this.typedAt = Date.now();
    const e = lookup('term', ev);
    if (e?.action === 'leave') { this.#flushTerm(); this.mode = 'navigate'; return true; }
    // Typing while scrolled up: back to the bottom, where the typing shows (as a terminal does).
    if (!this.term.follow) { this.term.follow = true; this.loadTerm(); }
    if (ev.id === 'paste') { this.#flushTerm(); this.#termSend({ text: ev.text }); return true; }
    const name = TERM_KEY[ev.id] ?? (ev.ctrl && /^[a-z\\\]^_]$/.test(ev.name) ? `C-${ev.name}` : ev.alt && ev.ch ? `M-${ev.ch}` : null);
    if (name) { this.#flushTerm(); this.#termSend({ keys: [name] }); return true; }
    if (ev.ch) { this.termBuf += ev.ch; clearTimeout(this.termTimer); this.termTimer = setTimeout(() => this.#flushTerm(), 25); return true; }
    return true;
  }
  #flushTerm() { clearTimeout(this.termTimer); const t = this.termBuf; this.termBuf = ''; if (t) this.#termSend({ keys: [...t].map((c) => (c === ' ' ? 'Space' : c)) }); }
  async #termSend({ keys, text }) {
    const target = this.t.kind === 'window' ? this.t.id : this.session?.tmux ?? this.t.tmux ?? this.strip()?.tmux;
    if (!target) { this.app.toast('no pane to type into', 'err'); return; }
    try {
      if (text != null) await this.#call('tmux.send', { target, text, enter: false, force: true });
      else await this.#call('tmux.keys', { target, keys });
    } catch (e) { this.app.toast(`terminal: ${e.message}`, 'err', 6000); }
    clearTimeout(this.reTerm); this.reTerm = setTimeout(() => this.loadTerm(), 120);
  }

  #slashMatches() {
    const v = this.composer.value;
    if (this.mode !== 'prompt' || this.answering || !/^\/[\w:-]*$/.test(v) || v === this.slashClosed) return [];
    if (this.engine() && this.engine() !== 'claude') return [];
    return SLASH.filter((c) => c.startsWith(v)).slice(0, 8);
  }

  // ------------------------------------------------------------ mouse
  mouse(ev) {
    if (ev.kind === 'move') return false;
    if (ev.kind === 'wheel') {
      if (ev.y === 0) { const tabs = this.tabs(); const i = tabs.indexOf(this.tab); this.setTab(tabs[(i + (ev.wheel > 0 ? 1 : -1) + tabs.length) % tabs.length]); return true; }
      if (this.tab === 'term') return this.termScroll(3 * ev.wheel);
      this.scrollBy(3 * ev.wheel); return true;
    }
    if (ev.kind !== 'down' || ev.button !== 0) return false;
    if (ev.y === 0) { const t = hitAt(this.tabHits, ev.x); if (t) { this.setTab(t.id); if (t.id === 'term' && this.win()) this.mode = 'term'; return true; } return false; }
    const L = this.layout ?? {};
    if (L.panelY != null && ev.y >= L.panelY) {
      const h = this.panel.hits.find((x) => L.panelY + x.y === ev.y && ev.x >= x.x0 && ev.x < x.x1);
      if (!h) { this.mode = 'request'; return true; }
      this.mode = 'request';
      if (this.panel.choice === h.button) { const b = this.panel.buttons()[h.button]; return this.#requestKey({ id: 'enter', name: 'enter' }, this.drawnCard) || Boolean(b); }
      this.panel.choice = h.button; return true;
    }
    if (L.inStart != null && ev.y >= L.inStart && ev.y < L.inStart + (L.inCount ?? 1)) {
      if (this.mode !== 'prompt') this.mode = 'prompt';
      this.composer.moveTo(L.inTop + ev.y - L.inStart, ev.x - 3, this.inputW);
      return true;
    }
    if (ev.y < 1 || ev.y >= 1 + (this.bodyH ?? 0)) return false;
    if (this.tab === 'term') { if (this.win()) this.mode = 'term'; return true; }
    if (this.tab === 'info') { const h = (this.infoHits ?? []).find((x) => x.y === ev.y - 1); if (h) { if (this.folded.has(h.section)) this.folded.delete(h.section); else this.folded.add(h.section); return true; } return false; }
    const r = this.top + ev.y - 1;
    const i = (this.spans ?? []).findIndex(([a, b]) => r >= a && r < b);
    if (i < 0) return false;
    if (this.mode === 'prompt' || this.mode === 'request') this.mode = 'navigate';
    if (i === this.sel) { const it = this.items[i]; if (it?.kind === 'tool' || it?.kind === 'thinking') this.#do('expand', {}); return true; }
    this.sel = i; this.follow = false; return true;
  }

  // ------------------------------------------------------------ the mode bar
  modeName() { return { prompt: 'PROMPT', navigate: 'NAVIGATE', request: 'REQUEST', term: 'TERM' }[this.mode] ?? 'NAVIGATE'; }
  hints() {
    if (this.mode === 'prompt') return hints([...(this.answering ? [['Enter', 'answer']] : []), ...barHints('prompt').filter(([k]) => !this.answering || k !== 'Enter'), ...(this.refused ? [['C-f', 'force']] : [])]);
    if (this.mode === 'request') return hints(this.drawnCard?.mode === 'keys' ? [['1-9', 'pick'], ['←/→', 'choose'], ['Enter', 'press'], ['f', 'the screen'], ['Esc', 'navigate']] : this.drawnCard?.kind === 'question' ? [['1-9', 'pick'], ['↑/↓', 'choose'], ['Enter', 'confirm'], ['Esc', 'navigate']] : barHints('request').filter(([k]) => k !== '1-9'));
    if (this.mode === 'term') return hints([['C-x', 'prefix'], ['C-x j/k', 'agents'], ['C-x c', 'chat'], ['C-x w', 'sidebar'], ...(this.isLocal() && this.app.env?.TMUX ? [['C-x o', 'its tmux window']] : []), ['C-]', 'navigate']]);
    if (this.tab === 'term') return hints([['i', 'type in the pane'], ['t', 'chat'], ['j/k', 'scroll'], ['End', 'follow'], ...(this.isLocal() && this.app.env?.TMUX ? [['J', 'jump']] : []), ['Esc', 'sidebar']]);
    return hints(barHints('chat'));
  }

  // ------------------------------------------------------------ render
  tabs() { return [...(this.win() ? ['term'] : []), 'chat', ...(this.app.detailsShown ? [] : ['info'])]; }
  render(width, height) {
    const row = this.row();
    const state = this.app.shownState?.(this.strip()) ?? stateOf(row);
    const card = this.card();
    // A new card replaces the composer and takes the keys (REQUEST); one that went gives them back to the prompt. A
    // request that lands while the owner is typing is held for a moment, so the next keystroke cannot answer it.
    const cid = cardId(card);
    if (!this.tabs().includes(this.tab)) this.tab = 'chat';
    if (cid !== this.lastCardId) {
      const blocking = this.blocking(card);
      if (blocking && (this.mode === 'prompt' || this.mode === 'navigate' || this.mode === 'term') && !this.answering) { if ((this.mode === 'prompt' || this.mode === 'term') && Date.now() - this.typedAt < 1200) this.armedUntil = Date.now() + 800; this.#flushTerm(); this.mode = 'request'; }
      if (!blocking && this.mode === 'request') this.mode = this.tab === 'term' && this.win() ? 'term' : 'prompt';
      this.lastCardId = cid;
    }
    if (card) this.panel.set(card);
    this.drawnCard = card;
    const ascii = Boolean(this.app.ascii);
    const working = state === 'working';
    this.app.animate?.(this, working && this.tab !== 'term' ? 10 : 0);
    if (this.tab === 'term' && this.term.lines && !this.hidden && this.termLoop && this.termRate !== this.termMs()) { this.termRate = this.termMs(); this.#termTick(); }
    const out = [this.#tabRow(width, row)];
    // The terminal keeps the whole height but for the request bar (or a typed answer's composer) over its bottom.
    const bottom = this.tab !== 'term' ? this.#bottom(width, height - 1, card, row, state, ascii)
      : (card?.mode === 'request' || this.answering) ? this.#bottom(width, height - 1, card, row, state, ascii) : (this.layout = { panelY: null, inStart: null }, []);
    const bodyH = Math.max(1, height - 1 - bottom.length); this.bodyH = bodyH;
    const base = 1 + bodyH;
    if (this.layout) { if (this.layout.panelY != null) this.layout.panelY += base; if (this.layout.inStart != null) this.layout.inStart += base; }
    if (this.tab === 'chat') out.push(...this.#chat(width, bodyH, ascii));
    else if (this.tab === 'term') out.push(...this.#term(width, bodyH));
    else out.push(...this.#info(width, bodyH, state, ascii));
    out.push(...bottom);
    return block(out, height);
  }
  cursor() {
    if (this.mode !== 'prompt' || !this.layout || this.layout.inStart == null) return null;
    const { inStart, inTop, L } = this.layout;
    return { row: inStart + (L.cursorRow - inTop), col: 3 + L.cursorCol };
  }

  #tabRow(width, row) {
    const segs = [[' ', null]]; const ids = [null];
    for (const id of this.tabs()) { segs.push([` ${id} `, id === this.tab ? 'tabOn' : 'dim'], [' ', null]); ids.push(id, null); }
    this.tabHits = spansOf(segs).map(([x0, x1], i) => (ids[i] ? { x0, x1, id: ids[i] } : null)).filter(Boolean);
    const host = this.app.hostLabel?.(this.t.host) ?? this.t.host;
    const model = this.session?.model ?? row.model ?? null;
    const meta = [this.engine() ?? (this.windowOnly ? 'window' : null), model, host].filter(Boolean).join(' · ');
    const used = segs.reduce((n, [t]) => n + strWidth(t), 0);
    const r = truncate(meta, Math.max(0, width - used - 2));
    return [...segs, [' '.repeat(Math.max(1, width - used - strWidth(r) - 1)), null], [r, 'dim']];
  }

  /** The bottom of the chat: the request panel, or the composer with its meta line and the status row. */
  #bottom(width, height, card, row, state, ascii) {
    this.layout = { panelY: null, inStart: null };
    const out = [];
    const bar = ascii ? '|' : '┃';
    if (this.blocking(card) && !this.answering) {
      const maxH = this.panel.full ? Math.max(6, height - 3) : Math.max(6, Math.floor(height / 2));
      const rows = this.panel.rows(width, maxH, { ascii, session: row });
      this.layout.panelY = 0;   // from the bottom block's first row; render adds where the block starts
      return rows;
    }
    if (card?.mode === 'reply' || card?.mode === 'approval') out.push(...this.panel.set(card).rows(width, 3, { ascii }));
    // "type an answer": the question stays above the composer, whose text answers it.
    if (this.answering) out.push([[` ${bar} `, 'waitBold'], ['? ', 'waitBold'], [truncate(oneLine(this.answering.question), Math.max(4, width - 24)), 'bold'], ['  Enter answers · ⌫ on empty: back', 'dim']]);
    const slash = this.#slashMatches();
    if (slash.length) {
      this.slashSel = Math.min(this.slashSel, slash.length - 1);
      for (let i = 0; i < slash.length; i++) out.push({ segs: [['  ', null], [slash[i].padEnd(14), i === this.slashSel ? 'accentBold' : null], [i === this.slashSel ? '  Tab completes · sent as typed' : '', 'dim']], bg: i === this.slashSel ? 'hover' : null });
    }
    const inputW = Math.max(10, width - 4); this.inputW = inputW;
    const L = this.composer.layout(inputW);
    const maxIn = Math.max(1, Math.min(Math.max(6, Math.floor(height / 3)), height - 6));
    const inTop = Math.max(0, Math.min(L.rows.length - maxIn, L.cursorRow - maxIn + 1));
    const inRows = L.rows.slice(inTop, inTop + maxIn);
    const on = this.mode === 'prompt';
    const bs = on ? 'accent' : 'dim';
    const start = out.length;
    if (!this.composer.value) {
      const ph = this.answering ? `your answer to: ${oneLine(this.answering.question)}` : !on ? 'i to write · Esc again: the sidebar' : this.windowOnly ? `typed into its pane (${this.win()})` : `message ${this.title} · / for its commands`;
      out.push([[` ${bar} `, bs], [truncate(ph, inputW), 'dim']]);
    } else inRows.forEach((r) => out.push([[` ${bar} `, bs], [r, null]]));
    const inCount = out.length - start;
    const meta = [this.answering ? 'answering the question' : null, this.engine() ?? (this.windowOnly ? 'window' : null), this.session?.model ?? row.model ?? null, this.app.hostLabel?.(this.t.host) ?? this.t.host].filter(Boolean).join(' · ');
    out.push([[` ${bar} `, bs], [truncate(meta, inputW), 'dim']]);
    out.push(this.#status(width, row, state, ascii));
    // inStart is relative to the bottom block's first row until render adds where the block starts.
    this.layout.inStart = start; this.layout.inTop = inTop; this.layout.L = L; this.layout.inCount = inCount;
    return out;
  }
  /** Under the composer: a spinner and what the agent does while it works, else its state; the keys that apply. */
  #status(width, row, state, ascii) {
    const now = Date.now();
    const text = activityText(row, now, { width: Math.max(10, width - 18) });
    const spin = SPIN[ascii ? 'ascii' : 'unicode'];
    if (state === 'working') {
      const f = spin[Math.floor(now / (ascii ? 120 : 80)) % spin.length];
      const right = 'ctrl+c stop';
      const t = truncate(`${text || 'working'}${row.statusStale ? ` (stale: ${row.status ?? 'busy'} not confirmed)` : ''}`, Math.max(4, width - strWidth(right) - 5));
      return [[` ${f} `, 'work'], [t, null], [' '.repeat(Math.max(1, width - strWidth(t) - strWidth(right) - 4)), null], [right, 'dim']];
    }
    const g = glyphOf(state, { ascii });
    const words = `${text || (state === 'needs-you' ? 'needs you' : state === 'done' ? 'done: the turn finished' : state === 'idle' ? 'idle' : state)}${row.statusStale ? ` (stale: ${row.status ?? 'status'} not confirmed)` : ''}`;
    const right = this.refused ? 'C-f force' : this.mode === 'prompt' ? 'Enter send' : '';
    const t = truncate(words, Math.max(4, width - strWidth(right) - 5));
    return [[` ${g} `, stateStyle(state)], [t, state === 'error' ? 'err' : 'dim'], [' '.repeat(Math.max(1, width - strWidth(t) - strWidth(right) - 4)), null], [right, 'dim']];
  }

  #chat(width, h, ascii) {
    const turns = this.turns.map((t) => (t.role === 'user' && this.receipts.has(norm(t.text)) ? { ...t, receipt: this.receipts.get(norm(t.text)) } : t));
    for (const e of this.sent) turns.push({ role: 'user', uuid: e.key, text: e.text, ts: e.ts, local: true, sending: e.pending, error: e.error, receipt: e.receipt, queued: e.queued, actor: null });
    const items = transcriptItems(turns);
    this.items = items;
    if (this.sel >= items.length) this.sel = -1;
    let footer = [];
    if (!this.sid()) footer = [[[' ', null], ['This window runs no agent Drover knows: there is no transcript.', 'dim']], [[' ', null], [`What you send is typed into its pane (${this.win() ?? 'none'}); t shows the pane.`, 'dim']]];
    else if (this.chatError && !this.turns.length) footer = [[[` could not read the transcript: ${this.chatError}`, 'err']]];
    else if (!this.chatLoaded) footer = [[[' reading the transcript…', 'dim']]];
    else if (!items.length) footer = [[[' No turns yet: write below.', 'dim']]];
    const { rows, spans } = transcriptRows(items, width, { expanded: this.expanded, selected: this.sel, ascii, footer });
    this.spans = spans; this.chatRows = rows.length;
    const max = Math.max(0, rows.length - h);
    if (this.follow) this.top = max;
    else if (this.sel >= 0 && spans[this.sel]) { const [a, b] = spans[this.sel]; if (a < this.top) this.top = a; else if (b > this.top + h) this.top = Math.min(a, b - h); }
    this.top = Math.max(0, Math.min(this.top, max));
    if (this.top >= max && this.sel < 0) this.follow = true;
    const view = rows.slice(this.top, this.top + h);
    if (this.top > 0) view[0] = [[`  ↑ ${this.top} more rows${this.limit < 3000 ? ' · Home loads older turns' : ''}`, 'dim']];
    if (!this.follow && this.top < max && view.length === h) view[h - 1] = [[`  ↓ ${max - this.top} more · End follows`, 'dim']];
    return block(view, h);
  }

  #term(width, h) {
    if (!this.win() && !(this.t.kind === 'window')) return block([[[' No tmux window: a headless session has no terminal.', 'dim']]], h);
    if (!this.term.lines) return block([[[this.term.error ? ` could not read the pane: ${this.term.error}` : ' reading the pane…', this.term.error ? 'err' : 'dim']]], h);
    const lines = this.term.lines;
    const max = Math.max(0, lines.length - h);
    if (this.term.follow) this.term.top = max; else this.term.top = Math.min(this.term.top, max);
    const view = lines.slice(this.term.top, this.term.top + h).map((runs) => lineSegs(runs, width));
    if (this.term.error && view.length) view[0] = [[` last read ${Math.round((Date.now() - this.term.at) / 1000)}s ago: ${this.term.error}`, 'err']];
    if (!this.term.follow && view.length === h) view[h - 1] = { segs: [[` ↓ ${max - this.term.top} more rows · held while scrolled up · End follows (typing too)`, 'dim']], bg: 'hover' };
    return block(view, h);
  }

  #info(width, h, state, ascii) {
    const d = detailsOf({ strip: this.strip(), session: this.session, window: this.window, frontHost: this.app.frontHost });
    const { rows, hits } = detailsRows(d, width, { folded: this.folded, ascii, shownState: state });
    this.infoHits = hits;
    if (this.summary?.firstPrompt) rows.push([], [[' first prompt', 'dim']], ...sanitize(truncate(this.summary.firstPrompt, 600)).split('\n').slice(0, 8).map((l) => [['   ', null], [l, null]]));
    if (this.metaError) rows.push([], [[` ${this.metaError}`, 'err']]);
    return block(rows, h);
  }
}

/**
 * The chat's NAVIGATE actions (keymap.js chat table), by name: test/tui-keymap.test.js holds the table and this map to
 * the same names. Each takes the view and the key event; false: not handled after all.
 */
export const CHAT_ACTIONS = {
  prompt: (v, ev) => {
    if (ev.id === 'enter' && v.tab === 'chat' && v.sel >= 0) return CHAT_ACTIONS.expand(v, ev);
    if (v.tab === 'term') { v.mode = 'term'; return true; }
    if (v.blocking(v.drawnCard)) { v.mode = 'request'; return true; }
    if (v.tab === 'info') v.setTab('chat');
    v.mode = 'prompt'; return true;
  },
  lineDown: (v) => (v.tab === 'term' ? v.termScroll(1) : (v.scrollBy(1), true)),
  lineUp: (v) => (v.tab === 'term' ? v.termScroll(-1) : (v.scrollBy(-1), true)),
  item: (v, ev) => {
    const n = v.items.length; if (!n) return true;
    // With no cursor (following the bottom) either key starts on the newest item; ] past the last one follows again.
    if (v.sel < 0) v.sel = n - 1;
    else if (ev.id === '[') v.sel = Math.max(0, v.sel - 1);
    else { v.sel += 1; if (v.sel >= n) { v.sel = -1; v.follow = true; return true; } }
    v.follow = false; return true;
  },
  expand: (v) => {
    const it = v.items[v.sel]; if (!it) { v.app.toast('no item under the cursor: [ and ] move it', 'dim', 2000); return true; }
    if (it.kind === 'tool' || it.kind === 'thinking') { const l = v.expanded.get(it.key) ?? 0; v.expanded.set(it.key, it.kind === 'thinking' ? (l ? 0 : 1) : (l + 1) % 3); }
    return true;
  },
  copy: (v) => { const it = v.items[v.sel]; if (!it) { v.app.toast('no item under the cursor: [ and ] move it', 'dim', 2000); return true; } v.app.copy(itemText(it), it.kind === 'tool' ? 'the tool call' : 'the message'); return true; },
  follow: (v) => { if (v.tab === 'term') { v.term.follow = true; return true; } v.sel = -1; v.follow = true; return true; },
  top: (v) => { if (v.tab === 'term') { v.term.follow = false; v.term.top = 0; return true; } v.sel = v.items.length ? 0 : -1; v.follow = false; v.top = 0; v.older(); return true; },
  pageUp: (v) => (v.tab === 'term' ? v.termScroll(-(v.bodyH ?? 20)) : (v.page(-1), true)),
  pageDown: (v) => (v.tab === 'term' ? v.termScroll(v.bodyH ?? 20) : (v.page(1), true)),
  term: (v) => {
    if (v.tab === 'term') { v.setTab('chat'); v.mode = 'navigate'; return true; }
    if (!v.win()) { v.app.toast('no tmux window: a headless session has no terminal', 'wait'); return true; }
    v.setTab('term'); v.mode = 'term'; return true;
  },
  info: (v) => { v.setTab(v.tab === 'info' ? 'chat' : 'info'); return true; },
  jump: (v) => { v.jump(); return true; },
  stop: (v) => { if (v.state() !== 'working') { v.app.toast('nothing is running', 'dim', 2000); return true; } v.stop(); return true; },
  request: (v) => {
    const c = v.drawnCard;
    if (v.blocking(c)) v.mode = 'request';
    // A dialog read from the screen, on the terminal: it is answered right there, by typing.
    else if (c && BLOCKING.has(c.mode) && v.tab === 'term') { v.mode = 'term'; v.app.toast('a dialog on its screen: answer it in the terminal (or C-x c: the chat shows it as a panel)', 'dim', 4000); }
    else v.app.toast('the session waits on nothing', 'dim', 2000);
    return true;
  },
  reload: (v) => { if (v.tab === 'term') v.loadTerm(); else v.loadChat(); v.loadMeta(); return true; },
  back: (v) => { if (v.app.sessionBack) v.app.sessionBack(); else v.app.closeOverlay?.(); return true; },
};
