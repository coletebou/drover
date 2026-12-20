// One session, one live state (docs/specs/2026-12-20-one-session.md): what every client shows for an agent's
// activity, the same way. Pure: the state a row is in (the daemon's `activity`, or what an older daemon's lane and
// status say), its glyph, the roll-up of a group, "done since you last looked", the one-line activity text, the request
// card (an approval or a question the agent waits on) and the sessions.answer arguments for each of its buttons, and
// what a send's receipt says. The web UI, the TUI and Drover Deck import it; the Swift clients mirror it
// (DroverKit). Tests: test/ui-activity-model.test.js.
import { answerModel } from './answer-model.js';

/** Every state, strongest first: the roll-up takes the first one any member is in. */
export const STATES = ['needs-you', 'error', 'done', 'working', 'idle', 'ended', 'unknown'];
const RANK = { 'needs-you': 6, error: 5, done: 4, working: 3, idle: 1, ended: 0, unknown: 0 };

/** Glyph per state, Unicode and ASCII (phones, mosh, the ansi theme): a different shape per state, never colour alone. */
export const GLYPHS = {
  unicode: { 'needs-you': '◉', error: '✗', done: '✓', working: '●', idle: '○', ended: '▪', unknown: '·' },
  ascii: { 'needs-you': '!', error: 'x', done: 'v', working: '*', idle: 'o', ended: '_', unknown: '.' },
};
/** Words per state, for screen readers, the phone header and the details panel. */
export const STATE_WORDS = { 'needs-you': 'needs you', error: 'error', done: 'done', working: 'working', idle: 'idle', ended: 'ended', unknown: 'unknown' };
/** The colour token per state (web CSS var suffix, TUI theme key, DroverKit). */
export const STATE_TOKEN = { 'needs-you': 'attention', error: 'error', done: 'info', working: 'working', idle: 'idle', ended: 'muted', unknown: 'muted' };

const ENDED = /^(exited|stopped|dead|done|completed|finished|failed|error|errored|crashed|killed|ended|cancelled|canceled|terminated)$/i;

/**
 * The state a session row or board strip is in. The daemon's activity.state when it sent one; else what an older
 * daemon's lane and status say (wait -> needs-you, work -> working).
 */
export function stateOf(x) {
  const a = x?.activity;
  if (a && typeof a.state === 'string' && a.state in RANK && a.state !== 'done') return a.state;
  if (x?.lane === 'wait' || x?.asked) return 'needs-you';
  if (x?.lane === 'work') return 'working';
  const st = String(x?.status ?? '');
  if (ENDED.test(st) || x?.live === false) return 'ended';
  if (x?.lane === 'idle') return 'idle';
  if (/busy|working|running|active|starting/i.test(st)) return 'working';
  if (/idle|ready|shell|waiting/i.test(st)) return 'idle';
  return 'unknown';
}

/** The strongest state of a group (a host, a project, a folded tree). An empty group is unknown. */
export function rollup(states) {
  let best = 'unknown', rank = -1;
  for (const s of states) if ((RANK[s] ?? 0) > rank) { best = s in RANK ? s : 'unknown'; rank = RANK[s] ?? 0; }
  return best;
}

/** The glyph for a state; ascii for narrow screens, mosh and the ansi theme. */
export const glyphOf = (state, { ascii = false } = {}) => (ascii ? GLYPHS.ascii : GLYPHS.unicode)[state] ?? (ascii ? '.' : '·');

/**
 * "Done": a session whose turn finished since the owner last looked, per client (herder's best idea). Feed it every
 * row as it arrives (observe) and tell it what the owner opened (seen); shown(key, state) is the state to display.
 * toJSON/fromJSON keep it across reloads (localStorage, the TUI's cache file).
 */
export class DoneTracker {
  constructor(saved = null) { this.prev = new Map(); this.done = new Set(Array.isArray(saved?.done) ? saved.done : []); }
  /** A row arrived in this state. focused: the owner is looking at it now (no done for what is on screen). */
  observe(key, state, { focused = false } = {}) {
    const before = this.prev.get(key);
    this.prev.set(key, state);
    if (state === 'working' || state === 'needs-you') this.done.delete(key);
    else if (before === 'working' && (state === 'idle' || state === 'ended') && !focused) this.done.add(key);
    return this.shown(key, state);
  }
  seen(key) { this.done.delete(key); }
  shown(key, state) { return state === 'idle' && this.done.has(key) ? 'done' : state; }
  get count() { return this.done.size; }
  toJSON() { return { done: [...this.done].slice(-500) }; }
}

/** 45s, 3m 05s, 2h 07m: how long, compact. */
export function elapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const msOf = (v) => (v == null ? NaN : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v));
const clip = (t, n) => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

/**
 * One line of what the agent is doing: "working · 1m 12s · Bash npm test", "asks to run Bash: rm -rf dist",
 * "asks: Which color?", "idle · 1 background job", "error: rate limited". '' when there is nothing to say.
 */
export function activityText(x, now = Date.now(), { width = 80 } = {}) {
  const a = x?.activity ?? null;
  const state = stateOf(x);
  const since = msOf(a?.turn?.startedAt ?? a?.since);
  const took = Number.isFinite(since) ? elapsed(now - since) : '';
  if (state === 'needs-you') {
    const r = a?.request;
    if (r?.kind === 'question') return clip(`asks: ${r.questions?.[0]?.question ?? r.summary ?? r.title ?? 'a question'}`, width);
    if (r) return clip(`asks to run ${r.tool ?? 'a tool'}${r.summary ? `: ${r.summary}` : ''}`, width);
    return clip(x?.ask?.text ?? x?.question ?? 'needs you', width);
  }
  if (state === 'working') {
    const t = a?.tool;
    return clip(['working', took, t ? `${t.name}${t.summary ? ` ${t.summary}` : ''}` : ''].filter(Boolean).join(' · '), width);
  }
  if (state === 'error') return clip(`error: ${a?.error?.text ?? a?.error?.kind ?? 'the last turn failed'}`, width);
  if (state === 'idle' && a?.background > 0) return clip(`idle · ${a.background} background ${a.background === 1 ? 'job' : 'jobs'}`, width);
  return '';
}

