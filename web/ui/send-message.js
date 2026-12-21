// The one way the browser sends to an agent (agents.send), for the drawer, the palette, the waiting window and
// notification replies: the daemon picks the channel (the agent's inbox, else its terminal), types a slash command into
// the terminal, and when a dialog is on screen lets a message wait in the inbox (blocked: true, with what it asks) and
// refuses what would be typed over the dialog. A daemon from before agents.* answers "unknown op agents.send":
// then the old ops do it (sessions.message for a session, tmux.send for a window), so a browser that reaches an old
// front daemon keeps working. The words for what happened (receiptFor, sendToast, refusalView) are pure and tested in
// test/ui-agents-view.test.js.
import { TMUX_TARGET } from './agents.js';

const LEGACY = /unknown op agents\./;

/**
 * Send text to an agent and return what the daemon said, a refusal included (never toasted, never thrown):
 * { ok, via: 'inbox' | 'pane', agent, queued?, blocked?, ask?, ..., command?, fallback?, routedTo?, legacy? } or
 * { ok: false, refused: true, blocked?, via, reason, ask?, answer?, keys?, hash?, dialog? }. A message delivered to a
 * blocked agent waits in its inbox: ok, queued and blocked, with what it asks.
 *   id      the agent: a session id, an id prefix, a name, or a tmux window or pane target
 *   via     'auto' (default) | 'inbox' | 'pane'
 *   queue   for a daemon that still refuses a blocked inbox without it;  force: type into the terminal past a dialog
 *   enter   false: type into a terminal without pressing Enter
 *   target  its tmux window, for the old path when the daemon predates agents.send
 * Errors (not found, unreachable) are thrown as the daemon gave them.
 */
export async function sendToAgent(ctx, { id, host, text, via = 'auto', queue = false, force = false, enter, target = null } = {}) {
  const args = { id: id ?? target, text, ...(via && via !== 'auto' ? { via } : {}), ...(queue ? { queue: true } : {}), ...(force ? { force: true } : {}), ...(enter === false ? { enter: false } : {}) };
  try { return (await ctx.callQuiet('agents.send', args, { host })) ?? {}; }
  catch (e) {
    if (!LEGACY.test(String(e?.message ?? ''))) throw e;
    return legacySend(ctx, { id, host, text, via, force, enter, target });
  }
}

/** The same send on a daemon from before agents.*: the inbox through sessions.message, a terminal through tmux.send. */
async function legacySend(ctx, { id, host, text, via, force, enter, target }) {
  const window = target ?? (TMUX_TARGET.test(String(id ?? '')) ? id : null);
  if (via === 'pane' || !id || id === window) {
    if (!window) throw new Error('this Drover predates agents.send, and this agent has no terminal to type into');
    const r = await ctx.callQuiet('tmux.send', { target: window, text, ...(enter === false ? { enter: false } : {}), ...(force ? { force: true } : {}) }, { host });
    if (r?.refused) return { ...r, ok: false, refused: true, blocked: true, via: 'pane', reason: r.reason ?? 'a dialog is on its screen: answer that first', legacy: true };
    return { ...r, ok: r?.ok !== false, via: 'pane', legacy: true };
  }
  const r = await ctx.callQuiet('sessions.message', { id, text }, { host });
  // The old reply's via named the transport (socket, tmux, bot inbox); kept for its toast, as the old one said it.
  return { ...r, via: r?.via ?? 'inbox', legacy: true };
}

/** Who received it, by the name the daemon resolved (a session that handed off names its successor). */
export const recipientOf = (r, name) => r?.resolvedTo?.name ?? r?.resolvedTo?.id ?? r?.agent?.name ?? name;

/**
 * The drawer's one-line receipt for a send that went through: "sent · inbox", "sent · terminal", "queued: it reads it
 * at its next step", "queued: it reads it after its question is answered" (it is blocked), "ran /compact in its
 * terminal", or what the fallback was and why. null for a refusal.
 */
export function receiptFor(r) {
  if (!r || r.refused) return null;
  const where = r.routedTo ? ` (on ${r.routedTo.host ?? r.routedTo})` : '';
  if (r.ok === false && r.queued) return `queued: ${r.why ?? 'its host is out of reach; it is delivered when the host collects its mailbox'}`;
  if (r.blocked && r.via === 'inbox') return `queued: it reads it after its question is answered${where}`;
  if (r.command && r.via === 'pane') return `ran ${r.command} in its terminal${where}`;
  if (r.fallback) return `sent · terminal, because its inbox failed${r.fallback.why ? `: ${r.fallback.why}` : ''}${where}`;
  if (r.command && r.via === 'inbox') return `sent · inbox: ${r.command} went as plain words, not as a command${where}`;
  if (r.queued || r.queuedBehindTurn) return `queued: it reads it at its next step${where}`;
  return `sent · ${r.via === 'pane' ? 'terminal' : 'inbox'}${where}`;
}

