// The one way the TUI reaches an agent: send a message, press a dialog key, send raw keys, read its terminal, mark it
// seen, ask why it is in its state, find its terminal. Each goes through the daemon's agents.* ops (one rule set for
// every channel: ui/agents.js sendPlan, run on the daemon), and on a daemon from before them falls back to what the
// TUI did until then (sessions.message or tmux.send chosen by the same sendPlan here, sessions.answer then tmux.answer,
// tmux.keys, tmux.capture). The first "unknown op agents.*" is remembered in app.caps.agents. receiptOf says what a
// send came to in the words the composer's receipt line shows. receiptOf, agentIdOf and legacyChannels are pure;
// tests in test/tui-herd.test.js.
import { sendPlan } from '../ui/agents.js';
import { pressKey } from './board.js';
import { requestAnswer } from '../ui/answer-model.js';
import { oneLine } from './width.js';
import { finishKey } from './herd-model.js';

/** What the agents.* ops take as id for a strip: its session id, or the tmux window of an agent seen only as one. */
export const agentIdOf = (s) => (s.kind === 'window' ? s.tmux ?? s.id : s.sessionId ?? s.id);
const hostArg = (h) => (h && h !== 'local' ? { host: h } : {});
// Engines sessions.message reached before agents.send: Antigravity too (the daemon pastes into the pane its process
// holds, found by pid, guarded against an open dialog), which a raw tmux.send would skip.
const OLD_INBOX = new Set(['claude', 'codex', 'headless', 'openclaw', 'grok', 'hermes', 'antigravity']);

/** How a message reached a strip on a daemon without agents.send: inbox when it has a session its engine takes, pane when it has a window. */
export function legacyChannels(s) {
  if (Array.isArray(s?.channels)) return s.channels;
  const out = [];
  const sid = s?.kind === 'window' ? null : s?.sessionId ?? s?.id;
  if (sid && OLD_INBOX.has(s?.engine ?? (s?.kind === 'session' ? 'claude' : ''))) out.push('inbox');
  if (s?.tmux || s?.pane) out.push('pane');
  return out;
}

/**
 * The receipt line of a send: [text, style]. queueAsked: the owner sent it as a message while a dialog was up.
 * "sent · inbox", "sent · typed into its terminal", "queued: it reads it at its next step", "queued: it reads it after
 * its question is answered" (it is blocked), "ran /compact in its terminal", or why it went another way or not at all.
 */
export function receiptOf(r, { queueAsked = false } = {}) {
  if (!r) return ['not sent', 'err'];
  if (r.refused) return [`not sent: ${oneLine(r.reason ?? 'refused')}`, r.blocked ? 'wait' : 'err'];
  if (r.ok === false) return r.queued ? [`queued, not delivered yet: ${oneLine(r.why ?? 'its host is not reachable')}`, 'wait'] : [`not sent: ${oneLine(r.error ?? r.why ?? r.reason ?? 'not delivered')}`, 'err'];
  if (r.fallback) return [`sent · typed into its terminal: its inbox failed (${oneLine(r.fallback.why ?? 'not delivered')})`, 'wait'];
  if (r.via === 'pane' && r.command) return [`ran ${r.command} in its terminal`, 'ok'];
  // Delivered to a blocked agent: it waits in the inbox. Quiet when the owner meant that (m), noticed when not.
  if (r.blocked && r.via === 'inbox') return ['queued: it reads it after its question is answered', queueAsked ? 'ok' : 'wait'];
  if (queueAsked && r.via === 'inbox') return ['queued: it reads it after its question is answered', 'ok'];
  if (r.queued || r.queuedBehindTurn) return ['queued: it reads it at its next step', 'ok'];
  const to = r.resolvedTo && typeof r.resolvedTo === 'object' ? oneLine(r.resolvedTo.name ?? String(r.resolvedTo.id ?? '').slice(0, 8)) : '';
  const base = r.via === 'pane' ? 'sent · typed into its terminal' : `sent · inbox${to ? ` (to ${to}, which it handed off to)` : ''}`;
  const note = r.note ?? r.warning;
  return note ? [`${base}. ${oneLine(note)}`, 'wait'] : [base, 'ok'];
}

