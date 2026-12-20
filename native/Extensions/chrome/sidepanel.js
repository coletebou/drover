// The side panel: Chat, one conversation at a time, or Prompts (ui/prompts.js: recent prompts from every machine,
// search, copy). In Chat the manager is pinned first in the picker and is the default when nothing waits.
// Transcripts render by the chat rule (lib/chat.js: tool calls grouped with their results, Markdown text, errors
// marked, no turn twice); a session waiting on a dialog gets an answer card with its own keys. Live over SSE (topics
// turn, manager, board, focus); polling is the fallback.
//
// It is a COMPANION surface (native/CONTRACT.md "Focus"): it follows the session another surface (the web UI, the Mac
// app, the terminal) has open, and tells the daemon which session the owner picked here.
// Honest status (lib/freshness.js): "Live" only while the stream is open, no request has failed and the data is under
// a minute old; otherwise it says what is true. Every panel has its own loading state (lib/loadstate.js), the boot
// reads run in parallel, and the last good board and transcript are painted at once on reopen (lib/panel-cache.js).
import { h, render, clear } from './ui/dom.js';
import { SESSION, LOCAL, normalizeSettings, connectionChanged, loadSettings } from './lib/settings.js';
import { targetSessions, normalizeBoard, engineLabel, followableClaude, workingStrip, managerState } from './lib/summary.js';
import { sessionUrl, managerUrl } from './lib/links.js';
import { replyState, panelPoll, replyTone, deliveryError } from './lib/board.js';
import { mergeTranscript, canIncrement, normalizeTurns, dedupeTurns, MAX_TURNS } from './lib/transcript.js';
import { chatItems } from './lib/chat.js';
import { answerPlan, pressKey, isUnknownOp } from './lib/answer.js';
import { requestPlan, answerRequest, receiptText, stopSession, isWorking, applyActivity } from './lib/request.js';
import { managerInit, managerReduce, managerBusy, MANAGER_ID, waitingText, catchUpDue, sweepNote, managerErrorText } from './lib/manager.js';
import { PANEL_TOPICS, routeEvent, honoursTopics } from './lib/topics.js';
import { normalizeBaseUrl } from './lib/api.js';
import { connectionState, createHealth } from './lib/freshness.js';
import { loadView, bootInParallel } from './lib/loadstate.js';
import { identityOf } from './lib/identity.js';
import { attentionCount, attentionSplit, ATTENTION_LABEL } from './lib/attention.js';
import { streamInit, streamReduce } from './lib/stream-health.js';
import { focusSourceFor, normalizeFocus, focusSetArgs, followDecision, followNote, isUnknownFocusOp, FRESH_FOCUS_MS } from './lib/focus.js';
import { buildCache, restoreCache } from './lib/panel-cache.js';
import { getClient, needsOptions } from './ext/client.js';
import { readSummary, onSummary, requestRefresh } from './ext/summary-store.js';
import { chatNodes } from './ui/chat.js';
import { answerButtons, answerStatus } from './ui/answer.js';
import { requestCard } from './ui/request.js';
import { approvalControls } from './ui/approval.js';
import { followSession } from './ext/follow.js';
import { promptsSection } from './ui/prompts.js';

const LIMIT = 120;
const POLL_MS = 5000;
const LIVE_POLL_MS = 15000;
const ANSWER_SHOWN_MS = 8000;
const CACHE_WRITE_MS = 1000;
const MANAGER_WAIT_MAX_MS = 900_000;

let ready = false;
let target = null;          // { host, id, name, engine }
let summaryEntry = null;
let board = null;           // normalizeBoard(native.board), null on a daemon without it
let tstate = null;          // transcript state (sessions)
let mgr = managerInit();    // the manager conversation (target manager)
let gen = 0;                // bumped on every target switch
let loading = false;        // a transcript read is in flight
let loadStartedAt = null;   // when that read started (elapsed seconds after 3 s)
let loadedOnce = false;     // this target's first read has finished (data or error)
let restored = false;       // tstate came from the cache: the first read is a full one, not an increment
let pending = false;
let conn = 'polling';       // 'live' | 'polling': is the stream open
let sh = streamInit();      // what the stream is doing (open, retrying, rejected)
let legacy = false;
let frontHost = null;       // the daemon's own name (its hello): activity events name its sessions' host by it
let reply = replyState(null, { type: 'edit' });
let loadError = null;       // { message, options, gone }
let answer = null;          // { pressing?, message?, error?, hash?, at } for the target
let answersSupported = true;
let sse = null;
let debounce = null;
let origin = null;
let streamClient = null;
let connectionGen = 0;
const follower = followSession();
let blockedHash = null;
let approvalCard = null;
let lastPoll = 0;
let lastBoard = 0;          // when the board was last read or pushed
let boardFailedAt = 0;      // when reading it last failed
let boardInFlight = false;
let boardStartedAt = null;
let boardLoadedOnce = false;
let boardFromCache = false;
let myActor = 'chrome';
let loadedAny = false;      // something is on screen (read or restored): "Connecting…" is over
let following = true;       // follow other surfaces' focus
let lastFocus = null;       // the last focus another surface set
let focusSupported = true;  // the daemon has focus.set
let mgrSentAt = null;       // when the manager question was sent (the elapsed timer)
let lastMgrEvent = 0;
let flashNote = null;       // { text, error, at }: a short outcome line (sweep progress)
let pickerSig = '';
let pickerBusy = false;
let pickerDirty = false;
let cacheOrigin = null;
let cacheState = null;
let cacheTimer = null;
const bootAt = Date.now();
const health = createHealth();
const chatState = { open: new Set(), full: new Set() };

const same = (a, b) => a && b && a.host === b.host && a.id === b.id;
const isManager = (t) => t?.id === MANAGER_ID;
const keyOf = (s) => `${encodeURIComponent(s.host || 'local')}/${encodeURIComponent(s.id)}`;
const mySource = () => focusSourceFor({ actor: myActor });

/** The client with every op's outcome recorded, so the header can say a request failed or timed out. */
async function getTracked() {
  const r = await getClient();
  const client = {
    ...r.client,
    op: async (name, args, o) => {
      try { const res = await r.client.op(name, args, o); health.ok(name); renderConn(); return res; }
      catch (e) { health.fail(name, e); renderConn(); throw e; }
    },
  };
  return { ...r, client };
}

