// The one agent model, shared by the daemon, the browser, the terminal UI and the MCP server (pure: no clock but
// `now`, no I/O, so it runs in a browser and under node --test).
//
// Every surface used to show two things for one agent, a "session" (an id, a transcript, an inbox) and a "tmux
// window" (a target, a screen, a paste), with two words for its state and two ways to send to it that behaved
// differently. Here there is one thing, the agent, with:
//
//   state        blocked | error | done | working | idle | unknown | ended, the same word on every surface
//   stateSource  who decided it: report (the agent's own hooks), engine (its registry, gateway or app server),
//                transcript, or screen (what its pane shows: the fallback, and the check on a reported block)
//   channels     how a message can reach it: inbox (structured) and/or pane (its terminal)
//
// and one plan for sending to it (sendPlan), whatever the channel: a slash command goes to the terminal (the only place
// a command runs), anything else through the inbox when there is one; a dialog on screen lets a message wait in the
// inbox (read once it is answered) and refuses, with what it asks, anything that would be typed over it.

/** Every state, most urgent first. `ended` is a row that no longer runs; the rest are live. */
export const STATES = ['blocked', 'error', 'done', 'working', 'idle', 'unknown', 'ended'];
/** What a group shows when its agents differ: the highest of these (roll-up). */
export const STATE_PRIORITY = Object.freeze({ blocked: 6, error: 5, done: 4, working: 3, idle: 1, unknown: 0, ended: 0 });
/** The words a person reads. */
export const STATE_LABEL = Object.freeze({ blocked: 'needs you', error: 'failed', done: 'done', working: 'working', idle: 'idle', unknown: 'unknown', ended: 'ended' });
/** State is a glyph and a colour, never colour alone: each state differs in shape, in both sets. */
export const STATE_GLYPH = Object.freeze({
  unicode: Object.freeze({ blocked: '◉', error: '✗', done: '✓', working: '●', idle: '○', unknown: '·', ended: '▪' }),
  ascii: Object.freeze({ blocked: '!', error: 'x', done: 'v', working: '*', idle: 'o', unknown: '.', ended: '_' }),
});
export const STATE_SOURCES = ['report', 'engine', 'transcript', 'screen'];

export const isState = (s) => typeof s === 'string' && Object.hasOwn(STATE_PRIORITY, s);
export const stateGlyph = (state, set = 'unicode') => (STATE_GLYPH[set] ?? STATE_GLYPH.unicode)[isState(state) ? state : 'unknown'];
export const stateLabel = (state) => STATE_LABEL[isState(state) ? state : 'unknown'];
/** The board lane an agent state falls in (the three lanes older clients draw). */
export const laneOf = (state) => (state === 'blocked' ? 'wait' : state === 'working' ? 'work' : 'idle');
/** The state a lane stood for, for a row from a daemon that sends no state. */
export const stateOfLane = (lane) => (lane === 'wait' ? 'blocked' : lane === 'work' ? 'working' : 'idle');
/** The state of a row from any daemon: its own, else what its lane meant. */
export const stateOf = (row) => (isState(row?.state) ? row.state : row?.lane ? stateOfLane(row.lane) : 'unknown');

/** The most urgent of several states (a workspace's, a host's): blocked over error over done over working over idle. */
export function rollup(states) {
  let best = null;
  for (const s of states ?? []) if (isState(s) && (best === null || STATE_PRIORITY[s] > STATE_PRIORITY[best])) best = s;
  return best ?? 'unknown';
}

/** How many agents are in each state: { blocked, error, done, working, idle, unknown, ended, total }. */
export function countStates(rows) {
  const out = Object.fromEntries(STATES.map((s) => [s, 0]));
  let total = 0;
  for (const r of rows ?? []) { out[stateOf(r)]++; total++; }
  return { ...out, total };
}

