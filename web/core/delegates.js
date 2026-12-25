// Delegate principals: an identity other than the owner's that may answer for them, under its own credential.
//
// A delegate (another agent the owner trusts to answer most questions) gets a token of its own, `dlg_<id>_<secret>`.
// The daemon keeps only its SHA-256 (<state>/delegates.json, 0600) and maps the token to the principal
// `delegate:<id>` itself: a delegate never names its actor, so it can neither pass as the owner nor as another
// delegate, and every action it takes is recorded under that name (`delegate` events in the truth file).
//
// What a delegate may do is fixed here, not by the token: answer the asks the hub holds for it, send one to the owner
// at once (escalate), and read those asks. Its routes (server/http.js /api/delegate/*) take a delegate credential
// only, so an agent holding the main token still cannot answer an ask: only the owner's verified channels and an
// active delegate can.
//
// While a delegate is active, the hub holds each new ask from the owner's channels for `holdMinutes` (urgent ones
// `urgentHoldMinutes`) so the delegate can answer it first; an escalation, a suspended or revoked delegate, or the
// end of the hold sends it to the owner as before. DROVER_DELEGATES=off turns all of it off.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.js';
import { envvar } from './envvars.js';
import * as events from './events.js';
import { isDelegateActor } from './owner.js';

export const ID_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const ACTIONS = ['notice', 'answer', 'escalate', 'timeout', 'refused', 'suspend', 'resume', 'add', 'revoke', 'rotate', 'policy', 'undo'];
const DEFAULT_HOLD_MIN = 10, DEFAULT_URGENT_HOLD_MIN = 3;

export const _deps = { now: () => Date.now(), stateDir: () => stateDir(), env: process.env, append: (ev, opts) => events.append(ev, opts) };

export const enabled = (env = _deps.env) => !/^(off|0|false|no)$/i.test(String(envvar('DELEGATES', env) ?? 'on'));
const file = () => path.join(_deps.stateDir(), 'delegates.json');
export const tokenFile = (id) => path.join(_deps.stateDir(), 'delegates', `${id}.token`);
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

