// The popup: the manager first (ask, the reply streaming in, quick prompts), then what waits on you with the
// dialog's own keys, what is stalled, then what works, then idle totals. Live over SSE (topics summary, alerts,
// manager, turn) while open; the service worker's poll is the fallback. "Live" is only said when it is true
// (lib/freshness.js): the stream is open, the last read worked and the data is under a minute old.
import { h, render } from './ui/dom.js';
import { boardModel, replyState, replyTone, deliveryError } from './lib/board.js';
import { sessionUrl, boardUrl } from './lib/links.js';
import { LOCAL, SESSION, normalizeSettings, connectionChanged } from './lib/settings.js';
import { plural } from './lib/text.js';
import { normalizeSummary, normalizeBoard, isOwner, engineLabel, managerState } from './lib/summary.js';
import { answerPlan, pressKey } from './lib/answer.js';
import { sendToAgent, stateLabel, stateGlyph } from './lib/agents.js';
import { managerInit, managerReduce, managerBusy, lastExchange, MANAGER_ID, sweepNote, sweepRequested, managerErrorText } from './lib/manager.js';
import { connectionState, hostFreshness } from './lib/freshness.js';
import { identityOf } from './lib/identity.js';
import { attentionCount, attentionSplit, stalledItems, ATTENTION_LABEL } from './lib/attention.js';
import { streamInit, streamReduce } from './lib/stream-health.js';
import { POPUP_TOPICS, routeEvent, honoursTopics } from './lib/topics.js';
import { connectStream } from './lib/sse.js';
import { getClient } from './ext/client.js';
import { readSummary, onSummary, requestRefresh } from './ext/summary-store.js';
import { openSessionPanel, openPanelWindow } from './ext/panel.js';
import { answerButtons, answerStatus } from './ui/answer.js';
import { approvalControls } from './ui/approval.js';
import { markdown } from './ui/markdown.js';

const app = document.getElementById('app');
const hasPanel = Boolean(chrome.sidePanel?.open);
const OPTION_KINDS = ['not-configured', 'no-permission', 'unauthorized', 'forbidden'];
const QUICK = ['Who is waiting on me?', 'What finished?'];
const ANSWER_SHOWN_MS = 8000;

let entry = null;
let windowId = null;
let refreshing = false;
let openKey = null;
const drafts = new Map(); // key -> text
const replies = new Map(); // key -> replyState
const answers = new Map(); // key -> { pressing?, message?, error?, hash?, at }
let answersSupported = true;
let origin = null;
let live = false;
let sh = streamInit();
let headSig = '';          // what the header said last: redrawn only when its words change
let lastAuto = 0;
let legacy = false;
let sse = null;
let mgr = managerInit();
let mgrNote = null;
let lastMgrEvent = 0;
let catchUp = null;
let historyLoaded = false;
let generation = 0;
const approvals = new Map();
const blockedHashes = new Map();
let myActor = 'chrome';

chrome.windows?.getCurrent?.().then((w) => { windowId = w?.id ?? null; }).catch(() => {});

const headerEl = h('header', { class: 'pop-head' });
const managerEl = h('section', { class: 'mgr', 'aria-label': 'Manager' });
const bodyEl = h('div', { class: 'pop-body' });
render(app, headerEl, managerEl, bodyEl);

async function getOrigin() {
  if (origin) return origin;
  try { origin = (await getClient()).client.origin; } catch { /* leave null */ }
  return origin;
}

function openOptions() { chrome.runtime.openOptionsPage(); }

async function openWeb(s) {
  const o = await getOrigin();
  if (!o) return openOptions();
  chrome.tabs.create({ url: s ? sessionUrl(o, s) : boardUrl(o) });
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  renderHeader();
  const mine = generation;
  const fresh = await requestRefresh();
  if (mine !== generation) return;
  refreshing = false;
  if (fresh) entry = fresh;
  renderAll();
}

// ---------------------------------------------------------------- header

