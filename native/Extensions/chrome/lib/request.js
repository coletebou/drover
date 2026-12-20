// One session (native/CONTRACT.md "One session", docs/specs/2026-12-20-one-session.md): a session's live `activity`,
// the request it waits on (an approval or a question, answered by its id), the receipt of a send and Stop. A mirror of
// the web UI's activity-model.js for this extension (it cannot import from web/). Pure: no chrome.*, no DOM.
import { safeMessage } from './api.js';

const STATES = new Set(['working', 'needs-you', 'idle', 'error', 'ended', 'unknown']);
const SOURCES = new Set(['hook', 'registry', 'transcript', 'gateway', 'app-server', 'screen']);
const str = (v, n = 200) => (typeof v === 'string' && v ? v.slice(0, n) : null);
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
/** Lines of a request's detail shown before "Show all". */
export const DETAIL_LINES = 15;

/** A request from the daemon, validated: { id, kind, tool, title, summary, detail, questions, choices, via, answer }, or null. */
export function requestFields(raw) {
  const r = raw && typeof raw === 'object' ? raw : null;
  if (!r || !str(r.id, 120) || (r.kind !== 'approval' && r.kind !== 'question')) return null;
  const questions = (Array.isArray(r.questions) ? r.questions : []).slice(0, 4).map((q) => ({
    question: str(q?.question, 600) ?? '', header: str(q?.header, 60), multiSelect: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 9).map((o, i) => ({ n: i + 1, label: str(o?.label, 200) ?? '', description: str(o?.description, 300) })).filter((o) => o.label),
  })).filter((q) => q.question);
  const choices = r.kind === 'approval'
    ? (Array.isArray(r.choices) && r.choices.length ? r.choices : [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }]).slice(0, 6).map((c) => ({ id: str(c?.id, 40), label: str(c?.label, 60) ?? str(c?.id, 40) })).filter((c) => c.id)
    : [];
  return {
    id: str(r.id, 120), kind: r.kind, tool: str(r.tool, 80), title: str(r.title, 120) ?? (r.kind === 'question' ? 'Question' : `${str(r.tool, 80) ?? 'Tool'} request`),
    summary: str(r.summary, 400) ?? '', detail: str(r.detail, 4000), questions, choices,
    via: ['hook', 'screen', 'gateway'].includes(r.via) ? r.via : 'hook', answer: ['hook', 'keys', 'gateway'].includes(r.answer) ? r.answer : 'hook',
    askedAt: time(r.askedAt),
  };
}

/** A row's activity, validated (an unknown state reads as unknown), or null when the daemon sent none. */
export function activityFields(raw) {
  const a = raw && typeof raw === 'object' ? raw : null;
  if (!a || typeof a.state !== 'string') return null;
  const tool = a.tool && typeof a.tool === 'object' && str(a.tool.name, 80) ? { name: str(a.tool.name, 80), summary: str(a.tool.summary, 200), startedAt: time(a.tool.startedAt) } : null;
  const request = requestFields(a.request);
  return {
    state: STATES.has(a.state) ? a.state : 'unknown', since: time(a.since), source: SOURCES.has(a.source) ? a.source : null,
    ...(a.turn && typeof a.turn === 'object' ? { turn: { startedAt: time(a.turn.startedAt), prompt: str(a.turn.prompt, 200) } } : {}),
    ...(tool ? { tool } : {}),
    ...(Number.isInteger(a.background) && a.background > 0 ? { background: a.background } : {}),
    ...(request ? { request } : {}),
    ...(a.error && typeof a.error === 'object' ? { error: { kind: str(a.error.kind, 40), text: str(a.error.text, 300) } } : {}),
    ...(a.hooks === true ? { hooks: true } : {}),
  };
}

/** Is the session working now: its activity says so, or (an older daemon) its lane. */
export const isWorking = (strip) => (strip?.activity ? strip.activity.state === 'working' : strip?.lane === 'work');

/** The request card a strip shows, or null: what the daemon holds for this session. */
export function requestPlan(strip) {
  const r = strip?.activity?.request ?? null;
  if (!r) return null;
  const lines = String(r.detail ?? '').split('\n');
  const detail = r.detail && r.detail.trim() !== r.summary.trim() ? r.detail : null;
  return { ...r, sessionId: strip.sessionId ?? strip.id, host: strip.host || 'local', detail, detailLines: detail ? lines.length : 0, folded: detail && lines.length > DETAIL_LINES ? lines.slice(0, DETAIL_LINES).join('\n') : null };
}

/**
 * The sessions.answer arguments for one choice: 'allow' | 'deny' (an approval, with an optional message), or { n } (an
 * option of a one-question request), { text } (type something else), { answers } (every question). Throws on a choice
 * the request does not offer.
 */
