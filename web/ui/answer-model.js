// Answering a dialog from the browser: what the card shows and which key each button presses (pure; tested in
// test/ui-answer-model.test.js), and the press itself. A strip from native.board carries dialog, hash, keys and
// answer; a strip built here from fleet.summary (an older daemon) has dialog and hash, and the keys are derived
// the way the daemon derives them. A press goes through agents.answer with the screen hash the card showed;
// an older daemon gets sessions.answer, and one older still tmux.answer on the strip's window. A refusal is an answer, not an
// error: it says why, and carries the screen as it is now. A Grok bot's approval request (answer "approval") is not on
// a screen: its card has one button per option, answered by the request's id (approvalModel, pressApproval). A
// request a Claude Code session's hook holds (the strip's request, core/requests.js) is a request card: Allow and Deny,
// or the question's options, answered by its id through agents.answer (requestModel, pressRequest), never with keys.

export const ANSWER_KEYS = ['Enter', 'Escape', 'Up', 'Down', 'Tab', 'Space', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
const KEY_SET = new Set(ANSWER_KEYS);
const KEY_LABEL = { Enter: 'Enter', Escape: 'Esc', Up: '↑', Down: '↓', Tab: 'Tab', Space: 'Space (tick)', y: 'y', n: 'n' };
const YN = /\(y\/n\)|\[Y\/n\]|\[y\/N\]/i;
// A multi-select question draws a box per option (core/native.js answerFields): Space ticks the highlighted one.
const MULTI_SELECT = /^\s*(?:\[[ xX✓✔]?\]|[☐☑☒◯◉●○])/;

// core/tmux.js withoutSidePane, the same text (test/ui-answer-model.test.js compares the two): a screen without the
// pane Claude Code's fullscreen layout docks on its right, whose lines would otherwise end an option's label, read
// as options themselves, and move the hash each time the pane redraws.
const SIDE_RULE = '│';
const SIDE_MIN_ROWS = 12;    // a docked pane stands on most of the screen; a table's border on a few rows is not one
const SIDE_MIN_WIDTH = 16;   // columns the pane holds, right of its rule
const SIDE_DRIFT = 8;        // a wide or zero-width character on a row moves the rule a column or two in the text

/**
 * A screen without the pane docked on its right: each row the pane stands on is cut at the pane's rule. A screen with
 * no such pane comes back as it is. Only rows that hold the rule are cut, so a misread (a tall table whose border
 * stands in one column) costs those rows the cells right of that border and nothing else. Linear in the text.
 */
export function withoutSidePane(text) {
  const s = String(text ?? '');
  if (!s.includes(SIDE_RULE)) return s;
  const lines = s.split('\n');
  if (lines.length < SIDE_MIN_ROWS) return s;
  let width = 0;
  for (const l of lines) if (l.length > width) width = l.length;
  // The pane takes the right of the screen (45% of it at most), and holds some columns of its own.
  const from = Math.ceil(width / 2), to = width - 1 - SIDE_MIN_WIDTH;
  if (to < from) return s;
  // The column the rule stands in on the most rows, and how long those rows are.
  const rows = new Map();
  for (const l of lines) for (let i = l.indexOf(SIDE_RULE, from); i >= 0 && i <= to; i = l.indexOf(SIDE_RULE, i + 1)) rows.set(i, (rows.get(i) ?? 0) + 1);
  let col = -1, most = 0;
  for (const [i, n] of rows) if (n > most) { col = i; most = n; }
  if (most < SIDE_MIN_ROWS / 2) return s;
  const lengths = new Map();
  for (const l of lines) if (l[col] === SIDE_RULE) lengths.set(l.length, (lengths.get(l.length) ?? 0) + 1);
  let full = 0, fullRows = 0;
  for (const [len, n] of lengths) if (n > fullRows) { full = len; fullRows = n; }
  // Where the rule is on each row: at that column; as far from the row's end as on the other rows (wide characters
  // left of it, a full-width row from capture-pane -J); or the nearest one within a few columns. -1: not on this row.
  const at = lines.map((l) => {
    if (l[col] === SIDE_RULE) return col;
    const fromEnd = l.length - (full - col);
    if (fromEnd >= 0 && l[fromEnd] === SIDE_RULE) return fromEnd;
    let best = -1;
    for (let i = l.indexOf(SIDE_RULE, Math.max(0, col - SIDE_DRIFT)); i >= 0 && i <= col + SIDE_DRIFT; i = l.indexOf(SIDE_RULE, i + 1)) if (best < 0 || Math.abs(i - col) < Math.abs(best - col)) best = i;
    return best;
  });
  // A pane stands on a run of rows; a rule in that column on a row here and there is something else.
  let longest = 0;
  for (let i = 0, run = 0; i < at.length; i++) { run = at[i] >= 0 ? run + 1 : 0; if (run > longest) longest = run; }
  if (longest < SIDE_MIN_ROWS) return s;
  return lines.map((l, i) => (at[i] >= 0 ? l.slice(0, at[i]) : l)).join('\n');
}

/**
 * The keys a dialog takes, in display order: its option digits, y/n only when the screen offers them, Space when its
 * options are boxes to tick, Enter, Esc.
 */
export function deriveKeys({ options = [], held = false, screenText = '' } = {}) {
  if (held) return ['Enter', 'Escape'];
  const keys = options.map((o) => String(o.n)).filter((k) => /^[1-9]$/.test(k));
  const tail = withoutSidePane(screenText).split('\n').slice(-40).join('\n');
  if (YN.test(tail) || /\(y\)/i.test(tail)) keys.push('y');
  if (YN.test(tail) || /\(n\)/i.test(tail)) keys.push('n');
  if (options.some((o) => MULTI_SELECT.test(String(o?.label ?? '')))) keys.push('Space');
  return [...new Set([...keys, 'Enter', 'Escape'])];
}

/**
 * The card for a Grok bot's approval request (a strip's approval, core/native.js approvalFields), or null:
 * { mode: 'approval', id, bot, kind, question, details, expiresAt, more, host, buttons: [{ n, label, kind: 'option' }] }.
 */
export function approvalModel(s) {
  const a = s?.approval;
  if (!a?.id || !Array.isArray(a.options) || a.options.length < 2) return null;
  const buttons = a.options.filter((o) => Number.isInteger(Number(o?.n))).map((o) => ({ n: Number(o.n), label: String(o.label ?? ''), kind: 'option' }));
  // complete: the strip carries the whole request (native.board does; a strip built here from a session holds it whole).
  return { mode: 'approval', id: String(a.id), bot: s.name ?? a.bot ?? null, kind: a.kind ?? 'other', question: a.question ?? '', details: a.details ?? null, expiresAt: a.expiresAt ?? null, more: Number(s.moreApprovals) || 0, host: s.host ?? 'local', complete: a.complete !== false, buttons };
}

/**
 * Whether a compact surface (a board strip, the waiting window, a notification) that shows only the question may
 * answer the request in one tap: when the question is all there is to read. A request with details, or one this
 * surface does not hold whole, is answered on the card that shows all of it (the drawer).
 */
export const ONE_TAP_QUESTION_MAX = 120;   // what a strip or a notification shows unclipped, as the notifier's rule
export const oneTap = (m) => m?.mode === 'approval' && m.complete && !m.details && String(m.question ?? '').length <= ONE_TAP_QUESTION_MAX;

/** How long an approval request still stands, in words ("40 min", "5 h", "2 days"), or null once it has expired. */
export function standsFor(expiresAt, now = Date.now()) {
  const left = Date.parse(expiresAt ?? '') - now;
  if (!Number.isFinite(left) || left <= 0) return null;
  return left < 90 * 60_000 ? `${Math.max(1, Math.round(left / 60_000))} min` : left < 48 * 3600_000 ? `${Math.round(left / 3600_000)} h` : `${Math.round(left / 86_400_000)} days`;
}

/**
 * What answering a request did, for a toast: [text, kind]. The option picked; what Drover did for it (a post sent or
 * not: outcome); whether the bot was told (delivery).
 */
export function approvalToast(who, r) {
  const done = !r?.outcome ? '' : r.outcome.ok === true ? `, ${r.outcome.done ?? 'done'}`
    : r.outcome.unknown ? `, but Drover cannot tell whether it went out: ${r.outcome.error ?? 'it did not finish'}` : `, but Drover could not do it: ${r.outcome.error ?? 'failed'}`;
  const told = r?.delivery?.ok === false ? ` (${who ?? 'the bot'} was not reached: ${r.delivery.error ?? 'failed'})` : '';
  return [`${who ?? 'The bot'}: ${r?.decision?.label ?? 'answered'}${done}${told}`, (r?.outcome && r.outcome.ok !== true) || r?.delivery?.ok === false ? 'error' : 'ok'];
}

/** Answer the approval request a card shows with option n. answer(id, n, { host }) -> the daemon's result. */
export async function pressApproval(answer, m, n) {
  if (m?.mode !== 'approval' || !m.buttons.some((b) => b.n === n)) throw new Error(`not an option of that request: ${n}`);
  return answer(m.id, n, { host: m.host });
}

// ---------------------------------------------------------------- a request its hook holds

/**
 * The card for a request a session's hook holds (a strip's or an agent row's request, native.board requestFields), or
 * null when it carries none: { mode: 'request', id (the request), agent (the agent's id for agents.answer), kind
 * (approval | question), tool, title, summary, detail, questions: [{ question, header, multiSelect, options: [{ n,
 * label, description }] }], choices: [{ id, label }], answer (hook | keys), from, askedAt, host }.
 */
export function requestModel(s) {
  const r = s?.request;
  if (!r || typeof r.id !== 'string' || !r.id || (r.kind !== 'approval' && r.kind !== 'question')) return null;
  const questions = r.kind === 'question' ? (Array.isArray(r.questions) ? r.questions : []).map((q) => ({
    question: String(q?.question ?? ''), header: q?.header ?? null, multiSelect: Boolean(q?.multiSelect),
    options: (Array.isArray(q?.options) ? q.options : []).slice(0, 9).map((o, i) => ({ n: i + 1, label: String(o?.label ?? ''), description: o?.description ?? null })),
  })).filter((q) => q.question) : [];
  // An older shape names no questions: its dialog's own options stand in for the one question.
  if (r.kind === 'question' && !questions.length && (r.dialog?.question || s.dialog?.question)) {
    const d = r.dialog ?? s.dialog;
    questions.push({ question: String(d.question), header: null, multiSelect: false, options: (d.options ?? []).slice(0, 9).map((o, i) => ({ n: Number(o.n) || i + 1, label: String(o.label ?? ''), description: null })) });
  }
  const choices = r.kind === 'approval' ? (Array.isArray(r.choices) && r.choices.length ? r.choices : [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }]).filter((c) => c?.id === 'allow' || c?.id === 'deny').map((c) => ({ id: c.id, label: String(c.label ?? c.id) })) : [];
  return {
    mode: 'request', id: r.id, agent: s.sessionId ?? s.id ?? null, kind: r.kind, tool: r.tool ?? null,
    title: r.title ?? (r.kind === 'question' ? 'Question' : `Use ${r.tool ?? 'a tool'}`), summary: r.summary ?? '', detail: r.detail ?? null,
    questions, choices, answer: r.answer === 'keys' ? 'keys' : 'hook', from: r.from ?? null, askedAt: r.askedAt ?? null, host: s.host ?? 'local',
  };
}

