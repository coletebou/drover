// The details drawer: one agent (ui/agents.js), whether a view knew it as a session or as a tmux window. One place to
// read it, see its terminal, talk to it, answer its dialog, press keys, pin it, note it. Opened by Lanes, List,
// Windows, Wall, the palette and notifications. Tabs: Chat (its transcript, when it has one), Terminal (its pane, when it
// has one: an agent with no transcript opens there), Info. Its head shows the agent's one state (glyph and word).
// target = { kind: 'session'|'window', id, host, name?, tmux?, engine?, session?, window?, tab?, focusComposer? }
//
// One composer, one send (send-message.js sendToAgent, the daemon's agents.send): the daemon picks the channel (its
// inbox, else its terminal) and types a slash command into the terminal. A dialog on screen: a message to an agent with
// an inbox waits there (the receipt says it is read after the question is answered, and the ask shows on the answer
// card so it can be answered); what would be typed over the dialog is refused: the ask shows on the card, the text stays
// in the box, and explicit actions resend it anyway (queue it through the inbox, or type it into the terminal). A send
// that went through leaves a one-line receipt under the box.
//
// Chat follows the shared rendering rule (chat-model.js, chat.js): tool calls grouped with their results,
// Markdown replies, one copy of every turn (a local echo gives way to the server's), a working line while the
// session works. Live turns arrive as `turn` events; the transcript is read again only as a fallback (every 3 s
// for a session no event covers, every 15 s for a followed one). When the session shows a dialog, an answer
// card sits above the composer in Chat and Terminal, and the composer's key row is that dialog's keys. One click on
// an option presses it; the card then follows the screen (the next question, a review screen, or nothing).
//
// The composer takes pasted or dropped files (uploaded to the session's host,
// the message names their absolute paths), push-to-talk dictation (on-device
// recognition when Chrome has it; cloud only when allowed in Settings), and the
// usual history / nudges / keys. The head has copy, pop-out, mute and share. Attach opens a ttyd attached to the
// window (terminals.open) in the drawer's own Attached tab when the window is on this machine (ttyd binds loopback),
// else in a tab of its own.
import { h, clear, btn, engine, statusNote, ago, kv, fmtTime, shortPath, loading, empty, seg, plural, stateMark } from './dom.js';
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
import { answerModel, requestModel, readScreen, screenHash } from './answer-model.js';
import { owner } from './owner.js';
import { sendToAgent, receiptFor, refusalView, toastSendError } from './send-message.js';
import { channelsFor, slashCommand, literalSlash, stateLabel } from './agents.js';
import { drawerState, refusalAnswerModel, screenAgentState } from './agent-view.js';
import { identityOf } from './identity.js';
import { appUrl } from './focus.js';

// Outside a dialog the key row is the keys that move a session along; a dialog brings its own (answer card).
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
/** Old tab ids a caller may still pass (a notification opens 'screen'): the Terminal tab was Screen, Attached was Terminal. */
const TAB_ALIASES = { screen: 'terminal', term: 'attached' };

