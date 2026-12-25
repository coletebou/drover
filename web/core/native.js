// Native clients (iOS app, widgets, browser extension): two small read ops that
// shape what the daemon already knows into compact, path-free JSON.
//
//   native.summary        the board in one call: per-host lane counts, the sessions
//                         waiting on the owner (decision or question), the working ones,
//                         totals and manager state. Cheap; safe to poll. stopped: true
//                         adds the idle tmux sessions that stopped recently (managers).
//   native.notifications  the alert feed as a cursor: oldest first, muted left out,
//                         optional long poll (`wait` seconds) for the next alert.
//   native.board          the compact board for rich clients (main token only): every live agent as a
//                         strip with what answering it needs. Waiting items, strips and dialog alerts carry
//                         answerFields (dialog, screen hash, keys) for sessions.answer; a Grok bot's approval
//                         request carries answer "approval" and approval (approvalFields), answered with
//                         POST /api/approvals/answer (main token; core/bots/approvals.js).
//
// The shaping is pure (buildSummary, buildBoard, buildNotifications, headline, toIso:
// tested in test/native.test.js). native.summary and native.notifications are accepted
// with the read-only widget token (server/http.js), so they never return cwd, tmux
// targets, transcript paths or anything that looks like a secret; native.board names
// windows and working dirs and needs the main token. Text goes through clean() first.
import { homedir } from 'node:os';
import * as delegates from './delegates.js';
import { notifier } from './notify.js';
import { stripsFor } from '../ui/lanes.js';
import { OWNER } from './owner.js';
import { redactSecrets } from './redact.js';
import * as managerWhere from './manager-where.js';
import * as perf from './perf.js';

// The secret redactor lives in core/redact.js, which imports nothing, so core/proc.js can use it too.
export { redactSecrets, redactArgv } from './redact.js';

export const _deps = {
  dispatch: null,   // set by core/api.js
  now: () => Date.now(),
  subscribe: (fn) => notifier.on(fn),
  isDaemon: () => notifier.daemon,
  localNames: () => new Set(),   // set by core/api.js: this machine's names, which native items call local
  managerLast: () => managerWhere.get(),
  managerSeen: (host, o) => managerWhere.seen(host, o),
};