const toMs = (v) => (v == null || v === '' ? 0 : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v) || 0);
const WORKING_STATUS = /^(?:busy|active|running|working)$/i;
/** What a report or a window option may say, as a state: Drover's own words, and the ones other tooling writes. */
const REPORT_WORDS = Object.freeze({
  blocked: 'blocked', 'waiting-on-input': 'blocked', 'waiting-on-user': 'blocked', waiting: 'blocked', 'needs-input': 'blocked',
  working: 'working', busy: 'working', running: 'working',
  idle: 'idle', done: 'idle', finished: 'idle', stopped: 'idle',
  error: 'error', failed: 'error',
});
/** A reported word as one of blocked, working, idle or error; null for anything else. */
export const reportedState = (word) => REPORT_WORDS[String(word ?? '').trim().toLowerCase()] ?? null;

/** A report and the engine's status are compared by time; this much apart they count as the same moment. */
const SKEW_MS = 2000;
/** How long a finished turn nobody looked at stays "done". */
export const DONE_MAX_AGE_MS = 24 * 3600_000;

/**
 * An agent's state from the evidence at hand, and who decided it: { state, source, why, verified? }.
 *
 *   live       false: the row is a session that no longer runs (ended)
 *   status     the engine's own status word (busy, idle, active, waiting ...), statusAt when it last changed
 *   own        the engine holds a prompt itself (a Hermes approval or question its gateway keeps)
 *   approval   a request for the owner's approval is pending (a bot's)
 *   waitsFor   the engine says it waits on its owner and for what ("permission prompt": a Claude Code session's own
 *              record while a dialog is up)
 *   pendingAsk its transcript holds a question it asked and nobody answered (AskUserQuestion with no result)
 *   screen     what its pane shows, when it was read: 'dialog' | 'busy' | 'idle' | 'unknown'; undefined: not read.
 *              held: a held peer message is on screen
 *   report     the agent's own latest report { state, at }: from its hooks (timed), or a window option its tooling
 *              sets (no time: a hint)
 *   asked      a fresh ask the agent raised that it has not moved on from (a Notification hook, an agent ask)
 *   waiting    the engine says it waits on its owner with nothing to show (a bot that reported needs-owner)
 *   finishedAt when it last finished a turn; seenAt when its owner last looked at it; now, to age a done out
 *
 * The order is the trust order: what is structured first, the screen last.
 *   - A prompt the engine holds, a pending approval, an engine that says what it waits for and a question in the
 *     transcript are facts: blocked.
 *   - A report says blocked, working, idle or error. A timed one counts while it is not older than the engine's last
 *     status change (an older one describes a turn that has moved on). One with no time is a hint: the engine's status
 *     outranks it, and a hinted block counts only while the engine says a turn is running.
 *   - The screen is the check on a block and the fallback for the rest. A dialog on it is a block whoever else saw it
 *     (verified when a report or the transcript did too). A reported block whose screen was read and shows no dialog
 *     was answered: no hook fires for that, the screen is how it is known. Working or idle come from the screen only
 *     when nothing structured says.
 */
/** Why a held request blocks an agent, in a line: what it asks. Pure. */
export function requestWhy(r) {
  const cut = (t, n) => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  if (r === true || !r || typeof r !== 'object') return 'its hook holds a request for its owner';
  if (r.kind === 'question') return `it asks: ${cut(r.questions?.[0]?.question ?? r.summary, 120)}`;
  return `it asks to ${String(r.title ?? 'go on').replace(/^./, (c) => c.toLowerCase())}: ${cut(r.summary, 120)}`;
}

