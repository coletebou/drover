// Board strips, shared by the board, the waiting PiP window and the badge count: every live agent on a host becomes
// one strip, and a strip is the agent (ui/agents.js): its state (blocked, error, done, working, idle, unknown), who
// decided it (stateSource), and how a message reaches it (channels). The lane older clients draw follows from the
// state: "wait" (blocked: a dialog is open, a peer message is held, the agent asked through its hooks or in its
// transcript, or a Grok bot asks for approval), "work" (working) or "idle" (the rest).
import { tmuxWindowTarget, isWindow } from './transcript.js';
import { classifyAsk, ASK_LABELS } from './notify-policy.js';
import { resolveState, laneOf, channelsFor, projectOf } from './agents.js';

export const NOTIFY_FRESH_MS = 20 * 60_000;
const toMs = (v) => (v == null || v === '' ? 0 : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v) || 0);
/** The pane of a session's tmux field ("work:@12.%40" is "%40"), when it names one. */
const paneOf = (t) => String(t ?? '').match(/\.(%\d+)$/)?.[1] ?? null;

/** Merge one host's sessions and windows into strips. notifyMap: sessionId -> latest hook/agent ask. */
/** What a hook/agent ask says, for events from before ask context existed too. */
function askOfNotify(n) {
  if (n.ask) return n.ask;
  return { kind: 'decision', label: n.kind === 'agent' ? ASK_LABELS.question : ASK_LABELS.decision, text: n.title ? `${n.title}${n.message ? ': ' + n.message : ''}` : n.message ?? '', options: [] };
}

/**
 * What an agent with no pane that reports its own state (a Grok bot) is waiting on: needs-owner and blocked hold it in
 * the wait lane until its next status, not only while the alert it raised is fresh.
 */
function reportedAsk(s) {
  if (s.status !== 'waiting') return null;
  if (s.engine === 'grok') return { kind: 'decision', label: s.state === 'blocked' ? 'is blocked' : 'needs you', text: s.summary ?? '', options: [] };
  // A Hermes session waiting on a prompt Drover does not answer (a secret, sudo or vault prompt): it is answered at its terminal.
  if (s.engine === 'hermes' && !s.dialog) return { kind: 'decision', label: 'needs you', text: 'waiting on a prompt in its terminal', options: [] };
  return null;
}

/**
 * A Grok bot's oldest pending approval request (core/bots/approvals.js) as the strip's ask: its question and options.
 * It holds the strip in the wait lane until it is answered, withdrawn or expired, whatever alert came before or after.
 */
function approvalAsk(a) {
  return { kind: 'decision', label: 'asks for your approval', text: a.question ?? '', options: (a.options ?? []).map((o) => ({ n: o.n, label: o.label })) };
}

/** The tail of an agent with no pane (a Grok bot): why it went stale, else the summary it last reported. */
function reportedTail(s) {
  if (s.stale?.reason) return [`stale: ${s.stale.reason}`];
  return s.summary ? [s.summary] : [];
}