const ANSI = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;
const HOME_PATH = /\/(?:Users|home)\/[^\/\s]+/g;
// This daemon's own home, wherever it is (/root, /var/home/<name>), reads ~ too, before the usual homes do.
const OWN_HOME = (() => { const h = homedir().replace(/\/+$/, ''); return h.length > 1 ? new RegExp(`${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'g') : null; })();
const homesToTilde = (s) => (OWN_HOME ? s.replace(OWN_HOME, '~') : s).replace(HOME_PATH, '~');

/** Plain one-line text, no escapes, no secret-looking substrings, at most `max` chars (an ellipsis counts). */
export function clean(text, max = 140) {
  if (text == null) return '';
  let s = String(text).replace(ANSI, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  s = redactSecrets(homesToTilde(s));
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function headline(text) { return clean(text, 140); }

/** Like clean, but a block of lines (a command, a diff, a plan): line breaks and tabs stay, at most `max` chars. */
export function cleanBlock(text, max = 4000) {
  if (text == null) return '';
  let s = String(text).replace(ANSI, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ').replace(/\n{4,}/g, '\n\n\n').trim();
  s = redactSecrets(homesToTilde(s));
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * A request its hook holds (core/requests.js publicRequest) as a strip carries it, text cleaned: what a request card
 * shows and answers by id (agents.answer { request, decision | answers }). The board (main token) keeps it whole:
 * { id, kind, tool, title, summary, detail?, questions? | choices?, askedAt, answer, from? }. brief keeps only what a
 * widget may show: { id, kind, tool, summary }. null for anything that is not a request.
 */
export function requestFields(r, { brief = false, pathless = false } = {}) {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !r.id || (r.kind !== 'approval' && r.kind !== 'question')) return null;
  const text = (s, max) => clean(pathless ? noPaths(s) : s, max);
  const tool = r.tool ? clean(r.tool, 80) : null;
  if (brief) return { id: r.id, kind: r.kind, tool, summary: text(r.summary, 140) };
  const out = { id: r.id, kind: r.kind, tool, title: text(r.title, 120), summary: text(r.summary, 300) };
  if (r.detail) out.detail = cleanBlock(r.detail, 4000);
  if (r.kind === 'question') {
    out.questions = (Array.isArray(r.questions) ? r.questions : []).slice(0, 8).map((q) => ({
      question: text(q?.question, 500), header: q?.header ? text(q.header, 60) : null, multiSelect: Boolean(q?.multiSelect),
      options: (Array.isArray(q?.options) ? q.options : []).slice(0, 9).map((o) => ({ label: text(o?.label, 120), ...(o?.description ? { description: text(o.description, 240) } : {}) })),
    }));
  } else out.choices = [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }];
  const at = toIso(r.askedAt); if (at) out.askedAt = at;
  out.answer = r.answer === 'keys' ? 'keys' : 'hook';
  if (r.from) out.from = text(r.from, 80);
  return out;
}

/** ms (> 1e11) or seconds or an ISO/date string -> ISO string; anything unusable -> null. */
export function toIso(v) {
  if (v == null || v === '') return null;
  const d = typeof v === 'number' ? new Date(v > 1e11 ? v : v * 1000) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const ms = (v) => { const i = toIso(v); return i ? Date.parse(i) : 0; };

const displayName = (st) => clean(st.name, 80) || String(st.sessionId ?? st.id ?? '').slice(0, 8);

/**
 * One identity for a session, the same on every surface: its title, the folder it works in (the last part of its
 * working dir, never the path; left out with pathless), its host, and with window: true the tmux window. Clients show the title first and
 * "folder · host" under it, so a prompt, a board row and a session view name the same thing the same way.
 */
export function identityOf(st, host, { window = false, pathless = false, numbers = null } = {}) {
  // The widget-token payloads name no working dir, not even its last part (a project's name is the owner's to show).
  const folder = !pathless && st.cwd ? clean(String(st.cwd).replace(/\/+$/, '').split('/').at(-1), 60) : '';
  return { title: displayName(st), ...(folder && folder !== '~' ? { folder } : {}), host, ...(window && !pathless && st.tmux ? { window: clean(numberedWindow(st.tmux, numbers), 80) } : {}) };
}

/**
 * A host's windows by id ("@131") to where they are now ("apex:20"), from its fleet row's windows (the host's default
 * tmux server), and the session names on that server. Launched sessions record the stable window id, which no status
 * bar shows; people find a window by its number. The id survives a move, so a record whose session name is stale
 * ("handoffs:@131" after the window moved to apex) still names the right place. Pure.
 */
export function windowNumbers(hs) {
  const at = new Map(), sessions = new Set();
  for (const w of hs?.windows ?? []) {
    if (w?.session == null) continue;
    sessions.add(String(w.session));
    if (/^@\d+$/.test(String(w.windowId ?? '')) && Number.isInteger(w.index)) at.set(w.windowId, `${w.session}:${w.index}`);
  }
  return { at, sessions };
}

/**
 * A tmux target named by its window number (windowNumbers), else as given. Only when its session is on the server the
 * windows were listed from: ids repeat across servers, and an agent on another socket (tmux -L) is not in the list.
 */
export function numberedWindow(tmux, numbers) {
  const t = String(tmux ?? '');
  const m = t.match(/^(.+?):(@\d+)(.*)$/);
  const n = m && numbers?.sessions?.has(m[1]) ? numbers.at.get(m[2]) : null;
  return n ? `${n}${m[3]}` : t;
}

/**
 * The fleet manager as a board reports it: { up, host, status, reachable, lastSeenAt }. A live OpenClaw session in a
 * host's fresh row is the manager, up and reachable. Seen only in a stale row (that host's read failed, its last good
 * rows kept): still up as far as anyone knows, on that host, reachable false. Seen nowhere: the host it was last seen
 * on (last: core/manager-where.js) is kept, so a client still knows where to send; reachable says whether that host
 * answered this read. host is null only when no manager was ever seen. Pure.
 */
export function managerState(fleet, last = null) {
  let fresh = null, stale = null, down = null;
  for (const hs of fleet?.hosts ?? []) {
    const all = (hs.sessions ?? []).filter((s) => s.engine === 'openclaw');
    const mgr = all.find((s) => s.live !== false);
    const at = toIso(hs.asOf ?? hs.ts);
    if (mgr && hs.ok !== false) fresh ??= { host: hs.host, status: mgr.status ?? null, at };
    else if (mgr) stale ??= { host: hs.host, status: mgr.status ?? null, at };
    else if (all.length && hs.ok !== false) down ??= { host: hs.host, at };
  }
  if (fresh) return { up: true, host: fresh.host, status: fresh.status, reachable: true, lastSeenAt: fresh.at };
  if (stale) return { up: true, host: stale.host, status: stale.status, reachable: false, lastSeenAt: stale.at };
  if (down) return { up: false, host: down.host, status: 'down', reachable: true, lastSeenAt: toIso(last?.host === down.host ? last.seenAt : null) };
  if (last?.host) {
    const row = (fleet?.hosts ?? []).find((hs) => hs.host === last.host);
    return { up: false, host: last.host, status: null, reachable: Boolean(row && row.ok !== false), lastSeenAt: toIso(last.seenAt) };
  }
  return { up: false, host: null };
}

/**
 * The one "needs you" number and what is behind it: the waiting lane (a dialog, a held message, a question) and the
 * stalled work that is not already waiting (fleet.summary stalls: an agent that asked and went quiet, input typed
 * and never sent, a launch that ended unfinished). One per session; waiting first, oldest first inside each; items
 * capped at 50, the counts never. Every surface shows count, so no two of them disagree about what waits. Pure.
 */
export function attentionOf(waiting, stalled) {
  const key = (x) => `${x.host}|${x.id}`;
  const taken = new Set(waiting.map(key));
  const rest = [];
  for (const it of stalled) { const k = key(it); if (taken.has(k)) continue; taken.add(k); rest.push(it); }
  const bySince = (a, b) => (a.since === null) - (b.since === null) || (a.since && b.since ? Date.parse(a.since) - Date.parse(b.since) : 0);
  const items = [...[...waiting].sort(bySince), ...rest.sort(bySince)];
  const oldest = items.map((x) => x.since).filter(Boolean).sort()[0] ?? null;
  return { count: items.length, waiting: waiting.length, stalled: rest.length, oldestSince: oldest, items: items.slice(0, 50) };
}

/** A host's stalls as attention items (path-free: no window, no working dir). */
const stallItems = (hs) => (hs.stalls ?? []).map((it) => ({
  id: it.sessionId ?? it.id, name: clean(it.name ?? String(it.id ?? '').slice(0, 8), 80), host: hs.host, engine: it.engine ?? 'claude',
  kind: it.kind, since: toIso(it.since), headline: headline(noPaths(it.text ?? '')),
}));
/**
 * A host row's freshness: asOf (when its rows were read) and stale. Stale means the rows are a last good read (that
 * host did not answer this time), the inventory file, or a cached row more than STALE_AFTER_MS old. A cached row
 * being refreshed behind the answer is not stale: that is every read past the 15 s cache time, and marking it made
 * healthy hosts read "last known" on and off (seen on a loaded machine, 2026-12-16).
 */
export const STALE_AFTER_MS = 60_000;
const hostAge = (hs, now = Date.now()) => {
  const asOf = toIso(hs.asOf ?? hs.fallback?.ts ?? hs.ts);
  const old = hs.cache?.stale && (!asOf || now - Date.parse(asOf) > STALE_AFTER_MS);
  return { ...(hs.stale || hs.fallback || old ? { stale: true } : {}), ...(asOf ? { asOf } : {}) };
};

const YN = /\(y\/n\)|\[Y\/n\]|\[y\/N\]/i;
const OWN_KEYS = /^(?:[1-9]|Enter|Escape|Space|y|n)$/;

/**
 * How a waiting session is answered, for clients that show buttons: the dialog (question, options), the screen hash to
 * pass back as sessions.answer's expect, and the keys that dialog takes. A held peer message takes Enter (deliver) or
 * Escape (drop). y and n only for a (y/n) prompt or an option that shows the letter as its shortcut: Claude Code's own
 * dialogs answer to Enter, Escape and digits only (core/tmux.js keyFitsDialog). An ask with nothing on screen (a
 * question in the last reply) is answered with a message. Pure.
 */
export function answerFields({ screen, held, dialog, hash, ask, keys: given, answer: mode } = {}, { pathless = false } = {}) {
  // A question its session asked in text (a Hermes clarify with no choices): answered with a message, its question shown.
  if (mode === 'reply' && dialog?.question && !held) return { answer: 'reply', dialog: { question: clean(pathless ? noPaths(dialog.question) : dialog.question, 300), options: [] }, ...(hash ? { hash: String(hash) } : {}) };
  if (screen !== 'dialog' && !held) return ask && ask.kind !== 'finished' ? { answer: 'reply' } : {};
  // The widget-token ops name no paths: a dialog's own text keeps only the last part of one ("in ~/code/x" -> "in x").
  const text = (s, max) => clean(pathless ? noPaths(s) : s, max);
  const options = (dialog?.options ?? []).filter((o) => Number.isInteger(o?.n) && o.n >= 1 && o.n <= 9).slice(0, 9)
    .map((o) => ({ n: o.n, label: text(o.label, 120), ...(o.selected ? { selected: true } : {}) }));
  const question = dialog?.question ? text(dialog.question, 300) : null;
  const keys = held ? [] : options.map((o) => String(o.n));
  if (!held && (YN.test(dialog?.question ?? '') || options.some((o) => /\(y\)/i.test(o.label)))) keys.push('y');
  if (!held && (YN.test(dialog?.question ?? '') || options.some((o) => /\(n\)/i.test(o.label)))) keys.push('n');
  // A multi-select question draws a box per option: Space ticks the highlighted one, Enter submits.
  if (!held && (dialog?.options ?? []).some((o) => /^\s*(?:\[[ xX✓✔]?\]|[☐☑☒◯◉●○])/.test(String(o?.label ?? '')))) keys.push('Space');
  keys.push('Enter', 'Escape');
  // A session that reports its own prompt names the keys it takes (a Hermes approval has no Space, y or n).
  const own = Array.isArray(given) ? given.filter((k) => OWN_KEYS.test(String(k))).map(String) : null;
  return { answer: 'keys', dialog: { question, options }, ...(hash ? { hash: String(hash) } : {}), keys: own ?? keys };
}

/**
 * How a Grok bot's approval request is answered: answer "approval", and approval { id, bot, kind, question, options
 * [{ n, label }], details, createdAt, expiresAt } for POST /api/approvals/answer { id, choice: n }. Its words are the
 * bot's (untrusted: true): cleaned, and pathless for the widget-token ops. detailsMax: how much of the details to keep.
 * moreApprovals: requests from the same bot waiting behind this one. Pure.
 */
export function approvalFields(a, { pathless = false, detailsMax = 600, more = 0 } = {}) {
  if (!a?.id) return {};
  const text = (s, max) => clean(pathless ? noPaths(s) : s, max);
  const opts = (a.options ?? []).filter((o) => Number.isInteger(o?.n)).slice(0, 4);
  // Options that differ only in a path ("Restart /srv/production/api", "... /srv/staging/api") keep it: two choices
  // that read the same would answer two ways. Cleaned either way (secrets redacted, home as ~).
  let labels = opts.map((o) => text(o.label, 60));
  if (pathless && new Set(labels.map((l) => l.toLowerCase())).size < labels.length) labels = opts.map((o) => clean(o.label, 60));
  // Details keep their line breaks (a list, the terms, read as the bot wrote them; the store keeps at most one blank
  // line in a row): each line is cleaned as everything here, then the whole is cut to max.
  const lines = (s, max, f) => { const t = String(s).replace(/\r\n?/g, '\n').split('\n').map((l) => f(l, 100_000)).join('\n').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
  const question = text(a.question, 300), details = a.details ? lines(a.details, detailsMax, text) : null;
  // complete: this shows the request whole, nothing shortened or cut (cleaned as everywhere). Only then may a client
  // answer it from here; otherwise it opens the whole request first (GET /api/approvals?id=).
  const whole = (s) => clean(s, 100_000);
  const complete = question === whole(a.question) && (!a.details || details === lines(a.details, 100_000, clean)) && opts.every((o, i) => labels[i] === whole(o.label));
  return {
    answer: 'approval',
    approval: {
      id: String(a.id), bot: a.bot ?? null, kind: a.kind ?? 'other', question, options: opts.map((o, i) => ({ n: o.n, label: labels[i] })),
      ...(details ? { details } : {}), createdAt: toIso(a.createdAt), expiresAt: toIso(a.expiresAt), complete, untrusted: true,
    },
    ...(more > 0 ? { moreApprovals: more } : {}),
  };
}

const PATH_RUN = /(?:~|\/(?:Users|home|private|var|tmp|opt|mnt|srv|Volumes|root|etc))(?:\/[^\s/'"`)]+)+\/?/g;
/** Paths down to their last part, so text naming a file or project keeps the name and not where it lives. */
export function noPaths(s) {
  return homesToTilde(String(s ?? '')).replace(PATH_RUN, (m) => m.replace(/\/+$/, '').split('/').at(-1) || m);
}