function totalsLine(m) {
  const t = m.totals;
  const part = (n, label, cls) => [h('span', { class: `n state-${cls}` }, String(n)), ` ${label}`];
  // The first number is the daemon's `attention.count` (waiting lane plus stalled work) when it sends one, with the
  // split beside it; a daemon without it gives the waiting total, as before.
  const need = attentionCount(entry?.data);
  const split = attentionSplit(entry?.data);
  const first = entry?.data?.attention ? [part(need, need === 1 ? 'needs you' : 'need you', 'waiting'), split ? h('span', { class: 'row-meta', title: split }, ` (${split})`) : null] : part(t.waiting, 'waiting', 'waiting');
  return h('p', { class: 'totals' }, first, ' · ', part(t.working, 'working', 'working'), ' · ', part(t.idle, 'idle', 'idle'));
}

function connInfo() {
  return connectionState({
    now: Date.now(),
    streamExpected: Boolean(sse),
    streamOpen: live,
    streamEverOpen: sh.everOpen,
    rejected: Boolean(sh.rejected),
    failure: entry?.error ? { message: entry.error.message } : null,
    loaded: Boolean(entry?.data || entry?.error),
    generatedAt: entry?.data?.generatedAt,
    receivedAt: entry?.at,
    hosts: entry?.data?.hosts,
  });
}

function renderHeader() {
  const m = boardModel(entry);
  const c = connInfo();
  headSig = `${c.kind}|${c.label}|${c.detail}`;
  const target = m.waiting[0] ?? m.working[0] ?? null;
  render(headerEl,
    h('div', { class: 'pop-head-row' },
      h('h1', {}, 'Drover'),
      h('span', { class: 'conn', 'data-kind': c.kind, title: [c.detail, c.live ? 'Updates stream in' : ''].filter(Boolean).join('. ') }, h('span', { class: `dot ${{ ok: 'idle', warn: 'waiting', err: 'error', idle: '' }[c.tone] ?? ''}`, 'aria-hidden': 'true' }), c.label),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'ghost icon', onclick: refresh, disabled: refreshing, 'aria-label': 'Refresh', title: 'Refresh now' }, '↻'),
      hasPanel ? h('button', { type: 'button', class: 'ghost', onclick: () => panelFor(target) }, 'Side panel') : null,
      h('button', { type: 'button', class: 'ghost icon', 'aria-label': 'Options', title: 'Options', onclick: openOptions }, '⚙'),
      h('button', { type: 'button', class: 'ghost', onclick: openPrompts, title: 'Your prompts' }, 'Prompts'),
      h('button', { type: 'button', onclick: () => hasPanel ? openWeb(null) : panelFor(target) }, 'Open Drover')),
    m.status === 'ok' || m.status === 'stale' ? totalsLine(m) : null,
    h('div', { class: 'status-line', 'aria-live': 'polite', role: 'status' }, refreshing ? 'Refreshing' : c.live ? '' : c.kind === 'rejected' ? h('button', { type: 'button', class: 'ghost', onclick: openOptions }, 'Pair again') : (c.detail || (m.updated === 'now' ? 'Updated just now' : m.updated ? `Updated ${m.updated} ago` : ''))));
}

/** Open the native panel inside the click gesture and let storage finish before closing the popup. */
async function openPrompts() {
  if (hasPanel && windowId != null) {
    const opening = chrome.sidePanel.open({ windowId });
    const storing = chrome.storage.session.set({ [SESSION.PANEL_MODE]: 'prompts' });
    try { await Promise.all([opening, storing]); }
    catch { await openPanelWindow(null, 'prompts'); }
  } else {
    await openPanelWindow(null, 'prompts');
  }
  window.close();
}

async function panelFor(s) {
  if (s) await openSessionPanel({ windowId }, s);
  else if (hasPanel && windowId != null) await chrome.sidePanel.open({ windowId });
  else await openPanelWindow();
  window.close();
}

// ---------------------------------------------------------------- manager

// native.summary names no manager host (it is widget-token readable); native.board does: asked once, when needed.
let boardHost;
const managerHost = () => entry?.data?.manager?.host ?? boardHost ?? null;
const managerTarget = () => ({ host: managerHost() || 'local', id: MANAGER_ID, name: 'manager', engine: 'openclaw' });

/** The `host` arg for manager ops ({} for the daemon's own machine). */
async function managerHostArg(client) {
  const mine = generation;
  if (!entry?.data?.manager?.host && boardHost === undefined) {
    let host = null;
    try { host = normalizeBoard(await client.op('native.board')).manager?.host ?? null; } catch { /* older daemon */ }
    if (mine === generation) boardHost = host;
  }
  const host = managerHost();
  return host && host !== 'local' ? { host } : {};
}