/**
 * The agents.answer arguments for one choice on a request card: 'allow' or 'deny' (an approval; deny also cancels a
 * question), { n } (option n of a one-question request), { text } (the owner's own words for a one-question request),
 * or { answers: { [question]: label | label[] } }. message: what a deny tells the agent. Throws on a choice the card
 * does not offer.
 */
export function requestAnswer(m, choice, { message } = {}) {
  if (m?.mode !== 'request') throw new Error('not a request card');
  const base = { id: m.agent, request: m.id };
  const note = typeof message === 'string' && message.trim() ? { message: message.trim() } : {};
  if (choice === 'deny') return { ...base, decision: 'deny', ...note };
  if (m.kind === 'approval') {
    if (choice !== 'allow' || !m.choices.some((c) => c.id === 'allow')) throw new Error(`not a choice of that request: ${typeof choice === 'string' ? choice : JSON.stringify(choice)}`);
    return { ...base, decision: 'allow' };
  }
  if (choice?.answers && typeof choice.answers === 'object') return { ...base, answers: choice.answers };
  const q = m.questions[0];
  if (!q || m.questions.length !== 1) throw new Error('that question asks several things: answer each, then submit');
  if (typeof choice?.text === 'string') {
    if (!choice.text.trim()) throw new Error('write an answer first');
    return { ...base, answers: { [q.question]: choice.text.trim() } };
  }
  const o = q.options.find((x) => x.n === Number(choice?.n ?? choice));
  if (!o) throw new Error(`not an option of that question: ${choice?.n ?? choice}`);
  return { ...base, answers: { [q.question]: q.multiSelect ? [o.label] : o.label } };
}