/** The latest needs-you ask and finished alert per session, from the detector's alerts (muted and test ones left out). */
function alertMaps(alerts) {
  const notifyMap = {}, finishedMap = {};
  for (const a of alerts) {
    if (!a?.sessionId || a.test) continue;
    if (a.category === 'needs-you' && !a.muted) {
      const cur = notifyMap[a.sessionId];
      if (!cur || Date.parse(a.ts) >= Date.parse(cur.ts)) notifyMap[a.sessionId] = { ts: a.ts, message: a.body, title: a.title, kind: a.kind, ask: a.ask };
    } else if (a.category === 'finished') {
      const cur = finishedMap[a.sessionId];
      if (!cur || Date.parse(a.ts) >= Date.parse(cur.ts)) finishedMap[a.sessionId] = { ts: a.ts, ask: a.ask, body: a.body };
    }
  }
  return { notifyMap, finishedMap };
}

/**
 * The board. stoppedWithinMs > 0 adds `stopped`: agent sessions in a tmux window, idle (not waiting, not
 * working), that stopped within that window, newest first; never an SDK helper (entrypoint sdk-cli) or the
 * manager. What a manager drives forward: id, cleaned name, host, engine and when it stopped. stalled: true adds
 * `stalled`, the fleet summary's stalls (ui/stalls.js) without paths or windows: kind, id, name, host, engine, since,
 * minutes, headline (the text to read), ended for an unfinished launch; oldest first.
 */
