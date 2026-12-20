// What every agent is doing right now, from what it reports (docs/specs/2026-12-20-one-session.md): the turn in
// flight, a tool in flight, a failed turn, and the requests it waits on (a tool approval or an AskUserQuestion), each
// answered by id. Fed by Drover's hook (`web/bin/drover-hook`, POST /api/hook/<engine>, or the hooks.ingest op) and
// by the session registry; the screen is a backstop only, to notice a request answered in the pane.
//
// Verified on Claude Code 2.1.353 (2026-12-20, a private tmux server): PermissionRequest fires before the dialog is
// drawn, the dialog stays usable while the hook runs, and a decision the hook prints later closes it (an approval:
// behavior allow / deny; a question: allow with updatedInput.answers). A local answer wins and the hook is not killed,
// so a request is released (its hook told "no decision") when anything says it was settled: a later hook event, the
// registry going idle, the pane showing no dialog, the session ending, or the hook's own wait running out.
//
// In memory, in the daemon only: the hook posts there; every other process asks the daemon (activity.list).
import { randomBytes } from 'node:crypto';
import { redactSecrets } from './redact.js';
import { toolSummary } from './toolcalls.js';

export const DETAIL_MAX = 4000;
export const SUMMARY_MAX = 200;
export const WAIT_DEFAULT_S = 3500;     // the hook's own timeout is 3600 s; the daemon lets go first
export const WAIT_MAX_S = 3550;
const GRACE_MS = 3000;                  // a screen read sooner than this may not show the dialog yet
const SCREEN_EVERY_MS = 2000;
const HISTORY_MAX = 5;
const ENTRY_IDLE_MS = 24 * 3600_000;
const EMIT_MS = 250;

export const _deps = {
  now: () => Date.now(),
  /** Capture a pane: (target) -> text. Injected by the daemon (core/tmux.js); tests pass their own. */
  capture: null,
  /** Classify a capture: (text) -> { state: 'dialog' | 'busy' | 'idle' | 'unknown' }. */
  classify: null,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
};

const entries = new Map();      // sessionId -> entry
const rows = new Map();         // sessionId -> the last registry row seen (status, pid, tmux)
const listeners = new Set();
const pendingEmit = new Map();  // sessionId -> timer
let screenTimer = null;

