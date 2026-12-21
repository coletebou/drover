// agents.*: the one way to see and reach an agent, whatever it is and wherever it runs.
//
// An agent is a coding agent Drover knows of: a Claude Code or Codex session, a Hermes or Antigravity session, a
// headless agent, the fleet manager, a bot, or an agent Drover only sees as a tmux window. It is named by its id,
// an id prefix, its name, or the tmux window or pane it runs in: every op here takes any of them as `id`.
//
//   agents.list     every agent on the fleet, one row each, with one state word (ui/agents.js)
//   agents.get      one agent, read now: state, who decided it, what it asks, how it is reached
//   agents.send     a message, by the best channel: its inbox, else its terminal. One set of rules for both
//   agents.answer   one key for the dialog it shows          agents.keys   raw keys to its terminal
//   agents.read     what it last said, or what its terminal shows
//   agents.wait     until it is idle, done, blocked or failed (after agents.send, instead of sleeping and reading)
//   agents.explain  the evidence behind its state, and how a send would travel
//   agents.seen     its finished turn was looked at          agents.attach  where its terminal is, to jump there
//   agents.report   an agent (or its hooks) says what it is doing; agents.release stops that
//
// tmux is where agents live, not how Drover talks to them: state comes from what an agent reports, its engine and its
// transcript first, and its pane is read as the fallback and as the check on a block. sessions.* and tmux.* stay, as
// the engine-level and terminal-level ops these are built from.
import * as tmux from './tmux.js';
import * as claude from './claude.js';
import * as hosts from './hosts.js';
import * as agentReports from './agent-reports.js';
import * as native from './native.js';
import { OWNER } from './owner.js';
import { UPDATE_HINT } from './util.js';
import { resolveState, screenNeeded, sendPlan, channelsFor, stateOf, sortAgents, countStates, summaryLine, TMUX_TARGET, STATES, isState, projectOf, stateLabel } from '../ui/agents.js';
import { classifyAsk, ASK_LABELS } from '../ui/notify-policy.js';

/** The ops that act on one agent: with no host named they run here, else wherever the board shows the agent. */
export const ROUTED = new Set(['agents.get', 'agents.send', 'agents.answer', 'agents.keys', 'agents.interrupt', 'agents.read', 'agents.wait', 'agents.explain', 'agents.seen', 'agents.attach']);

const str = (v, name, { max = 200_000, allowEmpty = false } = {}) => {
  if (typeof v !== 'string') throw new Error(`${name} must be a string`);
  if (!allowEmpty && !v.trim()) throw new Error(`${name} is required`);
  if (v.length > max) throw new Error(`${name} is too long (max ${max})`);
  return v;
};
const yes = (v) => v === true || v === 'true';
const paneOf = (t) => String(t ?? '').match(/(%\d+)$/)?.[1] ?? null;
const windowOf = (t) => String(t ?? '').replace(/\.%\d+$/, '');
const toMs = (v) => (v == null || v === '' ? 0 : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v) || 0);
const WORKING = /^(?:busy|active|running|working)$/i;
/** An inbox send that failed before anything was written: the message can still go to the terminal. */
const UNDELIVERED = /no messaging socket|ECONNREFUSED|ENOENT/;

function notFound(want) {
  return Object.assign(new Error(`agent not found: ${want} (an id, an id prefix, a name, or a tmux window or pane; agents.list shows them)`), { agentNotFound: true });
}

/**
 * The ops, given what they are built from (core/api.js passes its own):
 *   local            the local op table (sessions.message, sessions.answer, sessions.lastReply, sessions.transcript,
 *                    tmux.windows, tmux.send, tmux.keys, tmux.answer, tmux.capture)
 *   dispatch         the routed dispatcher, for ops that fan out (native.board)
 *   sessionById      a session of any engine by id or name, or null
 *   successor        (id) the live session a handed-off Claude session passed its work to, or null
 *   panelessTarget   (session) the verified tmux pane of a session whose engine names none in its record, or null
 *   engineInterrupt  (handle) how its engine stops its turn, { how, run({ actor, blocked }) }, or null (agents.interrupt)
 *   waitLimits       ({ timeoutSec }) the bounds of a wait
 */