const askInput = h('input', { type: 'text', class: 'mgr-input', placeholder: 'Ask the manager', 'aria-label': 'Ask the manager', autocomplete: 'off',
  onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ask(askInput.value); } } });
const askBtn = h('button', { type: 'button', class: 'primary', onclick: () => ask(askInput.value) }, 'Ask');
const mgrStatusEl = h('span', { class: 'mgr-status', role: 'status', 'aria-live': 'polite' });
const mgrExchangeEl = h('div', { class: 'mgr-exchange' });
const mgrNoteEl = h('div', { class: 'mgr-note', role: 'status', 'aria-live': 'polite' });
const mgrAskRow = h('div', { class: 'mgr-ask' }, askInput, askBtn);
const mgrChips = h('div', { class: 'mgr-chips' },
  QUICK.map((q) => h('button', { type: 'button', class: 'chip', onclick: () => ask(q) }, q)),
  h('button', { type: 'button', class: 'chip', onclick: sweep, title: 'Ask the manager to sweep the fleet now' }, 'Sweep now'));
const mgrOpenBtn = h('button', { type: 'button', class: 'ghost', onclick: openManager, title: 'The whole conversation' }, 'Open');
render(managerEl,
  h('div', { class: 'mgr-head' }, h('span', { class: 'dot manager', 'aria-hidden': 'true' }), h('h2', {}, 'Manager'), mgrStatusEl, h('span', { class: 'spacer' }), mgrOpenBtn),
  mgrExchangeEl, mgrAskRow, mgrChips, mgrNoteEl);

function openManager() { return panelFor(managerTarget()); }

function renderManager() {
  const m = entry?.data?.manager ?? null;
  // Up, unreachable (its host did not answer: last known state, keep trying), down, or never seen.
  const ms = managerState(m);
  const unreachable = ms.state === 'unreachable';
  const up = Boolean(m?.up) || unreachable;
  const busy = managerBusy(mgr);
  managerEl.hidden = !entry?.data;
  const { question, reply } = lastExchange(mgr);
  mgrStatusEl.textContent = unreachable ? 'host unreachable' : !up ? 'not running' : busy ? (reply?.streaming ? 'writing' : mgr.sending ? 'sending' : 'thinking') : '';
  mgrStatusEl.className = `mgr-status${!up || unreachable ? ' down' : busy ? ' busy' : ''}`;
  const parts = [];
  if (unreachable) parts.push(h('p', { class: 'muted', role: 'status' }, `${ms.label}. The last conversation stays here.`));
  else if (!up) parts.push(h('p', { class: 'muted' }, ms.state === 'unknown' ? 'No manager has been seen yet. Open it to see its status.' : 'The manager is not running. Open it to see its status.'));
  if (question) parts.push(h('p', { class: 'mgr-q' }, h('span', { class: 'who' }, question.actor && !isOwner(question.actor, entry?.data?.owner) && question.actor !== myActor ? `${question.actor}:` : 'You:'), ' ', question.text));
  if (reply) {
    if (reply.role === 'system') parts.push(h('p', { class: 'mgr-err', role: 'alert' }, reply.text));
    else if (!reply.text && (reply.pending || reply.streaming)) parts.push(h('p', { class: 'muted' }, 'Thinking…'));
    else parts.push(h('div', { class: `mgr-reply${reply.streaming ? ' streaming' : ''}` }, markdown(reply.text)));
  }
  render(mgrExchangeEl, parts);
  mgrAskRow.hidden = !up;
  mgrChips.hidden = !up;
  askBtn.disabled = mgr.sending;
  for (const b of mgrChips.querySelectorAll('button')) b.disabled = mgr.sending && b.textContent !== 'Sweep now';
  mgrNoteEl.textContent = mgrNote?.text ?? '';
  mgrNoteEl.className = `mgr-note${mgrNote?.error ? ' err' : ''}`;
}

function note(text, error = false, ms = 4000) {
  mgrNote = { text, error };
  renderManager();
  const mine = mgrNote;
  setTimeout(() => { if (mgrNote === mine) { mgrNote = null; renderManager(); } }, ms);
}