// Static layout: the compose box is never rebuilt, so typed text survives everything.
let mode = 'chat';          // 'chat' | 'prompts'
const chatTab = h('button', { type: 'button', class: 'sp-tab', 'aria-pressed': 'true', onclick: () => setMode('chat', true) }, 'Chat');
const promptsTab = h('button', { type: 'button', class: 'sp-tab', 'aria-pressed': 'false', onclick: () => setMode('prompts', true) }, 'Prompts');
const tabs = h('div', { class: 'sp-tabs', role: 'group', 'aria-label': 'Section' }, chatTab, promptsTab);
const select = h('select', { id: 'picker' });
select.addEventListener('change', () => { pickerBusy = false; onPick(); renderPicker(); });
select.addEventListener('focus', () => { pickerBusy = true; });
select.addEventListener('blur', () => { pickerBusy = false; if (pickerDirty) renderPicker(); });
const connEl = h('span', { class: 'conn', role: 'status', 'aria-live': 'polite' });
const connRetry = h('button', { type: 'button', class: 'ghost sp-retry', hidden: true, onclick: () => retryAll() }, 'Retry');
const refreshBtn = h('button', { type: 'button', onclick: () => refresh(true) }, 'Refresh');
const openBtn = h('button', { type: 'button', onclick: openWeb }, 'Open in Drover');
const pickRow = h('div', { class: 'sp-pick' }, h('label', { for: 'picker' }, 'Session'), select);
const attnText = h('span', { class: 'sp-attn-text' });
const attnNext = h('button', { type: 'button', class: 'ghost', onclick: () => gotoAttention() }, 'Show');
const attnEl = h('div', { class: 'sp-attn', hidden: true, role: 'status' }, attnText, attnNext);
const followText = h('span', { class: 'sp-follow-text' });
const followBtn = h('button', { type: 'button', class: 'ghost', onclick: () => toggleFollowing() }, 'Stop following');
const followEl = h('div', { class: 'sp-follow', hidden: true, role: 'status', 'aria-live': 'polite' }, followText, followBtn);
const header = h('header', { class: 'sp-head' },
  h('div', { class: 'sp-actions' }, tabs, h('span', { class: 'spacer' }), connEl, connRetry),
  attnEl,
  followEl,
  pickRow,
  h('div', { class: 'sp-actions sp-chat-actions' }, refreshBtn, openBtn));
const notice = h('div', { class: 'sp-notice', hidden: true });
const log = h('div', { class: 'log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Transcript' });
const card = h('div', { class: 'answer-card', hidden: true, role: 'region', 'aria-label': 'Answer the dialog' });
const input = h('textarea', { id: 'msg', rows: '3', placeholder: 'Message', oninput: onEdit, onkeydown: onKey });
const sendBtn = h('button', { type: 'button', class: 'primary', onclick: () => send() }, 'Send');
// Stop: while the session works (one session: sessions.interrupt, Escape into its pane on an older daemon).
const stopBtn = h('button', { type: 'button', class: 'stop', hidden: true, title: 'Stop the running turn', onclick: () => stop() }, 'Stop');
// Send anyway: after a refusal that was not about a request (the session's input box held text, a dialog was drawn).
const forceBtn = h('button', { type: 'button', class: 'force', hidden: true, title: 'Deliver it anyway', onclick: () => send({ force: true }) }, 'Send anyway');
const status = h('span', { class: 'compose-status', role: 'status', 'aria-live': 'polite' });
const composeLabel = h('label', { for: 'msg' }, 'Message');
const compose = h('form', { class: 'compose', onsubmit: (e) => e.preventDefault() },
  composeLabel, input, h('div', { class: 'compose-row' }, status, stopBtn, forceBtn, sendBtn));
const prompts = promptsSection({
  getClient: getTracked,
  openTab: (url) => chrome.tabs.create({ url }),
  board: () => board,
  openSession: (strip) => { setMode('chat', true); if (!same(strip, target)) setTarget({ host: strip.host || 'local', id: strip.id, name: strip.name ?? '', engine: strip.engine ?? '' }, 'user'); },
  openOptions: () => chrome.runtime.openOptionsPage(),
  needsOptions,
});
render(document.getElementById('app'), header, notice, log, card, compose, prompts.el);

/** Chat or Prompts: one shows, the other hides (the chat keeps its state, the compose box its text). */
function setMode(m, persist) {
  mode = m === 'prompts' ? 'prompts' : 'chat';
  const chat = mode === 'chat';
  chatTab.setAttribute('aria-pressed', String(chat));
  promptsTab.setAttribute('aria-pressed', String(!chat));
  for (const el of [pickRow, header.querySelector('.sp-chat-actions'), log, compose]) el.hidden = !chat;
  if (chat) { renderNotice(); renderCard(); } else { notice.hidden = true; card.hidden = true; }
  if (chat) { prompts.hide(); if (target?.engine === 'grok') refresh(false); } else prompts.show();
  followTarget();
  if (persist && !detached) chrome.storage.session.set({ [SESSION.PANEL_MODE]: mode });
}

function openOptions() { chrome.runtime.openOptionsPage(); }

async function getOrigin() {
  if (origin) return origin;
  try { origin = (await getClient()).client.origin; } catch { /* null */ }
  return origin;
}
async function openWeb() {
  const o = await getOrigin();
  if (!o) return openOptions();
  if (isManager(target)) chrome.tabs.create({ url: managerUrl(o) });
  else if (target) chrome.tabs.create({ url: sessionUrl(o, target) });
}

// ---- what is on the board ----

/** The manager block of the board (else the summary): host, up, reachable. */
const managerBlock = () => board?.manager ?? summaryEntry?.data?.manager ?? null;

/** Where the manager's ops go: where it was last seen now, else where this target was opened. */
function managerHostFor(t) {
  const m = managerBlock();
  const host = m?.host ?? (t?.host && t.host !== 'local' ? t.host : null);
  return host && host !== 'local' ? { host } : {};
}

/** The manager entry: known from the board, else from the summary; null when this daemon has no manager. */
function managerEntry() {
  const m = managerBlock();
  if (!m) return null;
  return { host: m.host || 'local', id: MANAGER_ID, name: 'Manager', engine: 'openclaw', up: Boolean(m.up), state: 'manager', reachable: m.reachable, hostKnown: m.host !== null };
}

/** The ids the daemon says need the owner (`attention.items`), keyed host+id. */
function attentionMap() {
  const a = board?.attention ?? summaryEntry?.data?.attention ?? null;
  return new Map((a?.items ?? []).map((i) => [`${i.host}\u0000${i.id}`, i]));
}