export function agentOps(deps) {
  const { local } = deps;
  const now = () => (deps.now ? deps.now() : Date.now());
  const sleep = (ms) => (deps.sleep ? deps.sleep(ms) : new Promise((r) => setTimeout(r, Math.max(0, ms))));

  // ---------------------------------------------------------------- finding one

  async function handleOfSession(s, extra = {}) {
    const engine = s.engine ?? 'claude';
    let target = null;
    if (engine === 'claude' && !s.headless && s.tmux && s.alive !== false) target = s.tmux;
    else if (!s.headless && deps.panelessTarget) target = await deps.panelessTarget(s).catch(() => null);
    return {
      id: s.id ?? s.sessionId ?? s.threadId, sessionId: s.sessionId ?? s.id ?? s.threadId ?? null, name: s.name ?? null, engine, kind: 'session',
      session: s, target, pane: paneOf(target), headless: Boolean(s.headless), ...extra,
    };
  }

  async function findByTarget(want) {
    const wins = await local['tmux.windows']({ classify: false });
    const pane = paneOf(want), win = windowOf(want);
    const w = /^%\d+$/.test(want)
      ? wins.find((x) => x.agentPane === want) ?? wins.find((x) => x.paneId === want) ?? null
      : wins.find((x) => x.target === win || `${x.session}:${x.windowId}` === win) ?? null;
    if (!w && !/^%\d+$/.test(want)) throw notFound(want);
    // The window's agent is a session Drover knows: reach it as that session, inbox and all.
    const sid = w?.agent?.sessionId && (!pane || !w.agentPane || w.agentPane === pane) ? w.agent.sessionId : null;
    const s = sid ? await deps.sessionById(sid).catch(() => null) : null;
    if (s) return handleOfSession(s, { window: w });
    const target = pane ? (w && !/^%\d+$/.test(want) ? `${w.session}:${w.windowId}.${pane}` : want) : `${w.session}:${w.windowId}`;
    return {
      id: w?.target ?? want, sessionId: null, name: w?.agent?.name ?? w?.name ?? want, engine: w?.agent?.engine ?? 'shell', kind: 'window',
      session: null, window: w, target, pane: pane ?? w?.agentPane ?? (w?.panes === 1 ? w.paneId : null), headless: false,
    };
  }

  /** The agent `id` names on this machine: a handle the ops below work on. Throws agentNotFound when there is none. */
  async function find(id) {
    const want = str(id, 'id', { max: 200 }).trim();
    if (TMUX_TARGET.test(want)) return findByTarget(want);
    const s = await deps.sessionById(want);
    if (s) return handleOfSession(s, { given: want });
    // A Claude session that handed its work off: the live session that carries on is the agent meant.
    const ho = deps.successor ? await deps.successor(want).catch(() => null) : null;
    if (ho?.to?.session) return handleOfSession({ engine: 'claude', ...ho.to.session }, { given: want, handedOff: `${ho.from?.name ?? want} is not live (${ho.state}); it is ${ho.why}` });
    throw notFound(want);
  }

  // ---------------------------------------------------------------- reading one

  /**
   * One agent, read now. read: true reads its pane, false never does, 'auto' only when the structured evidence
   * leaves something for the screen to say (screenNeeded).
   */
  async function describe(h, { read = true } = {}) {
    const s = h.session, t = now();
    const [reports, seen] = await Promise.all([agentReports.readReports().catch(() => null), agentReports.readSeen().catch(() => new Map())]);
    const filed = agentReports.reportFor(reports, { sessionId: h.sessionId, pane: h.pane });
    const report = filed && (filed.session || !s || filed.at >= toMs(s.startedAt)) ? filed : h.window?.droverState ? { state: h.window.droverState, source: 'tmux' } : null;
    const hint = report ?? (h.window?.aiState ? { state: h.window.aiState } : null);
    const turn = s?.engine === 'claude' && s.transcript && !s.headless ? await claude.turnBrief(s.transcript).catch(() => null) : null;
    // A prompt its engine holds itself (a Hermes approval or question): answered through the engine, not a pane.
    const own = s?.dialog && s?.hash && (s.dialog.question || s.dialog.options?.length) ? s : null;
    const approval = s?.engine === 'grok' && Array.isArray(s.approvals) ? s.approvals[0] ?? null : null;
    const status = s ? s.status : h.window?.agent?.status;
    const live = s ? s.live !== false && s.alive !== false && s.status !== 'dead' : true;
    const working = WORKING.test(String(status ?? ''));
    const ev = {
      live, status, statusAt: s?.statusUpdatedAt ?? s?.updatedAt, own: Boolean(own), approval: Boolean(approval), pendingAsk: Boolean(turn?.pendingAsk), request: s?.request ?? null,
      waitsFor: s?.status === 'waiting' && s.waitingFor ? s.waitingFor : null,
      report: hint, finishedAt: !working && turn?.ts ? toMs(turn.ts) : 0, now: t,
      seenAt: Math.max(seen.get(h.id) ?? 0, seen.get(h.sessionId) ?? 0, seen.get('*') ?? 0),
    };
    const needed = h.target && live ? screenNeeded({ ...ev, pane: true, reporting: Boolean(hint), quietMs: turn ? t - turn.at : undefined }) : null;
    let scr = null, screenError = null;
    if (h.target && live && (read === true || (read === 'auto' && needed))) {
      try { scr = await tmux.readScreen(h.target); } catch (e) { screenError = e.message; }
    }
    const verdict = resolveState({ ...ev, screen: own ? undefined : scr?.screen.state, held: Boolean(!own && scr?.held) });
    const onScreen = !own && scr && (scr.screen.state === 'dialog' || scr.held);
    let ask = null;
    if (verdict.state === 'blocked') {
      ask = own ? (own.prompt?.kind === 'clarify' ? classifyAsk({ pendingAsk: own.dialog }) : classifyAsk({ screenState: 'dialog', dialog: own.dialog }))
        : onScreen ? classifyAsk({ screenState: scr.screen.state, dialog: scr.dialog, held: scr.held, heldFrom: scr.heldFrom })
        : approval ? { kind: 'decision', label: 'asks for approval', text: approval.question ?? 'needs your approval', options: approval.options ?? [] }
        : turn?.pendingAsk ? classifyAsk({ pendingAsk: turn.pendingAsk })
        : { kind: 'decision', label: ASK_LABELS.decision, text: [ev.waitsFor ?? (report?.event === 'permission' ? 'permission prompt' : null), turn?.tool?.line ?? report?.message].filter(Boolean).join(': ') || 'it needs you', options: [] };
    }
    const how = verdict.state === 'blocked' ? native.answerFields({
      screen: own ? (own.answer === 'reply' ? undefined : 'dialog') : scr?.screen.state, held: Boolean(!own && scr?.held), dialog: own?.dialog ?? scr?.dialog, hash: own?.hash ?? scr?.hash,
      ask, ...(own && Array.isArray(own.keys) ? { keys: own.keys } : {}), ...(own?.answer === 'reply' ? { answer: 'reply' } : {}),
    }) : {};
    const channels = channelsFor({ engine: h.engine, kind: h.kind, headless: h.headless, tmux: h.target, inbox: !(h.engine === 'claude' && !h.headless && !s?.socket) });
    const row = {
      id: h.id, ...(h.sessionId && h.sessionId !== h.id ? { sessionId: h.sessionId } : {}), name: h.name ?? String(h.id).slice(0, 8), host: hosts.localShortName(), engine: h.engine, kind: h.kind,
      state: verdict.state, stateSource: verdict.source, stateWhy: verdict.why, ...(verdict.verified ? { verified: true } : {}), label: stateLabel(verdict.state),
      status: status ?? null, channels,
      ...(h.target ? { tmux: windowOf(h.window ? `${h.window.session}:${h.window.windowId}` : h.target), ...(h.pane ? { pane: h.pane } : {}) } : {}),
      ...(s?.cwd ?? h.window?.cwd ? { cwd: s?.cwd ?? h.window.cwd, project: projectOf(s?.cwd ?? h.window.cwd) } : {}),
      ...(ask ? { ask: { kind: ask.kind, label: ask.label ?? null, text: ask.text ?? '', options: (ask.options ?? []).slice(0, 9) } } : {}),
      ...how,
      ...(turn?.line && verdict.state === 'working' ? { activity: turn.line } : {}),
      ...(scr?.input ? { input: scr.input } : {}),
      ...(h.handedOff ? { handedOff: h.handedOff } : {}),
      // A request its hook holds (core/requests.js): what it asks, whole, answered by its id.
      ...(s?.request && verdict.state === 'blocked' ? { request: s.request } : {}),
    };
    return { row, ev, scr, screenError, needed, turn, report, own, verdict };
  }

  const brief = (row) => ({ id: row.id, name: row.name, host: row.host, engine: row.engine, state: row.state, ...(row.tmux ? { tmux: row.tmux } : {}) });
  /** What a caller needs to answer a blocked agent: the ask and how it is answered (by its request's id, when a hook holds it). */
  const blockedFields = (row) => ({
    ...(row.ask ? { ask: row.ask } : {}), ...(row.answer ? { answer: row.answer } : {}), ...(row.dialog ? { dialog: row.dialog } : {}), ...(row.hash ? { hash: row.hash } : {}), ...(row.keys ? { keys: row.keys } : {}),
    ...(row.request ? { request: row.request } : {}),
  });

  // ---------------------------------------------------------------- sending

  const sent = new Map();   // dedupe key -> { at, result }
  const SENT_TTL_MS = 10 * 60_000;
  function remembered(key) {
    const t = now();
    for (const [k, v] of sent) { if (t - v.at <= SENT_TTL_MS) break; sent.delete(k); }
    return key ? sent.get(key) ?? null : null;
  }

  async function send({ id, text, via = 'auto', force = false, queue = false, enter = true, key, actor = OWNER, wait, thread, turn } = {}) {
    const body = str(text, 'text');
    const dedupe = key == null || key === '' ? null : `${str(String(key), 'key', { max: 200 })}`;
    const before = remembered(dedupe);
    // The same key twice is one message: a caller that retries after a timeout does not say it twice.
    if (before) return { ...before.result, duplicate: true };
    const h = await find(id);
    // The screen is read here whatever reports: the rule that a dialog is never typed over needs the pane as it is now.
    const d = await describe(h, { read: true });
    const row = d.row;
    const plan = sendPlan({ engine: h.engine, channels: row.channels, screen: d.own ? undefined : d.scr?.screen.state, held: Boolean(!d.own && d.scr?.held), answer: row.answer, reported: Boolean(d.own), hash: row.hash, typed: Boolean(d.scr?.input?.text) }, body, { via, force: yes(force), queue: yes(queue) });
    if (plan.refused) {
      return {
        ok: false, refused: true, ...(plan.ask ? { blocked: true } : {}), via: plan.channel, reason: plan.reason, agent: brief(row), ...(plan.command ? { command: plan.command } : {}),
        // Typed and not sent: what is there, so the caller can tell whose it is.
        ...(plan.typed ? { typed: String(d.scr.input.text).slice(0, 200), hint: 'send or clear what is typed there first; force: true types after it anyway' } : {}),
        ...(plan.ask ? { ...blockedFields(row), channels: row.channels, hint: `answer it first (agents.answer${row.keys?.length ? `, one of: ${row.keys.join(' ')}` : ''}); or send anyway with force: true (Enter would answer the dialog)${!plan.command && row.channels?.includes('inbox') ? `, or via: "inbox" (read once the dialog is answered)` : ''}` } : {}),
      };
    }
    const t0 = now();
    let out;
    const viaPane = async (fallback) => {
      const r = await local['tmux.send']({ target: h.target, text: plan.text, enter: !(enter === false || enter === 'false'), force: yes(force), actor });
      tmux.forgetScreen(h.target);
      if (!r.ok) return { ok: false, refused: true, blocked: true, via: 'pane', reason: 'a dialog came up on its screen: answer that first', agent: brief(row), screen: r.screen, ...(fallback ? { fallback } : {}) };
      return { ok: true, via: 'pane', agent: brief(row), ...(plan.command ? { command: plan.command } : {}), ...(row.state === 'working' ? { queued: true } : {}), ...(fallback ? { fallback } : {}) };
    };
    if (plan.channel === 'pane') out = await viaPane(null);
    else {
      try {
        // The id as it was given: a session that handed off, or that lives elsewhere, is resolved as sessions.message does.
        // turn: past a question its engine holds, a turn of its own (sessions.message; the hub asks it of another host).
        const r = await local['sessions.message']({ id: h.given ?? h.id, text: plan.text, actor, ...(wait === undefined ? {} : { wait }), ...(thread === undefined ? {} : { thread }), ...(yes(turn) ? { turn: true } : {}) });
        const { session: _session, warning: _warning, ...rest } = r ?? {};
        out = { ...rest, ok: r?.ok !== false, via: 'inbox', agent: brief(row), ...(plan.command ? { command: plan.command, note: `${plan.command} went through the inbox as plain words: a command only runs when it is typed into the terminal` } : {}), ...(r?.queuedBehindTurn || row.state === 'working' ? { queued: true } : {}) };
        // Delivered while it is blocked: it waits in the inbox behind the dialog, and the caller is told what it asks.
        if (plan.ask && out.ok) Object.assign(out, { queued: true, blocked: true, ...blockedFields(row), hint: `it reads this once its dialog is answered: answer it with agents.answer${row.keys?.length ? ` (one of: ${row.keys.join(' ')})` : ''}` });
      } catch (e) {
        // Nothing was written to the inbox, and its terminal shows the agent at its prompt: the message goes there.
        // Never past a dialog: a message that was to wait in the inbox behind one is not typed over it.
        const canType = h.target && !plan.ask && (d.scr?.screen.state === 'idle' || d.scr?.screen.state === 'busy') && !d.scr?.held;
        if (via !== 'auto' || !UNDELIVERED.test(e?.message ?? '') || !canType) throw e;
        out = await viaPane({ from: 'inbox', why: e.message });
      }
    }
    if (out.ok) {
      await agentReports.markSeen([h.id, h.sessionId].filter(Boolean), { now: t0 }).catch(() => {});
      if (dedupe) sent.set(dedupe, { at: t0, result: out });
    }
    return out;
  }

  // ---------------------------------------------------------------- the ops that run where the agent is

  const ops = {
    async 'agents.get'({ id, read } = {}) {
      const h = await find(id);
      const d = await describe(h, { read: read === false || read === 'false' ? false : read === 'auto' ? 'auto' : true });
      return { ...d.row, ...(d.screenError ? { screenError: d.screenError } : {}) };
    },

    /** A message to an agent, by the best channel. One rule set for every channel: ui/agents.js sendPlan. */
    async 'agents.send'(args = {}) {
      const r = await send(args);
      const secs = args.waitFor === undefined || args.waitFor === null || args.waitFor === '' ? 0 : Number(args.waitFor);
      if (!r.ok || !(secs > 0)) return r;
      // Send and wait in one call: what it said, or what it stopped on.
      const waited = await ops['agents.wait']({ id: r.agent.id, since: now() - 1000, timeoutSec: secs });
      return { ...r, waited };
    },

    /** One key for the dialog an agent shows: Enter, Escape, 1..9, y or n. expect is the ask's hash (agents.get). */
    async 'agents.answer'({ id, key, expect, request, decision, answers, message, interrupt, actor = OWNER } = {}) {
      const h = await find(id);
      // By request id (a request its hook holds, core/requests.js): a decision or answers, or a key its card maps.
      const structured = Boolean(request || decision || answers != null);
      if (!structured || key != null) str(key, 'key', { max: 20 });
      if (structured && !h.sessionId) throw new Error('only a session answers by request id: this agent is a terminal, answer it with a key');
      const k = key == null ? undefined : String(key);
      // A key with a request id as expect was pressed on that request's card: the request path, wherever it is drawn.
      const onCard = typeof expect === 'string' && /^rq_[0-9a-f]{8}$/.test(expect) && Boolean(h.sessionId);
      const r = structured || onCard || (h.kind === 'session' && !h.target) || (h.session?.dialog && h.session?.hash)
        ? await local['sessions.answer']({ id: h.sessionId ?? h.id, key: k, expect, request, decision, answers, message, interrupt, actor })
        : await local['tmux.answer']({ target: h.target, key: k, expect, actor });
      if (h.target) tmux.forgetScreen(h.target);
      if (r?.ok) await agentReports.markSeen([h.id, h.sessionId].filter(Boolean)).catch(() => {});
      return { ...r, agent: { id: h.id, name: h.name, host: hosts.localShortName(), engine: h.engine } };
    },

    /** Raw keys to an agent's terminal (Escape to interrupt a turn, C-c, Up ...): tmux key names, in order. */
    async 'agents.keys'({ id, keys, actor = OWNER } = {}) {
      const h = await find(id);
      if (!h.target) throw new Error('this agent has no terminal (it runs without a tmux pane): keys cannot reach it');
      const r = await local['tmux.keys']({ target: h.target, keys, actor });
      tmux.forgetScreen(h.target);
      return { ...r, agent: { id: h.id, name: h.name, host: hosts.localShortName(), engine: h.engine } };
    },

    /**
     * Stop the turn an agent is running, only while it is working (at its prompt Escape would clear what is typed there,
     * and on a dialog it would answer it: that is agents.answer's to do); force stops it whatever its state. Through its
     * engine first, when it has a way Drover reaches (deps.engineInterrupt: a request its hook holds, a headless
     * session's control request, a Hermes gateway, a Codex app-server's turn/interrupt), else Escape in its terminal;
     * an engine call that failed before anything reached or judged it falls back to the terminal too (one a path judged
     * and refused, such as a dialog on screen that is not the request, does not: Escape would deny that one). via says
     * which: engine (how names the call) or pane (how: keys when the request path pressed the dialog's own key).
     */
    async 'agents.interrupt'({ id, force = false, actor = OWNER } = {}) {
      const h = await find(id);
      const engine = deps.engineInterrupt ? deps.engineInterrupt(h) : null;
      if (!h.target && !engine) throw new Error('this agent has no terminal (it runs without a tmux pane), and its engine has no interrupt Drover reaches: nothing here can interrupt it');
      const d = await describe(h, { read: true });
      const who = { id: h.id, name: h.name, host: hosts.localShortName(), engine: h.engine, state: d.row.state };
      if (!yes(force) && d.row.state !== 'working') {
        return { ok: false, refused: true, interrupted: false, reason: d.row.state === 'blocked' ? 'it is not working, it waits on a dialog: answer it (Escape there denies or cancels)' : `it is not working (it is ${d.row.state}): there is no turn to stop`, agent: who, ...(d.row.state === 'blocked' ? blockedFields(d.row) : {}) };
      }
      const viaPane = async (fallback) => {
        const r = await local['tmux.keys']({ target: h.target, keys: ['Escape'], actor });
        tmux.forgetScreen(h.target);
        return { ...r, ok: r?.ok !== false, interrupted: r?.ok !== false, via: 'pane', agent: who, ...(fallback ? { fallback } : {}) };
      };
      if (!engine) return viaPane(null);
      let r;
      try { r = await engine.run({ actor, blocked: d.row.state === 'blocked' }); }
      catch (e) {
        // Nothing reached the engine, and the agent has a terminal: Escape there.
        if (!e?.unsent || !h.target) throw e;
        return viaPane({ from: 'engine', how: engine.how, why: e.message });
      }
      if (h.target) tmux.forgetScreen(h.target);
      const how = r?.how ?? engine.how;
      // via: what carried it (the engine, or keys in its pane when the engine's path fell back to them).
      if (r?.ok === false) return { ...r, ok: false, refused: r.refused !== false, interrupted: false, via: r.via ?? 'engine', how, agent: who };
      return { ...r, ok: true, interrupted: true, via: r?.via ?? 'engine', how, agent: who };
    },

    /**
     * What an agent last said (source chat), or what its terminal shows (source screen); auto is chat for an agent
     * with a transcript, else its screen. limit: that many of its last turns instead of the last reply.
     */
    async 'agents.read'({ id, source = 'auto', lines, limit, seenBy, mark = true } = {}) {
      const h = await find(id);
      const src = source === 'auto' ? (h.kind === 'session' ? 'chat' : 'screen') : source;
      if (src !== 'chat' && src !== 'screen') throw new Error('source must be auto, chat or screen');
      if (src === 'screen' && !h.target) throw new Error('this agent has no terminal (it runs without a tmux pane): read its chat instead');
      if (src === 'chat' && h.kind !== 'session') throw new Error('this agent is only known as a tmux window: read its screen instead');
      const d = await describe(h, { read: src === 'screen' ? false : 'auto' });
      let out;
      if (src === 'screen') {
        const c = await local['tmux.capture']({ target: h.target, lines });
        // The capture is the fresh read: the row's state follows it.
        const v = resolveState({ ...d.ev, screen: c.screen?.state, held: Boolean(c.held) });
        out = { ...d.row, state: v.state, stateSource: v.source, stateWhy: v.why, source: 'screen', text: c.text, screen: c.screen, ...(c.answer ? { answer: c.answer, dialog: c.dialog, hash: c.hash, keys: c.keys } : {}) };
      } else if (limit !== undefined && limit !== null && limit !== '') {
        const tr = await local['sessions.transcript']({ id: h.id, limit: Number(limit), format: 'turns', ...(seenBy ? { seenBy } : {}) });
        out = { ...d.row, source: 'chat', turns: tr?.turns ?? [], ...(tr?.next !== undefined ? { next: tr.next } : {}) };
      } else {
        const r = await local['sessions.lastReply']({ id: h.id, ...(seenBy ? { seenBy } : {}) });
        out = { ...d.row, source: 'chat', reply: r?.text ? { text: r.text, line: r.line ?? null, ts: r.ts ?? null } : null };
      }
      if (mark !== false && mark !== 'false') await agentReports.markSeen([h.id, h.sessionId].filter(Boolean)).catch(() => {});
      return out;
    },

    /**
     * Wait here until an agent reaches one of `until` (default: idle, done, blocked, error), then say where it is and
     * what it last said. idle and done count once it has said something after `since` (default: when the call began;
     * 0 for whatever it last said): a message just sent may not have started its turn yet. blocked and error return at
     * once, with what it asks, which a wait for a reply alone would sit through. At timeoutSec: { done: false }.
     */
    async 'agents.wait'({ id, until, since, timeoutSec } = {}) {
      const want = (Array.isArray(until) ? until : String(until ?? 'idle,done,blocked,error').split(',')).map((x) => String(x).trim()).filter(Boolean);
      for (const x of want) if (!isState(x)) throw new Error(`until must be states (${STATES.join(', ')}), got ${JSON.stringify(x)}`);
      const lim = deps.waitLimits({ timeoutSec });
      const t0 = now();
      const after = since === undefined || since === null || since === '' ? t0 : typeof since === 'number' ? since : Number.isFinite(Number(since)) ? Number(since) : Date.parse(since);
      if (!Number.isFinite(after)) throw new Error('since must be an ISO time or epoch milliseconds');
      for (;;) {
        const h = await find(id);
        const d = await describe(h, { read: 'auto' });
        const state = d.row.state;
        const reply = h.kind === 'session' ? await local['sessions.lastReply']({ id: h.id }).catch(() => null) : null;
        const said = reply?.text ? toMs(reply.ts) : 0;
        const settled = state === 'idle' || state === 'done' || state === 'unknown';
        // An agent with no transcript has no reply to date: its screen must have had two seconds to show the turn starting.
        const fresh = h.kind === 'session' ? said > after : now() - Math.max(after, t0 - 60_000) >= 2000;
        const waitedMs = now() - t0;
        // replied: it has said something since `since` (a blocked agent may have answered first and then stopped on a dialog).
        const answer = () => ({ state, waitedMs, agent: brief(d.row), ...(state === 'blocked' ? blockedFields(d.row) : {}), reply: reply?.text ? { text: reply.text, line: reply.line ?? null, ts: reply.ts ?? null } : null, ...(h.kind === 'session' && said > after ? { replied: true } : {}), ...(h.kind !== 'session' && d.scr?.tail?.length ? { tail: d.scr.tail } : {}) });
        if (want.includes(state) && (!settled || fresh)) return { done: true, ...answer() };
        if (state === 'ended') return { done: true, ...answer(), note: 'it is no longer running' };
        if (waitedMs >= lim.timeoutSec * 1000) {
          return { done: false, ...answer(), timeoutSec: lim.timeoutSec, since: new Date(after).toISOString(), ...(settled && !fresh ? { note: 'it is not working and has said nothing new: it may not have taken the message (agents.read source screen shows its terminal)' } : {}) };
        }
        await sleep(Math.min(2000, lim.timeoutSec * 1000 - waitedMs));
      }
    },

    /** Why an agent is in the state it is in: every piece of evidence, who decided, and how a send would travel. */
    async 'agents.explain'({ id } = {}) {
      const h = await find(id);
      const d = await describe(h, { read: true });
      const t = now();
      const plan = (text) => { const p = sendPlan({ engine: h.engine, channels: d.row.channels, screen: d.own ? undefined : d.scr?.screen.state, held: Boolean(!d.own && d.scr?.held), answer: d.row.answer, reported: Boolean(d.own), hash: d.row.hash }, text); return { channel: p.channel, ...(p.refused ? { refused: true, reason: p.reason } : { ...(p.queued ? { queued: true } : {}), why: p.why }) }; };
      return {
        agent: d.row,
        decided: { state: d.verdict.state, by: d.verdict.source, why: d.verdict.why, ...(d.verdict.verified ? { verified: 'its screen shows it too' } : {}) },
        evidence: {
          engine: { status: d.ev.status ?? null, ...(d.ev.waitsFor ? { waitsFor: d.ev.waitsFor } : {}), since: d.ev.statusAt ? new Date(toMs(d.ev.statusAt)).toISOString() : null },
          report: d.report ? { state: d.report.state, event: d.report.event ?? null, at: d.report.at ? new Date(d.report.at).toISOString() : null, source: d.report.source ?? 'hook', ...(d.report.message ? { message: d.report.message } : {}) }
            : h.window?.aiState ? { state: h.window.aiState, source: 'a window option with no time: a hint' } : null,
          transcript: d.turn ? { writtenAgoS: Math.max(0, Math.round((t - d.turn.at) / 1000)), openTool: d.turn.tool?.line ?? null, pendingAsk: d.turn.pendingAsk?.question ?? null } : null,
          screen: d.scr ? { state: d.scr.screen.state, reason: d.scr.screen.reason ?? null, ...(d.scr.held ? { held: true } : {}), ...(d.scr.dialog?.question ? { question: d.scr.dialog.question } : {}) } : h.target ? { error: d.screenError ?? 'not read' } : null,
          seenAt: d.ev.seenAt ? new Date(d.ev.seenAt).toISOString() : null,
        },
        // Whether the board reads this agent's pane on its own, and why (ui/agents.js screenNeeded).
        boardReadsItsScreen: d.needed ? { yes: true, why: d.needed } : { yes: false, why: h.target ? 'its turn reports and writes its transcript' : 'it has no terminal' },
        reach: { channels: d.row.channels, aMessage: plan('hello'), aCommand: plan('/compact') },
        scrape: { ...tmux.scrapeTotals, since: new Date(tmux.scrapeTotals.since).toISOString() },
      };
    },

    /** The owner looked at this agent: a finished turn stops showing as done. */
    async 'agents.seen'({ id } = {}) {
      const h = await find(id);
      const n = await agentReports.markSeen([h.id, h.sessionId].filter(Boolean));
      return { ok: true, id: h.id, marked: n };
    },

    /** Where an agent's terminal is, for a client that jumps there (drover agent attach). */
    async 'agents.attach'({ id } = {}) {
      const h = await find(id);
      if (!h.target) throw new Error('this agent has no terminal to attach to (it runs without a tmux pane)');
      const w = h.window ?? (await local['tmux.windows']({ classify: false })).find((x) => windowOf(h.target) === `${x.session}:${x.windowId}` || x.target === windowOf(h.target)) ?? null;
      const session = w?.session ?? windowOf(h.target).split(':')[0];
      const window = w ? `${w.session}:${w.windowId}` : windowOf(h.target);
      await agentReports.markSeen([h.id, h.sessionId].filter(Boolean)).catch(() => {});
      return { ok: true, id: h.id, name: h.name, host: hosts.localShortName(), session, window, ...(w ? { index: w.index, windowName: w.name } : {}), ...(h.pane ? { pane: h.pane } : {}), target: h.target };
    },

    /** An agent says what it is doing (its hooks, a notify program, a script): core/agent-reports.js. */
    async 'agents.report'({ session, pane, state, event, message, agent, source = 'op' } = {}) {
      const r = await agentReports.writeReport({ session, pane, state, event, message, agent, source });
      return { ok: true, report: r.report };
    },
    async 'agents.release'({ session, pane } = {}) { return agentReports.releaseReport({ session, pane }); },
  };

  // ---------------------------------------------------------------- the fleet's list

  /** A board strip as an agent row: what a list shows, and what reaching it needs. */
  function rowOf(x) {
    return {
      id: x.id, name: x.name, host: x.host, engine: x.engine, state: stateOf(x), ...(x.stateSource ? { stateSource: x.stateSource } : {}), kind: x.kind ?? 'session',
      ...(x.headline ? { headline: x.headline } : {}), ...(x.project ? { project: x.project } : {}), ...(x.tmux ? { tmux: x.tmux } : {}), ...(x.pane ? { pane: x.pane } : {}),
      ...(x.identity?.window ? { window: x.identity.window } : {}), ...(x.since ? { since: x.since } : {}), ...(Array.isArray(x.channels) ? { channels: x.channels } : {}),
      ...(x.ask ? { ask: x.ask } : {}), ...(x.answer ? { answer: x.answer } : {}), ...(x.keys ? { keys: x.keys } : {}), ...(x.hash ? { hash: x.hash } : {}),
      ...(x.stale ? { stale: true } : {}), ...(x.faded ? { faded: true } : {}),
    };
  }

  const front = {
    /**
     * Every agent on the fleet, most urgent first. Filters: host, state (one or several), engine, project, q (words in
     * its name, project, headline or id). full: the board's own strips instead of the short rows.
     */
    async 'agents.list'({ host, state, engine, project, q, limit, fresh, full } = {}) {
      const board = await deps.dispatch('native.board', yes(fresh) ? { fresh: true } : {});
      const states = state == null || state === '' ? null : (Array.isArray(state) ? state : String(state).split(',')).map((x) => String(x).trim()).filter(Boolean);
      for (const x of states ?? []) if (!isState(x)) throw new Error(`state must be one of ${STATES.join(', ')} (got ${JSON.stringify(x)})`);
      const me = hosts.localShortName();
      const words = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const all = board.strips ?? [];
      const rows = sortAgents(all.filter((x) => (!host || x.host === host || (host === me && x.host === hosts.LOCAL) || (host === hosts.LOCAL && x.host === me))
        && (!states || states.includes(stateOf(x)))
        && (!engine || x.engine === engine)
        && (!project || x.project === project)
        && (!words.length || words.every((w) => `${x.name} ${x.project ?? ''} ${x.headline ?? ''} ${x.id} ${x.host} ${x.tmux ?? ''} ${x.windowName ?? ''}`.toLowerCase().includes(w)))));
      const n = limit === undefined || limit === null || limit === '' ? rows.length : Math.max(1, Math.min(2000, Number(limit) || rows.length));
      const shown = rows.slice(0, n);
      return {
        generatedAt: board.generatedAt, summary: summaryLine(rows), counts: countStates(rows), total: all.length, matched: rows.length,
        agents: yes(full) ? shown : shown.map(rowOf),
        hosts: (board.hosts ?? []).map((h) => ({ name: h.name, up: h.up, ...(h.stale ? { stale: true, asOf: h.asOf } : {}), ...(h.error ? { error: h.error } : {}) })),
        ...(rows.length > shown.length ? { truncated: rows.length - shown.length } : {}),
      };
    },
  };

  return { local: ops, front, find, describe };
}