const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
const msOf = (v) => (v == null ? NaN : typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v));
const clip = (t, n) => { const s = String(t ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const clean = (t, n) => clip(redactSecrets(String(t ?? '')), n);
const newId = () => `rq_${randomBytes(4).toString('hex')}`;
const sameInput = (a, b) => { try { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); } catch { return false; } };
/** Tell every hook waiting on a request what to print (the decision, or '' for none). */
function resolveAll(r, value) {
  for (const w of r.waiters) { _deps.clearTimeout(w.timer); w.resolve(value); }
  r.waiters = [];
}

/** Tests: forget everything. */
export function _reset() {
  for (const e of entries.values()) for (const r of e.requests) resolveAll(r, '');
  entries.clear(); rows.clear(); listeners.clear();
  for (const t of pendingEmit.values()) _deps.clearTimeout(t);
  pendingEmit.clear();
  if (screenTimer) { _deps.clearTimeout(screenTimer); screenTimer = null; }
}

/** Listen for activity changes: fn({ id, activity }). Returns an unsubscribe. Coalesced per session (250 ms). */
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function changed(sessionId, { now = false } = {}) {
  if (!listeners.size) return;
  const fire = () => {
    pendingEmit.delete(sessionId);
    const activity = activityOf(sessionId);
    for (const fn of listeners) { try { fn({ id: sessionId, activity }); } catch { /* a listener's failure is its own */ } }
  };
  if (now) { const t = pendingEmit.get(sessionId); if (t) _deps.clearTimeout(t); fire(); return; }
  if (pendingEmit.has(sessionId)) return;
  pendingEmit.set(sessionId, _deps.setTimeout(fire, EMIT_MS));
}

function entryOf(sessionId, engine) {
  let e = entries.get(sessionId);
  if (!e) {
    e = { sessionId, engine, cwd: null, transcript: null, firstAt: _deps.now(), lastAt: 0, events: 0, lastEvent: null, turn: null, tool: null, error: null, ended: null, mode: null, model: null, requests: [], history: [] };
    entries.set(sessionId, e);
    // An entry no hook has touched for a day is a session long gone.
    if (entries.size > 2000) for (const [k, v] of entries) if (_deps.now() - v.lastAt > ENTRY_IDLE_MS && !v.requests.length) entries.delete(k);
  }
  return e;
}

// ---------------------------------------------------------------- what a request shows

/** The detail a request shows: the whole command, the file's new text, a diff, the plan; redacted and cut. */
function detailOf(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  let t;
  switch (tool) {
    case 'Bash': t = [i.command, i.description ? `# ${i.description}` : null].filter(Boolean).join('\n'); break;
    case 'Write': t = i.content; break;
    case 'Edit': t = [`- ${String(i.old_string ?? '').split('\n').join('\n- ')}`, `+ ${String(i.new_string ?? '').split('\n').join('\n+ ')}`].join('\n'); break;
    case 'MultiEdit': t = (Array.isArray(i.edits) ? i.edits : []).map((x) => `- ${String(x.old_string ?? '').split('\n').join('\n- ')}\n+ ${String(x.new_string ?? '').split('\n').join('\n+ ')}`).join('\n…\n'); break;
    case 'ExitPlanMode': t = i.plan; break;
    case 'AskUserQuestion': t = null; break;
    default: try { t = JSON.stringify(input, null, 2); } catch { t = String(input ?? ''); }
  }
  return t == null || t === '' ? null : clean(t, DETAIL_MAX);
}

function titleOf(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  switch (tool) {
    case 'Bash': return 'Run a command';
    case 'Write': return 'Write a file';
    case 'Edit': case 'MultiEdit': return 'Edit a file';
    case 'NotebookEdit': return 'Edit a notebook';
    case 'WebFetch': return 'Fetch a page';
    case 'WebSearch': return 'Search the web';
    case 'ExitPlanMode': return 'Approve the plan';
    case 'Agent': case 'Task': return 'Start an agent';
    case 'AskUserQuestion': return clean((Array.isArray(i.questions) ? i.questions[0]?.header : null) ?? 'Question', 80);
    default: return /^mcp__/.test(String(tool)) ? `Use ${String(tool).replace(/^mcp__/, '').replace(/__/g, ' · ')}` : `Use ${tool}`;
  }
}

function questionsOf(input) {
  const qs = Array.isArray(input?.questions) ? input.questions : input?.question ? [input] : [];
  return qs.slice(0, 8).map((q) => ({
    question: clean(q?.question ?? '', 500), header: q?.header ? clean(q.header, 60) : null, multiSelect: Boolean(q?.multiSelect),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 9).map((o) => ({ label: clean(o?.label ?? o ?? '', 120), ...(o?.description ? { description: clean(o.description, 240) } : {}) })),
  }));
}

/** The request as clients see it (native/CONTRACT.md "One session"): never the raw input. */
export function publicRequest(r) {
  if (!r) return null;
  const question = r.kind === 'question';
  const q0 = r.questions?.[0];
  // What an older client renders and presses: options 1..n with their digits; the daemon maps each key to a decision.
  const dialog = question
    ? { question: q0?.question ?? r.summary, options: (q0?.options ?? []).map((o, k) => ({ n: k + 1, label: o.label })) }
    : { question: `${r.title}: ${r.summary}`.slice(0, 300), options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] };
  const keys = question ? [...dialog.options.map((o) => String(o.n)), 'Escape'] : ['1', '2', 'Enter', 'Escape'];
  return {
    id: r.id, kind: r.kind, tool: r.tool, title: r.title, summary: r.summary, ...(r.detail ? { detail: r.detail } : {}),
    ...(question ? { questions: r.questions } : { choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] }),
    askedAt: iso(r.askedAt), via: 'hook', answer: r.waiters.length ? 'hook' : 'keys', hash: r.id, keys, dialog,
  };
}