/** Run an agents.* op; undefined when the daemon predates them (remembered in app.caps.agents), else its result. */
async function viaAgents(app, op, args, opts) {
  if (app.caps?.agents === false) return undefined;
  try { const r = await app.client.call(op, args, opts); if (app.caps) app.caps.agents = true; return r; }
  catch (e) { if (!e?.unknownOp) throw e; if (app.caps) app.caps.agents = false; return undefined; }
}

const sendTimeout = (s) => (s.engine === 'openclaw' ? 16 * 60_000 : 30_000);

/**
 * Send text to an agent: { ok, via, queued?, command?, fallback?, refused?, blocked?, reason?, ask..., receipt,
 * legacy? }. A message to a blocked agent with an inbox is delivered there to wait (ok, queued and blocked, with what
 * it asks). queue: what a daemon that refused the inbox past a dialog needed; accepted and passed on. Throws what the
 * daemon threw (the caller says "not sent: ..." and keeps the text).
 */
export async function sendToAgent(app, s, text, { queue = false } = {}) {
  const r = await viaAgents(app, 'agents.send', { id: agentIdOf(s), text, ...hostArg(s.host), ...(queue ? { queue: true } : {}) }, { timeoutMs: sendTimeout(s) });
  if (r !== undefined) return { ...r, receipt: receiptOf(r, { queueAsked: queue }) };
  // An older daemon: the same plan, decided here, on what the board says of it.
  const plan = sendPlan({ engine: s.engine, channels: legacyChannels(s), screen: s.screen, held: s.held === true, answer: s.answer, hash: s.hash }, text, { queue });
  if (plan.refused) { const out = { ok: false, refused: true, ...(plan.ask ? { blocked: true } : {}), reason: plan.reason, legacy: true }; return { ...out, receipt: receiptOf(out) }; }
  let out;
  if (plan.channel === 'inbox') {
    const m = await app.client.call('sessions.message', { id: s.sessionId ?? s.id, text: plan.text, ...hostArg(s.host) }, { timeoutMs: sendTimeout(s) });
    out = { ...m, ok: m?.ok !== false, via: 'inbox', ...(m?.queuedBehindTurn ? { queued: true } : {}), legacy: true };
    // Blocked by what the board shows: it waits in the inbox, and says what it waits on, as agents.send does.
    if (plan.ask && out.ok) Object.assign(out, { queued: true, blocked: true, ...Object.fromEntries(['ask', 'answer', 'keys', 'hash', 'dialog'].filter((k) => s[k] != null).map((k) => [k, s[k]])) });
  } else {
    const p = await app.client.call('tmux.send', { target: s.tmux ?? s.id, text: plan.text, enter: true, ...hostArg(s.host) });
    out = p?.refused ? { ok: false, refused: true, blocked: true, via: 'pane', reason: 'a dialog came up on its screen: answer that first', legacy: true } : { ok: true, via: 'pane', ...(plan.command ? { command: plan.command } : {}), legacy: true };
  }
  return { ...out, receipt: receiptOf(out, { queueAsked: queue }) };
}

/** Press one dialog key with the hash of the screen that was drawn: agents.answer, else sessions.answer, else tmux.answer. */
export async function answerAgent(app, s, key) {
  const r = await viaAgents(app, 'agents.answer', { id: agentIdOf(s), key, ...(s.hash ? { expect: s.hash } : {}), ...hostArg(s.host) });
  if (r !== undefined) return { ...r, via: 'agents.answer' };
  return pressKey(app.client, s, key, app.caps ?? {});
}

/**
 * Answer a request its hook holds by its id (m: ui/answer-model.js requestModel; choice: 'allow', 'deny' or { n }):
 * agents.answer { id, request, decision | answers }, sessions.answer on a daemon from before it. Returns the daemon's
 * answer: { ok, via: 'hook' | 'keys' } or a refusal { refused, reason }.
 */