/** Waiting, then stalled, then working, then recent idle sessions: from the board when there is one, else the summary. */
function sessionList() {
  const attn = attentionMap();
  if (board) {
    const lanes = { wait: [], stalled: [], work: [], idle: [] };
    const seen = new Set();
    for (const s of board.strips) {
      if (s.id === MANAGER_ID) continue;
      const item = attn.get(`${s.host}\u0000${s.id}`);
      seen.add(`${s.host}\u0000${s.id}`);
      const lane = s.lane === 'wait' ? 'wait' : item ? 'stalled' : s.lane;
      lanes[lane].push({ ...s, state: lane === 'wait' ? 'waiting' : lane === 'stalled' ? 'stalled' : lane === 'work' ? 'working' : 'idle', attention: item ?? null });
    }
    // Needs the owner but is not on the board strips: still reachable from here.
    for (const [k, i] of attn) if (!seen.has(k)) lanes.stalled.push({ id: i.id, name: i.name, host: i.host, engine: i.engine, identity: i.identity, state: 'stalled', attention: i, headline: i.headline });
    return [...lanes.wait, ...lanes.stalled, ...lanes.work, ...lanes.idle.slice(0, 20)];
  }
  return targetSessions(summaryEntry?.data).map((s) => ({ ...s, ...(attn.get(`${s.host}\u0000${s.id}`) ? { attention: attn.get(`${s.host}\u0000${s.id}`) } : {}) }));
}

/** The board's (or summary's) view of the target: lane, dialog fields. */
function targetStrip() {
  if (!target || isManager(target)) return null;
  const s = board?.strips.find((x) => x.id === target.id && x.host === target.host);
  if (s) return s;
  const w = summaryEntry?.data?.waiting?.find((x) => x.id === target.id && x.host === target.host);
  if (w) return { ...w, lane: 'wait' };
  const k = summaryEntry?.data?.working?.find((x) => x.id === target.id && x.host === target.host);
  return k ? { ...k, lane: 'work' } : null;
}

// ---- picker ----
const PREFIX = { waiting: 'Waiting: ', stalled: 'Stalled: ', idle: 'Idle: ' };
/** One identity per session (lib/identity.js): title, then `folder · host`, then engine. */
function entryLabel(s) {
  const id = identityOf(s);
  return [
    `${PREFIX[s.state] ?? ''}${id.primary}`,
    id.secondary, engineLabel(s.engine), s.stale ? 'Last known' : '', s.statusStale ? 'Stale' : '', s.unread ? `${s.unread} unread` : '',
  ].filter(Boolean).join(' · ');
}

function pickerEntries() {
  const m = managerEntry();
  const list = sessionList();
  const opts = list.map((s) => ({ s, key: keyOf(s), label: entryLabel(s) }));
  if (target && !isManager(target) && !list.some((s) => same(s, target))) opts.unshift({ s: target, key: keyOf(target), label: entryLabel({ ...target, state: 'selected' }) });
  if (m || isManager(target)) {
    const ms = managerState(managerBlock());
    const where = m?.host && m.host !== 'local' ? ` · ${m.host}` : '';
    const suffix = ms.state === 'unreachable' ? ' (host unreachable)' : m && !m.up ? ' (not running)' : '';
    opts.unshift({ s: m ?? { ...target, name: 'Manager' }, key: 'manager', label: `Manager${suffix}${where}` });
  }
  return opts;
}

/**
 * The picker is rebuilt only when its options change, and never under an open dropdown: a board event that rebuilt it
 * mid-choice made picking a session a no-op (the list is replaced before the click lands).
 */
function renderPicker() {
  if (pickerBusy) { pickerDirty = true; return; }
  const opts = pickerEntries();
  const selected = target ? (isManager(target) ? 'manager' : keyOf(target)) : '';
  const sig = JSON.stringify([selected, opts.map((o) => [o.key, o.label])]);
  pickerDirty = false;
  select._map = new Map(opts.map((o) => [o.key, o.s]));
  if (sig === pickerSig) return;
  pickerSig = sig;
  render(select,
    !target ? h('option', { value: '' }, opts.length ? 'Choose a session' : 'No sessions') : null,
    opts.map((o) => h('option', { value: o.key }, o.label)));
  select.value = selected;
  select.disabled = !opts.length;
}

function onPick() {
  const s = select._map?.get(select.value);
  if (!s) return;
  if (isManager(s) ? !isManager(target) : !same(s, target)) {
    setTarget({ host: s.host || 'local', id: s.id, name: isManager(s) ? 'manager' : s.name ?? '', engine: s.engine ?? '' }, 'user');
  }
}

// ---- needs you ----
function renderAttention() {
  const data = board?.attention ? board : summaryEntry?.data;
  const a = data?.attention ?? null;
  // The daemon's number, never one counted here; a daemon without it gives the summary's waiting total.
  const n = a ? attentionCount(data) : Number.isFinite(summaryEntry?.data?.totals?.waiting) ? summaryEntry.data.totals.waiting : 0;
  attnEl.hidden = n <= 0 || mode !== 'chat';
  if (attnEl.hidden) return;
  const split = attentionSplit(data);
  attnText.textContent = `${n} ${n === 1 ? 'needs' : 'need'} you${split ? ` (${split})` : ''}`;
  attnNext.hidden = !(a?.items?.length) && !sessionList().some((s) => s.state === 'waiting');
}

/** Jump to the item that has waited longest (waiting first, then stalled; the daemon sends them in that order). */
function gotoAttention() {
  const items = (board?.attention ?? summaryEntry?.data?.attention)?.items ?? [];
  const i = items.find((x) => !same(x, target)) ?? items[0];
  const s = i ?? sessionList().find((x) => x.state === 'waiting');
  if (!s) return;
  setTarget({ host: s.host || 'local', id: s.id, name: s.name ?? '', engine: s.engine ?? '' }, 'user');
  flash(i ? ATTENTION_LABEL[i.kind] ?? '' : '', false);
}

// ---- focus: follow the surface the owner is looking at ----
function renderFollow() {
  const show = Boolean(lastFocus);
  followEl.hidden = !show;
  if (!show) return;
  followText.textContent = following ? followNote(lastFocus) : 'Not following other surfaces';
  followBtn.textContent = following ? 'Stop following' : 'Follow';
}

function toggleFollowing() {
  following = !following;
  if (!detached) chrome.storage.session.set({ [SESSION.PANEL_FOLLOW]: following });
  renderFollow();
  if (following && lastFocus) applyFocus(lastFocus, {});
}

/** Select the focused session and scroll to it (the log goes to its newest turn; the picker shows it). */
function applyFocus(raw, opts) {
  const f = normalizeFocus(raw);
  const d = followDecision(f, { source: mySource(), following, target, ...opts });
  if (f && f.source !== mySource()) { lastFocus = f; renderFollow(); }
  if (!d.follow) return false;
  const strip = isManager(f) ? null : board?.strips.find((x) => x.id === f.id && x.host === f.host);
  const t = f.id === MANAGER_ID
    ? { host: managerBlock()?.host || f.host, id: MANAGER_ID, name: 'manager', engine: 'openclaw' }
    : { host: f.host, id: f.id, name: f.name || strip?.name || '', engine: strip?.engine ?? '' };
  pickerBusy = false;
  setTarget(t, 'follow');
  select.scrollIntoView?.({ block: 'nearest' });
  return true;
}

