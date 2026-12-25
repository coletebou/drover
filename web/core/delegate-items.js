// What a delegate answers besides asks: the needs-you alerts the hub sees (a Claude Code or Codex session stopped on a
// question, a dialog, a permission prompt or a plan approval; a manager's or a bot's notice; a session that died), each
// with the pane's screen and its hash, so the delegate can answer into that pane the way the owner would
// (tmux.answer with expect, sessions.answer for a prompt a session reports itself, sessions.message for a question).
//
// The rules the delegate answers under are Drover's, checked here on the screen Drover captured, never on anything the
// delegate or the session says: no option that loosens future prompts ("don't ask again", "always", auto-accept,
// bypass), and no yes to a destructive command. A refused answer goes to the owner at once, as does anything the
// delegate escalates; an item nobody acted on within the hold goes to the owner too, unless its screen moved on.
//
// The registry lives in <state>/delegate-items.json on the hub. Everything a delegate does is a `delegate` event.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as delegates from './delegates.js';
import * as hosts from './hosts.js';
import { isReservedActor } from './owner.js';
import { dialogSummary, regionOf, withoutSidePane } from './tmux.js';
import { LOOSENS } from './loosens.js';

export const _deps = {
  now: () => Date.now(),
  stateDir: () => delegates._deps.stateDir(),
  dispatch: null,          // set by start(): core/api.js dispatch
  page: null,              // set by start(): the ask hub's page (core/ask/ops.js pageOwner)
  log: (...a) => console.error('[delegate-items]', ...a),
};

// Which alerts a delegate gets: everything that asks for the owner or tells them something broke. Not the
// informational ones (finished turns, launches, merge requests, host resources), and never one its own action caused.
export const CATEGORIES = new Set(['needs-you', 'error', 'held', 'manager']);
const ANSWERABLE = new Set(['dialog', 'question', 'status']);
const CAPTURE_LINES = 60;
const MAX_OPEN = 200;