/** The one-line, widget-safe view of a request (native.summary, notifications). */
export const requestBrief = (r) => (r ? { id: r.id, kind: r.kind, tool: r.tool, summary: clip(r.summary, 140) } : null);

// ---------------------------------------------------------------- the hook's events

function pending(e) { return e.requests.filter((r) => !r.resolved); }

/** Move settled requests out of the open list into the short history (what the details panel shows). */
function archive(e) {
  const done = e.requests.filter((r) => r.resolved);
  if (!done.length) return;
  e.history.push(...done.map((r) => ({ id: r.id, kind: r.kind, tool: r.tool, summary: r.summary, askedAt: iso(r.askedAt), how: r.resolved.how, by: r.resolved.by ?? null, ...(r.resolved.decision ? { decision: r.resolved.decision } : {}), at: iso(r.resolved.at) })));
  e.history = e.history.slice(-HISTORY_MAX);
  e.requests = e.requests.filter((r) => !r.resolved);
}

/** Settle every open request of a session (or those that pass `which`): their hooks are told "no decision". */
function release(e, why, which = () => true) {
  let n = 0;
  for (const r of e.requests) {
    if (r.resolved || !which(r)) continue;
    r.resolved = { how: why, at: _deps.now() };
    resolveAll(r, '');
    n++;
  }
  if (n) archive(e);
  return n;
}

/**
 * One hook event. payload: the hook's stdin (session_id, hook_event_name, cwd, transcript_path, tool_name, ...).
 * { wait: true } on a PermissionRequest: { output } is a promise of what the hook prints, the decision JSON, or '' when
 * the request was settled some other way. Returns { ok, event, request? , output? }.
 */