/** finishedMap: sessionId -> the latest finished alert (its excerpt shows on idle strips). */
export function stripsFor(hostSummary, notifyMap = {}, now = Date.now(), finishedMap = {}) {
  const { host, sessions = [], windows = [] } = hostSummary ?? {};
  const byWin = new Map(windows.filter((w) => w.agent?.sessionId).map((w) => [w.agent.sessionId, w]));
  const out = [];
  const seen = new Set();
  for (const s of sessions) {
    if (!s.live) continue;
    const w = byWin.get(s.sessionId ?? s.id) ?? (s.tmux ? windows.find((x) => isWindow(x, tmuxWindowTarget(s.tmux))) : null);
    // A prompt the session reports itself (a Hermes approval or question its gateway holds, core/hermes.js) is what it
    // waits on, whatever a pane shows; one answered with keys counts as a dialog on screen, one answered in text as a question.
    const own = s.dialog && s.hash && (s.dialog.question || s.dialog.options?.length) ? s : null;
    const screen = own ? (own.answer === 'reply' ? undefined : 'dialog') : w?.screen?.state;
    // An approval request's alert is not an ask of its own: the request is (approvals below), while it is pending.
    const n0 = notifyMap[s.sessionId ?? s.id];
    const n = n0?.kind === 'approval' ? null : n0;
    const approvals = s.engine === 'grok' && Array.isArray(s.approvals) ? s.approvals : [];
    const approval = approvals[0] ?? null;
    // An ask stands until the session moves on: a status change after it (it got its
    // answer and worked) clears it, unless the screen still shows the dialog.
    const movedOn = n && toMs(s.statusUpdatedAt) > Date.parse(n.ts) + 2000 && screen !== 'dialog';
    const asked = n && now - Date.parse(n.ts) < NOTIFY_FRESH_MS && s.status !== 'busy' && !movedOn;
    // The ask: a prompt the session reports itself, then the screen (a live dialog), then a bot's approval request,
    // then a hook or agent ask with real context, then what a bot reports.
    // A question in its transcript that nobody answered (AskUserQuestion with no result): structured, whatever a pane shows.
    const pending = !own && (s.pendingAsk?.question || s.pendingAsk?.options?.length) ? s.pendingAsk : null;
    let ask = own ? (own.prompt?.kind === 'clarify' ? classifyAsk({ pendingAsk: own.dialog }) : classifyAsk({ screenState: 'dialog', dialog: own.dialog }))
      : screen === 'dialog' || w?.held ? classifyAsk({ screenState: screen, dialog: w?.dialog, held: w?.held, heldFrom: w?.heldFrom }) : approval ? approvalAsk(approval) : pending ? classifyAsk({ pendingAsk: pending }) : asked ? askOfNotify(n) : reportedAsk(s);
    const fin0 = finishedMap[s.sessionId ?? s.id];
    // The engine's own word for what it waits on (a Claude Code session in status "waiting": "permission prompt").
    const waitsFor = s.status === 'waiting' && typeof s.waitingFor === 'string' && s.waitingFor ? s.waitingFor : null;
    // What reports on this agent: its own hooks (core/agent-reports.js, timed), else a window option its tooling sets
    // (@drover_state, timed; @ai_state, a word with no time: a hint the engine's status outranks).
    const report = s.report ?? w?.report ?? (w?.aiState ? { state: w.aiState } : null);
    // When it last finished a turn: a finished alert, its hooks' stop, or its last reply while it is not working.
    const finishedAt = Math.max(toMs(fin0?.ts), report?.event === 'stop' ? toMs(report.at) : 0, toMs(s.reply?.ts));
    const verdict = resolveState({
      live: true, status: s.status, statusAt: s.statusUpdatedAt ?? s.updatedAt, own: Boolean(own), approval: Boolean(approval), pendingAsk: Boolean(pending), waitsFor, request: s.request ?? null,
      // A screen that was not read (its turn reports and writes: tmux.windows) says nothing.
      screen: own || w?.screen?.inferred ? undefined : w?.screen?.state, held: Boolean(!own && w?.held), report,
      asked: Boolean(asked) && askOfNotify(n).kind !== 'finished', waiting: Boolean(reportedAsk(s)), finishedAt,
      // The window in front of an attached client is being looked at.
      seenAt: w?.active && w?.sessionAttached ? now : s.seenAt, now,
    });
    const waits = verdict.state === 'blocked';
    // Blocked by a report alone says that it needs its owner, and what the report said of why.
    // What it asks, when only its engine or its hooks say that it does: their word for it, and the tool call that is open.
    if (waits && (!ask || ask.kind === 'finished')) ask = { kind: 'decision', label: ASK_LABELS.decision, text: [waitsFor ?? (report?.event === 'permission' ? 'permission prompt' : null), s.activity ?? report?.message].filter(Boolean).join(': ') || 'it needs you', options: [] };
    const lane = laneOf(verdict.state);
    const fin = lane === 'idle' ? fin0 : null;
    const finished = fin && now - Date.parse(fin.ts) < 2 * 3600_000 ? { text: fin.ask?.text ?? fin.body ?? '', ts: fin.ts } : null;
    const tmuxTarget = w?.target ?? tmuxWindowTarget(s.tmux);
    // A Claude Code session listed with no messaging socket (an old version, a background run) has no inbox.
    const channels = channelsFor({ engine: s.engine ?? 'claude', headless: s.headless === true || s.kind === 'headless', tmux: tmuxTarget, inbox: !((s.engine ?? 'claude') === 'claude' && s.kind !== 'headless' && (s.socket === null || s.socket === '')) });
    out.push({
      key: `${host}|${s.id}`, host, lane, state: verdict.state, stateSource: verdict.source, stateWhy: verdict.why, ...(verdict.verified ? { verified: true } : {}), channels,
      engine: s.engine ?? s.kind, name: s.name ?? s.preview ?? String(s.id).slice(0, 8), id: s.id, sessionId: s.sessionId ?? s.id, status: s.status, screen, entrypoint: s.entrypoint ?? null,
      statusStale: s.statusStale, statusReconciled: s.statusReconciled,
      tmux: tmuxTarget, ...(paneOf(s.tmux) ?? w?.agentPane ? { pane: paneOf(s.tmux) ?? w.agentPane } : {}), windowName: w?.name, project: projectOf(s.cwd ?? w?.cwd), held: Boolean(!own && w?.held), heldFrom: own ? null : w?.heldFrom ?? null, dialog: own?.dialog ?? w?.dialog ?? null, hash: own?.hash ?? w?.hash ?? null,
      ...(w?.aiGist ? { aiGist: w.aiGist } : {}), ...(w?.aiState ? { aiState: w.aiState } : {}),
      ...(own ? { reported: true, ...(Array.isArray(own.keys) ? { keys: own.keys } : {}), ...(own.answer === 'reply' ? { answer: 'reply' } : {}) } : {}),
      // A request its hook holds (core/requests.js): what it asks, whole, answered by its id (agents.answer request).
      ...(s.request ? { request: s.request } : {}),
      ask: waits ? ask : null, finished,
      // What it is on, from its transcript (the open tool call, else its last line): the working row's text when its screen was not read.
      ...(s.activity ? { activity: s.activity } : {}),
      tail: waits ? [ask.text, ...(w?.tail ?? []).slice(-1)].filter(Boolean) : finished?.text ? [finished.text] : (w?.tail?.length ? w.tail : s.activity ? [s.activity] : (w?.tail ?? reportedTail(s))), question: waits ? ask.text : null,
      since: approval ? Date.parse(approval.createdAt) : asked && !w?.held && screen !== 'dialog' && !own ? Date.parse(n.ts) : (s.statusUpdatedAt ?? s.updatedAt ?? s.startedAt ?? w?.activityTs), cwd: s.cwd ?? w?.cwd, kind: 'session', asked: Boolean(waits),
      // A Grok bot's replies the owner has not read (read receipts, core/bots/grok.js).
      ...(s.engine === 'grok' && Number(s.unread) > 0 ? { unread: Number(s.unread) } : {}),
      // Answered with one tap (answer-model.js approvalModel): the oldest pending request, and how many wait behind it.
      ...(approval ? { approval, answer: 'approval', ...(approvals.length > 1 ? { moreApprovals: approvals.length - 1 } : {}) } : {}),
    });
    if (w) seen.add(w.target);
  }
  // Windows with an agent that matched no live session still get a strip, faded.
  for (const w of windows) {
    if (seen.has(w.target) || !w.agent) continue;
    const report = w.report ?? (w.aiState ? { state: w.aiState } : null);
    const verdict = resolveState({ live: true, status: w.agent.status, screen: w.screen?.inferred ? undefined : w.screen?.state, held: Boolean(w.held), report });
    const lane = laneOf(verdict.state);
    const ask = lane === 'wait' ? (w.screen?.state === 'dialog' || w.held ? classifyAsk({ screenState: w.screen?.state, dialog: w.dialog, held: w.held, heldFrom: w.heldFrom }) : { kind: 'decision', label: ASK_LABELS.decision, text: report?.message ?? 'it needs you', options: [] }) : null;
    out.push({ key: `${host}|${w.target}`, host, lane, state: verdict.state, stateSource: verdict.source, stateWhy: verdict.why, ...(verdict.verified ? { verified: true } : {}), channels: ['pane'], ...(w.agentPane ? { pane: w.agentPane } : {}), project: projectOf(w.cwd), ask, engine: w.agent.engine ?? 'shell', name: w.agent.name ?? w.name, id: w.target, sessionId: w.agent.sessionId, status: w.agent.status ?? w.screen?.state, screen: w.screen?.state, tmux: w.target, windowName: w.name, held: Boolean(w.held), heldFrom: w.heldFrom ?? null, dialog: w.dialog ?? null, hash: w.hash ?? null, ...(w.aiGist ? { aiGist: w.aiGist } : {}), ...(w.aiState ? { aiState: w.aiState } : {}), tail: ask ? [ask.text, ...(w.tail ?? []).slice(-1)] : w.tail ?? [], question: ask?.text ?? null, since: w.activityTs, cwd: w.cwd, kind: 'window', faded: !w.agent.sessionId });
  }
  return out;
}

/** Every strip across the fleet summary (falls back to the local snapshot before the first fleet event). */
export function allStrips(state, now = Date.now()) {
  const notifyMap = state?.notifies ?? {};
  const fin = state?.finished ?? {};
  if (state?.fleet?.hosts?.length) return state.fleet.hosts.flatMap((hs) => stripsFor(hs, notifyMap, now, fin));
  if (state?.snapshot) return stripsFor({ host: 'local', sessions: state.snapshot.sessions ?? [], windows: state.snapshot.windows ?? [] }, notifyMap, now, fin);
  return [];
}

export function waiting(state, now = Date.now()) { return allStrips(state, now).filter((s) => s.lane === 'wait'); }
/** Idle strips that finished recently, newest first (the quieter "Finished" list). */
export function recentlyFinished(state, now = Date.now(), withinMs = 3600_000) { return allStrips(state, now).filter((s) => s.lane === 'idle' && s.finished && now - Date.parse(s.finished.ts) < withinMs).sort((a, b) => Date.parse(b.finished.ts) - Date.parse(a.finished.ts)); }
