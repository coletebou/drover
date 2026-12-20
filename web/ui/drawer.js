// The details drawer: one session, one conversation, one composer (docs/specs/2026-12-20-one-session.md). Opened by
// the board, Sessions and Tmux views. Tabs: Chat (the conversation and the composer), Terminal (the live pane: its
// capture in colour, or a ttyd attached to it; the only place raw keys and pasting into the pane are offered) and Info.
// target = { kind: 'session'|'window', id, host, name?, tmux?, engine?, session?, window?, tab?, focusComposer? }
//
// The composer always sends with sessions.message: the daemon picks the transport (the inbox, typed into the pane for
// a slash command or an agent with no inbox, a queue, a gateway, a mailbox) and says which (`via`); the sent turn
// shows that receipt (activity-model.js receiptText). A window with no engine is a session whose id is its window
// target; a daemon from before that answers "session not found", and only then is the text pasted with tmux.send.
// A send refused because the session waits on a request shows the request; another refusal says why and offers
// "Send anyway" (force).
//
// While the session needs you, the request card replaces the composer (answer.js): an approval (Allow, Deny with a
// note) or a question (its options, "Type something else" turns the composer into the answer box), answered by the
// request's id (sessions.answer { request, decision | answers }); a screen dialog (an older daemon, or one no hook
// holds) gets the same card with its keys. The head's status line is the session's live activity (a glyph and
// activityText, ticking), and a Stop button shows while it works (sessions.interrupt; Escape into the pane on a daemon
// without it). Live state arrives as `activity` events; a daemon that sends none is read as before (the board's lanes
// and this drawer's own reads of the pane).
//
// Chat follows the shared rendering rule (chat-model.js, chat.js): tool calls grouped with their results, Markdown
// replies, one copy of every turn (a local echo gives way to the server's, keeping its receipt), a working line while
// the session works. Live turns arrive as `turn` events; the transcript is read again only as a fallback (every 3 s
// for a session no event covers, every 15 s for a followed one).
//
// The composer takes pasted or dropped files (uploaded to the session's host, the message names their absolute
// paths), push-to-talk dictation (on-device recognition when Chrome has it; cloud only when allowed in Settings), and
// the usual history and nudges. The head has copy, pop-out, mute and share.
import { h, append, clear, btn, engine, statusNote, ago, kv, fmtTime, shortPath, loading, empty, seg, plural } from './dom.js';
import { tmuxWindowTarget, isWindow } from './transcript.js';
import { copyButton, copyText, saveText, canShare, share, fileToBase64 } from './clip.js';
import { openMenu } from './menu.js';
import { botRoutines, setBotRoutine, testBotRoutine } from './api.js';
import * as dictation from './dictation.js';
import { readButton } from './read-button.js';
import { lastReplyText } from './read-reply.js';
import { ChatView, atBottom } from './chat.js';
import { chatItems, mergeTurns, rebase, withReceipts, lastUnreadReply } from './chat-model.js';
import { answerCard } from './answer.js';
import { answerModel, readScreen, screenHash, isUnknownOp } from './answer-model.js';
import { stateOf, glyphOf, activityText, requestModel, receiptText, STATE_TOKEN, STATE_WORDS } from './activity-model.js';
import { parseAnsi, stripAnsi } from './ansi.js';
import { owner } from './owner.js';
import { sendMessage, notFound } from './send-message.js';
import { identityOf } from './identity.js';
import { appUrl } from './focus.js';

// The keys that move a pane along: offered in the Terminal tab only, never beside the composer.
const KEYS = [['Enter', 'Enter'], ['Escape', 'Esc'], ['C-c', '^C'], ['Up', '↑'], ['Down', '↓']];
const NUDGES = ['continue', 'status?', 'go ahead', 'yes'];
const WIDTH_KEY = 'drover.drawer.w';
const HISTORY_KEY = 'drover.composer.history';
const META_KEY = 'drover.chat.meta';
const MAX_UPLOAD = 20 * 1024 * 1024;
const POLL_TICK_MS = 3000;        // the poll timer; whether a tick reads depends on the session
const FOLLOWED_POLL_MS = 15_000;  // once turn events arrive for a session, a read is only a safety net
const AFTER_PRESS_MS = 4000;      // how long after a press the answered dialog's screen counts as not moved on yet
const BOARD_LAG_MS = 20_000;      // how long after a press the board's strip is older than the pane
const ANSWERED_MS = 30_000;       // a request answered here is not shown again while a lagging copy of it still arrives
const TABS = [['chat', 'Chat'], ['term', 'Terminal'], ['info', 'Info']];
const VIA_WORDS = { inbox: 'its inbox', typed: 'typed into the pane', keys: 'Escape into the pane', gateway: 'its gateway', hook: 'the hook', control: 'a control request', stdin: 'its input' };

/** When an activity last changed: its state, turn, tool or request, whichever is newest (ms; 0 when unknown). */
export function activityFresh(a) {
  const ms = (v) => (v == null ? 0 : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v) || 0);
  return a ? Math.max(ms(a.since), ms(a.turn?.startedAt), ms(a.tool?.startedAt), ms(a.request?.askedAt)) : 0;
}
const RANK = { 'needs-you': 5, error: 4, working: 3, idle: 1 };
/**
 * The activity to show: the newer of two (this drawer's own, from an event or sessions.get, and the board's). As new
 * as each other, the stronger state: a dialog the board read off the screen is not hidden by a registry's "idle".
 */
export function newerActivity(mine, board) {
  if (!mine) return board ?? null;
  if (!board) return mine;
  const a = activityFresh(board), b = activityFresh(mine);
  if (a !== b) return a > b ? board : mine;
  return (RANK[board.state] ?? 0) > (RANK[mine.state] ?? 0) ? board : mine;
}
/** A tab name from a caller: the old Screen tab is the Terminal now. */
const tabOf = (t) => (t === 'screen' ? 'term' : TABS.some(([id]) => id === t) ? t : null);

