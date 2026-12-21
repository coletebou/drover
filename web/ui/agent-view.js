// The agent as the browser draws it, on top of the shared model (ui/agents.js): the one state word of any row a view
// holds (a board strip, a sessions.list row, a tmux.windows row, a fleet-summary session), the colour family its badge
// takes, what the drawer shows in its head, and the answer card for a send that a dialog refused. Pure (no DOM, no
// clock but `now`): tested in test/ui-agents-view.test.js. dom.js stateMark draws the badge from stateView.
import { isState, stateOf, stateLabel, stateGlyph, resolveState } from './agents.js';
import { answerModel } from './answer-model.js';

/**
 * The colour family of each state (style.css .st-*): blocked takes the colour the wait lane has always had, working
 * the work lane's, done the success tone, error the danger tone; idle, unknown and ended are muted. The glyph and the
 * word carry the state too, so colour is never the only signal.
 */
export const STATE_TONE = Object.freeze({ blocked: 'wait', working: 'work', done: 'done', error: 'error', idle: 'muted', unknown: 'muted', ended: 'muted' });
/** A board strip's border class (style.css .strip.*) for each state. */
export const STRIP_TONE = Object.freeze({ blocked: 'amber', working: 'steel', done: 'moss', error: 'brick', idle: 'muted', unknown: 'muted', ended: 'muted' });

/**
 * How a background session ended, as a state, for a row from a daemon that sends no state (its lane says idle and its
 * status says the rest). A headless run that stopped on something it could not answer has ended all the same.
 */
const ENDED_STATUS = Object.freeze({ done: 'done', failed: 'error', error: 'error', crashed: 'error', dead: 'ended', stopped: 'ended', exited: 'ended', blocked: 'ended' });

/** The engine's own word for what it waits on (a Claude Code session in status "waiting": "permission prompt"), as lanes.js reads it. */
const waitsFor = (row) => (row?.status === 'waiting' && typeof row.waitingFor === 'string' && row.waitingFor ? row.waitingFor : null);
const isWindowRow = (row) => Boolean(row.agent) || (row.screen !== null && typeof row.screen === 'object');

/**
 * The state of any row a view draws, one of agents.js STATES:
 *   - a row that carries its own state (a board strip from a current daemon, an agents.list row): that state
 *   - a row that no longer runs (a recent transcript in the Sessions list): ended
 *   - a strip from a daemon from before states (it has a lane): what its lane meant, and how a background run ended
 *   - a sessions.list or tmux.windows row no board built: the shared rules (resolveState) on the evidence it carries
 * strip: the board's strip for the same agent, when the view has one (it is the freshest word).
 */
export function agentState(row, { strip = null, now } = {}) {
  if (strip) return agentState(strip, { now });
  if (!row || typeof row !== 'object') return 'unknown';
  if (isState(row.state)) return row.state;
  if (row.live === false) return 'ended';
  if (row.lane) return row.lane === 'idle' && Object.hasOwn(ENDED_STATUS, row.status) ? ENDED_STATUS[row.status] : stateOf(row);
  const win = isWindowRow(row);
  const status = win ? row.agent?.status : row.status;
  const screen = win ? (row.screen?.inferred ? undefined : row.screen?.state) : undefined;
  const report = row.report ?? (row.aiState ? { state: row.aiState } : null);
  return resolveState({
    live: true, status: typeof status === 'string' ? status : undefined, statusAt: row.statusUpdatedAt, screen, held: row.held === true, report,
    pendingAsk: Boolean(row.pendingAsk?.question || row.pendingAsk?.options?.length), waiting: row.status === 'waiting', waitsFor: waitsFor(row), seenAt: row.seenAt, now,
  }).state;
}

/** What a pane's classification (tmux.capture screen.state) says of the agent in it, in the same words. */
export const screenAgentState = (word) => ({ dialog: 'blocked', busy: 'working', idle: 'idle' })[word] ?? 'unknown';

/** What a badge shows for a state: { state, label, glyph, tone, title }. why: the evidence line (stateWhy), for its tooltip. */
export function stateView(state, { why = null, source = null } = {}) {
  const s = isState(state) ? state : 'unknown';
  const title = [why, source ? `decided by its ${source}` : null].filter(Boolean).join('; ');
  return { state: s, label: stateLabel(s), glyph: stateGlyph(s), tone: STATE_TONE[s], ...(title ? { title } : {}) };
}

/**
 * The state the drawer's head shows: the board's strip for this agent when it has one (it is the freshest), else the
 * drawer's own reading of the session record and the window, with what the drawer itself read of the pane
 * (screen: 'dialog' | 'busy' | 'idle' | 'unknown'). null when it knows nothing yet.
 */
export function drawerState({ strip = null, session = null, window: win = null, screen, now } = {}) {
  if (strip) return agentState(strip, { now });
  if (!session && !win && !screen) return null;
  if (session?.live === false) return 'ended';
  return resolveState({
    live: true, status: session?.status ?? win?.agent?.status, statusAt: session?.statusUpdatedAt,
    screen: screen ?? (win?.screen?.inferred ? undefined : win?.screen?.state), held: win?.held === true,
    report: session?.report ?? win?.report ?? (win?.aiState ? { state: win.aiState } : null),
    pendingAsk: Boolean(session?.pendingAsk?.question || session?.pendingAsk?.options?.length), waiting: session?.status === 'waiting', waitsFor: waitsFor(session), seenAt: session?.seenAt, now,
  }).state;
}

/**
 * The answer card (answer-model.js) for a send to a blocked agent (agents.send { blocked, ask, answer, keys, hash,
 * dialog }): one a dialog refused, or a message delivered to wait in its inbox behind it. null when the result does not
 * say the agent is blocked. base: where a press goes ({ kind, id, host, sessionId, tmux }).
 */
export function refusalAnswerModel(r, base = {}) {
  if (!r?.blocked) return null;
  const dialog = r.dialog ?? (r.ask ? { question: r.ask.text || r.ask.label || null, options: r.ask.options ?? [] } : null);
  const byKeys = r.answer === 'keys' || (Array.isArray(r.keys) && r.keys.length > 0) || Boolean(r.dialog);
  return answerModel({
    ...base, dialog, hash: r.hash ?? null, ask: r.ask ?? null, ...(r.request ? { request: r.request } : {}),
    ...(Array.isArray(r.keys) ? { keys: r.keys } : {}),
    ...(r.answer === 'reply' ? { answer: 'reply' } : byKeys ? { screen: 'dialog' } : {}),
  });
}