/** The owner picked this session here: tell the daemon so the other surfaces can follow. Quiet where it is missing. */
async function announceFocus(t) {
  if (!focusSupported || !t?.id) return;
  const myGen = connectionGen;
  try {
    const { client } = await getTracked();
    if (myGen !== connectionGen) return;
    await client.op('focus.set', focusSetArgs(isManager(t) ? { ...t, host: managerBlock()?.host || t.host, name: 'Manager' } : t, mySource()));
  } catch (e) { if (isUnknownFocusOp(e)) focusSupported = false; }
}

async function readFocus() {
  if (!focusSupported) return null;
  try {
    const { client } = await getTracked();
    return normalizeFocus(await client.op('focus.get', {}));
  } catch (e) { if (isUnknownFocusOp(e)) focusSupported = false; return null; }
}

// ---- target ----
/** `via`: 'boot' (a restored or default pick), 'user' (the owner chose it here: tells the daemon), 'follow' (another surface did). */
function setTarget(t, via = 'boot', { restore = null } = {}) {
  gen++;
  target = t;
  tstate = null;
  mgr = managerInit();
  loadError = null;
  loading = false;
  loadStartedAt = null;
  loadedOnce = false;
  restored = false;
  pending = false;
  answer = null;
  blockedHash = null;
  approvalCard = null;
  mgrSentAt = null;
  flashNote = null;
  chatState.open.clear();
  chatState.full.clear();
  reply = replyState(null, { type: 'edit' });
  if (restore?.turns?.length) {
    // What was on screen last time, until the read below brings the truth.
    if (isManager(t)) mgr = { ...managerInit(), turns: restore.turns.map((x) => ({ ...x, local: false })) };
    else { tstate = { turns: restore.turns, offset: restore.offset ?? 0, engine: restore.engine ?? null, headless: Boolean(restore.headless), changed: false }; restored = true; }
    loadedAny = true;
  }
  // Only the owner's own pick is remembered (and shared with other panel windows). A followed focus is not: each
  // window follows it from its own stream, and the next open asks the daemon where the owner is looking.
  if (via === 'user' && !detached && t) chrome.storage.session.set({ [SESSION.PANEL_TARGET]: t });
  composeLabel.textContent = isManager(t) ? 'Ask the manager' : 'Message';
  input.placeholder = isManager(t) ? 'Ask the manager' : 'Message';
  pickerSig = '';
  renderPicker();
  renderNotice();
  renderLog(true);
  renderCard();
  renderStatus();
  followTarget();
  if (t) refresh(false);
  if (via === 'user' && t) announceFocus(t);
}

function pickDefault() {
  // What waits comes first; with nothing waiting, the manager.
  const list = sessionList();
  const w = list.find((s) => s.state === 'waiting');
  if (w) return { host: w.host, id: w.id, name: w.name, engine: w.engine };
  const m = managerEntry();
  if (m) return { host: m.host, id: MANAGER_ID, name: 'manager', engine: 'openclaw' };
  const s = list[0];
  return s ? { host: s.host, id: s.id, name: s.name, engine: s.engine } : null;
}

/** Only a local interactive Claude transcript has a daemon-side turn follower. */
function followTarget() {
  const wants = followableClaude(target, targetStrip(), tstate, conn === 'live' && mode === 'chat');
  follower.update(streamClient, wants ? target.id : null);
}

// ---- transcript ----
async function refresh(manual) {
  if (!target) return;
  if (loading) { pending = true; return; }
  loading = true;
  loadStartedAt = Date.now();
  lastPoll = Date.now();
  const myGen = gen;
  const t = target;
  const first = restored;
  const since = !isManager(t) && !first && canIncrement(tstate) ? tstate.offset : undefined;
  try {
    const { client } = await getTracked();
    if (myGen !== gen) return;
    origin = client.origin;
    if (isManager(t)) {
      const res = await client.op('sessions.transcript', { id: MANAGER_ID, limit: LIMIT, ...managerHostFor(t) });
      if (myGen !== gen) return;
      mgr = managerReduce(mgr, { type: 'transcript', res });
      loadError = null;
      loadedAny = true;
      loadedOnce = true;
      loading = false;
      renderLog(false);
    } else {
      const engine = targetStrip()?.engine ?? tstate?.engine ?? t.engine;
      const args = { host: t.host, id: t.id, limit: LIMIT };
      if ((engine === 'grok' || t.id.startsWith('grok:')) && mode === 'chat' && !document.hidden) args.seenBy = myActor;
      if (since) args.since = since;
      // A read on another machine goes through this daemon and waits on that one: longer than a local read.
      const res = await client.op('sessions.transcript', args, { timeoutMs: t.host === 'local' ? 20_000 : 35_000 });
      if (myGen !== gen) return;
      const before = tstate;
      tstate = mergeTranscript(first ? null : tstate, res, { since });
      restored = false;
      followTarget();
      loadError = null;
      loadedAny = true;
      loadedOnce = true;
      loading = false;
      if (!before || tstate.changed || first) renderLog(!before);
    }
    renderNotice();
    saveCacheSoon();
  } catch (e) {
    if (myGen !== gen) return;
    const raw = String(e?.message ?? 'Could not load the transcript.');
    const msg = isManager(t) ? managerErrorText(raw, managerBlock()) : raw;
    const missing = !isManager(t) && (e?.status === 404 || /^session not found/i.test(raw));
    if (missing && targetStrip()?.kind === 'window') {
      tstate = mergeTranscript(null, { turns: [] });
      loadError = null;
    } else loadError = { message: msg, options: needsOptions(e), gone: missing, timeout: e?.timeout === true };
    loadedOnce = true;
    loading = false;
    renderNotice();
    renderLog(false);
  } finally {
    if (myGen === gen) {
      loading = false;
      if (pending) { pending = false; refresh(false); }
    }
  }
  if (manual) { requestRefresh(); loadBoard(); if (mode === 'prompts') prompts.refresh(); }
}

function scheduleRefresh() {
  clearTimeout(debounce);
  debounce = setTimeout(() => refresh(false), 400);
}

/** A live turn for the target: shown at once, deduped by its id against what the next read brings. */
function applyTurn(turn) {
  if (!tstate) { scheduleRefresh(); return; }
  const fresh = normalizeTurns([turn]);
  if (!fresh.length) return;
  tstate = { ...tstate, turns: dedupeTurns([...tstate.turns, ...fresh]).slice(-MAX_TURNS) };
  renderLog(false);
  // The read keeps the byte offset in step; it brings back what was just shown, deduped.
  scheduleRefresh();
}

function retryAll() {
  if (sh.rejected) { openOptions(); return; }
  health.reset();
  renderConn();
  restartStream();
  loadBoard();
  refresh(true);
}