/** Lines and characters of an approval's detail a compact surface (a board strip, the waiting window) shows whole. */
export const ONE_TAP_DETAIL_LINES = 6;
export const ONE_TAP_DETAIL_MAX = 400;
/**
 * Whether a compact surface may answer a request in one tap: an approval whose whole detail (the command, the path)
 * it can show (at most ONE_TAP_DETAIL_LINES lines), or one question with options to pick and nothing to tick. Any
 * other request is answered on the card that shows all of it (the drawer).
 */
export function requestOneTap(m) {
  if (m?.mode !== 'request') return false;
  if (m.kind === 'approval') {
    const d = String(m.detail ?? m.summary ?? '');
    return m.choices.some((c) => c.id === 'allow') && d.length <= ONE_TAP_DETAIL_MAX && d.split('\n').length <= ONE_TAP_DETAIL_LINES;
  }
  const q = m.questions[0];
  return m.questions.length === 1 && !q.multiSelect && q.options.length > 0 && String(q.question).length <= ONE_TAP_QUESTION_MAX * 2;
}
/** What a compact surface shows of a request: an approval's detail (else its summary), a question's words. */
export const requestText = (m) => (m?.kind === 'question' ? m.questions[0]?.question ?? m.summary : m?.detail ?? m?.summary ?? '');