export function buildSummary(fleet, alerts = [], { now = Date.now(), managerLastNoteAt = null, stoppedWithinMs = 0, stalled: withStalled = false, managerLast = null } = {}) {
  const { notifyMap, finishedMap } = alertMaps(alerts);
  const waiting = [], working = [], stopped = [], stalled = [], hosts = [], stallAll = [], attnWaiting = [];
  for (const hs of fleet?.hosts ?? []) {
    const strips = stripsFor(hs, notifyMap, now, finishedMap);
    const byId = sessionsById(hs);
    const counts = { waiting: 0, working: 0, idle: 0 };
    for (const st of strips) {
      const engine = st.engine ?? 'claude';
      if (st.lane === 'wait') {
        counts.waiting++;
        const item = { id: st.sessionId ?? st.id, name: displayName(st), host: hs.host, engine, since: toIso(st.since), kind: st.ask?.kind === 'question' ? 'question' : 'decision', headline: headline(st.ask?.text || st.question || (st.tail ?? []).join(' ')) };
        attnWaiting.push({ ...item, kind: st.held ? 'held' : item.kind, headline: headline(noPaths(st.ask?.text || st.question || (st.tail ?? []).join(' '))) });
        // A request its hook holds: its id and a line (what a widget shows); the board carries it whole.
        const req = requestFields(st.request, { brief: true, pathless: true });
        waiting.push({ ...item, identity: identityOf(st, hs.host, { pathless: true }), ...(hs.stale ? { stale: true } : {}), ...statusCaveats(st, byId), ...answerFields(st, { pathless: true }), ...approvalFields(st.approval, { pathless: true, detailsMax: 300, more: st.moreApprovals }), ...(req ? { request: req } : {}) });
      } else if (st.lane === 'work') {
        counts.working++;
        const last = [...(st.tail ?? [])].reverse().find((l) => l && String(l).trim());
        working.push({ id: st.sessionId ?? st.id, name: displayName(st), host: hs.host, engine, headline: headline(last ?? st.status ?? ''), identity: identityOf(st, hs.host, { pathless: true }), ...(hs.stale ? { stale: true } : {}), ...statusCaveats(st, byId) });
      } else {
        counts.idle++;
        const at = ms(st.since);
        // No headline: an idle pane's last line is its prompt. A manager reads sessions.lastReply instead.
        if (stoppedWithinMs > 0 && st.kind === 'session' && st.tmux && st.entrypoint !== 'sdk-cli' && engine !== 'openclaw' && at && now - at <= stoppedWithinMs) {
          stopped.push({ id: st.sessionId ?? st.id, name: displayName(st), host: hs.host, engine, stoppedAt: toIso(at) });
        }
      }
    }
    // Stalled work (fleet.summary stalls, ui/stalls.js), path-free: what it is, whose, since when, and the text to read.
    if (withStalled) for (const it of hs.stalls ?? []) stalled.push({ kind: it.kind, id: it.sessionId ?? it.id, name: clean(it.name ?? String(it.id ?? '').slice(0, 8), 80), host: hs.host, engine: it.engine ?? 'claude', since: toIso(it.since), minutes: it.minutes ?? null, headline: headline(it.text ?? (it.kind === 'unfinished' ? `ended without "${it.done}"` : '')), ...(it.kind === 'unfinished' ? { ended: Boolean(it.ended) } : {}) });
    stallAll.push(...stallItems(hs));
    hosts.push({ name: hs.host, up: hs.ok !== false, ...counts, ...hostAge(hs, now), ...(hs.error ? { error: clean(noPaths(hs.error), 200) } : {}) });
  }
  waiting.sort((a, b) => (a.since === null) - (b.since === null) || (a.since && b.since ? Date.parse(a.since) - Date.parse(b.since) : 0));
  const newestManager = alerts.filter((a) => a?.category === 'manager').reduce((m, a) => Math.max(m, ms(a.ts)), 0);
  const last = Math.max(ms(managerLastNoteAt), newestManager);
  return {
    generatedAt: new Date(now).toISOString(),
    hosts,
    waiting,
    working,
    totals: { waiting: waiting.length, working: working.length, idle: hosts.reduce((n, h) => n + h.idle, 0), hosts: hosts.length },
    manager: { ...managerState(fleet, managerLast), lastNoteAt: last ? new Date(last).toISOString() : null },
    attention: attentionOf(attnWaiting, stallAll),
    // Not capped: live tmux sessions bound it, and a cap would starve older stops and other managers' hosts.
    ...(stoppedWithinMs > 0 ? { stopped: stopped.sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt)) } : {}),
    // Oldest first: the longest stall is the one most likely forgotten.
    ...(withStalled ? { stalled: stalled.sort((a, b) => (a.since === null) - (b.since === null) || (a.since && b.since ? Date.parse(a.since) - Date.parse(b.since) : 0)) } : {}),
  };
}