async function ask(raw) {
  const text = String(raw ?? '').trim();
  if (!text || mgr.sending) return;
  const mine = generation;
  if (askInput.value.trim() === text) askInput.value = '';
  mgr = managerReduce(mgr, { type: 'send', text });
  renderManager();
  try {
    const { client, settings } = await getClient();
    const host = await managerHostArg(client);
    if (mine !== generation) return;
    // An older daemon may hold the request until the reply.
    const res = await client.op('sessions.message', { id: MANAGER_ID, text, wait: false, actor: settings.actor, ...host }, { timeoutMs: 600_000 });
    if (mine !== generation) return;
    mgr = managerReduce(mgr, { type: 'sent', res });
  } catch (e) {
    if (mine !== generation) return;
    mgr = managerReduce(mgr, { type: 'fail', message: managerErrorText(e?.message, entry?.data?.manager) || 'Could not send.' });
    if (!askInput.value.trim()) askInput.value = text;
  }
  renderManager();
  if (managerBusy(mgr)) startCatchUp();
}

async function sweep() {
  const mine = generation;
  try {
    const { client, settings } = await getClient();
    const host = await managerHostArg(client);
    if (mine !== generation) return;
    // The manager's host goes with it (the daemon would route a bare call too, but may be unsure on a restart).
    const res = await client.op('openclaw.sweep', { actor: settings.actor, ...host });
    if (mine !== generation) return;
    // Requested, not "sweeping": the manager's gateway accepting it comes later as a `manager` event.
    note(sweepRequested(res).text, false, 8000);
  } catch (e) { if (mine === generation) note(managerErrorText(e?.message, entry?.data?.manager) || 'That did not work.', true, 8000); }
}

async function readManager() {
  const mine = generation;
  try {
    const { client } = await getClient();
    const host = await managerHostArg(client);
    if (mine !== generation) return;
    const res = await client.op('sessions.transcript', { id: MANAGER_ID, limit: 8, ...host });
    if (mine !== generation) return;
    mgr = managerReduce(mgr, { type: 'transcript', res });
    renderManager();
  } catch { /* no manager on this daemon */ }
}

/** While a reply is due and no stream delivers it (Safari without the stream, a dropped connection), read the transcript. */
function startCatchUp() {
  if (catchUp) return;
  const started = Date.now();
  catchUp = setInterval(async () => {
    if (!managerBusy(mgr) || Date.now() - started > 900_000) { clearInterval(catchUp); catchUp = null; return; }
    if (live && Date.now() - lastMgrEvent < 4000) return;
    await readManager();
  }, 2000);
}

// ---------------------------------------------------------------- waiting, working, idle

function answerState(s) {
  const st = answers.get(s.key);
  if (!st) return null;
  if (st.pressing) return st;
  return Date.now() - st.at < ANSWER_SHOWN_MS ? st : null;
}

async function press(s, key) {
  if (answers.get(s.key)?.pressing || blockedHashes.get(s.key) === s.hash) return;
  const mine = generation;
  answers.set(s.key, { pressing: key, at: Date.now() });
  renderBody();
  try {
    const { client, settings } = await getClient();
    if (mine !== generation) return;
    const out = await pressKey(client, s, key, { actor: settings.actor });
    if (mine !== generation) return;
    if ((out.ok || out.refused) && s.hash) blockedHashes.set(s.key, s.hash);
    if (out.unsupported) answersSupported = false;
    answers.set(s.key, { message: out.message, error: !out.ok, hash: out.ok ? s.hash ?? null : null, at: Date.now() });
    // A refusal means the screen moved on: show it as it is now. Sent, without the stream: read the next screen
    // shortly instead of waiting for the poll.
    if (!out.ok) refresh();
    else if (!live) setTimeout(refresh, 1500);
  } catch (e) {
    if (mine !== generation) return;
    answers.set(s.key, { message: e?.message || 'Could not send.', error: true, at: Date.now() });
  }
  renderBody();
  setTimeout(renderBody, ANSWER_SHOWN_MS + 50);
}