export async function answerRequest(app, s, m, choice) {
  const args = { ...requestAnswer(m, choice), ...hostArg(s.host) };
  const r = await viaAgents(app, 'agents.answer', args);
  if (r !== undefined) return r;
  return app.client.call('sessions.answer', args);
}

/** Raw keys to its terminal (Escape interrupts a turn): agents.keys, else tmux.keys on its window. */
export async function keysToAgent(app, s, keys) {
  const r = await viaAgents(app, 'agents.keys', { id: agentIdOf(s), keys, ...hostArg(s.host) });
  if (r !== undefined) return r;
  if (!s.tmux) throw new Error('this agent has no terminal: keys cannot reach it');
  return app.client.call('tmux.keys', { target: s.tmux, keys, ...hostArg(s.host) });
}

/** The tmux target of its terminal (a window agent is its own), or null. */
export const termTargetOf = (s) => s?.tmux ?? s?.pane ?? (s?.kind === 'window' ? s.id : null);

/**
 * A paste typed into its terminal as one bracketed paste, no Enter (TERMINAL mode): tmux.send with force, which the
 * daemon guards as it guards keys (a dialog the owner's delegate holds refuses it); a dialog that is not held does not.
 */
export async function pasteToAgent(app, s, text) {
  const target = termTargetOf(s);
  if (!target) throw new Error('this agent has no terminal: a paste cannot reach it');
  return app.client.call('tmux.send', { target, text, enter: false, force: true, ...hostArg(s.host) });
}

/** Its terminal as text: { text, screen } (agents.read source screen, else tmux.capture). Does not mark it seen. */
export async function readScreen(app, s, lines = 400) {
  const r = await viaAgents(app, 'agents.read', { id: agentIdOf(s), source: 'screen', lines, mark: false, ...hostArg(s.host) });
  if (r !== undefined) return { text: r.text ?? '', screen: r.screen ?? null, state: r.state ?? null };
  return app.client.call('tmux.capture', { target: s.tmux ?? s.id, lines, ...hostArg(s.host) });
}

/** The owner looked at it: a finished turn stops being news. Errors and older daemons are ignored (false). */
export async function markSeen(app, s) {
  try { const r = await viaAgents(app, 'agents.seen', { id: agentIdOf(s), ...hostArg(s.host) }); return r !== undefined; } catch { return false; }
}

/**
 * An agent on screen (the frame's pane, the phone's agent, a session view) whose turn finishes is seen: done is news
 * only for agents the owner is not looking at. memo ({ key }) holds the finish already handled, so agents.seen goes
 * once per finish, never on every board update; start it at the finish the agent showed when it came on screen
 * (finishKey) so arriving on a done agent does not count as looking at it. true when agents.seen was asked.
 */
export function seeFinish(app, s, memo) {
  const k = finishKey(s);
  if (!k) { memo.key = null; return false; }
  if (memo.key === k) return false;
  memo.key = k;
  markSeen(app, s).then((ok) => { if (ok) app.refreshBoardSoon?.(300); });
  return true;
}

/** agents.explain for it, or null on a daemon without it. */
export async function explainAgent(app, s) {
  const r = await viaAgents(app, 'agents.explain', { id: agentIdOf(s), ...hostArg(s.host) });
  return r === undefined ? null : r;
}

const windowOf = (t) => { const m = String(t ?? '').match(/^(.+?):(@?\d+)/); return m ? `${m[1]}:${m[2]}` : null; };
const paneOf = (t) => String(t ?? '').match(/(%\d+)$/)?.[1] ?? null;
/** Where its terminal is: { window, pane, session } from agents.attach, else from the strip's own tmux target. */
export async function attachInfo(app, s) {
  const r = await viaAgents(app, 'agents.attach', { id: agentIdOf(s), ...hostArg(s.host) });
  if (r !== undefined) return { window: r.window, pane: r.pane ?? paneOf(r.target), session: r.session ?? String(r.window ?? '').split(':')[0], name: r.name ?? s.name };
  const win = windowOf(s.tmux);
  if (!win) throw new Error('this agent has no terminal to jump to');
  return { window: win, pane: s.pane ?? paneOf(s.tmux), session: win.split(':')[0], name: s.name };
}