const LANE_ORDER = { wait: 0, work: 1, idle: 2 };

/**
 * The status caveats of a strip's session (core/claude.js reconcile): statusStale when a busy registry entry has gone
 * quiet and its screen could not confirm it (so "working" may be stale), statusReconciled { from, why } when the screen
 * showed it idle and the status was corrected. Read from the host's session records, which strips do not carry. Pure.
 */
export function statusCaveats(st, byId) {
  const s = byId?.get(st.sessionId ?? st.id) ?? byId?.get(st.id);
  if (!s) return {};
  const out = {};
  if (s.statusStale === true) out.statusStale = true;
  if (s.statusReconciled && typeof s.statusReconciled === 'object') out.statusReconciled = { from: clean(s.statusReconciled.from, 20) || 'busy', why: clean(s.statusReconciled.why, 200) };
  return out;
}

/** A host's live session records by every id a strip may name them by. */
function sessionsById(hs) {
  const m = new Map();
  for (const s of hs?.sessions ?? []) {
    if (!s || s.live === false) continue;
    for (const k of [s.sessionId, s.id]) if (k != null && !m.has(k)) m.set(k, s);
  }
  return m;
}

/**
 * One strip of the compact board: what a board row shows and what answering it needs, text cleaned. byId: the host's
 * session records (sessionsById), for the status caveats (statusCaveats).
 */
