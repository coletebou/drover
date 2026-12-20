// The TUI application: one daemon connection (ops and the SSE stream with topics), the board every view shares, and
// one frame (docs/specs/2026-12-20-one-session.md, after herder's tui-design.md): a sidebar of every agent (grouped by
// host or project, states rolled up, then an attention list), the main pane (a session, or a workspace view: Manager,
// Agents, Prompts, Work, Fleet, Find, Settings), a details panel from 120 columns, and a mode bar on its own row. A
// phone-sized terminal (64 columns or fewer) gets a two-row header, one pane and a button bar instead. Keys go by mode
// (keymap.js): PROMPT, NAVIGATE, REQUEST, TERM, and ctrl+x as a leader. A daemon that predates native.board,
// sessions.answer, async manager replies or `activity` still works (capabilities are learned from the first "unknown
// op" and remembered; state then comes from lanes and screens).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { Screen } from './screen.js';
import { colorDepth, hoverOf, stateStyle } from './style.js';
import { fromNativeBoard, fromFleet, pressKey, replyPlan, stripKey, messageToast, notSentText, alertToast } from './board.js';
import { attentionOf, attentionText, freshnessOf, foreignFocus, focusHint, identityOf } from './cohesion.js';
import { ManagerView, COMMANDS } from './views/manager.js';
import { BoardView } from './views/board.js';
import { SessionView, CHAT_ACTIONS } from './views/session.js';
import { TableView } from './views/table.js';
import { TABLES } from './views/tables.js';
import { WallView } from './views/wall.js';
import { SpaceView } from './views/space.js';
import { PromptsView } from './views/prompts.js';
import { Help, Palette, Prompt, LaunchPrompt } from './views/overlays.js';
import { detailsOf, detailsRows } from './views/details.js';
import { KEY_TABLE, PID_OPTION } from './popup.js';
import { block, setHomes, hintKey, hitAt } from './ui.js';
import { strWidth, truncate, oneLine, wrap } from './width.js';
import { osc52 } from './term.js';
import { layout, regionAt, compose, spliceRow, fitRow, SIDEBAR } from './frame.js';
import { agentTree, treeRows, sidebarRows, stripRows, stateSummary } from './sidebar.js';
import { KEYMAP, LEADER_KEY, LEADER_MS, lookup, helpSections as tableHelp, barHints } from './keymap.js';
import { WORKSPACES, ALIASES, cloneWorkspaces, resolveView, placePlugin, namesOf } from './workspaces.js';
import { stateOf, DoneTracker, glyphOf, activityText, STATE_WORDS } from '../ui/activity-model.js';
import { cacheDir } from '../core/paths.js';

export { WORKSPACES, ALIASES, resolveView };

export const TOPICS = ['board', 'alerts', 'turn', 'manager', 'mutation', 'focus', 'activity'];
// What an older daemon needs instead (it ignores topics and sends everything; these are the ones read).
const FALLBACK_TOPICS = ['fleet', 'alerts', 'turn', 'mutation', 'notify'];
const WORD_MOVES = new Set(['M-b', 'M-f']);
const digitOf = (i) => (i < 9 ? String(i + 1) : null);
const SUB_KEYS = { '<': -1, '>': 1, 'S-left': -1, 'S-right': 1 };
const TOAST_STYLE = { ok: 'toastOk', err: 'toastErr', wait: 'toastWarn' };
/** Every way the mode bar names a mode, for its badge. */
const BADGE = { PROMPT: 'badgePrompt', NAVIGATE: 'badgeNavigate', REQUEST: 'badgeRequest', PREFIX: 'badgeLeader', TERM: 'badgeTerm', DIALOG: 'badge' };
const hostKey = (h, front) => (!h || h === 'local' || h === front ? 'local' : h);
const winTarget = (t) => { const m = String(t ?? '').match(/^(.+?):(@\d+)/); return m ? `${m[1]}:${m[2]}` : (t || null); };