function waitingRow(s) {
  const plan = answerPlan(s, { supported: answersSupported });
  const st = answerState(s);
  // A key went to this very screen: hold the buttons back until the board shows what came next.
  const blocked = Boolean(s.hash && blockedHashes.get(s.key) === s.hash);
  const open = openKey === s.key;
  const who = identityOf(s);
  return h('li', { class: `row wait${open ? ' open' : ''}`, 'data-key': s.key },
    h('div', { class: 'row-main' },
      h('div', { class: 'row-top' },
        h('span', { class: 'dot waiting', 'aria-hidden': 'true' }),
        h('span', { class: 'title' }, who.primary),
        h('span', { class: 'row-meta' }, `${who.secondary}${s.ago ? ` · ${s.ago}` : ''}`), stateWord(s, 'blocked'), sessionBadges(s)),
      s.approval ? approvalFor(s) : h('div', { class: 'row-q' }, s.request ? `${s.request.title}: ${s.request.summary}` : plan.question || s.headline || s.kindLabel),
      // A request its hook holds is answered by its id on its card in the side panel (Answer), never with keys here.
      plan.mode === 'keys' && !s.approval && !s.request ? answerButtons(plan, { disabled: blocked, busy: st?.pressing ?? null, onPress: (k) => press(s, k) }) : null,
      answerStatus(st),
      h('div', { class: 'row-actions' },
        s.request ? h('button', { type: 'button', class: 'primary', title: 'Read it whole and answer it in the side panel', onclick: () => panelFor(s) }, 'Answer') : null,
        plan.mode !== 'keys' && !s.approval && !s.request ? h('button', { type: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: () => toggle(s.key) }, open ? 'Cancel' : 'Reply') : null,
        h('button', { type: 'button', onclick: () => panelFor(s) }, 'Open'),
        hasPanel ? h('button', { type: 'button', class: 'ghost', onclick: () => openWeb(s) }, 'Open in Drover') : null)),
    open ? replyBox(s) : null);
}

/** The agent's state as a glyph and a word (never colour alone): the daemon's word, else what its section says. */
function stateWord(s, fallback) {
  const st = s.state ?? fallback;
  return h('span', { class: 'row-meta state-word', 'data-state': st, title: s.stateWhy || '' }, `${stateGlyph(st)} ${stateLabel(st)}`);
}

function sessionBadges(s) {
  return [
    h('span', { class: 'engine-badge' }, engineLabel(s.engine)),
    s.statusStale ? h('span', { class: 'stale-badge', title: 'The reported status may be out of date' }, 'Stale') : null,
    s.stale ? h('span', { class: 'stale-badge', title: 'This host did not answer: the last known state' }, 'Last known') : null,
    s.unread ? h('span', { class: 'row-meta' }, `${s.unread} unread`) : null,
  ];
}

function approvalFor(s) {
  const id = s.approval.id;
  const mine = generation;
  if (!approvals.has(id)) approvals.set(id, approvalControls(s, {
    getClient,
    isCurrent: () => mine === generation && entry?.data?.waiting.some((x) => x.approval?.id === id),
    onSettled: refresh,
  }));
  return approvals.get(id);
}

function workingRow(s) {
  const who = identityOf(s);
  return h('li', { class: 'row work', 'data-key': s.key },
    h('button', { type: 'button', class: 'row-btn', onclick: () => panelFor(s), title: 'Open chat' },
      h('div', { class: 'row-top' },
        h('span', { class: 'dot working', 'aria-hidden': 'true' }),
        h('span', { class: 'title' }, who.primary),
        h('span', { class: 'row-meta' }, who.secondary), stateWord(s, 'working'), sessionBadges(s)),
      s.headline ? h('div', { class: 'row-head' }, s.headline) : null));
}

/** A session the daemon says needs the owner although nothing is waiting on a dialog (a held message, unsent input, unfinished work). */
function stalledRow(i) {
  const who = identityOf(i);
  const key = `${i.host}\u0000${i.id}`;
  return h('li', { class: 'row stalled', 'data-key': key },
    h('button', { type: 'button', class: 'row-btn', onclick: () => panelFor(i), title: 'Open chat' },
      h('div', { class: 'row-top' },
        h('span', { class: 'dot waiting', 'aria-hidden': 'true' }),
        h('span', { class: 'title' }, who.primary),
        h('span', { class: 'row-meta' }, who.secondary), h('span', { class: 'engine-badge' }, engineLabel(i.engine))),
      h('div', { class: 'row-head' }, [ATTENTION_LABEL[i.kind], i.headline].filter(Boolean).join(': '))));
}