export function boardStrip(st, host, byId = null, numbers = null) {
  const engine = st.engine ?? 'claude';
  const last = [...(st.tail ?? [])].reverse().find((l) => l && String(l).trim());
  const head = st.lane === 'wait' ? st.ask?.text || st.question || (st.tail ?? []).join(' ') : st.lane === 'work' ? st.aiGist || st.activity || last || st.status || '' : st.finished?.text || st.aiGist || '';
  const out = {
    key: `${host}|${st.id}`, id: st.sessionId ?? st.id, name: displayName(st), host, engine, lane: st.lane, status: st.status ?? null, kind: st.kind ?? 'session',
    headline: headline(head),
  };
  // The agent (ui/agents.js): one state word for every client, who decided it, and how a message reaches it.
  if (st.state) { out.state = st.state; out.stateSource = st.stateSource ?? null; if (st.stateWhy) out.stateWhy = clean(st.stateWhy, 160); if (st.verified) out.verified = true; }
  if (Array.isArray(st.channels)) out.channels = st.channels;
  if (st.pane) out.pane = st.pane;
  if (st.project) out.project = clean(st.project, 80);
  out.identity = identityOf(st, host, { window: true, numbers });
  if (st.sessionId && st.sessionId !== out.id) out.sessionId = st.sessionId;
  if (st.screen) out.screen = st.screen;
  if (st.tmux) out.tmux = st.tmux;
  if (st.windowName && st.windowName !== st.name) out.windowName = clean(st.windowName, 80);
  if (st.aiGist) out.aiGist = clean(st.aiGist, 120);
  if (st.aiState) out.aiState = clean(st.aiState, 32);
  if (st.cwd) out.cwd = clean(st.cwd, 160);   // clean() writes home dirs as ~
  const since = toIso(st.since); if (since) out.since = since;
  if (st.tail?.length) out.tail = st.tail.slice(-3).map((l) => clean(l, 200));
  if (st.ask) out.ask = { kind: st.ask.kind, label: st.ask.label ?? null, text: clean(st.ask.text, 300), options: (st.ask.options ?? []).slice(0, 9).map((o) => ({ n: o.n, label: clean(o.label, 120) })) };
  if (st.held) { out.held = true; if (st.heldFrom) out.heldFrom = clean(st.heldFrom, 120); }
  if (st.finished?.ts) out.finished = { text: clean(st.finished.text, 300), ts: toIso(st.finished.ts) };
  if (st.entrypoint) out.entrypoint = st.entrypoint;
  if (st.faded) out.faded = true;
  if (st.reported) out.reported = true;   // its dialog is the session's own (a Hermes prompt), not drawn in its pane
  if (st.unread) out.unread = st.unread;   // a Grok bot's replies the owner has not read
  Object.assign(out, statusCaveats(st, byId));
  // The board is the owner's (main token): it carries the whole request, so its card can answer it.
  if (st.lane === 'wait') Object.assign(out, answerFields(st), approvalFields(st.approval, { more: st.moreApprovals, detailsMax: 2000 }));
  // A request its hook holds, whole: a client that knows it draws a request card (Allow / Deny, or the question's
  // options) answered by its id; one that does not keeps the keys above, which press the request's card too.
  const req = st.lane === 'wait' ? requestFields(st.request) : null;
  if (req) out.request = req;
  return out;
}

/**
 * The compact board for rich clients: per-host counts and every live agent as a
 * strip, in board order (waiting, working, idle; inside a lane what is not faded first, then newest), a few KB per host
 * where fleet.summary carries every session record. Main token only: strips name tmux windows and working dirs.
 */
export function buildBoard(fleet, alerts = [], { now = Date.now(), managerLastNoteAt = null, managerLast = null } = {}) {
  const { notifyMap, finishedMap } = alertMaps(alerts);
  const strips = [], hosts = [], stallAll = [];
  for (const hs of fleet?.hosts ?? []) {
    const counts = { waiting: 0, working: 0, idle: 0 };
    const byId = sessionsById(hs), numbers = windowNumbers(hs);
    for (const st of stripsFor(hs, notifyMap, now, finishedMap)) {
      counts[st.lane === 'wait' ? 'waiting' : st.lane === 'work' ? 'working' : 'idle']++;
      const strip = boardStrip(st, hs.host, byId, numbers);
      if (hs.stale) strip.stale = true;   // from that host's last good read: the host did not answer this one
      strips.push(strip);
    }
    stallAll.push(...stallItems(hs));
    hosts.push({ name: hs.host, up: hs.ok !== false, ...counts, ...(hs.error ? { error: clean(hs.error, 200) } : {}), ...hostAge(hs, now) });
  }
  // Each strip's time is read once: a comparator that parses two dates per comparison held the loop on a long board.
  const at = new Map(strips.map((x) => [x, x.since ? Date.parse(x.since) : 0]));
  perf.sync('board.sort', () => strips.sort((a, b) => LANE_ORDER[a.lane] - LANE_ORDER[b.lane] || (a.faded === true) - (b.faded === true) || at.get(b) - at.get(a)));
  const newestManager = alerts.filter((a) => a?.category === 'manager').reduce((m, a) => Math.max(m, ms(a.ts)), 0);
  const last = Math.max(ms(managerLastNoteAt), newestManager);
  const count = (lane) => strips.filter((s) => s.lane === lane).length;
  const waiting = strips.filter((x) => x.lane === 'wait').map((x) => ({ id: x.id, name: x.name, host: x.host, engine: x.engine, kind: x.held ? 'held' : x.ask?.kind === 'question' ? 'question' : 'decision', since: x.since ?? null, headline: x.headline }));
  return {
    generatedAt: new Date(now).toISOString(),
    hosts,
    strips,
    totals: { waiting: count('wait'), working: count('work'), idle: count('idle'), hosts: hosts.length },
    manager: { ...managerState(fleet, managerLast), lastNoteAt: last ? new Date(last).toISOString() : null },
    attention: attentionOf(waiting, stallAll),
  };
}