export class App {
  constructor({ client, term, opts = {}, env = process.env, stateDir }) {
    this.client = client; this.term = term; this.opts = opts; this.env = env; this.stateDir = stateDir;
    this.popup = env.DROVER_TUI_POPUP || null; this.popupSession = env.DROVER_TUI_SESSION || null;
    this.caps = { board: null, answer: null, managerAsync: null, topics: null, focus: null, activity: null };
    this.board = { strips: [], hosts: [], totals: {}, manager: null, source: null, loading: true, error: null };
    this.live = 'connecting'; this.liveWhy = ''; this.frontHost = null; this.host = 'local'; this.hosts = [];
    this.notifies = {}; this.finished = {}; this.lastFleet = null;
    // The session another surface (the web UI, the Mac app, the Deck) opened last: offered as a jump, never taken (focus.set).
    this.remoteFocus = null;
    // Resolves when the first board has arrived or failed to: a view that must know where things are (the manager's host)
    // waits for it, bounded, before its first read, instead of asking whichever daemon is nearest.
    this.boardReady = new Promise((r) => { this.boardIsReady = r; });
    this.toastMsg = null; this.modal = null; this.overlay = null; this.dirty = false; this.drawTimer = null; this.lastDraw = 0;
    // What the last frame drew that a click can press: [{ x0, x1, run, g }] per bar, the sidebar's and the panel's rows.
    this.tabHits = []; this.subHits = []; this.footHits = []; this.sbHits = []; this.detHits = []; this.phoneHits = [];
    // The agent selected in Lanes, List, Windows, Wall, Space and the sidebar, by strip key (board.js stripKey); where the mouse is.
    this.agentSel = null; this.hover = null; this.barHover = null; this.animations = new Map();
    this.histories = this.#readHistory();
    // The frame: which region has the keys, the sidebar (its width, collapsed, grouping, folded groups, cursor), the
    // details panel (shown from 120 columns unless hidden; an overlay under), the leader.
    const lay = this.histories.layout && typeof this.histories.layout === 'object' ? this.histories.layout : {};
    this.prefs = { sidebar: Number.isFinite(lay.sidebar) ? lay.sidebar : SIDEBAR.def, collapsed: Boolean(lay.collapsed), group: lay.group === 'project' ? 'project' : 'host', details: lay.details !== false };
    // The manager popup is for the manager's conversation: the sidebar starts as its glyph strip and there is no details
    // panel (ctrl+x b, ctrl+x d open them there), and what is toggled there is not kept for the full TUI.
    if (this.popup) Object.assign(this.prefs, { collapsed: true, details: false });
    this.focus = 'main'; this.sbCursor = null; this.sbTop = 0; this.folded = new Set(Array.isArray(lay.folded) ? lay.folded : []); this.detFolded = new Set();
    this.detailsOverlay = false; this.leader = null; this.ctrlCAt = 0; this.phoneFocus = -1; this.ascii = false;
    // Done (a turn that finished since the owner last looked) is this client's own: kept in memory and in the cache dir.
    this.doneFile = this.#doneFile();
    this.done = new DoneTracker(this.#readDone());
    this.liveActs = new Map(); this.toasted = new Map(); this.boardSeen = false;
    this.workspaces = cloneWorkspaces(WORKSPACES);
    this.views = new Map();
    this.views.set('manager', new ManagerView(this, { thread: opts.thread ?? 'main', from: opts.from ?? null }));
    this.views.set('board', new BoardView(this));
    for (const def of TABLES) this.views.set(def.id, new TableView(this, def));
    this.views.set('wall', new WallView(this));
    this.views.set('space', new SpaceView(this));
    this.views.set('prompts', new PromptsView(this));
    // A plugin's tables (opts.tables, from core/plugins.js tuiTables) join a workspace (workspaces.js placePlugin).
    for (const def of opts.tables ?? []) {
      if (!def?.id || this.views.has(def.id)) continue;
      if (placePlugin(this.workspaces, def)) this.views.set(def.id, new TableView(this, def));
    }
    // The sub-view each workspace showed last, kept with the composer history.
    const kept = this.histories.subs && typeof this.histories.subs === 'object' ? this.histories.subs : {};
    this.subSel = Object.fromEntries(this.workspaces.map((w) => [w.id, w.subs.some((x) => x.id === kept[w.id]) ? kept[w.id] : w.subs[0].id]));
    const start = resolveView(opts.view ?? 'manager', this.workspaces) ?? resolveView('manager', this.workspaces);
    this.ws = this.workspaces.indexOf(start.ws);
    if (start.sub) this.subSel[start.ws.id] = start.sub.id;
    this.#applyMode();
  }

  // ------------------------------------------------------------ workspaces
  workspace() { return this.workspaces[this.ws]; }
  /** The sub-view in front of the current workspace: { id, title, view, mode? }. */
  sub() { const w = this.workspace(); return w.subs.find((x) => x.id === this.subSel[w.id]) ?? w.subs[0]; }
  /** Where the front view is: "agents/wall". */
  where() { return `${this.workspace().id}/${this.sub().id}`; }
  #applyMode() { const s = this.sub(); if (s.mode) this.views.get(s.view)?.setMode?.(s.mode); }

  // ------------------------------------------------------------ lifecycle
  start() {
    this.screen = new Screen((s) => this.term.write(s), { depth: colorDepth(this.env) });
    this.term.onKey = (ev) => this.key(ev);
    this.term.onResize = () => { this.screen.invalidate(); this.draw(); };
    this.term.onResume = () => { this.screen.invalidate(); this.draw(); };
    this.term.onError = (e) => this.toast(`error: ${e.message}`, 'err', 8000);
    this.draw();
    this.connect(TOPICS);
    this.loadBoard();
    this.loadHosts();
    this.front().show?.();
    // The session that hosts a popup manager: no status line, its own empty key table (the owner's root bindings,
    // such as Alt+s = switch-client, must not move the popup's client), and the thread it holds, so a popup for
    // another thread never attaches to it (popup.js checks @drover-thread before reuse), however it was started.
    if (this.popup && this.popupSession) {
      this.#tmux(['set-option', '-t', `=${this.popupSession}:`, 'status', 'off']).catch(() => {});
      this.#tmux(['set-option', '-t', `=${this.popupSession}:`, 'key-table', KEY_TABLE]).catch(() => {});
      this.#tmux(['set-option', '-t', `=${this.popupSession}:`, '@drover-thread', this.opts.thread ?? 'main']).catch(() => {});
      // The proof this session runs a live manager: popup.js attaches only to a session whose marked pid is alive under
      // its pane, so a pane tmux-resurrect restored as a shell (with these options copied) is repaired, not attached.
      this.#tmux(['set-option', '-t', `=${this.popupSession}:`, PID_OPTION, String(process.pid)]).catch(() => {});
    }
    this.boardTimer = setInterval(() => this.loadBoard(), 30_000);   // the stream carries changes; this is the safety net
    this.boardTimer.unref?.();
    // Data ages without any event: redraw now and then so "live" turns into "last updated 2 min ago" on its own.
    this.ageTimer = setInterval(() => this.invalidate(), 10_000);
    this.ageTimer.unref?.();
  }
  quit(code = 0) {
    for (const v of [...this.views.values(), this.overlay]) v?.hide?.();
    this.stream?.close(); clearInterval(this.boardTimer); clearInterval(this.ageTimer); clearTimeout(this.leaderTimer);
    for (const t of this.animations.values()) clearInterval(t.timer);
    if (this.histTimer) this.#flushHistory();   // a sub-view picked or a line sent just before q is kept
    if (this.doneTimer) this.#flushDone();
    this.term.stop();
    this.client.close();
    this.onQuit?.(code);
  }
  /** In a popup backed by a tmux session: detach it (the manager keeps its state for the next popup). Else quit. */
  hide() {
    if (!this.popup) return this.quit();
    const args = this.popupSession ? ['detach-client', '-s', `=${this.popupSession}`] : ['detach-client'];
    this.#tmux(args).catch((e) => this.toast(`could not hide: ${e.message}`, 'err'));
  }
  #tmux(args) { return new Promise((resolve, reject) => execFile('tmux', args, { timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(String(out))))); }

  // ------------------------------------------------------------ daemon
  connect(topics) {
    this.stream?.close();
    this.topics = topics;
    this.stream = this.client.stream({
      topics,
      onEvent: (type, raw) => this.#onStream(type, raw),
      onState: (s, why) => {
        this.live = s; this.liveWhy = why ?? '';
        if (s === 'unauthorized') this.toast('the daemon rejected the token (~/.local/state/drover/token)', 'err', 0);
        this.invalidate();
      },
    });
  }
  #onStream(type, raw) {
    const want = type === 'hello' || TOPICS.includes(type) || (this.caps.board === false && (type === 'fleet' || type === 'notify'));
    if (!want) return;
    let d; try { d = JSON.parse(raw); } catch { d = raw; }
    switch (type) {
      case 'hello': {
        this.frontHost = d?.host ?? this.frontHost; this.live = 'open';
        this.caps.topics = Array.isArray(d?.topics);
        if (this.reconnected) this.loadBoard();
        this.reconnected = true;
        break;
      }
      case 'board': this.caps.board = true; this.setBoard(fromNativeBoard(d)); break;
      case 'fleet': this.lastFleet = d; this.setBoard(fromFleet(d, { notifies: this.notifies, finished: this.finished })); break;
      case 'notify': if (d?.sessionId) { this.notifies[d.sessionId] = d; if (this.lastFleet) this.setBoard(fromFleet(this.lastFleet, { notifies: this.notifies, finished: this.finished })); } break;
      case 'alerts': this.#alerts(d?.items ?? []); this.refreshBoardSoon(1200); break;
      case 'mutation': this.refreshBoardSoon(1500); break;
      case 'focus': this.#focused(d); break;
      case 'activity': this.applyActivity(d); break;
      default: break;
    }
    for (const v of this.views.values()) v.onEvent?.(type, d);
    this.overlay?.onEvent?.(type, d);
    this.invalidate();
  }
  #alerts(items) {
    // With the activity stream, a request raises its own toast at once (applyActivity); the notifier's needs-you alert
    // would say it again seconds later. Errors and held messages still come from here, and everything on an older daemon.
    const list = this.caps.activity ? items.filter((a) => a?.category !== 'needs-you') : items;
    const t = alertToast(list);
    if (t) this.toast(t[0], t[1], t[1] === 'err' ? 10_000 : 8000);
    for (const x of items) if (x?.sessionId && (x.category === 'finished' || x.ask?.kind === 'finished')) this.finished[x.sessionId] = { ts: x.ts, body: x.body ?? '', ask: x.ask ?? null };
  }
  /** Another surface opened a session (focus event): remember it for the status line; this TUI never moves on its own. */
  #focused(d) {
    const f = foreignFocus(d, { own: 'tui' });
    if (!f) return;
    const open = this.overlay?.t;
    if (open && (open.sessionId ?? open.id) === f.id) return;   // already looking at it
    this.remoteFocus = f; this.invalidate();
  }
  /** Ctrl-O: open the session another surface focused. */
  jumpToFocus() {
    const f = this.remoteFocus; if (!f) return false;
    this.remoteFocus = null;
    const s = this.board.strips.find((x) => (x.sessionId ?? x.id) === f.id && (!f.host || f.host === 'local' || x.host === f.host || (x.host === 'local' && f.host === this.frontHost)));
    if (s) this.openStrip(s); else this.openSession({ kind: 'session', id: f.id, sessionId: f.id, host: f.host === this.frontHost ? 'local' : f.host, name: f.name });
    return true;
  }
  /** Tell the daemon which session the owner opened (focus.set), so the other surfaces can offer it. Best effort. */
  #announce(target) {
    const id = target.sessionId ?? (target.kind === 'session' ? target.id : null);
    if (!id || this.caps.focus === false) return;
    this.client.call('focus.set', { id, host: target.host ?? 'local', source: 'tui', ...(target.name ? { name: oneLine(String(target.name)).slice(0, 120) } : {}) }, { timeoutMs: 5000 })
      .catch((e) => { if (e.unknownOp) this.caps.focus = false; });
  }
  setBoard(b) {
    // An activity event newer than what the board read stays (the board is polled, the stream is live).
    const now = Date.now();
    for (const [k, v] of this.liveActs) if (now - v.at > 60_000) this.liveActs.delete(k);
    const strips = (b.strips ?? []).map((s) => {
      const live = this.liveActs.get(stripKey(s));
      if (live && (!s.activity || (Date.parse(live.activity.since ?? 0) || 0) >= (Date.parse(s.activity.since ?? 0) || 0))) return { ...s, activity: live.activity };
      return s;
    });
    if (strips.some((s) => s.activity)) this.caps.activity = true;
    const first = !this.boardSeen;
    const before = new Map(this.board.strips.map((s) => [stripKey(s), this.shownState(s)]));
    this.board = { ...b, strips, loading: false, error: null, at: now };
    for (const s of strips) this.#observe(s, before.get(stripKey(s)), { quiet: first || !before.has(stripKey(s)) });
    this.boardSeen = true;
    this.boardIsReady();
    // Views that read from where the board says things are (the manager's host) hear of every board, polled or streamed.
    for (const v of this.views.values()) v.onBoard?.();
    this.overlay?.onBoard?.();
    this.invalidate();
  }
  /** The strip an activity event is about: on its host, by session id first, then by window. */
  #stripOf(host, id) {
    const hk = hostKey(host, this.frontHost);
    const here = this.board.strips.filter((s) => hostKey(s.host, this.frontHost) === hk);
    return here.find((s) => s.sessionId === id || s.id === id) ?? here.find((s) => s.tmux && (s.tmux === id || String(s.tmux).startsWith(`${id}.`))) ?? null;
  }
  /**
   * SSE `activity` ({ host, id, activity }): the strip's state changes at once in the sidebar, the attention list and the
   * open session; a request for a session that is not open, or one that finished while the owner looked elsewhere,
   * raises a toast. An unknown session asks for the board again (a new agent).
   */
  applyActivity(d) {
    if (!d?.id || !d.activity || typeof d.activity !== 'object') return;
    this.caps.activity = true;
    const s = this.#stripOf(d.host, d.id);
    if (!s) { this.refreshBoardSoon(500); return; }
    const key = stripKey(s);
    const before = this.shownState(s);
    const next = { ...s, activity: d.activity };
    this.liveActs.set(key, { activity: d.activity, at: Date.now() });
    this.board = { ...this.board, strips: this.board.strips.map((x) => (x === s ? next : x)) };
    this.#observe(next, before, {});
  }
  /** Feed the DoneTracker a strip as it is now; toast what changed for a session the owner is not looking at. */
  #observe(s, before, { quiet = false } = {}) {
    const key = stripKey(s);
    const open = this.openKey();
    const state = stateOf(s);
    const shown = this.done.observe(key, state, { focused: key === open });
    this.#saveDone();
    if (quiet || key === open || before === shown) return;
    const title = identityOf(s, { frontHost: this.frontHost }).title || oneLine(s.name ?? s.id);
    const host = this.hostLabel(s.host);
    const said = (k, text, style, ms) => { const was = this.toasted.get(key); if (was?.k === k && Date.now() - was.at < 15_000) return; this.toasted.set(key, { k, at: Date.now() }); this.toast(text, style, ms); };
    const bell = () => { if (this.env.DROVER_TUI_BELL !== '0') this.term.write('\x07'); };
    if (shown === 'needs-you' && this.caps.activity) bell(), said('needs-you', `${glyphOf('needs-you', { ascii: this.ascii })} ${title} · ${host}: ${activityText(s, Date.now(), { width: 60 }) || 'needs you'}`, 'wait', 5000);
    else if (shown === 'done' && before === 'working') bell(), said('done', `${glyphOf('done', { ascii: this.ascii })} ${title} finished · ${host}`, 'ok', 5000);
    else if (shown === 'error' && before !== 'error') said('error', `${glyphOf('error', { ascii: this.ascii })} ${title} · ${host}: ${activityText(s, Date.now(), { width: 60 })}`, 'err', 10_000);
  }
  /** The state to show for a strip: done is this client's (a turn finished since the owner opened it). */
  shownState(s) { return s ? this.done.shown(stripKey(s), stateOf(s)) : 'unknown'; }
  /** After an answer, the strip drops its request at once (the stream or the next board says what it is now). */
  markAnswered(row) {
    const s = row && this.#stripOf(row.host, row.sessionId ?? row.id); if (!s?.activity?.request) return;
    const next = { ...s, activity: { ...s.activity, state: 'working', request: undefined, since: new Date().toISOString() } };
    this.board = { ...this.board, strips: this.board.strips.map((x) => (x === s ? next : x)) };
    this.invalidate();
  }

  async loadBoard() {
    if (this.boardBusy) return; this.boardBusy = true;
    try {
      if (this.caps.board !== false) {
        try { const r = await this.client.call('native.board', {}); this.caps.board = true; this.setBoard(fromNativeBoard(r)); return; }
        catch (e) { if (!e.unknownOp) throw e; this.caps.board = false; this.connect(FALLBACK_TOPICS); }
      }
      const f = await this.client.call('fleet.summary', {}, { timeoutMs: 90_000 });
      this.lastFleet = f;
      this.setBoard(fromFleet(f, { notifies: this.notifies, finished: this.finished }));
      if (!this.notifiesAsked) { this.notifiesAsked = true; this.client.call('events.state', { keys: ['notifies'] }, { timeoutMs: 90_000 }).then((st) => { this.notifies = { ...(st?.notifies ?? {}), ...this.notifies }; if (this.lastFleet) this.setBoard(fromFleet(this.lastFleet, { notifies: this.notifies, finished: this.finished })); }, () => {}); }
    } catch (e) { this.board = { ...this.board, loading: false, error: e.message }; this.boardIsReady(); this.invalidate(); }   // the last good board stays, and says so
    finally { this.boardBusy = false; }
  }
  refreshBoardSoon(ms = 600, { toast = false } = {}) {
    clearTimeout(this.boardSoon);
    this.boardSoon = setTimeout(() => { this.loadBoard().then(() => toast && this.toast('board refreshed', 'ok', 1500)); }, ms);
  }
  async loadHosts() {
    try { const list = await this.client.call('host.list', {}); this.hosts = (Array.isArray(list) ? list : []).filter((x) => x.source !== 'ssh-config'); setHomes([this.hosts.find((x) => x.name === 'local')?.home]); }
    catch { this.hosts = [{ name: 'local', display: 'local' }]; }
  }
  cycleHost(dir) {
    const names = ['local', ...this.hosts.map((x) => x.name).filter((n) => n !== 'local')];
    const i = Math.max(0, names.indexOf(this.host));
    this.host = names[(i + dir + names.length) % names.length];
    this.toast(`host ${this.hostLabel(this.host)}`, 'dim', 1500);
  }
  hostLabel(h) { return !h || h === 'local' ? `${this.frontHost ?? 'this machine'}` : h; }

  // ------------------------------------------------------------ actions views share
  /** Press a dialog key on a strip; refusals are normal answers and say why. */
  async answer(strip, key, after) {
    const label = key === 'Escape' ? 'Esc' : key;
    this.toast(`pressing ${label} on ${oneLine(strip.name)}…`, 'dim', 2000);
    try {
      const r = await pressKey(this.client, strip, key, this.caps);
      if (r?.refused) { this.toast(`refused: ${r.reason ?? 'the screen changed'}`, 'err', 8000); this.refreshBoardSoon(0); return r; }
      if (r?.ok === false) { this.toast(`not answered: ${r.error ?? r.reason ?? 'unknown'}`, 'err', 8000); return r; }
      this.toast(`pressed ${label} on ${oneLine(strip.name)}${r?.dialog?.question ? `: ${truncate(oneLine(r.dialog.question), 60)}` : ''}${r?.via === 'tmux.answer' ? ' (tmux.answer)' : ''}`, 'ok', 4000);
      this.refreshBoardSoon(500);
      after?.(r);
      return r;
    } catch (e) { this.toast(`answer: ${e.message}`, 'err', 8000); return null; }
  }
  replyTo(strip) {
    const plan = replyPlan(strip, '');
    if (!plan) { this.toast('nothing to reply to: this agent has no inbox and no pane', 'err'); return; }
    this.modal = new Prompt(this, {
      title: `Reply to ${oneLine(strip.name)}`, placeholder: strip.lane === 'wait' ? 'your answer' : 'a message',
      onSubmit: async (text) => {
        const p = replyPlan(strip, text);
        try {
          const r = await this.client.call(p.op, p.args, { timeoutMs: strip.engine === 'openclaw' ? 16 * 60_000 : 30_000 });
          if (r?.refused) this.toast('refused: a dialog is on screen; answer it with its keys first', 'err', 8000);
          else if (p.op === 'sessions.message') { const [said, style] = messageToast(r, strip.name); this.toast(said, style, style === 'ok' ? 4000 : 10_000); }
          else this.toast(`pasted into ${oneLine(strip.name)}`, 'ok');
          this.refreshBoardSoon(800);
        } catch (e) { this.toast(`reply: ${notSentText(e)}`, 'err', 10_000); }
      },
    });
    this.invalidate();
  }
  openStrip(s) {
    const key = stripKey(s);
    this.selectAgent(key); this.sbCursor = key;
    this.openSession({ kind: s.kind === 'window' ? 'window' : 'session', id: s.kind === 'window' ? s.tmux ?? s.id : s.sessionId ?? s.id, host: s.host, name: identityOf(s).title || s.name, engine: s.engine, tmux: s.tmux, sessionId: s.sessionId ?? (s.kind === 'session' ? s.id : undefined) });
  }
  openSession(target) {
    // The manager has its own view: async sends, streaming, threads.
    if (target.id === 'manager' || target.engine === 'openclaw') { this.go('manager'); return; }
    this.overlay?.hide();
    this.overlay = new SessionView(this, target);
    this.overlay.show();
    this.focus = 'main'; this.phoneFocus = -1;
    const key = this.openKey(); if (key) { this.done.seen(key); this.#saveDone(); this.sbCursor = key; }
    this.#announce(target);
    this.invalidate();
  }
  /** The open session's strip key, or null. */
  openKey() { const s = this.overlay?.strip?.(); return s ? stripKey(s) : null; }
  closeOverlay() { this.overlay?.hide(); this.overlay = null; this.front().show?.({ back: true }); this.invalidate(); }
  /** Esc / h from a session's NAVIGATE: the sidebar takes the keys (the session stays); with no sidebar, back to the view. */
  sessionBack() {
    if (this.sidebarShown()) { this.focus = 'sidebar'; this.sbCursor = this.openKey() ?? this.sbCursor; this.invalidate(); return true; }
    this.closeOverlay(); return true;
  }
  front() { return this.overlay ?? this.views.get(this.sub().view); }
  /**
   * Show a workspace or a sub-view by any name it has (workspaces.js resolveView: 'agents/wall', 'agents', an old id
   * such as 'tmux' or 'docker', a plugin's id). A workspace alone shows the sub-view it showed last. false: no such view.
   */
  go(id) {
    const r = resolveView(id, this.workspaces); if (!r) return false;
    const before = this.overlay ? null : this.views.get(this.sub().view);
    if (this.overlay) { this.overlay.hide(); this.overlay = null; }
    this.ws = this.workspaces.indexOf(r.ws);
    if (r.sub) this.subSel[r.ws.id] = r.sub.id;
    const after = this.views.get(this.sub().view);
    if (before && before !== after) before.hide?.();
    this.#applyMode();
    after.show?.();
    this.focus = 'main';
    this.#saveSubs();
    this.invalidate();
    return true;
  }
  /** The workspace n places on. */
  cycleWorkspace(n) { this.go(this.workspaces[(this.ws + n + this.workspaces.length * 4) % this.workspaces.length].id); }
  /** The sub-view n places on inside the workspace (< >, Shift-Left/Right). */
  cycleSub(n) { const w = this.workspace(); const i = w.subs.indexOf(this.sub()); this.go(`${w.id}/${w.subs[(i + n + w.subs.length * 4) % w.subs.length].id}`); }

  /**
   * Select an agent (a strip key, or null) in every view that shows agents. Selecting never arms an answer key: the
   * board arms only a strip selected there (views/board.js).
   */
  selectAgent(key) {
    const k = key ?? null; if (k === this.agentSel) return;
    this.agentSel = k;
    for (const v of this.views.values()) v.onSelect?.(k);
    this.invalidate();
  }
  /** The selected agent's strip as the board has it now (null when none, or when it left the board). */
  selectedStrip() { return this.agentSel ? this.board.strips.find((s) => stripKey(s) === this.agentSel) ?? null : null; }

  /** Put text on the clipboard of the terminal the TUI runs in (OSC 52; wrapped for tmux's passthrough under tmux). */
  copy(text, what = 'text') {
    const { seq, truncated } = osc52(text, { tmux: Boolean(this.env.TMUX) });
    this.term.write(seq);
    this.toast(`copied ${what}${truncated ? ' (cut: the terminal takes about 75 KB)' : ''} to the clipboard`, 'ok', 2500);
  }

  /**
   * Frames for a view that moves (the Wall's pulse, the Space's camera, a session's spinner): fps redraws a second while
   * the view is in front, calling view.onFrame?.(now) first; 0 stops. The timer skips frames while another view is in front.
   */
  animate(view, fps) {
    const was = this.animations.get(view);
    if (was?.fps === fps) return;
    if (was) { clearInterval(was.timer); this.animations.delete(view); }
    if (!fps) return;
    const timer = setInterval(() => { if (this.front() !== view || !this.term.active) return; view.onFrame?.(Date.now()); this.invalidate(); }, Math.max(16, Math.round(1000 / fps)));
    timer.unref?.();
    this.animations.set(view, { fps, timer });
  }

  /** The window /look captures: the popup's latest origin (set on each open), else --from. */
  async origin() {
    if (this.popupSession && this.env.TMUX) { try { const v = (await this.#tmux(['show-options', '-t', `=${this.popupSession}:`, '-qv', '@drover-from'])).trim(); if (v) return v; } catch { /* not set */ } }
    return this.opts.from ?? null;
  }
  async describeTarget(t) {
    if (this.env.TMUX) { try { const [s, i, n, p] = (await this.#tmux(['display-message', '-p', '-t', t, '#{session_name}\t#{window_index}\t#{window_name}\t#{pane_id}'])).trim().split('\t'); if (s) return `tmux window ${s}:${i} "${n}" (pane ${p}) on ${this.frontHost ?? 'this machine'}`; } catch { /* not on this server */ } }
    return `tmux pane ${t} on ${this.frontHost ?? 'this machine'}`;
  }

  // ------------------------------------------------------------ history (composer Up/Down, the frame), kept across runs
  #readHistory() { try { return JSON.parse(readFileSync(path.join(this.stateDir, 'tui-history.json'), 'utf8')); } catch { return {}; } }
  history(kind) { return Array.isArray(this.histories[kind]) ? [...this.histories[kind]] : []; }
  saveHistory(kind, list) { this.histories[kind] = list.slice(0, 200); this.#writeHistory(); }
  #saveSubs() { const was = JSON.stringify(this.histories.subs ?? null); this.histories.subs = { ...this.subSel }; if (JSON.stringify(this.histories.subs) !== was) this.#writeHistory(); }
  saveLayout() { if (this.popup) return; this.histories.layout = { ...this.prefs, folded: [...this.folded].slice(0, 100) }; this.#writeHistory(); }
  #writeHistory() {
    clearTimeout(this.histTimer);
    this.histTimer = setTimeout(() => this.#flushHistory(), 500);
  }
  #flushHistory() { clearTimeout(this.histTimer); this.histTimer = null; try { mkdirSync(this.stateDir, { recursive: true, mode: 0o700 }); writeFileSync(path.join(this.stateDir, 'tui-history.json'), JSON.stringify(this.histories), { mode: 0o600 }); } catch { /* history is a convenience */ } }
  // The done set: the TUI cache dir when there is one (DROVER_CACHE, ~/.cache/drover), else memory only.
  #doneFile() { try { const d = cacheDir(this.env); return existsSync(d) ? path.join(d, 'tui-done.json') : null; } catch { return null; } }
  #readDone() { if (!this.doneFile) return null; try { return JSON.parse(readFileSync(this.doneFile, 'utf8')); } catch { return null; } }
  #saveDone() { if (!this.doneFile || this.doneTimer) return; this.doneTimer = setTimeout(() => this.#flushDone(), 1000); this.doneTimer.unref?.(); }
  #flushDone() { clearTimeout(this.doneTimer); this.doneTimer = null; try { writeFileSync(this.doneFile, JSON.stringify(this.done.toJSON()), { mode: 0o600 }); } catch { /* done is a convenience */ } }

  // ------------------------------------------------------------ overlays and toasts
  /** A toast: top right of the main pane (a banner above the buttons on a phone), one at a time; errors stay 10 s. */
  toast(text, style = 'dim', ms = 4000) { if (ms && style === 'err' && ms < 10_000) ms = 10_000; this.toastMsg = { text: oneLine(text), style, until: ms ? Date.now() + ms : Infinity }; clearTimeout(this.toastTimer); if (ms) this.toastTimer = setTimeout(() => this.invalidate(), ms + 20); this.invalidate(); }
  closeModal() { this.modal = null; this.invalidate(); }
  /** The help sheet, opened on the section for what is in front (a session, a workspace), or on `start`. */
  help(start = null) {
    const ws = this.workspace(); const i = this.workspaces.indexOf(ws);
    const here = start ?? (this.focus === 'sidebar' ? 'Sidebar' : this.overlay ? 'Session' : ws.id === 'manager' ? null : `${i + 1} ${ws.title}`);
    this.modal = new Help(this, this.helpSections(), { start: here }); this.invalidate();
  }
  palette() { this.modal = new Palette(this, this.#commands()); this.invalidate(); }
  /** The go-to dialog (/ or g): every session (attention first), host and view, fuzzy; full screen on a phone. */
  goto() {
    const items = [];
    const tree = this.tree();
    const seen = new Set();
    for (const a of tree.attention) { seen.add(a.key); items.push({ section: 'attention', weight: 12, glyph: glyphOf(a.state, { ascii: this.ascii }), glyphStyle: stateStyle(a.state), label: a.title, hint: `${a.folder ? `${a.folder} · ` : ''}${a.host}`, run: () => this.openStrip(a.strip) }); }
    for (const g of tree.groups) for (const s of g.sessions) if (!seen.has(s.key)) items.push({ section: 'sessions', weight: 10, glyph: glyphOf(s.state, { ascii: this.ascii }), glyphStyle: stateStyle(s.state), label: s.title, hint: `${s.folder ? `${s.folder} · ` : ''}${s.host}`, run: () => this.openStrip(s.strip) });
    for (const g of tree.groups) if (this.prefs.group === 'host') items.push({ section: 'hosts', glyph: glyphOf(g.state, { ascii: this.ascii }), glyphStyle: stateStyle(g.state), label: g.name, hint: g.offline ? 'offline' : `${g.sessions.length} agents`, run: () => { this.focus = 'sidebar'; this.sbCursor = g.key; this.folded.delete(g.key); this.invalidate(); } });
    this.workspaces.forEach((w, i) => { items.push({ section: 'views', label: w.title, hint: `${digitOf(i) ?? ''}  ${w.ask}`, run: () => this.go(w.id) }); if (w.subs.length > 1) for (const x of w.subs) items.push({ section: 'views', label: `${w.title} › ${x.title}`, hint: namesOf(w, x).join(', '), run: () => this.go(`${w.id}/${x.id}`) }); });
    items.push({ section: 'menu', label: 'Settings', run: () => this.go('settings') }, { section: 'menu', label: 'Keys (help)', run: () => this.help() }, { section: 'menu', label: 'Refresh the board', run: () => this.refreshBoardSoon(0, { toast: true }) }, { section: 'menu', label: 'Quit', run: () => this.quit() });
    this.modal = new Palette(this, items, { title: this.L?.phone ? 'switch' : 'go to', width: 72, full: Boolean(this.L?.phone), sections: true });
    this.invalidate();
  }
  /** A new agent (n): a first prompt, the host (Tab) and the engine (Ctrl-E), then launch.start in a tmux window. */
  newAgent() {
    const hosts = ['local', ...(this.hosts ?? []).map((x) => x.name).filter((x) => x !== 'local')];
    const near = this.overlay?.strip?.() ?? this.selectedStrip();
    const host = near?.host && near.host !== this.frontHost ? near.host : 'local';
    this.modal = new LaunchPrompt(this, {
      title: 'New agent', hosts, host, engine: near?.engine && near.engine !== 'shell' ? near.engine : 'claude', cwd: near?.cwd ?? null,
      onLaunch: async ({ text, host: h, engine, cwd }) => {
        const args = { engine, mode: 'tmux', prompt: text, ...(cwd ? { cwd } : {}), ...(h && h !== 'local' ? { host: h } : {}) };
        this.toast(`launching ${engine} on ${this.hostLabel(h)}…`, 'dim', 4000);
        try {
          const out = await this.client.call('launch.start', args, { timeoutMs: 120_000 });
          if (out?.ok === false) { this.toast(`not launched: ${out.error ?? out.reason ?? 'unknown'}`, 'err'); return; }
          this.toast(`launched ${engine} on ${this.hostLabel(out?.gate?.movedTo ?? out?.placement?.host ?? h)}${out?.target ? ` in ${out.target}` : ''}`, 'ok', 5000);
          this.refreshBoardSoon(1500);
        } catch (e) { this.toast(`launch: ${e.message}`, 'err'); }
      },
    });
    this.invalidate();
  }
  /** The help sheet: the frame's and the session's keys from the key tables (keymap.js), then each workspace's own. */
  helpSections() {
    const ws = (id) => { const i = this.workspaces.findIndex((w) => w.id === id); const w = this.workspaces[i]; return `${i + 1} ${w.title}${w.subs.length > 1 ? ` (${w.subs.map((x) => x.title).join(' · ')})` : ''}`; };
    const out = tableHelp();
    out.push(['Mouse', [['click', 'a tab, a sub-view, a sidebar row, a strip, a tile, a chat item, a request button, a key hint'], ['click again', 'open it (Enter); on a request button or a dialog option: press it'], ['drag the │', 'the sidebar\'s width (22 to 44)'], ['hover', 'highlights what is under the pointer and previews it in the mode bar (it never selects)'], ['wheel', 'scroll (on the session tabs: the next tab)'], ['Shift-drag', 'select text in most terminals'], ['palette', `Mouse: ${this.term.mouse === false ? 'on' : 'off'}`]]]);
    out.push([ws('manager'), [['Enter', 'send'], ['Ctrl-J, Alt-Enter', 'new line'], ['↑ ↓', 'history'], ['PgUp PgDn', 'scroll the conversation'], ['Esc then w', 'answer what waits (←→ choose, digits Enter Esc press)'], ...COMMANDS.map(([c, a, d]) => [`${c}${a ? ` ${a}` : ''}`, d])]]);
    out.push([ws('agents'), [['', 'one agent selected across the sidebar, Lanes, List, Windows, Wall and Space'], ['< >  S-← S-→', 'previous / next sub-view'], ['Lanes j k', 'select a strip (answer keys work only on a strip you selected in Lanes)'], ['Lanes 1-9 Enter Esc', 'answer the selected waiting strip (sessions.answer, guarded by the screen hash)'], ['Enter / o', 'open the session'], ['r', 'reply with a message'], ['R', 'refresh'], ['List, Windows [ ]', 'previous / next host (a: live or all, agents only)'], ['Wall ←↓↑→ hjkl', 'move between tiles; + - density; z or a second click zooms, Esc unzooms'], ['Wall f / c', 'f: Active, Live, All; / filters; c: the panes as they are (input box, status line) and back'], ['Space', 'the fleet in 3D']]]);
    out.push([ws('prompts'), [['/', 'search the words (the daemon matches them)'], ['Enter', 'open the session the prompt was typed in'], ['y', 'copy the prompt (OSC 52)'], ['l', 'launch a new agent with it'], ['v', 'filter: Mine, Manager, Agents, Programs, Not mine, All'], ['m', 'mark the prompt mine or not mine (fleet-wide)'], ['[ ]', 'one host / every host'], ['j past the end', 'older prompts']]]);
    out.push([ws('work'), [['Pulls s t', 'scope, state'], ['Enter / o', 'open in the browser']]]);
    out.push([ws('fleet'), [['Hosts p', 'probe the host'], ['Stacks Enter', 'details'], ['Launch', 'profiles, models and credentials (read-only)']]]);
    out.push([ws('find'), [['Search /', 'type the query, Enter searches every machine'], ['Memory a s', 'all repos, status'], ['Events', 'the truth file, newest first']]]);
    out.push([ws('settings'), [['Enter', 'edit a setting (settings.set)'], ['Space', 'flip a yes/no'], ['u', 'remove an active mute']]]);
    out.push(['Tables', [['j k PgUp PgDn', 'move'], ['/', 'filter (Search: the query)'], ['Enter', 'open or details'], ['R', 'refresh']]]);
    return out;
  }
  #commands() {
    const items = [];
    const s = this.overlay;
    if (s) {
      items.push({ label: `Stop ${s.title}`, hint: 'sessions.interrupt · x · C-c on an empty prompt', run: () => s.stop() });
      if (s.win()) items.push({ label: `Term: ${s.title}'s pane`, hint: 't · keys go to the pane, C-] leaves', run: () => { s.setTab('term'); s.mode = 'term'; } });
      if (s.isLocal() && this.env.TMUX) items.push({ label: `Jump to ${s.title}'s tmux window`, hint: 'J', run: () => s.jump() });
    }
    items.push({ label: 'New agent', hint: 'n · launch.start in a tmux window', run: () => this.newAgent() });
    items.push({ label: 'Go to a session, host or view', hint: '/ g', run: () => this.goto() });
    this.workspaces.forEach((w, i) => {
      items.push({ label: `Go to ${w.title}`, hint: `${digitOf(i) ?? ''}  ${w.ask}`, run: () => this.go(w.id) });
      if (w.subs.length > 1) for (const x of w.subs) items.push({ label: `${w.title} › ${x.title}`, hint: namesOf(w, x).join(', '), run: () => this.go(`${w.id}/${x.id}`) });
    });
    const m = this.views.get('manager');
    items.push({ label: 'Manager: switch thread', hint: `now ${m.thread}`, run: () => { this.modal = new Prompt(this, { title: 'Thread', placeholder: 'main, or a name for an independent conversation', onSubmit: (t) => { this.go('manager'); m.command(`/thread ${t.trim()}`); } }); } });
    items.push({ label: 'Manager: threads', run: () => { this.go('manager'); m.threads(); } });
    items.push({ label: 'Manager: sweep now', run: () => { this.go('manager'); m.command('/sweep'); } });
    items.push({ label: 'Manager: status', run: () => { this.go('manager'); m.status(); } });
    items.push({ label: 'Manager: model and effort (DEFAULT vs EFFECTIVE)', hint: '/settings, /model, /effort', run: () => { this.go('manager'); m.command('/settings'); } });
    items.push({ label: 'Manager: look at the window I came from', run: () => { this.go('manager'); m.lookAt(null); } });
    for (const x of this.board.strips.slice(0, 80)) items.push({ label: `Open ${identityOf(x).primary}`, hint: `${STATE_WORDS[this.shownState(x)] ?? ''} · ${x.host === 'local' ? this.frontHost ?? 'local' : x.host}`, run: () => this.openStrip(x) });
    for (const x of ['local', ...this.hosts.map((y) => y.name).filter((n) => n !== 'local')]) items.push({ label: `Host ${this.hostLabel(x)}`, hint: 'for Agents › List and Windows', run: () => { this.host = x; const v = this.front(); if (v.def?.perHost) v.show({ hostChange: true }); this.toast(`host ${this.hostLabel(x)}`, 'dim', 1500); } });
    if (this.remoteFocus) items.push({ label: `Jump to ${oneLine(this.remoteFocus.name)}`, hint: `opened in ${this.remoteFocus.source} · Ctrl-O`, run: () => this.jumpToFocus() });
    items.push({ label: `Sidebar: group by ${this.prefs.group === 'host' ? 'project' : 'host'}`, hint: 'v', run: () => this.toggleGroup() });
    items.push({ label: this.prefs.collapsed ? 'Sidebar: open' : 'Sidebar: collapse to glyphs', hint: 'C-x b', run: () => this.toggleSidebar() });
    items.push({ label: 'Details panel', hint: 'C-x d', run: () => this.toggleDetails() });
    items.push({ label: this.zoomed ? 'Zoom out: the sidebar again' : 'Zoom: the main area alone', hint: 'C-x z', run: () => this.toggleZoom() });
    if (this.env.TMUX) items.push({ label: 'tmux: bind prefix + D to come back to this TUI', hint: 'for this tmux run (not written to ~/.tmux.conf)', run: () => this.bindBack('D') });
    items.push({ label: 'Refresh the board', run: () => this.refreshBoardSoon(0, { toast: true }) });
    items.push({ label: 'Redraw the screen', run: () => { this.screen.invalidate(); this.invalidate(); } });
    items.push({ label: this.term.mouse === false ? 'Mouse: on (click, hover and scroll in the TUI)' : 'Mouse: off (leave it to the terminal: select text, its own scrolling)', run: () => { this.term.setMouse?.(this.term.mouse === false); this.toast(`mouse ${this.term.mouse === false ? 'off' : 'on'}`, 'dim', 1500); } });
    if (this.popup) items.push({ label: 'Hide the manager', hint: 'q', run: () => this.hide() });
    items.push({ label: 'Quit', hint: this.popup ? 'ends this manager window' : 'q', run: () => this.quit() });
    return items;
  }

  // ------------------------------------------------------------ the frame's regions
  /** The sidebar's model as the board has it now (states as shown here: done is this client's). */
  tree() { return agentTree(this.board.strips, { state: (s) => this.shownState(s), group: this.prefs.group, hosts: this.prefs.group === 'host' ? this.board.hosts ?? [] : [], hostLabel: (h) => this.hostLabel(h), keep: this.openKey() }); }
  sidebarShown() { return Boolean(this.L && !this.L.phone && this.L.sidebar); }
  get detailsShown() { return Boolean(this.L?.details); }
  /** The rows the sidebar cursor moves through: the tree, then the attention list (its rows keyed a:<strip key>). */
  navRows(tree) { return [...treeRows(tree, this.folded).map((r) => ({ ...r, nav: r.key })), ...tree.attention.map((a) => ({ kind: 'attention', key: a.key, nav: `a:${a.key}`, item: a }))]; }
  #sidebarKey(ev) {
    const e = lookup('sidebar', ev); if (!e) return false;
    const r = SIDEBAR_ACTIONS[e.action]?.(this, ev);
    this.invalidate(); return r !== false;
  }
  /** The sidebar row under the cursor and its neighbours: { rows, i, cur, put(j) }. */
  sidebarCursor() {
    const rows = this.navRows(this.tree());
    const i = rows.findIndex((r) => r.nav === this.sbCursor);
    const put = (j) => { const r = rows[Math.max(0, Math.min(rows.length - 1, j))]; if (!r) return; this.sbCursor = r.nav; if (r.kind !== 'group') this.selectAgent(r.key); };
    return { rows, i, cur: rows[i] ?? null, put };
  }
  fold(key) { if (!key) return; if (this.folded.has(key)) this.folded.delete(key); else this.folded.add(key); this.saveLayout(); }
  /** A NAVIGATE action of the frame (keymap.js global table, GLOBAL_ACTIONS). */
  #global(action, ev = {}) { const f = GLOBAL_ACTIONS[action]; if (!f) return false; f(this, ev); return true; }
  /** Tab: the next region the keys go to (sidebar, main, details; the ones on screen). */
  cycleFocus(back = false) {
    const order = [...(this.sidebarShown() ? ['sidebar'] : []), 'main', ...(this.detailsShown ? ['details'] : [])];
    const i = Math.max(0, order.indexOf(this.focus));
    this.focus = order[(i + (back ? order.length - 1 : 1)) % order.length];
    if (this.focus === 'sidebar' && !this.sbCursor) this.sbCursor = this.openKey() ?? this.navRows(this.tree())[0]?.nav ?? null;
    this.invalidate();
  }
  toggleGroup() { this.prefs.group = this.prefs.group === 'host' ? 'project' : 'host'; this.saveLayout(); this.toast(`the sidebar groups by ${this.prefs.group}`, 'dim', 1500); }
  toggleSidebar() { if (this.L?.phone) { this.toast('no sidebar on a screen this narrow: / switches', 'dim', 2000); return; } this.prefs.collapsed = !this.prefs.collapsed; if (this.focus === 'sidebar' && this.prefs.collapsed) this.focus = 'main'; this.saveLayout(); this.invalidate(); }
  toggleDetails() { if (this.L && this.L.cols >= 120) { this.prefs.details = !this.prefs.details; this.saveLayout(); } else this.detailsOverlay = !this.detailsOverlay; this.invalidate(); }

  /** The agents in sidebar order (the tree, folded groups included): what prefix j/k and 1-9 walk. */
  agentOrder() { return this.tree().groups.flatMap((g) => g.sessions); }
  /** Open the agent n places from the open one (or the sidebar cursor) in sidebar order. */
  stepAgent(n) {
    const list = this.agentOrder(); if (!list.length) { this.toast('no agents on the board yet', 'dim', 2000); return; }
    const here = this.openKey() ?? this.sbCursor?.replace(/^a:/, '') ?? null;
    const i = list.findIndex((s) => s.key === here);
    const next = list[i < 0 ? (n > 0 ? 0 : list.length - 1) : (i + n + list.length) % list.length];
    this.openStrip(next.strip);
  }
  /**
   * Jump to an agent's real tmux window (the owner's favourite: full fidelity), when this TUI runs inside tmux on the
   * agent's own machine and the window is on this tmux server. Otherwise its terminal opens here (orOpen) or a toast
   * says why. tmux's own prefix + L (switch-client -l) comes back; the palette can bind a key for it.
   */
  jumpTo(strip, { orOpen = false } = {}) {
    const open = (why) => { if (orOpen && strip) { this.openStrip(strip); if (why) this.toast(`${why}: its terminal here`, 'dim', 3000); } else if (why) this.toast(why, 'wait', 5000); };
    const target = strip?.tmux ?? null;
    if (!target) return open('no tmux window (a headless session)');
    if (hostKey(strip.host, this.frontHost) !== 'local') return open(`on ${strip.host}: only the mirror reaches it`);
    if (!this.env.TMUX) return open('this TUI is not inside tmux');
    // A popup's own tmux client is attached to the popup's session, so switch-client would move the popup, not you.
    if (this.popupSession) return open('a popup cannot jump (close it, then C-x o)');
    const win = winTarget(target); const pane = String(target).match(/%\d+$/)?.[0] ?? null;
    this.#tmux(['display-message', '-p', '-t', win, '#{session_name}']).then(
      () => this.#tmux(['switch-client', '-t', win])
        .then(() => { if (pane) this.#tmux(['select-pane', '-t', pane]).catch(() => {}); this.#tmux(['display-message', '-d', '4000', 'drover: tmux prefix + L comes back to the TUI']).catch(() => {}); this.toast(`jumped to ${win}`, 'ok', 3000); })
        .catch((e) => open(`could not switch to ${win}: ${oneLine(e.message)}`)),
      () => open(`${win} is not on this tmux server`));
  }
  /** Opt-in: bind tmux prefix + key to come back to this TUI's window (for this tmux server's run, not ~/.tmux.conf). */
  bindBack(key = 'D') {
    if (!this.env.TMUX || !this.env.TMUX_PANE) { this.toast('this TUI is not inside tmux', 'wait'); return; }
    this.#tmux(['display-message', '-p', '-t', this.env.TMUX_PANE, '#{session_name}:#{window_id}'])
      .then((t) => this.#tmux(['bind-key', key, 'switch-client', '-t', t.trim()]).then(() => this.toast(`tmux prefix + ${key} now comes back here`, 'ok', 5000)))
      .catch((e) => this.toast(`could not bind: ${oneLine(e.message)}`, 'err'));
  }
  toggleZoom() { this.zoomed = !this.zoomed; if (this.zoomed && this.focus !== 'main') this.focus = 'main'; this.invalidate(); }

  // ------------------------------------------------------------ keys
  #startLeader() { this.leader = { at: Date.now() }; clearTimeout(this.leaderTimer); this.leaderTimer = setTimeout(() => { this.leader = null; this.invalidate(); }, LEADER_MS); this.leaderTimer.unref?.(); this.invalidate(); }
  /** ctrl+x <key>: what <key> does in NAVIGATE (the frame's keys first, then the view's, then the sidebar's). */
  #leaderKey(ev) {
    clearTimeout(this.leaderTimer); this.leader = null;
    if (ev.id === 'escape') { this.invalidate(); return; }
    const p = lookup('prefix', ev, { leader: true });
    if (p) { PREFIX_ACTIONS[p.action]?.(this, ev); this.invalidate(); return; }
    const g = lookup('global', ev, { leader: true });
    if (g) { this.#global(g.action, ev); this.invalidate(); return; }
    const v = this.front();
    if (this.focus === 'sidebar' && this.#sidebarKey(ev)) return;
    if (v.navKey) { if (v.navKey(ev)) { this.invalidate(); return; } }
    else if (!v.inputActive && v.key(ev)) { this.invalidate(); return; }
    if (this.#sidebarKey(ev)) return;
    this.toast(`C-x ${ev.id}: nothing`, 'dim', 1500);
  }
  /** C-c with nothing left to clear or stop: twice to quit (hide, in a popup). */
  #ctrlCQuit() {
    if (Date.now() - this.ctrlCAt < 1500) return this.popup ? this.hide() : this.quit();
    this.ctrlCAt = Date.now(); this.toast(`C-c again to ${this.popup ? 'hide' : 'quit'}`, 'dim', 1500);
  }
  key(ev) {
    if (ev.name === 'mouse') { this.mouse(ev); return; }
    const v = this.front();
    // An Alt-key is usually ESC and a key that arrived in one read (typed fast, or joined by tmux or ssh): only a
    // text box's word moves (Alt-B, Alt-F) are taken as Alt. In the terminal tab an Alt key goes to the pane as it is.
    const one = ev.ch ?? (String(ev.name ?? '').length === 1 ? ev.name : null);
    if (ev.alt && one && !ev.ctrl && !(WORD_MOVES.has(ev.id) && (this.modal || v.inputActive)) && !(v === this.overlay && v.mode === 'term')) {
      this.key({ name: 'escape', id: 'escape', ctrl: false, alt: false, shift: false });
      this.key({ ...ev, alt: false, id: one, name: one, ch: one });
      return;
    }
    // Esc then Tab in one read is Alt-Tab, which means nothing here: it is the two keys.
    if ((ev.id === 'M-tab' || ev.id === 'M-S-tab') && !(v === this.overlay && v.mode === 'term')) {
      this.key({ name: 'escape', id: 'escape', ctrl: false, alt: false, shift: false });
      this.key({ name: 'tab', id: ev.id === 'M-tab' ? 'tab' : 'S-tab', ctrl: false, alt: false, shift: ev.id !== 'M-tab' });
      return;
    }
    if (this.modal) { this.modal.key(ev); this.invalidate(); return; }
    if (this.leader) { this.#leaderKey(ev); return; }
    const inTerm = v === this.overlay && v.mode === 'term';
    // The prefix works in every mode: it is the way out of the terminal (ctrl+x twice sends one to the pane).
    if (ev.id === LEADER_KEY) { this.#startLeader(); return; }
    if (this.detailsOverlay && ev.id === 'escape') { this.detailsOverlay = false; this.invalidate(); return; }
    if (this.L?.phone && this.#phoneKey(ev, v)) return;
    if (ev.id === 'C-c') { if (v.ctrlC?.() ?? v.clearInput?.()) { this.invalidate(); return; } this.#ctrlCQuit(); return; }
    if (!inTerm) {
      if (ev.id === 'C-l') { this.#global('redraw'); return; }
      if (ev.id === 'C-z') { this.#global('suspend'); return; }
      if (ev.id === 'C-p') { this.palette(); return; }
      if (ev.id === 'C-o' && this.remoteFocus) { this.jumpToFocus(); this.invalidate(); return; }
      if (ev.id === 'f1') { this.help(); return; }
    }
    if (this.focus === 'sidebar' && this.sidebarShown()) { if (this.#sidebarKey(ev)) return; }
    else if (this.focus === 'details' && this.detailsShown) { if (ev.id === 'escape' || ev.id === 'h') { this.focus = 'main'; this.invalidate(); return; } }
    else if (v.key(ev)) { this.invalidate(); return; }
    if (v.inputActive && this.focus === 'main') return;
    const g = lookup('global', ev);
    if (g) { this.#global(g.action, ev); return; }
    if (SUB_KEYS[ev.id] && !this.overlay) { this.cycleSub(SUB_KEYS[ev.id]); return; }
    if (ev.id === 'escape' || ev.id === 'backspace') { if (this.focus !== 'main') { this.focus = 'main'; this.invalidate(); } else if (this.overlay) this.closeOverlay(); }
  }

  // ------------------------------------------------------------ mouse
  /**
   * A mouse report: the bars, the sidebar (rows, its header, a drag on its rule resizes it), the details panel, and the
   * rest to the open dialog box or the front view with x and y counted from the view's own corner. A click is a left
   * button press; the wheel scrolls. Nothing a click presses differs from the key it stands for, so the keys' guards
   * hold for it too.
   */
  mouse(ev) {
    const { cols, rows } = this.term.size();
    if (cols < 40 || rows < 10) return;
    // A key that changed the view (a digit, Tab) may not be drawn yet: the hit regions and the view's own layout are the
    // last frame's, so a click right after would land on what the old view had there (a sub-tab of the workspace just
    // left). Draw first when the front view is not the one the last frame showed. Within one view nothing is redrawn
    // here, so a click on a strip still acts on exactly what was drawn (the answer guard's screen hash).
    if ((this.drawTimer && this.front() !== this.drawnView) || !this.L) { clearTimeout(this.drawTimer); this.drawTimer = null; this.draw(); }
    const L = this.L;
    if (ev.kind === 'move') { this.#move(ev, rows); return; }
    if (this.modal) { if (this.modal.mouse?.(ev)) this.invalidate(); return; }
    const click = ev.kind === 'down' && ev.button === 0;
    // The sidebar's rule: drag it to resize (22-44 columns), the width is kept.
    if (this.dragging) { if (ev.kind === 'drag' || ev.kind === 'down') { this.prefs.sidebar = Math.max(SIDEBAR.min, Math.min(SIDEBAR.max, ev.x)); this.invalidate(); } if (ev.kind === 'up') { this.dragging = false; this.saveLayout(); } return; }
    if (L.phone) { this.#phoneMouse(ev, rows); return; }
    if (ev.y === rows - 1) { const hit = click ? hitAt(this.footHits, ev.x) : null; if (hit) { hit.run(); this.invalidate(); } return; }
    const th = this.toastMsg && this.toastMsg.until > Date.now() ? this.toastHit : null;
    if (click && th && ev.y >= th.y0 && ev.y < th.y1 && ev.x >= th.x0 && ev.x < th.x1) { this.toastMsg = null; this.invalidate(); return; }   // a click dismisses a toast
    const region = regionAt(L, ev.x);
    if (region === 'rule:0' && click && !this.prefs.collapsed) { this.dragging = true; return; }
    if (region === 'sidebar') { this.#sidebarMouse(ev, click); return; }
    if (region === 'details' || (region === 'rule:1')) {
      if (click) { this.focus = 'details'; const h = this.detHits.find((x) => x.y === ev.y); if (h) { if (this.detFolded.has(h.section)) this.detFolded.delete(h.section); else this.detFolded.add(h.section); } this.invalidate(); }
      return;
    }
    const top = this.overlay ? 1 : 2;
    if (ev.y < top) { const bar = ev.y === 0 ? this.tabHits : this.subHits; const hit = click ? hitAt(bar, ev.x) : null; if (hit) { hit.run(); this.invalidate(); } return; }
    if (click) this.focus = 'main';
    if (this.front().mouse?.({ ...ev, x: ev.x - L.main.x, y: ev.y - top })) this.invalidate();
  }
  #sidebarMouse(ev, click) {
    if (ev.kind === 'wheel') { this.sbTop = Math.max(0, this.sbTop + ev.wheel); this.invalidate(); return; }
    if (!click) return;
    const h = this.sbHits.find((x) => x.y === ev.y);
    if (!h) { this.focus = 'sidebar'; this.invalidate(); return; }
    if (h.kind === 'header') { if (ev.x < 8) this.palette(); else this.go('agents/lanes'); return; }
    if (h.kind === 'expand') { this.toggleSidebar(); return; }
    if (h.kind === 'more-up') { this.sbTop = Math.max(0, this.sbTop - 5); this.invalidate(); return; }
    if (h.kind === 'more-down') { this.sbTop += 5; this.invalidate(); return; }
    if (h.kind === 'attention-head') { this.toggleGroup(); return; }
    this.focus = 'sidebar';
    const nav = h.kind === 'attention' ? `a:${h.key}` : h.key;
    if (h.kind === 'group') { this.sbCursor = nav; this.fold(h.key); this.invalidate(); return; }
    // A click selects; a click on the selected row opens it (herder: the action fires on the second tap).
    if (this.sbCursor === nav) { const s = this.board.strips.find((x) => stripKey(x) === h.key); if (s) this.openStrip(s); return; }
    this.sbCursor = nav; this.selectAgent(h.key); this.invalidate();
  }
  #barAt(y, rows) { return y === 0 ? this.tabHits : y === 1 && !this.overlay ? this.subHits : y === rows - 1 ? this.footHits : null; }
  /**
   * The pointer moved (mode 1003, no button): remember where, and redraw only when what is under it changed (a bar
   * entry, a sidebar row, or whatever the view says changed: its mouse() returns true). Motion comes hundreds of times
   * a second; a move that changes nothing draws nothing. Hover never selects.
   */
  #move(ev, rows) {
    this.hover = { x: ev.x, y: ev.y };
    let changed = false;
    if (this.modal) { if (this.modal.mouse?.(ev)) changed = true; }
    else {
      const L = this.L;
      const region = L && !L.phone ? regionAt(L, ev.x) : 'main';
      const bar = ev.y === rows - 1 || region === 'main' ? this.#barAt(ev.y, rows) : null;
      const key = bar ? `${ev.y === rows - 1 ? 'f' : ev.y}:${hitAt(bar, ev.x)?.g ?? '-'}` : region === 'sidebar' ? `s:${ev.y}` : null;
      if (key !== this.barHover) { this.barHover = key; changed = true; }
      if (region === 'main' && L && this.front().mouse?.({ ...ev, x: ev.x - (L.phone ? 0 : L.main.x), y: ev.y - (L.phone ? 3 : this.overlay ? 1 : 2) })) changed = true;
    }
    if (changed) this.invalidate();
  }
  /** Whether the pointer is on column x of screen row y (the bars ask, as they draw). */
  hovered(x0, x1, y) { const h = this.hover; return Boolean(h) && h.y === y && h.x >= x0 && h.x < x1; }

  // ------------------------------------------------------------ the phone (64 columns or fewer)
  /** The phone's buttons: [{ label, ev | run }], the same hint list the mode bar shows, plus switch at the top. */
  #phoneButtons(v) {
    const pairs = []; const segs = this.modal ? this.modal.hints() : v.hints?.() ?? [];
    for (let i = 0; i < segs.length; i++) if (segs[i][1] === 'barKey') pairs.push([segs[i][0], String(segs[i + 1]?.[0] ?? '').trim()]);
    const out = pairs.map(([k, w]) => ({ label: `${k} ${w}`.trim(), ev: hintKey(k) })).filter((b) => b.ev);
    if (this.overlay) out.push({ label: '< back', run: () => this.closeOverlay() });
    out.push({ label: ': cmd', run: () => this.palette() });
    return out;
  }
  /** Tab and Shift-Tab move the focus along the button bar (switch is the first stop for Shift-Tab), Enter presses it. */
  #phoneKey(ev, v) {
    const n = this.#phoneButtons(v).length;
    if ((ev.id === 'tab' || ev.id === 'S-tab') && !(v.inputActive && v.composer && /^\/\S*$/.test(v.composer.value ?? ''))) {
      // -1: no focus; 0: switch; 1..n: the bar.
      const total = n + 1;
      if (ev.id === 'tab') this.phoneFocus = this.phoneFocus < 0 ? 1 : (this.phoneFocus + 1) % total;
      else this.phoneFocus = this.phoneFocus < 0 ? 0 : (this.phoneFocus - 1 + total) % total;
      this.invalidate(); return true;
    }
    if (this.phoneFocus >= 0 && ev.id === 'enter') {
      const f = this.phoneFocus; this.phoneFocus = -1;
      if (f === 0) this.goto(); else { const b = this.#phoneButtons(v)[f - 1]; if (b?.run) b.run(); else if (b?.ev) this.key({ ...b.ev }); }
      this.invalidate(); return true;
    }
    if (this.phoneFocus >= 0 && ev.id === 'escape') { this.phoneFocus = -1; this.invalidate(); return true; }
    if (this.phoneFocus >= 0) this.phoneFocus = -1;
    return false;
  }
  #phoneMouse(ev, rows) {
    const click = ev.kind === 'down' && ev.button === 0;
    if (ev.y <= 1) { if (click && hitAt(this.phoneHits, ev.x)) this.goto(); return; }
    if (ev.y === rows - 1) { const hit = click ? hitAt(this.footHits, ev.x) : null; if (hit) { hit.run(); this.invalidate(); } return; }
    if (ev.y === 2) return;
    if (this.front().mouse?.({ ...ev, y: ev.y - 3 })) this.invalidate();
  }

  // ------------------------------------------------------------ drawing
  /** Ask for a frame; frames are coalesced (a streaming reply asks many times a second). */
  invalidate() {
    if (this.drawTimer) return;
    const wait = Math.max(0, 16 - (Date.now() - this.lastDraw));
    this.drawTimer = setTimeout(() => { this.drawTimer = null; this.draw(); }, wait);
  }
  draw() {
    if (!this.term.active) return;
    this.lastDraw = Date.now();
    const { cols, rows } = this.term.size();
    if (cols < 40 || rows < 10) { this.screen.draw([[[' make the window bigger (40x10 at least)', 'bold']]], { rows, cols }); return; }
    const L = layout(cols, rows, { sidebar: this.prefs.sidebar, collapsed: this.prefs.collapsed, details: this.prefs.details, zoom: this.zoomed });
    this.L = L; this.ascii = L.phone || /^ascii$/i.test(this.env.DROVER_TUI_GLYPHS ?? '');
    if (this.focus === 'sidebar' && !L.sidebar) this.focus = 'main';
    if (this.focus === 'details' && !L.details) this.focus = 'main';
    const v = this.front();
    this.drawnView = v;
    if (L.phone) return this.#drawPhone(L, v, cols, rows);
    const head = [this.#tabBar(L)];
    if (!this.overlay) head.push(this.#subBar(L));
    const bodyH = L.body - head.length;
    let body;
    try { body = v.render(L.main.w, bodyH); } catch (e) { body = [[[` this view failed to draw: ${e.message}`, 'err']]]; }
    const main = [...head, ...block(body, bodyH)];
    const parts = [];
    if (L.sidebar) parts.push({ rows: this.#sidebar(L), w: L.sidebar.w }, { rule: true, style: this.focus === 'sidebar' ? 'accent' : 'rule', char: this.ascii ? '|' : '│' });
    parts.push({ rows: main, w: L.main.w });
    if (L.details) parts.push({ rule: true, style: this.focus === 'details' ? 'accent' : 'rule', char: this.ascii ? '|' : '│' }, { rows: this.#details(L.details.w, L.body), w: L.details.w });
    const frame = compose(parts, L.body);
    frame.push(this.#modeBar(cols, v, rows - 1));
    if (this.detailsOverlay && !L.details) this.#detailsOverlay(frame, L, cols);
    this.#drawToast(frame, L, cols);
    let cursor = null;
    if (this.modal) { this.modal.overlay(frame, cols, rows); cursor = this.modal.cursor(); }
    else if (this.focus === 'main') { const c = v.cursor?.(); if (c) cursor = { row: c.row + head.length, col: L.main.x + Math.min(L.main.w - 1, c.col) }; }
    this.screen.draw(frame, { rows, cols, cursor });
  }
  #sidebar(L) {
    const tree = this.tree();
    const open = this.openKey();
    if (this.prefs.collapsed) { const r = stripRows(tree, { height: L.body, ascii: this.ascii, open }); this.sbHits = r.hits; return r.rows; }
    const att = attentionOf(this.board);
    const hoverY = this.hover && this.L && regionAt(this.L, this.hover.x) === 'sidebar' ? this.hover.y : null;
    const cursorKey = this.sbCursor?.startsWith('a:') ? null : this.sbCursor;
    const r = sidebarRows(tree, { width: L.sidebar.w, height: L.body, folded: this.folded, cursor: cursorKey, open, focused: this.focus === 'sidebar', ascii: this.ascii, group: this.prefs.group, attentionWord: attentionText(att, { split: false }), attentionStyle: att.count ? 'waitBold' : 'dim', hover: hoverY, top: this.sbTop, status: true });
    this.sbTop = r.top; this.sbHits = r.hits;
    // The cursor on an attention row: drawn on that row.
    if (this.focus === 'sidebar' && this.sbCursor?.startsWith('a:')) { const h = r.hits.find((x) => x.kind === 'attention' && `a:${x.key}` === this.sbCursor); if (h) { const row = r.rows[h.y]; r.rows[h.y] = { segs: Array.isArray(row) ? row : row.segs, bg: 'sel' }; } }
    return r.rows;
  }
  /** The session the details panel describes: the open one, else the sidebar's cursor, else the selected agent. */
  #detailsTarget() {
    if (this.overlay) { const o = this.overlay; return { strip: o.strip(), session: o.session ? { ...o.session, activity: o.row().activity } : null, window: o.window }; }
    const k = this.sbCursor?.replace(/^a:/, '') ?? null;
    const s = (k && this.board.strips.find((x) => stripKey(x) === k)) || this.selectedStrip();
    return s ? { strip: s, session: null, window: null } : null;
  }
  #details(w, h) {
    const t = this.#detailsTarget();
    const d = t ? detailsOf({ ...t, frontHost: this.frontHost }) : null;
    const { rows, hits } = detailsRows(d, w, { folded: this.detFolded, ascii: this.ascii, shownState: t?.strip ? this.shownState(t.strip) : null });
    this.detHits = hits;
    return block(rows, h);
  }
  /** Under 120 columns, ctrl+x d draws the details panel over the right of the main pane, under its tab bar, to the edge. */
  #detailsOverlay(frame, L, cols) {
    const w = Math.min(42, L.main.w - 4); const x = cols - w;
    const t = this.#detailsTarget();
    const d = t ? detailsOf({ ...t, frontHost: this.frontHost }) : null;
    const { rows } = detailsRows(d, w - 2, { folded: this.detFolded, ascii: this.ascii, shownState: t?.strip ? this.shownState(t.strip) : null });
    const head = ' details ── Esc or C-x d closes ';
    frame[1] = spliceRow(frame[1], x, [[`╭${truncate(head, w - 1)}${'─'.repeat(Math.max(0, w - 1 - strWidth(head)))}`, 'accent']], w, cols);
    for (let y = 2; y < L.body; y++) frame[y] = spliceRow(frame[y], x, [['│ ', 'accent'], ...fitRow(rows[y - 2] ?? [], w - 2)], w, cols);
  }
  #drawToast(frame, L, cols) {
    const t = this.toastMsg && this.toastMsg.until > Date.now() ? this.toastMsg : null;
    if (!t) return;
    const bar = this.ascii ? '|' : '┃';
    if (L.phone) { const y = L.rows - 2; frame[y] = fitRow([[`${bar} `, TOAST_STYLE[t.style] ?? 'toastBar'], [t.text, 'toastText']], cols); this.toastHit = { y, x0: 0, x1: cols }; return; }
    // Top right of the main pane, on the row under its tab bar (what is on the right there: the sub-view's question, the
    // session's engine and host), two cells in from the edge, blank cells around it so nothing under it shows through.
    const max = Math.max(20, Math.min(60, L.main.w - 6));
    const lines = wrap(t.text, max - 3).slice(0, 2);
    const w = Math.min(max, Math.max(...lines.map((l) => strWidth(l))) + 4);
    const x = L.main.x + L.main.w - w - 2;
    lines.forEach((l, i) => { const y = 1 + i; if (y < L.body) frame[y] = spliceRow(frame[y], x - 1, [[' ', null], [`${bar} `, TOAST_STYLE[t.style] ?? 'toastBar'], [l, 'toastText'], [' '.repeat(Math.max(0, w - 3 - strWidth(l))), 'toastText'], [' ', 'toastText'], ['  ', null]], w + 3, cols); });
    this.toastHit = { y0: 1, y1: 1 + lines.length, x0: x, x1: x + w };
  }
  /** The phone: a two-row header (the current session or view, where it is in the list, switch; the attention summary), one pane, the button bar. */
  #drawPhone(L, v, cols, rows) {
    const tree = this.tree();
    const sum = stateSummary(tree, { ascii: true });
    const all = tree.groups.flatMap((g) => g.sessions);
    const open = this.openKey();
    const pos = open ? all.findIndex((s) => s.key === open) : -1;
    const sw = ` ${pos >= 0 ? `${pos + 1}/${all.length}` : `${all.length}`} | switch `;
    const s = this.overlay ? this.overlay.strip() : null;
    const st = s ? this.shownState(s) : this.overlay ? this.overlay.state() : null;
    const title = this.overlay ? `${glyphOf(st ?? 'unknown', { ascii: true })} ${this.overlay.title} - ${this.hostLabel(this.overlay.t.host)}` : ` ${this.workspace().title}${this.workspace().subs.length > 1 ? ` > ${this.sub().title}` : ''}`;
    const room = cols - strWidth(sw) - 1;
    const r0 = [[` ${truncate(title, room - 1)}`, 'bold'], [' '.repeat(Math.max(1, room - strWidth(truncate(title, room - 1)))), null], [sw, this.phoneFocus === 0 ? 'buttonOn' : 'button']];
    const needs = sum.counts['needs-you'] ? '!' : ' ';
    const r1text = `${glyphOf(sum.state, { ascii: true })} ${sum.text}`;
    const r1 = [[` ${truncate(r1text, cols - 8)}`, stateStyle(sum.state)], [' '.repeat(Math.max(1, cols - 7 - strWidth(truncate(r1text, cols - 8)))), null], [`|  ${needs} `, needs === '!' ? 'stateAttention' : 'dim']];
    this.phoneHits = [{ x0: room, x1: cols }];
    const bodyH = rows - 4;
    let body;
    try { body = v.render(cols, bodyH); } catch (e) { body = [[[` this view failed to draw: ${e.message}`, 'err']]]; }
    const frame = [r0, r1, [['-'.repeat(cols), 'rule']], ...block(body, bodyH).map((r) => fitRow(r, cols))];
    // The button bar: the mode bar's hints as buttons; Tab moves the focus along it, Enter presses.
    const buttons = this.#phoneButtons(v);
    const segs = [[` ${this.#modeName(v)} `, BADGE[this.#modeName(v)] ?? 'badge'], [' ', null]]; const hits = []; let x = strWidth(segs[0][0]) + 1;
    buttons.forEach((b, i) => { const t = ` ${b.label} `; if (x + strWidth(t) > cols) return; segs.push([t, this.phoneFocus === i + 1 ? 'buttonOn' : 'button'], [' ', null]); hits.push({ x0: x, x1: x + strWidth(t), run: () => (b.run ? b.run() : this.key({ ...b.ev })) }); x += strWidth(t) + 1; });
    this.footHits = hits;
    frame.push(fitRow(segs, cols));
    this.#drawToast(frame, L, cols);
    let cursor = null;
    if (this.modal) { this.modal.overlay(frame, cols, rows); cursor = this.modal.cursor(); }
    else { const c = v.cursor?.(); if (c) cursor = { row: c.row + 3, col: Math.min(cols - 1, c.col) }; }
    this.screen.draw(frame, { rows, cols, cursor });
  }
  #tabBar(L) {
    const tabs = this.workspaces.map((w, i) => ({ id: w.id, text: ` ${digitOf(i) ? `${digitOf(i)} ` : ''}${w.title} ` }));
    if (this.overlay) tabs.push({ id: 'session', text: ` ▸ ${truncate(this.overlay.title, 28)} ` });
    const active = this.overlay ? tabs.length - 1 : this.ws;
    // The live word says what is true of the data (freshness): live only while the stream is open, the last read worked
    // and the payload is young; else reconnecting or how old. The attention number is the sidebar's header.
    const fr = freshnessOf(this.board, { stream: this.live });
    const live = { live: ['live', 'barOk'], reconnecting: ['reconnecting', 'barWait'], unauthorized: ['token rejected', 'barErr'], stale: [fr.text, 'barWait'], loading: [fr.text, 'barDim'] }[fr.state] ?? [fr.text, 'barDim'];
    const right = [[` ${live[0]} `, live[1]], [this.popup ? ` ${this.popup} manager ` : '', 'barDim']];
    // Without a sidebar header (collapsed), the name and the number sit at the start of the bar.
    const att = attentionOf(this.board);
    const head = this.prefs.collapsed ? [[' drover ', 'tabOn'], [att.count ? ` ${att.count} ` : '', 'barWait']] : [];
    const W = L.main.w;
    const room = W - head.reduce((s, [t]) => s + strWidth(t), 0) - right.reduce((s, [t]) => s + strWidth(t), 0) - 2;
    // Narrow: the tabs lose their trailing space (one space still parts them) before any is scrolled out of view.
    if (tabs.reduce((n, t) => n + strWidth(t.text), 0) > room) for (const t of tabs) t.text = t.text.trimEnd();
    // Show as many tabs as fit, the active one always, widening around it; the arrows take a column each only when
    // some tab is out of view.
    const all = tabs.reduce((n, t) => n + strWidth(t.text), 0) <= room + 2;
    let lo = all ? 0 : active, hi = all ? tabs.length - 1 : active, used = strWidth(tabs[active].text);
    for (let grew = !all; grew;) {
      grew = false;
      if (hi + 1 < tabs.length && used + strWidth(tabs[hi + 1].text) <= room) { hi++; used += strWidth(tabs[hi].text); grew = true; }
      if (lo > 0 && used + strWidth(tabs[lo - 1].text) <= room) { lo--; used += strWidth(tabs[lo].text); grew = true; }
    }
    const bar = this.#bar(0, L.main.x);
    for (const h of head) bar.put(h, h[1] === 'tabOn' ? () => this.palette() : () => this.go('agents/lanes'));
    if (!all) bar.put([lo > 0 ? '‹' : ' ', 'barDim'], lo > 0 ? () => this.#goTab(tabs[lo - 1].id) : null);
    for (let i = lo; i <= hi; i++) bar.put([tabs[i].text, i === active ? 'tabOn' : 'tab'], () => this.#goTab(tabs[i].id));
    if (!all) bar.put([hi < tabs.length - 1 ? '›' : ' ', 'barDim'], hi < tabs.length - 1 ? () => this.#goTab(tabs[hi + 1].id) : null);
    const pad = Math.max(0, L.main.x + W - bar.x - right.reduce((s, [t]) => s + strWidth(t), 0));
    bar.put([' '.repeat(pad), 'bar']);
    for (const seg of right) bar.put(seg, null);
    this.tabHits = bar.hits;
    return { segs: bar.segs, bg: 'bar' };
  }
  /** Segments put left to right on screen row y from column x0, each with a click region when it runs something, hovered when under the pointer. */
  #bar(y, x0 = 0) {
    const b = { x: x0, segs: [], hits: [], g: 0 };
    b.put = ([text, style], run, group) => {
      const w = strWidth(text);
      const g = group ?? b.g++;
      const on = Boolean(run) && w > 0 && this.hovered(b.x, b.x + w, y);
      if (run && w) b.hits.push({ x0: b.x, x1: b.x + w, run, g });
      b.segs.push([text, on ? hoverOf(style) : style]); b.x += w;
    };
    return b;
  }
  /** The workspace's sub-views (a click goes there; < > step through them), and the question it answers. */
  #subBar(L) {
    const w = this.workspace(); const cur = this.overlay ? null : this.sub();
    const bar = this.#bar(1, L.main.x);
    bar.put([' ', null]);
    if (w.subs.length > 1) for (const x of w.subs) bar.put([` ${x.title} `, x === cur ? 'subOn' : 'sub'], () => this.go(`${w.id}/${x.id}`));
    else bar.put([` ${w.title} `, cur ? 'subOn' : 'sub'], () => this.go(w.id));
    const ask = w.subs.length > 1 ? `${w.ask}  < > ` : w.ask;
    const room = L.main.x + L.main.w - bar.x - 1;
    if (room > 8) { const t = truncate(ask, room); bar.put([' '.repeat(Math.max(1, room - strWidth(t))), null]); bar.put([t, 'dim']); }
    this.subHits = bar.hits;
    return bar.segs;
  }
  /** A tab clicked: a workspace by id, or the open session's own tab (nothing to do, it is in front). */
  #goTab(id) { if (id !== 'session') this.go(id); }
  /** The mode the keys are in now: PROMPT, NAVIGATE, REQUEST, TERM, LEADER (or DIALOG while a box is open). */
  #modeName(v) {
    if (this.leader) return 'PREFIX';
    if (this.modal) return 'DIALOG';
    if (this.focus !== 'main') return 'NAVIGATE';
    return v.modeName?.() ?? (v.inputActive ? 'PROMPT' : 'NAVIGATE');
  }
  /**
   * The mode bar, on its own row: the mode badge, the keys that work now (a hint that names one key presses it when
   * clicked), and on the right what is hovered, else a focus another surface set, else each host's connection.
   */
  #modeBar(cols, v, y) {
    const mode = this.#modeName(v);
    const badge = [` ${mode} `, BADGE[mode] ?? 'badge'];
    let left;
    if (this.leader) left = hintsOf([...barHints('prefix'), ['g', 'go to'], ['b', 'sidebar'], ['?', 'help'], ['Esc', 'cancel']]);
    else if (this.modal) left = this.modal.hints();
    else if (this.focus === 'sidebar') left = hintsOf([...barHints('sidebar'), ['/', 'go to'], ['v', this.prefs.group === 'host' ? 'by project' : 'by host'], ['tab', 'focus']]);
    else if (this.focus === 'details') left = hintsOf([['tab', 'focus'], ['Esc', 'main'], ['C-x d', 'hide']]);
    else left = v.hints?.() ?? [];
    const hover = !this.modal ? oneLine(v.hoverPreview?.() ?? '') : '';
    const fh = !hover && !this.modal ? focusHint(this.remoteFocus) : null;
    const preview = hover || (fh ? `${fh}  (Ctrl-O jumps)` : '');
    const marks = preview ? [] : this.#hostMarks();
    const rightText = preview || marks.map(([t]) => t).join('');
    const rw = rightText ? Math.min(strWidth(rightText) + 2, Math.max(20, Math.floor(cols * 0.45))) : 0;
    const lw = Math.max(0, cols - rw - 1);
    // A hint's key and its words press that key when clicked (only hints that name one key: not j/k or 1-9); under
    // the pointer the whole hint is drawn in its hover style.
    const laid = []; let used = 1 + strWidth(badge[0]) + 1, key = null, g = -1;
    for (const [s, style] of left) {
      if (used >= lw) break;
      const x = truncate(s, lw - used); const w = strWidth(x);
      if (style === 'barKey') { key = hintKey(s); g++; } else if (style === 'barDim' || /^\s*(·\s*)?$/.test(s)) key = null;
      laid.push({ x, style, x0: used, x1: used + w, key, g: key ? g : null }); used += w;
    }
    const hits = laid.filter((l) => l.key && l.x1 > l.x0).map((l) => { const ev = l.key; return { x0: l.x0, x1: l.x1, g: l.g, run: () => this.key({ ...ev }) }; });
    const over = hits.find((h) => this.hovered(h.x0, h.x1, y));
    const leftSegs = laid.map((l) => [l.x, over && l.g === over.g ? hoverOf(l.style) : l.style]);
    this.footHits = hits;
    const pad = [' '.repeat(Math.max(0, cols - used - rw)), 'bar'];
    const right = preview ? [[` ${truncate(preview, rw - 2)} `, fh ? 'barWait' : 'barDim']] : marks;
    return { segs: [[' ', 'bar'], badge, [' ', 'bar'], ...leftSegs, pad, ...right], bg: 'bar' };
  }
  /** Each host's connection on the right of the mode bar: ● up, ◌ last known, ✗ not answering; the daemon when not the usual one. */
  #hostMarks() {
    const fr = freshnessOf(this.board, { stream: this.live });
    const out = [];
    if (fr.state !== 'live') out.push([` ${fr.text} `, fr.state === 'unauthorized' ? 'barErr' : 'barWait']);
    const where = this.client.base?.host && this.client.base.host !== '127.0.0.1:7337' ? this.client.base.host : null;
    if (where) out.push([` ${where} `, 'barDim']);
    for (const h of (this.board.hosts ?? []).slice(0, 8)) {
      const [g, st] = h.up === false ? [this.ascii ? 'x' : '✗', 'barErr'] : h.stale ? [this.ascii ? '~' : '◌', 'barWait'] : [this.ascii ? '*' : '●', 'barOk'];
      out.push([` ${g}`, st], [` ${this.hostLabel(h.name)}`, 'bar']);
    }
    if (out.length) out.push([' ', 'bar']);
    return out;
  }
}

/** [key, words] pairs as mode bar segments. */
function hintsOf(pairs) {
  const segs = [];
  pairs.filter(Boolean).forEach(([k, what], i) => { if (i) segs.push(['  ', 'barDim']); segs.push([k, 'barKey'], [` ${what}`, 'bar']); });
  return segs;
}

/**
 * The frame's NAVIGATE actions (keymap.js global table), by name: what each does, through the App's own methods.
 * test/tui-keymap.test.js holds the table and this map to the same names.
 */
export const GLOBAL_ACTIONS = {
  workspace: (app, ev) => { const w = app.workspaces[Number(ev.id) - 1]; if (w) app.go(w.id); },
  goto: (app) => app.goto(),
  palette: (app) => app.palette(),
  help: (app) => app.help(),
  focus: (app, ev) => app.cycleFocus(ev.id === 'S-tab'),
  group: (app) => app.toggleGroup(),
  new: (app) => app.newAgent(),
  sidebar: (app) => app.toggleSidebar(),
  details: (app) => app.toggleDetails(),
  jumpFocus: (app) => { if (app.remoteFocus) app.jumpToFocus(); app.invalidate(); },
  redraw: (app) => { app.screen.invalidate(); app.invalidate(); },
  suspend: (app) => { if (!app.popup) app.term.suspend(); },
  quit: (app) => (app.popup ? app.hide() : app.quit()),
};

/** The prefix's actions (ctrl+x then a key: keymap.js prefix table), herdr's way, from any mode. */
export const PREFIX_ACTIONS = {
  nextAgent: (app) => app.stepAgent(1),
  prevAgent: (app) => app.stepAgent(-1),
  agentN: (app, ev) => { const s = app.agentOrder()[Number(ev.id) - 1]; if (s) app.openStrip(s.strip); else app.toast(`no agent ${ev.id} in the sidebar`, 'dim', 2000); },
  jumpWindow: (app) => { const s = app.overlay?.strip?.() ?? app.board.strips.find((x) => stripKey(x) === app.sbCursor?.replace(/^a:/, '')) ?? null; if (!s) app.toast('open or pick an agent first', 'dim', 2000); else app.jumpTo(s); },
  navigate: (app) => { if (app.sidebarShown()) { app.focus = 'sidebar'; app.sbCursor = app.openKey() ?? app.sbCursor ?? app.navRows(app.tree())[0]?.nav ?? null; } else app.goto(); },
  chat: (app) => { const v = app.overlay; if (!v) { app.toast('open an agent first: its chat is a tab of it', 'dim', 2000); return; } v.setTab(v.tab === 'chat' ? (v.win() ? 'term' : 'chat') : 'chat'); v.mode = v.tab === 'term' ? 'term' : 'prompt'; app.focus = 'main'; },
  terminal: (app) => { const v = app.overlay; if (!v?.win()) { app.toast('no terminal: a headless session has none', 'dim', 2000); return; } v.setTab('term'); v.mode = 'term'; app.focus = 'main'; },
  zoom: (app) => app.toggleZoom(),
  stopTurn: (app) => { const v = app.overlay; if (!v) { app.toast('open an agent first', 'dim', 2000); return; } v.stop(); },
  request: (app) => { const v = app.overlay; if (v) CHAT_ACTIONS.request(v); },
  sendPrefix: (app) => { const v = app.overlay; if (v?.mode === 'term') v.key({ name: 'x', id: 'C-x', ctrl: true, alt: false, shift: false }); },
};

/** The sidebar's actions (keymap.js sidebar table) while it has the keys. false: the key was not for it after all. */
export const SIDEBAR_ACTIONS = {
  enter: (app) => {
    const { cur, put } = app.sidebarCursor();
    if (!cur) { put(0); return; }
    if (cur.kind === 'group') { app.fold(cur.key); return; }
    const s = cur.item?.strip ?? app.board.strips.find((x) => stripKey(x) === cur.key);
    if (s) app.jumpTo(s, { orOpen: true });
  },
  down: (app) => { const c = app.sidebarCursor(); c.put(c.i < 0 ? 0 : c.i + 1); },
  up: (app) => { const c = app.sidebarCursor(); c.put(c.i < 0 ? c.rows.length - 1 : c.i - 1); },
  first: (app) => app.sidebarCursor().put(0),
  last: (app) => { const c = app.sidebarCursor(); c.put(c.rows.length - 1); },
  open: (app) => {
    const { cur, put } = app.sidebarCursor();
    if (!cur) { put(0); return; }
    if (cur.kind === 'group') { app.fold(cur.key); return; }
    const s = cur.item?.strip ?? app.board.strips.find((x) => stripKey(x) === cur.key);
    if (s) app.openStrip(s);
  },
  back: (app) => { const { cur } = app.sidebarCursor(); if (cur?.kind === 'session') app.sbCursor = cur.group.key; else if (cur?.kind === 'group' && !app.folded.has(cur.key)) app.fold(cur.key); },
  fold: (app) => { const { cur } = app.sidebarCursor(); if (cur) app.fold(cur.kind === 'group' ? cur.key : cur.group?.key); },
  toMain: (app) => { app.focus = 'main'; },
};