/** What a key does on a request card (the TUI): y or Enter allows, n or Escape denies, a digit picks an option. */
export function requestKey(m, key) {
  if (m?.mode !== 'request') return null;
  if (m.kind === 'approval') {
    if (key === 'y' || key === 'Enter' || key === '1') return 'allow';
    if (key === 'n' || key === 'Escape' || key === '2') return 'deny';
    return null;
  }
  if (key === 'Escape') return 'deny';
  if (/^[1-9]$/.test(key) && m.questions.length === 1 && !m.questions[0].multiSelect && m.questions[0].options.some((o) => o.n === Number(key))) return { n: Number(key) };
  return null;
}

/**
 * Answer a request card. call(op, args, { host }) -> the daemon's result: { ok: true, via: 'hook' | 'keys' } or a
 * refusal { ok: false, refused: true, reason } (the delegate holds it, it was answered in the pane, it is gone). A
 * daemon from before agents.answer gets sessions.answer, which takes the same fields.
 */
export async function pressRequest(call, m, choice, opts) {
  const args = requestAnswer(m, choice, opts);
  try { return await call('agents.answer', args, { host: m.host }); }
  catch (e) { if (!isUnknownOp(e)) throw e; }
  return call('sessions.answer', args, { host: m.host });
}

/** What answering a request did, for a toast: [text, kind]. */
export function requestToast(m, choice, r) {
  const how = r?.via === 'keys' ? ' (typed into its dialog)' : '';
  if (choice === 'deny') return [`${m?.kind === 'question' ? 'Dismissed the question' : `Denied ${m?.tool ?? 'it'}`}${how}`, 'ok'];
  if (m?.kind === 'approval') return [`Allowed ${m.tool ?? 'it'}${how}`, 'ok'];
  const picked = choice?.text ?? (choice?.answers ? Object.values(choice.answers).flat().join(', ') : m?.questions?.[0]?.options?.find((o) => o.n === Number(choice?.n ?? choice))?.label);
  return [`Answered${picked ? `: ${picked}` : ''}${how}`, 'ok'];
}

/**
 * The answer card for a strip (or a screen read), or null when nothing on screen asks for a key.
 * { mode: 'keys', question, held, heldFrom, options, buttons: [{ key, label, kind, selected?, n? }], hash, id, target, host }
 * { mode: 'reply', question } when the agent asked in text (answer: "reply"): the composer answers it.
 * { mode: 'approval', ... } for a Grok bot's approval request (approvalModel).
 * { mode: 'request', ... } for a request a session's hook holds (requestModel): answered by its id, not with keys.
 */