/**
 * An agent op for a host whose Drover predates agents.*: the same act through the ops every host has, so a fleet
 * that updates one machine at a time keeps working. call(op, args) runs an op on that host.
 */
export async function legacy(op, args, call, host) {
  const id = String(args.id ?? '');
  const old = (r, via) => ({ ...r, via, legacy: `${host} runs Drover code from before agents.*: sent the old way` });
  if (op === 'agents.send') {
    if (TMUX_TARGET.test(id)) return old(await call('tmux.send', { target: id, text: args.text, ...(args.force ? { force: true } : {}), actor: args.actor }), 'pane');
    // As on a current host, a message to a blocked agent waits in its inbox; the older host cannot say that it is blocked.
    const r = old(await call('sessions.message', { id, text: args.text, actor: args.actor, ...(args.wait === undefined ? {} : { wait: args.wait }) }), 'inbox');
    return { ...r, legacy: `${r.legacy}, so the result does not say whether a dialog was on its screen (blocked)` };
  }
  if (op === 'agents.answer') {
    // An answer by request id has no older form: that host's hooks cannot hold a request.
    if (args.request || args.decision || args.answers != null) throw new Error(`${host} runs Drover code from before answers by request id: answer its dialog with a key (update Drover there: ${UPDATE_HINT})`);
    return TMUX_TARGET.test(id) ? call('tmux.answer', { target: id, key: args.key, expect: args.expect, actor: args.actor }) : call('sessions.answer', { id, key: args.key, expect: args.expect, actor: args.actor });
  }
  if (op === 'agents.keys' && TMUX_TARGET.test(id)) return call('tmux.keys', { target: id, keys: args.keys, actor: args.actor });
  // The older host cannot say whether a turn is running: only a named terminal is interrupted there, as before.
  if (op === 'agents.interrupt' && TMUX_TARGET.test(id)) { const r = await call('tmux.keys', { target: id, keys: ['Escape'], actor: args.actor }); return { ...r, interrupted: r?.ok !== false, via: 'pane', legacy: `${host} runs Drover code from before agents.interrupt: Escape was sent without checking that a turn is running` }; }
  if (op === 'agents.read') return TMUX_TARGET.test(id) || args.source === 'screen' ? call('tmux.capture', { target: id, lines: args.lines }) : call('sessions.lastReply', { id });
  if (op === 'agents.wait' && !TMUX_TARGET.test(id)) {
    const r = await call('sessions.waitReply', { id, since: args.since, timeoutSec: args.timeoutSec });
    return { done: r.done, state: r.done ? 'idle' : r.working ? 'working' : 'unknown', waitedMs: r.waitedMs, reply: r.reply ?? null, legacy: `${host} runs Drover code from before agents.wait: it waits for a reply only, and does not see a dialog` };
  }
  throw new Error(`${host} runs Drover code from before ${op}: update Drover there (${UPDATE_HINT})`);
}