// ---------------------------------------------------------------- the request card

/**
 * The card for what a session waits on, or null. A request the daemon holds (activity.request: an approval or a
 * question, answered by its id) is mode 'request'; anything else falls back to answerModel (a screen dialog
 * answered with keys, a Grok bot's approval, a question answered in text).
 * { mode: 'request', id, kind, tool, title, summary, detail, questions, choices, via, answer, host, sessionId, askedAt }
 */
export function requestModel(x) {
  const r = x?.activity?.request ?? x?.request ?? null;
  if (r?.id && (r.kind === 'approval' || r.kind === 'question')) {
    const questions = (Array.isArray(r.questions) ? r.questions : []).map((q) => ({
      question: String(q?.question ?? ''), header: q?.header ?? null, multiSelect: Boolean(q?.multiSelect),
      options: (Array.isArray(q?.options) ? q.options : []).map((o, i) => ({ n: i + 1, label: String(o?.label ?? ''), description: o?.description ?? null })),
    }));
    const choices = r.kind === 'approval'
      ? (Array.isArray(r.choices) && r.choices.length ? r.choices : [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }]).map((c) => ({ id: String(c.id), label: String(c.label ?? c.id) }))
      : [];
    return {
      mode: 'request', id: String(r.id), kind: r.kind, tool: r.tool ?? null, title: r.title ?? (r.kind === 'question' ? 'Question' : `${r.tool ?? 'Tool'} request`),
      summary: r.summary ?? '', detail: r.detail ?? null, questions, choices, via: r.via ?? 'hook', answer: r.answer ?? 'hook',
      host: x?.host ?? 'local', sessionId: x?.sessionId ?? x?.id ?? null, askedAt: r.askedAt ?? null,
    };
  }
  return answerModel(x);
}

/**
 * The sessions.answer arguments for one choice on a request card. choice: 'allow' | 'deny' (an approval), or
 * { answers: { [question]: label | label[] } }, or { n } (option n of a one-question request), or { text } (type
 * something else). Throws on a choice the card does not offer.
 */
export function requestAnswer(m, choice, { message } = {}) {
  if (m?.mode !== 'request') throw new Error('not a request card');
  const base = { id: m.sessionId, request: m.id };
  if (m.kind === 'approval') {
    const c = typeof choice === 'string' ? choice : choice?.decision;
    if (!m.choices.some((x) => x.id === c)) throw new Error(`not a choice of that request: ${c}`);
    return { ...base, decision: c, ...(message ? { message } : {}) };
  }
  if (choice?.answers && typeof choice.answers === 'object') return { ...base, answers: choice.answers };
  const q = m.questions[0];
  if (!q) throw new Error('the request has no question');
  if (typeof choice?.text === 'string') return { ...base, answers: { [q.question]: choice.text } };
  const n = Number(choice?.n ?? choice);
  const o = q.options.find((x) => x.n === n);
  if (!o) throw new Error(`not an option of that question: ${choice?.n ?? choice}`);
  return { ...base, answers: { [q.question]: o.label } };
}

/** What a key does on a request card (the TUI, the watch): y/Enter allow, n/Escape deny, a digit picks an option. */
export function requestKey(m, key) {
  if (m?.mode !== 'request') return null;
  if (m.kind === 'approval') {
    if (key === 'y' || key === 'Enter') return m.choices.some((c) => c.id === 'allow') ? 'allow' : null;
    if (key === 'n' || key === 'Escape') return m.choices.some((c) => c.id === 'deny') ? 'deny' : null;
    return null;
  }
  if (/^[1-9]$/.test(key) && m.questions.length === 1 && m.questions[0].options.some((o) => o.n === Number(key))) return { n: Number(key) };
  return null;
}

/** Answer a request card. call(op, args, { host }) -> the daemon's result ({ ok, via } or a refusal). */
export function pressRequest(call, m, choice, opts) {
  return call('sessions.answer', requestAnswer(m, choice, opts), { host: m.host });
}

// ---------------------------------------------------------------- send receipts

/**
 * What a sessions.message result says happened, for the sent turn and a toast: [text, kind]. kind: 'ok', 'queued',
 * 'warn' or 'refused'. Older daemons send no via: then it says "sent".
 */
export function receiptText(r) {
  if (!r) return ['sent', 'ok'];
  if (r.refused) return [r.reason ?? (r.request ? 'the session is waiting on a request: answer it first' : 'refused'), 'refused'];
  if (r.queued && (r.mailbox || r.via === 'mailbox')) return [`waiting in ${r.host ? `${r.host}'s` : 'the'} mailbox until it is collected`, 'queued'];
  if (r.warning) return [r.warning, 'warn'];
  if (r.via === 'typed' || r.via === 'tmux paste') return ['typed into the pane', 'ok'];
  if (r.queuedBehindTurn || r.status === 'queued') return ['queued: it runs after the current turn', 'queued'];
  if (r.via === 'queue' || r.via === 'codex queue') return ['queued for the thread', 'queued'];
  if (r.pending) return ['sent, the reply streams', 'ok'];
  return ['sent', 'ok'];
}