/** A toast for the surfaces with no room for a receipt (palette, waiting window, notification reply): [text, kind, ms?]. */
export function sendToast(r, who) {
  const transport = r?.via && r.via !== 'inbox' && r.via !== 'pane' ? r.via : null;   // an old daemon's word (bot inbox, socket)
  if (r?.ok === false && r.queued) return [`Queued for ${who}. ${r.why ?? 'It will be delivered when the host collects its mailbox.'}`, 'warning', 10_000];
  if (r?.blocked && r.via === 'inbox') return [`Queued for ${who}: it is waiting on a question and reads it after that is answered${r.ask?.text ? ` (${r.ask.text})` : ''}`, 'warning', 10_000];
  if (r?.command && r.via === 'pane') return [`Ran ${r.command} in ${who}'s terminal`, 'ok'];
  if (r?.fallback) return [`Typed into ${who}'s terminal: its inbox failed${r.fallback.why ? ` (${r.fallback.why})` : ''}`, 'warning', 10_000];
  if (r?.queuedBehindTurn) return [`Queued for ${who} after the current turn`, 'info'];
  if (r?.queued) return [`Queued for ${who}${transport ? ` via ${transport}` : ': it reads it at its next step'}`, 'info'];
  if (r?.via === 'pane') return [`Typed into ${who}'s terminal`, 'ok'];
  return [`Delivered to ${who}${r?.via ? ` via ${r.via}` : ''}`, 'ok'];
}

/**
 * What the drawer shows for a refused send: { reason, blocked, ask, actions: [{ id, label, title, args }] }, or null.
 * A dialog on screen offers two ways past it, each resending the same text: queue it (through the inbox, read once the
 * dialog is answered) and type it (into the terminal: Enter may answer the dialog). A slash command is never queued
 * (it would arrive as plain words). A message to an agent with an inbox is not refused at all (it waits there), so
 * queue shows for a refusal of words sent to the terminal by name, or from a daemon that refused the inbox too.
 * channels: how a message reaches this agent (agents.js channelsFor), when known; else the refusal's own.
 */
export function refusalView(r, { channels = [] } = {}) {
  if (!r?.refused) return null;
  const blocked = Boolean(r.blocked);
  const has = (c) => channels.includes(c) || (Array.isArray(r.channels) && r.channels.includes(c)) || r.via === c;
  const actions = [];
  if (blocked && !r.command && has('inbox')) actions.push({ id: 'queue', label: 'Queue it anyway', title: 'Deliver it through its inbox: it is read once the dialog is answered', args: { queue: true } });
  if (blocked && has('pane')) actions.push({ id: 'type', label: 'Type it anyway', title: 'Type it into its terminal now: Enter may answer the dialog on screen', args: { force: true, via: 'pane' } });
  return { reason: r.reason ?? 'refused', blocked, ask: r.ask ?? null, actions };
}

/** Toast an error a send threw: an agent the board saw on another host offers to open it there. */
export function toastSendError(ctx, e) {
  const matches = Array.isArray(e?.elsewhere) ? e.elsewhere.filter((s) => s?.id && (s.route ?? s.host)) : [];
  if (matches.length === 1) {
    const { id, name, engine, route, host } = matches[0];
    const label = host ?? route;
    ctx.toast(`${e.message}\nClick to open ${name ?? id} on ${label}, then resend your message.`, 'error', 10_000,
      { onClick: () => ctx.open({ kind: 'session', id, name, engine, host: route ?? host, focusComposer: true }) });
  } else {
    const hint = matches.length > 1 || /resend with/i.test(e?.message ?? '') ? '\nOpen the session on the host shown and resend your message.' : '';
    ctx.toast(`${e?.message ?? e}${hint}`, 'error');
  }
}

/**
 * Send and say what happened in a toast (the palette, the waiting window, notification replies). Throws on an error or
 * a refusal (the caller keeps its draft); a refusal's toast opens the agent, where its dialog is answered.
 */
export async function sendMessage(ctx, { id, host, name = id, text, target = null } = {}) {
  let r;
  try { r = await sendToAgent(ctx, { id, host, text, target }); }
  catch (e) { toastSendError(ctx, e); throw e; }
  const who = recipientOf(r, name);
  if (r?.refused) {
    const e = Object.assign(new Error(`Not sent to ${who}: ${r.reason ?? 'refused'}`), { refusal: r });
    ctx.toast(`${e.message}${ctx.open ? '\nClick to open it and answer.' : ''}`, 'error', 10_000, ctx.open ? { onClick: () => ctx.open({ kind: TMUX_TARGET.test(String(id ?? '')) ? 'window' : 'session', id, name, host, focusComposer: true }) } : undefined);
    throw e;
  }
  if (r?.ok === false && !r.queued) { const e = new Error(r.error ?? r.why ?? r.reason ?? 'delivery failed'); toastSendError(ctx, e); throw e; }
  ctx.toast(...sendToast(r, who));
  if (r?.warning) ctx.toast(r.warning, 'warning', 10_000);
  return r;
}