export function resolveState(ev = {}) {
  if (ev.live === false) return { state: 'ended', source: 'engine', why: 'it is no longer running' };
  const screen = ev.screen;
  const statusAt = toMs(ev.statusAt);
  const engineWorking = WORKING_STATUS.test(String(ev.status ?? ''));
  const engineKnown = typeof ev.status === 'string' && ev.status !== '' && ev.status !== 'unknown';
  const word = ev.report ? reportedState(ev.report.state) : null;
  const repAt = word ? toMs(ev.report.at) : 0;
  const timed = Boolean(word) && repAt > 0;
  // What the report may decide: everything while it is timed and current; with no time, only what the engine does not know.
  const current = timed ? !statusAt || repAt + SKEW_MS >= statusAt : Boolean(word) && !engineKnown;
  const reportedBlock = word === 'blocked' && (timed ? current : !engineKnown || engineWorking);
  const onScreen = screen === 'dialog' || ev.held === true;

  // A request its hook holds (core/requests.js): exactly what it asks, answered by its id.
  if (ev.request) return { state: 'blocked', source: 'report', why: requestWhy(ev.request), ...(onScreen ? { verified: true } : {}) };
  if (ev.own) return { state: 'blocked', source: 'engine', why: 'it holds a prompt of its own' };
  if (ev.approval) return { state: 'blocked', source: 'engine', why: 'it asks for an approval' };
  if (ev.waitsFor) return { state: 'blocked', source: 'engine', why: `it says it waits for: ${ev.waitsFor}`, ...(onScreen ? { verified: true } : {}) };
  if (ev.pendingAsk) return { state: 'blocked', source: 'transcript', why: 'it asked a question nobody answered', ...(onScreen ? { verified: true } : {}) };
  if (onScreen) {
    const what = ev.held === true && screen !== 'dialog' ? 'a held message is on its screen' : 'a dialog is on its screen';
    return reportedBlock ? { state: 'blocked', source: 'report', why: `it reported that it needs its owner, and ${what}`, verified: true } : { state: 'blocked', source: 'screen', why: what };
  }
  // A reported block stands until the screen was read and shows no dialog.
  if (reportedBlock && screen === undefined) return { state: 'blocked', source: 'report', why: 'it reported that it needs its owner' };
  if (ev.asked) return { state: 'blocked', source: 'report', why: 'it asked its owner and has not moved on' };
  if (ev.waiting) return { state: 'blocked', source: 'engine', why: 'it says it waits on its owner' };

  if (current && word === 'working' && screen !== 'idle') return { state: 'working', source: 'report', why: 'it reported that a turn started' };
  if (engineWorking) return { state: 'working', source: 'engine', why: `its status is ${ev.status}` };
  if (screen === 'busy') return { state: 'working', source: 'screen', why: 'its screen shows a turn running' };

  const finishedAt = toMs(ev.finishedAt), seenAt = toMs(ev.seenAt);
  // A failed turn stays in view until its owner looked (a timed report). A hint with no time says so only for an agent
  // whose engine is known to be at rest: on a window Drover knows nothing else about, the option may be left over
  // from whatever ran there before.
  if (word === 'error' && (timed ? current && repAt > seenAt : engineKnown)) return { state: 'error', source: 'report', why: 'its last turn failed' };
  // Who says it is at rest: its engine; else a timed report; else its screen; else a hint.
  const rested = current && (word === 'idle' || word === 'error' || word === 'blocked');
  const idleBy = engineKnown ? 'engine' : rested && timed ? 'report' : screen === 'idle' ? 'screen' : rested ? 'report' : null;
  if (!idleBy) return { state: 'unknown', source: screen === undefined ? 'engine' : 'screen', why: 'nothing says what it is doing' };
  // Done is news: a turn that ended a day ago and was never opened is idle.
  if (finishedAt && finishedAt > seenAt && (!ev.now || ev.now - finishedAt < DONE_MAX_AGE_MS)) return { state: 'done', source: idleBy, why: 'it finished and has not been looked at since' };
  return { state: 'idle', source: idleBy, why: idleBy === 'engine' ? `its status is ${ev.status}` : idleBy === 'report' ? 'it reported that its turn ended' : 'its screen shows an empty prompt' };
}

/**
 * Whether an agent's pane has to be read to know its state, and why: the screen is the fallback and the check, so the
 * answer is no whenever structured evidence settles it. Same evidence as resolveState, plus:
 *   pane        it has a pane at all
 *   reporting   something reports on this agent (its hooks, a window option): an agent nothing reports on can show a
 *               dialog only its screen knows
 *   quietMs     how long since its transcript was written (a turn that writes is not sitting on a dialog)
 * Returns null (do not read) or the reason, one of: 'verify' (a block was reported or found: read the dialog and its
 * hash), 'unknown' (no engine status), 'unreported' (nothing structured covers it), 'quiet' (a running turn that
 * stopped writing), 'at-rest' (it is not working: its screen rarely changes, and a change there is something to read,
 * a dialog or text typed and not sent). So null is a running turn that reports and writes: most of a busy fleet, and
 * the screens that redraw every second. A caller that remembers a pane's last read by its window's activity time pays
 * for the other reasons only when the pane has changed.
 */