/** The kind a client shows for an alert: decision, question, finished, error, mr, launch, manager. */
export function notificationKind(a) {
  const k = a?.ask?.kind;
  if (k === 'decision' || k === 'question' || k === 'finished') return k;
  switch (a?.category) {
    case 'needs-you': return a.kind === 'agent' ? 'question' : 'decision';
    case 'held': return 'decision';
    case 'finished': return 'finished';
    case 'error': case 'mr': case 'launch': case 'manager': return a.category;
    default: return a?.category ? String(a.category) : 'decision';
  }
}

// Cursor: "c1." + base64url(JSON {t, s}). t is the newest delivered time (ms); s lists [id, ms] of
// delivered items newer than t - LOOKBACK. Remote alerts reach a front daemon up to a minute late
// with their original ts, so a poll looks back LOOKBACK and skips only the ids it already sent.
const LOOKBACK_MS = 5 * 60_000;
const SEEN_MAX = 200;
const encodeCursor = (t, seen) => 'c1.' + Buffer.from(JSON.stringify({ t, s: seen })).toString('base64url');
function decodeCursor(v) {
  if (typeof v !== 'string' || !v) return null;
  if (v.startsWith('c1.')) {
    try {
      const o = JSON.parse(Buffer.from(v.slice(3), 'base64url').toString('utf8'));
      if (!Number.isFinite(o?.t) || !Array.isArray(o.s) || !o.s.every((e) => Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]))) return null;
      return { t: o.t, s: o.s, legacy: false };
    } catch { return null; }
  }
  const t = Date.parse(v);   // a plain ISO string from an older client: no ids, so no lookback
  return Number.isNaN(t) ? null : { t, s: [], legacy: true };
}

/**
 * A dialog or held-message alert with a session behind it carries what answering it from the notification needs
 * (answerFields: dialog, the screen hash it was raised on, the keys); sessions.answer refuses once that screen is gone.
 */
function alertAnswer(a) {
  // A Grok bot's approval request (core/bots/approvals.js) is answered by its id, not on a screen.
  if (a?.kind === 'approval' && a.category === 'needs-you' && a.meta?.approval?.id) return approvalFields(a.meta.approval, { pathless: true, detailsMax: 300 });
  if (!a?.sessionId || !a.meta?.hash) return {};
  // A prompt its session reports itself (a Hermes approval or question): the keys it named, or a reply in text.
  if (a.meta.reported && a.category === 'needs-you') {
    const dialog = { question: a.ask?.text ?? a.title ?? null, options: a.meta.options ?? [] };
    return { ...answerFields({ screen: a.meta.answer === 'reply' ? null : 'dialog', hash: a.meta.hash, dialog, keys: a.meta.keys, answer: a.meta.answer, ask: a.ask }, { pathless: true }), reported: true };
  }
  const held = a.category === 'held';
  if (!held && !(a.category === 'needs-you' && (a.kind === 'dialog' || a.ask?.kind === 'decision'))) return {};
  return answerFields({ screen: held ? null : 'dialog', held, hash: a.meta.hash, dialog: { question: a.ask?.text ?? a.title ?? null, options: a.meta.options ?? a.ask?.options ?? [] } }, { pathless: true });
}