function replyBox(s) {
  const st = replies.get(s.key) ?? replyState(null, { type: 'edit' });
  const ta = h('textarea', { 'aria-label': `Reply to ${s.name}`, placeholder: `Reply to ${s.name}`, rows: '2',
    oninput: (e) => { drafts.set(s.key, e.target.value); if (replies.get(s.key)?.phase !== 'sending') { replies.set(s.key, replyState(replies.get(s.key), { type: 'edit' })); updateStatus(); } },
    onkeydown: (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        toggle(s.key);
        [...bodyEl.querySelectorAll('li')].find((row) => row.getAttribute('data-key') === s.key)?.querySelector('[aria-expanded]')?.focus();
      } else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(s, ta); }
    } });
  ta.value = drafts.get(s.key) ?? '';
  const status = h('span', { class: `reply-status ${replyTone(st)}`, 'aria-live': 'polite', role: 'status', 'data-reply-status': '' }, st.message);
  const sendBtn = h('button', { type: 'button', class: 'primary', disabled: st.phase === 'sending', onclick: () => send(s, ta) }, 'Send');
  // Refused because a dialog is on its screen: the text stays, and it can still go (through its inbox, or typed).
  const anyway = st.phase === 'blocked' ? [
    st.canQueue ? h('button', { type: 'button', title: 'Delivered through its inbox: read once the dialog is answered', onclick: () => send(s, ta, { queue: true }) }, 'Queue it anyway') : null,
    st.canType ? h('button', { type: 'button', title: 'Typed into its terminal now: Enter may answer the dialog', onclick: () => send(s, ta, { force: true, via: 'pane' }) }, 'Type it anyway') : null,
  ] : [];
  return h('div', { class: 'reply' }, ta, h('div', { class: 'reply-actions' }, sendBtn, ...anyway, status));
}

function updateStatus() {
  const el = bodyEl.querySelector('[data-reply-status]');
  const st = replies.get(openKey);
  if (el && st) { el.textContent = st.message; el.className = `reply-status ${replyTone(st)}`; }
}

async function send(s, ta, { queue = false, force = false, via = null } = {}) {
  const text = ta.value.trim();
  const cur = replies.get(s.key);
  if (!text || cur?.phase === 'sending') return;
  const mine = generation;
  replies.set(s.key, replyState(cur, { type: 'send' }));
  renderBody();
  try {
    const { client, settings } = await getClient();
    if (mine !== generation) return;
    origin = client.origin;
    // One send (agents.send); a daemon without it gets sessions.message, as before.
    const res = await sendToAgent(client, { host: s.host, id: s.id, text, actor: settings.actor, queue, force, via, pane: s.tmux ?? null });
    if (mine !== generation) return;
    if (res?.ok === false) {
      replies.set(s.key, replyState(replies.get(s.key), { type: 'refused', result: res, hasPane: Boolean(s.tmux) }));
      renderBody();
      return;
    }
    drafts.delete(s.key);
    if (ta.isConnected && ta.value.trim() === text) ta.value = '';
    else bodyEl.querySelectorAll('.row.open textarea').forEach((x) => { if (x.value.trim() === text) x.value = ''; });
    replies.set(s.key, replyState(replies.get(s.key), { type: 'ok', result: res }));
    renderBody();
    if (!live) refresh();
  } catch (e) {
    if (mine !== generation) return;
    replies.set(s.key, replyState(replies.get(s.key), { type: 'fail', message: deliveryError(e) }));
    renderBody();
  }
}

function toggle(key) {
  openKey = openKey === key ? null : key;
  renderAll();
  if (openKey) bodyEl.querySelector('.row.open textarea')?.focus();
}

function section(cls, title, count, ...kids) {
  return h('section', { class: 'sec' }, h('h2', {}, h('span', { class: `dot ${cls}`, 'aria-hidden': 'true' }), title, h('span', { class: 'count' }, String(count))), ...kids);
}