export function screenNeeded(ev = {}, { quietAfterMs = 8_000 } = {}) {
  if (!ev.pane || ev.live === false) return null;
  if (ev.own || ev.approval) return null;   // the engine holds the prompt: nothing on screen answers it
  if (ev.request) return null;              // its hook holds the request and says what it asks (the request watches its pane)
  const engineWorking = WORKING_STATUS.test(String(ev.status ?? ''));
  const engineKnown = typeof ev.status === 'string' && ev.status !== '' && ev.status !== 'unknown';
  const word = ev.report ? reportedState(ev.report.state) : null;
  if (ev.pendingAsk || ev.waitsFor || word === 'blocked' || ev.asked) return 'verify';
  if (!engineKnown) return 'unknown';
  if (!engineWorking) return 'at-rest';
  if (!ev.reporting) return 'unreported';
  if (Number.isFinite(ev.quietMs) && ev.quietMs >= quietAfterMs) return 'quiet';
  return null;
}

// ---------------------------------------------------------------- reaching an agent

/** Engines that take a message through a structured channel of their own (no terminal involved). */
export const INBOX_ENGINES = Object.freeze(['claude', 'codex', 'hermes', 'openclaw', 'grok']);
/** Engines whose terminal UI runs a slash command typed into it. */
export const SLASH_ENGINES = Object.freeze(['claude', 'codex', 'cursor', 'antigravity', 'hermes', 'opencode', 'gemini', 'copilot', 'pi', 'amp', 'droid', 'kiro', 'qwen', 'shell']);

/**
 * How a message can reach an agent: ['inbox', 'pane'] in the order a plain message tries them. inbox: the engine's own
 * structured channel (a Claude Code session's messaging socket, a Codex thread, a Hermes gateway, a headless agent's
 * stdin, the manager's gateway, a bot's inbox); pane: its terminal in tmux. A Claude Code session listed without a
 * socket (an old version, a background run) has no inbox.
 */
export function channelsFor(a = {}) {
  const out = [];
  const engine = String(a.engine ?? '');
  const headless = a.headless === true || a.kind === 'headless';
  const inbox = headless || (INBOX_ENGINES.includes(engine) && a.kind !== 'window' && !(engine === 'claude' && a.inbox === false));
  if (inbox) out.push('inbox');
  if (a.tmux || a.pane) out.push('pane');
  return out;
}

const COMMAND = /^\/[A-Za-z][\w:.-]*(?=\s|$)/;
/**
 * The slash command a text starts with ("/compact", "/model opus"), or null. A path ("/Users/me/x is broken") is not
 * one: a command's name runs to the first blank. "//" starts a literal slash, never a command (literalSlash).
 */
export function slashCommand(text) {
  const t = String(text ?? '').trimStart();
  const m = t.match(COMMAND);
  return m ? m[0] : null;
}
/** Text that starts with "//" means a message that begins with one slash: the text to send, else null. */
export function literalSlash(text) {
  const t = String(text ?? '');
  const lead = t.length - t.trimStart().length;
  return t.slice(lead, lead + 2) === '//' ? t.slice(0, lead) + t.slice(lead + 1) : null;
}

/** An ask that only its keys answer: a dialog or a held message on screen, or a prompt its engine takes keys for. */
export const needsKeys = (a) => Boolean(a) && (a.screen === 'dialog' || a.held === true || a.answer === 'keys' || (a.reported === true && a.answer !== 'reply' && Boolean(a.hash)));

/**
 * What sending `text` to an agent does, decided the same way for every channel and on every surface:
 * { channel, text, command?, refused?, queued?, reason?, ask?, why }.
 *
 *   via    'auto' (default) | 'inbox' | 'pane'
 *   force  paste into the terminal even though a dialog is on screen (Enter would answer it), or though text is
 *          typed there and not sent (agent.typed: Enter would send that text together with this one)
 *   queue  accepted for older callers and a no-op: a message to a blocked agent with an inbox goes there anyway. With
 *          force it keeps force from moving the message to the terminal.
 *
 * A dialog on screen (needsKeys): a message to an agent with an inbox is delivered there and waits behind the dialog
 * (queued: true, ask: true: the caller shows what it asks, since the agent stays blocked until someone answers).
 * Anything that would be typed into the terminal is refused with ask: true unless forced, because Enter would answer
 * the dialog: a slash command (it only runs typed), a send to an agent with no inbox, and via: 'pane'. Refusals carry
 * what to do next.
 */