export function buildNotifications(alerts = [], { since, limit = 50, now = Date.now(), localNames = new Set() } = {}) {
  // This machine's own alerts name it by hostname (the detector, the hook); the native contract's value for it is local.
  const hostOf = (h) => (h == null ? null : localNames.has(h) ? 'local' : h);
  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
  const all = alerts.filter((a) => a && !a.muted).map((a) => ({
    id: a.id, at: toIso(a.ts), kind: notificationKind(a), category: a.category,
    title: clean(a.title, 200), body: clean(a.body, 600), sessionId: a.sessionId ?? null, host: hostOf(a.host),
    ...(a.test ? { test: true } : {}), ...alertAnswer(a),
  })).filter((x) => x.at).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const at = (x) => Date.parse(x.at);
  const cur = decodeCursor(since);
  let items, t, seen;
  if (cur) {
    const have = new Set(cur.s.map((e) => e[0]));
    items = all.filter((x) => (cur.legacy ? at(x) > cur.t : at(x) > cur.t - LOOKBACK_MS && !have.has(String(x.id)))).slice(0, lim);
    t = Math.max(cur.t, ...items.map(at));
    seen = [...cur.s, ...items.map((x) => [String(x.id), at(x)])];
  } else {
    items = all.slice(-lim);
    t = items.length ? at(items[items.length - 1]) : (all.length ? at(all[all.length - 1]) : now);
    // A first page shows only the newest items; everything up to t counts as seen, so the next poll does not backfill older ones.
    seen = all.filter((x) => at(x) <= t).map((x) => [String(x.id), at(x)]);
  }
  const byId = new Map();
  for (const e of seen) if (e[1] > t - LOOKBACK_MS) byId.set(e[0], e);
  const kept = [...byId.values()].sort((a, b) => a[1] - b[1]).slice(-SEEN_MAX);
  return { cursor: encodeCursor(t, kept), items };
}

const withTimeout = (p, msMax) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(null), msMax); t.unref?.();
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
});

const numish = (v, name) => {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};

/**
 * What the summary and the board are built from: the fleet (cached), the detector's alerts, the manager's last note.
 * fresh: true reads the fleet anew (fleet.summary's own cache), for a client that asked for a fresh board.
 */
async function boardInputs({ fresh } = {}) {
  const [fleet, recent] = await Promise.all([
    _deps.dispatch('fleet.summary', fresh === true ? { fresh: true } : {}),
    _deps.dispatch('notify.recent', { limit: 400 }).catch(() => ({ items: [] })),
  ]);
  // openclaw.feed reads the local truth file (no ssh), so it is cheap; bound it anyway.
  const feed = await withTimeout(_deps.dispatch('openclaw.feed', { limit: 1 }), 1500);
  return { fleet, alerts: recent?.items ?? [], managerLastNoteAt: Array.isArray(feed) ? (feed[0]?.ts ?? null) : null, managerLast: await _deps.managerLast().catch(() => null) };
}

/** A manager seen live in a fresh read is remembered (core/manager-where.js), for the boards and the routing after it. */
function rememberManager(m) { if (m?.up && m.reachable && m.host) _deps.managerSeen(m.host, { status: m.status ?? null }).catch(() => {}); }

export const ops = {
  'native.summary': async ({ stopped, stoppedHours, stalled, fresh } = {}) => {
    if (stopped != null && typeof stopped !== 'boolean') throw new Error('stopped must be a boolean');
    if (stalled != null && typeof stalled !== 'boolean') throw new Error('stalled must be a boolean');
    const hours = numish(stoppedHours, 'stoppedHours') ?? 12;
    if (hours < 1 || hours > 48) throw new Error('stoppedHours must be 1 to 48');
    const { fleet, alerts, managerLastNoteAt, managerLast } = await boardInputs({ fresh });
    const out = perf.sync('native.summary.build', () => buildSummary(fleet, alerts, { now: _deps.now(), managerLastNoteAt, managerLast, stoppedWithinMs: stopped ? hours * 3600_000 : 0, stalled: stalled === true }));
    rememberManager(out.manager);
    // owner: the actor the owner's own clients write as (core/owner.js), so an app shows their turns as "you".
    return { ...out, owner: OWNER };
  },
  'native.board': async ({ fresh } = {}) => {
    const { fleet, alerts, managerLastNoteAt, managerLast } = await boardInputs({ fresh });
    const out = perf.sync('native.board.build', () => buildBoard(fleet, alerts, { now: _deps.now(), managerLastNoteAt, managerLast }));
    rememberManager(out.manager);
    return { ...out, owner: OWNER };
  },
  'native.notifications': async ({ since, limit, wait } = {}) => {
    if (since != null && typeof since !== 'string') throw new Error('since must be a string');
    const lim = numish(limit, 'limit');
    const w = Math.max(0, Math.min(25, numish(wait, 'wait') ?? 0));
    // With a delegate active, the owner's devices show only its escalations (core/delegates.js forOwnerDevices).
    const compute = async () => buildNotifications(delegates.forOwnerDevices((await _deps.dispatch('notify.recent', { limit: 400 }))?.items ?? []), { since: since || undefined, limit: lim, now: _deps.now(), localNames: _deps.localNames() });
    // Subscribe before the first read so an alert landing in between wakes the wait. A waiter lives
    // at most 25 s, so a client that disconnects early is not tracked.
    let off = null, timer = null, woke = false, wake = null;
    if (w > 0 && _deps.isDaemon()) off = _deps.subscribe(() => { woke = true; wake?.(); }) ?? null;
    let r;
    try {
      r = await compute();
      if (!r.items.length && off) {
        if (!woke) await new Promise((resolve) => { wake = resolve; timer = setTimeout(resolve, w * 1000); timer.unref?.(); });
        r = await compute();
      }
    } finally { if (timer) clearTimeout(timer); off?.(); }
    return r;
  },
};