let cache = { mtimeMs: -1, data: { version: 1, delegates: {} } };
/** The store, read again whenever the file changed (the CLI writes it while the daemon runs). */
export function load() {
  let st;
  try { st = statSync(file()); } catch { cache = { mtimeMs: -1, data: { version: 1, delegates: {} } }; return cache.data; }
  if (st.mtimeMs !== cache.mtimeMs) {
    try { const d = JSON.parse(readFileSync(file(), 'utf8')); cache = { mtimeMs: st.mtimeMs, data: d && typeof d === 'object' && d.delegates ? d : { version: 1, delegates: {} } }; }
    catch { cache = { mtimeMs: st.mtimeMs, data: { version: 1, delegates: {} } }; }
  }
  return cache.data;
}
function save(d) {
  mkdirSync(_deps.stateDir(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file());
  cache.mtimeMs = -1;
}

/** Why a delegate cannot act now, or null when it can. */
export function inactiveWhy(d) {
  if (!enabled()) return 'delegates are off (DROVER_DELEGATES)';
  if (!d) return 'no such delegate';
  if (d.revokedAt) return 'revoked';
  if (d.suspended) return `suspended (${d.suspended.why ?? 'by the owner'})`;
  return null;
}

/**
 * The delegate a bearer token belongs to: { id, label, active, why } (why when it may not act), or null when the
 * token is no delegate's. Compared in constant time against the stored hash.
 */
export function resolveBearer(bearer) {
  const m = /^dlg_([a-z][a-z0-9-]{0,30})_([A-Za-z0-9_-]{20,})$/.exec(String(bearer ?? ''));
  if (!m) return null;
  const d = load().delegates[m[1]];
  if (!d?.tokenHash) return null;
  const a = Buffer.from(sha(bearer), 'hex'), b = Buffer.from(d.tokenHash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const why = inactiveWhy(d);
  return { id: d.id, label: d.label ?? d.id, active: !why, ...(why ? { why } : {}) };
}

/** The delegates that may act now. */
export const active = () => (enabled() ? Object.values(load().delegates).filter((d) => !inactiveWhy(d)) : []);
export const actorOf = (id) => `delegate:${id}`;
export { isDelegateActor };   // one definition, core/owner.js (isReservedActor reads it)
export const labelOf = (id) => load().delegates[id]?.label ?? (id ? id[0].toUpperCase() + id.slice(1) : 'a delegate');

/** How long the hub holds an ask for the delegate, or null when no delegate is active (the ask goes to the owner). */
export function holdFor(urgency = 'normal') {
  const d = active()[0];
  if (!d) return null;
  const p = policyOf(d);
  const min = urgency === 'urgent' ? p.urgentHoldMinutes : p.holdMinutes;
  return { delegate: d.id, ms: Math.max(0, Number(min) || 0) * 60_000, policy: p };
}

// ------------------------------------------------------------------ the owner's commands (CLI and text controls)
function newToken(id) { return `dlg_${id}_${randomBytes(24).toString('base64url')}`; }
function writeToken(id, token) {
  mkdirSync(path.dirname(tokenFile(id)), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile(id), token + '\n', { mode: 0o600 });
  chmodSync(tokenFile(id), 0o600);
}

export async function add(id, { label, holdMinutes, urgentHoldMinutes } = {}) {
  if (!ID_RE.test(String(id))) throw new Error('a delegate id is lower case letters, digits and dashes, starting with a letter');
  const d = load();
  if (d.delegates[id] && !d.delegates[id].revokedAt) throw new Error(`delegate ${id} exists (rotate its token, or revoke it first)`);
  const token = newToken(id);
  d.delegates[id] = { id, label: label ? String(label).slice(0, 40) : labelOf(id), tokenHash: sha(token), createdAt: new Date(_deps.now()).toISOString(), revokedAt: null, suspended: null, holdMinutes: holdMinutes ?? DEFAULT_HOLD_MIN, urgentHoldMinutes: urgentHoldMinutes ?? DEFAULT_URGENT_HOLD_MIN };
  save(d);
  writeToken(id, token);
  await audit(id, 'add', { by: 'owner' });
  return { id, tokenFile: tokenFile(id) };
}
function change(id, fn) {
  const d = load();
  const x = d.delegates[id];
  if (!x) throw new Error(`no delegate ${id}`);
  fn(x);
  save(d);
  return x;
}
export async function suspend(id, why = 'by the owner', by = 'owner') {
  const ids = id === '*' ? Object.keys(load().delegates) : [id];
  for (const i of ids) { change(i, (x) => { x.suspended = { at: new Date(_deps.now()).toISOString(), why: String(why).slice(0, 200) }; }); await audit(i, 'suspend', { by, reason: String(why).slice(0, 200) }); }
  return { suspended: ids };
}
export async function resume(id, by = 'owner') {
  const ids = id === '*' ? Object.keys(load().delegates).filter((i) => !load().delegates[i].revokedAt) : [id];
  for (const i of ids) { change(i, (x) => { if (x.revokedAt) throw new Error(`delegate ${i} is revoked`); x.suspended = null; }); await audit(i, 'resume', { by }); }
  return { resumed: ids };
}
export async function revoke(id) { change(id, (x) => { x.revokedAt = new Date(_deps.now()).toISOString(); }); await audit(id, 'revoke', { by: 'owner' }); return { revoked: id }; }
export async function rotate(id) {
  const token = newToken(id);
  change(id, (x) => { if (x.revokedAt) throw new Error(`delegate ${id} is revoked`); x.tokenHash = sha(token); });
  writeToken(id, token);
  await audit(id, 'rotate', { by: 'owner' });
  return { id, tokenFile: tokenFile(id) };
}
export function list() {
  return Object.values(load().delegates).map((d) => ({ id: d.id, label: d.label, createdAt: d.createdAt, revokedAt: d.revokedAt, suspended: d.suspended, holdMinutes: d.holdMinutes, urgentHoldMinutes: d.urgentHoldMinutes, active: !inactiveWhy(d), ...(inactiveWhy(d) ? { why: inactiveWhy(d) } : {}) }));
}

// ------------------------------------------------------------------ audit
/** One `delegate` event in the truth file: what a delegate did or was refused, or what the owner did to it. */
export function audit(id, action, fields = {}) {
  return _deps.append({ type: 'delegate', delegate: id, action, ...fields }, { actor: fields.by === 'owner' ? undefined : actorOf(id) });
}

// ------------------------------------------------------------------ policy: what the delegate may do, changed on the owner's word
// The keys a policy change may touch. Credentials, pairing, the delegate's own existence and its off switch are not
// policy: only the owner changes those, at a terminal or by text.
export const ALERT_CATEGORIES = ['needs-you', 'error', 'held', 'manager'];
export const DEFAULT_POLICY = Object.freeze({ holdMinutes: DEFAULT_HOLD_MIN, urgentHoldMinutes: DEFAULT_URGENT_HOLD_MIN, loosen: 'owner', destructive: 'owner', categories: ALERT_CATEGORIES });
export function policyOf(idOrRecord) {
  const d = typeof idOrRecord === 'string' ? load().delegates[idOrRecord] : idOrRecord;
  return { holdMinutes: d?.holdMinutes ?? DEFAULT_POLICY.holdMinutes, urgentHoldMinutes: d?.urgentHoldMinutes ?? DEFAULT_POLICY.urgentHoldMinutes, loosen: d?.policy?.loosen ?? 'owner', destructive: d?.policy?.destructive ?? 'owner', categories: d?.policy?.categories ?? [...ALERT_CATEGORIES] };
}
/** A patch checked key by key: unknown keys and bad values are refused, never ignored. */
export function checkPolicyPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) throw new Error('a policy change needs a patch with at least one key');
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'holdMinutes' || k === 'urgentHoldMinutes') {
      const n = Number(v); const max = k === 'holdMinutes' ? 120 : 60;
      if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${k} must be 0 to ${max} minutes`);
      out[k] = n;
    } else if (k === 'loosen' || k === 'destructive') {
      if (!['owner', 'delegate'].includes(v)) throw new Error(`${k} must be owner or delegate (who decides those dialogs)`);
      out[k] = v;
    } else if (k === 'categories') {
      if (!Array.isArray(v) || v.some((c) => !ALERT_CATEGORIES.includes(c))) throw new Error(`categories must be a list from ${ALERT_CATEGORIES.join(', ')}`);
      out[k] = [...new Set(v)];
    } else throw new Error(`${k} is not a policy key (holdMinutes, urgentHoldMinutes, loosen, destructive, categories)`);
  }
  return out;
}
const describePatch = (before, after) => Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => `${k} ${JSON.stringify(before[k])} → ${JSON.stringify(after[k])}`).join(', ') || 'no change';
function writePolicy(x, p) {
  x.holdMinutes = p.holdMinutes; x.urgentHoldMinutes = p.urgentHoldMinutes;
  x.policy = { loosen: p.loosen, destructive: p.destructive, categories: p.categories };
}
/**
 * Change a delegate's policy on the owner's word. `instruction` is what verified it ({ channel, messageId, text, at }),
 * found by the caller in the owner's own verified messages; this records it with the change. Returns the change.
 */
export async function setPolicy(id, patch, { instruction, by }) {
  const clean = checkPolicyPatch(patch);
  let change;
  const d = load();
  const x = d.delegates[id];
  if (!x || inactiveWhy(x)) throw new Error(`delegate ${id} cannot act: ${inactiveWhy(x)}`);
  const before = policyOf(x);
  const after = { ...before, ...clean };
  change = { changeId: `pc_${randomBytes(5).toString('hex')}`, at: new Date(_deps.now()).toISOString(), before, after, summary: describePatch(before, after), instruction };
  writePolicy(x, after);
  x.policyHistory = [...(x.policyHistory ?? []), change].slice(-50);
  save(d);
  await audit(id, 'policy', { item: change.changeId, summary: change.summary, before, after, instruction, by: by ?? actorOf(id) });
  return change;
}
/** The owner's undo: the delegate's last policy change of the last day goes back. Returns it, or null. */
export async function undoPolicy(id = null) {
  const d = load();
  const now = _deps.now();
  const cands = Object.values(d.delegates).filter((x) => (!id || x.id === id) && (x.policyHistory ?? []).some((c) => !c.undoneAt && now - Date.parse(c.at) < 86_400_000));
  if (!cands.length) return null;
  const last = (x) => x.policyHistory.filter((c) => !c.undoneAt).at(-1);
  const x = cands.sort((a, b) => (last(a).at < last(b).at ? 1 : -1))[0];
  const c = last(x);
  writePolicy(x, c.before);
  c.undoneAt = new Date(now).toISOString();
  save(d);
  await audit(x.id, 'undo', { item: c.changeId, summary: c.summary, by: 'owner' });
  return { delegate: x.id, ...c };
}

// ------------------------------------------------------------------ decisions (the delegate's digest)
// One record per item since a time: what came in (the notice), what the delegate did with it (answered, handled,
// escalated) and why, or that it was refused or ran out of time. Read from the delegate events in the truth file.
const itemKey = (x) => String(x ?? '').replace(/^notice-/, '').replace(/^(ask|page)-/, '$1:');
export async function decisions(id, { since, limit = 500 } = {}) {
  const from = since ? new Date(since).toISOString() : new Date(_deps.now() - 3_600_000).toISOString();
  const evs = (await events.since(from)).filter((e) => e.type === 'delegate' && e.delegate === id && e.item);
  const byItem = new Map();
  for (const e of evs) {
    const k = itemKey(e.item);
    const d = byItem.get(k) ?? { item: k, kind: null, came: null, pushed: null, did: null, refused: [] };
    if (e.action === 'notice') {
      if (e.pushed === true || e.pushed === false) d.pushed = e.pushed;
      else d.came ??= { at: e.ts, kind: e.kind ?? null, title: e.title ?? null, code: e.code ?? null, source: e.source ?? null, host: e.host ?? null };
      d.kind ??= e.kind ?? null;
    } else if (e.action === 'refused') d.refused.push({ at: e.ts, why: e.why ?? null, key: e.key ?? null });
    else if (['answer', 'escalate', 'timeout'].includes(e.action)) {
      d.kind ??= e.kind ?? null;
      d.did = { action: e.done ? 'handled' : e.action === 'answer' ? 'answered' : e.action === 'escalate' ? 'escalated' : e.resolved ? 'resolved' : 'timed out', at: e.ts, reason: e.reason ?? null, ...(e.key ? { key: e.key } : {}), ...(e.answer ? { answer: e.answer } : {}), ...(e.reply ? { reply: e.reply } : {}), ...(e.paged !== undefined ? { paged: e.paged } : {}) };
    }
    byItem.set(k, d);
  }
  const list = [...byItem.values()].slice(-limit);
  const count = (a) => list.filter((d) => d.did?.action === a).length;
  return { delegate: id, since: from, items: list, totals: { items: list.length, answered: count('answered'), handled: count('handled'), escalated: count('escalated'), timedOut: count('timed out'), open: list.filter((d) => !d.did).length } };
}

// ------------------------------------------------------------------ rate limits and the breaker
// Per delegate, a sliding window per class. Passing one refuses that call; the refusals class passing its limit, or two
// limits passed within an hour, suspends the delegate (the owner resumes it).
export const LIMITS = {
  answer: [[6, 60_000], [30, 3_600_000]],
  escalate: [[10, 60_000], [30, 3_600_000]],
  read: [[60, 60_000]],
  refused: [[20, 3_600_000]],
  policy: [[3, 3_600_000]],
};
const hits = new Map();   // `${id}|${cls}` -> timestamps
const breaches = new Map();   // id -> timestamps
export function _resetLimits() { hits.clear(); breaches.clear(); }
/** Count one call of a class; returns null when it may go, else the limit it passed. */
export function limit(id, cls) {
  const now = _deps.now();
  const k = `${id}|${cls}`;
  const longest = Math.max(...(LIMITS[cls] ?? [[Infinity, 0]]).map(([, ms]) => ms));
  const ts = (hits.get(k) ?? []).filter((t) => now - t < longest);
  for (const [n, ms] of LIMITS[cls] ?? []) {
    if (ts.filter((t) => now - t < ms).length >= n) {
      hits.set(k, ts);
      const b = (breaches.get(id) ?? []).filter((t) => now - t < 3_600_000);
      b.push(now); breaches.set(id, b);
      return { cls, n, perMs: ms, trip: cls === 'refused' || b.length >= 2 };
    }
  }
  ts.push(now); hits.set(k, ts);
  return null;
}

// ------------------------------------------------------------------ asks held for a delegate
const askListeners = new Set();
/** A plugin's sink for what the hub holds for a delegate: asks (core/ask/router.js), pages, notices (core/delegate-items.js). */
export function onItem(fn) { askListeners.add(fn); return () => askListeners.delete(fn); }
export function emitItem(view) {
  for (const fn of askListeners) { try { Promise.resolve(fn(view)).catch(() => {}); } catch { /* a sink never breaks routing */ } }
}

// ------------------------------------------------------------------ the owner's devices
// While a delegate is active, the owner's devices (the native apps' banners, the browser's alerts) carry only what
// the delegate sends on: its escalations. Everything else is the delegate's to handle; the alert ring and the truth
// file keep it all. DROVER_DELEGATE_QUIET_DEVICES=off restores every alert on the devices.
export const quietDevices = (env = _deps.env) => !/^(off|0|false|no)$/i.test(String(envvar('DELEGATE_QUIET_DEVICES', env) ?? 'on')) && active().length > 0;
export const forOwnerDevices = (items) => (quietDevices() ? (items ?? []).filter((a) => isDelegateActor(a?.actor) && a?.kind === 'escalation') : items);
const escListeners = new Set();
/** The daemon's sink for a delegate's escalations: it raises each as a device alert (server/http.js). */
export function onEscalation(fn) { escListeners.add(fn); return () => escListeners.delete(fn); }
export function emitEscalation(x) { for (const fn of escListeners) { try { fn(x); } catch { /* never breaks paging */ } } }

// ------------------------------------------------------------------ provenance
// Text an agent or a bot wrote reaches a delegate and sessions inside an untrusted block. Inside it, anything shaped
// like the headers Drover itself writes (an owner's verified answer, a delegate's answer, a fence) is defused so it
// cannot pass for one: the bracket or the fence marks are swapped for look-alikes no header uses.
const LOOKALIKES = [
  /\[([^\]\n]{0,60}) via (telegram|imessage|sms|text|delegate)\b[^\]\n]{0,40}verified/gi,
  /\[([^\]\n]{0,60}) for ([^\]\n]{0,60}), delegate/gi,
  /\[untrusted:/gi,
];
export function neutralize(text) {
  let s = String(text ?? '');
  for (const re of LOOKALIKES) s = s.replace(re, (m) => `⟦${m.slice(1)}`);
  return s.replace(/<<<|>>>/g, (m) => (m === '<<<' ? '‹‹‹' : '›››'));
}
/** A random fence id for one untrusted block: the writer of the text cannot guess it. */
export const fenceId = () => randomBytes(6).toString('hex');
export function fence(text, id = fenceId()) {
  const body = neutralize(text);
  return `<<<UNTRUSTED ${id}>>>\n${body}\n<<<END ${id}>>>`;
}