export function sendPlan(agent = {}, text = '', { via = 'auto', force = false, queue = false } = {}) {
  const channels = Array.isArray(agent.channels) ? agent.channels : channelsFor(agent);
  const has = (c) => channels.includes(c);
  const literal = literalSlash(text);
  const body = literal ?? String(text ?? '');
  const command = literal === null && SLASH_ENGINES.includes(String(agent.engine ?? 'shell')) ? slashCommand(body) : null;
  if (!channels.length) return { channel: null, text: body, refused: true, reason: 'nothing to send to: this agent has no inbox and no terminal', why: 'no channel' };
  if (via !== 'auto' && via !== 'inbox' && via !== 'pane') return { channel: null, text: body, refused: true, reason: `via must be auto, inbox or pane (got ${JSON.stringify(via)})`, why: 'bad via' };
  if (via !== 'auto' && !has(via)) return { channel: null, text: body, refused: true, reason: via === 'pane' ? 'this agent has no terminal (it runs without a tmux pane)' : 'this agent has no inbox; send to its terminal instead', why: `no ${via}` };
  const blocked = needsKeys(agent);
  // A slash command only runs where commands run: typed into the terminal.
  if (command && via !== 'inbox') {
    if (!has('pane')) return { channel: null, text: body, command, refused: true, reason: `${command} is a command of the agent's terminal UI and this agent has no terminal; start the text with // to send it as plain words`, why: 'command without a terminal' };
    if (blocked && !force) return { channel: 'pane', text: body, command, refused: true, reason: 'a dialog is on its screen: answer that first', ask: true, why: 'blocked' };
    if (agent.typed && !force) return { channel: 'pane', text: body, command, refused: true, typed: true, reason: `text is typed in its terminal and not sent: ${command} would be typed after it and sent with it (send it or clear it there, or send anyway)`, why: 'typed text' };
    return { channel: 'pane', text: body, command, why: `${command} is typed into its terminal, where commands run` };
  }
  // force means "type it anyway": past a dialog it goes to the terminal, where the dialog is (queue keeps it in the inbox).
  const channel = via === 'auto' ? (blocked && force && !queue && has('pane') ? 'pane' : has('inbox') ? 'inbox' : 'pane') : via;
  if (blocked) {
    if (channel === 'pane' && !force) return { channel, text: body, refused: true, reason: `a dialog is on its screen: answer that first (or send anyway: Enter would answer the dialog${has('inbox') ? '; or send it through its inbox, read once the dialog is answered' : ''})`, ask: true, why: 'blocked' };
    // The inbox touches nothing on screen: the message waits there and is read once the dialog is answered.
    if (channel === 'inbox') return { channel, text: body, ...(command ? { command } : {}), queued: true, ask: true, why: 'through its inbox: a dialog is on its screen, so it reads this once the dialog is answered' };
  }
  // Text someone typed in its terminal and has not sent: typing after it and pressing Enter would send both as one.
  if (channel === 'pane' && agent.typed && !force) return { channel, text: body, ...(command ? { command } : {}), refused: true, typed: true, reason: 'text is typed in its terminal and not sent: Enter would send it together with this (send it or clear it there, or send anyway)', why: 'typed text' };
  return { channel, text: body, ...(command ? { command } : {}), why: channel === 'inbox' ? 'through its inbox' : has('inbox') ? 'typed into its terminal, as asked' : 'typed into its terminal: this agent has no inbox' };
}

// ---------------------------------------------------------------- lists