export function answerModel(s) {
  if (!s) return null;
  if (s.answer === 'approval' || s.approval) return approvalModel(s);
  const req = requestModel(s);
  if (req) return req;
  // The strip's tail ends with the pane's last line: the idle prompt there means the dialog it names was answered.
  if (Array.isArray(s.tail) && s.tail.length && promptAtBottom(s.tail) && s.answer !== 'reply') return null;
  const dialog = s.dialog ?? null;
  const askText = s.ask?.text ?? s.question ?? null;
  if (s.answer === 'reply') return askText || dialog?.question ? { mode: 'reply', question: dialog?.question ?? askText } : null;
  const keysIn = Array.isArray(s.keys) ? s.keys.filter((k) => KEY_SET.has(k)) : null;
  const onScreen = s.screen === 'dialog' || s.held || (keysIn?.length ?? 0) > 0 || s.answer === 'keys';
  if (!onScreen) return null;
  const options = (dialog?.options ?? s.ask?.options ?? []).filter((o) => Number.isInteger(Number(o?.n)) && o.n >= 1 && o.n <= 9).map((o) => ({ n: Number(o.n), label: String(o.label ?? ''), selected: Boolean(o.selected) })).slice(0, 9);
  const held = Boolean(s.held);
  const keys = keysIn?.length ? keysIn : deriveKeys({ options, held });
  const selected = options.find((o) => o.selected) ?? null;
  const buttons = keys.map((k) => {
    const o = /^[1-9]$/.test(k) ? options.find((x) => String(x.n) === k) : null;
    if (o) return { key: k, label: `${o.n}. ${o.label}`, kind: 'option', n: o.n, selected: o.selected };
    if (/^[1-9]$/.test(k)) return { key: k, label: k, kind: 'option', n: Number(k), selected: false };
    if (k === 'Enter') return { key: k, label: held ? 'Deliver' : 'Enter', hint: held ? 'Enter' : selected ? `picks ${selected.n}` : null, kind: 'confirm' };
    if (k === 'Escape') return { key: k, label: held ? 'Drop' : 'Esc', hint: held ? 'Esc' : null, kind: 'cancel' };
    return { key: k, label: KEY_LABEL[k] ?? k, kind: /^[yn]$/.test(k) ? 'letter' : 'nav' };
  });
  const question = held ? `Held message from another session${s.heldFrom ? ` (${s.heldFrom})` : ''}: deliver or drop it` : dialog?.question ?? askText ?? 'A dialog is open';
  // A prompt the session reports itself (a Hermes approval) is not drawn in its pane: no pane to read before a press, and no tmux.answer fallback.
  return { mode: 'keys', question, held, heldFrom: s.heldFrom ?? null, options, buttons, hash: s.hash ?? null, id: s.kind === 'window' ? (s.tmux ?? s.id) : s.id, target: s.reported ? null : s.tmux ?? null, host: s.host ?? 'local' };
}

/** What a press did, in a few words, for a toast. */
export function pressedLabel(m, key) {
  const b = m?.buttons?.find((x) => x.key === key);
  if (key === 'Enter') return m?.held ? 'delivered' : 'pressed Enter';
  if (key === 'Escape') return m?.held ? 'dropped' : 'cancelled';
  return b?.kind === 'option' ? `picked ${b.label}` : `pressed ${b?.label ?? key}`;
}

export const isUnknownOp = (e) => /unknown op/i.test(String(e?.message ?? e ?? ''));

/**
 * Press one key on the dialog the model describes. call(op, args, { host }) -> result. Returns the daemon's answer:
 * { ok: true, ... } or { ok: false, refused: true, reason, hash, dialog? }. verify (a press from a board strip, whose
 * dialog this page has not read itself) reads the pane first and sends nothing when its bottom is the idle prompt:
 * the daemon reads a dialog left in the scrollback as one still on screen and would take the key for it.
 */
