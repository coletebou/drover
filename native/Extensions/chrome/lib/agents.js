// The one agent model (native/CONTRACT.md "Agents"): one state word per agent, and one send. The daemon picks the
// channel (the agent's inbox when it has one, else its terminal; a slash command is typed into the terminal), so the
// extension never asks the owner to choose. Pure: the client is passed in, so node --test drives it.

/** The state words, most urgent first. */
export const STATES = ['blocked', 'error', 'done', 'working', 'idle', 'unknown', 'ended'];
/** The word every surface shows (the daemon's ui/agents.js STATE_LABEL). */
export const STATE_LABEL = Object.freeze({ blocked: 'needs you', error: 'failed', done: 'done', working: 'working', idle: 'idle', unknown: 'unknown', ended: 'ended' });
/** A glyph beside the word: a state is never told by colour alone. */
export const STATE_GLYPH = Object.freeze({ blocked: '◉', error: '✗', done: '✓', working: '●', idle: '○', unknown: '·', ended: '▪' });

export const isState = (s) => typeof s === 'string' && STATES.includes(s);

/** A strip's state: the daemon's word when it sent one this client knows, else its lane (an older daemon's strip). */
export function agentState(strip) {
  if (isState(strip?.state)) return strip.state;
  return strip?.lane === 'wait' ? 'blocked' : strip?.lane === 'work' ? 'working' : 'idle';
}

export const stateLabel = (state) => STATE_LABEL[isState(state) ? state : 'unknown'];
export const stateGlyph = (state) => STATE_GLYPH[isState(state) ? state : 'unknown'];

/** The daemon predates agents.*: its error names the op ("unknown op agents.send"). Send the old way then. */
export function isUnknownAgentsOp(err) {
  return /unknown op agents\./i.test(String(err?.message ?? ''));
}

/** `agents.send` arguments: queue, force and via only when asked (via "auto" is the default and is not sent). */
export function sendArgs({ id, host, text, actor, queue = false, force = false, via = null, key = null }) {
  return {
    id, text, actor,
    ...(host ? { host } : {}),
    ...(queue ? { queue: true } : {}),
    ...(force ? { force: true } : {}),
    ...(via === 'inbox' || via === 'pane' ? { via } : {}),
    ...(key ? { key } : {}),
  };
}

/**
 * One send: `agents.send`, and on a daemon without it the op this client used before (`tmux.send` to `pane` when the
 * terminal was asked for, else `sessions.message`). Answers `agents.send`'s shape either way, with `agentsOp: true`
 * when the daemon took the new op (so `replyState` reads `queued` as "read at its next step", not the old mailbox).
 * A refusal (`ok: false, refused: true`, `blocked: true` with what the agent asks) is a result, not a throw.
 */
export async function sendToAgent(client, { id, host, text, actor, queue = false, force = false, via = null, pane = null }) {
  try {
    const res = await client.op('agents.send', sendArgs({ id, host, text, actor, queue, force, via }));
    return { ...(res ?? {}), agentsOp: true };
  } catch (e) {
    if (!isUnknownAgentsOp(e)) throw e;
  }
  if (pane && (via === 'pane' || force)) {
    const r = await client.op('tmux.send', { ...(host ? { host } : {}), target: pane, text, enter: true, force: Boolean(force), actor });
    return r?.refused
      ? { ok: false, refused: true, blocked: true, via: 'pane', reason: r.reason ?? 'a dialog is on its screen: answer that first', legacy: true }
      : { ok: true, via: 'pane', legacy: true };
  }
  const r = await client.op('sessions.message', { ...(host ? { host } : {}), id, text, actor });
  return { ...(r ?? {}), ok: r?.ok !== false, legacy: true };
}

/** A refused send in words: that the agent waits on you and what it asks (with its options), else the daemon's reason. */
export function refusalText(res) {
  if (!res?.blocked) return `Not sent: ${res?.reason || 'the daemon refused it'}`;
  const q = [res.dialog?.question, res.ask?.text].find((t) => typeof t === 'string' && t.trim());
  const options = (Array.isArray(res.dialog?.options) && res.dialog.options.length ? res.dialog.options : res.ask?.options ?? [])
    .filter((o) => o && o.label).map((o) => `${o.n} ${o.label}`);
  return `Not sent: it is waiting on you.${q ? ` It asks: ${q.trim()}` : ''}${options.length ? ` (${options.join(' · ')})` : ''}`;
}

/** What a refusal lets the owner do anyway: queue through the inbox (only when the inbox refused), or type into the terminal. */
export function refusalActions(res, { hasPane = false } = {}) {
  if (!res?.refused || !res.blocked) return { canQueue: false, canType: false };
  return { canQueue: res.via === 'inbox', canType: hasPane || res.via === 'pane' };
}

/**
 * The receipt after an `agents.send` that went: "Sent", "Queued: read at its next step", "Queued: read once its question
 * is answered" (a message to a blocked agent waits in its inbox: `ok` with `blocked`), "Ran /compact in its terminal".
 */
export function receipt(res) {
  if (res?.duplicate) return 'Already sent';
  if (res?.command && res.via === 'pane') return `Ran ${res.command} in its terminal`;
  if (res?.blocked && res.via === 'inbox') return 'Queued: read once its question is answered';
  if (res?.queued) return 'Queued: read at its next step';
  if (res?.fallback) return 'Sent: typed into its terminal, its inbox did not take it';
  return 'Sent';
}