function renderNotice() {
  const ms = managerState(managerBlock());
  const hostNote = isManager(target) && (ms.state === 'unreachable' || ms.state === 'unknown') ? ms.label : '';
  if ((!loadError && !hostNote) || mode !== 'chat') { notice.hidden = true; clear(notice); return; }
  notice.hidden = false;
  notice.className = `notice ${loadError ? 'error ' : ''}sp-notice`;
  notice.setAttribute('role', loadError ? 'alert' : 'status');
  const text = loadError ? (loadError.gone ? 'This session is no longer live.' : loadError.message) : hostNote;
  render(notice, text,
    loadError?.options ? h('div', { class: 'notice-actions' }, h('button', { type: 'button', onclick: openOptions }, 'Open options'))
      : loadError && !loadError.gone ? h('div', { class: 'notice-actions' }, h('button', { type: 'button', onclick: () => refresh(true) }, 'Retry'))
        : null);
}

/** The manager conversation as transcript turns for the chat rule. */
function managerTurns() {
  return mgr.turns.map((t) => ({ role: t.role, text: t.text, ts: t.ts, uuid: t.key, actor: t.actor, local: t.local, pending: t.pending || t.streaming, error: t.error ?? null, calls: [], tools: [] }));
}

/** The placeholder for a panel with nothing to draw: loading (with elapsed seconds), failed (Retry), or truly empty. */
function placeholder(view, emptyText, onRetry) {
  if (view.phase === 'loading' || view.phase === 'slow') {
    return h('div', { class: 'log-empty loading', role: 'status' },
      h('div', { class: 'skeleton', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
      h('p', {}, view.label));
  }
  if (view.phase === 'error') {
    return h('div', { class: 'log-empty' }, h('p', {}, loadError?.message ?? 'Could not load.'),
      loadError?.options ? h('button', { type: 'button', onclick: openOptions }, 'Open options') : h('button', { type: 'button', onclick: onRetry }, 'Retry'));
  }
  return h('p', { class: 'log-empty' }, emptyText);
}

function renderLog(forceBottom) {
  const near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  if (!target) {
    const bv = loadView({ hasData: false, inFlight: boardInFlight || !boardLoadedOnce, loadedOnce: boardLoadedOnce, error: boardFailedAt > lastBoard ? { message: 'board' } : null, startedAt: boardStartedAt ?? bootAt });
    // A board read that has not finished is loading, not "no session selected".
    const text = 'No session selected. Pick one from the list, or open it from the popup.';
    render(log, bv.phase === 'error' ? h('div', { class: 'log-empty' }, h('p', {}, 'Could not read the board.'), h('button', { type: 'button', onclick: () => loadBoard() }, 'Retry')) : placeholder(bv, text, () => loadBoard()));
    return;
  }
  let items;
  if (isManager(target)) {
    const busy = managerBusy(mgr);
    const streamingText = mgr.turns.some((t) => t.role === 'assistant' && (t.pending || t.streaming) && t.text);
    items = chatItems(managerTurns(), { working: busy && !streamingText, me: myActor, owner: summaryEntry?.data?.owner });
    if (!mgr.turns.length) {
      const v = loadView({ hasData: false, inFlight: loading, loadedOnce, error: loadError, startedAt: loadStartedAt });
      render(log, placeholder(v, 'Ask the manager anything about the fleet.', () => refresh(true)));
      return;
    }
  } else {
    const turns = tstate?.turns ?? [];
    const strip = targetStrip();
    if (!turns.length && !workingStrip(strip)) {
      const v = loadView({ hasData: false, inFlight: loading, loadedOnce: loadedOnce && Boolean(tstate), error: loadError, startedAt: loadStartedAt });
      render(log, placeholder(v, strip?.kind === 'window' ? 'No transcript for this window.' : 'No messages yet.', () => refresh(true)));
      return;
    }
    items = chatItems(turns, { working: workingStrip(strip), me: myActor, owner: summaryEntry?.data?.owner });
  }
  render(log, chatNodes(items, chatState));
  if (forceBottom || near) log.scrollTop = log.scrollHeight;
}

// ---- answer card ----
function answerState() {
  if (!answer) return null;
  if (answer.pressing) return answer;
  return Date.now() - answer.at < ANSWER_SHOWN_MS ? answer : null;
}

// A request the daemon holds (activity.request): its own card, answered by its id. Kept across redraws while it is the same request.
let reqCard = null;   // { id, el, busy }
function renderRequest(strip) {
  const plan = requestPlan(strip);
  if (!plan) { reqCard = null; return false; }
  if (reqCard?.id !== plan.id) {
    const myGen = gen;
    reqCard = { id: plan.id, el: requestCard(plan, {
      onAnswer: async (choice, opts) => {
        const { client, settings } = await getTracked();
        if (myGen !== gen) return null;
        const out = await answerRequest(client, plan, choice, { ...opts, actor: settings.actor }).catch((e) => ({ ok: false, message: deliveryError(e) }));
        if (myGen === gen) { loadBoard(); scheduleRefresh(); }
        return out;
      },
    }) };
  }
  card.hidden = false;
  if (card.firstChild !== reqCard.el) render(card, reqCard.el);
  return true;
}

function renderCard() {
  // A board painted from the cache may describe a dialog that is gone: no keys until a real read says so.
  if (boardFromCache) { card.hidden = true; return; }
  const strip = targetStrip();
  renderStop(strip);
  if (mode === 'chat' && renderRequest(strip)) return;
  if (strip?.hash !== blockedHash) blockedHash = null;
  if (strip?.approval?.id !== approvalCard?.id) approvalCard = null;
  if (mode === 'chat' && strip?.approval) {
    const id = strip.approval.id;
    const myGen = gen;
    if (!approvalCard) approvalCard = { id, el: approvalControls(strip, {
      getClient: getTracked,
      isCurrent: () => myGen === gen && mode === 'chat' && targetStrip()?.approval?.id === id,
      onSettled: loadBoard,
    }) };
    card.hidden = false;
    if (card.firstChild !== approvalCard.el) render(card, approvalCard.el);
    return;
  }
  const plan = strip ? answerPlan(strip, { supported: answersSupported }) : { mode: 'none', buttons: [] };
  const st = answerState();
  if ((plan.mode !== 'keys' && !st) || mode !== 'chat') { card.hidden = true; if (mode === 'chat') clear(card); return; }
  card.hidden = false;
  render(card,
    h('div', { class: 'card-q' }, h('span', { class: 'dot waiting', 'aria-hidden': 'true' }), plan.question || strip?.headline || 'A dialog is open'),
    plan.mode === 'keys' ? answerButtons(plan, { disabled: Boolean(blockedHash), busy: st?.pressing ?? null, onPress: (k) => press(strip, k) }) : null,
    answerStatus(st));
}

async function press(strip, key) {
  if (!strip || answer?.pressing || (blockedHash && blockedHash === strip.hash)) return;
  const myGen = gen;
  answer = { pressing: key, at: Date.now() };
  renderCard();
  try {
    const { client, settings } = await getTracked();
    if (myGen !== gen) return;
    const out = await pressKey(client, strip, key, { actor: settings.actor });
    if (myGen !== gen) return;
    if (out.unsupported) answersSupported = false;
    if ((out.ok || out.refused) && strip.hash) blockedHash = strip.hash;
    answer = { message: out.message, error: !out.ok, hash: out.ok ? strip.hash ?? null : null, at: Date.now() };
    // A refusal: read the screen as it is now. Sent: without the stream nothing pushes the next screen, so read
    // it shortly instead of waiting for the poll.
    if (!out.ok) loadBoard();
    else if (conn !== 'live') setTimeout(() => { if (myGen === gen) loadBoard(); }, 1500);
  } catch (e) {
    if (myGen !== gen) return;
    answer = { message: deliveryError(e), error: true, at: Date.now() };
  }
  renderCard();
  setTimeout(() => { if (myGen === gen) renderCard(); }, ANSWER_SHOWN_MS + 50);
  scheduleRefresh();
}

/** Stop shows while the target works (not for the manager: it has its own turn). */
function renderStop(strip = targetStrip()) { stopBtn.hidden = !target || isManager(target) || !isWorking(strip); }
async function stop() {
  const t = target; if (!t || isManager(t)) return;
  const myGen = gen;
  stopBtn.disabled = true;
  try {
    const { client, settings } = await getTracked();
    if (myGen !== gen) return;
    const out = await stopSession(client, t, targetStrip(), { actor: settings.actor });
    if (myGen === gen) { flash(out.message, !out.ok); loadBoard(); scheduleRefresh(); }
  } catch (e) { if (myGen === gen) flash(`Stop: ${deliveryError(e)}`, true); }
  finally { stopBtn.disabled = false; }
}

// ---- compose ----
function renderStatus() {
  // A manager reply is due: say how long it has been, in the same line the send outcome used.
  const waitingOnManager = isManager(target) && managerBusy(mgr) && mgrSentAt != null && reply.phase !== 'error';
  const streaming = mgr.turns.some((t) => t.role === 'assistant' && t.streaming && t.text);
  if (waitingOnManager) {
    status.textContent = waitingText(Date.now() - mgrSentAt, { streaming });
    status.className = 'compose-status';
  } else if (flashNote && Date.now() - flashNote.at < 8000) {
    status.textContent = flashNote.text;
    status.className = `compose-status ${flashNote.error ? 'err' : 'ok'}`;
  } else {
    status.textContent = reply.message;
    status.className = `compose-status ${replyTone(reply)}`;
  }
  sendBtn.disabled = reply.phase === 'sending' || !target;
}
function flash(text, error) { flashNote = text ? { text, error, at: Date.now() } : null; renderStatus(); }
function onEdit() { reply = replyState(reply, { type: 'edit' }); renderStatus(); }
function onKey(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
}
async function send({ force = false } = {}) {
  const text = input.value.trim();
  if (!text || !target || reply.phase === 'sending') return;
  forceBtn.hidden = true;
  const myGen = gen;
  const t = target;
  reply = replyState(reply, { type: 'send' });
  renderStatus();
  if (isManager(t)) {
    // The question is shown at once, with its timer; the reply streams in as `manager` events.
    input.value = '';
    mgr = managerReduce(mgr, { type: 'send', text });
    mgrSentAt = Date.now();
    renderLog(true);
  }
  try {
    const { client, settings } = await getTracked();
    if (myGen !== gen) return;
    const res = isManager(t)
      ? await client.op('sessions.message', { id: MANAGER_ID, text, wait: false, actor: settings.actor, ...managerHostFor(t) }, { timeoutMs: 600_000 })
      : await client.op('sessions.message', { host: t.host, id: t.id, text, actor: settings.actor, ...(force ? { force: true } : {}) });
    if (myGen !== gen) return;
    if (isManager(t)) {
      mgr = managerReduce(mgr, { type: 'sent', res });
      reply = replyState(reply, { type: 'ok', queued: false });
      if (!managerBusy(mgr)) mgrSentAt = null;
      renderLog(false);
      if (managerBusy(mgr)) startCatchUp(myGen);
    } else if (res?.refused) {
      // Not sent, and the text stays. Waiting on a request: its card is the answer (never typed into it); anything
      // else says why and offers Send anyway.
      const [said] = receiptText(res);
      reply = replyState(reply, { type: 'fail', message: said });
      if (res.refused === 'request' || res.request) loadBoard(); else forceBtn.hidden = false;
    } else {
      if (input.value.trim() === text) input.value = '';
      // How the daemon delivered it (one session: via), in the words every client uses; an older daemon says less.
      if (res?.via || res?.queuedBehindTurn || res?.warning) {
        const [said, tone] = receiptText(res);
        reply = { phase: tone === 'ok' ? 'sent' : tone === 'warn' ? 'warning' : 'queued', message: said };
      } else reply = replyState(reply, { type: 'ok', result: res });
      refresh(false);
      setTimeout(() => { if (myGen === gen) refresh(false); }, 2000);
    }
    renderStatus();
  } catch (e) {
    if (myGen !== gen) return;
    if (isManager(t)) {
      const message = managerErrorText(e?.message, managerBlock());
      mgr = managerReduce(mgr, { type: 'fail', message });
      mgrSentAt = null;
      // The text comes back to the box, to send again.
      if (!input.value.trim()) input.value = text;
      renderLog(false);
      reply = replyState(reply, { type: 'fail', message: deliveryError({ message }) });
    } else reply = replyState(reply, { type: 'fail', message: deliveryError(e) });
    renderStatus();
  }
}

/**
 * A manager reply the stream is not delivering: if no `manager` event arrives within 20 s of sending (an older remote
 * host that relays none), read the conversation every 3 s until it settles. The timer shown keeps counting.
 */
let catchUp = null;
function startCatchUp(myGen) {
  if (catchUp) return;
  catchUp = setInterval(() => {
    const now = Date.now();
    if (myGen !== gen || !managerBusy(mgr) || mgrSentAt == null || now - mgrSentAt > MANAGER_WAIT_MAX_MS) {
      clearInterval(catchUp); catchUp = null;
      if (myGen === gen && !managerBusy(mgr)) { mgrSentAt = null; renderStatus(); }
      return;
    }
    if (catchUpDue({ now, sentAt: mgrSentAt, lastEventAt: lastMgrEvent, lastPollAt: lastPoll, live: conn === 'live' })) refresh(false);
  }, 1000);
}

// ---- drafts ----
async function applyDraft(d) {
  if (!d || typeof d.text !== 'string') return;
  // A draft names the session the user picked in the context menu: switch to it.
  // An empty id ("Choose in side panel") keeps the current target for the user to change.
  if (d.id) {
    const t = { host: d.host || 'local', id: d.id, name: d.name ?? '', engine: d.engine ?? '' };
    if (!same(t, target)) setTarget(t, 'user');
  }
  input.value = d.text;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  onEdit();
  await chrome.storage.session.remove(SESSION.DRAFT);
}

// ---- live connection ----
function connInfo() {
  const hosts = board?.hosts ?? summaryEntry?.data?.hosts ?? [];
  return connectionState({
    now: Date.now(),
    streamExpected: Boolean(sse),
    streamOpen: sh.phase === 'open',
    streamEverOpen: sh.everOpen,
    rejected: Boolean(sh.rejected),
    failure: health.failure(),
    loaded: loadedAny,
    generatedAt: board?.generatedAt,
    receivedAt: lastBoard || health.lastOkAt,
    hosts,
    pollOk: boardFailedAt <= lastBoard,
  });
}

const TONE_DOT = { ok: 'idle', warn: 'waiting', err: 'error', idle: '' };
function renderConn() {
  const c = connInfo();
  render(connEl, h('span', { class: `dot ${TONE_DOT[c.tone] ?? ''}`, 'aria-hidden': 'true' }), c.label);
  connEl.title = [c.detail, c.kind === 'live' ? 'Updates stream in' : ''].filter(Boolean).join('. ');
  connEl.dataset.kind = c.kind;
  const retry = ['error', 'rejected', 'reconnecting', 'stale'].includes(c.kind);
  connRetry.hidden = !retry;
  connRetry.textContent = c.kind === 'rejected' ? 'Pair again' : 'Retry';
}

function boardChanged(wasWorking) {
  prompts.boardChanged();
  renderPicker();
  renderAttention();
  renderCard();
  renderNotice();
  renderConn();
  if (wasWorking !== workingStrip(targetStrip())) renderLog(false);
  followTarget();
  if (ready && !target) { const t = pickDefault(); if (t) setTarget(t, 'boot'); }
}

async function loadBoard() {
  const mine = connectionGen;
  const wasWorking = workingStrip(targetStrip());
  boardInFlight = true;
  boardStartedAt ??= Date.now();
  try {
    const { client } = await getTracked();
    if (mine !== connectionGen) return;
    const next = normalizeBoard(await client.op('native.board'));
    if (mine !== connectionGen || (!boardFromCache && Date.parse(board?.generatedAt) > Date.parse(next.generatedAt))) return;
    board = next;
    boardFromCache = false;
    lastBoard = Date.now();
    loadedAny = true;
    saveCacheSoon();
  } catch (e) {
    if (mine !== connectionGen) return;
    if (isUnknownOp(e, 'native.board') || needsOptions(e)) board = null;
    else boardFailedAt = Date.now();
  } finally {
    if (mine === connectionGen) { boardInFlight = false; boardStartedAt = null; boardLoadedOnce = true; }
  }
  boardChanged(wasWorking);
}

function onStreamEvent(name, data) {
  const r = routeEvent(name, data, PANEL_TOPICS);
  switch (r.kind) {
    case 'hello': legacy = !honoursTopics(r.data); frontHost = typeof r.data?.host === 'string' ? r.data.host : frontHost; break;
    case 'board': {
      const wasWorking = workingStrip(targetStrip());
      if (!boardFromCache && Date.parse(board?.generatedAt) > Date.parse(r.data.generatedAt)) break;
      board = normalizeBoard(r.data);
      boardFromCache = false;
      lastBoard = Date.now();
      boardLoadedOnce = true;
      loadedAny = true;
      boardChanged(wasWorking);
      saveCacheSoon();
      break;
    }
    case 'manager': {
      lastMgrEvent = Date.now();
      const sw = sweepNote(r.data);
      if (sw) { if (isManager(target)) flash(sw.text, sw.error); break; }
      if (isManager(target)) { mgr = managerReduce(mgr, { type: 'stream', data: r.data }); if (!managerBusy(mgr)) mgrSentAt = null; renderLog(false); renderStatus(); }
      break;
    }
    case 'turn':
      if (r.data.id === MANAGER_ID) {
        lastMgrEvent = Date.now();
        if (isManager(target)) { mgr = managerReduce(mgr, { type: 'turn', data: r.data }); if (!managerBusy(mgr)) mgrSentAt = null; renderLog(false); renderStatus(); }
      } else if (target && !isManager(target) && r.data.id === target.id) applyTurn(r.data.turn);
      break;
    case 'focus': applyFocus(r.data, {}); break;
    case 'activity': {
      // A session's live state, the moment it changes: its strip (lane, request) moves now, not on the next board.
      const wasWorking = workingStrip(targetStrip());
      if (applyActivity(board, r.data, frontHost)) boardChanged(wasWorking);
      break;
    }
    case 'legacy':
      if (legacy && target && (name === 'snapshot' || (name === 'mutation' && data?.op === 'sessions.message'))) scheduleRefresh();
      break;
    default: break;
  }
}

async function startStream() {
  const mine = connectionGen;
  sse?.close();
  sse = null;
  sh = streamInit();
  try {
    const [{ connectStream }, { client }] = await Promise.all([import('./lib/sse.js'), getClient()]);
    if (mine !== connectionGen) return;
    streamClient = client;
    legacy = false;
    sse = connectStream({
      request: client.streamRequest({ topics: PANEL_TOPICS }),
      fetch: globalThis.fetch.bind(globalThis),
      onEvent: onStreamEvent,
      onState: (state, info) => {
        if (mine !== connectionGen) return;
        const was = conn;
        sh = streamReduce(sh, state, info);
        conn = sh.phase === 'open' ? 'live' : 'polling';
        renderConn();
        if (was !== conn) {
          followTarget();
          // Back up after a gap: events were missed, so read what they would have said.
          if (conn === 'live') { loadBoard(); if (ready && target) refresh(false); }
        }
      },
    });
  } catch { if (mine === connectionGen) { conn = 'polling'; renderConn(); } }
}

function restartStream() {
  connectionGen++;
  boardInFlight = false;
  boardStartedAt = null;
  sse?.close();
  sse = null;
  streamClient = null;
  conn = 'polling';
  startStream();
}

// ---- cache: paint the last good data at once ----
function saveCacheSoon() {
  if (!cacheOrigin || cacheTimer) return;
  cacheTimer = setTimeout(() => {
    cacheTimer = null;
    if (!cacheOrigin) return;
    const view = target?.id && (isManager(target) ? mgr.turns.length : tstate?.turns?.length)
      ? { kind: isManager(target) ? 'manager' : 'session', host: target.host, id: target.id, tstate, turns: mgr.turns } : null;
    cacheState = buildCache(cacheState, { origin: cacheOrigin, board: board && !boardFromCache ? board : null, boardAt: lastBoard || undefined, view });
    chrome.storage.session.set({ [SESSION.PANEL_CACHE]: cacheState }).catch(() => {});
  }, CACHE_WRITE_MS);
}

// ---- boot ----
const q = new URLSearchParams(location.search);
const detached = q.has('mode') || q.has('id');
function queryTarget() {
  const id = q.get('id');
  return id ? { host: q.get('host') || 'local', id, name: q.get('name') ?? '', engine: q.get('engine') ?? '' } : null;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[LOCAL.SETTINGS]) {
    const { oldValue, newValue } = changes[LOCAL.SETTINGS];
    myActor = normalizeSettings(newValue).actor;
    if (!connectionChanged(oldValue, newValue)) { renderLog(false); return; }
    connectionGen++;
    sse?.close();
    sse = null;
    streamClient = null;
    origin = null;
    conn = 'polling';
    sh = streamInit();
    boardInFlight = false;
    boardStartedAt = null;
    board = null;
    boardFromCache = false;
    boardLoadedOnce = false;
    summaryEntry = null;
    lastBoard = boardFailedAt = 0;
    loadedAny = false;
    lastFocus = null;
    focusSupported = true;
    cacheOrigin = null;
    cacheState = null;
    health.reset();
    answersSupported = true;
    input.value = '';
    prompts.reset();
    setTarget(null, 'boot');
    renderConn();
    renderAttention();
    renderFollow();
    startStream();
    loadBoard();
    return;
  }
  if (area !== 'session') return;
  const pm = changes[SESSION.PANEL_MODE]?.newValue;
  if (pm && pm !== mode && !detached) setMode(pm, false);
  const pt = changes[SESSION.PANEL_TARGET]?.newValue;
  // The popup or a context menu opened a session here: the owner's choice, so it is announced like a pick.
  if (!detached && pt && pt.id && !same(pt, target)) setTarget({ host: pt.host || 'local', id: pt.id, name: pt.name ?? '', engine: pt.engine ?? '' }, 'user');
  const d = changes[SESSION.DRAFT]?.newValue;
  if (!detached && d) applyDraft(d);
});