export function ingest(engine, payload, { wait = false, waitSec = WAIT_DEFAULT_S } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('payload must be the hook\'s JSON object');
  const sessionId = payload.session_id;
  const event = payload.hook_event_name;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw new Error('payload.session_id must be a string');
  if (typeof event !== 'string' || !event || event.length > 60) throw new Error('payload.hook_event_name must be a string');
  const now = _deps.now();
  const e = entryOf(sessionId, String(engine ?? 'claude'));
  e.lastAt = now; e.events++; e.lastEvent = { name: event, at: now };
  if (typeof payload.cwd === 'string') e.cwd = payload.cwd;
  if (typeof payload.transcript_path === 'string') e.transcript = payload.transcript_path;
  if (typeof payload.permission_mode === 'string') e.mode = payload.permission_mode;
  if (typeof payload.model === 'string') e.model = payload.model;
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : null;
  let out = { ok: true, event, sessionId };
  switch (event) {
    case 'SessionStart':
      release(e, 'session restarted');
      e.ended = null; e.turn = null; e.tool = null; e.error = null;
      break;
    case 'UserPromptSubmit':
      release(e, 'a new prompt');
      e.turn = { startedAt: now, prompt: clean(payload.prompt ?? '', 200) };
      e.tool = null; e.error = null; e.ended = null;
      break;
    case 'PreToolUse':
      if (tool) e.tool = { name: tool, summary: toolSummary(tool, payload.tool_input), startedAt: now, id: payload.tool_use_id ?? null };
      break;
    case 'PermissionRequest': {
      if (!tool) throw new Error('payload.tool_name must be a string');
      // The same dialog reported twice (the hook installed globally and on a launch's --settings): one request.
      const twin = pending(e).find((r) => r.tool === tool && sameInput(r.input, payload.tool_input) && now - r.askedAt < 5000);
      // Claude Code shows one dialog at a time: a new one means the one before was answered (in the pane).
      if (!twin) release(e, 'answered in the pane');
      const r = twin ?? {
        id: newId(), sessionId, kind: tool === 'AskUserQuestion' ? 'question' : 'approval', tool,
        title: titleOf(tool, payload.tool_input), summary: toolSummary(tool, payload.tool_input) || clip(tool, 80),
        detail: detailOf(tool, payload.tool_input), questions: tool === 'AskUserQuestion' ? questionsOf(payload.tool_input) : null,
        input: payload.tool_input ?? null, suggestions: Array.isArray(payload.permission_suggestions) ? payload.permission_suggestions : null,
        askedAt: now, resolved: null, waiters: [],
      };
      if (!twin) e.requests.push(r);
      e.tool = { name: tool, summary: r.summary, startedAt: now };
      if (wait) {
        const s = Math.max(1, Math.min(WAIT_MAX_S, Number(waitSec) || WAIT_DEFAULT_S));
        out.output = new Promise((resolve) => {
          const w = { resolve, timer: null };
          // The wait ran out: the dialog stays in the pane; an answer from a client now goes there as keys.
          w.timer = _deps.setTimeout(() => { r.waiters = r.waiters.filter((x) => x !== w); resolve(''); if (!r.waiters.length && !r.resolved) changed(sessionId); }, s * 1000);
          r.waiters.push(w);
          // The hook went away (Claude ended it at its timeout, the session exited): nobody waits on this one.
          out.cancel = () => { if (!r.waiters.includes(w)) return; _deps.clearTimeout(w.timer); r.waiters = r.waiters.filter((x) => x !== w); resolve(''); if (!r.waiters.length && !r.resolved) changed(sessionId); };
        });
      }
      out.request = publicRequest(r);
      scheduleScreenCheck();
      break;
    }
    case 'PostToolUse': case 'PostToolUseFailure': {
      const match = (r) => r.tool === tool && sameInput(r.input, payload.tool_input);
      if (!release(e, 'answered in the pane', match) && tool) release(e, 'answered in the pane', (r) => r.tool === tool);
      e.tool = null;
      break;
    }
    case 'Stop':
      release(e, 'the turn ended');
      e.turn = null; e.tool = null; e.error = null;
      break;
    case 'StopFailure':
      release(e, 'the turn failed');
      e.turn = null; e.tool = null;
      e.error = { kind: /limit|429|rate/i.test(JSON.stringify(payload).slice(0, 2000)) ? 'limit' : /auth|401|403|login/i.test(JSON.stringify(payload).slice(0, 2000)) ? 'auth' : 'api', text: clean(payload.error?.message ?? payload.error ?? payload.message ?? payload.reason ?? 'the turn failed', 300), at: now };
      break;
    case 'SessionEnd':
      release(e, 'the session ended');
      e.ended = { at: now, reason: payload.reason ?? null }; e.turn = null; e.tool = null;
      break;
    default:
      break;   // Notification, SubagentStart/Stop, PreCompact...: noted (lastEvent), no state of their own
  }
  changed(sessionId, { now: event === 'PermissionRequest' });
  return out;
}

// ---------------------------------------------------------------- answers

const DECISIONS = new Set(['allow', 'deny']);

/**
 * Answer an open request. { decision: 'allow' | 'deny', message?, interrupt? } for an approval (a question takes deny
 * too: it cancels the question), { answers: { [question]: label | label[] } } for a question. by: who answered.
 * { ok: true, via: 'hook' } when the waiting hook took it; { ok: false, keys: true, request } when no hook holds the
 * request any more (the caller types the answer into the pane); { ok: false, refused: true, reason } otherwise.
 */
