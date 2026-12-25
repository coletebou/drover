// Requests answered by id (docs/specs/2026-12-20-one-agent.md "Answers by request id"): a Claude Code permission dialog
// or AskUserQuestion that the session's own hook handed to this machine's daemon, held there until any client answers
// it by its id. The hook (integrations/claude-code/drover-hooks report.sh, on a machine that opted in) posts the
// PermissionRequest to POST /api/hook/claude?wait=1 and prints what comes back: the decision Claude Code reads, or
// nothing.
//
// Verified on Claude Code 2.1.353 (2026-12-20, a private tmux server): PermissionRequest fires before the dialog is
// drawn, the dialog stays usable while the hook runs, and a decision the hook prints later closes it (an approval:
// behavior allow / deny; a question: allow with updatedInput.answers). A local answer wins and the hook is not killed,
// so a request is released (its hook told "no decision") when anything says it was settled: the session's report
// moving on (a new prompt, the turn's end, a failure, the session ending), its registry status moving on (busy after
// the dialog, idle, gone), the pane showing no dialog any more, or the hook's own wait running out.
//
// Two prompts at once (parallel subagents) are two requests: a new one never releases the one before it, and a status
// that says one dialog was answered releases the oldest only. A subagent's prompt (its payload names agent_id) is
// never held: Claude Code draws a background agent's dialog only once its PermissionRequest hook has returned
// (verified on 2.1.353: the dialog came up 5 to 12 ms after the daemon let the hook go), so a hook that waited would
// hide it from the person at the terminal. It is recorded, shown with what it asks, and answered with keys.
//
// In memory, in the process that receives the hooks (the daemon); every other process asks it (requests.list).
import { randomBytes, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { redactSecrets } from './redact.js';
import { toolSummary } from './toolcalls.js';
import { LOOSENS } from './loosens.js';
import { isOwnerClient } from './owner.js';

export const DETAIL_MAX = 4000;
export const WAIT_DEFAULT_S = 3500;     // the hook's own timeout is 3600 s; the daemon lets go first
export const WAIT_MAX_S = 3550;
const GRACE_MS = 3000;                  // a screen read sooner than this may not show the dialog yet
const SCREEN_EVERY_MS = 2000;
const HISTORY_MAX = 5;
const ENTRY_IDLE_MS = 24 * 3600_000;
const EMIT_MS = 250;
const TWIN_MS = 5000;
/** Open requests kept a session: a flood (a loop that asks, settles that were missed) lets go of the oldest. */
export const OPEN_MAX = 16;
/** A deny message from anyone but the owner's own clients: this long at most, and it says who sent it. */
export const AGENT_MESSAGE_MAX = 300;
/** How long a turn that ended or a status that went idle waits for a dialog to say it is still up (background agents). */
export const SETTLE_MS = 5000;   // a background agent's dialog was drawn 1.5 s after its parent stopped (2.1.353)

export const _deps = {
  now: () => Date.now(),
  /** Capture a pane: (target) -> text. Injected by the daemon (core/tmux.js); tests pass their own. */
  capture: null,
  /** Classify a capture: (text) -> { state: 'dialog' | 'busy' | 'idle' | 'unknown' }. */
  classify: null,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
};

const entries = new Map();      // sessionId -> { sessionId, engine, cwd, lastAt, requests: [], history: [] }
const rows = new Map();         // sessionId -> the last registry row seen ({ status, statusUpdatedAt, alive, tmux })
const listeners = new Set();
const pendingEmit = new Map();  // sessionId -> timer
const settleTimers = new Map(); // sessionId -> timer (releaseSoon)
let screenTimer = null;
let here = false;

const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
const msOf = (v) => (v == null || v === '' ? NaN : typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v));
const clip = (t, n) => { const s = String(t ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const clean = (t, n) => clip(redactSecrets(String(t ?? '')), n);
const newId = () => `rq_${randomBytes(4).toString('hex')}`;
export const REQUEST_ID = /^rq_[0-9a-f]{8}$/;
/** A tool input as a digest: an approval keeps only this of it (the same dialog reported twice, its PostToolUse). */
const inputKey = (v) => { try { return createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 32); } catch { return null; } };

/** This process receives the hooks (the HTTP server marks it): requests are held here, not asked of a daemon. */
export function markHeld() { here = true; }
export const heldHere = () => here;

/** Tell every hook waiting on a request what to print (the decision, or '' for none). */
function resolveAll(r, value) {
  for (const w of r.waiters) { _deps.clearTimeout(w.timer); w.resolve(value); }
  r.waiters = [];
}

/** Tests: forget everything. */
export function _reset() {
  for (const e of entries.values()) for (const r of e.requests) resolveAll(r, '');
  entries.clear(); rows.clear(); listeners.clear(); settledIds.clear();
  for (const t of pendingEmit.values()) _deps.clearTimeout(t);
  pendingEmit.clear();
  for (const t of settleTimers.values()) _deps.clearTimeout(t);
  settleTimers.clear();
  if (screenTimer) { _deps.clearTimeout(screenTimer); screenTimer = null; }
  here = false;
}

/** Listen for changes: fn({ id, request }) with the session's open request (public) or null. Coalesced per session. */
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function changed(sessionId, { now = false } = {}) {
  if (!listeners.size) return;
  const fire = () => {
    pendingEmit.delete(sessionId);
    const request = forSession(sessionId);
    for (const fn of listeners) { try { fn({ id: sessionId, request }); } catch { /* a listener's failure is its own */ } }
  };
  if (now) { const t = pendingEmit.get(sessionId); if (t) _deps.clearTimeout(t); fire(); return; }
  if (pendingEmit.has(sessionId)) return;
  pendingEmit.set(sessionId, _deps.setTimeout(fire, EMIT_MS));
}

function entryOf(sessionId, engine) {
  let e = entries.get(sessionId);
  if (!e) {
    e = { sessionId, engine, cwd: null, lastAt: 0, requests: [], history: [] };
    entries.set(sessionId, e);
    // An entry nothing touched for a day is a session long gone.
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

/**
 * The request as clients see it (native/CONTRACT.md "Answers by request id"): never the raw input. dialog, keys and
 * hash are what a client that answers dialogs with keys renders and presses: options 1..n with their digits, and the
 * request id as the hash, so the daemon maps the key to a decision for this request and no other.
 */
export function publicRequest(r) {
  if (!r) return null;
  const question = r.kind === 'question';
  const q0 = r.questions?.[0];
  const dialog = question
    ? { question: q0?.question ?? r.summary, options: (q0?.options ?? []).map((o, k) => ({ n: k + 1, label: o.label })) }
    : { question: `${r.title}: ${r.summary}`.slice(0, 300), options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] };
  const keys = question ? [...dialog.options.map((o) => String(o.n)), 'Escape'] : ['1', '2', 'Enter', 'Escape'];
  return {
    id: r.id, kind: r.kind, tool: r.tool, title: r.title, summary: r.summary, ...(r.detail ? { detail: r.detail } : {}),
    ...(question ? { questions: r.questions } : { choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] }),
    askedAt: iso(r.askedAt), via: 'hook', answer: r.waiters.length ? 'hook' : 'keys', hash: r.id, keys, dialog,
    ...(r.agent ? { from: r.agent.type ? `the ${r.agent.type} agent` : 'a subagent' } : {}),
  };
}

/** The one-line, widget-safe view of a request (native.summary, notifications). */
export const requestBrief = (r) => (r ? { id: r.id, kind: r.kind, tool: r.tool, summary: clip(r.summary, 140) } : null);

// ---------------------------------------------------------------- the hook's events

function pending(e) { return e.requests.filter((r) => !r.resolved); }

// The ids of requests this process settled, the newest last (a hold on a reported prompt asks whether it still is:
// core/api.js promptAsked). A session's history keeps only its last few, so an id it dropped is still known settled.
const SETTLED_MAX = 2000;
const settledIds = new Set();
function noteSettled(id) {
  settledIds.delete(id); settledIds.add(id);
  if (settledIds.size > SETTLED_MAX) settledIds.delete(settledIds.values().next().value);
}
/** What this process knows of a request id: open (still asked), settled, or null (never seen here: another daemon's, or from before a restart). */
export function requestState(requestId) {
  const id = String(requestId ?? '');
  for (const e of entries.values()) for (const r of e.requests) if (r.id === id) return r.resolved ? 'settled' : 'open';
  return settledIds.has(id) ? 'settled' : null;
}

/** Move settled requests out of the open list into the short history (what an agent's details show). */
function archive(e) {
  const done = e.requests.filter((r) => r.resolved);
  if (!done.length) return;
  for (const r of done) noteSettled(r.id);
  e.history.push(...done.map((r) => ({ id: r.id, kind: r.kind, tool: r.tool, summary: r.summary, askedAt: iso(r.askedAt), how: r.resolved.how, by: r.resolved.by ?? null, ...(r.resolved.decision ? { decision: r.resolved.decision } : {}), at: iso(r.resolved.at) })));
  e.history = e.history.slice(-HISTORY_MAX);
  e.requests = e.requests.filter((r) => !r.resolved);
}

/** Settle the open requests of a session that pass `which`: their hooks are told "no decision". Returns how many. */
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
 * Release soon, unless a dialog says it is still up: a turn that ended or a status that went idle is not proof that a
 * dialog went. Background agents (Agent tool subagents) ask on after their parent's turn stopped: their hooks fire,
 * the parent stops (its status goes idle a moment), and their dialog is drawn after (the status says waiting). So such
 * a request is marked, and released SETTLE_MS later only if the registry does not say waiting by then. One the screen
 * marked (screen) goes then only if the screen showed no dialog at two reads in a row by then (screenSure). Returns how
 * many were marked.
 */
function releaseSoon(e, why, which = () => true, { screen = false } = {}) {
  let n = 0;
  for (const r of pending(e)) { if (!which(r) || r.ending) continue; r.ending = { why, at: _deps.now(), ...(screen ? { screen: true } : {}) }; n++; }
  if (n && !settleTimers.has(e.sessionId)) {
    const t = _deps.setTimeout(() => {
      settleTimers.delete(e.sessionId);
      const marked = (r) => Boolean(r.ending);
      if (rows.get(e.sessionId)?.status === 'waiting') { for (const r of pending(e)) delete r.ending; return; }
      // One read without a dialog (a redraw, copy mode, an overlay over it) is not the screen's word yet: such a mark
      // goes, and the next read that shows none marks it again.
      if (!screenSure(e)) for (const r of pending(e)) if (r.ending?.screen) delete r.ending;
      const byWhy = new Map();
      for (const r of pending(e)) if (marked(r)) byWhy.set(r.ending.why, [...(byWhy.get(r.ending.why) ?? []), r]);
      let k = 0;
      for (const [w, list] of byWhy) k += release(e, w, (r) => list.includes(r));
      if (k) changed(e.sessionId);
    }, SETTLE_MS);
    t?.unref?.();
    settleTimers.set(e.sessionId, t);
  }
  return n;
}
/** The screen showed no dialog at two reads in a row, a check apart (the screen check counts them in e.screenMiss). */
const screenSure = (e) => Boolean(e.screenMiss) && e.screenMiss.reads >= 2 && e.screenMiss.last - e.screenMiss.first >= SCREEN_EVERY_MS;
/** A dialog is up (the registry says waiting): nothing marked to go is released. */
function keepMarked(e) { for (const r of pending(e)) delete r.ending; }

/** The oldest open request of a session that passes `which`, released alone (one dialog answered). */
function releaseOldest(e, why, which = () => true) {
  const r = pending(e).filter(which).sort((a, b) => a.askedAt - b.askedAt)[0];
  return r ? release(e, why, (x) => x === r) : 0;
}

/**
 * One hook event, as the hook posted it. payload: the hook's stdin (session_id, hook_event_name, tool_name, tool_input,
 * cwd, ...). A PermissionRequest becomes a request; { wait: true } makes { output } a promise of what the hook prints
 * (the decision JSON, or '' when the request was settled some other way) and { cancel } what to call when the hook goes
 * away. Other events settle what they say was settled. Returns { ok, event, sessionId, request?, output?, cancel? }.
 */
export function ingest(engine, payload, { wait = false, waitSec = WAIT_DEFAULT_S } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('payload must be the hook\'s JSON object');
  const sessionId = payload.session_id;
  const event = payload.hook_event_name;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) throw new Error('payload.session_id must be a string');
  if (typeof event !== 'string' || !event || event.length > 60) throw new Error('payload.hook_event_name must be a string');
  const now = _deps.now();
  const e = entryOf(sessionId, String(engine ?? 'claude'));
  e.lastAt = now;
  if (typeof payload.cwd === 'string') e.cwd = payload.cwd;
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : null;
  const out = { ok: true, event, sessionId };
  switch (event) {
    case 'PermissionRequest': {
      if (!tool) throw new Error('payload.tool_name must be a string');
      // The same dialog reported twice (the hook installed twice): one request. A different one is a second prompt
      // (parallel subagents): the one before it stays open.
      const agentId = typeof payload.agent_id === 'string' && payload.agent_id ? clip(payload.agent_id, 60) : null;
      const key = inputKey(payload.tool_input);
      const twin = pending(e).find((r) => r.tool === tool && (r.agent?.id ?? null) === agentId && r.inputKey === key && now - r.askedAt < TWIN_MS);
      const r = twin ?? {
        id: newId(), sessionId, kind: tool === 'AskUserQuestion' ? 'question' : 'approval', tool,
        title: titleOf(tool, payload.tool_input), summary: toolSummary(tool, payload.tool_input) || clip(tool, 80),
        detail: detailOf(tool, payload.tool_input), questions: tool === 'AskUserQuestion' ? questionsOf(payload.tool_input) : null,
        // The raw input only for a question, whose answers go back in it; an approval's is its digest and its prints.
        input: tool === 'AskUserQuestion' ? payload.tool_input ?? null : null, inputKey: key,
        mark: markOf(tool, payload.tool_input, payload.cwd), askedAt: now, resolved: null, waiters: [],
        ...(agentId ? { agent: { id: agentId, type: typeof payload.agent_type === 'string' && payload.agent_type ? clip(payload.agent_type, 60) : null } } : {}),
      };
      if (!twin) {
        const open = pending(e);
        if (open.length >= OPEN_MAX) {
          const old = new Set(open.slice(0, open.length - OPEN_MAX + 1));
          release(e, 'too many open requests: the oldest was let go (its dialog is answered in the pane)', (x) => old.has(x));
        }
        e.requests.push(r);
        delete e.screenMiss;   // a new dialog: what the screen showed before it says nothing of this one
      }
      // A subagent's dialog is drawn only after its hook returns: never held (see the top of this file).
      if (wait && r.agent) out.output = Promise.resolve('');
      else if (wait) {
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
      changed(sessionId, { now: true });
      return out;
    }
    case 'PostToolUse': case 'PostToolUseFailure': {
      if (!tool) break;
      const key = inputKey(payload.tool_input);
      const exact = (r) => r.tool === tool && r.inputKey === key;
      if (!release(e, 'answered in the pane', exact)) releaseOldest(e, 'answered in the pane', (r) => r.tool === tool);
      break;
    }
    // A new prompt means no main-thread dialog is up; a subagent's may be (its result reaches the parent as a prompt).
    case 'UserPromptSubmit': release(e, 'a new prompt', (r) => !r.agent); break;
    case 'SessionStart': release(e, 'the session restarted'); break;
    case 'Stop': releaseSoon(e, 'the turn ended'); break;
    case 'StopFailure': releaseSoon(e, 'the turn failed'); break;
    case 'SessionEnd': release(e, 'the session ended'); break;
    default: break;
  }
  changed(sessionId);
  return out;
}

/**
 * A report changed (core/agent-reports.js, the reports watch): name is the report's file name (the session id), report
 * the new report or null when it went away (the session ended). Settles what the report says was settled; a report
 * from before a request never settles it.
 */
export function noteReport(name, report) {
  const e = entries.get(name);
  if (!e || !pending(e).length) return 0;
  if (!report) { const n = release(e, 'the session ended'); if (n) changed(name); return n; }
  const at = msOf(report.at);
  // report.sh writes whole seconds: a report from the second the request was asked in may be after it.
  const after = (r) => Number.isFinite(at) && at + 1000 > r.askedAt;
  // A turn that ended is not a dialog that went (background agents ask on after it): those settle after a grace in
  // which the registry may still say waiting (releaseSoon).
  let n = 0;
  switch (report.event) {
    case 'prompt': n = release(e, 'a new prompt', (r) => after(r) && !r.agent); break;
    case 'start': n = release(e, 'the session restarted', after); break;
    case 'stop': case 'idle': releaseSoon(e, 'the turn ended', after); break;
    case 'interrupt': releaseSoon(e, 'interrupted', after); break;
    case 'failed': releaseSoon(e, 'the turn failed', after); break;
    case 'answered': n = releaseOldest(e, 'answered in the pane', (r) => after(r) && (!report.message || r.tool === report.message)); break;
    default: break;   // permission (the request's own report), ask, notify: nothing settled
  }
  if (n) changed(name);
  return n;
}

// ---------------------------------------------------------------- answers

const DECISIONS = new Set(['allow', 'deny']);

/**
 * Answer an open request. { decision: 'allow' | 'deny', message?, interrupt? } for an approval (a question takes deny
 * too: it cancels the question), { answers: { [question]: label | label[] } } for a question. by: who answered.
 * { ok: true, via: 'hook' } when the waiting hook took it; { ok: false, keys: true, request } when no hook holds the
 * request any more (the caller types the answer into the pane); { ok: false, refused: true, reason } otherwise.
 * Only a question's answers change what the tool gets: an approval never carries input. Only the owner's own clients
 * (by: one of them, or none given) answer in their own words: anyone else (an agent, the manager, the delegate) picks
 * a question's options, and their deny message is short and says who sent it, so a prompt injected into an agent
 * cannot speak to the session as the owner.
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
  const own = by == null || isOwnerClient(by);
  if (answers !== undefined && answers !== null) {
    if (r.kind !== 'question') return { ok: false, refused: true, reason: 'answers are for a question; an approval takes decision allow or deny' };
    if (typeof answers !== 'object' || Array.isArray(answers)) throw new Error('answers must be an object of question -> label');
    const known = new Set(r.questions.map((q) => q.question));
    const norm = {};
    for (const [q, v] of Object.entries(answers)) {
      if (!known.has(q)) return { ok: false, refused: true, reason: `not a question of that request: ${clip(q, 80)}` };
      const labels = Array.isArray(v) ? v : [v];
      if (!labels.length || labels.some((l) => typeof l !== 'string' || !l.trim() || l.length > 2000)) throw new Error('each answer must be a non-empty string, or a list of them');
      const options = (r.questions.find((x) => x.question === q)?.options ?? []).map((o) => o.label);
      if (!own && labels.some((l) => !options.includes(l))) return { ok: false, refused: true, reason: `only the owner answers in their own words: answer with one of its options (${options.map((o) => JSON.stringify(o)).join(', ')})` };
      norm[q] = labels.join(', ');
    }
    // The question's own words are what Claude matches; the raw input goes back whole with the answers in it.
    d = { behavior: 'allow', updatedInput: { ...(r.input ?? {}), answers: norm } };
  } else {
    if (!DECISIONS.has(decision)) throw new Error('decision must be allow or deny (or give answers for a question)');
    if (decision === 'allow' && r.kind === 'question') return { ok: false, refused: true, reason: 'a question is answered with answers, not allow' };
    const said = message ? String(message) : '';
    const why = own ? clip(said || 'Denied from Drover', 2000) : `Denied from Drover by ${clip(String(by), 60)}${said ? `: ${clip(said, AGENT_MESSAGE_MAX)}` : ''}`;
    d = decision === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: why, ...(interrupt ? { interrupt: true } : {}) };
  }
  if (!r.waiters.length) return { ok: false, keys: true, request: r, decision: d };
  resolveAll(r, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } }));
  r.resolved = { how: 'answered', by, at: _deps.now(), decision: d.behavior };
  archive(e);
  changed(sessionId, { now: true });
  return { ok: true, via: 'hook', request: r.id, decision: d.behavior };
}

/**
 * The key that answers a request in its pane, when no hook holds it (region: the dialog on screen, tmux.dialogRegion):
 * a question's option by its label; deny is Escape; allow is this prompt once, the first option that says yes and
 * loosens nothing later (a plan approval's first one also turns on auto mode), read from the dialog itself. Null when
 * no key answers it so.
 */
export function keysFor(r, d, region = null) {
  if (r.kind === 'question') {
    const q = r.questions?.[0];
    const label = d?.updatedInput?.answers?.[q?.question];
    if (r.questions.length !== 1 || q?.multiSelect || typeof label !== 'string') return null;
    const n = q.options.findIndex((o) => o.label === label);
    return n >= 0 && n < 9 ? [String(n + 1)] : null;
  }
  if (d?.behavior !== 'allow') return ['Escape'];
  const o = (region?.options ?? []).find((x) => /^yes\b/i.test(String(x.label ?? '')) && !LOOSENS.test(String(x.label ?? '')));
  return o && o.n >= 1 && o.n <= 9 ? [String(o.n)] : null;
}

/** A key pressed on a request's card (its dialog: 1 Allow, 2 Deny; a question's digits), as a decision. */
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

// ---------------------------------------------------------------- which dialog a pane shows

/** Text as a dialog draws it, compared without line breaks, indentation and gutters, which wrapping moves. */
const squash = (s) => String(s ?? '').replace(/[\s│┃╎╏]+/g, '');
const digest = (s) => createHash('sha256').update(s).digest('base64url').slice(0, 22);
/** What a dialog shows of a request, kept as its squashed length and digest: compared whole, never kept as text. */
const print = (s) => { const q = squash(s); return { n: q.length, h: digest(q) }; };
const isPrint = (p, s) => p.n > 0 && s.length === p.n && digest(s) === p.h;
/** Whether these lines, whole, spell one of the prints. */
const whole = (lines, prints) => { const s = squash((lines ?? []).join('\n')); return prints.some((p) => isPrint(p, s)); };
/** Whether the first whole lines of these lines (one or more: a long one wraps) spell one of the prints. */
function leads(lines, prints) {
  let acc = '';
  for (const l of lines ?? []) {
    acc += squash(l);
    if (prints.some((p) => isPrint(p, acc))) return true;
    if (prints.every((p) => acc.length >= p.n)) return false;
  }
  return false;
}
/** A file as a dialog may name it: its path, the path from the session's folder (../ included), or from ~. */
function pathForms(file, cwd) {
  const forms = new Set([file]);
  if (path.isAbsolute(file) && typeof cwd === 'string' && path.isAbsolute(cwd)) forms.add(path.relative(cwd, file));
  const home = homedir();
  if (home && file.startsWith(`${home}/`)) forms.add(`~${file.slice(home.length)}`);
  return [...forms].filter(Boolean);
}
/** An MCP call's arguments as its dialog lists them: one "key: value" a line, strings quoted, objects with bare keys. */
function mcpArgs(input) {
  const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
  const val = (v) => (v === null ? 'null' : Array.isArray(v) ? `[${v.map(val).join(', ')}]`
    : typeof v === 'object' ? `{ ${Object.entries(v).map(([k, x]) => `${key(k)}: ${val(x)}`).join(', ')} }`
      : typeof v === 'string' ? JSON.stringify(v) : String(v));
  return Object.entries(input && typeof input === 'object' ? input : {}).map(([k, v]) => `${k}: ${val(v)}`).join('\n');
}

/**
 * What a request's dialog shows of it, taken from the raw input as it comes in (the summary is cut and redacted), as
 * Claude Code 2.1.353 draws each dialog (captured from a real session): the header under the dialog's rule, and what
 * names this request in it, whole. A command between its dashed rules; a read's call; a file's path line (from the
 * session's folder, or whole); a fetch's url line; a plan's first line; an MCP call's server and arguments; a
 * question's header, words and option labels. Kept as prints (the squashed length and a digest, never the text: a
 * command may hold a secret). A tool whose dialog Drover has not seen has no mark, and no key is typed for it.
 */
function markOf(tool, input, cwd) {
  const i = input && typeof input === 'object' ? input : {};
  const str = (v) => (typeof v === 'string' ? v : '');
  const file = str(i.file_path ?? i.notebook_path ?? i.path);
  switch (tool) {
    case 'AskUserQuestion': {
      const q = Array.isArray(i.questions) ? i.questions[0] : i.question ? i : null;
      if (!q || !str(q.question)) return null;
      return { header: str(q.header) ? squash(`Ask·${q.header}`) : null, question: print(q.question), labels: (Array.isArray(q.options) ? q.options : []).slice(0, 9).map((o) => squash(o?.label ?? o)) };
    }
    case 'Bash': return str(i.command).trim() ? { header: ['Bashcommand'], block: [print(i.command)] } : null;
    case 'Read': return file ? { header: ['Readfile'], block: pathForms(file, cwd).map((f) => print(`Read(${f})`)) } : null;
    case 'Write': return file ? { header: ['Createfile', 'Overwritefile'], path: pathForms(file, cwd).map(print) } : null;
    case 'Edit': case 'MultiEdit': return file ? { header: ['Editfile'], path: pathForms(file, cwd).map(print) } : null;
    case 'NotebookEdit': return file ? { header: ['Editnotebook'], path: pathForms(file, cwd).map(print) } : null;
    case 'WebFetch': return str(i.url) ? { header: ['Fetch'], lead: [print(`url: ${i.url}`)] } : null;
    case 'ExitPlanMode': {
      const first = str(i.plan).split('\n').map((l) => l.replace(/^[#>*\-\s]+|[*_`]/g, '').trim()).find(Boolean);
      return first ? { header: ['Readytocode?'], lead: [print(first)] } : null;
    }
    default: {
      const m = /^mcp__(.+?)__.+$/.exec(String(tool ?? ''));
      return m ? { header: ['Tooluse'], server: squash(m[1]), args: print(mcpArgs(i)) } : null;
    }
  }
}

const DASHED = /^\s*╌{8,}\s*$/, RULED = /^\s*─{8,}\s*$/;
/** A dialog's parts: its header (the first line under its rule), the lines under it down to its first dashed rule, and what stands between its first two dashed rules (null: none). */
function partsOf(region) {
  const body = (region.body ?? []).filter((l) => !RULED.test(l));
  const d1 = body.findIndex((l) => DASHED.test(l));
  const d2 = d1 < 0 ? -1 : body.findIndex((l, k) => k > d1 && DASHED.test(l));
  return { header: squash(body[0]), head: body.slice(1, d1 < 0 ? undefined : d1), block: d2 > d1 ? body.slice(d1 + 1, d2) : null };
}

/**
 * A dialog's header as the tool's own, and whose dialog it is: a subagent's adds " · from the <its type> agent" to
 * the header (Claude Code 2.1.353, captured), the session's own adds nothing. from: that type, squashed; null: none.
 */
function headerOf(h) {
  const m = /^(.+?)·fromthe(.+)agent$/.exec(h);
  return m ? { header: m[1], from: m[2] } : { header: h, from: null };
}
/** Whether a dialog drawn for this one (from: as headerOf reads it) is a request's: the session's own for its own, a subagent's of its type for a subagent's (any subagent's where its type is not known). */
const sameAsker = (r, from) => (r.agent ? from != null && (!r.agent.type || squash(r.agent.type) === from) : from == null);

/** Whether the dialog a pane shows is drawn for this request: by whoever asked it, its header names the request's tool, and it names the request whole. */
function fits(r, region) {
  const m = r?.mark;
  if (!m || !region) return false;
  const parts = partsOf(region), h = headerOf(parts.header);
  if (!sameAsker(r, h.from)) return false;
  const p = { ...parts, header: h.header };
  if (r.kind === 'question') {
    if (m.header && p.header !== m.header) return false;
    // Its words: the lines under the header down to the question line, whole; its labels, each whole and in order.
    if (!whole([...p.head, region.question ?? ''], [m.question])) return false;
    const labels = (region.options ?? []).map((o) => squash(o.label));
    return m.labels.length > 0 && m.labels.every((l, k) => labels[k] === l);
  }
  if (!m.header?.includes(p.header)) return false;
  if (m.block) return p.block != null && whole(p.block, m.block);
  if (m.lead) return p.block != null && leads(p.block, m.lead);
  if (m.path) return leads(p.head, m.path);
  if (m.server) {
    const name = squash(p.head[0]);
    if (!name.startsWith(`${m.server}—`) || !name.endsWith('(MCP)')) return false;
    return m.args.n ? p.block != null && whole(p.block, [m.args]) : !(p.block ?? []).some((l) => squash(l));
  }
  return false;
}

/**
 * Whether the dialog a pane shows (tmux.dialogRegion) is this request's, so a key typed there answers this one and
 * not another that waits its turn (background agents ask in parallel): drawn for it (fits), and for no other request
 * of the session still open (the same command asked twice, a call with the same arguments: a key could answer
 * either). False when unsure.
 */
export function dialogIs(r, region) {
  if (!fits(r, region)) return false;
  const e = entries.get(r.sessionId);
  return !(e && pending(e).some((q) => q !== r && fits(q, region)));
}

/** Settle a session's open requests from outside (answered with keys, an interrupt); only: that request alone. */
export function settle(sessionId, why, { only } = {}) {
  const e = entries.get(sessionId);
  if (!e) return 0;
  const n = release(e, why, only ? (r) => r.id === only : undefined);
  if (n) changed(sessionId);
  return n;
}

// ---------------------------------------------------------------- the registry

/**
 * A Claude session's registry row arrived (the registry watch, a session list). waiting (a dialog) never settles a
 * request: it is one. busy written after a request was asked is one dialog answered in the pane (the oldest); idle a
 * "No" or the turn's end (which fires no hook), dead the session gone. Returns how many were settled.
 */
export function noteRow(row) {
  if (!row?.sessionId) return 0;
  const before = rows.get(row.sessionId);
  const at0 = msOf(row.statusUpdatedAt);
  // When a dialog was last up (status waiting): busy after it is that dialog answered; busy without it is a turn running.
  const waitingAt = row.status === 'waiting' ? (Number.isFinite(at0) ? at0 : _deps.now()) : before?.waitingAt ?? null;
  rows.set(row.sessionId, { status: row.status ?? null, alive: row.alive !== false, statusUpdatedAt: row.statusUpdatedAt ?? null, tmux: row.tmux ?? before?.tmux ?? null, waitingAt });
  const e = entries.get(row.sessionId);
  if (!e || !pending(e).length) return 0;
  const gone = row.alive === false || row.status === 'dead';
  const at = msOf(row.statusUpdatedAt);
  // Only a status written after the request was asked settles it (a row read before the dialog says busy too).
  const after = (r) => gone || (Number.isFinite(at) && at > r.askedAt + 500);
  let n = 0;
  if (gone) n = release(e, 'the session ended');
  else if (row.status === 'waiting') keepMarked(e);
  else if (row.status === 'busy') n = releaseOldest(e, 'answered in the pane', (r) => after(r) && Number.isFinite(waitingAt) && waitingAt >= r.askedAt - 500);
  else if (row.status === 'idle' || row.status === 'shell') releaseSoon(e, 'its status went idle', after);
  if (n) changed(row.sessionId);
  return n;
}

// ---------------------------------------------------------------- reading

/** The open request of a session clients answer first (the oldest), public, or null. */
export function forSession(sessionId) {
  const e = entries.get(sessionId);
  const r = e ? pending(e).sort((a, b) => a.askedAt - b.askedAt)[0] : null;
  return r ? publicRequest(r) : null;
}

/** Every session's open requests and recent history (the requests.list op): { [sessionId]: { request, open, history } }. */
export function list() {
  const out = {};
  for (const [id, e] of entries) {
    const open = pending(e);
    if (!open.length && !e.history.length) continue;
    out[id] = { request: forSession(id), open: open.length, history: e.history };
  }
  return out;
}

/** The open request of a session (internal shape), by id or the oldest. */
export function openRequest(sessionId, requestId) {
  const e = entries.get(sessionId);
  if (!e) return null;
  const open = pending(e);
  return requestId ? open.find((r) => r.id === requestId) ?? null : open.sort((a, b) => a.askedAt - b.askedAt)[0] ?? null;
}

/** The pane a session's registry row named (the registry watch): where its dialog is drawn. */
export const paneOf = (sessionId) => rows.get(sessionId)?.tmux ?? null;

/** Which session holds a request, by its id. */
export function requestById(requestId) {
  for (const e of entries.values()) for (const r of e.requests) if (r.id === requestId) return { sessionId: e.sessionId, request: r };
  return null;
}

// ---------------------------------------------------------------- the screen as a backstop

/**
 * Every 2 s while a request waits past its grace: read its pane; a pane that shows no dialog any more (busy, or the
 * idle prompt) at two reads in a row, a check apart, settles it: it was answered there. One such read alone (a redraw,
 * copy mode, a brief overlay) does not: a read that shows a dialog again starts the count over. A screen Drover cannot
 * read (unknown) changes nothing. The settling goes through the same grace as a turn that ended (releaseSoon).
 */
function scheduleScreenCheck() {
  if (screenTimer || !_deps.capture || !_deps.classify) return;
  screenTimer = _deps.setTimeout(async () => {
    screenTimer = null;
    let waiting = false;
    for (const e of entries.values()) {
      const open = pending(e);
      if (!open.length) { delete e.screenMiss; continue; }
      waiting = true;
      const pane = rows.get(e.sessionId)?.tmux;
      if (!pane || open.every((r) => _deps.now() - r.askedAt < GRACE_MS)) continue;
      try {
        const state = _deps.classify(await _deps.capture(pane))?.state;
        const t = _deps.now();
        if (state === 'dialog') { delete e.screenMiss; for (const r of open) if (r.ending?.screen) delete r.ending; }
        else if (state === 'busy' || state === 'idle') {
          if (e.screenMiss) { e.screenMiss.last = t; e.screenMiss.reads++; } else e.screenMiss = { first: t, last: t, reads: 1 };
          // Through the same grace as a turn that ended: a background agent's dialog may not be drawn yet.
          releaseSoon(e, 'answered in the pane', (r) => t - r.askedAt >= GRACE_MS, { screen: true });
        }
      } catch { /* the pane is gone: the registry will say so */ }
    }
    if (waiting) scheduleScreenCheck();
  }, SCREEN_EVERY_MS);
  screenTimer?.unref?.();
}