export class Drawer {
  constructor(el, stage, ctx) {
    this.el = el; this.stage = stage; this.ctx = ctx; this.target = null; this.tab = 'chat';
    this.turns = []; this.offset = 0; this.alive = false; this.timers = []; this.seq = 0;
    this.history = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); this.histIdx = -1;
    this.attachments = []; this.dict = null;
    this.showMeta = localStorage.getItem(META_KEY) === '1';
    // following: the session id /api/follow was asked for (undone on close); pushed: its turn events are arriving.
    this.chat = null; this.following = null; this.pushed = false; this.lastTurnAt = 0; this.lastReadAt = 0; this.screenRead = null; this.pressedAt = 0; this.pressedHash = null;
    this.card = answerCard({
      call: (op, args, opts) => this.ctx.callQuiet(op, args, opts), toast: (m, k, ms) => this.ctx.toast(m, k, ms),
      approve: (id, n, opts) => this.ctx.answerApproval(id, n, opts),
      // After a press the card follows the screen: nothing until the pane shows what comes next.
      // A refused send stood behind the dialog just answered: its text is still in the box, Send delivers it now.
      onDone: (_r, m) => { this.pressedAt = Date.now(); this.pressedHash = m?.hash ?? null; this.answeredRequest = m?.mode === 'request' ? m.id : null; this.screenRead = null; if (this.refusal) { this.refusal = null; this.#renderComposer(); } this.#readDialogSoon(250); if (this.tab === 'terminal') setTimeout(() => this.#poll(), 400); },
      // A request card refused (answered in the pane, gone, held): the board says what the agent waits on now.
      onRefresh: (_r, m) => { if (m?.mode === 'request') { this.refusal = null; this.ctx.refreshBoard?.()?.then?.(() => this.#paintCard(), () => {}); return; } this.#readDialogSoon(0); },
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

  async open(target) {
    if (!target) return;
    const same = this.target && this.target.kind === target.kind && this.target.id === target.id && (this.target.host ?? 'local') === (target.host ?? 'local');
    const tab = TAB_ALIASES[target.tab] ?? target.tab;
    this.#stopTimers();
    if (this.following && !same) { this.ctx.follow(this.following, false).catch(() => {}); this.following = null; }
    if (!same) { this.ctx.reader?.stop('drawer:'); this.dict?.abort(); this.dict = null; this.attachments = []; this.refusal = null; this.receipt = null; this.pushed = false; this.pressedHash = null; this.answeredRequest = null; this.term = null; }
    this.target = { host: this.ctx.host(), ...target };
    this.alive = true;
    if (!same) {
      this.turns = []; this.offset = 0; this.chat = null; this.lastTurnAt = 0; this.lastReadAt = 0; this.screenRead = null; this.card.set(null); this.loaded = false;
      // An agent with no transcript (a window with no session) opens on its terminal.
      this.tab = tab ?? (target.kind === 'window' && !target.session && !target.sessionId ? 'terminal' : 'chat');
      this.#markSeen();
    } else if (tab) this.tab = tab;
    this.stage.classList.add('drawer-open');
    requestAnimationFrame(() => this.#placeResizer());
    this.#render();
    if (target.focusComposer) setTimeout(() => this.focusComposer(), 50);
    await this.#load();
    document.dispatchEvent(new CustomEvent('drover:drawer', { detail: this.target }));
  }
  close() {
    if (!this.target) return;
    if (this.ctx.solo) { window.close(); return; }
    if (this.following) this.ctx.follow(this.following, false).catch(() => {});
    this.ctx.reader?.stop('drawer:'); this.readBtn?.dispose(); this.readBtn = null; this.dict?.abort(); this.dict = null;
    this.#stopTimers(); this.alive = false; this.target = null; this.following = null; this.pushed = false; this.chat = null; this.card.set(null);
    this.stage.classList.remove('drawer-open'); clear(this.el); this.#placeResizer();
    document.dispatchEvent(new CustomEvent('drover:drawer', { detail: null }));
  }
  focusComposer() { this.ta?.focus(); }
  /**
   * The owner looked at this agent: a finished turn stops showing as done (agents.seen), once per opening. A daemon
   * from before the op, or one that cannot find the agent, changes nothing worth telling.
   */
  #markSeen() {
    const t = this.target; const id = t.kind === 'session' ? t.id : (t.sessionId ?? t.id);
    if (!id) return;
    try { Promise.resolve(this.ctx.callQuiet('agents.seen', { id }, { host: t.host })).catch(() => {}); } catch { /* the same */ }
  }
  #stopTimers() { for (const t of this.timers) clearInterval(t); this.timers = []; clearTimeout(this.dialogTimer); }
  #startPoll() { this.#stopTimers(); this.timers.push(setInterval(() => { if (this.alive) this.#poll(); }, this.tab === 'terminal' ? 2000 : POLL_TICK_MS)); }
  #call(op, args) { return this.ctx.call(op, { ...args }, { host: this.target.host }); }
  #quiet(op, args) { return this.ctx.callQuiet(op, { ...args }, { host: this.target.host }); }

  // ------------------------------------------------------------ data
  async #load() {
    const t = this.target;
    try {
      if (t.kind === 'session') {
        const s = await this.#quiet('sessions.get', { id: t.id });
        if (!this.alive) return;
        if (s) Object.assign(t, { session: s, engine: s.engine ?? t.engine, name: s.name ?? t.name, tmux: s.tmux ?? t.tmux, status: s.status, cwd: s.cwd });
      } else if (t.kind === 'window') {
        const wins = await this.#quiet('tmux.windows', { classify: false });
        if (!this.alive) return;
        const w = wins.find((x) => isWindow(x, t.id));
        if (w) { t.window = w; t.name = t.name ?? w.name; t.tmux = w.target; if (w.agent?.sessionId && !t.session) { t.engine = w.agent.engine; t.sessionId = w.agent.sessionId; } }
      }
    } catch { /* header shows what we have */ }
    if (!this.alive) return;
    this.loaded = true;
    this.#render();
    this.#loadTab();
    this.#startPoll();
    this.#readDialogSoon(0);
  }
  sessionIdForChat() { const t = this.target; return t.kind === 'session' ? t.id : (t.sessionId ?? t.session?.sessionId ?? null); }
  windowTarget() { const t = this.target; return t.kind === 'window' ? t.id : tmuxWindowTarget(t.tmux); }
  hostLabel() { const host = this.target?.host ?? 'local'; return host === 'local' ? (this.ctx.state.frontHost ?? 'local') : host; }
  /** The board's strip for this target (lane, status, dialog, hash, keys), when the board has one. */
  strip() { return this.target ? this.ctx.stripFor?.(this.target) ?? null : null; }
  /**
   * The agent's one state (agents.js), as every surface says it: the board's strip when the board has this agent (it
   * is the freshest), else this drawer's own reading of its session, window and pane. null while nothing is known.
   */
  agentState() {
    const s = this.strip(); const t = this.target ?? {};
    const r = this.screenRead;
    const state = drawerState({ strip: s, session: t.session ?? null, window: t.window ?? null, screen: r?.dialog ? 'dialog' : this.screenState, now: Date.now() });
    // Just answered here, and this drawer's own read shows no dialog any more: the board's "needs you" is behind.
    if (state === 'blocked' && s && Date.now() - this.pressedAt < BOARD_LAG_MS && r && r.at >= this.pressedAt && !r.dialog) return 'idle';
    return state;
  }
  /** The head's state word (the Info tab and tests read it). */
  statusLabel() { const st = this.agentState(); return st ? stateLabel(st) : null; }
  isWorking() { return this.agentState() === 'working'; }
  /** How a message reaches this agent: the board's word when it has one, else what its engine and pane allow. */
  channels() {
    const s = this.strip(); if (Array.isArray(s?.channels)) return s.channels;
    const t = this.target ?? {}; const sess = t.session ?? {};
    return channelsFor({ engine: t.engine, kind: this.sessionIdForChat() ? 'session' : 'window', headless: sess.headless === true || sess.kind === 'headless', tmux: this.windowTarget(), inbox: !(t.engine === 'claude' && (sess.socket === null || sess.socket === '')) });
  }

  async #loadTab() {
    const body = this.el.querySelector('.drawer-body'); if (!body) return;
    if (this.tab === 'chat') await this.#loadChat(body);
    else if (this.tab === 'terminal') await this.#loadScreen(body);
    else if (this.tab === 'attached') this.#renderTerm(body);
    else this.#renderInfo(body);
  }
  async #poll() {
    if (this.tab === 'chat') {
      // While a dialog is (or may be) up, or just after a press (the next question may follow), the card's reading
      // stays a few seconds fresh.
      if ((this.card.model || this.strip()?.lane === 'wait' || Date.now() - this.pressedAt < BOARD_LAG_MS) && Date.now() - (this.screenRead?.at ?? 0) > 4000) this.#readDialogSoon(0);
      // Live turns come as events; read only when none covers this session, or now and then as a safety net.
      const every = this.pushed ? FOLLOWED_POLL_MS : POLL_TICK_MS;
      if (Date.now() - Math.max(this.lastTurnAt, this.lastReadAt) < every - 250) return;
      await this.#loadChat(this.el.querySelector('.drawer-body'), { incremental: true });
    } else if (this.tab === 'terminal') await this.#loadScreen(this.el.querySelector('.drawer-body'), { quiet: true });
  }
  async #loadChat(body, { incremental = false } = {}) {
    const sid = this.sessionIdForChat();
    if (!body) return;
    if (!sid) { clear(body); body.append(empty('No agent session in this window', 'Use the Terminal tab to read its pane; the box below types into it.')); return; }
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
    this.readBtn = this.ctx.reader ? readButton({ ctx: this.ctx, key: () => `drawer:${this.sessionIdForChat()}`, text: () => lastReplyText(this.turns), hasText: () => Boolean(lastReplyText(this.turns)) }) : null;
    const bar = h('div', { class: 'toolbar chat-tools' },
      h('span', { class: 'muted small chat-count' }), h('span', { class: 'spacer' }),
      h('label', { class: 'check small', title: 'Show the turns Claude Code adds for itself: hook output, reminders, queue operations' }, h('input', { type: 'checkbox', checked: this.showMeta ? true : null, onchange: (e) => { this.showMeta = e.target.checked; localStorage.setItem(META_KEY, this.showMeta ? '1' : '0'); this.#updateChat(); } }), 'system turns'),
      this.readBtn?.el ?? null,
      copyButton(() => transcriptMarkdown(this.target, this.turns, { last: 1 }), 'Copy last reply', { title: 'Copy the last assistant reply' }),
      copyButton(() => transcriptMarkdown(this.target, this.turns), 'Copy all', { title: 'Copy the transcript as Markdown' }),
      btn('Save', (e) => openMenu(e.currentTarget, [
        { label: 'Markdown (.md)', run: () => this.#export('md') },
        { label: 'JSON (.json)', run: () => this.#export('json') },
      ], { label: 'Save transcript' }), { cls: 'sm quiet', title: 'Save the transcript to a file on this computer' }),
      canShare({ text: 'x' }) ? btn('Share', () => share({ title: this.target.name ?? 'Drover session', text: transcriptMarkdown(this.target, this.turns, { last: 3 }) }).catch((e) => this.ctx.toast(e.message, 'error')), { cls: 'sm quiet', title: 'Share the last turns' }) : null);
    body.append(bar);
    // The last Notification-hook question for this session, when recent.
    const n = this.ctx.state.notifies?.[sid];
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
    if (!this.chat || !body) return;
    const t0 = performance.now();
    const keep = stick ?? atBottom(body);
    const items = chatItems(this.turns.slice(-400), { showMeta: this.showMeta });
    const built = this.chat.update(items, { working: this.isWorking(), workingText: 'working', empty: empty('No turns yet') });
    const c = body.querySelector('.chat-count'); if (c) c.textContent = `${plural(items.length, 'item')}, ${plural(this.turns.length, 'turn')}`;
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
  async #loadScreen(body, { quiet = false } = {}) {
    const target = this.windowTarget();
    if (!body) return;
    if (!target) { clear(body); body.append(empty('No tmux window for this session', 'Headless sessions have no pane.')); return; }
    const at = Date.now();
    try {
      const r = await this.#quiet('tmux.capture', { target, lines: this.screenLines ?? 200 });
      if (!this.alive || this.tab !== 'terminal' || this.windowTarget() !== target) return;
      let pre = body.querySelector('.screen');
      const atEnd = !pre || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
      if (!pre) {
        clear(body);
        const head = h('div', { class: 'toolbar' },
          h('span', { id: 'scr-state' }, this.#screenMark(r.screen)),
          h('span', { class: 'spacer' }),
          copyButton(() => body.querySelector('.screen')?.textContent ?? '', 'Copy pane', { title: 'Copy the captured pane text' }),
          seg([[100, '100'], [200, '200'], [600, '600'], [2000, '2000']], this.screenLines ?? 200, (v) => { this.screenLines = v; this.#loadScreen(body); }),
          h('span', { class: 'muted small', id: 'scr-ts' }, fmtTime(Date.now())));
        pre = h('pre', { class: 'screen tall' });
        body.append(head, pre);
      }
      // A capture repeats every 2 s: the pane text is swapped only when it changed, so selection and scroll stay put.
      if (pre.textContent !== r.text) pre.textContent = r.text;
      const st = body.querySelector('#scr-state'); if (st) { clear(st); st.append(this.#screenMark(r.screen)); }
      const ts = body.querySelector('#scr-ts'); if (ts) ts.textContent = fmtTime(Date.now());
      this.screenState = r.screen?.state;
      if (atEnd) pre.scrollTop = pre.scrollHeight;
      this.#takeScreen(r.text, at);
    } catch (e) { if (!quiet) { clear(body); body.append(empty('Could not capture the pane', e.message)); } }
  }

  /** What the captured pane says of the agent, in the one vocabulary, with the classifier's reason after it. */
  #screenMark(screen) {
    return stateMark(screenAgentState(screen?.state), { note: h('span', { class: 'muted small' }, ` · its screen${screen?.reason ? `: ${screen.reason}` : ''}`), why: 'what its pane shows now' });
  }

  // ------------------------------------------------------------ the answer card
  /** A screen read (the Terminal tab, or a read for the card): the freshest word on what the dialog is. */
  async #takeScreen(text, startedAt = Date.now()) {
    if (startedAt < this.pressedAt) return;   // read before the last press landed: it shows the dialog that was answered
    const d = readScreen(text);
    const hash = d ? await screenHash(text) : null;
    if (!this.alive) return;
    // The pane has not moved since the press yet: that is the dialog just answered, not one to answer again. Read
    // again shortly; after a few seconds an unchanged screen is shown (the key may not have registered).
    // A request answered here by its id: its dialog closes a moment later, so a dialog read in that moment is the one answered.
    const justAnswered = d && Date.now() - this.pressedAt < AFTER_PRESS_MS && ((hash && hash === this.pressedHash) || this.answeredRequest);
    if (justAnswered) { if (this.tab !== 'terminal') this.#readDialogSoon(350); return; }
    this.screenRead = { at: Date.now(), dialog: d, hash, text };
    this.#paintCard();
    this.#paintStatus();
  }
  /** Read the pane once for the card (the Chat tab has no capture of its own); a burst of triggers reads once. */
  #readDialogSoon(ms = 500) {
    clearTimeout(this.dialogTimer);
    const win = this.windowTarget();
    // A request its hook holds says what it asks: its card shows now, with no read of the pane.
    if (!win || this.tab === 'terminal' || (this.target && this.#waitsOnRequest(this.strip()))) { this.#paintCard(); return; }
    this.dialogTimer = setTimeout(async () => {
      const at = Date.now();
      try { const r = await this.#quiet('tmux.capture', { target: win, lines: 60 }); if (this.alive && this.windowTarget() === win) { this.screenState = r.screen?.state ?? this.screenState; await this.#takeScreen(r.text, at); } }
      catch { this.#paintCard(); }
    }, ms);
  }
  /**
   * The request its hook holds, as a request card: the board's strip when it has this agent (pushed within a second of
   * any change), else the session as this drawer read it. A request answered here is not shown again while the board
   * catches up. null when it waits on no request: the screen and the keys decide, as before.
   */
  #requestCard(s) {
    const t = this.target;
    const src = s ? (s.lane === 'wait' ? s : null) : (t.session?.request ? { ...t.session, id: this.sessionIdForChat() ?? t.id } : null);
    const m = src ? requestModel({ ...src, host: t.host ?? 'local', sessionId: src.sessionId ?? this.sessionIdForChat() ?? t.id }) : null;
    if (m && m.id === this.answeredRequest && Date.now() - this.pressedAt < BOARD_LAG_MS) return null;
    return m;
  }
  /** Whether the agent waits on a request its hook holds (the board's strip, else the session as read here). */
  #waitsOnRequest(s) { return Boolean(s ? s.lane === 'wait' && requestModel(s) : this.target?.session?.request); }
  /** The card from the freshest reading: this drawer's own screen read when recent, else the board's strip. */
  #model() {
    const t = this.target; if (!t) return null;
    const s = this.strip();
    // A request its hook holds is answered by its id: its card, never a screen read's keys for the same dialog.
    // One just answered here shows nothing while the board catches up (not its keys, not its card again).
    const req = this.#requestCard(s);
    if (req || this.#waitsOnRequest(s)) return req;
    const win = this.windowTarget();
    // A prompt the session reports itself (a Hermes approval or question) is not drawn in the pane, so no screen read says otherwise.
    if (s?.reported && s.lane === 'wait') return answerModel({ ...s, kind: t.kind, id: this.sessionIdForChat() ?? t.id, host: t.host ?? 'local', sessionId: this.sessionIdForChat() });
    const base = { kind: t.kind, id: t.kind === 'window' ? win : (this.sessionIdForChat() ?? t.id), tmux: win, host: t.host ?? 'local', sessionId: this.sessionIdForChat() };
    const r = this.screenRead;
    // A send a dialog refused says what the dialog asks, as the daemon read it then: shown until this drawer reads the pane.
    if (this.refusal?.model && !(r && r.at > this.refusal.at)) return this.refusal.model;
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
    const m = this.tab === 'info' ? null : this.#model();
    this.card.set(m);
    this.#renderKeys();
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
    const status = h('span', null, this.#stateMark());
    const strip = this.strip();
    // The state, who decided it and why; the engine's own status word beside it, as evidence (agents.explain says more).
    body.append(kv([
      ['engine', t.engine], ['name', t.name], ['state', status], ['why', strip?.stateWhy ? `${strip.stateWhy}${strip.stateSource ? ` (by its ${strip.stateSource})` : ''}` : null],
      ['engine status', s.status ?? w.agent?.status ?? null], ['reached by', this.channels().map((c) => (c === 'pane' ? 'terminal' : c)).join(', ') || 'nothing'],
      ['host', this.hostLabel()], ['session id', h('code', null, sid)],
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
        clear(status); status.append(this.#stateMark());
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
   * Send what is in the composer (and the files attached) to the agent: one call, agents.send, whatever the channel.
   * opts resend past a dialog that refused it: { queue: true } through the inbox, { force: true, via: 'pane' } typed into
   * the terminal. A refusal keeps the text in the box and shows what the dialog asks; a send that went through leaves a
   * receipt line; an error is toasted and the text stays.
   */
  async send(text, opts = {}) {
    const t = this.target; const sid = this.sessionIdForChat(); const win = this.windowTarget();
    if (this.attachments.some((a) => a.status === 'uploading')) { this.ctx.toast('Waiting for uploads to finish', 'info', 2000); await Promise.all(this.attachments.map((a) => a.promise).filter(Boolean)); }
    const ready = this.attachments.filter((a) => a.status === 'ready');
    if (!text.trim() && !ready.length) return;
    this.#clearDictNotice();
    const full = ready.length ? `${text.trim()}${text.trim() ? '\n\n' : ''}Attached file${ready.length > 1 ? 's' : ''} on ${this.hostLabel()} (read ${ready.length > 1 ? 'them' : 'it'} with the Read tool):\n${ready.map((a) => `- ${a.path}`).join('\n')}` : text;
    // The echo shows at once in Chat and gives way to the transcript's copy (chat-model.js mergeTurns). A slash command
    // is typed into the terminal and runs there: it leaves no turn of its own to echo.
    const literal = literalSlash(full);
    const said = literal ?? full;
    let echo = null;
    if (sid && (literal !== null || !slashCommand(full))) {
      echo = { role: 'user', ts: new Date().toISOString(), text: said, local: true, localId: `local:${++this.seq}`, actor: owner() };
      this.turns = [...this.turns, echo]; this.#updateChat({ stick: true });
    }
    const dropEcho = () => { if (echo) { this.turns = this.turns.filter((x) => x.localId !== echo.localId); this.#updateChat(); } };
    const terminalOnly = !this.channels().includes('inbox');
    let r;
    try {
      r = await sendToAgent(this.ctx, { id: sid ?? win, host: t.host, text: full, target: win, ...opts, ...(terminalOnly && this.enter === false ? { enter: false } : {}) });
      if (!r.refused && r.ok === false && !r.queued) throw new Error(r.error ?? r.why ?? r.reason ?? 'delivery failed');
    } catch (e) {
      if (echo) { this.turns = this.turns.map((x) => (x.localId === echo.localId ? { ...x, failed: e.message } : x)); this.#updateChat(); }
      toastSendError(this.ctx, e);
      this.receipt = null;
      this.#renderComposer({ keep: text });
      return null;
    }
    if (r.refused) {
      // Nothing was sent: the dialog's question and keys show on the card, the text stays, and two actions resend it.
      dropEcho();
      const base = { kind: t.kind, id: t.kind === 'window' ? win : (sid ?? t.id), tmux: win, host: t.host ?? 'local', sessionId: sid };
      this.refusal = { at: Date.now(), view: refusalView(r, { channels: this.channels() }), model: refusalAnswerModel(r, base) };
      this.receipt = null;
      this.#renderComposer({ keep: text });
      this.#paintCard();
      if (r.blocked) this.#readDialogSoon(1500);
      return r;
    }
    const mine = echo ? this.turns.find((x) => x.localId === echo.localId) : null;
    if (mine && r.event) mine.serverId = r.event;
    this.lastReadAt = 0;   // the next poll tick reads (an unfollowed session's copy arrives by reading)
    this.#pushHistory(text);
    // Delivered to a blocked agent: it waits in the inbox, and the card shows what it waits on (as the daemon read it,
    // until this drawer reads the pane), so the owner can answer. No refused bar: nothing waits to be resent.
    const waiting = r.blocked ? refusalAnswerModel(r, { kind: t.kind, id: t.kind === 'window' ? win : (sid ?? t.id), tmux: win, host: t.host ?? 'local', sessionId: sid }) : null;
    this.refusal = waiting ? { at: Date.now(), view: null, model: waiting } : null; this.receipt = receiptFor(r); this.attachments = [];
    this.#renderComposer({ keep: '' });
    if (waiting) { this.#paintCard(); this.#readDialogSoon(1500); }
    else if (r.via === 'pane') this.#readDialogSoon(600);
    return r;
  }
  /** Raw keys to the agent's terminal (agents.keys; tmux.keys on a daemon from before it). */
  async keys(k) {
    const win = this.windowTarget(); if (!win) return;
    try {
      try { await this.#quiet('agents.keys', { id: win, keys: [k] }); }
      catch (e) { if (!/unknown op agents\./.test(String(e?.message ?? ''))) throw e; await this.#quiet('tmux.keys', { target: win, keys: [k] }); }
      if (this.tab === 'terminal') setTimeout(() => this.#poll(), 350); else this.#readDialogSoon(400);
    } catch (e) { this.ctx.toast(`Keys: ${e.message}`, 'error'); }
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
    const keep = this.ta?.value ?? '';
    clear(this.el);
    const s = t.session ?? {}; const w = t.window ?? {};
    // Chat when it has a transcript, Terminal when it has a pane: a tab the agent has nothing for is not offered. The
    // tab asked for stands until the agent was read (a session's pane is known only then).
    const win = this.windowTarget(); const hasChat = Boolean(this.sessionIdForChat()) || !win;
    if (this.loaded) {
      if (this.tab === 'attached' && !this.term) this.tab = win ? 'terminal' : 'chat';
      if (this.tab === 'chat' && !hasChat) this.tab = 'terminal';
      if (this.tab === 'terminal' && !win) this.tab = 'chat';
    }
    // The session's one identity (identity.js): the board's strip when it has it, so the title here is the title there.
    const idn = identityOf(this.strip() ?? { name: t.name, id: t.id, host: t.host, cwd: s.cwd ?? w.cwd, tmux: t.tmux ?? w.target }, { frontHost: this.ctx.state.frontHost, window: true });
    const sub = [idn.secondary, shortPath(s.cwd ?? w.cwd, 60), s.sessionId ? s.sessionId.slice(0, 8) : null].filter(Boolean).join('   ');
    const appLink = appUrl(s.sessionId ?? s.threadId ?? t.sessionId ?? (t.kind === 'session' ? t.id : null), t.host, this.ctx.state.frontHost);
    const sid = s.sessionId ?? s.threadId ?? t.sessionId ?? (t.kind === 'session' ? t.id : null);
    const head = h('div', { class: 'drawer-head' },
      h('div', { class: 'title' }, t.engine ? engine(t.engine) : null, h('h2', { title: idn.tooltip }, idn.primary === 'session' ? (t.name ?? t.id) : idn.primary), h('span', { class: 'head-state' }, this.#stateMark()), s.startedAt ? h('span', { class: 'muted small' }, 'since ', ago(s.startedAt)) : null),
      h('div', { class: 'actions' },
        sid ? copyButton(sid, 'Copy id', { title: `Copy the session id ${sid}` }) : null,
        appLink && t.engine !== 'openclaw' ? h('a', { class: 'btn sm quiet', href: appLink, title: 'Open this session in the Drover app (drover:// link)' }, 'Open in app') : null,
        win ? btn('Attach', () => this.#openTerminal(), { cls: 'sm quiet', title: 'Open a live terminal attached to its tmux window, to type into it yourself' }) : null,
        btn('Mute', (e) => this.#muteMenu(e.currentTarget), { cls: 'sm quiet', title: 'Mute alerts from this session, its tmux session or its host' }),
        !this.ctx.solo ? btn('Pop out', () => this.popOut(), { cls: 'sm quiet', title: 'Open this drawer in its own window (p)' }) : null,
        btn('Pin', () => this.#call('events.append', { event: { type: 'pin', target: this.sessionIdForChat() ?? t.id } }).then(() => this.ctx.toast('Pinned', 'ok')), { cls: 'sm quiet' }),
        btn(this.ctx.solo ? 'Close window' : 'Close', () => this.close(), { cls: 'sm quiet', key: 'esc' })),
      h('div', { class: 'sub' }, sub));
    const tabs = h('div', { class: 'drawer-tabs' },
      ...[hasChat ? ['chat', 'Chat'] : null, win ? ['terminal', 'Terminal'] : null, this.term ? ['attached', 'Attached'] : null, ['info', 'Info']].filter(Boolean).map(([id, label]) => h('button', { class: 'tab', type: 'button', 'aria-current': this.tab === id ? 'page' : null, onclick: () => { if (this.tab === id) return; this.tab = id; this.chat = null; this.#render(); this.#loadTab(); this.#startPoll(); this.#paintCard(); } }, label)));
    const body = h('div', { class: 'drawer-body' });
    const foot = h('div', { class: 'drawer-foot' });
    this.card.el.remove();
    this.el.append(head, tabs, body, this.card.el, foot);
    this.#renderComposer({ keep });
  }
  /** The head's status mark, from the session record, the strip or the screen. */
  #statusSource() {
    const strip = this.strip();
    return strip?.statusStale || strip?.statusReconciled ? strip : this.target.session ?? this.target.window?.agent;
  }
  #statusNote() { return statusNote(this.#statusSource()); }
  /** The agent's state as every surface draws it (glyph and word), with why in its tooltip. null while nothing is known. */
  #stateMark() {
    const st = this.agentState(); if (!st) return null;
    const strip = this.strip();
    return stateMark(st, { note: this.#statusNote(), why: strip?.stateWhy ?? null, source: strip?.stateSource ?? null, pulse: true });
  }
  #paintStatus() {
    const m = this.el.querySelector('.drawer-head .head-state'); if (!m) return;
    clear(m); const mk = this.#stateMark(); if (mk) m.append(mk);
  }
  #renderKeys() {
    const box = this.el.querySelector('.composer .keys'); if (!box) return;
    clear(box);
    const m = this.card.model;
    if (m?.mode === 'keys' && !m.stale) {
      box.classList.add('dialog');
      box.append(h('span', { class: 'keys-label' }, 'dialog'), ...m.buttons.map((b) => btn(b.kind === 'option' ? String(b.n) : b.label, () => this.card.press(b.key), { cls: `sm${b.selected ? ' selected' : ''}`, title: `${b.kind === 'option' ? b.label : `Press ${b.key}`} (only on the dialog shown above)` })));
      return;
    }
    // A request its hook holds is answered on its card, by its id: no keys beside it (Enter or Esc here would answer
    // the same dialog a second way). The Terminal tab still reaches the pane.
    if (m?.mode === 'request') {
      box.classList.add('dialog');
      box.append(h('span', { class: 'keys-label' }, 'answered on the card above'));
      return;
    }
    box.classList.remove('dialog');
    box.append(...KEYS.map(([k, label]) => btn(label, () => this.keys(k), { cls: 'sm', title: `send ${k} to the pane` })));
  }
  /** The Dictate button's state follows Settings and the window: a pack installed or cloud allowed elsewhere while this stays open. */
  #watchDictPlan() {
    if (this.watchingDict || !dictation.supported() || !this.ctx.notifier?.on) return;
    this.watchingDict = true;
    const again = () => { if (this.alive && this.ta && !this.dict) this.#refreshDictPlan(); };
    this.ctx.notifier.on((kind) => { if (kind === 'settings') again(); });
    window.addEventListener('focus', again);
  }
  #renderComposer({ keep } = {}) {
    const foot = this.el.querySelector('.drawer-foot'); if (!foot) return;
    this.#watchDictPlan();
    const prior = keep ?? this.ta?.value ?? '';
    clear(foot);
    const t = this.target; const sid = this.sessionIdForChat(); const win = this.windowTarget();
    // One composer for every agent: the daemon decides the channel (agents.send), so anything it can find takes a message.
    if (!sid && !win) { this.ta = null; foot.append(h('div', { class: 'muted small' }, 'Nothing to send to.')); return; }
    // An agent only reached through its terminal (a plain window) may want text typed without Enter.
    const terminalOnly = !this.channels().includes('inbox');
    // A keyboard shortcut means nothing on a touch screen or a phone-width window, where the placeholder
    // has no room for more words: there the Dictate button is the way in.
    const talkHint = dictation.supported() && !globalThis.matchMedia?.('(pointer: coarse), (max-width: 760px)').matches ? ` Hold ${dictation.holdShortcut()} to dictate.` : '';
    const ta = h('textarea', { placeholder: `Message ${t.name ?? (terminalOnly ? win : 'this agent')}. Enter sends, Shift+Enter for a new line, ↑ for history; a /command runs in its terminal. Paste or drop files to attach.${talkHint}`, rows: 2, 'aria-label': 'Message' });
    ta.value = prior;
    this.ta = ta;
    // "No speech was heard" is about the last try: typing something is the owner moving on from it.
    ta.addEventListener('input', () => this.#clearDictNotice());
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); const v = ta.value; ta.value = ''; this.send(v); }
      else if (e.key === 'ArrowUp' && !ta.value) { this.histIdx = Math.min(this.history.length - 1, this.histIdx + 1); ta.value = this.history[this.histIdx] ?? ''; }
      else if (e.key === 'ArrowDown' && this.histIdx >= 0) { this.histIdx = Math.max(-1, this.histIdx - 1); ta.value = this.history[this.histIdx] ?? ''; }
      else if (e.key === 'Escape') { ta.blur(); }
    });
    // Files: paste (screenshots arrive as files) and drag and drop.
    ta.addEventListener('paste', (e) => { const files = [...(e.clipboardData?.files ?? [])]; if (files.length) { e.preventDefault(); this.attach(files); } });
    const composer = h('div', { class: 'composer' });
    composer.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); composer.classList.add('dropping'); } });
    composer.addEventListener('dragleave', (e) => { if (!composer.contains(e.relatedTarget)) composer.classList.remove('dropping'); });
    composer.addEventListener('drop', (e) => { composer.classList.remove('dropping'); const files = [...(e.dataTransfer?.files ?? [])]; if (files.length) { e.preventDefault(); this.attach(files); } });
    const picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => { if (picker.files?.length) this.attach(picker.files); picker.value = ''; } });
    const bar = h('div', { class: 'bar' });
    if (terminalOnly && win) bar.append(h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: this.enter !== false ? true : null, onchange: (e) => { this.enter = e.target.checked; } }), 'press Enter'));
    if (win) bar.append(h('span', { class: 'keys', role: 'group', 'aria-label': 'Keys' }));
    bar.append(h('span', { class: 'spacer' }));
    for (const n of NUDGES) bar.append(btn(n, () => this.send(n), { cls: 'sm quiet', title: `send "${n}"` }));
    bar.append(btn('Attach', () => picker.click(), { cls: 'sm quiet', title: 'Attach files (or paste / drop them into the box)' }));
    if (dictation.supported()) {
      const mic = btn('Dictate', () => { if (this.dict) this.dictateStop(); else this.dictateStart(); }, { cls: 'sm quiet mic', title: dictation.micTitle({ plan: this.dictPlan, shortcut: dictation.holdShortcut() }) });
      mic.setAttribute('aria-pressed', 'false');
      mic.setAttribute('aria-keyshortcuts', 'Alt+Space');
      mic.setAttribute('aria-describedby', 'dict-status');
      bar.append(mic);
    }
    bar.append(btn('Send', () => { const v = ta.value; ta.value = ''; this.send(v); }, { cls: 'sm primary' }));
    composer.append(...[h('div', { class: 'attachments', hidden: true, 'aria-label': 'Attachments' }), this.#refusedBar(ta), ta, bar, h('div', { class: 'send-receipt', role: 'status', 'aria-live': 'polite' }, this.receipt ?? '')].filter(Boolean));
    if (dictation.supported()) composer.append(h('div', { class: 'dict-status small', id: 'dict-status', role: 'status', 'aria-live': 'polite' }));
    composer.append(picker);
    foot.append(composer);
    this.#renderChips(); this.#drawMic(); this.#renderKeys(); this.#refreshDictPlan();
  }
  /**
   * Why the last send was refused, and the explicit ways past a dialog (refusalView): each resends what is in the box
   * now. The dialog's own question and keys are on the answer card above; answering it there clears this.
   */
  #refusedBar(ta) {
    const v = this.refusal?.view; if (!v) return null;
    return h('div', { class: 'send-refused', role: 'alert' },
      h('span', { class: 'why' }, `Not sent: ${v.reason}.`),
      ...v.actions.map((a) => btn(a.label, () => { const text = ta.value; ta.value = ''; this.send(text, a.args); }, { cls: `sm${a.id === 'type' ? ' danger' : ''}`, title: a.title })),
      btn('Dismiss', () => { this.refusal = null; this.#renderComposer(); this.#paintCard(); }, { cls: 'sm quiet', title: 'Hide this; the text stays in the box' }));
  }
  async #openTerminal() {
    const win = this.windowTarget(); if (!win) return;
    try {
      const r = await this.#call('terminals.open', { target: win });
      // ttyd binds 127.0.0.1 on the window's machine: in the drawer only when that is this one.
      if ((this.target.host ?? 'local') === 'local' && this.ctx.isLocal()) {
        this.term = r; this.tab = 'attached'; this.chat = null; this.#render(); this.#loadTab(); this.#startPoll(); this.#paintCard();
      } else { this.ctx.toast(`Terminal on ${r.url}`, 'ok'); window.open(r.url, '_blank', 'noopener'); }
    } catch { /* toasted */ }
  }
  #renderTerm(body) {
    clear(body);
    const r = this.term; if (!r) return;
    body.append(h('div', { class: 'toolbar' }, h('span', { class: 'muted small' }, `ttyd on ${r.url}${r.readOnly ? ', read only' : ''}`), h('span', { class: 'spacer' }),
      btn('Pop out', () => window.open(r.url, '_blank', 'noopener'), { cls: 'sm quiet', title: 'Open this terminal in its own tab' }),
      btn('Close terminal', async () => { try { await this.#call('terminals.close', { id: r.id }); } catch { /* toasted */ } this.term = null; this.tab = 'terminal'; this.#render(); this.#loadTab(); this.#startPoll(); }, { cls: 'sm quiet danger', title: 'Stop the ttyd (the tmux window stays)' })),
      h('iframe', { class: 'term drawer-term', src: r.url, title: `terminal ${r.target ?? this.windowTarget()}`, allow: 'clipboard-read; clipboard-write' }));
  }

  // ------------------------------------------------------------ live updates
  /** After a dropped stream: read the whole conversation again (events may be missing). */
  resync() { if (this.target && this.tab === 'chat') this.#loadChat(this.el.querySelector('.drawer-body')); }
  sse(type, data) {
    if (!this.target) return;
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
      const sig = s ? `${s.lane}|${s.hash ?? ''}|${s.screen ?? ''}` : '';
      if (sig !== this.stripSig) { this.stripSig = sig; if (s?.lane === 'wait' || this.card.model) this.#readDialogSoon(300); else this.#paintCard(); }
      if (this.tab === 'chat') this.#updateChat();
    }
  }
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