export function answer(sessionId, requestId, { decision, message, answers, interrupt = false, by = null } = {}) {
  const e = entries.get(sessionId);
  const open = e ? pending(e) : [];
  const r = requestId ? open.find((x) => x.id === requestId) : open.length === 1 ? open[0] : null;
  if (!r) {
    const done = e?.history.find((h) => h.id === requestId);
    return { ok: false, refused: true, reason: done ? `that request was already settled (${done.how}${done.by ? ` by ${done.by}` : ''})` : requestId ? 'no such request: it was answered, or the session moved on' : open.length ? 'say which request (it has several open)' : 'the session waits on no request' };
  }
  let d;
  if (answers !== undefined && answers !== null) {
    if (r.kind !== 'question') return { ok: false, refused: true, reason: 'answers are for a question; an approval takes decision allow or deny' };
    if (typeof answers !== 'object' || Array.isArray(answers)) throw new Error('answers must be an object of question -> label');
    const known = new Set(r.questions.map((q) => q.question));
    const norm = {};
    for (const [q, v] of Object.entries(answers)) {
      if (!known.has(q)) return { ok: false, refused: true, reason: `not a question of that request: ${clip(q, 80)}` };
      const labels = Array.isArray(v) ? v : [v];
      if (!labels.length || labels.some((l) => typeof l !== 'string' || !l.trim() || l.length > 2000)) throw new Error('each answer must be a non-empty string, or a list of them');
      norm[q] = labels.join(', ');
    }
    // The question's own words are what Claude matches; the raw input goes back whole with the answers in it.
    d = { behavior: 'allow', updatedInput: { ...(r.input ?? {}), answers: norm } };
  } else {
    if (!DECISIONS.has(decision)) throw new Error('decision must be allow or deny (or give answers for a question)');
    if (decision === 'allow' && r.kind === 'question') return { ok: false, refused: true, reason: 'a question is answered with answers, not allow' };
    d = decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: clip(message ? String(message) : 'Denied from Drover', 2000), ...(interrupt ? { interrupt: true } : {}) };
  }
  if (!r.waiters.length) return { ok: false, keys: true, request: r, decision: d };
  resolveAll(r, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } }));
  r.resolved = { how: 'answered', by, at: _deps.now(), decision: d.behavior };
  archive(e);
  changed(sessionId, { now: true });
  return { ok: true, via: 'hook', request: r.id, decision: d.behavior };
}

/** The key that answers a request in its pane, when no hook holds it: allow is option 1 (Yes), deny is Escape. */
export function keysFor(r, d) {
  if (r.kind === 'question') {
    const q = r.questions?.[0];
    const label = d?.updatedInput?.answers?.[q?.question];
    if (r.questions.length !== 1 || q?.multiSelect || typeof label !== 'string') return null;
    const n = q.options.findIndex((o) => o.label === label);
    return n >= 0 && n < 9 ? [String(n + 1)] : null;
  }
  return d?.behavior === 'allow' ? ['1'] : ['Escape'];
}

/** An older client's key on a request card, as a decision: 1/y/Enter allow, 2/n/Escape deny, a digit picks an option. */
export function decisionForKey(r, key) {
  if (r.kind === 'question') {
    if (key === 'Escape' || key === 'n') return { decision: 'deny', message: 'Dismissed' };
    const o = /^[1-9]$/.test(key) ? r.questions?.[0]?.options?.[Number(key) - 1] : null;
    return o && r.questions.length === 1 ? { answers: { [r.questions[0].question]: o.label } } : null;
  }
  if (key === '1' || key === 'y' || key === 'Enter') return { decision: 'allow' };
  if (key === '2' || key === 'n' || key === 'Escape') return { decision: 'deny' };
  return null;
}

/** Settle a session's open requests from outside (the registry went idle, the pane shows none, an interrupt). */
export function settle(sessionId, why) {
  const e = entries.get(sessionId);
  if (!e) return 0;
  const n = release(e, why);
  if (n) changed(sessionId);
  return n;
}

// ---------------------------------------------------------------- the registry and the state