function renderBody() {
  snapshotDraft();
  const keep = bodyEl.querySelector('.row.open textarea');
  const hadFocus = keep && document.activeElement === keep;
  const focusedApproval = document.activeElement?.closest?.('.approval') ? document.activeElement : null;
  const focusedKey = document.activeElement?.closest?.('.keys') ? document.activeElement.getAttribute('data-key') : null;
  const focusedRow = focusedKey ? document.activeElement.closest('li')?.getAttribute('data-key') : null;
  const m = boardModel(entry);
  const parts = [];
  for (const id of approvals.keys()) if (!m.waiting.some((s) => s.approval?.id === id)) approvals.delete(id);
  for (const [key, hash] of blockedHashes) if (!m.waiting.some((s) => s.key === key && s.hash === hash)) blockedHashes.delete(key);
  if (m.status === 'error' || m.status === 'stale') {
    const opts = OPTION_KINDS.includes(m.error?.kind);
    const msg = m.status === 'stale' ? `Last update failed: ${m.error.message}${m.updated ? ` (showing data from ${m.updated === 'now' ? 'just now' : `${m.updated} ago`})` : ''}` : m.error.message;
    parts.push(h('div', { class: 'notice error', role: 'alert' }, msg,
      h('div', { class: 'notice-actions' }, opts ? h('button', { type: 'button', onclick: openOptions }, 'Open options') : h('button', { type: 'button', onclick: refresh }, 'Retry'))));
  }
  if (m.status === 'empty') {
    parts.push(h('div', { class: 'empty loading', role: 'status' }, h('div', { class: 'skeleton', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('p', {}, loadingText())));
  } else if (m.status !== 'error') {
    if (m.waiting.length) parts.push(section('waiting', 'Waiting on you', m.waiting.length, h('ul', { class: 'rows' }, m.waiting.map(waitingRow))));
    const stalled = stalledItems(entry?.data);
    if (stalled.length) parts.push(section('waiting', 'Stalled', stalled.length, h('ul', { class: 'rows' }, stalled.map(stalledRow))));
    if (!m.waiting.length && !stalled.length) parts.push(h('p', { class: 'empty' }, 'Nothing is waiting on you.'));
    // The manager has its own box above.
    const working = m.working.filter((s) => s.id !== MANAGER_ID);
    if (working.length) parts.push(section('working', 'Working', working.length, h('ul', { class: 'rows' }, working.map(workingRow))));
    // A host that did not answer is listed with how old its rows are, not silently dropped or shown as current.
    const offline = m.hosts.filter((x) => !x.up || x.stale);
    parts.push(section('idle', 'Idle', m.idle.total, h('div', { class: 'idle-list' },
      m.idle.byHost.map((x) => h('span', {}, `${x.name} ${x.idle}`)),
      offline.map((x) => h('span', { title: x.error ?? '' }, `${x.name} `, h('span', { class: 'offline' }, x.label || 'offline'))),
      !m.idle.byHost.length && !offline.length ? h('span', {}, plural(m.idle.total, 'session')) : null)));
  }
  render(bodyEl, parts);
  if (focusedApproval?.isConnected) focusedApproval.focus({ preventScroll: true });
  else if (hadFocus) bodyEl.querySelector('.row.open textarea')?.focus();
  else if (focusedRow && focusedKey) [...bodyEl.querySelectorAll('li')].find((li) => li.getAttribute('data-key') === focusedRow)?.querySelector(`.keys [data-key="${CSS.escape(focusedKey)}"]`)?.focus();
}

function renderAll() { renderHeader(); renderManager(); renderBody(); }

/** "Loading…", and after 3 s with the seconds so far (the first read of a slow daemon is not an empty popup). */
const openedAt = Date.now();
function loadingText() {
  const s = Math.floor((Date.now() - openedAt) / 1000);
  return s >= 3 ? `Loading… ${s} s` : 'Loading…';
}

// Rerender on new summaries without wiping drafts (they live in `drafts`).
function snapshotDraft() {
  const ta = bodyEl.querySelector('.row.open textarea');
  const key = ta?.closest('li')?.getAttribute('data-key');
  if (ta && key) drafts.set(key, ta.value);
}

// ---------------------------------------------------------------- live updates

function onStreamEvent(name, data) {
  const r = routeEvent(name, data, POPUP_TOPICS);
  switch (r.kind) {
    case 'hello': legacy = !honoursTopics(r.data); break;
    case 'summary':
      if (Date.parse(entry?.data?.generatedAt) > Date.parse(r.data.generatedAt)) break;
      entry = { at: Date.now(), data: normalizeSummary(r.data), error: null };
      renderAll();
      if (!historyLoaded && entry.data.manager.up) { historyLoaded = true; readManager(); }
      break;
    case 'manager': {
      lastMgrEvent = Date.now();
      // Sweep progress ("requested", "accepted by the manager", "failed") is a note, not a reply.
      const sw = sweepNote(r.data);
      if (sw) { note(sw.text, sw.error, 8000); break; }
      mgr = managerReduce(mgr, { type: 'stream', data: r.data });
      renderManager();
      break;
    }
    case 'turn':
      if (r.data.id === MANAGER_ID) { lastMgrEvent = Date.now(); mgr = managerReduce(mgr, { type: 'turn', data: r.data }); renderManager(); }
      break;
    case 'legacy':
      // A daemon from before topics: its events only say something changed.
      if (legacy) scheduleRefresh();
      break;
    default: break;
  }
}

let refreshTimer = null;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, 2000);
}