export async function pressKey(call, m, key, { verify = false } = {}) {
  if (!KEY_SET.has(key)) throw new Error(`not a key a dialog takes: ${key}`);
  if (verify && m.target) {
    const cap = await call('tmux.capture', { target: m.target, lines: 60 }, { host: m.host }).catch(() => null);
    if (cap?.text != null && !readScreen(cap.text)) return { ok: false, refused: true, local: true, reason: 'no dialog is on screen any more (the pane shows the prompt)' };
  }
  const expect = m.hash ? { expect: m.hash } : {};
  // One op for every agent, whether it is known as a session or only as a window (agents.answer); a daemon from before
  // it has sessions.answer, and one older still only tmux.answer on the window.
  try { return await call('agents.answer', { id: m.id, key, ...expect }, { host: m.host }); }
  catch (e) { if (!isUnknownOp(e)) throw e; }
  try { return await call('sessions.answer', { id: m.id, key, ...expect }, { host: m.host }); }
  catch (e) {
    if (!isUnknownOp(e) || !m.target) throw e;
    return call('tmux.answer', { target: m.target, key, ...expect }, { host: m.host });
  }
}

/** Tell the page a press went through (the board marks that dialog Sent until its screen moves on). */
export function announceAnswered(m, key) {
  globalThis.document?.dispatchEvent(new CustomEvent('drover:answered', { detail: { host: m.host ?? 'local', id: m.id ?? null, target: m.target ?? null, hash: m.hash ?? null, key } }));
}

/**
 * After a refusal: the card for the dialog the daemon read then (its hash and its options together), null when no
 * dialog is left, or the old card marked stale (no buttons) when the refusal did not say what is on screen now:
 * a new hash without the dialog it belongs to would let a press land on a dialog the card does not show. What the
 * new screen is comes from the refusal, never from the old card: a held message that gave way to a permission
 * prompt is a permission prompt (the screen the refusal quotes says which; without a quote the screen is the same).
 */
export function afterRefusal(m, r) {
  if (!r?.refused) return m;
  if (!r.dialog?.question && !r.dialog?.options?.length) return /no dialog/i.test(r.reason ?? '') ? null : { ...m, stale: true, reason: r.reason ?? 'refused' };
  const shot = typeof r.preview === 'string' ? readScreen(r.preview) : undefined;
  const held = shot === undefined ? m.held : Boolean(shot?.held);
  const heldFrom = held ? (shot?.heldFrom ?? m.heldFrom) : null;
  const options = r.dialog.options ?? [];
  const next = answerModel({ screen: 'dialog', held, heldFrom, dialog: r.dialog, hash: r.hash ?? null, keys: deriveKeys({ options, held, screenText: r.preview ?? '' }), kind: 'session', id: m.id, tmux: m.target, host: m.host });
  return next ? { ...next, id: m.id, target: m.target, reason: r.reason ?? 'refused' } : null;
}

// ---------------------------------------------------------------- reading a screen (the Screen tab)
// The same reading core/tmux.js does (classifyScreen, heldMessage, dialogSummary, screenHash), so the Screen tab can
// answer a dialog the moment it shows, before the board has seen it. The daemon checks the hash: a reading that
// drifts from the daemon's only makes a press refused, never sent to another dialog. Its patterns take the daemon's
// linear forms too: a long blank run or a run of line breaks in a capture froze the page for seconds.
const OPTION_LIST = /^[^\S\n\r\u2028\u2029]*(?:[❯>›]\s*)?\d\.\s+\S/m;
const DIALOG_PATTERNS = [/Do you want to (proceed|allow|run|make this edit|create|continue)/i, /Run a dynamic workflow\?/i, /Allow .{1,80} to (run|read|write|edit)/i, /\(y\/n\)/i, /\[Y\/n\]/, /\[y\/N\]/, /Enter to confirm/i, /Select an option/i, /Press Enter to continue/i, /Would you like to/i,
  // AskUserQuestion with several questions ends on a review screen: "Review your answers", then 1. Submit answers.
  /Ready to submit your answers\?/i, /Review your answers/i];
// Dialogs whose options are not numbered, known by their own words and their footer (core/tmux.js UNNUMBERED_DIALOGS).
const UNNUMBERED_DIALOGS = [/Allow external CLAUDE\.md file imports\?/i];
const unnumberedDialog = (tail) => UNNUMBERED_DIALOGS.some((re) => re.test(tail)) && /Enter to confirm/i.test(tail);