/**
 * A Claude session's registry row arrived (sessions.list, the registry watch). A busy -> idle change while a request
 * waits means the request went with the turn (a local "No" fires no hook). Returns whether its activity changed.
 */
export function noteRow(row) {
  if (!row?.sessionId) return false;
  const before = rows.get(row.sessionId);
  rows.set(row.sessionId, { status: row.status ?? null, alive: row.alive !== false, statusUpdatedAt: row.statusUpdatedAt ?? null, tmux: row.tmux ?? null, pid: row.pid ?? null });
  const e = entries.get(row.sessionId);
  // waiting (a dialog) never settles a request: it is the request. busy after waiting is an answer in the pane, idle a
  // "No" (which fires no hook), dead the session gone.
  const settles = row.status === 'idle' || row.status === 'shell' || row.status === 'busy' || row.alive === false || row.status === 'dead';
  const idle = row.status === 'idle' || row.status === 'shell' || row.alive === false || row.status === 'dead';
  if (e && settles) {
    const at = msOf(row.statusUpdatedAt);
    const gone = row.alive === false || row.status === 'dead';
    // Only a status written after the request was asked settles it (a row read before the dialog says busy too).
    const after = (r) => gone || (Number.isFinite(at) && at > r.askedAt + 500);
    if (release(e, gone ? 'the session ended' : row.status === 'busy' ? 'answered in the pane' : 'the turn ended', after)) { changed(row.sessionId); return true; }
    if (idle && e.turn && Number.isFinite(at) && at > e.turn.startedAt) { e.turn = null; e.tool = null; }
  }
  const moved = !before || before.status !== row.status || before.alive !== (row.alive !== false);
  if (moved) changed(row.sessionId);
  return moved;
}

/** What a registry status says: { state, background? }. */
function registryState(row) {
  if (!row) return null;
  if (row.alive === false || row.status === 'dead') return { state: 'ended' };
  if (row.status === 'busy') return { state: 'working' };
  // Claude Code writes "waiting" while a permission dialog or a question is on screen (verified on 2.1.353): it needs
  // the owner whether or not a hook reported what it asks.
  if (row.status === 'waiting') return { state: 'needs-you' };
  if (row.status === 'idle') return { state: 'idle' };
  if (row.status === 'shell') return { state: 'idle', background: 1 };
  return { state: 'unknown' };
}

/**
 * The activity of one session (native/CONTRACT.md "One session"), from its registry row and what its hook reported.
 * row: the session row (sessions.list), or the last one noteRow saw. null when nothing is known.
 */
export function activityOf(sessionId, row = rows.get(sessionId)) {
  const e = entries.get(sessionId);
  const reg = registryState(row);
  if (!reg && !e) return null;
  const out = { state: reg?.state ?? 'unknown', since: iso(msOf(row?.statusUpdatedAt)), source: reg ? 'registry' : 'hook' };
  if (reg?.background) out.background = reg.background;
  if (!e) return out;
  out.hooks = true;
  if (e.ended && (!reg || out.state === 'ended' || out.state === 'unknown')) return { ...out, state: 'ended', since: iso(e.ended.at), source: 'hook' };
  const r = pending(e)[0];
  if (r && out.state !== 'ended') return { ...out, state: 'needs-you', since: iso(r.askedAt), source: 'hook', request: publicRequest(r), ...(e.turn ? { turn: { startedAt: iso(e.turn.startedAt), prompt: e.turn.prompt } } : {}) };
  // No registry (a Codex session, a session the registry does not list): the hook's own turn says working or idle.
  if (!reg) out.state = e.turn ? 'working' : e.error ? 'error' : 'idle';
  if (out.state === 'working' || !reg) {
    if (e.turn) { out.turn = { startedAt: iso(e.turn.startedAt), prompt: e.turn.prompt }; if (!out.since) out.since = out.turn.startedAt; }
    if (e.tool) out.tool = { name: e.tool.name, summary: e.tool.summary, startedAt: iso(e.tool.startedAt) };
  }
  if (e.error && out.state === 'idle') { out.state = 'error'; out.error = { kind: e.error.kind, text: e.error.text }; out.since = iso(e.error.at); out.source = 'hook'; }
  return out;
}