/** Board order: the most urgent state first; inside a state what is not faded, then the newest. */
export function sortAgents(rows) {
  const at = new Map((rows ?? []).map((r) => [r, toMs(r.since)]));
  return [...(rows ?? [])].sort((a, b) => STATE_PRIORITY[stateOf(b)] - STATE_PRIORITY[stateOf(a)] || (a.faded === true) - (b.faded === true) || at.get(b) - at.get(a));
}

/** The folder name a working directory ends in ("~/code/app/.claude/worktrees/x" is still "app"). */
export function projectOf(cwd) {
  const parts = String(cwd ?? '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (!parts.length) return null;
  // A worktree nested in its repo, or collected in a folder named for it, belongs to the repo.
  const nested = parts.lastIndexOf('worktrees');
  if (nested >= 2 && parts[nested - 1] === '.claude') return parts[nested - 2];
  // Worktrees collected outside the repo: "<repo>-worktrees/<branch>", or "<anything>-worktrees/<repo>/<branch>".
  const collected = parts.findLastIndex((p) => /-worktrees$/.test(p));
  if (collected >= 0 && collected === parts.length - 2) return parts[collected].replace(/-worktrees$/, '');
  if (collected >= 0 && collected < parts.length - 2) return parts[collected + 1];
  return parts.at(-1);
}

/**
 * Agents grouped for a sidebar: by 'project' (the folder they work in), 'host' or 'session' (their tmux session).
 * Each group: { id, label, state (rolled up), counts, agents (board order) }; groups with something that needs the
 * owner first, then by name.
 */
export function groupAgents(rows, by = 'project') {
  const keyOf = (r) => (by === 'host' ? r.host ?? 'local' : by === 'session' ? String(r.tmux ?? '').split(':')[0] || 'no terminal' : projectOf(r.cwd) ?? 'no project');
  const groups = new Map();
  for (const r of rows ?? []) {
    const k = keyOf(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = [...groups].map(([id, list]) => ({ id, label: id, state: rollup(list.map(stateOf)), counts: countStates(list), agents: sortAgents(list) }));
  return out.sort((a, b) => STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state] || a.label.localeCompare(b.label));
}

/** The agents that want attention, most urgent first: blocked, failed, done; then (with working) what runs. */
export function attention(rows, { working = false } = {}) {
  return sortAgents((rows ?? []).filter((r) => { const s = stateOf(r); return s === 'blocked' || s === 'error' || s === 'done' || (working && s === 'working'); }));
}

/** "3 need you · 1 failed · 2 done · 5 working · 12 idle", leaving out what is zero. */
export function summaryLine(rows) {
  const c = countStates(rows);
  const parts = [];
  if (c.blocked) parts.push(`${c.blocked} need${c.blocked === 1 ? 's' : ''} you`);
  if (c.error) parts.push(`${c.error} failed`);
  if (c.done) parts.push(`${c.done} done`);
  if (c.working) parts.push(`${c.working} working`);
  if (c.idle) parts.push(`${c.idle} idle`);
  return parts.join(' · ') || 'no agents';
}

/** A tmux target that names a window or a pane itself: "work:3", "work:@12", "work:@12.%40", "%7". */
export const TMUX_TARGET = /^(?:[A-Za-z0-9_.-]+:@?\d+(?:\.%\d+)?|%\d+)$/;

/** Whether `q` names this agent: its id, an id prefix of 4 or more, its name, its tmux window or pane, or name@host. */
export function matchesAgent(row, q, { host } = {}) {
  const want = String(q ?? '').trim();
  if (!want || !row) return false;
  const at = want.lastIndexOf('@');
  // "work:@12" is a tmux window id, not a name at a host.
  if (at > 0 && !TMUX_TARGET.test(want)) {
    const h = want.slice(at + 1);
    return Boolean(row.host === h || (host && h === host && (row.host === 'local' || !row.host))) && matchesAgent(row, want.slice(0, at));
  }
  const ids = [row.id, row.sessionId].filter((x) => typeof x === 'string');
  if (ids.includes(want) || row.name === want) return true;
  if (want.length >= 4 && ids.some((x) => x.startsWith(want))) return true;
  const win = String(row.tmux ?? '').replace(/\.%\d+$/, '');
  return Boolean(row.tmux) && (row.tmux === want || win === want || row.pane === want || row.windowName === want);
}