async function startStream() {
  const mine = generation;
  sse?.close();
  sse = null;
  try {
    const { client } = await getClient();
    if (mine !== generation) return;
    legacy = false;
    sse = connectStream({
      request: client.streamRequest({ topics: POPUP_TOPICS }),
      fetch: globalThis.fetch.bind(globalThis),
      onEvent: onStreamEvent,
      onState: (state, info) => {
        if (mine !== generation) return;
        const was = live;
        sh = streamReduce(sh, state, info);
        live = sh.phase === 'open';
        if (was !== live) { renderHeader(); if (!live && managerBusy(mgr)) startCatchUp(); if (live) refresh(); }
      },
    });
  } catch { live = false; renderHeader(); }
}

chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes[LOCAL.SETTINGS];
  if (area !== 'local' || !change) return;
  myActor = normalizeSettings(change.newValue).actor;
  if (!connectionChanged(change.oldValue, change.newValue)) { renderManager(); return; }
  generation++;
  sse?.close();
  sse = null;
  live = false;
  sh = streamInit();
  entry = null;
  openKey = null;
  origin = null;
  boardHost = undefined;
  historyLoaded = false;
  refreshing = false;
  mgr = managerInit();
  mgrNote = null;
  clearInterval(catchUp);
  catchUp = null;
  clearTimeout(refreshTimer);
  refreshTimer = null;
  lastMgrEvent = 0;
  askInput.value = '';
  drafts.clear();
  replies.clear();
  answers.clear();
  approvals.clear();
  blockedHashes.clear();
  answersSupported = true;
  renderAll();
  startStream();
});

onSummary((e) => {
  if (e?.data?.generatedAt && e.data.generatedAt === entry?.data?.generatedAt && !e.error && !entry?.error) return;
  entry = e;
  renderAll();
});
entry = await readSummary();
getClient().then(({ settings }) => { myActor = settings.actor; renderManager(); }).catch(() => {});
renderAll();
refresh().then(() => { if (!historyLoaded && entry?.data?.manager?.up) { historyLoaded = true; readManager(); } });
startStream();
// The fallback while the stream is down (the service worker polls on its own alarm too). While it is up, the stream
// pushes a summary only when it changes, so a quiet fleet is read again every 30 s: that keeps the data under the
// minute a "Live" label allows and shows at once when the daemon stops answering.
setInterval(() => {
  if (document.hidden) return;
  const now = Date.now();
  const age = entry?.at ? now - entry.at : Infinity;
  if (live ? age >= 30_000 : now - lastAuto >= 20_000) { lastAuto = now; refresh(); }
}, 5000);
// Seconds on a slow first load, and "Last updated 2 min ago" aging: the header is redrawn only when its words change,
// so a click on one of its buttons is never swallowed by a rebuild.
setInterval(() => {
  if (document.hidden) return;
  const c = connInfo();
  const sig = `${c.kind}|${c.label}|${c.detail}`;
  if (sig !== headSig) renderHeader();
  if (!entry?.data) renderBody();
}, 1000);