onSummary((e) => {
  summaryEntry = e;
  loadedAny ||= Boolean(e?.data);
  renderPicker();
  renderAttention();
  renderCard();
  renderNotice();
  renderConn();
  if (!board) renderLog(false);
  if (ready && !target) { const t = pickDefault(); if (t) setTarget(t, 'boot'); }
});

document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(false); renderConn(); } });
window.addEventListener('pagehide', () => follower.close());
// Fewer reads while turns stream in. Without the stream (Safari without the origin allowed, a dropped connection)
// the board is read again too, or new waiting sessions and fresh keys and hashes would never show; with it, a slow
// read keeps the data under a minute old (the stream only pushes a board when it changes). The card's outcome line
// expires on the same tick.
setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  const p = panelPoll({ now, live: conn === 'live', streaming: Boolean(follower.active || isManager(target)), lastTranscript: lastPoll, lastBoard, boardFailedAt, every: POLL_MS, liveEvery: LIVE_POLL_MS });
  if (p.transcript) refresh(false);
  if (p.dropBoard) { const wasWorking = workingStrip(targetStrip()); board = null; boardChanged(wasWorking); }
  else if (p.board) loadBoard();
  if (answer && !answer.pressing && now - answer.at >= ANSWER_SHOWN_MS) { answer = null; renderCard(); }
}, POLL_MS);
// Once a second: elapsed seconds on a slow load, the manager's timer, and "Last updated 2 min ago" aging.
setInterval(() => {
  if (document.hidden) return;
  renderConn();
  if (mode === 'chat' && (loading || boardInFlight) && log.querySelector('.loading')) renderLog(false);
  if (isManager(target) && managerBusy(mgr)) renderStatus();
  else if (flashNote && Date.now() - flashNote.at >= 8000) { flashNote = null; renderStatus(); }
}, 1000);