// Claude Code's idle prompt footer (core/tmux.js CLAUDE_IDLE). A dialog takes the bottom of its pane, its own footer
// last ("Esc to cancel", "Enter to select"); a pane whose last line is the prompt's footer shows no dialog, whatever
// the lines above hold: tmux keeps answered dialogs in the scrollback a capture reads.
const IDLE_FOOTER = /\? for shortcuts|bypass permissions on|accept edits on|plan mode on|auto mode on/i;
const DIALOG_FOOTER = /Esc to (cancel|drop)|Enter to (select|confirm|deliver)/i;
/** Is the bottom of these pane lines Claude Code's idle prompt (so any dialog above it is an answered one)? */
export function promptAtBottom(lines) {
  const ls = (Array.isArray(lines) ? lines : String(lines ?? '').split('\n')).map((l) => String(l ?? '').trim()).filter(Boolean);
  return IDLE_FOOTER.test(ls.at(-1) ?? '') && !ls.slice(-2).some((l) => DIALOG_FOOTER.test(l));
}

/**
 * { dialog: true, held, heldFrom, question, options, keys } when the screen shows a dialog or a held message, else
 * null. Stricter than core/tmux.js in one way: an idle prompt at the bottom means no dialog (see promptAtBottom).
 */
export function readScreen(text) {
  const s = withoutSidePane(text);
  if (promptAtBottom(s)) return null;
  const tail = s.split('\n').slice(-40).join('\n');
  const heldOn = /Held message from another session|Another Claude session sent a message/i.test(tail);
  const yn = YN.test(tail);
  const question = DIALOG_PATTERNS.some((re) => re.test(tail));
  const options = OPTION_LIST.test(tail) && /❯|Esc to cancel|Enter to (select|confirm)/i.test(tail);
  const dialogOn = yn || (question && options) || (options && /Esc to cancel/i.test(tail)) || unnumberedDialog(tail);
  if (!dialogOn && !heldOn) return null;
  const lines = s.split('\n').map((l) => l.replace(/[│╭╮╰╯]/g, '').trimEnd()).filter((l) => l.trim()).slice(-30);
  // As core/tmux.js dialogSummary: the question is the lowest line that asks and is neither an option nor the footer
  // that only names keys; else the line the options stand under; else whatever asks.
  const asks = (l) => DIALOG_PATTERNS.some((re) => re.test(l)) || /\?\s*$/.test(l);
  const optionLine = (l) => /^\s*(?:[❯>›]\s*)?\d\.\s+\S/.test(l);
  const keyHint = (l) => String(l).split(/[·•|]/).every((part) => /^(?:enter|return|esc(?:ape)?|tab|space|shift\+tab|ctrl\+\w|↑\/↓|[←→↑↓]+)\s+to\s+[a-z ]+$/i.test(part.trim()));
  let qi = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (asks(lines[i]) && !optionLine(lines[i]) && !keyHint(lines[i])) { qi = i; break; }
  if (qi < 0) { const first = lines.findIndex(optionLine); if (first > 0) qi = first - 1; }
  if (qi < 0) for (let i = lines.length - 1; i >= 0; i--) if (asks(lines[i])) { qi = i; break; }
  const opts = [];
  for (const l of lines.slice(qi + 1)) {
    const m = l.match(/^\s*(?:[❯>›]\s*)?(\d)\.\s+(.{1,120})$/);
    if (!m) continue;
    if (opts.some((o) => o.n === Number(m[1]))) opts.length = 0;   // the dialog drawn again (scrollback holds the earlier drawing): keep the latest
    opts.push({ n: Number(m[1]), label: m[2].trim(), selected: /❯|›/.test(l.slice(0, l.indexOf(m[1]))) });
  }
  const heldFrom = heldOn ? tail.match(/sent a message: from ([^\n[(]{1,120})/i)?.[1]?.trim() ?? null : null;
  return { dialog: true, held: heldOn, heldFrom, question: qi >= 0 ? lines[qi].trim().slice(0, 300) : null, options: opts, keys: deriveKeys({ options: opts, held: heldOn, screenText: s }) };
}

/** core/tmux.js screenHash: sha1 of the last 20 non-empty lines, 16 hex chars. */
export async function screenHash(text) {
  const lines = withoutSidePane(text).trimEnd().split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-20);
  const buf = await globalThis.crypto.subtle.digest('SHA-1', new TextEncoder().encode(lines.join('\n')));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