export class Drawer {
  constructor(el, stage, ctx) {
    this.el = el; this.stage = stage; this.ctx = ctx; this.target = null; this.tab = 'chat';
    this.turns = []; this.offset = 0; this.alive = false; this.timers = []; this.seq = 0;
    this.history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); this.histIdx = -1;
    this.attachments = []; this.dict = null; this.draft = '';
    this.showMeta = localStorage.getItem(META_KEY) === '1';
    // following: the session id /api/follow was asked for (undone on close); pushed: its turn events are arriving.
    this.chat = null; this.following = null; this.pushed = false; this.lastTurnAt = 0; this.lastReadAt = 0; this.screenRead = null; this.pressedAt = 0; this.pressedHash = null;
    // activity: the session's live state from sessions.get or an `activity` event; answered: request id -> when it was answered here.
    this.activity = null; this.answered = new Map(); this.answering = null; this.refusal = null; this.footSig = null;
    this.card = answerCard({
      call: (op, args, opts) => this.ctx.callQuiet(op, args, opts), toast: (m, k, ms) => this.ctx.toast(m, k, ms),
      approve: (id, n, opts) => this.ctx.answerApproval(id, n, opts),
      // After a press the card follows the screen: nothing until the pane shows what comes next.
      onDone: (_r, m) => {
        if (m?.mode === 'request') { this.answered.set(m.id, Date.now()); this.answering = null; this.#paintCard(); this.#refreshSoon(1500); return; }
        this.pressedAt = Date.now(); this.pressedHash = m?.hash ?? null; this.screenRead = null; this.#readDialogSoon(250); if (this.tab === 'term') setTimeout(() => this.#poll(), 400);
      },
      onRefresh: (_r, m) => { if (m?.mode === 'request') { this.answered.set(m.id, Date.now()); this.answering = null; this.#paintCard(); this.#refreshSoon(0); } else this.#readDialogSoon(0); },
      onType: (m, q) => { this.answering = { id: m.id, question: q.question }; this.footSig = null; this.#paintCard(); setTimeout(() => this.focusComposer(), 30); },
      onTerminal: () => this.#switchTab('term'),
    });
    const w = localStorage.getItem(WIDTH_KEY); if (w) document.documentElement.style.setProperty('--drawer', w);
    this.#resizer();
  }
  get isOpen() { return Boolean(this.target); }

  #resizer() {
    const r = h('div', { class: 'resizer', title: 'Drag to resize' });
    this.stage.append(r);
    let startX = 0, startW = 0;
    const move = (e) => { const w = Math.max(360, Math.min(window.innerWidth - 320, startW + (startX - e.clientX))); document.documentElement.style.setProperty('--drawer', w + 'px'); };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); localStorage.setItem(WIDTH_KEY, document.documentElement.style.getPropertyValue('--drawer')); };
    r.addEventListener('mousedown', (e) => { startX = e.clientX; startW = this.el.getBoundingClientRect().width; document.addEventListener('mousemove', move); document.addEventListener('mouseup', up); e.preventDefault(); });
    this.resizerEl = r;
    this.#placeResizer();
    window.addEventListener('resize', () => this.#placeResizer());
  }
  #placeResizer() { const w = this.el.getBoundingClientRect(); this.resizerEl.style.left = (w.left - 3) + 'px'; this.resizerEl.hidden = !this.isOpen; }

  /** A window with no agent engine (Cursor, an unknown CLI): a session whose id is its window target. */
  isWindowOnly(t = this.target) { return Boolean(t) && t.kind === 'window' && !t.session && !t.sessionId && !t.engine && !t.window?.agent?.engine; }

  async open(target) {
    if (!target) return;
    const same = this.target && this.target.kind === target.kind && this.target.id === target.id && (this.target.host ?? 'local') === (target.host ?? 'local');
    this.#stopTimers();
    if (this.following && !same) { this.ctx.follow(this.following, false).catch(() => {}); this.following = null; }
    if (!same) { this.ctx.reader?.stop('drawer:'); this.dict?.abort(); this.dict = null; this.attachments = []; this.refusal = null; this.pushed = false; this.pressedHash = null; this.term = null; this.termLive = false; this.activity = null; this.answered.clear(); this.answering = null; this.draft = ''; this.ta = null; }
    this.target = { host: this.ctx.host(), ...target };
    this.alive = true;
    if (!same) {
      this.turns = []; this.offset = 0; this.chat = null; this.lastTurnAt = 0; this.lastReadAt = 0; this.screenRead = null; this.card.set(null); this.footSig = null;
      this.tab = tabOf(target.tab) ?? (this.isWindowOnly(target) ? 'term' : 'chat');
    } else if (tabOf(target.tab)) this.tab = tabOf(target.tab);
    this.stage.classList.add('drawer-open');
    requestAnimationFrame(() => this.#placeResizer());
    this.#render();
    if (target.focusComposer) setTimeout(() => this.focusComposer(), 50);
    this.#startClock();
    await this.#load();
    document.dispatchEvent(new CustomEvent('drover:drawer', { detail: this.target }));
  }
  close() {
    if (!this.target) return;
    if (this.ctx.solo) { window.close(); return; }
    if (this.following) this.ctx.follow(this.following, false).catch(() => {});
    this.ctx.reader?.stop('drawer:'); this.readBtn?.dispose(); this.readBtn = null; this.dict?.abort(); this.dict = null;
    this.#stopTimers(); clearInterval(this.clock); this.clock = null; this.alive = false; this.target = null; this.following = null; this.pushed = false; this.chat = null; this.card.set(null); this.activity = null; this.ta = null;
    this.stage.classList.remove('drawer-open'); clear(this.el); this.#placeResizer();
    document.dispatchEvent(new CustomEvent('drover:drawer', { detail: null }));
  }
  focusComposer() { if (this.tab !== 'chat') this.#switchTab('chat'); this.ta?.focus(); }
  #stopTimers() { for (const t of this.timers) clearInterval(t); this.timers = []; clearTimeout(this.dialogTimer); clearTimeout(this.refreshTimer); }
  #startPoll() { this.#stopTimers(); this.timers.push(setInterval(() => { if (this.alive) this.#poll(); }, this.tab === 'term' ? 2000 : POLL_TICK_MS)); }
  /** The head's status line and the working line tick once a second while the session works. */
  #startClock() {
    clearInterval(this.clock);
    this.clock = setInterval(() => { if (!this.alive) return; if (this.stateNow() === 'working') { this.#paintStatus(); this.chat?.setWorkingText(this.workingText()); } }, 1000);
    this.clock.unref?.();
  }
  #call(op, args) { return this.ctx.call(op, { ...args }, { host: this.target.host }); }
  #quiet(op, args) { return this.ctx.callQuiet(op, { ...args }, { host: this.target.host }); }
  #switchTab(id) {
    if (!this.target || this.tab === id) return;
    if (this.ta) this.draft = this.ta.value;
    this.tab = id; this.chat = null; this.footSig = null; this.#render(); this.#loadTab(); this.#startPoll(); this.#paintCard();
  }
  /** Read sessions.get again soon (after an answer, a refusal or a Stop): the activity it carries is the daemon's now. */
  #refreshSoon(ms = 800) {
    clearTimeout(this.refreshTimer);
    const t = this.target; if (!t || t.kind !== 'session') return;
    this.refreshTimer = setTimeout(async () => {
      try { const s = await this.#quiet('sessions.get', { id: t.id }); if (this.target !== t || !s) return; Object.assign(t, { session: s, status: s.status }); if (s.activity) this.activity = s.activity; this.#paintStatus(); this.#paintCard(); this.#updateChat(); } catch { /* the next event says */ }
    }, ms);
  }

  // ------------------------------------------------------------ data
  async #load() {
    const t = this.target;
    try {
      if (t.kind === 'session') {
        const s = await this.#quiet('sessions.get', { id: t.id });
        if (!this.alive) return;
        if (s) { Object.assign(t, { session: s, engine: s.engine ?? t.engine, name: s.name ?? t.name, tmux: s.tmux ?? t.tmux, status: s.status, cwd: s.cwd }); if (s.activity) this.activity = s.activity; }
      } else if (t.kind === 'window') {
        const wins = await this.#quiet('tmux.windows', { classify: false });
        if (!this.alive) return;
        const w = wins.find((x) => isWindow(x, t.id));
        if (w) {
          t.window = w; t.name = t.name ?? w.name; t.tmux = w.target;
          if (w.agent?.sessionId && !t.session) { t.engine = w.agent.engine; t.sessionId = w.agent.sessionId; }
          if (w.agent?.activity ?? w.activity) this.activity = w.agent?.activity ?? w.activity;
        }
      }
    } catch { /* header shows what we have */ }
    if (!this.alive) return;
    this.#render();
    this.#loadTab();
    this.#startPoll();
    this.#readDialogSoon(0);
  }
  sessionIdForChat() { const t = this.target; return t.kind === 'session' ? t.id : (t.sessionId ?? t.session?.sessionId ?? null); }
  windowTarget() { const t = this.target; return t.kind === 'window' ? t.id : tmuxWindowTarget(t.tmux); }
  /** The id every verb takes: the session's, or the window target of an agent with no engine. */
  sendId() { return this.sessionIdForChat() ?? this.windowTarget(); }
  hostLabel() { const host = this.target?.host ?? 'local'; return host === 'local' ? (this.ctx.state.frontHost ?? 'local') : host; }
  /** The board's strip for this target (lane, status, activity, dialog, hash, keys), when the board has one. */
  strip() { return this.target ? this.ctx.stripFor?.(this.target) ?? null : null; }

  /**
   * The session's live activity, or null on a daemon that sends none: the newer of this drawer's own (sessions.get, an
   * `activity` event) and the board strip's. A request answered here is left out while a lagging copy still names it.
   */
  currentActivity() {
    const a = newerActivity(this.activity, this.strip()?.activity ?? null);
    if (!a?.request?.id) return a;
    const at = this.answered.get(a.request.id);
    if (!at || Date.now() - at > ANSWERED_MS) return a;
    const { request: _gone, ...rest } = a;
    return { ...rest, state: a.state === 'needs-you' ? 'working' : a.state };
  }
  /**
   * Whether the daemon itself says what the session waits on: its activity holds a request, or the session needs
   * nothing. A session that needs you with no request (a dialog only its screen shows: the strip keeps its keys) is
   * read as before, from the pane.
   */
  knowsWhatItWaitsOn() {
    const a = this.currentActivity();
    return Boolean(a) && (Boolean(a.request) || stateOf({ activity: a }) !== 'needs-you');
  }
  /** The row activity-model.js reads (stateOf, activityText, requestModel): the strip, the session, the live activity. */
  #row() {
    const t = this.target ?? {}; const s = this.strip();
    const a = this.currentActivity();
    return { ...(s ?? {}), status: s?.status ?? t.session?.status ?? t.window?.agent?.status ?? null, ...(a ? { activity: a } : {}), host: t.host ?? 'local', sessionId: this.sessionIdForChat() ?? (t.kind === 'session' ? t.id : null), id: this.sendId(), kind: t.kind, tmux: this.windowTarget() };
  }
  /** The state the head shows: the live activity's, else what the board's lane or the session's status say. */
  stateNow() {
    const a = this.currentActivity();
    if (a) return stateOf({ activity: a });
    const label = this.statusLabel();
    return stateOf({ lane: label === 'waiting' ? 'wait' : label === 'busy' ? 'work' : undefined, status: label ?? '', live: this.target?.session?.live });
  }
  /** The working line's words: what it does now and for how long ("working · 1m 12s · Bash npm test"). */
  workingText() { return (this.currentActivity() && activityText(this.#row(), Date.now(), { width: 120 })) || 'working'; }
  /** The head's status on a daemon without activity: the board's lane when the board has this session (it is the freshest), else the session's own. */
  statusLabel() {
    const s = this.strip(); const t = this.target ?? {};
    // Just answered here, and this drawer's own read shows no dialog any more: the board's "waiting" is behind.
    const r = this.screenRead;
    if (s?.lane === 'wait' && Date.now() - this.pressedAt < BOARD_LAG_MS && r && r.at >= this.pressedAt && !r.dialog) return 'idle';
    if (s) return s.lane === 'wait' ? 'waiting' : s.lane === 'work' ? 'busy' : s.status && s.status !== 'busy' ? s.status : 'idle';
    return t.session?.status ?? t.window?.agent?.status ?? t.window?.screen?.state ?? null;
  }
  isWorking() {
    if (this.currentActivity()) return this.stateNow() === 'working';
    const s = this.strip();
    if (s) return s.lane === 'work';
    const st = this.target?.session?.status ?? this.target?.window?.agent?.status;
    return st === 'busy' || this.screenState === 'busy' || (this.target?.engine === 'codex' && /active|running/i.test(st ?? ''));
  }

  async #loadTab() {
    const body = this.el.querySelector('.drawer-body'); if (!body) return;
    if (this.tab === 'chat') await this.#loadChat(body);
    else if (this.tab === 'term') await this.#loadTerm(body);
    else this.#renderInfo(body);
  }
  async #poll() {
    if (this.tab === 'chat') {
      // While a dialog is (or may be) up, or just after a press (the next question may follow), the card's reading
      // stays a few seconds fresh (only on a daemon without activity: one with it says what the session waits on).
      if (!this.knowsWhatItWaitsOn() && (this.card.model || this.strip()?.lane === 'wait' || Date.now() - this.pressedAt < BOARD_LAG_MS) && Date.now() - (this.screenRead?.at ?? 0) > 4000) this.#readDialogSoon(0);
      // Live turns come as events; read only when none covers this session, or now and then as a safety net.
      const every = this.pushed ? FOLLOWED_POLL_MS : POLL_TICK_MS;
      if (Date.now() - Math.max(this.lastTurnAt, this.lastReadAt) < every - 250) return;
      await this.#loadChat(this.el.querySelector('.drawer-body'), { incremental: true });
    } else if (this.tab === 'term' && !this.termLive) await this.#loadTerm(this.el.querySelector('.drawer-body'), { quiet: true });
  }
  async #loadChat(body, { incremental = false } = {}) {
    const sid = this.sessionIdForChat();
    if (!body) return;
    // An agent with no transcript (a window with no engine): what was sent from here, with how it went, and the pane.
    if (!sid) { if (!incremental || !this.chat) this.#renderChat(body, null); return; }
    if (!incremental && !this.turns.length) { clear(body); body.append(loading('Reading transcript')); }
    else if (!incremental && !this.chat) this.#renderChat(body, null);   // back on Chat: what is known shows at once, the read lines it up
    this.lastReadAt = Date.now();
    try {
      const t0 = performance.now();
      // A Grok bot's replies are read once they are on screen here (read receipts): only while this page is visible.
      const seen = this.target.engine === 'grok' && document.visibilityState === 'visible' ? { seenBy: 'owner' } : {};
      const r = await this.#quiet('sessions.transcript', { id: sid, since: incremental ? this.offset : 0, limit: 300, ...seen });
      if (!this.alive || this.tab !== 'chat' || this.sessionIdForChat() !== sid) return;
      // The front daemon pushes turns only for a local interactive Claude session; a headless, Codex or remote one is
      // read every 3 s, and so is a followed one until its first turn event shows the push works.
      const sess = this.target.session;
      if (!incremental && !this.following && this.target.engine === 'claude' && (this.target.host ?? 'local') === 'local' && !sess?.headless && sess?.kind !== 'headless') { this.following = sid; this.ctx.follow(sid, true).catch(() => { this.following = null; }); }
      const turns = r.turns ?? [];
      // Codex rollouts answer offset 0 every time: a read is the whole tail again, so it lines up like a full read.
      this.turns = withReceipts(!incremental || !r.offset ? rebase(this.turns, turns) : mergeTurns(this.turns, turns), r.receipts);
      if (r.offset !== undefined) this.offset = r.offset;
      // Replies read in while the page was hidden were not marked; now that it shows them, they are read.
      if (seen.seenBy) this.#markShown(sid);
      if (!incremental || !this.chat || !body.querySelector('.turns')) this.#renderChat(body, r.summary);
      else this.#updateChat();
      this.ctx.perf?.('drawer.read', performance.now() - t0);
    } catch (e) { if (!incremental) { clear(body); body.append(empty('Could not read the transcript', e.message)); } }
  }
  /** Mark a bot's thread read up to the last reply shown that the owner has not read (sessions.seen), once per reply. */
  #markShown(sid) {
    const upTo = lastUnreadReply(this.turns);
    if (!upTo || this.markedUpTo === upTo) return;
    this.markedUpTo = upTo;
    this.#quiet('sessions.seen', { id: sid, upTo }).catch(() => { this.markedUpTo = null; });
  }
  #renderChat(body, summary) {
    // A chat already on screen (shown from what was known while the read ran) keeps its open groups: only the
    // first-prompt line is added.
    if (this.chat && body.contains(this.chat.el)) {
      if (summary?.firstPrompt && !body.querySelector('.first-prompt')) body.insertBefore(h('p', { class: 'muted small first-prompt' }, h('span', { class: 'em' }, 'First prompt: '), summary.firstPrompt.slice(0, 400)), this.chat.el);
      this.#updateChat();
      return;
    }
    clear(body);
    const sid = this.sessionIdForChat();
    // Off unless Settings turns it on; speaks only when pressed (ui/read-reply.js).
    this.readBtn?.dispose();
    this.readBtn = this.ctx.reader && sid ? readButton({ ctx: this.ctx, key: () => `drawer:${this.sessionIdForChat()}`, text: () => lastReplyText(this.turns), hasText: () => Boolean(lastReplyText(this.turns)) }) : null;
    const bar = h('div', { class: 'toolbar chat-tools' },
      h('span', { class: 'muted small chat-count' }), h('span', { class: 'spacer' }),
      sid ? h('label', { class: 'check small', title: 'Show the turns Claude Code adds for itself: hook output, reminders, queue operations' }, h('input', { type: 'checkbox', checked: this.showMeta ? true : null, onchange: (e) => { this.showMeta = e.target.checked; localStorage.setItem(META_KEY, this.showMeta ? '1' : '0'); this.#updateChat(); } }), 'system turns') : null,
      this.readBtn?.el ?? null,
      sid ? copyButton(() => transcriptMarkdown(this.target, this.turns, { last: 1 }), 'Copy last reply', { title: 'Copy the last assistant reply' }) : null,
      sid ? copyButton(() => transcriptMarkdown(this.target, this.turns), 'Copy all', { title: 'Copy the transcript as Markdown' }) : null,
      sid ? btn('Save', (e) => openMenu(e.currentTarget, [
        { label: 'Markdown (.md)', run: () => this.#export('md') },
        { label: 'JSON (.json)', run: () => this.#export('json') },
      ], { label: 'Save transcript' }), { cls: 'sm quiet', title: 'Save the transcript to a file on this computer' }) : null,
      sid && canShare({ text: 'x' }) ? btn('Share', () => share({ title: this.target.name ?? 'Drover session', text: transcriptMarkdown(this.target, this.turns, { last: 3 }) }).catch((e) => this.ctx.toast(e.message, 'error')), { cls: 'sm quiet', title: 'Share the last turns' }) : null);
    body.append(bar);
    if (!sid) body.append(h('div', { class: 'notice' }, `${this.target.name ?? 'This agent'} has no transcript Drover can read. What you send is typed into its pane; `, h('a', { href: '#', onclick: (e) => { e.preventDefault(); this.#switchTab('term'); } }, 'the Terminal tab'), ' shows what it does with it.'));
    // The last Notification-hook question for this session, when recent.
    const n = sid ? this.ctx.state.notifies?.[sid] : null;
    if (n && Date.now() - Date.parse(n.ts) < 20 * 60_000) body.append(h('div', { class: 'notice' }, h('span', { class: 'em' }, `asked ${fmtTime(n.ts)}: `), n.message));
    if (summary?.firstPrompt) body.append(h('p', { class: 'muted small first-prompt' }, h('span', { class: 'em' }, 'First prompt: '), summary.firstPrompt.slice(0, 400)));
    // A Grok bot's replies carry its name, which its receipts use too ("queued in Dominus's inbox").
    this.chat = new ChatView({ assistantLabel: ['codex', 'hermes', 'antigravity'].includes(this.target.engine) ? this.target.engine : this.target.engine === 'grok' ? (this.target.name ?? 'bot') : 'assistant', onRetry: (t) => this.send(t.text) });
    body.append(this.chat.el);
    this.#updateChat({ stick: true });
  }
  /** Re-render the chat from this.turns: only items that changed are rebuilt. */
  #updateChat({ stick } = {}) {
    const body = this.el.querySelector('.drawer-body');
    if (!this.chat || !body || this.tab !== 'chat') return;
    const t0 = performance.now();
    const keep = stick ?? atBottom(body);
    const items = chatItems(this.turns.slice(-400), { showMeta: this.showMeta });
    const sid = this.sessionIdForChat();
    const built = this.chat.update(items, { working: this.isWorking(), workingText: this.workingText(), empty: sid ? empty('No turns yet') : empty('Nothing sent from here yet') });
    const c = body.querySelector('.chat-count'); if (c) c.textContent = sid ? `${plural(items.length, 'item')}, ${plural(this.turns.length, 'turn')}` : '';
    this.readBtn?.sync();
    if (keep) body.scrollTop = body.scrollHeight;
    this.ctx.perf?.('drawer.render', performance.now() - t0, built);
  }
  async #export(fmt) {
    const base = `${(this.target.name ?? this.sessionIdForChat() ?? 'session').replace(/[^A-Za-z0-9_.-]+/g, '-')}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}`;
    // Pull the whole transcript (not just what is rendered) for the export.
    let turns = this.turns;
    try { const r = await this.#quiet('sessions.transcript', { id: this.sessionIdForChat(), since: 0, limit: 100000 }); if (r?.turns?.length) turns = r.turns; } catch { /* use what we have */ }
    const out = fmt === 'json' ? JSON.stringify({ session: { id: this.sessionIdForChat(), name: this.target.name, host: this.hostLabel(), cwd: this.target.cwd ?? this.target.session?.cwd ?? null, engine: this.target.engine }, exportedAt: new Date().toISOString(), turns }, null, 2)
      : transcriptMarkdown(this.target, turns, { host: this.hostLabel() });
    const r = await saveText(`${base}.${fmt}`, out, fmt === 'json' ? 'application/json' : 'text/markdown');
    if (r !== 'cancelled') this.ctx.toast(r === 'saved' ? `Saved ${turns.length} turns` : `Downloaded ${base}.${fmt}`, 'ok');
  }

  // ------------------------------------------------------------ the terminal
  /**
   * The Terminal tab: the live pane. A ttyd attached to the window when one was opened from here (keys go straight
   * through), else the pane's capture in colour, read every 2 s (tmux.captureMany with escapes; tmux.capture, in
   * plain text, on a daemon without it). Its foot holds the keys and the paste box.
   */
  async #loadTerm(body, { quiet = false } = {}) {
    const target = this.windowTarget();
    if (!body) return;
    if (!target) { clear(body); body.append(empty('No tmux window for this session', 'Headless sessions have no pane.')); return; }
    if (this.term && this.termLive) { this.#renderTtyd(body); return; }
    const at = Date.now();
    try {
      const r = await this.#capture(target, this.screenLines ?? 200);
      if (!this.alive || this.tab !== 'term' || this.termLive || this.windowTarget() !== target) return;
      let pre = body.querySelector('.screen');
      const atEnd = !pre || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      if (!pre) {
        clear(body);
        const head = h('div', { class: 'toolbar term-tools' },
          h('span', { class: 'mark', id: 'scr-state' }),
          h('span', { class: 'spacer' }),
          btn(this.term ? 'Live terminal' : 'Open live terminal', () => (this.term ? this.#showTtyd() : this.#openTerminal()), { cls: 'sm', title: 'A real terminal attached to this window (ttyd): keys go straight through' }),
          copyButton(() => this.paneText ?? '', 'Copy pane', { title: 'Copy the captured pane text' }),
          seg([[100, '100'], [200, '200'], [600, '600'], [2000, '2000']], this.screenLines ?? 200, (v) => { this.screenLines = v; this.#loadTerm(body); }),
          h('span', { class: 'muted small', id: 'scr-ts' }, fmtTime(Date.now())));
        pre = h('pre', { class: 'screen tall term-screen', tabindex: 0, 'aria-label': `The pane of ${target}` });
        body.append(head, pre);
      }
      // A capture repeats every 2 s: the pane is drawn again only when it changed, so selection and scroll stay put.
      if (pre.dataset.raw !== r.text) { pre.dataset.raw = r.text; drawAnsi(pre, r.text, r.escapes); }
      const st = body.querySelector('#scr-state'); if (st) { clear(st); st.append(h('span', { class: `dot ${r.screen?.state ?? ''}`, 'aria-hidden': 'true' }), r.screen?.state ?? 'unknown', h('span', { class: 'muted small' }, r.screen?.reason ? ` · ${r.screen.reason}` : '')); }
      const ts = body.querySelector('#scr-ts'); if (ts) ts.textContent = fmtTime(Date.now());
      this.screenState = r.screen?.state;
      if (atEnd) pre.scrollTop = pre.scrollHeight;
      this.#takeScreen(this.paneText, at, r.hash);
    } catch (e) { if (!quiet) { clear(body); body.append(empty('Could not capture the pane', e.message)); } }
  }
  /** One capture of the pane: { text (with SGR escapes when escapes), escapes, screen, hash }; this.paneText is it in plain text. */
  async #capture(target, lines) {
    if (this.colourCapture !== false) {
      try {
        const r = await this.#quiet('tmux.captureMany', { targets: [target], lines, escapes: true });
        const c = r?.captures?.[0];
        if (c?.ok) { this.paneText = stripAnsi(c.text ?? ''); return { text: c.text ?? '', escapes: true, screen: c.screen ?? null, hash: c.hash ?? null }; }
        if (c && !c.ok) throw new Error(c.error ?? 'capture failed');
      } catch (e) { if (!isUnknownOp(e)) throw e; this.colourCapture = false; }
    }
    const r = await this.#quiet('tmux.capture', { target, lines });
    this.paneText = r.text ?? '';
    return { text: r.text ?? '', escapes: false, screen: r.screen ?? null, hash: r.hash ?? null };
  }
  async #openTerminal() {
    const win = this.windowTarget(); if (!win) return;
    try {
      const r = await this.#call('terminals.open', { target: win });
      // ttyd binds 127.0.0.1 on the window's machine: in the drawer only when that is this one.
      if ((this.target.host ?? 'local') === 'local' && this.ctx.isLocal()) { this.term = r; this.#showTtyd(); }
      else { this.ctx.toast(`Terminal on ${r.url}`, 'ok'); window.open(r.url, '_blank', 'noopener'); }
    } catch { /* toasted */ }
  }
  #showTtyd() { this.termLive = true; if (this.tab !== 'term') this.#switchTab('term'); else { this.footSig = null; this.#render(); this.#loadTab(); } }
  #renderTtyd(body) {
    clear(body);
    const r = this.term; if (!r) return;
    body.append(h('div', { class: 'toolbar term-tools' }, h('span', { class: 'muted small' }, `ttyd on ${r.url}${r.readOnly ? ', read only' : ''}: keys go straight to the pane`), h('span', { class: 'spacer' }),
      btn('Capture', () => { this.termLive = false; this.footSig = null; this.#render(); this.#loadTab(); }, { cls: 'sm quiet', title: 'Back to the capture (the terminal stays open)' }),
      btn('Pop out', () => window.open(r.url, '_blank', 'noopener'), { cls: 'sm quiet', title: 'Open this terminal in its own tab' }),
      btn('Close terminal', async () => { try { await this.#call('terminals.close', { id: r.id }); } catch { /* toasted */ } this.term = null; this.termLive = false; this.footSig = null; this.#render(); this.#loadTab(); this.#startPoll(); }, { cls: 'sm quiet danger', title: 'Stop the ttyd (the tmux window stays)' })),
      h('iframe', { class: 'term drawer-term', src: r.url, title: `terminal ${r.target ?? this.windowTarget()}`, allow: 'clipboard-read; clipboard-write' }));
  }

  // ------------------------------------------------------------ the request card
  /** A screen read (the Terminal tab, or a read for the card): the freshest word on what the dialog is. */
  async #takeScreen(text, startedAt = Date.now(), daemonHash = null) {
    if (startedAt < this.pressedAt) return;   // read before the last press landed: it shows the dialog that was answered
    const d = readScreen(text);
    const hash = d ? (daemonHash ?? await screenHash(text)) : null;
    if (!this.alive) return;
    // The pane has not moved since the press yet: that is the dialog just answered, not one to answer again. Read
    // again shortly; after a few seconds an unchanged screen is shown (the key may not have registered).
    if (d && hash && hash === this.pressedHash && Date.now() - this.pressedAt < AFTER_PRESS_MS) { if (this.tab !== 'term') this.#readDialogSoon(350); return; }
    this.screenRead = { at: Date.now(), dialog: d, hash, text };
    this.#paintCard();
    this.#paintStatus();
  }
  /** Read the pane once for the card (on a daemon without activity: the Chat tab has no capture of its own); a burst of triggers reads once. */
  #readDialogSoon(ms = 500) {
    clearTimeout(this.dialogTimer);
    const win = this.windowTarget();
    if (!win || this.tab === 'term' || this.knowsWhatItWaitsOn()) { this.#paintCard(); return; }
    this.dialogTimer = setTimeout(async () => {
      const at = Date.now();
      try { const r = await this.#quiet('tmux.capture', { target: win, lines: 60 }); if (this.alive && this.windowTarget() === win) { this.screenState = r.screen?.state ?? this.screenState; await this.#takeScreen(r.text, at); } }
      catch { this.#paintCard(); }
    }, ms);
  }
  /**
   * The card for what the session waits on, or null. A daemon that sends activity says it (activity.request: a request
   * it holds, answered by id, or a screen dialog with its keys); one that does not is read as before: this drawer's
   * own screen read when recent, else the board's strip.
   */
  #model() {
    const t = this.target; if (!t) return null;
    const s = this.strip();
    // A Grok bot's approval request is not a session request: its own card, from the strip.
    if (s?.lane === 'wait' && (s.approval || s.answer === 'approval')) return answerModel({ ...s, host: t.host ?? 'local' });
    const a = this.currentActivity();
    if (a?.request) return requestModel(this.#row());
    if (a && stateOf({ activity: a }) !== 'needs-you') return null;
    // Needs you with no request the daemon holds (a dialog only the screen shows, an ask in text): as before, below.
    const win = this.windowTarget();
    // A prompt the session reports itself (a Hermes approval or question) is not drawn in the pane, so no screen read says otherwise.
    if (s?.reported && s.lane === 'wait') return answerModel({ ...s, kind: t.kind, id: this.sessionIdForChat() ?? t.id, host: t.host ?? 'local', sessionId: this.sessionIdForChat() });
    const base = { kind: t.kind, id: t.kind === 'window' ? win : (this.sessionIdForChat() ?? t.id), tmux: win, host: t.host ?? 'local', sessionId: this.sessionIdForChat() };
    const r = this.screenRead;
    // The board lags the pane by up to a warm cycle: after a press only this drawer's own later reads say what is on
    // screen (the next question, a review screen, or nothing), never the board's copy of the dialog just answered.
    // A card from this drawer's own read is marked source "screen"; one from the board's strip is checked against the
    // pane before a press (answer-model.js pressKey verify).
    const fromRead = () => ({ ...answerModel({ ...base, screen: 'dialog', held: r.dialog.held, heldFrom: r.dialog.heldFrom, dialog: { question: r.dialog.question, options: r.dialog.options }, keys: r.dialog.keys, hash: r.hash }), source: 'screen' });
    if (Date.now() - this.pressedAt < BOARD_LAG_MS) return r && r.at >= this.pressedAt && r.dialog ? fromRead() : null;
    const boardNewer = s && r && s.hash && s.hash !== r.hash && Date.now() - r.at > 8000;
    if (r && Date.now() - r.at < 30_000 && !boardNewer) {
      if (!r.dialog) return s?.answer === 'reply' && s.lane === 'wait' ? answerModel(s) : null;
      return fromRead();
    }
    if (!s || s.lane !== 'wait') return null;
    return answerModel({ ...s, ...base, kind: t.kind });
  }
  #paintCard() {
    if (!this.target) return;
    const m = this.#model();
    if (this.answering && (m?.mode !== 'request' || m.id !== this.answering.id)) this.answering = null;   // answered elsewhere while typing
    this.card.set(m);
    this.#renderFoot();
  }

  resumeCommand() {
    const t = this.target; const s = t.session ?? {};
    const sid = s.sessionId ?? t.sessionId ?? (t.kind === 'session' ? t.id : null);
    const cwd = s.cwd ?? t.cwd ?? t.window?.cwd;
    let cmd = null;
    if (t.engine === 'codex' && (s.threadId ?? sid)) cmd = `codex resume ${s.threadId ?? sid}`;
    else if (t.engine === 'hermes' && sid) cmd = `hermes --tui --resume ${sid}`;
    else if (t.engine === 'antigravity' && sid) cmd = `agy --conversation=${sid}`;
    else if (sid && (t.engine === 'claude' || !t.engine)) cmd = `claude --resume ${sid}`;
    if (!cmd) return null;
    if (cwd) cmd = `cd ${shq(cwd)} && ${cmd}`;
    return t.host && t.host !== 'local' ? `ssh -t ${t.host} ${shq(cmd)}` : cmd;
  }
  #renderInfo(body) {
    clear(body);
    const t = this.target; const s = t.session ?? {}; const w = t.window ?? {};
    const sid = s.sessionId ?? s.threadId ?? t.sessionId ?? '';
    const resume = this.resumeCommand();
    body.append(h('div', { class: 'toolbar' },
      sid ? copyButton(sid, 'Copy session id') : null,
      resume ? copyButton(resume, 'Copy resume command', { title: resume }) : null,
      (s.cwd ?? w.cwd) ? copyButton(s.cwd ?? w.cwd, 'Copy cwd') : null,
      this.windowTarget() ? copyButton(this.windowTarget(), 'Copy tmux target') : null));
    const status = h('span', null, this.statusLabel(), this.#statusNote());
    // What the daemon knows and how: a session read from its screen is less certain than one that reports through a hook.
    const a = this.currentActivity();
    const live = a ? h('span', null, STATE_WORDS[stateOf({ activity: a })] ?? a.state, h('span', { class: 'muted small' }, ` · from ${a.source === 'screen' ? 'the screen (no structured source knew)' : a.source ?? 'the daemon'}${a.hooks ? ' · reports through Drover\'s hook' : ''}`)) : null;
    body.append(kv([
      ['engine', t.engine], ['name', t.name], ['activity', live], ['status', status], ['host', this.hostLabel()], ['session id', h('code', null, sid)],
      ['tmux', h('code', null, t.tmux ?? w.target ?? '')], ['pid', s.pid ?? w.panePid], ['cwd', h('code', null, s.cwd ?? w.cwd ?? '')], ['started', s.startedAt ? fmtTime(s.startedAt) : null], ['version', s.version], ['model', s.model],
      ['resume', resume ? h('code', null, resume) : null],
      ['transcript', s.transcript ? h('code', null, s.transcript) : null], ['socket', s.socket ? h('code', null, s.socket) : null], ['kind', s.sessionKind ?? s.kind], ['command', w.cmd], ['panes', w.panes],
    ]));
    // sessions.get returns the registry status. The compact board can omit reconciliation details from sessions.list.
    const source = this.#statusSource();
    if (t.engine === 'claude' && sid && s.status === 'busy' && !source?.statusStale && !source?.statusReconciled) {
      this.#quiet('sessions.list', { includeRecent: false, compact: true }).then(({ sessions }) => {
        if (this.target !== t || !status.isConnected) return;
        const row = sessions?.find((x) => x.id === sid || x.sessionId === sid);
        if (!row?.statusStale && !row?.statusReconciled) return;
        Object.assign(s, { status: row.status, statusStale: row.statusStale, statusReconciled: row.statusReconciled });
        clear(status); append(status, [this.statusLabel(), this.#statusNote()]);
        this.#paintStatus();
      }).catch(() => {});
    }
    // A bot's own Routine; "every Grok bot" (grok:*, where broadcasts go) has none.
    if (t.engine === 'grok' && (this.sessionIdForChat() ?? t.id) !== 'grok:*') body.append(this.#routineSection(body));
    const notes = h('div', { style: { marginTop: '16px' } }, h('h3', null, 'Notes'), h('p', { class: 'muted small' }, 'Notes are kept in the truth file against this id.'));
    const ta = h('textarea', { rows: 3, placeholder: 'Write a note about this session' });
    notes.append(ta, h('div', { class: 'toolbar', style: { marginTop: '6px' } }, btn('Save note', async () => { if (!ta.value.trim()) return; await this.#call('events.append', { event: { type: 'note', about: this.sessionIdForChat() ?? t.id, text: ta.value.trim() } }); ta.value = ''; this.ctx.toast('Note saved', 'ok'); }, { cls: 'sm' })));
    body.append(notes);
    const up = h('div', { style: { marginTop: '16px' } }, h('h3', null, 'Uploaded files'), h('div', { class: 'muted small' }, 'Loading…'));
    body.append(up);
    const key = sid || this.windowTarget();
    if (key) this.#quiet('uploads.list', { session: key }).then((r) => {
      up.lastChild.remove();
      if (!r.items.length) { up.append(h('p', { class: 'muted small' }, 'Paste or drop files into the composer to send them to this session.')); return; }
      for (const f of r.items) up.append(h('div', { class: 'row static' }, h('span', { class: 'mono small' }, fmtBytes(f.bytes)), h('div', { class: 'main-col' }, h('div', { class: 'l1' }, h('span', { class: 'trunc' }, f.name)), h('div', { class: 'l2' }, f.path)), copyButton(f.path, 'Copy path')));
    }).catch(() => { up.lastChild.textContent = 'Could not list uploads.'; });
  }

  /**
   * A Grok bot's Routine: where it leads (host and id tail), and a form to set or replace it with the main token
   * (POST /api/bots/routine), then its connection test. Only on the Drover that keeps the bot: its Routines live there.
   */
  #routineSection(body) {
    const t = this.target;
    const bot = String(this.sessionIdForChat() ?? t.id ?? '').replace(/^grok:/, '');
    const box = h('div', { style: { marginTop: '16px' } }, h('h3', null, 'Routine'));
    if ((t.host ?? 'local') !== 'local' || !this.ctx.isLocal()) { box.append(h('p', { class: 'muted small' }, `${this.hostLabel()} keeps this bot: set its routine in that machine's Drover.`)); return box; }
    const now = h('p', { class: 'muted small' }, 'Loading…');
    botRoutines().then((list) => {
      const r = list.find((x) => x.bot === bot)?.routine;
      now.textContent = r ? `Set: ${r.host} ${r.webhook ?? ''}${r.updatedAt ? `, ${fmtTime(r.updatedAt)}` : ''}` : 'None yet: messages wait in its inbox until it reads them.';
    }).catch(() => { now.textContent = 'This Drover keeps no Grok bots.'; });
    const url = h('input', { type: 'url', placeholder: 'Webhook URL (https://api2.cursor.sh/automations/webhook/...)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Webhook URL' });
    const key = h('input', { type: 'password', placeholder: 'Webhook key (crsr_...)', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Webhook key' });
    const save = btn('Set routine', async () => {
      if (!url.value.trim() || !key.value.trim()) { this.ctx.toast('Paste both the Webhook URL and the Webhook key', 'error'); return; }
      try {
        const r = await setBotRoutine(bot, url.value.trim(), key.value.trim());
        url.value = ''; key.value = '';
        const test = await testBotRoutine(bot).catch((e) => ({ ok: false, error: e.message }));
        this.ctx.toast(test.ok ? `Routine set for ${bot} (${r.routine.host} ${r.routine.webhook ?? ''}): connection test sent` : `Routine set for ${bot}, but the connection test failed: ${test.error}`, test.ok ? 'ok' : 'error');
        if (this.tab === 'info') this.#renderInfo(body);
      } catch (e) { this.ctx.toast(`Routine: ${e.message}`, 'error'); }
    }, { cls: 'sm' });
    box.append(now, h('p', { class: 'muted small' }, 'Paste the Webhook URL and key of its routine named Drover, from its panel in Grok Bot. Away from this screen, the bot\'s own setup link (in its drover_whoami) does the same with a code to approve.'),
      url, key, h('div', { class: 'toolbar', style: { marginTop: '6px' } }, save));
    return box;
  }

  // ------------------------------------------------------------ actions
  /**
   * Send what the composer holds. Always sessions.message (the daemon picks how it is delivered and says so; the sent
   * turn shows it). While a question's "Type something else" is open, the text answers that question instead.
   * force: send to a session that refused (the old Force).
   */
  async send(text, { force = false } = {}) {
    const t = this.target; const sid = this.sessionIdForChat(); const win = this.windowTarget(); const id = this.sendId();
    if (this.attachments.some((a) => a.status === 'uploading')) { this.ctx.toast('Waiting for uploads to finish', 'info', 2000); await Promise.all(this.attachments.map((a) => a.promise).filter(Boolean)); }
    const ready = this.attachments.filter((a) => a.status === 'ready');
    if (!text.trim() && !ready.length) return;
    this.#clearDictNotice();
    const full = ready.length ? `${text.trim()}${text.trim() ? '\n\n' : ''}Attached file${ready.length > 1 ? 's' : ''} on ${this.hostLabel()} (read ${ready.length > 1 ? 'them' : 'it'} with the Read tool):\n${ready.map((a) => `- ${a.path}`).join('\n')}` : text;
    if (this.answering) return this.#answerInWords(full, text);
    if (!id) { this.ctx.toast('Nothing to send to', 'error'); return; }
    // The echo shows at once and gives way to the transcript's copy (chat-model.js mergeTurns), keeping its receipt.
    const echo = { role: 'user', ts: new Date().toISOString(), text: full, local: true, localId: `local:${++this.seq}`, actor: owner() };
    this.turns = [...this.turns, echo]; this.#updateChat({ stick: true });
    this.refusal = null;
    try {
      let r;
      try { r = await sendMessage(this.ctx, { id, host: t.host, name: t.name, text: full, force }, { quiet: true, untoasted: (e) => !sid && Boolean(win) && notFound(e) }); }
      catch (e) {
        // A daemon from before window ids in sessions.message: an agent with no engine is pasted into its pane.
        if (sid || !win || !notFound(e)) throw e;
        const p = await this.#call('tmux.send', { target: win, text: full, enter: true, ...(force ? { force: true } : {}) });
        if (p?.refused) throw Object.assign(new Error(p.reason ?? 'a dialog is on screen'), { refused: true, result: p });
        r = { ...p, ok: true, via: 'typed' };
      }
      // An older daemon's offline mailbox answers ok:false with queued (and why): it is waiting there, not delivered.
      let [said, kind] = receiptText(r?.ok === false && r.queued ? { ...r, mailbox: true } : r);
      // A plain message to a session that waits on a request still queues behind it (the daemon names the request).
      if (r?.waitingOn && kind === 'ok') { said = `queued: it waits on ${r.waitingOn.kind === 'question' ? 'a question' : `an approval${r.waitingOn.tool ? ` (${r.waitingOn.tool})` : ''}`}, answered first`; kind = 'queued'; }
      this.turns = this.turns.map((x) => (x.localId === echo.localId ? { ...x, delivery: { text: said, kind }, ...(r?.event ? { serverId: r.event } : {}) } : x));
      this.#updateChat();
      this.lastReadAt = 0;   // the next poll tick reads (an unfollowed session's copy arrives by reading)
      this.#pushHistory(text);
      this.attachments = []; this.draft = ''; this.#renderComposer({ keep: '' });
      if (r?.via === 'typed' || r?.queuedBehindTurn) this.#refreshSoon(1200);
    } catch (e) {
      if (e.refused) {
        // Not sent: the echo goes, the draft stays. A request is shown as the request (never typed into); anything
        // else says why, with Send anyway.
        this.turns = this.turns.filter((x) => x.localId !== echo.localId); this.#updateChat();
        const req = e.result?.request ?? null;
        if (e.refused === 'request' || req) {
          this.draft = text;
          if (req) { this.activity = { ...(this.currentActivity() ?? {}), state: 'needs-you', since: new Date().toISOString(), request: req }; this.answered.delete(req.id); }
          this.ctx.toast(`${t.name ?? 'The session'} waits on you: answer it first`, 'info', 5000);
          this.footSig = null; this.#paintStatus(); this.#paintCard(); this.#refreshSoon(0);
          return;
        }
        this.refusal = { reason: e.message, text };
        this.#renderComposer({ keep: text });
        return;
      }
      this.turns = this.turns.map((x) => (x.localId === echo.localId ? { ...x, failed: e.message } : x)); this.#updateChat();
      this.#renderComposer({ keep: text });
    }
  }
  /** "Type something else": the composer's text is the answer to the question the card asks. */
  async #answerInWords(full, text) {
    const r = await this.card.answer({ text: full });
    if (r && r.ok !== false && !r.refused) { this.#pushHistory(text); this.attachments = []; this.answering = null; this.draft = ''; this.footSig = null; this.#paintCard(); return; }
    if (!r) { this.answering = null; this.footSig = null; this.#paintCard(); this.ctx.toast('That question is not waiting any more', 'info'); }
    else this.#renderComposer({ keep: text });
  }
  /** Stop: end the running turn (sessions.interrupt; Escape into the pane on a daemon without it). */
  async stop() {
    const id = this.sendId(); const win = this.windowTarget();
    if (!id) return;
    try {
      const r = await this.#quiet('sessions.interrupt', { id });
      if (r?.ok === false) { this.ctx.toast(`Not stopped: ${r.reason ?? r.error ?? 'refused'}`, 'error', 6000); return; }
      this.ctx.toast(`Stopped${r?.via ? ` (${VIA_WORDS[r.via] ?? r.via})` : ''}`, 'ok');
    } catch (e) {
      if (!isUnknownOp(e) || !win) { this.ctx.toast(`Stop: ${e.message}`, 'error'); return; }
      try { await this.#call('tmux.keys', { target: win, keys: ['Escape'] }); this.ctx.toast('Stopped (Escape into the pane)', 'ok'); } catch { return; /* toasted */ }
    }
    this.#refreshSoon(1000);
  }
  /** A raw key into the pane: the Terminal tab's key row only. */
  async keys(k) { const win = this.windowTarget(); if (!win) return; try { await this.#call('tmux.keys', { target: win, keys: [k] }); if (this.tab === 'term') setTimeout(() => this.#poll(), 350); else this.#readDialogSoon(400); } catch { /* toasted */ } }
  /** Paste text into the pane (the Terminal tab's paste box): tmux.send, refused while a dialog is on screen unless forced. */
  async paste(text, { enter = true, force = false } = {}) {
    const win = this.windowTarget(); if (!win || !text) return false;
    try {
      const r = await this.#call('tmux.send', { target: win, text, enter, ...(force ? { force: true } : {}) });
      if (r?.refused) { this.pasteRefused = { reason: r.reason ?? 'a dialog is on screen', text }; this.footSig = null; this.#renderFoot(); this.ctx.toast(`Not pasted: ${r.reason ?? 'a dialog is on screen'}`, 'error', 7000); return false; }
      this.pasteRefused = null; this.ctx.toast(force ? 'Forced into the pane' : 'Pasted into the pane', 'ok', 2500);
      setTimeout(() => this.#poll(), 350);
      return true;
    } catch { return false; /* toasted */ }
  }
  #pushHistory(text) { if (!text.trim()) return; this.history = [text, ...this.history.filter((x) => x !== text)].slice(0, 50); localStorage.setItem(HISTORY_KEY, JSON.stringify(this.history)); this.histIdx = -1; }

  // ------------------------------------------------------------ attachments
  /** Upload files (pasted, dropped or picked) to the session's host inbox. */
  async attach(files) {
    const key = this.sessionIdForChat() ?? this.windowTarget();
    if (!key) { this.ctx.toast('Nothing to attach to', 'error'); return; }
    for (const f of [...files]) {
      if (f.size > MAX_UPLOAD) { this.ctx.toast(`${f.name || 'file'} is ${fmtBytes(f.size)}; the cap is 20 MB`, 'error'); continue; }
      const a = { name: f.name || `pasted${extFor(f.type)}`, bytes: f.size, mime: f.type || null, status: 'uploading', path: null };
      a.promise = (async () => {
        try {
          const data = await fileToBase64(f);
          const r = await this.ctx.call('uploads.put', { session: key, name: a.name, mime: a.mime, data }, { host: this.target.host });
          Object.assign(a, { status: 'ready', path: r.path, bytes: r.bytes });
        } catch (e) { Object.assign(a, { status: 'error', error: e.message }); }
        this.#renderChips();
      })();
      this.attachments.push(a);
    }
    this.#renderChips();
  }
  #renderChips() {
    const box = this.el.querySelector('.attachments'); if (!box) return;
    clear(box); box.hidden = !this.attachments.length;
    for (const a of this.attachments) {
      box.append(h('span', { class: `att ${a.status}`, title: a.path ?? a.error ?? a.name },
        h('span', { class: 'att-name' }, a.name), h('span', { class: 'att-meta' }, a.status === 'uploading' ? 'uploading…' : a.status === 'error' ? `failed: ${a.error}` : fmtBytes(a.bytes)),
        a.path ? h('button', { type: 'button', class: 'att-x', 'aria-label': `Copy path of ${a.name}`, title: 'Copy the path', onclick: () => copyText(a.path).then(() => this.ctx.toast('Path copied', 'ok', 1500)) }, 'path') : null,
        h('button', { type: 'button', class: 'att-x', 'aria-label': `Remove ${a.name}`, title: 'Do not attach (the uploaded file stays in the inbox)', onclick: () => { this.attachments = this.attachments.filter((x) => x !== a); this.#renderChips(); } }, '×')));
    }
  }

  // ------------------------------------------------------------ dictation
  async dictateStart({ hold = false } = {}) {
    if (this.dict) return;
    if (!this.ta) return;
    const st = this.ctx.notifier?.settings?.dictation ?? {};
    const ta = this.ta; const base = ta.value; const sep = base && !/\s$/.test(base) ? ' ' : '';
    this.dictHold = hold; this.dictNotice = '';
    try {
      this.dict = await dictation.start({
        lang: st.lang || 'en-US', allowCloud: Boolean(st.allowCloud),
        onText: (fin, interim) => { ta.value = base + sep + fin + (interim ? (fin ? ' ' : '') + interim : ''); ta.dispatchEvent(new Event('input')); },
        onEnd: (fin) => {
          this.dict = null; this.#drawMic();
          ta.value = base + (fin ? sep + fin : ''); ta.focus();
          if (fin && st.autoSend && this.dictHold) { const v = ta.value; ta.value = ''; this.send(v); }
        },
        onError: (m) => this.ctx.toast(m, 'error', 6000),
        onNoSpeech: () => { const k = dictation.holdShortcut(); this.dictNotice = `No speech was heard. Click Dictate, or hold ${k}, and try again.`; },
        onState: () => this.#drawMic(),
      });
      this.#drawMic();
    } catch (e) { this.dict = null; this.#refreshDictPlan(); this.#drawMic(); this.ctx.toast(e.message, 'error', 7000); }
  }
  dictateStop() { this.dict?.stop(); }
  #clearDictNotice() { if (this.dictNotice) { this.dictNotice = ''; this.#drawMic(); } }
  /** Ask what a start would use now (on-device pack, cloud allowed or not) so the composer can say why dictation is off before it is tried. */
  #refreshDictPlan() {
    if (!dictation.supported()) return;
    const st = this.ctx.notifier?.settings?.dictation ?? {};
    dictation.plan({ lang: st.lang || 'en-US', allowCloud: Boolean(st.allowCloud) }).then((p) => { this.dictPlan = p; this.#drawMic(); }).catch(() => {});
  }
  #drawMic() {
    const b = this.el.querySelector('.mic'); if (!b) return;
    const on = Boolean(this.dict);
    const shortcut = dictation.holdShortcut();
    const off = !on && Boolean(this.dictPlan) && !this.dictPlan.engine;
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.setAttribute('aria-disabled', off ? 'true' : 'false');   // still clickable: a click says why
    b.classList.toggle('live', on);
    b.classList.toggle('unready', off);
    b.title = dictation.micTitle({ plan: this.dictPlan, shortcut });
    // The status box is a live region that is always in the page, empty when there is nothing to say (style.css keeps
    // it out of the layout without hiding it): a region that appears with its text already in it is often not
    // announced. It is rewritten only when what it says changes, so a redraw does not read the same line again.
    const box = this.el.querySelector('.dict-status'); if (!box) return;
    const state = dictation.composerState({ plan: this.dictPlan, listening: on, engine: this.dict?.engine, hold: this.dictHold, shortcut, notice: this.dictNotice });
    const said = JSON.stringify([state.text, state.level, state.settings]);
    if (box.dataset.said === said) return;
    box.dataset.said = said;
    clear(box);
    box.className = `dict-status small${state.level ? ` ${state.level}` : ''}`;
    if (!state.text) return;
    box.append(state.text);
    if (state.settings) box.append(' ', h('a', { href: '#/settings', onclick: () => this.close() }, 'Open Settings'));
  }

  // ------------------------------------------------------------ mute / pop-out
  #muteMenu(anchor) {
    const t = this.target; const host = this.hostLabel(); const tmuxSession = (this.windowTarget() ?? '').split(':')[0] || null;
    const mute = (scope, target, minutes, hostScoped = true) => this.ctx.callQuiet('notify.mute', { scope, target, ...(minutes ? { minutes } : {}), ...(hostScoped && scope !== 'host' ? { host } : {}), label: `${scope} ${target}${scope !== 'host' ? ' on ' + host : ''}` }, { host: 'local' })
      .then((r) => { this.ctx.notifier?.onSettings(r); this.ctx.toast(`Muted ${scope} ${target}${minutes ? ` for ${minutes >= 60 ? minutes / 60 + ' h' : minutes + ' min'}` : ' until unmuted'}`, 'ok'); }).catch((e) => this.ctx.toast(e.message, 'error'));
    const name = t.name ?? this.sessionIdForChat();
    const muted = (this.ctx.notifier?.meta?.activeMutes ?? this.ctx.notifier?.settings?.mutes ?? []).filter((m) => (m.scope === 'session' && (m.target === name || m.target === this.sessionIdForChat())) || (m.scope === 'host' && m.target === host) || (m.scope === 'tmux' && m.target === tmuxSession));
    openMenu(anchor, [
      ...muted.map((m) => ({ label: `Unmute ${m.scope} ${m.target}`, hint: m.until ? `until ${fmtTime(m.until)}` : 'until unmuted', run: () => this.ctx.callQuiet('notify.unmute', { id: m.id }, { host: 'local' }).then((r) => { this.ctx.notifier?.onSettings(r); this.ctx.toast('Unmuted', 'ok'); }) })),
      muted.length ? { sep: true } : null,
      name ? { label: `This session for 1 hour`, hint: name, run: () => mute('session', name, 60) } : null,
      name ? { label: 'This session until unmuted', run: () => mute('session', name) } : null,
      tmuxSession ? { label: `tmux session ${tmuxSession} for 1 hour`, run: () => mute('tmux', tmuxSession, 60) } : null,
      { label: `Host ${host} for 1 hour`, run: () => mute('host', host, 60, false) },
      { label: `Host ${host} until unmuted`, run: () => mute('host', host, null, false) },
    ], { label: 'Mute alerts' });
  }
  popOut() {
    const t = this.target; if (!t) return;
    const url = `/#/pop/${encodeURIComponent(t.kind)}/${encodeURIComponent(t.host ?? 'local')}/${encodeURIComponent(t.id)}/${encodeURIComponent(t.engine ?? '')}/${encodeURIComponent(t.name ?? '')}`;
    const w = window.open(url, `drover-pop-${t.host}-${t.id}`.replace(/[^A-Za-z0-9_-]/g, '_'), 'popup,width=760,height=900');
    if (!w) this.ctx.toast('The browser blocked the pop-out window', 'error'); else if (!this.ctx.solo) this.close();
  }

  // ------------------------------------------------------------ render
  #render() {
    const t = this.target; if (!t) return;
    if (this.ta) this.draft = this.ta.value;
    clear(this.el); this.ta = null; this.footSig = null;
    const s = t.session ?? {}; const w = t.window ?? {};
    // The session's one identity (identity.js): the board's strip when it has it, so the title here is the title there.
    const idn = identityOf(this.strip() ?? { name: t.name, id: t.id, host: t.host, cwd: s.cwd ?? w.cwd, tmux: t.tmux ?? w.target }, { frontHost: this.ctx.state.frontHost, window: true });
    const sub = [idn.secondary, shortPath(s.cwd ?? w.cwd, 60), s.sessionId ? s.sessionId.slice(0, 8) : null].filter(Boolean).join('   ');
    const appLink = appUrl(s.sessionId ?? s.threadId ?? t.sessionId ?? (t.kind === 'session' ? t.id : null), t.host, this.ctx.state.frontHost);
    const sid = s.sessionId ?? s.threadId ?? t.sessionId ?? (t.kind === 'session' ? t.id : null);
    const head = h('div', { class: 'drawer-head' },
      h('div', { class: 'title' }, t.engine ? engine(t.engine) : null, h('h2', { title: idn.tooltip }, idn.primary === 'session' ? (t.name ?? t.id) : idn.primary), s.startedAt ? h('span', { class: 'muted small' }, 'since ', ago(s.startedAt)) : null),
      h('div', { class: 'actions' },
        sid ? copyButton(sid, 'Copy id', { title: `Copy the session id ${sid}` }) : null,
        appLink && t.engine !== 'openclaw' ? h('a', { class: 'btn sm quiet', href: appLink, title: 'Open this session in the Drover app (drover:// link)' }, 'Open in app') : null,
        btn('Mute', (e) => this.#muteMenu(e.currentTarget), { cls: 'sm quiet', title: 'Mute alerts from this session, its tmux session or its host' }),
        !this.ctx.solo ? btn('Pop out', () => this.popOut(), { cls: 'sm quiet', title: 'Open this drawer in its own window (p)' }) : null,
        btn('Pin', () => this.#call('events.append', { event: { type: 'pin', target: this.sessionIdForChat() ?? t.id } }).then(() => this.ctx.toast('Pinned', 'ok')), { cls: 'sm quiet' }),
        btn(this.ctx.solo ? 'Close window' : 'Close', () => this.close(), { cls: 'sm quiet', key: 'esc' })),
      // The live status line: a glyph (a shape per state, never colour alone) and what it is doing now.
      h('div', { class: 'status-line', role: 'status', 'aria-live': 'polite' }, h('span', { class: 'mark' })),
      h('div', { class: 'sub' }, sub));
    const win = this.windowTarget();
    const tabs = h('div', { class: 'drawer-tabs', role: 'tablist' },
      ...TABS.filter(([id]) => id !== 'term' || win).map(([id, label]) => h('button', { class: 'tab', type: 'button', role: 'tab', 'aria-selected': this.tab === id ? 'true' : 'false', 'aria-current': this.tab === id ? 'page' : null, onclick: () => this.#switchTab(id) }, label)));
    const body = h('div', { class: 'drawer-body' });
    const foot = h('div', { class: 'drawer-foot' });
    this.card.el.remove();
    this.el.append(head, tabs, body, foot);
    this.#paintStatus();
    this.#renderFoot();
  }
  /** The head's status mark, from the session record, the strip or the screen. */
  #statusSource() {
    const strip = this.strip();
    return strip?.statusStale || strip?.statusReconciled ? strip : this.target.session ?? this.target.window?.agent;
  }
  #statusNote() { return statusNote(this.#statusSource()); }
  /** The status line: the live activity (glyph and activityText, ticking while it works) or, on a daemon without it, the old status label. */
  #paintStatus() {
    const m = this.el.querySelector('.drawer-head .mark'); if (!m || !this.target) return;
    const state = this.stateNow();
    const a = this.currentActivity();
    const text = a ? (activityText(this.#row(), Date.now(), { width: 140 }) || STATE_WORDS[state]) : this.statusLabel();
    const sig = `${state}|${text}|${a ? '' : this.#statusNote()?.textContent ?? ''}`;
    if (m.dataset.sig !== sig) {
      m.dataset.sig = sig;
      clear(m);
      if (text || state !== 'unknown') {
        m.className = `mark state-${STATE_TOKEN[state] ?? 'muted'}`;
        append(m, [h('span', { class: `glyph state-${STATE_TOKEN[state] ?? 'muted'}${state === 'working' ? ' pulse' : ''}`, 'aria-hidden': 'true' }, glyphOf(state)), h('span', { class: 'sr-only' }, `${STATE_WORDS[state] ?? state}: `), h('span', { class: 'status-text' }, text ?? STATE_WORDS[state]), a ? null : this.#statusNote()]);
      }
    }
    if (this.stopBtn) this.stopBtn.hidden = state !== 'working';
  }
  /**
   * The foot follows the tab and what the session waits on: in Chat the request card in place of the composer (or the
   * composer, with a text question's card above it); in Terminal the keys and the paste box; nothing in Info. It is
   * built again only when that choice changes, so a draft being typed is never rebuilt under the owner.
   */
  #renderFoot() {
    const foot = this.el.querySelector('.drawer-foot'); if (!foot || !this.target) return;
    const m = this.card.model;
    const panel = this.tab === 'chat' && m && m.mode !== 'reply' && !this.answering;
    const sig = this.tab === 'term' ? `term|${this.termLive ? 1 : 0}|${m ? 1 : 0}|${this.pasteRefused ? 1 : 0}` : this.tab === 'info' ? 'info' : panel ? `panel|${m.mode}` : `composer|${m?.mode ?? ''}|${this.answering?.id ?? ''}|${this.refusal ? 1 : 0}`;
    if (sig === this.footSig && foot.firstChild) return;
    this.footSig = sig;
    if (this.ta) this.draft = this.ta.value;
    foot.hidden = this.tab === 'info';
    if (this.tab === 'term') { this.ta = null; this.#renderTermFoot(foot); return; }
    if (this.tab === 'info') { this.ta = null; clear(foot); return; }
    if (panel) { this.ta = null; clear(foot); foot.append(this.card.el); return; }
    this.#renderComposer({ keep: this.draft });
  }
  /** The Terminal tab's foot: a note when a request is up, the keys that move the pane along, and a paste box. */
  #renderTermFoot(foot) {
    clear(foot);
    const win = this.windowTarget();
    if (!win) { foot.append(h('div', { class: 'muted small' }, 'No pane: a headless session has none.')); return; }
    const m = this.card.model;
    if (m) foot.append(h('div', { class: 'term-ask' }, h('span', { class: 'glyph state-attention', 'aria-hidden': 'true' }, glyphOf('needs-you')), h('span', { class: 'trunc' }, m.mode === 'request' ? (m.kind === 'question' ? `Asks: ${m.questions[0]?.question ?? m.summary}` : `Asks to run ${m.tool ?? 'a tool'}${m.summary ? `: ${m.summary}` : ''}`) : `Waits on you: ${m.question ?? 'a dialog is open'}`), btn('Answer in Chat', () => this.#switchTab('chat'), { cls: 'sm' })));
    if (this.termLive) { foot.append(h('div', { class: 'muted small' }, 'Keys go straight to the pane in the terminal above.')); return; }
    const keys = h('div', { class: 'keys', role: 'group', 'aria-label': 'Keys into the pane' }, h('span', { class: 'keys-label' }, 'keys'), ...KEYS.map(([k, label]) => btn(label, () => this.keys(k), { cls: 'sm', title: `Press ${k} in the pane` })));
    const box = h('textarea', { rows: 1, class: 'paste-box', placeholder: `Type into ${win} as it is (Enter sends)`, 'aria-label': 'Text to paste into the pane' });
    const enter = h('input', { type: 'checkbox', checked: true });
    const go = async (force = false) => { const v = force ? this.pasteRefused?.text ?? box.value : box.value; if (!v) return; if (await this.paste(v, { enter: enter.checked, force })) { box.value = ''; } };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); } });
    if (this.pasteRefused?.text) box.value = this.pasteRefused.text;
    foot.append(h('div', { class: 'term-foot' }, keys,
      h('div', { class: 'paste-row' }, box, h('label', { class: 'check small' }, enter, 'press Enter'), btn('Paste', () => go(), { cls: 'sm' }),
        this.pasteRefused ? btn('Paste anyway', () => go(true), { cls: 'sm danger', title: `Refused: ${this.pasteRefused.reason}. Type it into the pane anyway.` }) : null),
      this.pasteRefused ? h('div', { class: 'ac-reason small', role: 'status' }, `Not pasted: ${this.pasteRefused.reason}.`) : null));
  }
  /** The Dictate button's state follows Settings and the window: a pack installed or cloud allowed elsewhere while this stays open. */
  #watchDictPlan() {
    if (this.watchingDict || !dictation.supported() || !this.ctx.notifier?.on) return;
    this.watchingDict = true;
    const again = () => { if (this.alive && this.ta && !this.dict) this.#refreshDictPlan(); };
    this.ctx.notifier.on((kind) => { if (kind === 'settings') again(); });
    window.addEventListener('focus', again);
  }
  /** The one composer: whatever is typed goes to the session with sessions.message (or answers the question being answered in words). */
  #renderComposer({ keep } = {}) {
    const foot = this.el.querySelector('.drawer-foot'); if (!foot) return;
    this.#watchDictPlan();
    const prior = keep ?? this.ta?.value ?? this.draft ?? '';
    clear(foot);
    const t = this.target; const id = this.sendId();
    if (!id) { this.ta = null; foot.append(h('div', { class: 'muted small' }, 'Nothing to send to.')); return; }
    const m = this.card.model;
    // A question asked in text (the agent stopped and asked): its card above the composer, which answers it.
    if (m?.mode === 'reply') foot.append(this.card.el);
    const ans = this.answering;
    // A keyboard shortcut means nothing on a touch screen or a phone-width window, where the placeholder
    // has no room for more words: there the Dictate button is the way in.
    const talkHint = dictation.supported() && !globalThis.matchMedia?.('(pointer: coarse), (max-width: 760px)').matches ? ` Hold ${dictation.holdShortcut()} to dictate.` : '';
    const ta = h('textarea', { placeholder: (ans ? `Your answer to: ${ans.question}` : `Message ${t.name ?? 'this session'}. Enter sends, Shift+Enter for a new line, ↑ for history. Paste or drop files to attach.`) + talkHint, rows: 2, 'aria-label': ans ? 'Your answer' : 'Message' });
    ta.value = prior;
    this.ta = ta;
    // "No speech was heard" is about the last try: typing something is the owner moving on from it.
    ta.addEventListener('input', () => this.#clearDictNotice());
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); const v = ta.value; ta.value = ''; this.send(v); }
      else if (e.key === 'ArrowUp' && !ta.value) { this.histIdx = Math.min(this.history.length - 1, this.histIdx + 1); ta.value = this.history[this.histIdx] ?? ''; }
      else if (e.key === 'ArrowDown' && this.histIdx >= 0) { this.histIdx = Math.max(-1, this.histIdx - 1); ta.value = this.history[this.histIdx] ?? ''; }
      else if (e.key === 'Escape') { if (this.answering) { this.answering = null; this.footSig = null; this.#paintCard(); } else ta.blur(); }
    });
    // Files: paste (screenshots arrive as files) and drag and drop.
    ta.addEventListener('paste', (e) => { const files = [...(e.clipboardData?.files ?? [])]; if (files.length) { e.preventDefault(); this.attach(files); } });
    const composer = h('div', { class: `composer${ans ? ' answering' : ''}` });
    composer.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); composer.classList.add('dropping'); } });
    composer.addEventListener('dragleave', (e) => { if (!composer.contains(e.relatedTarget)) composer.classList.remove('dropping'); });
    composer.addEventListener('drop', (e) => { composer.classList.remove('dropping'); const files = [...(e.dataTransfer?.files ?? [])]; if (files.length) { e.preventDefault(); this.attach(files); } });
    const picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { if (picker.files?.length) this.attach(picker.files); picker.value = ''; } });
    if (ans) composer.append(h('div', { class: 'answering-head' }, h('span', { class: 'glyph state-attention', 'aria-hidden': 'true' }, glyphOf('needs-you')), h('span', { class: 'trunc' }, `Answering: ${ans.question}`), btn('Back to the options', () => { this.answering = null; this.footSig = null; this.#paintCard(); }, { cls: 'sm quiet' })));
    if (this.refusal && !ans) composer.append(h('div', { class: 'ac-reason refusal', role: 'status' }, `Not sent: ${this.refusal.reason}.`, btn('Send anyway', () => { const v = this.refusal?.text ?? ta.value; this.refusal = null; ta.value = ''; this.send(v, { force: true }); }, { cls: 'sm danger', title: 'Deliver it anyway (force)' })));
    const bar = h('div', { class: 'bar' });
    // Stop: shown while the session works (#paintStatus keeps it in step with the live state).
    this.stopBtn = btn('Stop', () => this.stop(), { cls: 'sm danger stop', title: 'Stop the running turn (as Esc in the terminal)' });
    this.stopBtn.hidden = this.stateNow() !== 'working' || Boolean(ans);
    bar.append(this.stopBtn, h('span', { class: 'spacer' }));
    if (!ans) for (const n of NUDGES) bar.append(btn(n, () => this.send(n), { cls: 'sm quiet', title: `send "${n}"` }));
    bar.append(btn('Attach', () => picker.click(), { cls: 'sm quiet', title: 'Attach files (or paste / drop them into the box)' }));
    if (dictation.supported()) {
      const mic = btn('Dictate', () => { if (this.dict) this.dictateStop(); else this.dictateStart(); }, { cls: 'sm quiet mic', title: dictation.micTitle({ plan: this.dictPlan, shortcut: dictation.holdShortcut() }) });
      mic.setAttribute('aria-pressed', 'false');
      mic.setAttribute('aria-keyshortcuts', 'Alt+Space');
      mic.setAttribute('aria-describedby', 'dict-status');
      bar.append(mic);
    }
    bar.append(btn(ans ? 'Answer' : 'Send', () => { const v = ta.value; ta.value = ''; this.send(v); }, { cls: 'sm primary' }));
    composer.append(h('div', { class: 'attachments', hidden: true, 'aria-label': 'Attachments' }), ta, bar);
    if (dictation.supported()) composer.append(h('div', { class: 'dict-status small', id: 'dict-status', role: 'status', 'aria-live': 'polite' }));
    composer.append(picker);
    foot.append(composer);
    this.#renderChips(); this.#drawMic(); this.#refreshDictPlan();
  }

  // ------------------------------------------------------------ live updates
  /** After a dropped stream: read the whole conversation again (events may be missing), and the live state. */
  resync() { if (!this.target) return; if (this.tab === 'chat') this.#loadChat(this.el.querySelector('.drawer-body')); this.#refreshSoon(0); }
  /** Is an `activity` event ({ host, id, activity }, host named as the daemon names it) about this session? */
  isMine(data) {
    if (!this.target || !data?.id) return false;
    const host = !data.host || data.host === this.ctx.state.frontHost ? 'local' : data.host;
    return host === (this.target.host ?? 'local') && [this.sessionIdForChat(), this.windowTarget(), this.target.id].filter(Boolean).includes(data.id);
  }
  sse(type, data) {
    if (!this.target) return;
    if (type === 'activity') {
      if (!this.isMine(data) || !data.activity) return;
      this.activity = data.activity;
      if (data.activity.request?.id && this.answering && this.answering.id !== data.activity.request.id) this.answering = null;
      this.#paintStatus(); this.#paintCard(); this.#updateChat();
      return;
    }
    if (type === 'turn' && data?.id && data.id !== 'manager' && data.id === this.sessionIdForChat() && (this.target.host ?? 'local') === 'local') {
      this.lastTurnAt = Date.now(); this.pushed = true;
      if (this.tab !== 'chat' || !data.turn) return;
      this.turns = mergeTurns(this.turns, [data.turn]);
      this.#updateChat();
      return;
    }
    if (type === 'board' || type === 'fleet' || (type === 'snapshot' && this.target.host === 'local')) {
      const s = this.strip();
      // The head's mark and the working line follow the board; a board that now says "waiting" reads the pane.
      const sess = type === 'snapshot' ? data?.sessions?.find((x) => x.id === this.sessionIdForChat() || x.sessionId === this.sessionIdForChat()) : null;
      if (sess && this.target.session) Object.assign(this.target.session, { status: sess.status, statusStale: sess.statusStale, statusReconciled: sess.statusReconciled });
      this.#paintStatus();
      const sig = s ? `${s.lane}|${s.hash ?? ''}|${s.screen ?? ''}|${s.activity?.state ?? ''}|${s.activity?.request?.id ?? ''}` : '';
      if (sig !== this.stripSig) { this.stripSig = sig; if (!this.knowsWhatItWaitsOn() && (s?.lane === 'wait' || this.card.model)) this.#readDialogSoon(300); else this.#paintCard(); }
      if (this.tab === 'chat') this.#updateChat();
    }
  }
}

/** Draw a pane's capture into a <pre>: SGR colours kept as styled spans (ansi.js parses; nothing raw reaches the DOM). */
export function drawAnsi(pre, text, escapes = true) {
  if (!escapes) { pre.textContent = String(text ?? ''); return; }
  const lines = parseAnsi(text);
  clear(pre);
  lines.forEach((line, i) => {
    for (const r of line) {
      const fg = r.reverse ? r.bg ?? 'var(--term-bg)' : r.fg; const bg = r.reverse ? r.fg ?? 'var(--term-fg)' : r.bg;
      if (!fg && !bg && !r.bold && !r.dim && !r.italic && !r.underline) { pre.append(document.createTextNode(r.text)); continue; }
      const style = {};
      if (fg) style.color = fg;
      if (bg) style.background = bg;
      if (r.bold) style.fontWeight = '600';
      if (r.dim) style.opacity = '.62';
      if (r.italic) style.fontStyle = 'italic';
      if (r.underline) style.textDecoration = 'underline';
      pre.append(h('span', { style }, r.text));
    }
    if (i < lines.length - 1) pre.append(document.createTextNode('\n'));
  });
}
function shq(s) { return /^[A-Za-z0-9_./~:@%+=-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`; }
export function fmtBytes(n) { if (n == null) return ''; if (n < 1024) return `${n} B`; if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`; return `${(n / 1024 / 1024).toFixed(1)} MB`; }
function extFor(mime) { return { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf', 'text/plain': '.txt' }[mime] ?? ''; }

/** A transcript as Markdown (all turns as a chat shows them, or the last N assistant replies). */
export function transcriptMarkdown(target, turns, { last, host } = {}) {
  if (last) {
    const pick = turns.filter((t) => t.role === 'assistant' && t.text?.trim()).slice(-last);
    return last === 1 ? pick[0]?.text ?? '' : pick.map((t) => t.text).join('\n\n---\n\n');
  }
  const head = `# ${target?.name ?? 'session'}\n\n${[host ? `host: ${host}` : null, target?.session?.cwd ? `cwd: ${target.session.cwd}` : null, target?.session?.sessionId ? `session: ${target.session.sessionId}` : null].filter(Boolean).join('  \n')}\n\n`;
  const when = (t) => (t?.ts ? ` (${new Date(t.ts).toLocaleString()})` : '');
  return head + chatItems(turns).map((it) => {
    if (it.kind === 'tools') return `*${it.line}*${it.errors ? ` (${it.errors} failed)` : ''}\n\n${it.calls.map((c) => `- ${c.name}${c.summary ? `: \`${c.summary.replace(/`/g, "'")}\`` : ''}${c.result?.isError ? ' (error)' : ''}`).join('\n')}\n`;
    if (it.kind === 'user') return `### ${it.label}${when(it.turn)}\n\n${it.text}\n`;
    if (it.kind === 'assistant') return `### ${['codex', 'hermes', 'antigravity'].includes(target?.engine) ? target.engine : 'assistant'}${when(it.turn)}\n\n${it.text}\n`;
    return `> ${String(it.text).split('\n').join('\n> ')}\n`;
  }).join('\n');
}
