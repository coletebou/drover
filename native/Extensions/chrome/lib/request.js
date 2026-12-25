// A request a session's hook holds (native/CONTRACT.md "Agents", docs/specs/2026-12-20-one-agent.md "Answers by
// request id"): an approval or a question its Claude Code hook handed to the daemon, answered by the request's id with
// agents.answer, never with keys. The side panel draws it as a request card (ui/request.js); the popup, which reads
// native.summary (only the request's id and one line), sends it to the side panel. A mirror of the web UI's
// answer-model.js requestModel and requestAnswer (this extension cannot import from web/). Pure: no chrome.*, no DOM.
import { safeMessage } from './api.js';

const str = (v, n = 200) => (typeof v === 'string' && v ? v.slice(0, n) : null);
const time = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
/** Lines of a request's detail shown before "Show all". */
export const DETAIL_LINES = 15;

/**
 * A request from the daemon, validated: { id, kind, tool, title, summary, detail, questions, choices, answer, from,
 * askedAt }, or null. native.board carries it whole; native.summary carries { id, kind, tool, summary } only.
 */
export function requestFields(raw) {
  const r = raw && typeof raw === 'object' ? raw : null;
  if (!r || !str(r.id, 120) || (r.kind !== 'approval' && r.kind !== 'question')) return null;
  const questions = r.kind === 'question' ? (Array.isArray(r.questions) ? r.questions : []).slice(0, 8).map((q) => ({
    question: str(q?.question, 600) ?? '', header: str(q?.header, 60), multiSelect: q?.multiSelect === true,
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 9).map((o, i) => ({ n: i + 1, label: str(o?.label, 200) ?? '', description: str(o?.description, 300) })).filter((o) => o.label),
  })).filter((q) => q.question) : [];
  return {
    id: str(r.id, 120), kind: r.kind, tool: str(r.tool, 80), title: str(r.title, 120) ?? (r.kind === 'question' ? 'Question' : `Use ${str(r.tool, 80) ?? 'a tool'}`),
    summary: str(r.summary, 400) ?? '', detail: str(r.detail, 4000), questions,
    choices: r.kind === 'approval' ? [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] : [],
    answer: r.answer === 'keys' ? 'keys' : 'hook', from: str(r.from, 80), askedAt: time(r.askedAt),
  };
}

/** The request card a strip shows, or null: the request whole, with where to answer it. */
export function requestPlan(strip) {
  const r = strip?.request ?? null;
  if (!r) return null;
  const detail = r.detail && r.detail.trim() !== r.summary.trim() ? r.detail : null;
  const lines = String(detail ?? '').split('\n');
  return { ...r, sessionId: strip.sessionId ?? strip.id, host: strip.host || 'local', detail, detailLines: detail ? lines.length : 0, folded: detail && lines.length > DETAIL_LINES ? lines.slice(0, DETAIL_LINES).join('\n') : null };
}

/**
 * The agents.answer arguments for one choice: 'allow' or 'deny' (an approval, with an optional message; deny also
 * dismisses a question), { n } (an option of a one-question request), { text } (the owner's own words), { answers }.
 * Throws on a choice the request does not offer.
 */
export function requestArgs(plan, choice, { message, actor = 'chrome' } = {}) {
  const base = { id: plan.sessionId, host: plan.host, request: plan.id, actor };
  const note = typeof message === 'string' && message.trim() ? { message: message.trim() } : {};
  if (choice === 'deny') return { ...base, decision: 'deny', ...note };
  if (plan.kind === 'approval') {
    if (choice !== 'allow') throw new Error(`Not a choice of that request: ${typeof choice === 'string' ? choice : JSON.stringify(choice)}`);
    return { ...base, decision: 'allow' };
  }
  if (choice?.answers && typeof choice.answers === 'object') return { ...base, answers: choice.answers };
  const q = plan.questions[0];
  if (!q || plan.questions.length !== 1) throw new Error('That question asks several things: answer it in the session.');
  if (typeof choice?.text === 'string') {
    if (!choice.text.trim()) throw new Error('Write an answer first.');
    return { ...base, answers: { [q.question]: choice.text.trim() } };
  }
  const o = q.options.find((x) => x.n === Number(choice?.n));
  if (!o) throw new Error('Not an option of that question.');
  return { ...base, answers: { [q.question]: q.multiSelect ? [o.label] : o.label } };
}

/**
 * Answer a request by its id: agents.answer, sessions.answer on a daemon from before it. `{ ok, refused, message }`
 * for the card. A refusal (answered in the pane, gone, held by the owner's delegate) is an outcome, not an error.
 */
export async function answerRequest(client, plan, choice, opts = {}) {
  const args = requestArgs(plan, choice, opts);
  let res;
  try { res = await client.op('agents.answer', args); }
  catch (e) {
    if (!String(e?.message ?? '').startsWith('unknown op agents.answer')) throw e;
    res = await client.op('sessions.answer', args);
  }
  if (!res || res.ok === false || res.refused) return { ok: false, refused: true, message: `Not answered: ${safeMessage(res?.reason)?.replace(/[\s.]+$/, '') ?? 'it was answered elsewhere'}.` };
  const how = res.via === 'keys' ? ' (typed into its dialog)' : '';
  if (choice === 'deny') return { ok: true, refused: false, message: `${plan.kind === 'question' ? 'Dismissed' : 'Denied'}${how}.` };
  if (plan.kind === 'approval') return { ok: true, refused: false, message: `Allowed${how}.` };
  const said = choice?.text ?? (choice?.answers ? Object.values(choice.answers).flat().join(', ') : plan.questions[0]?.options.find((o) => o.n === Number(choice?.n))?.label);
  return { ok: true, refused: false, message: `Answered${said ? `: ${said}` : ''}${how}.` };
}