renderConn();
renderStatus();
renderFollow();
renderLog(false);
await bootPanel();

/**
 * Open the panel: everything local (settings, the stored target and cache, the summary) is read at once and painted,
 * then every network read starts together instead of one after the other: the board, the stream, the transcript of the
 * target, the daemon's focus. A slow daemon delays only the part waiting on it, and the cache shows the last good data.
 */
async function bootPanel() {
  const local = await bootInParallel({
    settings: () => loadSettings(chrome.storage.local),
    summary: () => readSummary(),
    stored: () => chrome.storage.session.get([SESSION.PANEL_TARGET, SESSION.DRAFT, SESSION.PANEL_MODE, SESSION.PANEL_FOLLOW, SESSION.PANEL_CACHE]),
  });
  const settings = local.settings.ok ? local.settings.value : normalizeSettings(null);
  const stored = local.stored.ok ? local.stored.value : {};
  myActor = settings.actor;
  summaryEntry = local.summary.ok ? local.summary.value : null;
  following = stored[SESSION.PANEL_FOLLOW] !== false;
  try { cacheOrigin = normalizeBaseUrl(settings.baseUrl); } catch { cacheOrigin = null; }
  cacheState = stored[SESSION.PANEL_CACHE] ?? null;
  // ?mode=prompts (the popup's Prompts link where there is no side panel) or the stored section.
  if ((q.get('mode') ?? stored[SESSION.PANEL_MODE]) === 'prompts') setMode('prompts', false);

  const initial = queryTarget() ?? (detached ? null : stored[SESSION.PANEL_TARGET]) ?? null;
  const cached = restoreCache(cacheState, { origin: cacheOrigin, target: initial });
  if (cached.board && !board) { board = normalizeBoard(cached.board); boardFromCache = true; loadedAny = true; }
  ready = true;
  renderPicker();
  renderAttention();
  if (initial?.id) setTarget({ host: initial.host || 'local', id: initial.id, name: initial.name ?? '', engine: initial.engine ?? '' }, 'boot', { restore: cached.view });
  else { const t = pickDefault(); if (t) setTarget(t, 'boot'); else renderLog(false); }
  renderConn();

  // The network reads, together. None waits for another.
  startStream();
  requestRefresh();
  const net = bootInParallel({
    board: () => loadBoard(),
    focus: () => readFocus(),
  });
  await applyDraft(stored[SESSION.DRAFT]);
  const done = await net;
  // A focus another surface set a moment ago is where the owner is looking: follow it (an old one is history).
  if (done.focus.ok && done.focus.value && !queryTarget() && !stored[SESSION.DRAFT]?.id) applyFocus(done.focus.value, { maxAgeMs: FRESH_FOCUS_MS });
  if (!target) { const t = pickDefault(); if (t) setTarget(t, 'boot'); else renderLog(false); }
}