const ENDED_STATUS = /^(exited|stopped|dead|done|completed|finished|failed|error|errored|crashed|killed|ended|cancelled|canceled|terminated)$/i;
/**
 * The activity of a session no hook reports for (Codex, Hermes, Antigravity, headless, the manager, a bot): what its
 * own status says. A prompt it reports itself (dialog + hash, a Hermes approval) is needs-you. null for a row with no
 * status at all.
 */
export function statusActivity(s, source = s?.engine === 'hermes' ? 'gateway' : s?.engine === 'codex' ? 'app-server' : 'registry') {
  if (!s) return null;
  const st = String(s.status ?? '');
  let state;
  if (s.live === false || ENDED_STATUS.test(st)) state = 'ended';
  else if (s.dialog && s.hash) state = 'needs-you';
  else if (/^(busy|active|running|working|starting|pending)$/i.test(st)) state = 'working';
  else if (/^(waiting|asking|blocked|needs-owner)$/i.test(st)) state = 'needs-you';
  else if (/^(idle|ready|notloaded|shell|transcript|rollout)$/i.test(st)) state = 'idle';
  else if (!st) return null;
  else state = 'unknown';
  return { state, since: iso(msOf(s.statusUpdatedAt ?? s.updatedAt)), source };
}

/** Every session the hook told about (the daemon's activity.list): { id -> { activity, lastAt, history } }. */
export function list() {
  const out = {};
  for (const [id, e] of entries) out[id] = { activity: activityOf(id), lastAt: iso(e.lastAt), events: e.events, cwd: e.cwd, history: e.history, ...(e.mode ? { mode: e.mode } : {}), ...(e.model ? { model: e.model } : {}) };
  return out;
}

/** The open request of a session (internal shape), for answering it with keys. */
export function openRequest(sessionId, requestId) {
  const e = entries.get(sessionId);
  return e ? pending(e).find((r) => !requestId || r.id === requestId) ?? null : null;
}

/** Whether a session reports through the hook: an event within the session's life. */
export const hooked = (sessionId) => entries.has(sessionId);

/** The request a hook holds for a session, by id or the only one (for the WAL and the board). */
export function requestById(requestId) {
  for (const e of entries.values()) for (const r of e.requests) if (r.id === requestId) return { sessionId: e.sessionId, request: r };
  return null;
}

// ---------------------------------------------------------------- the screen as a backstop

/**
 * Every 2 s while a request waits past its grace: read its pane; a pane that shows no dialog any more (busy, or the
 * idle prompt) settles it: it was answered there. A screen Drover cannot read (unknown) changes nothing.
 */
function scheduleScreenCheck() {
  if (screenTimer || !_deps.capture || !_deps.classify) return;
  screenTimer = _deps.setTimeout(async () => {
    screenTimer = null;
    let waiting = false;
    for (const e of entries.values()) {
      const open = pending(e);
      if (!open.length) continue;
      waiting = true;
      const pane = rows.get(e.sessionId)?.tmux;
      if (!pane || open.every((r) => _deps.now() - r.askedAt < GRACE_MS)) continue;
      try {
        const state = _deps.classify(await _deps.capture(pane))?.state;
        if (state === 'busy' || state === 'idle') { if (release(e, 'answered in the pane', (r) => _deps.now() - r.askedAt >= GRACE_MS)) changed(e.sessionId); }
      } catch { /* the pane is gone: the registry will say so */ }
    }
    if (waiting) scheduleScreenCheck();
  }, SCREEN_EVERY_MS);
  screenTimer?.unref?.();
}