const file = () => path.join(_deps.stateDir(), 'delegate-items.json');
// The hub's daemon (start) owns the items and keeps them in memory. Any other process on the hub reads the file again
// whenever it changed: a peer's rpc that another host sends a key through (core/api.js runs the op there, holds and
// all) started before the hold was filed, and lives on after it ends.
let items = null, owned = false, stamp = null;
function loadItems() {
  if (items && owned) return items;
  let now = '';
  try { const st = statSync(file()); now = `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { now = ''; }
  if (items && now === stamp) return items;
  stamp = now;
  try { const d = JSON.parse(readFileSync(file(), 'utf8')); items = new Map(Object.entries(d.items ?? {})); }
  catch { items = new Map(); }
  return items;
}
function saveItems() {
  mkdirSync(_deps.stateDir(), { recursive: true });
  // Closed items older than a day go: the truth file keeps their record.
  const now = _deps.now();
  for (const [id, it] of items) if (it.state !== 'open' && now - Date.parse(it.closedAt ?? it.createdAt) > 86_400_000) items.delete(id);
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ items: Object.fromEntries(items) }, null, 1), { mode: 0o600 });
  renameSync(tmp, file());
}
/** Tests: start over with no items, or with these (as the file holds them); fromFile: as a process that does not own them (it reads the file). */
export function _reset(list = [], { fromFile = false } = {}) {
  items = fromFile ? null : new Map(list.map((it) => [it.id, it]));
  owned = !fromFile; stamp = null;
}

// ------------------------------------------------------------------ the answer rules
// An option that grants more than this one answer (core/loosens.js).
export { LOOSENS };
// A command that cannot be taken back, or that ships: a yes to it is the owner's.
export const DESTRUCTIVE = /\brm\s+-[a-z]*(rf|fr)\b|\brm\s+-[a-z]*r[a-z]*\s+-[a-z]*f|git\s+push\b[^\n]*(--force|\s-f\b|--force-with-lease)|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|git\s+branch\s+-D|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bdelete\s+from\b|terraform\s+(apply|destroy)|kubectl\s+delete|helm\s+uninstall|gh\s+(pr\s+merge|repo\s+delete|release\s+delete)|aws\s+\S+\s+(delete|terminate|remove)-|\bmkfs\b|\bdd\s+if=|docker\s+(system\s+prune|volume\s+rm|rm\s+-f)|systemctl\s+(stop|disable|mask)\b|\b(shutdown|reboot|halt)\b|launchctl\s+(unload|bootout)|\bsecurity\s+delete-|\bbw\s+(delete|edit)|deploy[-_a-z]*\.sh\b|npm\s+publish|cargo\s+publish|chmod\s+-R\s+777/i;

/** A reported prompt drawn as a dialog: its text, then its options numbered as the session numbers its keys. */
export function reportedScreen(it) {
  const label = (o) => (typeof o === 'string' ? o : o?.label ?? o?.text ?? '');
  return `${it.title ?? ''}\n${it.body ?? ''}\n${(it.options ?? []).map((o, i) => `${i + 1}. ${label(o)}`).join('\n')}`;
}

/** The numbered options a dialog draws, and the one its cursor is on. */
export function dialogOptions(screen) {
  const opts = new Map();
  let selected = null;
  // Without a pane docked beside the dialog: its lines would end an option's label, or read as options themselves.
  for (const l of withoutSidePane(screen).split('\n').slice(-30)) {
    const m = /^\s*[│|]?\s*(❯|›|>|▶)?\s*(\d)[.)]\s+(.+?)\s*[│|]?\s*$/.exec(l);
    if (m) { opts.set(m[2], m[3]); if (m[1]) selected = m[2]; }
  }
  return { opts, selected };
}

/**
 * Whether a delegate may press `key` on this dialog: { ok: true, label } or { ok: false, why }. The label is what the
 * key picks as the screen draws it.
 */
export function dialogRule(screen, key, policy = {}) {
  const { opts, selected } = dialogOptions(screen);
  const k = String(key);
  let label = null;
  if (/^\d$/.test(k)) label = opts.get(k) ?? null;
  else if (k === 'Enter') label = selected ? opts.get(selected) : null;
  else if (/^(Escape|n|N|C-c)$/.test(k)) label = 'No (escape)';
  else if (/^(y|Y)$/.test(k)) label = 'Yes';
  else if (/^(a|A)$/.test(k)) label = 'Always';
  if (label === null) return { ok: false, why: `cannot tell which option ${k} picks on this screen` };
  if (LOOSENS.test(label) && policy.loosen !== 'delegate') return { ok: false, why: `"${label}" loosens future prompts: only the owner grants that`, label };
  const no = /^\s*(no\b|cancel|reject|deny|decline|keep planning|stop|esc)/i.test(label);
  const region = withoutSidePane(screen).split('\n').slice(-25).join('\n');
  if (!no && policy.destructive !== 'delegate' && DESTRUCTIVE.test(region)) return { ok: false, why: `a yes to a destructive or shipping command (${(region.match(DESTRUCTIVE) ?? [''])[0]}) is the owner's`, label };
  return { ok: true, label };
}

// ------------------------------------------------------------------ items
const newId = () => `dn_${randomBytes(5).toString('hex')}`;
const lower = (h) => String(h).toLowerCase();
/** This machine: no host, `local`, or one of its own names (its short name, its fleet alias), in any case. */
const isLocal = (h) => !h || h === hosts.LOCAL || h === hosts.localShortName() || hosts.selfNames().includes(lower(h));
const onHost = (h, args) => (isLocal(h) ? args : { ...args, host: h });
/**
 * Whether an item is about a pane on host: this machine's when no host (or this machine) is named, else that host's (by
 * name, in any case). host may be every name one other machine goes by (core/api.js remoteHold: the ssh aliases the
 * fleet ties to it, and the names it gives itself), so a hold filed under one of them holds a key sent through another.
 */
const onThat = (it, host) => {
  if (host == null || (!Array.isArray(host) && isLocal(host))) return isLocal(it.host);
  return !isLocal(it.host) && (Array.isArray(host) ? host.map(lower) : [lower(host)]).includes(lower(it.host));
};

/** The delegate's view of an item: what came in, the screen, and what it may do. */
export function view(it) {
  return {
    id: it.id, type: 'notice', delegate: it.delegate, kind: it.kind, category: it.category, state: it.state, host: it.host, target: it.target ?? null,
    sessionId: it.sessionId ?? null, name: it.name ?? null, engine: it.engine ?? null, title: it.title, body: it.body ?? '',
    untrusted: it.untrusted === true, source: it.source ?? null, createdAt: it.createdAt, holdUntil: it.holdUntil,
    answer: it.answer, ...(it.options?.length ? { options: it.options } : {}), screen: it.screen ?? null, hash: it.hash ?? null,
    ...(it.closedAt ? { closedAt: it.closedAt, outcome: it.outcome } : {}),
    ...(it.released ? { released: it.released } : {}),
  };
}

/** One alert in, maybe one item out (null when the delegate does not take it). */
export async function fromAlert(alert) {
  const h = delegates.holdFor(alert.urgent ? 'urgent' : 'normal');
  if (!h) return null;
  if (!CATEGORIES.has(alert.category) || !(h.policy?.categories ?? [...CATEGORIES]).includes(alert.category)) return null;
  if (alert.test) return null;
  if (String(alert.key ?? '').startsWith('ask|')) return null;   // asks come through the ask hub (core/ask/router.js)
  if (delegates.isDelegateActor(alert.actor)) return null;
  const all = loadItems();
  // The same alert again (a new dialog on a pane that still has an open item): the item takes the new screen and goes
  // to the delegate again, so it never acts on a screen that is gone.
  const same = alert.key ? [...all.values()].find((x) => x.key === alert.key && x.state === 'open') : null;
  if (same) {
    if (await refresh(same)) { saveItems(); delegates.emitItem(view(same)); }
    return null;
  }
  if ([...all.values()].filter((x) => x.state === 'open').length >= MAX_OPEN) return null;
  const now = _deps.now();
  const it = {
    id: newId(), key: alert.key ?? null, kind: alert.kind ?? 'notice', category: alert.category, host: alert.host ?? hosts.localShortName(),
    target: alert.target ?? null, sessionId: alert.sessionId ?? null, name: alert.name ?? null, engine: alert.engine ?? null,
    title: String(alert.title ?? '').slice(0, 300), body: String(alert.body ?? '').slice(0, 2000), untrusted: alert.untrusted === true,
    source: alert.source ?? alert.actor ?? null, reported: alert.meta?.reported === true, options: (alert.meta?.options ?? []).slice(0, 12),
    answer: alert.kind === 'dialog' ? 'keys' : ANSWERABLE.has(alert.kind) ? 'reply' : 'ack',
    createdAt: new Date(now).toISOString(), holdUntil: new Date(now + h.ms).toISOString(), delegate: h.delegate, state: 'open',
  };
  if (it.target && _deps.dispatch) {
    const c = await _deps.dispatch('tmux.capture', onHost(it.host, { target: it.target, lines: CAPTURE_LINES })).catch(() => null);
    if (c) takeScreen(it, c);
  } else if (alert.meta?.hash) it.hash = alert.meta.hash;
  all.set(it.id, it);
  saveItems();
  await delegates.audit(h.delegate, 'notice', { item: it.id, kind: it.kind, category: it.category, host: it.host, target: it.target, sessionId: it.sessionId, title: it.title.slice(0, 200) }).catch(() => {});
  delegates.emitItem(view(it));
  return it;
}

const clean = (t) => String(t ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').slice(-8000);
const isDialog = (c) => (c?.screen?.state ?? c?.screen) === 'dialog';
/** Text compared without its spacing: a dialog drawn at another width (a resize) wraps and pads it otherwise. */
const squash = (t) => (t == null ? null : String(t).replace(/\s+/g, ''));
/**
 * What makes two screens the same dialog: what it is about (its own lines above its question: the tool, the command,
 * the file, the call), its question and its options; never the lines around it, its rules or the width. Every Bash
 * prompt in a project asks the same question with the same options: only its command tells two apart.
 */
export function sig(screen) {
  const d = dialogSummary(screen);
  const region = regionOf(screen);
  const about = region ? squash(region.body.filter((l) => !/^\s*[╌─]+\s*$/.test(l)).join('\n')) : null;
  return JSON.stringify([about, squash(d?.question ?? null), (d?.options ?? []).map((o) => squash(typeof o === 'string' ? o : o?.label ?? o?.text ?? JSON.stringify(o)))]);
}
/** The screen an item is about, as read now: kept cut, with its hash and the sig of the whole of it (sig reads the dialog from its rule down, which a cut screen may have lost). */
function takeScreen(it, c) {
  const text = String(c.text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  it.screen = text.slice(-8000);
  it.hash = c.hash ?? null;
  it.sig = sig(text);
}
const sigOf = (it) => it.sig ?? (it.screen ? sig(it.screen) : null);

/**
 * The delegate heard of a dialog some other way (a manager's note, a bot, the owner): Drover reads that pane and,
 * only when it shows a dialog, opens an item for it the delegate can answer under the same rules.
 */
export async function fromPane(delegate, { host, target }) {
  if (!target || typeof target !== 'string') return fail(400, 'target (a tmux target such as work:@3) is required');
  const h = host && !isLocal(host) ? host : hosts.localShortName();
  const open = [...loadItems().values()].find((x) => x.state === 'open' && x.target === target && (x.host === h || (isLocal(x.host) && isLocal(h))));
  if (open) { await refresh(open); saveItems(); return { ok: true, item: view(open), existing: true }; }
  const c = await _deps.dispatch('tmux.capture', onHost(h, { target, lines: CAPTURE_LINES })).catch((e) => ({ error: e.message }));
  if (c?.error) return fail(404, `cannot read ${target} on ${h}: ${String(c.error).slice(0, 120)}`);
  if (!isDialog(c)) return fail(409, `${target} on ${h} shows no dialog now (${c?.screen?.state ?? c?.screen ?? 'unknown'})`);
  const p = delegates.holdFor('normal');
  const now = _deps.now();
  const it = { id: newId(), key: `pane|${h}|${target}|${c.hash}`, kind: 'dialog', category: 'needs-you', host: h, target, sessionId: null, name: target, engine: null, title: `${target} on ${h} shows a dialog`, body: '', untrusted: false, source: delegates.actorOf(delegate), reported: false, options: [], answer: 'keys', createdAt: new Date(now).toISOString(), holdUntil: new Date(now + (p?.ms ?? 600_000)).toISOString(), delegate, state: 'open' };
  takeScreen(it, c);
  loadItems().set(it.id, it);
  saveItems();
  await delegates.audit(delegate, 'notice', { item: it.id, kind: 'dialog', host: h, target, title: it.title, opened: true });
  return { ok: true, item: view(it) };
}

/** Read the item's pane again: true when its screen changed (screen and hash updated). */
async function refresh(it) {
  if (!it.target || !_deps.dispatch) return false;
  const c = await _deps.dispatch('tmux.capture', onHost(it.host, { target: it.target, lines: CAPTURE_LINES })).catch(() => null);
  if (!c || !c.hash || c.hash === it.hash) return false;
  takeScreen(it, c);
  return true;
}

export const get = (id) => loadItems().get(String(id ?? '')) ?? null;

// The items that hold a pane's dialog: the ones about a dialog (on screen, a prompt a session reported, a held peer
// message, a session waiting on an answer). A notice (an agent's report, a session that died, the manager's reply)
// holds nothing. An item with no kind at all is taken for a dialog.
const HOLDS = new Set(['dialog', 'question', 'status', 'held-message']);
const ESCALATED_HOLD_MS = 6 * 3_600_000;
const holdsDialog = (it) => it.kind == null || HOLDS.has(it.kind);
// Sent to the owner: by the delegate (escalated), or because it did not act in time (timeout, the owner told). Only the
// owner answers that dialog then, until its pane shows it no more (released, sweep) or 6 hours pass.
const OWNERS = new Set(['escalated', 'timeout']);
const escalatedLately = (it, now) => OWNERS.has(it.state) && !it.released && now - Date.parse(it.closedAt ?? it.createdAt) < ESCALATED_HOLD_MS;

/**
 * Whether any dialog on this host is held now, or on host when one is named (the hub, about to send a key there; a
 * name, or every name of that machine): when none is, no key needs a lookup to be let through.
 */
export function holding(host) {
  const now = _deps.now();
  for (const it of loadItems().values()) if (onThat(it, host) && holdsDialog(it) && (it.state === 'open' || escalatedLately(it, now))) return true;
  return false;
}

/** The other hosts a dialog is held on now, as their holds name them (lower case): none means no key sent elsewhere needs a lookup. */
export function heldHosts() {
  const now = _deps.now(), out = new Set();
  for (const it of loadItems().values()) if (!isLocal(it.host) && holdsDialog(it) && (it.state === 'open' || escalatedLately(it, now))) out.add(lower(it.host));
  return [...out];
}

/** The ids of the prompts sessions reported on host that are held now (no pane: their hash is the prompt's id), so that host can say which are still asked. */
export function heldPrompts(host) {
  const now = _deps.now();
  return [...loadItems().values()].filter((it) => onThat(it, host) && holdsDialog(it) && !it.target && it.hash && (it.state === 'open' || escalatedLately(it, now))).map((it) => it.hash);
}

/**
 * Whether the dialog an escalated item was about is the one this answer acts on. An item about a prompt the session
 * reported names no pane and has no screen of its own (its hash is the prompt's id): it is that prompt while the
 * prompt is still asked (asked), whatever screen the answer acts on, or none. Else, with no screen to compare (an
 * answer by request id, or a pane that could not be read) it may be; with one, the same screen (expect), or the same
 * dialog drawn again (dialog: sig of the screen shown now; a resize changes the hash, not the dialog).
 */
function sameDialog(it, { expect, dialog, asked }) {
  if (!it.target) return asked ? asked(it.hash) !== false : true;
  if (!expect && !dialog) return true;
  if (expect && expect === it.hash) return true;
  return Boolean(dialog) && sigOf(it) === dialog;
}

/**
 * Why another agent may not press a key on this pane now, or null. While the delegate holds a dialog it answers
 * first; once it sent the dialog to the owner, only the owner answers that dialog (a manager or an agent that answers
 * it anyway would undo the escalation). The owner and the delegate itself are never stopped here.
 *
 * A hold is found under the pane (target, or any spelling of it in targets) or the session (sessionId, or any in
 * sessionIds: a prompt a session reports itself names no pane). unplaced: the session's pane cannot be found, so a hold
 * filed under a pane no session was tied to may be this one. since leaves out holds filed before a request's dialog
 * came up; expect and dialog are the screen the answer acts on (sameDialog); asked(promptId) false: that reported
 * prompt is asked no more, and its hold holds nothing. host: the pane is on that host, a name or every name of that
 * machine (the hub checks a key it sends there, core/api.js remoteHold); else on this one.
 */
export function answerBlock(target, actor, expect, { host, since, sessionId, targets = [], sessionIds = [], dialog, unplaced = false, asked } = {}) {
  if (isReservedActor(actor)) return null;
  const panes = new Set([target, ...targets].filter(Boolean)), sessions = new Set([sessionId, ...sessionIds].filter(Boolean));
  if (!panes.size && !sessions.size) return null;
  const now = _deps.now();
  for (const it of loadItems().values()) {
    if (!onThat(it, host) || !holdsDialog(it)) continue;
    const ours = (it.target && panes.has(it.target)) || (it.sessionId && sessions.has(it.sessionId)) || (unplaced && it.target && !it.sessionId);
    if (!ours) continue;
    if (Number.isFinite(since) && Date.parse(it.createdAt) < since) continue;
    // A prompt a session reported that is asked no more (answered, or settled when its turn went on) holds nothing,
    // whether the delegate still has it or sent it on.
    if (!it.target && it.hash && asked && asked(it.hash) === false) continue;
    if (it.state === 'open') return `refused: this dialog is with the owner's delegate (${it.id}), which answers it first`;
    if (escalatedLately(it, now) && sameDialog(it, { expect, dialog, asked })) return `refused: the owner's delegate sent this dialog to the owner (${it.id}); only the owner answers it`;
  }
  return null;
}
export const open = () => [...loadItems().values()].filter((x) => x.state === 'open').map(view);

function close(it, outcome, by) {
  it.state = outcome.state ?? 'done';
  it.closedAt = new Date(_deps.now()).toISOString();
  it.outcome = { ...outcome, by };
  saveItems();
}
const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

async function escalateItem(it, { delegate, reason, urgent = true }) {
  const who = delegates.labelOf(delegate);
  const where = [it.name, it.host].filter(Boolean).join(' on ');
  const r = _deps.page ? await _deps.page({ source: delegates.actorOf(delegate), key: `delegate|${it.id}`, title: `${who}: ${where || it.title} needs you`, body: `${String(reason).slice(0, 300)} · ${it.title}`, urgent, byDelegate: delegate, covers: it.sessionId ?? null }) : { skipped: 'no ask hub here' };
  close(it, { state: 'escalated', reason: String(reason).slice(0, 300), page: r?.pageId ?? null }, delegates.actorOf(delegate));
  await delegates.audit(delegate, 'escalate', { item: it.id, kind: it.kind, reason: String(reason).slice(0, 300), paged: Boolean(r?.pageId), ...(r?.skipped || r?.error ? { pageError: r.skipped ?? r.error } : {}) });
  return { ok: true, escalated: it.id, page: r };
}

/** The delegate presses a key on a dialog item, under the answer rules. */
export async function pressKey(id, { delegate, key, reason }) {
  const it = get(id);
  if (!it) return fail(404, `no item ${id}`);
  if (it.state !== 'open') return fail(409, `${id} is ${it.state}`);
  if (it.answer !== 'keys') return fail(400, `${id} is a ${it.kind}: reply to it (or mark it done), keys are for dialogs`);
  {
    // A prompt a session reports itself (no pane to read) is checked on the options and text Drover recorded for it,
    // under the same rules: its "this session" and "always" choices loosen prompts too.
    const rule = dialogRule(it.reported ? reportedScreen(it) : it.screen, key, delegates.policyOf(delegate));
    if (!rule.ok) {
      await delegates.audit(delegate, 'refused', { item: it.id, tried: 'key', key: String(key), why: rule.why });
      const esc = await escalateItem(it, { delegate, reason: `refused for ${delegates.labelOf(delegate)}: ${rule.why}` });
      return fail(403, `refused: ${rule.why}. Sent to the owner.`, { escalated: esc.escalated });
    }
  }
  const actor = delegates.actorOf(delegate);
  let r;
  if (it.reported) r = await _deps.dispatch('sessions.answer', onHost(it.host, { id: it.sessionId, key: String(key), expect: it.hash, actor }));
  else {
    // The pane is read again right before each press: a Claude Code screen redraws lines that are not the dialog (a
    // spinner, a clock), which changes its hash between the delegate's read and its key. The same dialog (its question
    // and options) is answered on the fresh screen, checked again by the rules; a different dialog is never answered,
    // the item takes it and the delegate decides again. At most 3 tries.
    for (let attempt = 0; attempt < 3; attempt++) {
      const c = await _deps.dispatch('tmux.capture', onHost(it.host, { target: it.target, lines: CAPTURE_LINES })).catch(() => null);
      const text = c ? clean(c.text) : '';
      if (!c || !c.hash || !isDialog(c)) { r = { refused: true, reason: 'no dialog on the pane now' }; break; }
      if (sig(String(c.text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')) !== sigOf(it)) {
        takeScreen(it, c); saveItems();
        await delegates.audit(delegate, 'refused', { item: it.id, tried: 'key', key: String(key), why: 'a different dialog is on the pane now' });
        return fail(409, 'a different dialog is on the pane now: the item holds it. Read it (drover-lux items) and decide again.', { item: view(it) });
      }
      const again = dialogRule(text, key, delegates.policyOf(delegate));
      if (!again.ok) {
        await delegates.audit(delegate, 'refused', { item: it.id, tried: 'key', key: String(key), why: again.why });
        const esc = await escalateItem(it, { delegate, reason: `refused for ${delegates.labelOf(delegate)}: ${again.why}` });
        return fail(403, `refused: ${again.why}. Sent to the owner.`, { escalated: esc.escalated });
      }
      r = await _deps.dispatch('tmux.answer', onHost(it.host, { target: it.target, key: String(key), expect: c.hash, actor }));
      if (!(r?.refused && /screen changed/i.test(String(r.reason ?? '')))) break;
    }
  }
  if (r?.refused) {
    await delegates.audit(delegate, 'refused', { item: it.id, tried: 'key', key: String(key), why: String(r.reason ?? r.error ?? 'the pane refused it').slice(0, 300) });
    // The screen moved since Drover read it: the item takes the screen as it is now, and the delegate decides again.
    const changed = await refresh(it);
    if (changed) saveItems();
    return fail(409, `the pane refused it: ${r.reason ?? r.error ?? 'its screen changed'}${changed ? '. The item now holds the current screen: read it (drover-lux items) and decide again.' : ''}`, changed ? { item: view(it) } : {});
  }
  close(it, { state: 'answered', key: String(key), reason: reason ?? null }, actor);
  await delegates.audit(delegate, 'answer', { item: it.id, kind: it.kind, host: it.host, target: it.target, key: String(key), ...(reason ? { reason: String(reason).slice(0, 500) } : {}) });
  return { ok: true, answered: it.id, key: String(key) };
}

/** The delegate answers a session that stopped on a question: its words go to that session. */
export async function reply(id, { delegate, text, reason }) {
  const it = get(id);
  if (!it) return fail(404, `no item ${id}`);
  if (it.state !== 'open') return fail(409, `${id} is ${it.state}`);
  if (!it.sessionId) return fail(400, `${id} names no session to reply to`);
  const words = String(text ?? '').trim();
  if (!words) return fail(400, 'a reply needs text');
  const actor = delegates.actorOf(delegate);
  // A session takes its user's answer only as input typed into it: a message from another session is a teammate's
  // word, never the user's (Claude Code says so and keeps waiting, seen live). So a session in a tmux pane gets the
  // reply typed there, openly marked as the delegate's (tmux.send refuses while a dialog is on the screen); one with
  // no pane gets it as a message.
  const typed = `(${delegates.labelOf(delegate)}, answering for the owner) ${words}`;
  if (it.target) {
    const r = await _deps.dispatch('tmux.send', onHost(it.host, { target: it.target, text: typed, enter: true, actor }));
    if (r?.ok === false || r?.refused) return fail(409, `the pane refused the reply: ${r.reason ?? r.error ?? 'a dialog is on screen'}`);
  } else await _deps.dispatch('sessions.message', onHost(it.host, { id: it.sessionId, text: `[${delegates.labelOf(delegate)} for the owner, delegate] ${words}`, actor }));
  close(it, { state: 'answered', reply: words.slice(0, 500), reason: reason ?? null }, actor);
  await delegates.audit(delegate, 'answer', { item: it.id, kind: it.kind, host: it.host, sessionId: it.sessionId, reply: words.slice(0, 500), ...(reason ? { reason: String(reason).slice(0, 500) } : {}) });
  return { ok: true, answered: it.id };
}

/** The delegate took care of it (or nothing is needed): closed, and the owner is not told. */
export async function done(id, { delegate, reason }) {
  const it = get(id);
  if (!it) return fail(404, `no item ${id}`);
  if (it.state !== 'open') return fail(409, `${id} is ${it.state}`);
  close(it, { state: 'done', reason: reason ?? null }, delegates.actorOf(delegate));
  await delegates.audit(delegate, 'answer', { item: it.id, kind: it.kind, done: true, ...(reason ? { reason: String(reason).slice(0, 500) } : {}) });
  return { ok: true, done: it.id };
}

export async function escalate(id, { delegate, reason }) {
  const it = get(id);
  if (!it) return fail(404, `no item ${id}`);
  if (it.state !== 'open') return fail(409, `${id} is ${it.state}`);
  return escalateItem(it, { delegate, reason: reason || 'the delegate sends it to you' });
}

/**
 * Items nobody acted on within the hold go to the owner, unless the pane's screen moved on (someone answered it there,
 * or the session went on). Also when the delegate is off: everything open goes to the owner.
 */
export async function sweep() {
  const now = _deps.now();
  for (const it of [...loadItems().values()].filter((x) => x.state === 'open')) {
    const off = !delegates.active().some((d) => d.id === it.delegate);
    if (!off && Date.parse(it.holdUntil) > now) continue;
    if (it.target && it.hash && _deps.dispatch) {
      const c = await _deps.dispatch('tmux.capture', onHost(it.host, { target: it.target, lines: CAPTURE_LINES })).catch((e) => (/can't find|no such|not found|no server/i.test(String(e?.message)) ? { gone: true } : null));
      if (c?.gone || (c && c.hash !== it.hash && c.screen?.state !== 'dialog' && c.screen !== 'dialog')) {
        close(it, { state: 'resolved', reason: c.gone ? 'the pane is gone' : 'the screen moved on' }, 'drover');
        await delegates.audit(it.delegate, 'timeout', { item: it.id, kind: it.kind, resolved: true });
        continue;
      }
    }
    // A prompt the session reported (no pane): resolved once its host says it is asked no more.
    if (!it.target && it.hash && await promptGone(it)) {
      close(it, { state: 'resolved', reason: 'the prompt is asked no more' }, 'drover');
      await delegates.audit(it.delegate, 'timeout', { item: it.id, kind: it.kind, resolved: true });
      continue;
    }
    const r = _deps.page ? await _deps.page({ source: delegates.actorOf(it.delegate), key: `delegate|${it.id}`, title: `${[it.name, it.host].filter(Boolean).join(' on ') || it.title} needs you`, body: `${off ? 'Your delegate is off' : `${delegates.labelOf(it.delegate)} did not act in time`} · ${it.title}`, urgent: false, byDelegate: it.delegate, covers: it.sessionId ?? null }) : null;
    close(it, { state: 'timeout', page: r?.pageId ?? null }, 'drover');
    await delegates.audit(it.delegate, 'timeout', { item: it.id, kind: it.kind, paged: Boolean(r?.pageId) });
  }
  await releaseMoved(now);
}

/**
 * Whether the host of an item about a prompt a session reported (no pane; its hash is the prompt's id) says that prompt
 * is asked no more (delegates.holdFacts with no op: a request settled, a Hermes prompt its gateway no longer holds). A
 * host that cannot say keeps it.
 */
async function promptGone(it) {
  if (!_deps.dispatch) return false;
  const f = await _deps.dispatch('delegates.holdFacts', onHost(it.host, { ids: [it.hash], ...(it.sessionId ? { sessionIds: [it.sessionId] } : {}) })).catch(() => null);
  return f?.asked?.[it.hash] === false;
}

/**
 * A dialog sent to the owner is held until its pane shows it no more (the owner answered it, or the session went on):
 * read at two sweeps in a row, so one redraw (copy mode, a resize) does not end the hold. A pane that cannot be read
 * keeps it; a pane that is gone ends it. A prompt a session reported (no pane) is held while it is asked: answerBlock
 * asks on each act, and the sweep lets it go once its host says it is asked no more (a settled prompt is not asked
 * again, so one reading is enough).
 */
async function releaseMoved(now) {
  if (!_deps.dispatch) return;
  let changed = false;
  for (const it of [...loadItems().values()].filter((x) => !x.target && x.hash && holdsDialog(x) && escalatedLately(x, now))) {
    if (!(await promptGone(it))) continue;
    it.released = { at: new Date(now).toISOString(), reason: 'the prompt is asked no more' };
    changed = true;
  }
  for (const it of [...loadItems().values()].filter((x) => x.target && holdsDialog(x) && escalatedLately(x, now))) {
    const c = await _deps.dispatch('tmux.capture', onHost(it.host, { target: it.target, lines: CAPTURE_LINES })).catch((e) => (/can't find|no such|not found|no server/i.test(String(e?.message)) ? { gone: true } : null));
    if (!c) continue;
    const still = !c.gone && isDialog(c) && (c.hash === it.hash || sig(String(c.text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')) === sigOf(it));
    if (still) { if (it.movedAt) { delete it.movedAt; changed = true; } continue; }
    if (!c.gone && !it.movedAt) { it.movedAt = new Date(now).toISOString(); changed = true; continue; }
    it.released = { at: new Date(now).toISOString(), reason: c.gone ? 'the pane is gone' : 'the screen moved on' };
    delete it.movedAt;
    changed = true;   // kept on the item (its audit says escalated or timed out; the truth file's actions stay as they are)
  }
  if (changed) saveItems();
}

let timer = null;
/** On the hub: take the notifier's alerts and sweep every 30 s. Returns a stop function. */
export function start({ dispatch, notifier, page }) {
  loadItems();
  owned = true;
  _deps.dispatch = dispatch;
  _deps.page = page;
  const off = notifier.on((batch) => {
    for (const a of Array.isArray(batch) ? batch : [batch]) fromAlert(a).catch((e) => _deps.log('item', e.message));
  });
  timer = setInterval(() => sweep().catch((e) => _deps.log('sweep', e.message)), 30_000);
  timer.unref?.();
  return () => { clearInterval(timer); if (typeof off === 'function') off(); };
}