export function requestArgs(plan, choice, { message, actor = 'chrome' } = {}) {
  const base = { id: plan.sessionId, host: plan.host, request: plan.id, actor };
  if (plan.kind === 'approval') {
    if (!plan.choices.some((c) => c.id === choice)) throw new Error(`Not a choice of that request: ${choice}`);
    return { ...base, decision: choice, ...(message ? { message } : {}) };
  }
  if (choice?.answers && typeof choice.answers === 'object') return { ...base, answers: choice.answers };
  const q = plan.questions[0];
  if (!q) throw new Error('The request has no question.');
  if (typeof choice?.text === 'string') return { ...base, answers: { [q.question]: choice.text } };
  const o = q.options.find((x) => x.n === Number(choice?.n));
  if (!o) throw new Error('Not an option of that question.');
  return { ...base, answers: { [q.question]: o.label } };
}

/** Answer a request: `{ ok, refused, message }` for the card. A refusal (answered elsewhere) is an outcome, not an error. */
export async function answerRequest(client, plan, choice, opts = {}) {
  const res = await client.op('sessions.answer', requestArgs(plan, choice, opts));
  if (res?.ok === false || res?.refused) return { ok: false, refused: true, message: `Not answered: ${safeMessage(res?.reason) ?? 'it was answered elsewhere'}.` };
  const how = res?.via === 'hook' ? ' through the hook' : res?.via === 'keys' ? ' with keys' : res?.via === 'gateway' ? ' through its gateway' : '';
  if (plan.kind === 'approval') return { ok: true, refused: false, message: `${choice === 'deny' ? 'Denied' : 'Allowed'}${how}.` };
  const said = choice?.text ?? (choice?.answers ? Object.values(choice.answers).flat().join(', ') : plan.questions[0]?.options.find((o) => o.n === Number(choice?.n))?.label);
  return { ok: true, refused: false, message: `Answered${said ? `: ${said}` : ''}${how}.` };
}

/** What a sessions.message result says happened: [text, tone] ('ok' | 'queued' | 'warn' | 'refused'), as the web UI says it. */
export function receiptText(r) {
  if (!r) return ['Sent.', 'ok'];
  if (r.refused) return [`Not sent: ${safeMessage(r.reason) ?? (r.request ? 'it waits on a request, answer it first' : 'refused')}.`, 'refused'];
  if (r.queued && (r.mailbox || r.via === 'mailbox' || r.ok === false)) return ['Waiting in the mailbox until it is collected.', 'queued'];
  if (safeMessage(r.warning)) return [safeMessage(r.warning), 'warn'];
  if (r.waitingOn && typeof r.waitingOn === 'object') return [`Queued: it waits on ${r.waitingOn.kind === 'question' ? 'a question' : 'an approval'}, answered first.`, 'queued'];
  if (r.via === 'typed' || r.via === 'tmux paste') return ['Typed into the pane.', 'ok'];
  if (r.queuedBehindTurn || r.status === 'queued') return ['Queued: it runs after the current turn.', 'queued'];
  if (r.via === 'queue' || r.via === 'codex queue') return ['Queued for the thread.', 'queued'];
  return ['Sent.', 'ok'];
}

/**
 * Stop the session's running turn: sessions.interrupt; on a daemon without it, Escape into its tmux window (when the
 * strip carries one). `{ ok, message }`.
 */
export async function stopSession(client, target, strip, { actor = 'chrome' } = {}) {
  const host = target?.host || 'local';
  try {
    const res = await client.op('sessions.interrupt', { id: target.id, host, actor });
    if (res?.ok === false) return { ok: false, message: `Not stopped: ${safeMessage(res.reason ?? res.error) ?? 'refused'}.` };
    return { ok: true, message: res?.via === 'keys' ? 'Stopped (Escape into the pane).' : 'Stopped.' };
  } catch (e) {
    if (!/^unknown op sessions\.interrupt/.test(String(e?.message ?? '')) || !strip?.tmux) throw e;
    await client.op('tmux.keys', { target: strip.tmux, keys: ['Escape'], host, actor });
    return { ok: true, message: 'Stopped (Escape into the pane).' };
  }
}

/**
 * An `activity` event ({ host, id, activity }) applied to a normalized board: the strip of that session takes the
 * activity and the lane it means. Returns the strip it changed, or null. frontHost: the daemon's own name ("local" here).
 */
export function applyActivity(board, ev, frontHost = null) {
  const act = activityFields(ev?.activity);
  if (!board || !Array.isArray(board.strips) || !ev?.id || !act) return null;
  const host = !ev.host || ev.host === frontHost ? 'local' : ev.host;
  const s = board.strips.find((x) => (x.host || 'local') === host && (x.id === ev.id || x.tmux === ev.id));
  if (!s) return null;
  s.activity = act;
  s.lane = act.state === 'needs-you' ? 'wait' : act.state === 'working' ? 'work' : 'idle';
  if (act.state !== 'needs-you') for (const k of ['dialog', 'hash', 'keys', 'answer']) if (k !== 'answer' || s.answer !== 'approval') delete s[k];
  return s;
}
