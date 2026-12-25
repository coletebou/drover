// The one operation table. HTTP routes, `drover rpc` (remote hosts) and the MCP
// server all call dispatch(op, args). Ops that take `host` are forwarded to
// that host's `drover rpc` by callOn(); everything here runs on the local box.
import { hostname } from 'node:os';
import * as delegateItems from './delegate-items.js';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import * as tmux from './tmux.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as hosts from './hosts.js';
import * as events from './events.js';
import * as memory from './memory.js';
import * as skills from './skills.js';
import * as lineage from './lineage.js';
import * as launchMod from './launch.js';
import * as launchGate from './launch-gate.js';
import { effortGiven, effortLevels } from './effort.js';
import * as terminals from './terminals.js';
import { callOn, relayEvent } from './remote.js';
import { daemonEndpoint, callDaemon, isDaemon } from './daemon-client.js';
import * as managerWhere from './manager-where.js';
import * as focus from './focus.js';
import * as cache from './cache.js';
import { isMutating, addMeta } from './ops-meta.js';
import * as plugins from './plugins.js';
import * as survey from './survey.js';
import { ops as credentialOps } from './credpool.js';
import * as openclaw from './openclaw.js';
import * as tx from './transcript-export.js';
import { openclawDirs as openclawSearchDirs, storesOf as openclawStoresOf } from './search/openclaw-source.js';
import * as grok from './bots/grok.js';
import * as hermes from './hermes.js';
import * as antigravity from './antigravity.js';
import * as approvals from './bots/approvals.js';
import * as botAuth from './bots/oauth.js';
import * as native from './native.js';
import { ops as settingsOps } from './settings.js';
import { ops as notifyOps, notifier } from './notify.js';
import { ops as askOps, _deps as askDeps } from './ask/ops.js';
import { ops as uploadOps } from './uploads.js';
import { ops as fileOps } from './files.js';
import { ops as fileWaitOps, waitLimits } from './filewait.js';
import { filterSessions, filtersGiven, endedStatus, filterWindows, windowFiltersGiven, compactWindow } from './session-filter.js';
import * as version from './version.js';
import { ops as searchOps } from './search/service.js';
import * as perf from './perf.js';
import * as prompts from './prompts.js';
import * as mailbox from './mailbox.js';
import * as docker from './docker.js';
import * as prs from './prs.js';
import * as vitals from './vitals.js';
import * as placement from './placement.js';
import { mergeHosts, boundHits, snippetMax } from './search/query.js';
import * as remoteSearch from './search/remote.js';
import { OWNER, OWNER_NAME, isReservedActor } from './owner.js';
import { UPDATE_HINT } from './util.js';
import { classifyAsk, ASK_LABELS, ownerAsk } from '../ui/notify-policy.js';
import { stallsFor, launchDeclarations } from '../ui/stalls.js';
import * as agentReports from './agent-reports.js';
import * as requests from './requests.js';
import { agentOps, ROUTED as AGENT_OPS, legacy as agentLegacy } from './agents.js';
import { screenNeeded, TMUX_TARGET as TMUX_TARGET_RE } from '../ui/agents.js';

/**
 * What a stopped Claude session is waiting for: its pane (a dialog or held peer
 * message) and its transcript tail (an unanswered AskUserQuestion, or a last
 * reply that ends with a question). { kind, label, text, options, lastText }.
 */
export async function askContextFor({ transcript, tmux: pane } = {}) {
  const win = pane ? String(pane).replace(/^(.+?:@\d+)\.%\d+$/, '$1') : null;
  let screen = null, held = null, dialog = null, hash = null;
  // 60 lines, as tmux.answer reads: the hash of this screen is what an answer from the alert passes as expect.
  if (win) { try { const text = await tmux.capture(win, { lines: 60 }); screen = tmux.classifyScreen(text); held = tmux.heldMessage(text); if (screen.state === 'dialog' || held) { dialog = tmux.dialogSummary(text); hash = tmux.screenHash(text); } } catch { /* window gone */ } }
  const t = transcript ? await claude.askContext(transcript).catch(() => null) : null;
  const ask = classifyAsk({ screenState: screen?.state, dialog, held: Boolean(held), heldFrom: held?.from, text: t?.text, pendingAsk: t?.pendingAsk });
  return { ...ask, ...(hash ? { hash } : {}), lastText: t?.text ?? null, lastTs: t?.ts ?? null };
}

/** A Notification-hook event gets the real context before it is written: what is being asked, or that the session just finished. */
async function enrichHookNotify(ev) {
  if (ev?.type !== 'notify' || !ev.sessionId || ev.ask || (ev.source && ev.source !== 'hook')) return ev;
  try {
    const s = await claude.findSession(ev.sessionId);
    if (!s) return ev;
    const ask = await askContextFor({ transcript: s.transcript, tmux: s.tmux ?? ev.tmux });
    const { lastText, lastTs, hash, ...rest } = ask;
    // A dialog on screen: its hash goes with the alert, so a notification can answer that dialog and no other.
    return { ...ev, category: ask.kind === 'finished' ? 'finished' : 'needs-you', sessionName: ev.sessionName ?? s.name ?? null, tmuxTarget: ev.tmuxTarget ?? (s.tmux ? String(s.tmux).replace(/\.%\d+$/, '') : null), ask: { ...rest, options: rest.options.slice(0, 9) }, ...(hash ? { meta: { ...(ev.meta ?? {}), hash, options: rest.options.slice(0, 9) } } : {}) };
  } catch { return ev; }
}

const str = (v, name, { max = 200_000, allowEmpty = false } = {}) => {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim())) throw new Error(`${name} must be a non-empty string`);
  if (v.length > max) throw new Error(`${name} too long`);
  return v;
};

/**
 * Codex reads go to this host's daemon when this process is not the daemon (a
 * peer's `drover rpc`, `drover op`), so a host runs one codex reader and every
 * caller shares its list cache: on 2026-10-17 the daemon's reader and one per
 * peer rpc passed 2 GB each. Only an unreachable daemon, or one too old to know
 * the op, sends the read to a local reader. A slow or failing daemon read would
 * be as slow here, and running it locally would add the second reader.
 */
async function preferDaemon(op, args, local) {
  const ep = await daemonEndpoint();
  if (!ep) return local();
  try { return await callDaemon(ep, op, args, { timeoutMs: 45_000 }); }
  catch (e) {
    if (e.unreachable || (e.fromDaemon && /unknown op/i.test(e.message))) return local();
    throw e;
  }
}
// Requests a hook handed to this machine's daemon (core/requests.js), by session: in the process that holds them, its
// memory; anywhere else (the CLI, an MCP server, a peer's rpc) asked of the daemon, at most once a second; none
// without one.
let heldMemo = { at: 0, value: null };
async function heldRequests() {
  if (requests.heldHere()) return requests.list();
  if (heldMemo.value && Date.now() - heldMemo.at < 1000) return heldMemo.value;
  let value = {};
  try { const ep = await daemonEndpoint(); if (ep) value = (await callDaemon(ep, 'requests.list', {}, { timeoutMs: 3000 }))?.requests ?? {}; } catch { value = {}; }
  heldMemo = { at: Date.now(), value };
  return value;
}
/**
 * A Claude session row with the request its hook holds, as a prompt it holds itself (ui/lanes.js, agents.js describe):
 * the dialog, its keys and the request id as its hash, so a client answers it by id; request is the whole of it.
 */
function withRequest(s, held) {
  const pr = held?.[s?.sessionId]?.request;
  if (!pr || (s.engine ?? s.kind ?? 'claude') !== 'claude' || s.live === false) return s;
  return { ...s, request: pr, dialog: pr.dialog, hash: pr.id, keys: pr.keys, prompt: { kind: pr.kind === 'question' ? 'clarify' : 'approval', id: pr.id, via: 'hook' } };
}
const readCodexThreads = (opts) => preferDaemon('codex.threads', opts, () => codex.listThreads(opts));
const readCodexThread = (threadId) => preferDaemon('codex.thread', { threadId }, () => codex.readThread(threadId));
// A headless agent lives in the memory of the process that launched it: the daemon whenever one answers (the MCP
// server and `drover op` send launch.start there), else that process (a peer's rpc front, which runs launch.start
// itself, or an MCP server that launched before a daemon came up). A read in any other process (`drover op`, a peer's
// rpc) would see none of the daemon's, so it takes this process's own agents and adds the daemon's, live (fresh: the
// daemon caches headless.list for 3 s). In the daemon, preferDaemon calls nothing and the two are the same map.
async function readHeadlessList() {
  const own = launchMod.headlessList();
  const held = await preferDaemon('headless.list', { fresh: true }, () => []).catch(() => []);
  const ids = new Set(own.map((h) => h.id));
  return [...own, ...(Array.isArray(held) ? held : []).filter((h) => !ids.has(h.id))];
}
const readHeadless = async (id) => launchMod.headlessGet(id) ?? preferDaemon('headless.get', { id }, () => null).catch(() => null);
// A follow-up or a stop goes to the process that holds the agent: this one when it does, else the daemon. A daemon that
// fails the call is not tried again here (the message may already be delivered); only no daemon runs it here.
const isOwnHeadless = (id) => launchMod.headlessGet(id) !== null;
const sendHeadless = (id, text, { turn = false } = {}) => (isOwnHeadless(id) ? launchMod.headlessSend(id, text, { turn })
  : preferDaemon('headless.send', { id, text, ...(turn ? { turn: true } : {}) }, () => launchMod.headlessSend(id, text, { turn })));
const stopHeadless = (id) => (isOwnHeadless(id) ? launchMod.headlessStop(id)
  : preferDaemon('headless.stop', { id }, () => launchMod.headlessStop(id)));
const interruptHeadless = (id) => (isOwnHeadless(id) ? launchMod.headlessInterrupt(id)
  : preferDaemon('headless.interrupt', { id }, () => launchMod.headlessInterrupt(id)));

/** Merge Claude registry, Codex threads, headless sessions, the OpenClaw manager, the Grok bots, Hermes and Antigravity sessions into one list. */
async function listSessionsLocal({ includeRecent = true, fresh = false } = {}) {
  const [cl, cx, recent, rollouts, manager, bots, hermesSessions, agySessions, rawHeadless] = await Promise.all([
    // A Claude session stuck "busy" in its registry for an hour with an idle screen is listed idle (claude.reconcileStaleBusy).
    claude.listSessions({ fresh: fresh === true || fresh === 'true' }).then((list) => claude.reconcileStaleBusy(list)),
    readCodexThreads({ limit: 60 }).catch((e) => ({ error: e.message })),
    includeRecent ? claude.recentTranscripts({ days: 4, limit: 200 }) : [],
    includeRecent ? codex.recentRollouts({ days: 4, limit: 100 }) : [],
    openclaw.listSessions().catch(() => []),
    grok.configured() ? grok.listSessions({ host: hosts.localShortName() }).catch(() => []) : [],
    hermes.configured() ? hermes.listSessions({ includeRecent }).catch((e) => { process.stderr.write(`[hermes] listing failed: ${e.message}\n`); return []; }) : [],
    antigravity.configured() ? antigravity.listSessions({ includeRecent }).catch((e) => { process.stderr.write(`[antigravity] listing failed: ${e.message}\n`); return []; }) : [],
    readHeadlessList(),
  ]);
  const live = new Set(cl.map((s) => s.sessionId));
  const codexThreads = Array.isArray(cx) ? cx : [];
  const codexIds = new Set(codexThreads.map((t) => t.threadId));
  // A headless Hermes session is listed once, as its headless entry (core/launch.js), not again as the conversation it
  // made; a prompt that conversation holds (a one-shot that needed a human left it to the gateway) comes with the entry.
  // Matched by conversation: a resumed one-shot may report a later segment, and the list keys conversations.
  const hermesById = new Map(hermesSessions.map((s) => [s.id, s]));
  const hermesIds = rawHeadless.filter((h) => h.engine === hermes.ENGINE && h.sessionId).map((h) => h.sessionId);
  // In whichever profile has it: a headless launch may run under a named profile's HERMES_HOME.
  const convOf = new Map(hermesIds.length && hermes.configured() ? hermesIds.map((id) => [id, hermes.conversationIdOf(id)]) : []);
  const headlessHermes = new Set();
  const headless = rawHeadless.map((h) => {
    if (h.engine !== hermes.ENGINE || !h.sessionId) return h;
    const conv = convOf.get(h.sessionId) ?? h.sessionId;
    headlessHermes.add(conv);
    const item = hermesById.get(conv);
    // With no one-shot running, the entry is its conversation: the gateway's status while it is live, else idle.
    if (!h.running && h.status !== 'stopped') { const st = item?.live ? item.status : 'idle'; launchMod.headlessSettle(h.id, st); return withHermesPrompt({ ...h, status: st }, item); }
    return withHermesPrompt(h, item);
  });
  const out = [
    ...cl.map((s) => ({ ...s, id: s.sessionId, engine: 'claude', live: s.alive })),
    ...codexThreads.map((t) => ({ ...t, id: t.threadId, engine: 'codex', live: t.loaded || /active|running|busy/i.test(t.status) })),
    // A headless entry is live until its status says it ended (core/session-filter.js ENDED_STATUSES: exited and stopped
    // from core/launch.js, and whatever an entry from other code reports), never by listing a few statuses as dead.
    ...headless.map((h) => ({ ...h, kind: 'headless', engine: h.engine, live: !endedStatus(h.status) })),
    ...manager,
    ...bots,
    ...hermesSessions.filter((s) => !headlessHermes.has(s.id)),
    ...agySessions,
  ].map((s) => (s.live && endedStatus(s.status) ? { ...s, live: false } : s));
  for (const r of recent) if (!live.has(r.sessionId)) out.push({ ...r, id: r.sessionId, engine: 'claude', live: false, status: 'transcript', cwd: null });
  for (const r of rollouts) if (!codexIds.has(r.threadId)) out.push({ ...r, id: r.threadId, engine: 'codex', live: false, status: 'rollout', cwd: null });
  return { sessions: out, codexError: Array.isArray(cx) ? null : cx.error, host: hosts.localShortName() };
}

/** A headless Hermes entry with the prompt its conversation holds (dialog, hash, keys, answer, prompt), when it holds one. */
function withHermesPrompt(entry, item) {
  if (!item?.live || !item.hash) return entry;
  const { dialog, hash, keys, answer, prompt } = item;
  return { ...entry, status: 'waiting', dialog, hash, keys, answer, prompt };
}

/** The Hermes conversation a headless Hermes entry made, live state included, or null before it reported one. */
async function headlessHermesSession(h) {
  return h?.engine === hermes.ENGINE && h.sessionId && hermes.configured() ? hermes.findSession(h.sessionId).catch(() => null) : null;
}

// Codex's thread list is the one lookup that can hang: on a busy host `thread/list` of 200 runs past its own 30 s limit,
// and a session that is not Codex's (an Antigravity one, or none at all) used to pay all of it before the other
// backends were asked. So it goes after the cheap local ones, with a short limit of its own, and after a failure it is
// skipped for a moment: the same request often looks an id up twice (sessions.lastReply, then the transcript
// fallback), and the second look must not wait again. The list itself keeps loading behind the timeout and fills its
// cache, so the next lookup in a long-lived process is usually instant.
const codexLookupMs = () => { const n = Number(process.env.DROVER_CODEX_LOOKUP_MS); return Number.isFinite(n) && n > 0 ? n : 5_000; };
const CODEX_LOOKUP_COOLDOWN_MS = 15_000;
let codexLookupSkipUntil = 0;
async function codexThreadsForLookup() {
  if (Date.now() < codexLookupSkipUntil) return [];
  const list = readCodexThreads({ limit: 200 });
  list.catch(() => {}); // when the timeout wins, a late failure is nobody's to handle
  let timer;
  const slow = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('codex thread list is slow')), codexLookupMs()); });
  try { return await Promise.race([list, slow]); }
  catch { codexLookupSkipUntil = Date.now() + CODEX_LOOKUP_COOLDOWN_MS; return []; }
  finally { clearTimeout(timer); }
}
export function _resetCodexLookup() { codexLookupSkipUntil = 0; }

/** For tests: a stand-in for the session lookup. */
export const _sessionLookup = { override: null };
async function sessionById(id) {
  if (_sessionLookup.override) return _sessionLookup.override(id);
  // Grok bots (grok:<name>, grok:*) on the host that keeps them; checked first, the name cannot be anything else's.
  if (grok.isGrokTarget(id) && grok.configured()) return grok.findSession(id);
  const s = await claude.findSession(id);
  if (s) return withRequest({ engine: 'claude', ...s }, await heldRequests().catch(() => ({})));
  // Backends that read local state, cheap whatever the host is doing, before the one that can hang (below).
  // The OpenClaw manager ("manager", "openclaw"), on a host that has its state dir.
  const manager = await openclaw.findSession(id);
  if (manager) return manager;
  // A Hermes conversation (by id, or its exact title), live or stored, on a host that keeps Hermes state.
  if (hermes.configured()) { const h = await hermes.findSession(id).catch(() => null); if (h) return h; }
  // An Antigravity CLI conversation (by id, or its exact title), on a host that keeps agy's state.
  if (antigravity.configured()) { const a = await antigravity.findSession(id).catch(() => null); if (a) return a; }
  const threads = await codexThreadsForLookup();
  const t = threads.find((x) => x.threadId === id || x.threadId?.startsWith(id));
  if (t) return { engine: 'codex', ...t };
  const h = await readHeadless(id);
  if (h) return { engine: h.engine, headless: true, ...h };
  // Not live: maybe a transcript or rollout on disk.
  const recent = await claude.recentTranscripts({ days: 365, limit: 5000 });
  const r = recent.find((x) => x.sessionId === id);
  if (r) return { engine: 'claude', ...r, live: false };
  const roll = (await codex.recentRollouts({ days: 365, limit: 5000 })).find((x) => x.threadId === id);
  if (roll) return { engine: 'codex', ...roll, live: false };
  return null;
}

// ---- transcripts in every view (core/transcript-export.js)

// A manager conversation is the OpenClaw sessions of its gateway users: drover:<actor> for main, drover:<actor>:<thread>
// otherwise (openclaw.gatewayUser), one per actor that wrote in it.
const MANAGER_KEY = /^agent:[^:]+:openai-user:drover:[^:]+(?::(.+))?$/;

/**
 * Where a transcript lives, from anything that names one: a Claude session id or name, a subagent id (a0179…,
 * agent-a0179… or <parent session>/<agent id>), a Codex thread, a headless id, "manager" (with thread),
 * openclaw:<session id or key>, or the path of a transcript file under this host's Claude projects or Codex sessions.
 * { engine, kind, id, path } for a file, { engine: 'openclaw', kind, id, store, sessionIds } for OpenClaw; null if none.
 */
async function transcriptSource(id, { thread } = {}) {
  const ref = str(id, 'id');
  if (ref.startsWith('/') || ref.startsWith('~')) return transcriptFile(ref);
  if (ref.startsWith('openclaw:')) {
    const want = ref.slice('openclaw:'.length);
    // The manager's own state dir, then the ones search allowlists (DROVER_SEARCH_OPENCLAW): a search hit's
    // openclaw:<window> opens wherever it was indexed, and nowhere that was not allowlisted.
    const dirs = [...new Set([openclaw.stateDir(), ...openclawSearchDirs(process.env).map((d) => d.dir)])];
    const stores = [];
    for (const dir of dirs) stores.push(...openclawStoresOf(dir));
    for (const st of stores) {
      let ids = await tx.openclawSessionIds(st.file, { sessionId: want });
      if (!ids.length) ids = await tx.openclawSessionIds(st.file, { key: want });
      if (ids.length) return { engine: 'openclaw', kind: 'openclaw', id: ref, agent: st.agent, store: st.file, sessionIds: ids };
    }
    return null;
  }
  // "agent-…" and "<session>/<agent>" can only be subagents; a bare hex id is tried as a session first.
  if (/^agent-|\//.test(ref)) return tx.findSubagent(claude.PROJECTS_DIR, ref);
  const s = await sessionById(ref);
  if (s?.engine === 'openclaw') {
    const th = openclaw.threadOf(thread);
    for (const st of await tx.openclawStores(openclaw.stateDir())) {
      const wins = (await tx.openclawWindows(st.file, { agent: st.agent })).filter((w) => { const m = w.key?.match(MANAGER_KEY); return m && (m[1] ?? 'main') === th; });
      if (wins.length) return { engine: 'openclaw', kind: 'manager', id: 'manager', thread: th, agent: st.agent, store: st.file, sessionIds: wins.reverse().map((w) => w.sessionId) };
    }
    return { engine: 'openclaw', kind: 'manager', id: 'manager', thread: th, store: null, sessionIds: [] };
  }
  if (s?.engine === grok.ENGINE) throw new Error('a Grok bot keeps no transcript file: read it with format turns');
  if (s?.headless) {
    if (s.engine === 'claude' && s.sessionId && s.cwd) return { engine: 'claude', kind: 'headless', id: s.id, sessionId: s.sessionId, path: claude.transcriptPath(s.cwd, s.sessionId) };
    if (s.engine === 'codex' && s.threadId) return { engine: 'codex', kind: 'headless', id: s.id, threadId: s.threadId, path: await rolloutFile(s.threadId) };
    return { engine: s.engine, kind: 'headless', id: s.id, path: null };
  }
  if (s?.engine === 'claude') return { engine: 'claude', kind: 'session', id: s.sessionId ?? ref, path: s.transcript ?? null };
  if (s?.engine === 'codex') return { engine: 'codex', kind: 'thread', id: s.threadId ?? ref, path: s.file ?? (await rolloutFile(s.threadId)) };
  if (s?.engine === antigravity.ENGINE) return { engine: antigravity.ENGINE, kind: 'session', id: s.id, path: antigravity.transcriptPath(s) };
  const file = await claude.transcriptById(ref);
  if (file) return { engine: 'claude', kind: 'session', id: ref, path: file };
  return tx.findSubagent(claude.PROJECTS_DIR, ref);
}

const rolloutFile = async (threadId) => (await codex.recentRollouts({ days: 365, limit: 5000 })).find((x) => x.threadId === threadId)?.file ?? null;

/** A transcript named by its path: a .jsonl under this host's Claude projects or Codex sessions dir (after symlinks), nothing else. */
async function transcriptFile(ref) {
  const home = process.env.HOME ?? '';
  const want = path.resolve(ref.replace(/^~(?=\/|$)/, home));
  if (!want.endsWith('.jsonl')) throw new Error('a transcript path must name a .jsonl file');
  let real; try { real = await realpath(want); } catch { return null; }
  const roots = [];
  for (const r of [claude.PROJECTS_DIR, codex.SESSIONS_DIR]) { try { roots.push(await realpath(r)); } catch { /* not on this host */ } }
  if (!roots.some((r) => real.startsWith(r + path.sep))) throw new Error('a transcript path must be under this host\'s Claude projects or Codex sessions dir');
  const engine = await tx.sniffEngine(real);
  const sub = real.match(/\/([0-9a-f-]{36})\/subagents\/agent-([0-9a-f]+)\.jsonl$/);
  if (sub) return { engine, kind: 'subagent', id: sub[2], parent: sub[1], path: real };
  const name = path.basename(real, '.jsonl');
  return engine === 'codex' ? { engine, kind: 'thread', id: name.match(/([0-9a-f]{8}-[0-9a-f-]{27,})$/)?.[1] ?? name, path: real } : { engine, kind: 'session', id: name, path: real };
}

const AS = ['entries', 'text'];

/** sessions.transcript for formats messages, calls, full and raw. */
async function exportTranscript({ id, since = 0, limit, thread, format, callStyle = 'input', maxBytes, as = 'entries' }) {
  tx.checkFormat(format);
  if (!tx.CALL_STYLES.includes(callStyle)) throw new Error(`callStyle must be one of ${tx.CALL_STYLES.join(', ')}`);
  if (!AS.includes(as)) throw new Error(`as must be one of ${AS.join(', ')}`);
  const src = await transcriptSource(id, { thread });
  if (!src) throw new Error('session not found');
  const { store, sessionIds, path: file, ...about } = src;
  const base = { ...about, format, ...(file ? { path: file } : {}) };
  const opts = { format, since, limit: Number(limit) > 0 ? Number(limit) : Infinity, maxBytes: Number(maxBytes) > 0 ? Number(maxBytes) : tx.PAGE_BYTES, callStyle };
  let r;
  if (src.engine === 'openclaw') {
    if (!store || !sessionIds.length) return { ...base, ...(format === 'raw' ? { jsonl: '', records: 0 } : { entries: [] }), offset: 0, more: false, events: 0 };
    r = await tx.readOpenclaw(store, sessionIds, opts);
  } else {
    if (!file || !existsSync(file)) throw new Error(`no transcript file for this session${file ? ` (${file})` : ''}`);
    r = format === 'raw' ? await tx.readRaw(file, opts) : await tx.readEntries(file, src.engine, { ...opts, sidechain: src.kind === 'subagent' });
  }
  if (as === 'text' && r.entries) { const { entries, ...rest } = r; return { ...base, ...rest, count: entries.length, text: tx.renderText(entries) }; }
  return { ...base, ...r };
}

/** sessions.transcript without its subagents list: the turns view here, the other formats through exportTranscript. */
async function sessionTranscript({ id, since = 0, limit, thread, seenBy, format = 'turns', callStyle, maxBytes, as }) {
  if (tx.checkFormat(format) !== 'turns') return exportTranscript({ id, since, limit, thread, format, callStyle, maxBytes, as });
  limit = Number(limit) > 0 ? Number(limit) : 200;
  const s = await sessionById(str(id, 'id'));
  if (!s) {
    // Not a session: maybe a subagent, an openclaw: id or a transcript path, read through its file.
    const src = await transcriptSource(id, { thread });
    if (src?.engine === 'claude' && src.path) return { engine: 'claude', kind: src.kind, ...(await claude.readTranscript(src.path, { since, limit })) };
    if (src?.engine === 'codex' && src.path) return { engine: 'codex', kind: src.kind, ...(await codex.readRollout(src.path, { limit })), offset: 0 };
    if (src?.engine === 'openclaw') throw new Error('an OpenClaw session reads with format messages, calls, full or raw');
    throw new Error('session not found');
  }
  // A headless Hermes session reads its conversation from the database once it has one: that also has what the gateway
  // ran after its one-shot left (an approval answered here, then the rest of the turn).
  if (s.headless && s.engine === hermes.ENGINE && s.sessionId && hermes.configured()) {
    // A full read each time (offset 0, as a Codex thread's): before its conversation is known this entry answered from
    // its own events, whose offsets are not row ids, so a cursor from one would be wrong in the other.
    const h = await hermes.findSession(s.sessionId).catch(() => null);
    if (h) return { ...hermes.transcript(h, { limit }), offset: 0, headless: true };
  }
  if (s.headless) return { engine: s.engine, headless: true, turns: headlessTurns(s.events), offset: s.events.length };
  if (s.engine === 'openclaw') return openclaw.transcript({ since, limit, thread });
  // seenBy: the reader is shown this page, so the bot's replies to them up to its last one are read (core/bots/grok.js
  // receipts); the page is read again only when that changed what it says.
  if (s.engine === grok.ENGINE) {
    const page = await grok.transcript(s.id, { since, limit });
    const last = page.turns.findLast((t) => t.role === 'assistant')?.id;
    if (seenBy && last && afterSeen(await grok.markSeen(s.id, { by: seenBy, upTo: last, via: 'thread' }).catch(() => 0))) return grok.transcript(s.id, { since, limit });
    return page;
  }
  if (s.engine === hermes.ENGINE) return hermes.transcript(s, { since, limit });
  if (s.engine === antigravity.ENGINE) return antigravity.transcript(s, { since, limit });
  if (s.engine === 'claude') { const r = await claude.readTranscript(s.transcript, { since, limit }); return { engine: 'claude', ...r, summary: since ? undefined : await claude.transcriptSummary(s.transcript).catch(() => null) }; }
  // codex: read the rollout file first. thread/read materializes every turn inside the
  // app-server, and on a long session it reached 19 GB in 8 minutes (2026-10-15) and
  // panicked the Mac; the rollout holds the same turns. The app-server is a last resort.
  const file = s.file ?? (await codex.recentRollouts({ days: 365, limit: 5000 })).find((x) => x.threadId === s.threadId)?.file;
  if (file) return { engine: 'codex', ...(await codex.readRollout(file, { limit })), offset: 0 };
  if (s.threadId && s.live !== false) {
    try { const res = await readCodexThread(s.threadId); return { engine: 'codex', turns: codex.threadToTurns(res).slice(-limit), offset: 0 }; } catch { /* no transcript available */ }
  }
  return { engine: 'codex', turns: [], offset: 0 };
}

/**
 * Each Claude session in a list with the subagents it started (transcript-export.js subagentsOf); other engines as
 * they are. Its transcript path is known for a registry or transcript entry, else made from its cwd and id.
 */
async function withSubagents(list = []) {
  return Promise.all(list.map(async (s) => {
    if (s.engine !== 'claude' || s.kind === 'headless') return s;
    const file = s.transcript ?? (s.cwd && s.sessionId ? claude.transcriptPath(s.cwd, s.sessionId) : null);
    return file ? { ...s, subagents: await tx.subagentsOf(file, { parentAlive: s.live !== false && s.status !== 'dead' }) } : s;
  }));
}

/** Every transcript on this host, newest first, with what made it (see transcripts.list in ops-meta.js). */
async function listTranscripts({ engine, kind, days = 4, limit = 50, parent } = {}) {
  const d = Number(days) > 0 ? Number(days) : 4, n = Number(limit) > 0 ? Number(limit) : 50;
  const cutoff = Date.now() - d * 86400_000;
  const want = (e) => !engine || e === engine;
  const out = [];
  if (want('claude')) {
    if (!parent) for (const t of await claude.recentTranscripts({ days: d, limit: 5000, minBytes: 0 })) out.push({ engine: 'claude', kind: 'session', id: t.sessionId, path: t.transcript, mtime: t.mtime, bytes: t.bytes, head: 'claude' });
    out.push(...(await tx.listSubagents(claude.PROJECTS_DIR, { days: d, parent: parent ?? null })));
  }
  if (!parent) {
    if (want('codex')) for (const r of await codex.recentRollouts({ days: d, limit: 5000 })) out.push({ engine: 'codex', kind: 'thread', id: r.threadId, path: r.file, mtime: r.mtime, bytes: r.bytes, head: 'codex' });
    if (want('openclaw')) for (const st of await tx.openclawStores(openclaw.stateDir())) for (const w of await tx.openclawWindows(st.file, { agent: st.agent })) if (w.mtime && Date.parse(w.mtime) >= cutoff) { const { store, ...rest } = w; out.push(rest); }
    if (want(antigravity.ENGINE)) out.push(...antigravity.recentTranscripts({ days: d, limit: 5000 }));
    for (const h of await readHeadlessList()) if (want(h.engine)) out.push({ engine: h.engine, kind: 'headless', id: h.id, name: h.name ?? null, status: h.status, sessionId: h.sessionId ?? null, threadId: h.threadId ?? null, cwd: h.cwd ?? null, mtime: h.startedAt ? new Date(h.startedAt).toISOString() : null });
  }
  out.sort((a, b) => ((a.mtime ?? '') < (b.mtime ?? '') ? 1 : -1));
  // What each Claude or Codex file is (headless run, reflection, codex exec...) comes from its head: read for every
  // candidate when kind filters on it, else only for the page.
  const withHead = async (e) => {
    if (!e.head) return e;
    const { head, ...rest } = e;
    try { return { ...rest, ...(head === 'claude' ? await tx.claudeHead(e.path) : await tx.codexHead(e.path)) }; } catch { return rest; }
  };
  const total = out.length;
  const page = kind ? (await Promise.all(out.map(withHead))).filter((e) => e.kind === kind).slice(0, n) : await Promise.all(out.slice(0, n).map(withHead));
  return { host: hostname(), days: d, matched: kind ? undefined : total, transcripts: page };
}

/**
 * Where a message to a Claude session that is not live goes instead: its handoff chain's live successor
 * (core/lineage.js), plus state, why the session itself cannot take it. null when that does not apply: the session
 * runs, or is not a Claude session. findSession returns a running session ahead of any other that matches, so a
 * target it returns that does not run means none that answers to id does. Only a full session id narrows the chains
 * to that session's own; a name or prefix is looked up across every chain, beside every session listed under it, so
 * one that names several sessions is not narrowed to whichever the lookup found first.
 */
async function handoffSuccessor(id, s) {
  if (s ? s.engine !== 'claude' || s.headless || claude.running(s) : grok.isGrokTarget(id) || openclaw.isManagerId(id)) return null;
  const state = !s ? 'session not found' : !s.socket ? 'no messaging socket' : 'process not alive';
  const exact = s?.sessionId === id;
  let r;
  try {
    const answering = s && !exact ? (await claude.listSessions()).filter((x) => x.sessionId === id || x.name === id || x.sessionId.startsWith(id)).map((x) => ({ id: x.sessionId, name: x.name ?? null })) : [];
    r = await lineage.successor(id, { sessionId: exact ? id : null, answering, registry: await claude.listRegistry() });
  } catch (e) { return { to: null, note: `the handoff chains could not be read, so nothing was redirected (${e.message})`, candidates: [], state }; }
  if (!r.to && !r.note) return null;
  return { ...r, state };
}
/** An error message with what the target's handoff chain holds, when it is in one. */
const withNote = (message, handoff) => (handoff?.note ? `${message}; ${handoff.note}` : message);

/**
 * A value from this process's memory cache only, never loaded or joined to a load in flight: null when it holds no copy
 * (or one older than maxAgeMs). The daemon, which every MCP and CLI call goes through when it runs, holds the board's
 * rows; a lookup that must not open an ssh connection (a hint in an error) reads them through this.
 */
function cachedOnly(key, maxAgeMs = 24 * 3600_000) {
  const p = cache.peek(key);
  return p && p.value !== undefined && p.meta.age <= maxAgeMs ? p.value : null;
}

/**
 * Live sessions named by id (or an id prefix of 4+ characters, or a name) on other hosts, from the board's cached
 * per-host rows (fleet.host, hostSummary): no ssh, so an error can say where a session is without a slow fan-out.
 * Hosts in exclude are skipped (the host already asked). seenAgoS is how long ago those rows were read (asOf when
 * the row has one). A failed refresh keeps the sessions and stamps ts with the failure, which is not that read.
 * [{ host, route, id, name, engine, status, seenAgoS }]
 */
export async function elsewhereFromCache(id, { exclude = [] } = {}) {
  const want = typeof id === 'string' ? id.trim() : '';
  if (!want) return [];
  let known = [];
  try { known = await hosts.knownHosts(); } catch { /* no fleet file: this host's own copy only */ }
  const skip = new Set(exclude.map((x) => String(x || hosts.LOCAL)));
  const routes = [hosts.LOCAL, ...known.map((h) => h.name).filter((n) => n !== hosts.LOCAL)];
  const out = [];
  for (const route of routes) {
    if (skip.has(route)) continue;
    const v = cachedOnly(cache.keyFor('fleet.host', {}, { host: route }));
    for (const row of Array.isArray(v?.sessions) ? v.sessions : []) {
      if (!row?.live || endedStatus(row.status)) continue;
      const sid = String(row.id ?? row.sessionId ?? row.threadId ?? '');
      if (!(sid === want || (typeof row.name === 'string' && row.name === want) || (want.length >= 4 && sid.startsWith(want)))) continue;
      const readAt = Date.parse(v.asOf ?? v.ts ?? '');
      out.push({ host: route === hosts.LOCAL ? hosts.localShortName() : route, route, id: sid, name: row.name ?? null, engine: row.engine ?? null, status: row.status ?? null, seenAgoS: Number.isFinite(readAt) ? Math.max(0, Math.round((Date.now() - readAt) / 1000)) : null });
      if (out.length >= 5) return out;
    }
  }
  return out;
}

/** An error message (from host onHost) with where else the board last saw a session of that id or name live, when it did. */
function withElsewhere(message, elsewhere, onHost = hosts.localShortName()) {
  if (!elsewhere?.length) return message;
  const one = (e) => `${e.name ? `"${e.name}" ` : ''}(${e.engine ?? 'session'} ${e.id}${e.status ? `, ${e.status}` : ''}) on ${e.host}${e.seenAgoS !== null ? ` as of ${e.seenAgoS}s ago` : ''}: resend with ${e.route === hosts.LOCAL ? 'no host (it is this machine)' : `host "${e.route}"`}`;
  return `${message} (asked ${onHost}); the board last saw a live session ${elsewhere.map(one).join('; and ')}`;
}

/**
 * A slash command sent through a Claude Code session's inbox (its UDS socket) arrives as a user message, not as a
 * command typed into its prompt: /goal, /compact or /model would be read as words. The send stands (it may be meant
 * as text); the result says so and how to run it instead.
 */
function slashWarning(s, text) {
  if (s?.engine !== 'claude' || s.headless || typeof text !== 'string' || !text.trimStart().startsWith('/')) return null;
  const cmd = text.trimStart().split(/\s/)[0];
  const where = s.tmux ? ` (its window is ${windowOf(s.tmux)})` : '';
  return `${cmd} was delivered through the session's inbox as plain user text: Claude Code does not run a slash command that arrives this way. To run it, type it into the session's tmux pane with drover_tmux_send / tmux.send${where}.`;
}

// A tmux target that names a window or pane itself: "work:3", "work:@12", "%7".
const WINDOW_TARGET = /^(?:[A-Za-z0-9_.-]+:@?\d+|%\d+)$/;
const windowOf = (t) => String(t).replace(/\.%\d+$/, '');

/**
 * Every way a tmux target names its pane on this host: as given, its window without the pane, by window index
 * ("work:3") and by window id ("work:@12"), each with the pane ("work:@12.%40"), and the pane alone ("%40"). The pane
 * is the one keys sent to the target land in: the one it names, else its window's active pane. A target tmux does not
 * know keeps the spellings that need no lookup.
 */
export async function targetSpellings(target) {
  const given = String(target ?? '');
  const out = new Set([given, windowOf(given)]);
  let pane = given.match(/(%\d+)$/)?.[1] ?? null;
  const wins = await tmux.listWindows().catch(() => []);
  let w = wins.find((x) => x.target === windowOf(given) || `${x.session}:${x.windowId}` === windowOf(given)) ?? null;
  if (!w && pane) {
    // A pane alone: its window, whichever of its panes it is (a window lists only its active one).
    const p = (await tmux.paneTtys().catch(() => [])).find((x) => x.paneId === pane);
    w = (p && wins.find((x) => `${x.session}:${x.windowId}` === p.window)) ?? wins.find((x) => x.paneId === pane) ?? null;
  }
  if (w) {
    pane ??= w.paneId || null;
    for (const win of [w.target, `${w.session}:${w.windowId}`]) { out.add(win); if (pane) out.add(`${win}.${pane}`); }
  }
  if (pane) out.add(pane);
  return [...out].filter(Boolean);
}

/** The live Claude sessions whose registry row names one of these spellings of a pane (targetSpellings). */
async function sessionsOnPane(spellings) {
  const panes = new Set(spellings.filter((t) => /%\d+$/.test(t)));
  if (!panes.size) return [];
  const rows = await claude.listRegistry().catch(() => []);
  return rows.filter((x) => x.alive !== false && x.sessionId && x.tmux && (panes.has(x.tmux) || panes.has(x.tmux.match(/(%\d+)$/)?.[1] ?? ''))).map((x) => x.sessionId);
}

/** Whether the prompt a hold names is still asked: a request the hooks handed over until it is settled (even once its session's history dropped it); any other prompt, or a request this daemon does not know (it restarted), cannot be ruled out. */
function promptAsked(hash) {
  if (!requests.REQUEST_ID.test(String(hash ?? ''))) return true;
  return requests.requestState(hash) !== 'settled';
}

/**
 * Of the prompt ids holds name (a hold with no pane: its hash is the prompt's id), what this machine can say about
 * each, as a Map id -> still asked: a request its hooks handed over, until it is settled (promptAsked); a Hermes
 * prompt, while the gateway of a Hermes session among sessionIds holds it (read now, hermes.pendingPrompts). An id it
 * cannot judge (a gateway that cannot be read, a prompt of no session named) is left out: it may still be asked.
 */
async function promptsAskedHere(ids, sessionIds = []) {
  const out = new Map(), other = [];
  for (const id of ids) {
    if (requests.REQUEST_ID.test(id)) out.set(id, promptAsked(id));
    else other.push(id);
  }
  if (!other.length || !sessionIds.length || !hermes.configured()) return out;
  const pending = new Set();
  let read = false;
  for (const sid of [...new Set(sessionIds)].slice(0, 8)) {
    const s = await hermes.findSession(sid).catch(() => null);
    if (!s) continue;
    const held = await hermes.pendingPrompts(s).catch(() => null);
    if (held === null) return out;   // one of them cannot be read: none of their prompts is ruled out
    read = true;
    for (const p of held) pending.add(p);
  }
  if (read) for (const id of other) out.set(id, pending.has(id));
  return out;
}
/** promptsAskedHere as answerBlock's asked: an id this machine cannot judge may still be asked. */
async function askedHere(sessionIds, host) {
  const known = await promptsAskedHere(delegateItems.heldPrompts(host), sessionIds);
  return (id) => (known.has(id) ? known.get(id) : true);
}

/**
 * Why actor may not act on the dialog a pane shows, or null: the owner's delegate holds it, or sent it on to the owner
 * (core/delegate-items.js answerBlock). The hold is filed under the pane as its alert named it ("work:3"), or under the
 * session (a prompt a session reported names no pane); it is looked up under every spelling of the pane
 * (targetSpellings) and under the session: the one given (or every one of sessionIds: the ids one session goes by),
 * else every live session the registry places in that pane. With no pane (target null) it is the session's alone: a
 * prompt its engine holds (a Hermes approval or question). expect and dialog are the screen the caller acts on; since
 * leaves out holds filed before a request's dialog came up; unplaced: the session's pane cannot be found. When no
 * dialog is held anywhere, nothing is looked up.
 */
async function delegateHold(target, actor, { expect, dialog, since, sessionId, sessionIds: ids = [], unplaced = false } = {}) {
  if (isReservedActor(actor) || !delegateItems.holding()) return null;
  const targets = target ? await targetSpellings(target) : [];
  const named = [...new Set([sessionId, ...ids].filter(Boolean))];
  const sessionIds = named.length ? named : await sessionsOnPane(targets);
  return delegateItems.answerBlock(null, actor, expect, { targets, sessionIds, dialog, since, unplaced, asked: await askedHere(sessionIds) });
}

/**
 * The hold, for a key pressed on a pane (raw keys, a forced paste, a key on its dialog): it applies while a dialog is
 * on the pane, checked against the screen that shows now, so a dialog drawn again (a resize) is still the one held.
 * A pane with no dialog holds nothing (Escape to stop a turn is not held); a pane that cannot be read is held as if
 * it showed the dialog.
 */
async function delegateHoldOnScreen(target, actor) {
  if (isReservedActor(actor) || !delegateItems.holding()) return null;
  const shown = await screenFacts(target);
  return shown?.none ? null : delegateHold(target, actor, shown ?? {});
}

/** What a pane shows, for a hold: null when it cannot be read, none when nothing on it is held (no dialog, no held message), else the screen's hash (expect) and its dialog's sig. */
async function screenFacts(target) {
  const text = await tmux.capture(target, { lines: tmux.SCREEN_LINES }).catch(() => null);
  if (text == null) return null;
  if (tmux.classifyScreen(text).state !== 'dialog' && !tmux.heldMessage(text)) return { none: true };
  return { expect: tmux.screenHash(text), dialog: delegateItems.sig(text) };
}

// ------------------------------------------------------------------ holds on another host's panes
// The owner's delegate runs on the hub, which files every hold under the host of the pane it is about
// (core/delegate-items.js). A key the hub sends to another host is pressed there, where no hold is filed, so before
// it sends one the hub asks that host where the act would land and what that pane shows now (delegates.holdFacts,
// read only) and checks its own holds for that host on the answer, as it does for a pane of its own. An agent that
// calls the daemon on the pane's own host is not seen here: only acts sent through the hub are.

/** The acts that press something on a pane, as another host is sent them; what each lands on is read there (holdFacts). */
const HELD_ACTS = new Set(['tmux.answer', 'tmux.keys', 'tmux.send', 'sessions.answer', 'agents.answer', 'agents.keys', 'agents.interrupt', 'agents.send']);
const HOLD_KINDS = new Set(['none', 'screen', 'request']);

/**
 * Where an act the hub is about to send here would land, found as the act finds it, and what a hold on it needs,
 * read now. kind screen: a key, keys or a forced paste on a pane (targets: every spelling of it; sessionIds: the
 * sessions in it; screen: screenFacts, null when it cannot be read). kind request: an answer by request id (the
 * request's session and pane; since: when it was asked, less 5 s; unplaced: its pane cannot be found). kind none: the
 * act presses nothing a hold covers here (a paste that refuses a dialog, an agent or session with no pane, which then
 * fails there too). asked: of the prompt ids given (ids), each this machine can judge, whether it is still asked
 * (promptsAskedHere: a request, or a prompt a Hermes session there holds, under the act's sessions and sessionIds).
 * With no op, asked alone (the hub's sweep, which lets a hold go once its prompt is not asked any more). The op adds
 * machine: this machine's own names (hosts.selfNames). Read only.
 */
async function holdFacts({ op, args = {}, ids = [], sessionIds = [] } = {}) {
  const want = (Array.isArray(ids) ? ids : []).map(String).filter((id) => id && id.length <= 200).slice(0, 100);
  const f = op == null || op === '' ? { kind: 'none' } : await actFacts(op, args && typeof args === 'object' ? args : {});
  const named = Array.isArray(sessionIds) ? sessionIds.map(String).filter(Boolean).slice(0, 16) : [];
  return { ...f, asked: Object.fromEntries(await promptsAskedHere(want, [...(f.sessionIds ?? []), ...named])) };
}

/** holdFacts for one act: where it would land, without asked. */
async function actFacts(op, a) {
  const none = { kind: 'none' };
  const onPane = async (target) => {
    if (!target) return none;
    const targets = await targetSpellings(target);
    return { kind: 'screen', targets, sessionIds: await sessionsOnPane(targets), screen: await screenFacts(target) };
  };
  // As answerRequest finds it: the session, its open request (in the process that holds them) and its pane.
  const byRequest = async (sid, byId) => {
    const sessionId = await requestSession(sid);
    const r = requests.heldHere() ? requests.openRequest(sessionId, byId ?? undefined) : null;
    const target = requests.paneOf(sessionId) ?? await answerTarget(sessionId).catch(() => null);
    return { kind: 'request', targets: target ? await targetSpellings(target) : [], sessionIds: [sessionId], ...(r ? { since: r.askedAt - 5000 } : {}), unplaced: !target };
  };
  const requestOf = (x) => (typeof x.request === 'string' && x.request ? x.request : typeof x.expect === 'string' && requests.REQUEST_ID.test(x.expect) ? x.expect : null);
  // A prompt its engine holds (a Hermes approval or question) is drawn in no pane: a hold on it is filed under the
  // session alone (core/notify.js), by the ids the session goes by. question: a message would answer it (hermes.send).
  const inEngine = (ids, extra = {}) => ({ kind: 'request', targets: [], sessionIds: [...new Set(ids.filter(Boolean))], unplaced: false, ...extra });
  // A key, as sessions.answer presses it: a Hermes session's prompt through its gateway, else the session's own pane.
  const byKey = async (sid) => {
    const hs = await hermesToAnswer(sid);
    return hs ? inEngine([hs.id, sid]) : onPane(await answerTarget(sid).catch(() => null));
  };
  switch (op) {
    case 'tmux.answer': case 'tmux.keys': return onPane(str(a.target, 'target'));
    // Unforced, a paste refuses a dialog (tmux.send): only a forced one can answer it.
    case 'tmux.send': return a.force ? onPane(str(a.target, 'target')) : none;
    case 'sessions.answer': {
      const sid = str(a.id, 'id', { max: 200 });
      const byId = requestOf(a);
      if (byId || a.decision || a.answers != null) return byRequest(sid, byId);
      // A key: a Hermes session's prompt, held by its gateway, else the session's own pane. Any other session with no
      // pane (Codex, headless) is refused there: it presses nothing.
      return byKey(sid);
    }
    // A message to a Hermes session answers the question it waits on (hermes.send); sent as a turn of its own (turn)
    // it does not. Any other message touches no dialog.
    case 'sessions.message': {
      const s = await sessionById(str(a.id, 'id', { max: 200 })).catch(() => null);
      return s?.engine === hermes.ENGINE ? inEngine([s.sessionId, s.id], { question: true }) : none;
    }
    case 'agents.answer': case 'agents.keys': case 'agents.interrupt': case 'agents.send': {
      const h = await agentsApi.find(a.id).catch(() => null);
      if (!h) return none;   // not here: the act fails there too
      if (op === 'agents.send') {
        if ((a.force === true || a.force === 'true') && h.target) return onPane(h.target);
        return h.engine === hermes.ENGINE && h.kind === 'session' ? inEngine([h.sessionId, h.id], { question: true }) : none;
      }
      // An interrupt of an agent with no pane goes through its engine (headless, Hermes, a Codex thread): it presses
      // nothing on a pane, and a hold filed under its session holds it while the agent waits on a prompt
      // (engineInterrupt: a working agent's interrupt ends no prompt). Since: the prompt its hook holds was asked.
      if (op === 'agents.interrupt' && !h.target) {
        if (!h.sessionId) return none;
        const d = await agentsApi.describe(h, { read: false }).catch(() => null);
        if (d && d.row.state !== 'blocked') return none;
        const askedAt = Date.parse(h.session?.request?.askedAt ?? '');
        return { kind: 'request', targets: [], sessionIds: [h.sessionId], unplaced: false, ...(Number.isFinite(askedAt) ? { since: askedAt - 5000 } : {}) };
      }
      if (op !== 'agents.answer') return onPane(h.target);
      // As agents.answer goes: by request id through sessions.answer; a key on a session with no pane, or on a
      // prompt its engine holds, through sessions.answer too; else tmux.answer on its pane.
      const byId = h.sessionId ? requestOf(a) : null;
      if (byId || a.decision || a.answers != null) return h.sessionId ? byRequest(h.sessionId, byId) : none;
      if ((h.kind === 'session' && !h.target) || (h.session?.dialog && h.session?.hash)) return byKey(h.sessionId ?? h.id);
      return onPane(h.target);
    }
    default: throw new Error(`delegates.holdFacts: ${op} presses nothing a hold covers`);
  }
}

/**
 * Which machine each name in this machine's lists is (lower case name -> that machine's fleet name): a fleet-hosts.txt
 * line is a machine of its own, and a fleet catalog entry ties its name, ssh alias and aliases to one. Any other ssh
 * alias (one more route to a fleet machine, a one-off) and a name a machine gives itself are placed by nothing here.
 */
async function fleetPlaces() {
  const [fleet, cat] = await Promise.all([hosts.fleetHosts().catch(() => []), placement.loadCatalog().catch(() => ({ hosts: [] }))]);
  const place = new Map(fleet.map((n) => [n.toLowerCase(), n.toLowerCase()]));
  for (const h of cat.hosts ?? []) { const names = placement.hostNames(h); for (const n of names) place.set(n, names[0]); }
  return place;
}

/** Every name of the machine host reaches: host, the names that machine gives itself (own), and every name the fleet's lists place on the same machine as any of them. */
function machineNames(host, own, place) {
  const names = new Set([host, ...(Array.isArray(own) ? own.slice(0, 16) : [])].filter((n) => typeof n === 'string' && n && n.length <= 80).map((n) => n.toLowerCase()));
  const machines = new Set([...names].map((n) => place.get(n)).filter(Boolean));
  for (const [n, m] of place) if (machines.has(m)) names.add(n);
  return [...names];
}

/**
 * Why actor may not do op on host now, or null: the hub's check of its delegate's holds for that host, on what that
 * host says the act would land on (holdFacts). A hold is the machine's, whatever name it was filed under: the host is
 * asked while the hub holds a dialog under a name that may be that machine's, and its holds are matched on every name
 * of it (machineNames: the names it gives itself in its reply, and the ones the fleet's lists tie to them). Two names
 * the fleet's lists place on different machines are never one machine, so nothing is asked of a host while every hold
 * is placed on another one, and nothing at all while the hub holds nothing elsewhere. A host that cannot say (its
 * Drover predates holdFacts, or it does not answer) is refused while a hold may be on it.
 */
async function remoteHold(host, op, args = {}) {
  const actor = args.actor ?? OWNER;
  if (!HELD_ACTS.has(op) || isReservedActor(actor)) return null;
  // An unforced paste or send never types over a dialog there: nothing to ask (a message that would answer a question
  // an engine holds is remoteQuestion's).
  if ((op === 'tmux.send' && !args.force) || (op === 'agents.send' && !(args.force === true || args.force === 'true'))) return null;
  const where = await heldThere(host);
  if (!where) return null;
  const { place, maybe, on } = where;
  const { host: _h, ...rest } = args;
  let f;
  try { f = await callOn(host, 'delegates.holdFacts', { op, args: rest, ids: delegateItems.heldPrompts(maybe) }, dispatchLocal, { timeoutMs: 25_000 }); }
  catch (e) {
    const why = /unknown op delegates\.holdFacts/.test(e?.message ?? '') ? `its Drover predates delegates.holdFacts: update Drover there (${UPDATE_HINT})` : String(e?.message ?? e).slice(0, 160);
    return `refused: the owner's delegate holds a dialog ${on}, and ${host} cannot say which pane this would act on (${why}); until it can, only the owner acts on its dialogs`;
  }
  if (!f || typeof f !== 'object' || !HOLD_KINDS.has(f.kind)) return `refused: the owner's delegate holds a dialog ${on}, and ${host} did not say which pane this would act on; only the owner acts on its dialogs`;
  // A message that would answer a question an engine holds goes in as a turn of its own instead (remoteQuestion).
  if (f.kind === 'none' || f.question) return null;
  const names = machineNames(host, f.machine, place);
  const asked = (id) => (f.asked && Object.hasOwn(f.asked, id) ? f.asked[id] !== false : true);
  const targets = Array.isArray(f.targets) ? f.targets.map(String) : [], sessionIds = Array.isArray(f.sessionIds) ? f.sessionIds.map(String) : [];
  if (f.kind === 'request') return delegateItems.answerBlock(null, actor, undefined, { host: names, targets, sessionIds, since: Number.isFinite(f.since) ? f.since : undefined, unplaced: Boolean(f.unplaced), asked });
  if (f.screen?.none) return null;
  return delegateItems.answerBlock(null, actor, f.screen?.expect, { host: names, targets, sessionIds, dialog: f.screen?.dialog, asked });
}

/**
 * The hub's holds that may be on host: { place, maybe (the names they were filed under), on (how a refusal names
 * where) }, or null when the hub holds nothing that machine could be (remoteHold).
 */
async function heldThere(host) {
  const held = delegateItems.heldHosts();
  if (!held.length) return null;
  const place = await fleetPlaces();
  const key = String(host).toLowerCase(), mine = place.get(key);
  const maybe = held.filter((h) => h === key || !mine || !place.has(h) || place.get(h) === mine);
  if (!maybe.length) return null;
  const on = maybe.every((h) => h === key || (mine && place.get(h) === mine)) ? `on ${host}` : `that may be on ${host} (held under ${maybe.join(', ')})`;
  return { place, maybe, on };
}

/** What a message that went in as a turn of its own, past a held question, says (sessions.message, remoteQuestion). */
const HELD_TURN_NOTE = 'the owner\'s delegate holds what this session asks: the message went in as a turn of its own, queued behind it, not as its answer';
/** The messages that answer a question a Hermes session waits on there (hermes.send), unless sent as a turn of their own. */
const QUESTION_ACTS = new Set(['sessions.message', 'agents.send']);

/**
 * Whether a message the hub sends to host would answer a question a Hermes session there waits on that the hub's
 * delegate holds (holdFacts: kind request with question). Such a message is sent as a turn of its own (turn: true),
 * which Drover on that host queues behind the question; a host that cannot say (its Drover predates this, or it does
 * not answer) is sent the message as before, since only a Hermes question is answered by one.
 */
async function remoteQuestion(host, op, args = {}) {
  const actor = args.actor ?? OWNER;
  if (!QUESTION_ACTS.has(op) || isReservedActor(actor)) return false;
  const where = await heldThere(host);
  if (!where) return false;
  const { host: _h, ...rest } = args;
  const f = await callOn(host, 'delegates.holdFacts', { op, args: rest, ids: delegateItems.heldPrompts(where.maybe) }, dispatchLocal, { timeoutMs: 25_000 }).catch(() => null);
  if (!f || f.kind !== 'request' || !f.question) return false;
  const asked = (id) => (f.asked && Object.hasOwn(f.asked, id) ? f.asked[id] !== false : true);
  const sessionIds = Array.isArray(f.sessionIds) ? f.sessionIds.map(String) : [];
  return Boolean(delegateItems.answerBlock(null, actor, undefined, { host: machineNames(host, f.machine, where.place), sessionIds, asked }));
}

const NO_PANE = 'this session has no tmux pane; reply with a message instead';
/**
 * The window a session's dialog is on: a window target as given, else a Claude session's registry tmux field. Only
 * Claude sessions name their pane; any other session (Codex, headless, the manager, a bot) is answered with a message,
 * except a Hermes prompt, which its gateway answers (sessions.answer).
 */
/**
 * Answer a request a hook holds for session sid (core/requests.js), or null when the call is not one (a key on a screen
 * dialog: the key path answers it). By id: request, or expect when it is a request id (a client that pressed a key on
 * the request's card), with decision or answers, or a key the request's card maps. The delegate hold is checked first,
 * as it is for a key: a dialog the owner's delegate holds, or sent on to the owner, is not another agent's to answer by
 * any route. When no hook holds the request any more, the answer is typed into the dialog if it is still on screen.
 */
async function answerRequest(sid, { key, expect, request, decision, message, answers, interrupt, actor = OWNER }) {
  const byId = typeof request === 'string' && request ? request : typeof expect === 'string' && requests.REQUEST_ID.test(expect) ? expect : null;
  if (!byId && !decision && answers == null) return null;
  // The hook posts to the daemon: another process (the CLI, an MCP server, a peer's rpc) sends the answer there.
  if (!requests.heldHere()) return preferDaemon('sessions.answer', { id: sid, key, expect, request, decision, message, answers, interrupt, actor }, () => ({ ok: false, refused: true, unsent: true, reason: 'no Drover daemon on this machine holds requests: answer the dialog with a key' }));
  const sessionId = await requestSession(sid);
  const r = requests.openRequest(sessionId, byId ?? undefined);
  if (!r) return requests.answer(sessionId, byId, {});   // the refusal that says why (settled, unknown, several open)
  // Its pane: the one its registry row named (the registry watch), else looked up.
  const target = requests.paneOf(sessionId) ?? await answerTarget(sessionId).catch(() => null);
  // By id no screen is needed, so the hold is what stops another agent: holds filed since this dialog came up (one
  // from before was about another dialog), under its pane or the session. When its pane cannot be found, a hold
  // filed under a pane no session was tied to may be this one: only the owner (or the delegate) answers then.
  const blocked = await delegateHold(target, actor, { since: r.askedAt - 5000, sessionId, unplaced: !target });
  if (blocked) return { ok: false, refused: true, held: true, request: r.id, reason: target ? blocked : `${blocked} (this session's pane cannot be found, so a dialog the delegate holds on a pane no session was tied to may be this one)` };
  const d = decision || answers != null ? { decision, message, answers, interrupt } : requests.decisionForKey(r, String(key ?? ''));
  if (!d) return { ok: false, refused: true, request: r.id, reason: `${key} does not answer this request: ${r.kind === 'question' ? 'a digit picks an option, Escape dismisses it' : '1, y or Enter allows; 2, n or Escape denies'}` };
  const res = requests.answer(sessionId, r.id, { ...d, by: actor });
  const to = { kind: 'claude', host: hosts.localShortName(), id: sessionId };
  if (res.ok) {
    await events.append({ type: 'message', to, text: `[${res.decision === 'allow' && d.answers ? 'answered' : res.decision}] ${r.tool}: ${r.summary}`, delivery: { ok: true, via: 'hook', request: r.id } }, { actor });
    return { ...res, ...(target ? { target: windowOf(target) } : {}) };
  }
  if (!res.keys) return { ...res, request: r.id };
  // No hook waits on it (its wait ran out, or the daemon restarted): the dialog's own keys, if it is still on screen.
  if (r.kind === 'question' && !requests.keysFor(res.request, res.decision)) return { ok: false, refused: true, request: r.id, reason: 'this answer cannot be typed into the dialog (several questions, or a multi-select): answer it in the pane' };
  if (!target) return { ok: false, refused: true, request: r.id, reason: 'no hook holds this request any more, and the session has no pane to type the answer into' };
  // Several dialogs may wait in turn (background agents): the key goes to this request's dialog only, and only to the
  // screen that was checked (expect: its hash), so a dialog drawn in its place meanwhile is not answered either.
  const text = await tmux.capture(target, { lines: tmux.SCREEN_LINES }).catch(() => null);
  if (text == null) return { ok: false, refused: true, request: r.id, reason: 'the session\'s pane cannot be read: answer the dialog there' };
  const region = tmux.dialogRegion(text);
  // No dialog on screen this once (a redraw, copy mode, or it was answered there): the request stays open, and the
  // pane settles it when it shows the agent moved on (requests.js, the screen as a backstop), not one read.
  if (!region) return { ok: false, refused: true, reason: 'no dialog is on screen now: if it was answered in the pane, the request closes by itself', via: 'keys', request: r.id, target: windowOf(target) };
  if (!requests.dialogIs(r, region)) return { ok: false, refused: true, request: r.id, dialog: { question: region.question, options: region.options }, reason: 'the dialog on screen is not this request (another waits before it, or it cannot be told apart): answer that one first, or read the pane' };
  const keys = requests.keysFor(res.request, res.decision, region);
  if (!keys) return { ok: false, refused: true, request: r.id, dialog: { question: region.question, options: region.options }, reason: 'no option on this dialog allows it once without loosening later prompts: answer it in the pane' };
  const out = await local['tmux.answer']({ target, key: keys[0], expect: tmux.screenHash(text), actor });
  // That request alone: another may wait its turn (background agents).
  if (out.ok) requests.settle(sessionId, 'answered with keys', { only: r.id });
  return { ...out, via: 'keys', request: r.id, target: windowOf(target) };
}

/** The session an answer by request id names: one with an open request, else a window's live registry row, else a session found by id or name; else the id as given. */
async function requestSession(sid) {
  if (requests.openRequest(sid)) return sid;
  if (WINDOW_TARGET.test(sid)) {
    const w = windowOf(sid);
    const r = (await claude.listRegistry().catch(() => [])).find((x) => x.alive !== false && x.tmux && (windowOf(x.tmux) === w || x.tmux.endsWith(`.${sid}`)));
    return r?.sessionId ?? sid;
  }
  const s = await claude.findSession(sid).catch(() => null);
  return s?.sessionId ?? sid;
}

async function answerTarget(id) {
  if (WINDOW_TARGET.test(id)) return id;
  const s = await claude.findSession(id);
  // The session's own pane ("work:@12.%40"), not its window's active one: a split window has more than one.
  if (s) { if (!s.tmux) throw new Error(NO_PANE); return s.tmux; }
  // An Antigravity session draws its dialog in its tmux pane, like a Claude one — but answered only at the pane its
  // own process holds (verified by pid), never the listing's cwd heuristic, which can name another session's window.
  const a = antigravity.configured() ? await antigravity.findSession(id).catch(() => null) : null;
  if (a) { const target = await antigravity.verifiedPane(a).catch(() => null); if (!target) throw new Error(NO_PANE); return target; }
  if (await sessionById(id)) throw new Error(NO_PANE);
  throw new Error('session not found');
}

/**
 * An engine call that failed before anything reached the engine, or anything judged it: agents.interrupt presses
 * Escape in the pane instead. A refusal some path judged (a hook's request settled, the dialog on screen is another
 * one) is never one: Escape there would deny what is on screen.
 */
const unsent = (message) => Object.assign(new Error(message), { unsent: true });
/** What stops a headless session's turn, by engine (core/launch.js headlessInterrupt). */
const HEADLESS_HOW = { claude: 'control_request', hermes: 'session.interrupt', codex: 'turn/interrupt' };

/**
 * How the engine that runs agent h (a handle of core/agents.js) stops its turn, when it has a way this process reaches,
 * else null, and agents.interrupt presses Escape in its pane where it has one. A request its hook holds is denied with
 * interrupt, which ends the turn (a Claude Code session, while that request is open); a headless session gets its
 * engine's own interrupt (core/launch.js headlessInterrupt); a Hermes session its gateway's session.interrupt; a Codex
 * thread this process's app-server runs, turn/interrupt. A Codex TUI in tmux is none of these: its pane is how it is
 * stopped. { how, run({ actor, blocked }) }: run resolves { ok: true, how } once the engine took it (via: 'pane', how:
 * 'keys' when a request no hook holds any more was denied with its dialog's own key), { ok: false, refused: true, held:
 * true, reason } when the owner's delegate holds the prompt the agent waits on (blocked: it waits on one), and { ok:
 * false, refused: true, reason } when the request path judged it and refused (the dialog on screen is another one);
 * it throws when the engine call failed, with unsent set only when nothing reached the engine or judged the call.
 */
function engineInterrupt(h) {
  const s = h?.session;
  if (!s || s.live === false || s.alive === false) return null;
  // A forced interrupt of an agent that waits on a prompt ends that prompt too: held as a key on it would be.
  const guarded = (how, fn) => ({
    how,
    async run({ actor = OWNER, blocked = false } = {}) {
      const why = blocked ? await delegateHold(h.target, actor, { sessionId: h.sessionId }) : null;
      if (why) return { ok: false, refused: true, held: true, reason: why };
      return { ok: true, how, ...(await fn()) };
    },
  });
  const engine = s.engine ?? 'claude';
  if (s.headless) return guarded(HEADLESS_HOW[engine] ?? 'headless', async () => ({ how: (await interruptHeadless(s.id))?.how ?? HEADLESS_HOW[engine] ?? 'headless' }));
  if (engine === 'claude' && s.request?.id && h.sessionId) {
    return {
      how: 'hook',
      async run({ actor = OWNER } = {}) {
        const res = await answerRequest(h.sessionId, { request: s.request.id, decision: 'deny', message: 'Stopped from Drover', interrupt: true, actor });
        // No hook held it any more: its dialog's own key denied it, in the pane.
        if (res?.ok) return res.via === 'keys' ? { ok: true, via: 'pane', how: 'keys', request: s.request.id } : { ok: true, how: 'hook', request: s.request.id };
        if (res?.held) return { ok: false, refused: true, held: true, request: s.request.id, reason: res.reason };
        // Only a call nothing took or judged falls back to Escape in the pane (no daemon here holds requests).
        if (!res || res.unsent) throw unsent(res?.reason ?? 'its hook did not take the answer');
        // Judged and refused (the request settled, the dialog on screen is another one, its pane cannot be read):
        // Escape now would land on whatever is on screen.
        return { ok: false, refused: true, request: s.request.id, reason: res.reason ?? 'its hook did not take the answer', ...(res.dialog ? { dialog: res.dialog } : {}) };
      },
    };
  }
  if (engine === hermes.ENGINE) {
    return guarded('session.interrupt', async () => {
      if (!(await hermes.gatewayFor(s.home ?? hermes.rootHome()).catch(() => null))) throw unsent('no Hermes gateway runs this session');
      await hermes.interrupt(s);
      return {};
    });
  }
  if (engine === 'codex' && s.threadId && codex.ownsThread(s.threadId)) return guarded('turn/interrupt', async () => { await codex.interruptTurn(s.threadId); return {}; });
  return null;
}

/**
 * Board data keeps the sessions a board or the alert detector reads: live ones, and dead Claude and headless ones (a
 * session dying is an alert). A Codex thread that is not loaded is neither: 189 of them with their first prompts
 * were 782 KB of every 1.29 MB fleet summary (2026-10-20). A preview is cut to 200 chars either way.
 */
/**
 * fleet.summary for a reader that holds the answer in a conversation (an agent over MCP): the whole board measured
 * 414 KB on 2026-12-16, and Claude Code could not take it in 21 of 24 calls. Per host: its state and freshness, the
 * counts, each session in one short row (id, name, engine, status, tmux, cwd, statusUpdatedAt), the windows that wait
 * on someone (a dialog on screen, a held message) and the stalls as they are. Screens, tails and every other window
 * are left out: tmux.windows and tmux.capture have them. Pure.
 */
export function compactFleet(full) {
  const text = (v, n) => (typeof v === 'string' ? (v.length > n ? v.slice(0, n - 1) + '…' : v) : undefined);
  const row = (s) => Object.fromEntries(Object.entries({
    id: s.sessionId ?? s.id ?? s.threadId, name: text(s.name ?? s.preview, 80), engine: s.engine ?? s.kind, status: s.status, tmux: s.tmux, cwd: s.cwd,
    statusUpdatedAt: s.statusUpdatedAt ?? s.updatedAt, ...(s.live === false ? { live: false } : {}), ...(s.headless ? { headless: true } : {}),
  }).filter(([, v]) => v !== undefined && v !== null));
  const hostsOut = (full?.hosts ?? []).map((h) => {
    const windows = Array.isArray(h.windows) ? h.windows : [];
    const waits = windows.filter((w) => w?.held || w?.screen?.state === 'dialog')
      .map((w) => Object.fromEntries(Object.entries({ target: w.target, name: text(w.name, 60), state: w.held ? 'held' : 'dialog', sessionId: w.agent?.sessionId, question: text(w.dialog?.question, 200) }).filter(([, v]) => v !== undefined && v !== null)));
    return {
      host: h.host, ok: h.ok !== false, ms: h.ms, ts: h.ts, ...(h.stale ? { stale: true, asOf: h.asOf } : {}), ...(h.fallback ? { fallback: h.fallback } : {}), ...(h.error ? { error: h.error } : {}), ...(h.codexError ? { codexError: h.codexError } : {}),
      counts: { sessions: (h.sessions ?? []).length, windows: windows.length },
      sessions: (h.sessions ?? []).map(row), waitingWindows: waits, stalls: h.stalls ?? [],
    };
  });
  return { ts: full?.ts, compact: true, ...(full?.notAsked?.length ? { notAsked: full.notAsked } : {}), hosts: hostsOut };
}

export function slimSessions(list = []) {
  return list.filter((s) => s.live !== false || s.engine === 'claude' || s.kind === 'headless' || s.status === 'dead')
    .map((s) => (typeof s.preview === 'string' && s.preview.length > 200 ? { ...s, preview: s.preview.slice(0, 199) + '…' } : s));
}

/**
 * What a Claude session that is not working said last, for the stall report (ui/stalls.js): reply { ts, end, ask? },
 * end its last 300 characters (a launch's completion text is looked for there), ask the line that hands the owner a
 * decision (ownerAsk). Board data (sessions.list compact) only. A transcript is read again only when it changed: the
 * board asks every 15 s, and an idle session's file does not move.
 */
const replyMemo = new Map();   // transcript path -> { size, mtimeMs, value }
const REPLY_MEMO_MAX = 500;
export async function replyBrief(file) {
  let st; try { st = await stat(file); } catch { return null; }
  const hit = replyMemo.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
  const a = await claude.askContext(file, { tailBytes: 256 * 1024 }).catch(() => null);
  const ask = a?.text ? ownerAsk(a.text, { owner: OWNER_NAME }) : null;
  // pendingAsk: a question it asked that nobody answered (AskUserQuestion with no result), whatever its status says.
  const value = a?.text || a?.pendingAsk ? { ts: a.ts ?? null, end: (a.text ?? '').slice(-300), ...(ask ? { ask } : {}), ...(a.pendingAsk ? { pendingAsk: a.pendingAsk } : {}) } : null;
  replyMemo.delete(file);
  replyMemo.set(file, { size: st.size, mtimeMs: st.mtimeMs, value });
  if (replyMemo.size > REPLY_MEMO_MAX) replyMemo.delete(replyMemo.keys().next().value);
  return value;
}
/** A report as it travels with a session or a window: its state, when, the event and what it named. */
const reportBrief = (r) => ({ state: r.state, at: r.at, event: r.event ?? null, ...(r.message ? { message: r.message } : {}), source: r.source ?? 'hook' });

/**
 * What the board needs of each session beyond its registry row, all of it structured (no pane is read here):
 *   reply        what a Claude session that is not working said last (replyBrief)
 *   pendingAsk   a question or a plan a working Claude session put to its owner and nobody answered (claude.turnBrief)
 *   activity     one line of what a working Claude session is on: its open tool call, else its last line
 *   transcriptAt when its transcript was last written (ms)
 *   report       what the session's own hooks last said (core/agent-reports.js)
 *   seenAt       when its owner last looked at it (ms): what makes a finished turn "done" or not
 */
async function withReplies(list) {
  const [reports, seen, held] = await Promise.all([agentReports.readReports().catch(() => null), agentReports.readSeen().catch(() => new Map()), heldRequests().catch(() => ({}))]);
  const baseline = seen.get('*') ?? 0;
  return Promise.all(list.map(async (s0) => {
    if (s0.live === false) return s0;
    let s = withRequest(s0, held);
    const sid = s.sessionId ?? s.id;
    const filed = agentReports.reportFor(reports, { sessionId: sid, pane: String(s.tmux ?? '').match(/\.(%\d+)$/)?.[1] });
    // A report filed under a pane belongs to whoever ran there then: not to a session that started later.
    if (filed && (filed.session || filed.at >= (Date.parse(s.startedAt ?? 0) || 0))) s = { ...s, report: reportBrief(filed) };
    const seenAt = Math.max(seen.get(sid) ?? 0, seen.get(s.id) ?? 0, baseline);
    if (seenAt) s = { ...s, seenAt };
    if (s.engine !== 'claude' || !s.transcript || s.kind === 'headless') return s;
    // Mid-turn (working, or waiting on its owner): what it is on comes from its transcript.
    if (s.status === 'busy' || s.status === 'waiting') {
      const turn = await claude.turnBrief(s.transcript).catch(() => null);
      return turn ? { ...s, transcriptAt: turn.at, ...(turn.pendingAsk ? { pendingAsk: turn.pendingAsk } : {}), ...(turn.line ? { activity: turn.line } : {}) } : s;
    }
    const reply = await replyBrief(s.transcript);
    if (!reply) return s;
    const { pendingAsk, ...said } = reply;
    return { ...s, ...(said.end ? { reply: said } : {}), ...(pendingAsk ? { pendingAsk } : {}) };
  }));
}

/**
 * The two reads behind a host's board row (hostSummary). For this machine the daemon keeps them warm (server/http.js
 * startSnapshots: the `snapshot` event), and a row built right after they were renewed reads them instead of loading
 * the same two ops again (localBoardChanged).
 */
export const BOARD_READS = Object.freeze({
  sessions: Object.freeze({ op: 'sessions.list', args: Object.freeze({ includeRecent: false, compact: true }) }),
  windows: Object.freeze({ op: 'tmux.windows', args: Object.freeze({ classify: true }) }),
});
/** The cache key of this machine's warm board read ('sessions' or 'windows'). */
export const boardReadKey = (which) => cache.keyFor(BOARD_READS[which].op, BOARD_READS[which].args);

/**
 * Something this machine's board shows changed outside an op: a bot's session (a receipt was written, an approval was
 * asked or answered), or, through the daemon's watch (core/agent-watch.js), an agent's registry status, its report or
 * a request its hook holds. The cached reads of it go (also: more op prefixes to drop with them). In the daemon, which
 * alone keeps a board, it is read again once: the two warm reads behind this host's row are renewed (one load running
 * and one waiting at most per key, core/cache.js renew) and the row is built from what they read, not loaded a second
 * time; until then their values and the row's are still served. The other hosts' rows stay: dropping them would make
 * the next board wait on every ssh. Resolves when the row is (null when nothing was read).
 */
export function localBoardChanged({ also = [] } = {}) {
  const keys = { sessions: boardReadKey('sessions'), windows: boardReadKey('windows') };
  const renewed = notifier.daemon ? Object.values(keys).filter(cache.isWarm) : [];
  cache.invalidate('sessions.', 'native.', ...also, { keep: renewed });
  if (!notifier.daemon) return Promise.resolve(null);
  const reads = { sessions: cache.kick(keys.sessions), windows: cache.kick(keys.windows) };
  const rowKey = cache.keyFor('fleet.host', {}, { host: hosts.LOCAL });
  return cache.renew(rowKey, hostRowLoader('', rowKey, reads)).catch(() => null);
}
function botsChanged() { localBoardChanged(); }
approvals._deps.changed = botsChanged;
/** Receipts were written (marked > 0): the bot's session now says less unread. Returns marked. */
function afterSeen(marked) {
  if (marked > 0) botsChanged();
  return marked;
}

/** Local implementations keyed by op name. */
export const local = {
  // ---- host facts
  async 'host.facts'() { return hosts.localFacts(); },
  async 'host.identity'() { const f = await hosts.localFacts(); return { host: f.host, identity: f.identity, node: f.node }; },
  async 'host.version'({ commit } = {}) { return version.hostVersion({ commit }); },
  async 'host.vitals'({ fresh = false } = {}) { return localVitals({ fresh: fresh === true || fresh === 'true' }); },

  // ---- tmux
  async 'tmux.windows'({ classify = true, compact, ...filters } = {}) {
    const [wins, reg] = await Promise.all([tmux.listWindows(), claude.listRegistry()]);
    // paneAgents reuses the window list just read (never a second tmux call), so it goes after the await, not inside it.
    const agy = antigravity.configured() ? await antigravity.paneAgents(wins).catch(() => []) : [];
    // Agent match: registry tmux field is "session:@win.%pane"; match on window id.
    const byWin = new Map();
    // A window that held an earlier session too: the one still running is its agent.
    for (const r of reg) { const m = r.tmux?.match(/^(.+?):(@\d+)\.(%\d+)$/); if (m && (r.alive !== false || !byWin.has(`${m[1]}|${m[2]}`))) byWin.set(`${m[1]}|${m[2]}`, r); }
    // An Antigravity session is matched by the pid holding its presence lock, else a lone antigravity pane in its cwd.
    const agyByWin = new Map();
    for (const a of agy) { const m = String(a.target).match(/^(.+?):(@\d+)$/); if (m) agyByWin.set(`${m[1]}|${m[2]}`, a); }
    const all = wins.map((w) => {
      const r = byWin.get(`${w.session}|${w.windowId}`);
      // agentPane: the pane the session itself runs in (a window can be split), which is the one read and answered.
      if (r) return { ...w, agent: { engine: 'claude', sessionId: r.sessionId, name: r.name, status: r.status, pid: r.pid }, agentPane: r.tmux.match(/\.(%\d+)$/)[1] };
      const a = agyByWin.get(`${w.session}|${w.windowId}`);
      if (a) return { ...w, agent: { engine: antigravity.ENGINE, sessionId: a.sessionId, name: a.name, status: a.status, pid: a.pid } };
      return { ...w, agent: /codex/i.test(w.cmd) ? { engine: 'codex', status: 'unknown' } : null };
    });
    // session, name, agentOnly and limit (core/session-filter.js) narrow the list before any pane is captured.
    const out = windowFiltersGiven(filters) ? filterWindows(all, filters) : all;
    // What the agents' panes show (tmux.readScreen), for the board. The screen is the fallback and the check, so a
    // pane is read only when something has to be learned from it (ui/agents.js screenNeeded): to verify a block and
    // get its dialog, for an agent nothing reports on, for a running turn that went quiet, and for an agent at rest,
    // whose screen is remembered until its window's activity time moves (tmux.readScreenOnce). A turn that reports
    // and writes its transcript is not read at all: its window says so (scrape: 'skip'). classify "all" reads every
    // agent pane, as before; false reads none.
    const mode = classify === false || classify === 'false' ? 'none' : classify === 'all' ? 'all' : 'smart';
    if (mode !== 'none') {
      const agents = out.filter((w) => w.agent);
      const [reports, held] = agents.length ? await Promise.all([agentReports.readReports().catch(() => null), heldRequests().catch(() => ({}))]) : [null, {}];
      const bySession = new Map(reg.map((r) => [r.sessionId, r]));
      const now = Date.now();
      const looked = [];
      await Promise.all(agents.map(async (w) => {
        const r = w.agent.engine === 'claude' ? bySession.get(w.agent.sessionId) : null;
        // Its own report (its hooks, by session; by pane for an agent that names none), else the window option the hooks set.
        const filed = agentReports.reportFor(reports, { sessionId: w.agent.sessionId, pane: w.agentPane ?? (w.panes === 1 ? w.paneId : null) });
        const report = filed && !(r && !filed.session && filed.at < Date.parse(r.startedAt ?? 0)) ? reportBrief(filed) : w.droverState ? { state: w.droverState, source: 'tmux' } : null;
        if (report) w.report = report;
        // The window in front of an attached client is being looked at: its agent's finished turn is seen.
        if (w.active && w.sessionAttached && w.agent.sessionId) looked.push(w.agent.sessionId);
        const target = w.agentPane ? `${w.session}:${w.windowId}.${w.agentPane}` : w.target;
        let why = 'all';
        if (mode === 'smart') {
          const working = /^(?:busy|active|running|working)$/i.test(String(w.agent.status ?? ''));
          const turn = working && r?.transcript ? await claude.turnBrief(r.transcript).catch(() => null) : null;
          why = screenNeeded({ pane: true, live: true, status: w.agent.status, waitsFor: r?.status === 'waiting' ? r.waitingFor : null, report: report ?? (w.aiState ? { state: w.aiState } : null), pendingAsk: Boolean(turn?.pendingAsk), reporting: Boolean(report || w.aiState), quietMs: turn ? now - turn.at : undefined, request: Boolean(held[w.agent.sessionId]?.request) });
        }
        if (!why && held[w.agent.sessionId]?.request) { w.scrape = 'skip'; w.screen = { state: 'dialog', reason: 'its hook holds the request it asks: the pane was not read', inferred: true }; w.tail = []; tmux.scrapeTotals.skip++; return; }
        if (!why) { w.scrape = 'skip'; w.screen = { state: 'busy', reason: 'its turn reports and writes its transcript: the pane was not read', inferred: true }; w.tail = []; tmux.scrapeTotals.skip++; return; }
        try {
          const { from, ...read } = mode === 'smart' ? await tmux.readScreenOnce(target, { activityTs: w.activityTs }) : { ...(await tmux.readScreen(target)), from: 'read' };
          Object.assign(w, read);
          w.scrape = from; if (mode === 'smart') w.scrapeWhy = why;
        } catch (e) { w.screen = { state: 'unknown', reason: e.message }; w.tail = []; }
      }));
      if (looked.length) await agentReports.markSeen(looked, { now, minGapMs: 30_000 }).catch(() => {});
    }
    return compact === true || compact === 'true' ? out.map(compactWindow) : out;
  },
  async 'tmux.sessions'() { return tmux.listSessions(); },
  async 'tmux.capture'({ target, lines }) {
    const text = await tmux.capture(target, { lines });
    const screen = tmux.classifyScreen(text), held = tmux.heldMessage(text);
    // A dialog on screen comes with what answering it needs, read from this same capture (native.answerFields).
    // The hash an answer must match is taken at the depth the answer itself reads (tmux.SCREEN_LINES), whatever was asked for here.
    const basis = (screen.state === 'dialog' || held) && Number(lines) !== tmux.SCREEN_LINES ? await tmux.capture(target, { lines: tmux.SCREEN_LINES }).catch(() => text) : text;
    const answer = screen.state === 'dialog' || held ? native.answerFields({ screen: screen.state, held: Boolean(held), dialog: tmux.dialogSummary(text), hash: tmux.screenHash(basis) }) : {};
    return { target, text, screen, ...answer };
  },
  /** Several panes in one call (the Wall): per-target rows, one bad target never fails the call (tmux.captureMany). */
  async 'tmux.captureMany'({ targets, lines = 60, escapes = true } = {}) {
    return { captures: await tmux.captureMany(targets, { lines, escapes: !(escapes === false || escapes === 'false') }) };
  },
  async 'tmux.send'({ target, text, enter = true, force = false, actor = OWNER }) {
    // Without force a dialog refuses the paste (tmux.send); forced into one, its Enter answers it, so the hold applies.
    const blocked = force ? await delegateHoldOnScreen(target, actor) : null;
    if (blocked) return { ok: false, refused: true, reason: blocked };
    const r = await tmux.send(target, str(text, 'text', { allowEmpty: true }), { enter, force });
    if (r.ok) await events.append({ type: 'message', to: { kind: 'tmux', host: hosts.localShortName(), id: target }, text, delivery: { ok: true, via: 'tmux paste' } }, { actor });
    return r;
  },
  async 'tmux.keys'({ target, keys, actor = OWNER }) {
    // A digit, Enter or Escape on a dialog answers it as surely as tmux.answer does: the same hold applies.
    const blocked = await delegateHoldOnScreen(target, actor);
    if (blocked) return { ok: false, refused: true, reason: blocked };
    return tmux.sendKeys(target, keys);
  },
  async 'tmux.answer'({ target, key, expect, actor = OWNER }) {
    // A dialog the owner's delegate holds, or sent on to the owner, is not another agent's to answer (core/delegate-items.js),
    // checked on the dialog the pane shows now, under the pane and the session in it.
    const blocked = await delegateHoldOnScreen(target, actor);
    if (blocked) return { ok: false, refused: true, reason: blocked };
    const r = await tmux.answer(target, str(key, 'key', { max: 20 }), { expect });
    if (r.ok) await events.append({ type: 'message', to: { kind: 'tmux', host: hosts.localShortName(), id: target }, text: `[key ${key}]`, delivery: { ok: true, via: 'tmux answer', question: r.dialog?.question ?? null } }, { actor });
    return r;
  },
  /**
   * Press one key on the dialog a session shows: id is a session (its tmux
   * window is looked up) or a window target. tmux.answer does the rest: it refuses a screen with no dialog, a screen
   * that changed since `expect` was read, and a key the dialog does not take.
   */
  async 'sessions.answer'({ id, key, expect, request, decision, message, answers, interrupt, actor = OWNER }) {
    const sid = str(id, 'id', { max: 200 });
    // A request its hook holds (core/requests.js): answered by its id, through the hook, which closes the dialog.
    const byRequest = await answerRequest(sid, { key, expect, request, decision, message, answers, interrupt, actor });
    if (byRequest) return byRequest;
    // A Hermes session's approval or question is held by its gateway, not drawn in a pane: answered there (core/hermes.js
    // answer). A headless Hermes entry answers for the conversation it made. A hold on that prompt is filed under the
    // session (core/notify.js): checked here, as a key on a pane is checked on the pane.
    const h = await hermesToAnswer(sid);
    if (h) {
      const k = str(key, 'key', { max: 20 });
      const blocked = await delegateHold(null, actor, { sessionIds: [h.id, sid] });
      if (blocked) return { ok: false, refused: true, held: true, reason: blocked, target: h.id };
      return answerHermes(h, k, expect, actor);
    }
    // The key goes to the session's own pane; the answer names its window, as it always has.
    const target = await answerTarget(sid);
    return { ...(await local['tmux.answer']({ target, key, expect, actor })), target: windowOf(target) };
  },
  /** Where an act another host's daemon is about to send here would land, for its delegate's holds (holdFacts): asked of this machine's daemon, which holds its requests. */
  async 'delegates.holdFacts'(args = {}) {
    // With this machine's own names (machine), whichever of its ssh aliases the hub reached it by: the hub matches its
    // holds on them (remoteHold).
    const own = (f) => (f && typeof f === 'object' ? { ...f, machine: hosts.selfNames() } : f);
    if (!requests.heldHere()) return own(await preferDaemon('delegates.holdFacts', args, () => holdFacts(args)));
    return own(await holdFacts(args));
  },
  /** The requests this machine's hooks handed to the daemon (core/requests.js): { requests: { <session>: { request, open, history } } }. */
  async 'requests.list'() {
    if (!requests.heldHere()) return preferDaemon('requests.list', {}, () => ({ requests: {}, heldHere: false }));
    return { requests: requests.list(), heldHere: true };
  },
  async 'tmux.new'({ session, name, cwd, argv }) {
    if (argv !== undefined && (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string'))) throw new Error('argv must be string[]');
    return tmux.newWindow({ session, name, cwd, argv });
  },
  async 'tmux.rename'({ target, name }) { return tmux.renameWindow(target, name); },
  async 'tmux.kill'({ target }) { return tmux.killWindow(target); },

  // ---- sessions (claude + codex + headless)
  // The filters (core/session-filter.js) run here, on the host that holds the sessions, so only what passes travels.
  async 'sessions.list'(args = {}) {
    const r = await listSessionsLocal(args);
    const sessions = args.compact === true || args.compact === 'true' ? await withReplies(slimSessions(r.sessions)) : r.sessions;
    const out = !filtersGiven(args) ? (sessions === r.sessions ? r : { ...r, sessions }) : { ...r, ...filterSessions(sessions, args) };
    return args.subagents === true || args.subagents === 'true' ? { ...out, sessions: await withSubagents(out.sessions) } : out;
  },
  async 'sessions.get'({ id }) { return sessionById(str(id, 'id')); },
  async 'sessions.transcript'(args = {}) {
    const r = await sessionTranscript(args);
    if (!(args.subagents === true || args.subagents === 'true')) return r;
    // A Claude session's subagents beside its own transcript: each id reads with sessions.transcript.
    const file = r?.engine === 'claude' && r.kind !== 'subagent' ? r.path ?? (await transcriptSource(args.id, { thread: args.thread }).catch(() => null))?.path : null;
    const s = file ? await sessionById(str(args.id, 'id')).catch(() => null) : null;
    return { ...r, subagents: file ? await tx.subagentsOf(file, { parentAlive: s ? s.alive !== false && s.status !== 'dead' : false }) : [] };
  },
  async 'transcripts.list'(args = {}) { return listTranscripts(args); },
  /** The last thing a session said (final assistant text and its last line), cheap: reads the transcript tail. */
  async 'sessions.lastReply'({ id, seenBy }) {
    const s = await sessionById(str(id, 'id'));
    if (!s) {
      // A subagent (agent-<id>, <session>/<agent id> or its bare id) answers from its own transcript.
      const src = await transcriptSource(id).catch(() => null);
      if (src?.kind !== 'subagent' || !src.path) throw new Error('session not found');
      const r = await claude.lastAssistantText(src.path);
      return { id: src.id, parent: src.parent, name: src.meta?.description ?? null, engine: 'claude', kind: 'subagent', text: r ? r.text.slice(-4000) : null, line: r ? claude.lastLine(r.text) : null, ts: r?.ts ?? null, ask: r?.text ? classifyAsk({ text: r.text }) : null };
    }
    let r = null;
    const hh = s.headless ? await headlessHermesSession(s) : null;
    if (hh) r = hermes.lastReply(hh);
    else if (s.headless) {
      // sessionById read the agent where it lives (this process or the daemon), events included.
      const turns = headlessTurns(s.events ?? []).filter((t) => (t.role === 'assistant' || t.role === 'result') && t.text?.trim() && !t.delta);
      const t = turns.at(-1); if (t) r = { text: t.text, ts: t.ts ?? null };
    } else if (s.engine === 'claude') r = await claude.lastAssistantText(s.transcript);
    else if (s.engine === 'openclaw') { const t = (await openclaw.transcript({ limit: 50 })).turns.filter((x) => x.role === 'assistant' && !x.pending).at(-1); if (t) r = { text: t.text, ts: t.ts }; }
    else if (s.engine === grok.ENGINE) {
      r = await grok.lastReply(s.id);
      // The reader got this reply (seenBy): it, and what came before it for them, is read.
      if (r && seenBy && afterSeen(await grok.markSeen(s.id, { by: seenBy, upTo: r.event, via: 'last reply' }).catch(() => 0))) r = await grok.lastReply(s.id);
    }
    else if (s.engine === hermes.ENGINE) r = hermes.lastReply(s);
    else if (s.engine === antigravity.ENGINE) r = antigravity.lastReply(s);
    else if (s.engine === 'codex') {
      const file = s.file ?? (await codex.recentRollouts({ days: 30, limit: 2000 })).find((x) => x.threadId === s.threadId)?.file;
      if (file) { const t = (await codex.readRollout(file, { limit: 40 })).turns?.filter((x) => x.role === 'assistant' && x.text?.trim()).at(-1); if (t) r = { text: t.text, ts: t.ts ?? null }; }
    }
    let ask = null;
    if (s.engine === 'claude' && !s.headless) { const a = await askContextFor({ transcript: s.transcript, tmux: s.tmux }); const { lastText, lastTs, ...rest } = a; ask = rest; }
    // A prompt the Hermes gateway holds is what it waits on, whatever its last reply said.
    else if (s.engine === hermes.ENGINE && s.dialog) ask = classifyAsk({ screenState: 'dialog', dialog: s.dialog });
    else if (r?.text) ask = classifyAsk({ text: r.text });
    // A Grok bot's reply comes marked (core/bots/grok.js provenance): the mark goes with it to whoever asked.
    return r ? { id: s.id ?? s.sessionId ?? s.threadId, name: s.name ?? null, engine: s.engine, text: r.text.slice(-4000), line: claude.lastLine(r.text), ts: r.ts ?? null, ask, ...(r.untrusted === true ? { source: r.source ?? null, untrusted: true } : {}), ...(r.receipt ? { event: r.event, receipt: r.receipt } : {}) } : { id: s.id ?? s.sessionId ?? s.threadId, name: s.name ?? null, engine: s.engine, text: null, line: null, ask };
  },
  /**
   * Wait until a session has answered and stopped working, then give its reply (sessions.lastReply's answer). What a
   * sender did before: sleep, capture the pane, guess, sleep again (526 times in a month of this fleet's agent
   * transcripts, against 6 reads of sessions.lastReply). Done when the session's last reply is newer than `since`
   * (default: when this call began; pass the time the message was sent) and the session is no longer busy. At
   * timeoutSec: { done: false } with the session's status and what it last said, so the caller can wait again with
   * the same since. A bounded wait on this host, like files.wait: it reads the transcript's tail every two seconds.
   */
  async 'sessions.waitReply'({ id, since, timeoutSec, seenBy } = {}) {
    str(id, 'id');
    const lim = waitReplyLimits({ timeoutSec });
    const t0 = _waitReply.now();
    const after = since === undefined || since === null || since === '' ? t0 : typeof since === 'number' ? since : Date.parse(since);
    if (!Number.isFinite(after)) throw new Error('since must be an ISO time or epoch milliseconds');
    const tsOf = (r) => (r?.ts == null ? 0 : typeof r.ts === 'number' ? (r.ts < 1e11 ? r.ts * 1000 : r.ts) : Date.parse(r.ts) || 0);
    for (;;) {
      const [reply, s] = await Promise.all([local['sessions.lastReply']({ id, ...(seenBy ? { seenBy } : {}) }), sessionById(id).catch(() => null)]);
      const status = s?.status ?? null, working = status === 'busy' || (s?.engine === 'codex' && /active|running/i.test(String(status)));
      const fresh = Boolean(reply?.text) && tsOf(reply) > after;
      const waitedMs = _waitReply.now() - t0;
      if (fresh && !working) return { done: true, waitedMs, status, reply };
      if (waitedMs >= lim.timeoutSec * 1000) return { done: false, waitedMs, status, working, timeoutSec: lim.timeoutSec, since: new Date(after).toISOString(), reply: reply?.text ? reply : null, ...(fresh ? { note: 'it has said something since, and is still working' } : !working ? { note: 'it is not working and has said nothing new: it may not have taken the message (read its screen)' } : {}) };
      await _waitReply.sleep(Math.min(WAIT_REPLY_EVERY_MS, lim.timeoutSec * 1000 - waitedMs));
    }
  },
  async 'sessions.message'({ id, text, actor = OWNER, wait, thread, turn }) {
    let s = await sessionById(str(id, 'id'));
    // A Claude session that handed off is gone or dead; its handoff chain says which live session carries on.
    const handoff = await handoffSuccessor(id, s);
    if (!s && !handoff?.to) {
      // Not here: the board's cached rows (no ssh) may show it live on another host, the commonest wrong turn.
      const elsewhere = await elsewhereFromCache(id, { exclude: [hosts.LOCAL] });
      throw Object.assign(new Error(withElsewhere(withNote('session not found', handoff), elsewhere)), handoff ? { candidates: handoff.candidates } : {}, elsewhere.length ? { elsewhere } : {});
    }
    str(text, 'text');
    let resolved = null;
    if (handoff?.to) {
      const from = handoff.from;
      resolved = {
        resolvedFrom: { given: id, id: from.sessionId, name: from.name, gen: from.gen, state: handoff.state },
        resolvedTo: { id: handoff.to.id, name: handoff.to.name, gen: handoff.to.gen, chain: handoff.chain },
        resolvedWhy: `${from.name ?? id} is not live (${handoff.state}); it is ${handoff.why}`,
      };
      s = { engine: 'claude', ...handoff.to.session };
    }
    // The manager records its own message and reply (core/openclaw.js message): the message at once, the reply
    // as it lands, so wait: false can return before the manager answers and every transcript shows both.
    if (s.engine === 'openclaw') {
      const r = await openclaw.message(text, { actor, thread, wait: !(wait === false || wait === 'false') });
      return { ...r, session: { id: s.id, name: s.name, status: r.pending ? 'busy' : s.status } };
    }
    // A question a Hermes session waits on takes a message as its answer (hermes.send). While the owner's delegate holds
    // a prompt of that session (or sent it on to the owner), an agent's message does not answer it: it goes in as a
    // turn of its own, queued behind the question (prompt.submit, Hermes's own inbox), and the result says so (held).
    // turn: the hub found such a hold for this host (core/api.js remoteQuestion), where none is filed.
    const isHermes = s.engine === hermes.ENGINE;
    const held = isHermes ? await delegateHold(null, actor, { sessionIds: [s.sessionId, s.id] }) : null;
    const asTurn = isHermes && (Boolean(held) || turn === true || turn === 'true');
    let delivery;
    try {
      if (s.headless) delivery = await sendHeadless(s.id, text, asTurn ? { turn: true } : {});
      else if (s.engine === grok.ENGINE) delivery = await grok.send(s.id, text, { actor });
      else if (s.engine === 'claude') delivery = await claude.sendToSession(s, text, { fromName: `drover (${actor})` });
      else if (isHermes) delivery = await hermes.send(s, text, asTurn ? { turn: true } : {});
      else if (s.engine === antigravity.ENGINE) delivery = await antigravity.send(s, text);
      else delivery = await codex.sendTurn(s.threadId, text, { cwd: s.cwd });
    } catch (e) { delivery = { ok: false, error: resolved ? `${e.message} (sent on: ${resolved.resolvedWhy})` : withNote(e.message, handoff) }; }
    const to = { kind: s.engine, host: hosts.localShortName(), id: s.id ?? s.sessionId ?? s.threadId, name: s.name ?? null };
    // A Grok bot answers later, through the bot gateway, quoting ref (its inbox reads this event).
    const ev = await events.append({ type: 'message', to, text, ...(delivery.ref ? { ref: delivery.ref } : {}), delivery, ...resolved }, { actor });
    if (!delivery.ok) throw Object.assign(new Error(delivery.error ?? 'delivery failed'), { event: ev.id }, handoff && !handoff.to ? { candidates: handoff.candidates } : {});
    const warning = slashWarning(s, text);
    return { ...delivery, event: ev.id, session: { id: s.id ?? s.sessionId ?? s.threadId, name: s.name, status: s.status }, ...resolved, ...(warning ? { warning } : {}), ...(held ? { held: true, queued: true, note: HELD_TURN_NOTE } : {}) };
  },

  // ---- launch
  async 'launch.profiles'() { return launchMod.loadProfiles(); },
  // The effort levels this host's code accepts. Also the version probe for effort: Drover code from before
  // efforts does not know this op, while it would silently ignore an effort field on launch.start.
  async 'launch.efforts'() { return effortLevels(); },
  async 'launch.start'(args) { return launchGated(args); },
  async 'headless.list'() { return readHeadlessList(); },
  // Served by the daemon's one reader. Reached in any other process (a peer's rpc,
  // `drover op`), they go to the daemon too: the daemon resolves them locally.
  async 'codex.threads'({ limit, cwd, includeArchived } = {}) {
    return readCodexThreads({ limit: limit === undefined ? undefined : Number(limit), cwd: cwd || undefined, includeArchived: includeArchived === true || includeArchived === 'true' });
  },
  async 'codex.thread'({ threadId }) { return readCodexThread(str(threadId, 'threadId', { max: 200 })); },
  async 'headless.get'({ id }) { return readHeadless(str(id, 'id')); },
  async 'headless.send'({ id, text, turn }) { return sendHeadless(str(id, 'id'), str(text, 'text'), { turn: turn === true || turn === 'true' }); },
  async 'headless.stop'({ id }) { return stopHeadless(str(id, 'id')); },
  async 'headless.interrupt'({ id }) { return interruptHeadless(str(id, 'id')); },

  // ---- truth file
  async 'events.state'({ keys, ...featureArgs } = {}) {
    const all = await events.readAll();
    const state = { ...events.fold(all), file: await events.fileInfo() };
    // Feature filters (events.filterFeatures: fid, state, repo, titlePrefix, q, limit, compact) narrow state.features and
    // add featuresTotal and featuresMatched; given without keys, they mean keys: features. Without them, as before.
    const filtering = events.featureFiltersGiven(featureArgs) || featureArgs.compact === true || featureArgs.compact === 'true';
    const noKeys = keys === undefined || keys === null || keys === '';
    if (noKeys && !filtering) return state;
    // keys narrows the answer to the sections asked for (the whole state is tens of MB on a busy fleet); a comma
    // list works too, for `drover op events.state keys=features,pins`.
    const want = noKeys ? ['features'] : (Array.isArray(keys) ? keys : String(keys).split(',')).map((k) => String(k).trim()).filter(Boolean);
    const unknown = want.filter((k) => !Object.hasOwn(state, k));
    if (unknown.length) throw new Error(`unknown events.state key${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}; the keys are ${Object.keys(state).join(', ')}`);
    const out = Object.fromEntries(want.map((k) => [k, state[k]]));
    if (filtering) {
      const f = events.filterFeatures(state.features, featureArgs);
      Object.assign(out, { features: f.features, featuresTotal: f.total, featuresMatched: f.matched });
    }
    return out;
  },
  /**
   * The features that match, without the rest of the state: { features, total, matched } (events.filterFeatures).
   * What `drover op events.state | jq '.features[] | select(...)'` was for.
   */
  async 'features.list'(args = {}) {
    return events.filterFeatures(events.fold(await events.readAll()).features, args);
  },
  /** One feature by fid (or the one fid that starts with it). */
  async 'features.get'({ fid } = {}) {
    return events.findFeature(events.fold(await events.readAll()).features, str(fid, 'fid', { max: 300 }));
  },
  async 'events.tail'({ since, limit = 200 }) { const r = await events.since(since); return r.slice(-limit); },
  async 'events.append'({ event, actor = OWNER }) {
    // Receipts are Drover's own record of who read what (core/bots/grok.js writes them as the reader): an append that
    // names its own actor could otherwise claim the owner read a bot's reply.
    if (event?.type === 'receipt') throw new Error('refused: receipt events are written by Drover itself (sessions.seen, or reading the thread)');
    // Approvals the same: a request is a bot's (drover_request_approval), a decision the owner's (a main-token route), and
    // a message that carries one is how the decision reaches the bot. An agent's append must pass for neither.
    if (event && typeof event === 'object' && (event.type === 'approval' || Object.hasOwn(event, 'approval'))) throw new Error('refused: approval events are written by Drover itself (a bot asks with drover_request_approval; the owner answers in Drover)');
    // Asks the same: an answer counts as the owner's word only when a channel verified it (core/ask/router.js).
    if (event?.type === 'ask') throw new Error('refused: ask events are written by Drover itself (ask.create asks; only a verified reply on a channel answers)');
    // A delegate's record is Drover's: an append could otherwise forge what a delegate did, or that it was suspended.
    if (event?.type === 'delegate') throw new Error('refused: delegate events are written by Drover itself (core/delegates.js)');
    // Who, when and where are the op's to stamp: a body that named them could pass as another actor (the owner, a bot)
    // or sort itself before an earlier event.
    const { id: _id, ts: _ts, host: _host, actor: _actor, ...body } = event && typeof event === 'object' ? event : {};
    return events.append(await enrichHookNotify(event && typeof event === 'object' ? body : event), { actor });
  },
  async 'events.importLegacy'() { return events.importLegacyFeatureLog(); },
  async 'features.upsert'({ fid, state, title, repo, notes, links, appendNotes, addLinks, source, untrusted, actor = OWNER }) {
    const ev = { type: 'feature', fid: fid || `feat-${Date.now()}` };
    if (state !== undefined) ev.state = state; if (title !== undefined) ev.title = title; if (repo !== undefined) ev.repo = repo; if (notes !== undefined) ev.notes = notes; if (links !== undefined) ev.links = links;
    // Additive edits that need no read first: appendNotes adds a line under the notes, addLinks joins the links (the fold).
    if (appendNotes !== undefined && appendNotes !== null && appendNotes !== '') ev.appendNotes = appendNotes;
    if (addLinks !== undefined && addLinks !== null) ev.addLinks = typeof addLinks === 'string' ? addLinks.split(',').map((l) => l.trim()).filter(Boolean) : addLinks;
    // A write from a Grok bot (core/bots/tools.js): the fold keeps the mark on the feature.
    if (untrusted === true) Object.assign(ev, { untrusted: true, ...(typeof source === 'string' && source ? { source: source.slice(0, 80) } : {}) });
    return events.append(ev, { actor });
  },

  // ---- memory
  async 'memory.repos'() { const homes = await memory.memoryHomes(); return Object.entries(homes).map(([repo, home]) => ({ repo, home })); },
  async 'memory.overview'({ repo } = {}) { return memory.overview(repo || undefined); },
  async 'memory.handoff.write'({ repo, text, actor = OWNER }) { return memory.writeHandoff(repo || memory.defaultRepo(), str(text, 'text', { allowEmpty: true }), { actor }); },
  async 'reflections.list'({ repo, all = false, status, kind, session, limit, anyIdentity = false } = {}) { return memory.reflectionsList(repo || undefined, { all: all === true || all === 'true', status, kind, session, limit, anyIdentity: anyIdentity === true || anyIdentity === 'true' }); },
  async 'reflections.search'({ query, repo, status, kind, source, limit, anyIdentity = false }) { return memory.reflectionsSearch(query, { repo, status, kind, source, limit, anyIdentity: anyIdentity === true || anyIdentity === 'true' }); },
  async 'reflections.repos'() { return memory.reflectionsRepos(); },
  async 'reflections.show'({ id }) { return memory.reflectionShow(id); },
  async 'reflections.candidates'(args) { return memory.reflectionsCandidates(args ?? {}); },
  /**
   * Reflections by meaning: this host's search index restricted to reflection items (keyword only while vectors are
   * missing). Where the index cannot answer, the CLI's own keyword search does, with a note saying why: search off,
   * no index yet, or no reflections pass finished there yet (a daemon that just started on this code, or one from
   * before reflections were indexed, whose search ignores the kind and would answer with transcripts).
   */
  async 'reflections.semantic'({ query, repo, status, kind, limit = 20 } = {}) {
    str(query, 'query', { max: 2000 });
    if (kind !== undefined && !memory.REFLECTION_KINDS.includes(kind)) throw new Error(`kind must be one of ${memory.REFLECTION_KINDS.join(', ')}`);
    const st = status === undefined || status === '' ? undefined : memory.reflectionStatusFilter(status);
    let r = null, why = null;
    try { r = await local['search.semantic']({ query, kinds: ['reflection'], limit, ...(repo ? { project: repo } : {}), ...(st ? { status: st } : {}), ...(kind ? { role: kind } : {}) }); }
    catch (e) { why = `the search index could not answer (${e.message})`; }
    if (!why && r?.reflectionsIndexed !== true) why = `reflections are not indexed on ${r?.host ?? hosts.localShortName()} yet`;
    if (why) {
      const cli = await memory.reflectionsSearch(query, { repo, status: st, kind, source: 'reflection', limit: Math.max(1, Math.min(100, Number(limit) || 20)) });
      return { host: hosts.localShortName(), query, vector: 'off', notes: [`${why}; these are the reflections CLI's keyword matches`],
        items: cli.items.map((x) => ({ id: x.id, status: x.status ?? null, repo: x.repo ?? null, kind: x.kind ?? null, title: x.title ?? null, snippet: x.snippet ?? null, score: null, updatedAt: x.updated_at ?? null, origin: x.origin ?? null, sessionId: x.session_id ?? null })) };
    }
    return { host: r.host, query: r.query, vector: r.vector, notes: r.notes ?? [],
      items: (r.results ?? []).filter((x) => x.kind === 'reflection').map((x) => ({ id: x.id ?? x.ref, status: x.status ?? null, repo: x.repo ?? x.project ?? null, kind: x.role ?? null, title: x.title ?? null, snippet: x.snippet, score: x.score, updatedAt: x.ts ?? null, origin: x.origin ?? null, sessionId: x.sessionId ?? null })) };
  },
  async 'reflections.add'(args) { return memory.reflectionAdd(args); },
  async 'reflections.mark'({ op, ids, note, actor }) { return memory.reflectionMark(op, ids, { note, actor }); },
  async 'reflections.edit'(args) { return memory.reflectionEdit(args); },
  async 'reflections.apply'({ ops, repo, anyRepo, note, actor }) { return memory.reflectionsApply(ops, { repo, anyRepo, note, actor }); },

  // ---- learned skills (core/skills.js, the dotfiles skill-workshop CLI). Writes reach the CLI as --actor user; the
  // truth file's op event names the Drover caller (the owner from a client, mcp from an agent).
  async 'skills.workshop.list'() { return skills.list(); },
  async 'skills.workshop.changes'({ limit, run, skill } = {}) { return skills.changes({ limit, run, skill }); },
  async 'skills.workshop.read'({ name, file, version, draft } = {}) { return skills.read({ name, file, version, draft }); },
  async 'skills.workshop.versions'({ name } = {}) { return skills.versions({ name }); },
  async 'skills.workshop.drafts'({ skill } = {}) { return skills.drafts({ skill }); },
  async 'skills.workshop.usage'({ all, days } = {}) { return skills.usage({ all, days }); },
  async 'skills.workshop.mode'() { return skills.mode(); },
  async 'skills.workshop.archive'({ name, reason, absorbedInto } = {}) { return skills.archive({ name, reason, absorbedInto }); },
  async 'skills.workshop.restore'({ name, version, reason } = {}) { return skills.restore({ name, version, reason }); },
  async 'skills.workshop.undo'({ id } = {}) { return skills.undo({ id }); },
  async 'skills.workshop.applyDraft'({ id } = {}) { return skills.applyDraft({ id }); },
  async 'skills.workshop.discardDraft'({ id } = {}) { return skills.discardDraft({ id }); },
  async 'skills.workshop.setMode'({ mode } = {}) { return skills.setMode({ mode }); },

  // ---- Grok bots (core/bots): read-only, but for read receipts. Approving a bot, revoking it and setting a Routine are
  // main-token HTTP routes (server/http.js /api/bots/*), never ops: an op is reachable through MCP and ssh rpc.
  /** The caller has read a bot's thread: its replies to the caller (actor; the owner's clients are one reader) are read. */
  async 'sessions.seen'({ id, upTo, actor = OWNER }) {
    if (!grok.isGrokId(str(id, 'id', { max: 80 }))) throw new Error('id must be a Grok bot, grok:<name>');
    if (!grok.configured()) throw new Error('this host keeps no Grok bots (the one that runs the bot gateway does)');
    return { id: grok.idFor(grok.botName(id)), marked: afterSeen(await grok.markSeen(id, { by: actor, upTo, via: 'seen' })) };
  },
  async 'bots.status'() {
    let listeners = [], configError = null;
    try { listeners = botAuth.gatewayListeners(); } catch (e) { configError = e.message; }
    const host = hosts.localShortName(), keepsBots = grok.configured();
    const [grants, routines, bots] = await Promise.all([botAuth.grantsList(), grok.routines(), keepsBots ? grok.listSessions({ host }) : []]);
    const [primary, ...more] = listeners.map(({ base, port }) => ({ publicUrl: base, mcp: `${base}/mcp`, port }));
    return {
      // gateway: the primary origin; also: further origins (DROVER_BOTS_URL lists several), each its own issuer and port.
      host, keepsBots, gateway: primary ? { ...primary, ...(more.length ? { also: more } : {}) } : null, ...(configError ? { configError } : {}),
      // pendingApprovals: bot connections waiting for the owner's OK (core/bots/oauth.js); a bot's approval requests are approvals.
      pendingApprovals: botAuth.pendingList().length, grants, routines,
      bots: bots.map((b) => ({ id: b.id, name: b.name, state: b.state, summary: b.summary, task: b.task, status: b.status, lastSeenAt: b.lastSeenAt, routine: b.routine, live: b.live, ...(b.stale ? { stale: b.stale } : {}), ...(b.approvals?.length ? { approvals: b.approvals.length } : {}) })),
    };
  },
  /** Grok bots' approval requests on the host that keeps the bots, newest first (answering is a main-token route, never an op). */
  async 'approvals.list'({ bot, status, limit } = {}) {
    if (!grok.configured()) return { keepsBots: false, host: hosts.localShortName(), items: [] };
    return { keepsBots: true, host: hosts.localShortName(), items: await approvals.list({ bot, status, limit }) };
  },

  // ---- Hermes Agent (core/hermes.js)
  async 'hermes.status'() { return hermes.status(); },

  // ---- terminals (ttyd)
  async 'terminals.list'() { return { available: await terminals.ttydAvailable(), terminals: terminals.list() }; },
  async 'terminals.open'({ target, readOnly = false }) { return terminals.open(target, { readOnly }); },
  async 'terminals.close'({ id }) { return terminals.close(str(id, 'id')); },
};

/** The Hermes session whose prompt sessions.answer would answer for sid (by id, title or headless id), or null: a window target, or a Claude session, is not one. */
async function hermesToAnswer(sid) {
  if (WINDOW_TARGET.test(sid) || !hermes.configured() || (await claude.findSession(sid))) return null;
  return (await headlessHermesSession(await readHeadless(sid))) ?? await hermes.findSession(sid).catch(() => null);
}

/** sessions.answer for a Hermes session: the gateway answers the prompt it holds; an answer that went through is recorded as a message. */
async function answerHermes(s, key, expect, actor) {
  const r = await hermes.answer(s, key, { expect });
  if (r.ok) await events.append({ type: 'message', to: { kind: hermes.ENGINE, host: hosts.localShortName(), id: s.id, name: s.name ?? null }, text: `[${r.choice ? `approval: ${r.choice}` : `answer: ${r.answer}`}]`, delivery: { ok: true, via: r.via, question: r.dialog?.question ?? null } }, { actor });
  return { ...r, target: s.id };
}

function headlessTurns(evs = []) {
  const out = [];
  for (const e of evs) {
    if (e.type === 'user') out.push({ role: 'user', ts: e.ts, text: e.text });
    else if (e.type === 'assistant') { const c = e.message?.content ?? []; const t = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n'); const tools = c.filter((b) => b.type === 'tool_use').map((b) => ({ name: b.name })); if (t || tools.length) out.push({ role: 'assistant', ts: e.ts, text: t, tools }); }
    else if (e.type === 'result') out.push({ role: 'result', ts: e.ts, text: e.result?.slice?.(0, 2000) ?? '', cost: e.total_cost_usd, turns: e.num_turns });
    else if (e.type === 'item/agentMessage/delta') out.push({ role: 'assistant', ts: e.ts, text: e.params?.delta ?? '' , delta: true });
    else if (e.type === 'item/completed' && e.params?.item?.type === 'agentMessage') out.push({ role: 'assistant', ts: e.ts, text: e.params.item.text ?? e.params.item.content ?? '' });
    else if (e.type === 'exit') out.push({ role: 'system', ts: e.ts, text: `exited ${e.code}` });
    // A headless Hermes turn (core/hermes.js HeadlessHermes): its stream-json, the text deltas of one reply joined.
    else if (e.type === 'hermes/user') out.push({ role: 'user', ts: e.ts, text: e.text });
    else if (e.type === 'hermes/text') { const last = out.at(-1); if (last?.role === 'assistant' && last.hermesText) last.text += e.text ?? ''; else out.push({ role: 'assistant', ts: e.ts, text: e.text ?? '', tools: [], hermesText: true }); }
    else if (e.type === 'hermes/tool_use') out.push({ role: 'assistant', ts: e.ts, text: '', tools: [hermes.streamToolCall(e)] });
    else if (e.type === 'hermes/tool_result') { const o = hermes.toolOutput(e.output); out.push({ role: 'tool_result', ts: e.ts, count: 1, text: (o.failed || e.is_error ? '[error] ' : '') + o.text.slice(0, 400) }); }
    else if (e.type === 'hermes/result') out.push({ role: 'result', ts: e.ts, text: String(e.text ?? '').slice(0, 2000), turns: null });
    else if (e.type === 'hermes/error') out.push({ role: 'system', ts: e.ts, text: `hermes exited ${e.code}${e.text ? `: ${e.text}` : ''}` });
  }
  return out.map(({ hermesText, ...t }) => t);
}

/** fleet.summary's stalls thresholds: { inputMinutes, askMinutes, unfinishedMinutes }, each 0 to 10080 when given. */
function stallMinutes(v) {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error('stalls must be an object: { inputMinutes, askMinutes, unfinishedMinutes }');
  const out = {};
  for (const [k, n] of Object.entries(v)) {
    if (!['inputMinutes', 'askMinutes', 'unfinishedMinutes'].includes(k)) throw new Error(`stalls.${k} is not a threshold: inputMinutes, askMinutes or unfinishedMinutes`);
    const x = Number(n);
    if (!Number.isFinite(x) || x < 0 || x > 10080) throw new Error(`stalls.${k} must be 0 to 10080 minutes`);
    out[k] = x;
  }
  return out;
}

/** Ops that must never be forwarded (they are about the front itself). */
const FRONT_ONLY = new Set(['agents.list', 'host.list', 'host.probe', 'fleet.summary', 'fleet.vitals', 'fleet.place', 'fleet.versions', 'native.summary', 'native.board', 'native.notifications', 'search.fleet', 'search.grepFleet', 'docker.fleet', 'prompts.list', 'focus.set', 'focus.get', 'daemon.perf']);

// Per-host board data goes through the shared cache (stale-while-revalidate,
// persisted) so the board renders at once and a down host still shows its last
// known windows, falling back to the tmux inventory file synced with the dotfiles (cache.tmuxInventoryFallback).
//
// A read that fails is not the host having nothing: its row keeps the sessions and windows of the last read that
// worked, marked stale with that read's time (asOf) and the failure. Before, a failed read was stored as an empty
// row, so one timed-out sessions.list made that host's agents vanish from every board, the totals drop, and the
// fleet manager on it read as down (no host), until the next read worked.
const LAST_GOOD_MAX_MS = 24 * 3600_000;

/**
 * A host's row when reading it failed. prev: the row the cache held (a good one, or an earlier stale one). With a good
 * read no older than maxAgeMs behind it, that read's sessions and windows stay, with ok false, stale true, asOf (when
 * they were read) and the error; its alerts do not (they were delivered once). Otherwise: the empty row, with what the
 * tmux inventory file knows. Pure.
 */
export function failedHostRow(name, prev, { error, ms, now = Date.now(), inventory = null, maxAgeMs = LAST_GOOD_MAX_MS } = {}) {
  const asOf = prev?.asOf ?? prev?.ts ?? null;
  const good = prev && (prev.ok === true || prev.stale === true) && Array.isArray(prev.sessions) && asOf && now - Date.parse(asOf) <= maxAgeMs;
  const ts = new Date(now).toISOString();
  if (good) return { host: name, ok: false, stale: true, asOf, ms, error, sessions: prev.sessions, codexError: prev.codexError ?? null, windows: prev.windows ?? [], notify: null, ts };
  return { host: name, ok: false, ms, error, sessions: [], windows: inventory?.windows ?? [], fallback: inventory ? { source: inventory.source, ts: inventory.ts } : null, ts };
}

/**
 * The loader of a host's board row (fleet.host). reads: { sessions, windows }, promises of renewed warm reads of this
 * machine (core/cache.js entries, localBoardChanged) to build it from; a read that failed, or none, is loaded here.
 */
function hostRowLoader(host, key, reads = null) {
  const name = host || hosts.LOCAL;
  const read = async (which) => {
    const e = reads?.[which] ? await reads[which] : null;
    if (e && e.value !== undefined && !e.error) return e.value;
    return callOn(host, BOARD_READS[which].op, { ...BOARD_READS[which].args }, dispatchLocal, { timeoutMs: 25_000 });
  };
  return async () => {
    const t0 = Date.now();
    try {
      const [sess, wins, recent] = await Promise.all([
        read('sessions'),
        read('windows'),
        // That host's own alerts (its daemon's detector ring). An older host without the op answers an error: fine.
        host ? callOn(host, 'notify.recent', { limit: 60 }, dispatchLocal, { timeoutMs: 15_000 }).catch(() => null) : null,
      ]);
      const ts = new Date().toISOString();
      // Slimmed here too: a host whose Drover predates compact sends every session.
      return { host: name, ok: true, ms: Date.now() - t0, sessions: slimSessions(sess.sessions ?? []), codexError: sess.codexError ?? null, windows: wins, notify: recent, ts, asOf: ts };
    } catch (e) {
      // What the cache holds (in memory, or its persisted copy after a restart) is the last read that worked.
      const prev = await cache.last(key).catch(() => null);
      const row = failedHostRow(name, prev, { error: e.message, ms: Date.now() - t0 });
      if (row.stale || name === hosts.LOCAL) return row;
      const inv = await cache.tmuxInventoryFallback(name).catch(() => null);
      return failedHostRow(name, null, { error: e.message, ms: Date.now() - t0, inventory: inv });
    }
  };
}

async function hostSummary(host, { maxAgeMs, fresh = false }) {
  const key = cache.keyFor('fleet.host', {}, { host: host || hosts.LOCAL });
  const r = await cache.get(key, hostRowLoader(host, key), { ttl: maxAgeMs, maxStale: 24 * 3600_000, fresh });
  return { ...r.value, cache: r.meta };
}

/**
 * fleet.versions in this process: the hosts are search.fleet's (the ones named, or local plus every fleet host that
 * answered the last probe), and each remote row is answered by this process's ssh peer there, so its contains covers
 * the ops this process sends that host too. With commit and no hosts named, everywhere is true only when every fleet
 * host answered and contains it; coverage names the hosts that could not be asked. A named subset gets no everywhere
 * (it would read as the fleet's): its rows say it.
 */
async function fleetVersionsHere({ hosts: names, commit: wanted } = {}) {
  const commit = version.commitArg(wanted);
  const { targets, known } = await fleetTargets(names);
  const t0 = Date.now();
  const perHost = (await askHosts(targets, 'host.version', commit ? { commit } : {}, (r) => r)).map(({ results: _r, ...p }) =>
    (!p.ok && /unknown op host\.version/.test(p.error ?? '') ? { ...p, error: `${p.host} runs Drover code from before host.version: update Drover there (${UPDATE_HINT})` } : p));
  const coverage = fleetCoverage({ known, targets, perHost, probes: lastProbe, chosen: Boolean(names?.length), vectors: false });
  const verdict = !commit ? {} : names?.length ? { commit }
    : { commit, everywhere: perHost.every((p) => p.ok && p.contains === true) && !coverage.notCovered.length };
  return { ts: new Date().toISOString(), ms: Date.now() - t0, ...verdict, hosts: perHost, coverage };
}

export const front = {
  async 'host.list'({ includeSsh = false } = {}) {
    const base = await hosts.knownHosts({ includeSsh: includeSsh === true || includeSsh === 'true' });
    // Hosts that are not ssh aliases join from their provider's cached list (core/plugins.js hosts); never blocks.
    const extra = (await Promise.all(plugins.hostProviders().map((p) => Promise.resolve(p.entries?.()).catch(() => [])))).flat();
    return [...base, ...extra.filter(Boolean)];
  },
  async 'host.probe'({ hosts: names } = {}) {
    const known = await hosts.knownHosts();
    const targets = (names?.length ? names : known.map((h) => h.name)).filter((n) => n !== hosts.LOCAL);
    for (const t of targets) await hosts.assertKnownHost(t);
    const r = await hosts.probeAll(targets);
    rememberProbe(r);
    cache.get(cache.keyFor('host.probe.last'), async () => [...lastProbe.values()], { fresh: true }).catch(() => {});
    return r;
  },
  /**
   * Board data for several hosts at once: sessions + classified tmux windows per
   * host, in parallel, cached ~15 s. Hosts default to local plus whichever fleet
   * hosts answered the last probe (so a dead box does not stall the board).
   */
  async 'fleet.summary'({ hosts: names, maxAgeMs = 15_000, includeUnprobed = false, fresh = false, stalls: stallArgs, compact = false } = {}) {
    const known = await hosts.knownHosts();
    let targets;
    if (names?.length) { for (const t of names) await hosts.assertKnownHost(t); targets = names; }
    else {
      targets = [hosts.LOCAL, ...known.filter((h) => h.name !== hosts.LOCAL && (includeUnprobed || lastProbe.get(h.name)?.up)).map((h) => h.name)];
    }
    const [results, declared] = await Promise.all([
      Promise.all(targets.map((h) => hostSummary(h === hosts.LOCAL ? '' : h, { maxAgeMs, fresh: fresh === true || fresh === 'true' }).then((r) => ({ ...r, host: h })))),
      // The completion texts launches declared (launch.start done), from this machine's truth file.
      events.readAll().then((all) => launchDeclarations(all, { now: Date.now() })).catch(() => new Map()),
    ]);
    // Stalled work per host (ui/stalls.js), judged here from the data each host sent: a host that never answered has
    // only its last known windows, and nothing is judged on those.
    const now = Date.now(), minutes = stallMinutes(stallArgs);
    // A stale row still holds a whole read (failedHostRow), so its stalls stand; a row with no read behind it has none.
    // The fleet hosts this read did not ask, and why (down at the last probe, or not probed yet): a board that is
    // silent about them reads as "the whole fleet", which it is not. Hosts a provider lends are left out, as in a search.
    const notAsked = names?.length ? [] : known.filter((h) => h.name !== hosts.LOCAL && !targets.includes(h.name) && !h.ephemeral && !plugins.hostProvider(h.name))
      .map((h) => { const p = lastProbe.get(h.name); return { host: h.name, reason: p ? String(p.error ?? 'did not answer the last probe').slice(0, 200) : 'not probed yet' }; });
    const full = { ts: new Date(now).toISOString(), ...(notAsked.length ? { notAsked } : {}), hosts: results.map((r) => (r.ok === false && !r.stale ? { ...r, stalls: [] } : { ...r, stalls: stallsFor(r, { now, declared, ...minutes }) })) };
    return compact === true || compact === 'true' ? compactFleet(full) : full;
  },
  /**
   * search.semantic on several hosts in parallel, merged by score with identical
   * chunks folded together. Hosts default to local plus every fleet host that
   * answered the last probe (as fleet.summary does), so a dead box costs nothing.
   * A plugin's remote source (the brain) is asked here, once, beside the fan-out,
   * and fused in by rank (core/search/remote.js); the hosts are told not to.
   */
  async 'search.fleet'({ hosts: names, host: named, query, limit = 20, ...rest } = {}) {
    str(query, 'query', { max: 2000 });
    snippetMax(rest.maxSnippetChars);   // a bad value fails before any host is asked
    const lim = Math.max(1, Math.min(100, Number(limit) || 20));
    const t0 = Date.now();
    const leg = remoteSearch.begin({ ...rest, query, limit: lim }, { hosts: names, host: named });
    const [fleet, rem] = await Promise.all([leg.local ? searchHosts(names, leg.localArgs) : noHosts(names), leg.done]);
    // maxSnippetChars and compact bound the answer here, after the merge (which needs every hit's hash), so hits from
    // hosts on older code and from remote sources are bounded too.
    const results = boundHits(remoteSearch.withRemote(mergeHosts(fleet.perHost, { limit: lim }), rem.lists, lim), rest);
    return { query, ms: Date.now() - t0, results, perHost: fleet.perHost.map(({ results: r, ...h }) => ({ ...h, hits: r.length })), coverage: fleet.coverage, ...(rem.remote ? { remote: rem.remote } : {}) };
  },
  /** search.grep on several hosts in parallel (same host choice as search.fleet), newest hit first. */
  async 'search.grepFleet'({ hosts: names, host: _host, pattern, limit = 50, ...rest } = {}) {
    str(pattern, 'pattern', { max: 300 });
    const { targets, known } = await fleetTargets(names);
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const t0 = Date.now();
    // A host on Drover from before live and tmux ignores them and answers with every transcript's hits (and no scope):
    // those would pass for running agents' hits, so they are left out and the host is named.
    const narrowed = [rest.live, rest.tmux].some((v) => v === true || v === 'true');
    const perHost = await askHosts(targets, 'search.grep', { ...rest, pattern, limit: lim },
      (r, { host, route }) => {
        const unfiltered = narrowed && !r.scope;
        return { results: unfiltered ? [] : (r.results ?? []).map((x) => ({ ...x, host, route })), matched: r.matched ?? 0, skipped: r.skipped ?? null, truncated: !unfiltered && Boolean(r.truncated), searchMs: r.ms ?? null,
          ...(r.scope ? { scope: r.scope, liveAgents: r.liveAgents ?? null } : {}), ...(unfiltered ? { unfiltered: true } : {}),
          notes: [...(r.notes ?? []), ...(unfiltered ? ['this host runs Drover from before live and tmux: its hits were left out'] : [])] };
      });
    const results = perHost.flatMap((p) => p.results).sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? ''))).slice(0, lim);
    const coverage = fleetCoverage({ known, targets, perHost, probes: lastProbe, chosen: Boolean(names?.length), vectors: false });
    const stale = perHost.filter((p) => p.unfiltered).map((p) => p.host);
    return { pattern, ms: Date.now() - t0, results, perHost: perHost.map(({ results: r, ...h }) => ({ ...h, hits: r.length })), coverage,
      ...(stale.length ? { notes: [`not searched for running agents (Drover there predates live and tmux; update it): ${stale.join(', ')}`] } : {}) };
  },
  /**
   * prompts.local on several hosts in parallel (the host choice of search.fleet; host or hosts names them), merged by id,
   * newest first. A host that did not answer (down, or not asked) shows what a git sink's clone on this machine holds
   * for it as of its last pull (core/prompts.js listClones): its perHost row says source sink:<name>. A before cursor
   * (an id) is turned into its time here, from this host's spool, a sink clone or the hosts themselves, so every host
   * pages from the same point. Every host reads with this host's marks too (marks: the truth file reaches the others
   * by dotsync, minutes later), and the merged records are classified and filtered here again, so a host on code from
   * before who and mine still answers with them.
   */
  async 'prompts.list'({ hosts: names, host: named, limit, before, beforeTs, marks: _marks, ...rest } = {}) {
    const chosen = Array.isArray(names) && names.length ? names : named && named !== hosts.LOCAL ? [named] : named === hosts.LOCAL ? [hosts.LOCAL] : null;
    const { targets, known } = await fleetTargets(chosen);
    const lim = prompts.clampLimit(limit);
    const t0 = Date.now();
    let cursorTs = typeof beforeTs === 'string' && beforeTs ? beforeTs : null;
    if (before && !cursorTs) cursorTs = await prompts.findTs(before);
    if (before && !cursorTs) {
      const found = await askHosts(targets, 'prompts.local', { id: before, limit: 1 }, (r) => ({ results: r.prompts ?? [] }));
      cursorTs = found.flatMap((p) => p.results)[0]?.ts ?? null;
      if (!cursorTs) throw new Error(`before: no prompt ${before} on any host that answered`);
    }
    const view = await prompts.truthView().catch(() => null);
    const marks = prompts.marksOverlay(view);
    // Only whose and which via again here: every other filter (cwd under a home, words) is the host's own to apply.
    const here = prompts.compileFilter({ who: rest.who, via: rest.via, id: rest.id, marks });
    const args = { ...rest, marks, limit: lim, ...(before ? { before, beforeTs: cursorTs } : {}) };
    // Each host has PROMPTS_HOST_MS to answer; one that does not is said (perHost ok false, partial true) and the rest
    // are shown, where before the whole list waited up to 45 s on the slowest host.
    const perHost = await askHosts(targets, 'prompts.local', args,
      (r, { route }) => ({ results: (r.prompts ?? []).map((p) => ({ ...p, route })), short: r.host ?? null, more: Boolean(r.more), total: r.total, searchMs: r.ms ?? null }), { timeoutMs: PROMPTS_HOST_MS, deadline: true });
    // A host that answered is covered by its own spool; any other host's records come from the sink clones.
    const answered = new Set(perHost.filter((p) => p.ok).flatMap((p) => [p.host, p.short].filter(Boolean)));
    const include = chosen ? new Set(chosen.filter((h) => h !== hosts.LOCAL && !answered.has(h))) : null;
    const clones = include && !include.size ? [] : await prompts.listClones(args, { include, exclude: answered }).catch(() => []);
    const route = (h) => (known.some((k) => k.name === h) ? h : null);
    const byId = new Map();
    for (const p of perHost) for (const r of p.results) if (!byId.has(r.id)) byId.set(r.id, r);
    for (const c of clones) for (const r of c.prompts) if (!byId.has(r.id)) byId.set(r.id, { ...r, route: route(r.host), source: `sink:${c.sinks[0]}` });
    const merged = [...byId.values()].map((r) => (typeof r.mine === 'boolean' && !Object.hasOwn(marks, r.id) ? r : { ...prompts.classify(r, view, marks), ...(r.route !== undefined ? { route: r.route } : {}) }))
      .filter(here.test).sort(prompts.newestFirst);
    const coverage = fleetCoverage({ known, targets, perHost, probes: lastProbe, chosen: Boolean(chosen), vectors: false });
    for (const c of clones) if (c.prompts.length) coverage.partial.push({ host: c.host, reason: `from the ${c.sinks.join(', ')} sink clone (as of its last pull)` });
    const rows = [...perHost.map(({ results: r, short: _s, ...h }) => ({ ...h, count: r.length })),
      ...clones.filter((c) => c.prompts.length).map((c) => ({ host: c.host, ok: false, count: c.prompts.length, source: `sink:${c.sinks.join(',')}`, more: c.more }))];
    const totals = perHost.map((p) => p.total);
    const total = !before && perHost.every((p) => p.ok) && !clones.some((c) => c.prompts.length) && totals.every((t) => Number.isFinite(t)) ? totals.reduce((a, b) => a + b, 0) : undefined;
    const titles = await liveTitles().catch(() => new Map());
    const partial = perHost.some((p) => !p.ok);
    return { ms: Date.now() - t0, prompts: merged.slice(0, lim).map((p) => withPromptIdentity(p, titles)), more: merged.length > lim || rows.some((r) => r.more), perHost: rows, coverage, ...(partial ? { partial: true } : {}), ...(total !== undefined ? { total } : {}) };
  },
  /**
   * docker.stacks on several hosts in parallel (the host choice of search.fleet). Each host's answer is cached under the
   * key a single-host docker.stacks uses, so the fleet, the Stacks view and an MCP call share one answer per host, a
   * host that cannot answer now shows its last answer with the error (coverage.partial), and fresh reaches every host.
   * The answer is a summary unless services is true: a fleet's per-container detail runs to half a megabyte (423
   * containers on 2026-10-20), more than an agent can read; docker.stacks on one host gives it.
   */
  async 'docker.fleet'({ hosts: names, project, git, fresh = false, services = false } = {}) {
    const { targets, known } = await fleetTargets(names);
    const t0 = Date.now();
    const args = { ...(project ? { project } : {}), ...(git === false || git === 'false' ? { git: false } : {}) };
    const full = services === true || services === 'true';
    const perHost = (await Promise.all(targets.map((h) => hostStacks(h, args, { fresh: fresh === true || fresh === 'true' }))))
      .map((p) => (full || !p.stacks ? p : { ...p, stacks: p.stacks.map(({ services: svcs, oneoff, ...st }) => ({ ...st, serviceCount: svcs?.length ?? 0, oneoffCount: oneoff?.length ?? 0 })) }));
    const coverage = fleetCoverage({ known, targets, perHost, probes: lastProbe, chosen: Boolean(names?.length), vectors: false });
    for (const p of perHost) if (p.ok && p.cache?.error) coverage.partial.push({ host: p.host, reason: `showing its answer from ${Math.round((p.cache.age ?? 0) / 60_000)} min ago; refreshing failed: ${String(p.cache.error).slice(0, 160)}` });
    const totals = {};
    for (const p of perHost) for (const [k, v] of Object.entries(p.totals ?? {})) totals[k] = (totals[k] ?? 0) + v;
    return { ts: new Date().toISOString(), ms: Date.now() - t0, hosts: perHost, totals, coverage };
  },
  /**
   * host.vitals on every machine of this machine's identity that the fleet catalog has monitoring on for (local plus
   * the fleet hosts that answered the last probe when there is no catalog), in parallel. Each host's answer is cached,
   * so one that cannot answer shows its last sample, marked stale, with its age.
   */
  async 'fleet.vitals'({ hosts: names, fresh = false, compact = false } = {}) {
    const t0 = Date.now(), f = fresh === true || fresh === 'true';
    const { cat, me, targets } = await fleetHostsFor('monitor', names);
    const rows = await Promise.all(targets.map(async (t) => {
      const t1 = Date.now();
      try {
        if (t.local) return vitalsRow(t, await localVitals({ fresh: f }), { ok: true, ms: Date.now() - t1 });
        const r = await remoteVitals(t.route, { fresh: f });
        return vitalsRow(t, r.value, { ok: !r.meta.error, ms: Date.now() - t1, age: r.meta.age, ...(r.meta.error ? { error: String(r.meta.error).slice(0, 300), stale: true } : {}) });
      } catch (e) { return vitalsRow(t, null, { ok: false, ms: Date.now() - t1, error: String(e.message).slice(0, 300) }); }
    }));
    // compact: each host's verdict (level, problems, raised) without its full sample; host.vitals has one host's whole sample.
    const slim = compact === true || compact === 'true';
    return { ts: new Date().toISOString(), ms: Date.now() - t0, identity: me.identity, catalog: cat.found ? cat.file : null, ...(cat.errors.length ? { catalogErrors: cat.errors } : {}), ...(slim ? { compact: true } : {}), hosts: slim ? rows.map(({ vitals: _v, ...row }) => row) : rows };
  },
  /**
   * host.version on the fleet's hosts in parallel (fleetVersionsHere), so "is this fix live everywhere?" is one call.
   * Outside the daemon the daemon answers: its ssh peers carry the board's and the sessions' ops and can predate a
   * pull, while a peer this process opened now would always be current. When this machine's daemon runs but does not
   * answer (busy, or from before this op), the answer made here says so in note and its everywhere is null: those
   * peers were not asked. Never cached: the answer changes when a host pulls or restarts.
   */
  async 'fleet.versions'(args = {}) {
    version.commitArg(args.commit);
    const ep = await daemonEndpoint();
    if (ep) {
      try { return await callDaemon(ep, 'fleet.versions', args, { timeoutMs: 60_000 }); }
      catch (e) { if (!(e.unreachable || (e.fromDaemon && /unknown op/i.test(e.message)))) throw e; }
    }
    const r = await fleetVersionsHere(args);
    const d = await version.daemonInfo();
    if (!d?.running || d.pid === process.pid) return r;
    return { ...r, ...('everywhere' in r ? { everywhere: null } : {}), note: `answered outside this machine's daemon (pid ${d.pid}), which did not answer: its ssh peers, which carry the board's and the sessions' ops, were not asked` };
  },
  /**
   * Where the next workload of a class should run: among this identity's catalog hosts with a placement policy, the
   * eligible one with the most headroom (core/placement.js judge). host is "local" for this machine, else the ssh
   * alias to reach it, or null when no host is eligible (reason says why for each). Outside the daemon the daemon
   * answers, through its warm ssh peers, so a call stays under ten seconds.
   */
  async 'fleet.place'(args = {}) {
    const ep = await daemonEndpoint();
    if (ep) {
      try { return await callDaemon(ep, 'fleet.place', args, { timeoutMs: 8_000 }); }
      catch (e) { if (!(e.unreachable || (e.fromDaemon && /unknown op/i.test(e.message)))) throw e; }
    }
    return placeHere(args);
  },
};

// ---------------------------------------------------------------- vitals and placement (core/vitals.js, core/placement.js)
/** This machine's vitals: the daemon's last sample when it is recent, else one taken now and graded against this host's thresholds. */
async function localVitals({ fresh = false } = {}) {
  const v = fresh ? null : await vitals.latest();
  if (v) return v;
  const pol = await placement.monitorPolicy({ shortName: hosts.localShortName() });
  const s = await vitals.sample({ ignore: pol.thresholds.ignore });
  return { ...s, checks: vitals.evaluate(s, pol.thresholds), monitor: { enabled: pol.enabled, raised: vitals.monitorInfo()?.raised ?? [] } };
}

/** Another host's vitals through the cache: { value, meta }. maxAgeMs set: never older than that (placement). */
function remoteVitals(route, { fresh = false, maxAgeMs = null, timeoutMs = 15_000 } = {}) {
  const key = cache.keyFor('fleet.vitals.host', {}, { host: route });
  const opts = maxAgeMs ? { ttl: maxAgeMs, maxStale: maxAgeMs, fresh } : { ttl: 30_000, maxStale: 7 * 86400_000, fresh };
  return cache.get(key, () => callOn(route, 'host.vitals', {}, dispatchLocal, { timeoutMs }), opts);
}

function vitalsRow(t, v, extra) {
  const checks = Array.isArray(v?.checks) ? v.checks : [];
  return { host: t.display, route: t.route, ...extra, level: v ? vitals.worstLevel(checks) : 'unknown', problems: checks.filter((c) => c.level !== 'ok').map(({ key, level, text }) => ({ key, level, text })), raised: v?.monitor?.raised ?? [], vitals: v };
}

/**
 * The machines a fleet vitals or placement call reads, as { route, display, local, entry }: the hosts named (vitals
 * only), else this identity's catalog hosts with monitoring on (and this machine) or with a placement policy, else,
 * with no catalog, this machine plus the fleet hosts that answered the last probe.
 */
async function fleetHostsFor(purpose, names) {
  const cat = await placement.loadCatalog();
  const me = await placement.whoAmI(cat, hosts.localShortName());
  const localT = { route: 'local', display: me.entry?.name ?? hosts.localShortName(), local: true, entry: me.entry };
  const isLocal = (n) => n === hosts.LOCAL || me.names.has(String(n).toLowerCase()) || (me.entry ? placement.hostNames(me.entry).includes(String(n).toLowerCase()) : false);
  const targets = [];
  if (names?.length) {
    for (const n of names) {
      if (isLocal(n)) { if (!targets.some((t) => t.local)) targets.push(localT); continue; }
      const entry = cat.hosts.find((h) => placement.hostNames(h).includes(String(n).toLowerCase())) ?? null;
      // A named host is read only when this identity may see it: with a catalog, one of this fleet's own machines.
      if (cat.invalid && !cat.found) throw new Error(`${n} cannot be read: this machine's fleet catalog is invalid (${cat.errors[0] ?? cat.file})`);
      if (cat.found && !(entry && placement.sameFleet(cat, me.identity, entry))) throw new Error(`${n} is not a host of this machine's fleet${me.identity ? ` (${me.identity})` : ' (this machine has no identity in the catalog)'}`);
      const route = entry?.ssh ?? n;
      await hosts.assertKnownHost(route);
      targets.push({ route, display: entry?.name ?? n, local: false, entry });
    }
  } else if (cat.found) {
    for (const h of placement.scoped(cat, me.identity)) {
      const isMe = h === me.entry;
      const wanted = purpose === 'monitor' ? isMe || h.monitor?.enabled === true : h.placement && typeof h.placement === 'object';
      if (wanted) targets.push(isMe ? localT : { route: h.ssh ?? h.name, display: h.name, local: false, entry: h });
    }
    if (purpose === 'monitor' && !targets.some((t) => t.local)) targets.unshift(localT);
  } else if (cat.invalid) {
    // The catalog exists but does not parse: no identity can be checked, so nothing beyond this machine is read.
    if (purpose === 'monitor') targets.push(localT);
  } else {
    await probeRestored;
    const known = await hosts.knownHosts();
    targets.push(localT, ...known.filter((h) => h.name !== hosts.LOCAL && lastProbe.get(h.name)?.up).map((h) => ({ route: h.name, display: h.name, local: false, entry: null })));
  }
  return { cat, me, targets };
}

// Placement must answer in seconds: a launch waits on it, and the launch gate may ask twice. An offline burst host cost
// every call its whole ssh wait (33 s seen on 2026-12-05), and again on the next call. So a host the last probe found
// down is skipped (the daemon's probe, or its persisted copy in any other process), a host that just failed is not
// asked again for PLACE_BACKOFF_MS, and no host's vitals are waited on past PLACE_WAIT_MS, even when a slower read of
// them (fleet.vitals, 15 s) is already in flight and placement would otherwise join it.
export const PLACE_TIMEOUT_MS = 4_000;
const PLACE_WAIT_MS = PLACE_TIMEOUT_MS + 1_000;
export const PLACE_BACKOFF_MS = 2 * 60_000;
const PROBE_DOWN_MS = 5 * 60_000;
const placeFailures = new Map();   // route -> { ts, error }
/** Tests: forget placement failures. */
export const _resetPlaceFailures = () => placeFailures.clear();
const placeFailed = (route, error) => { placeFailures.set(route, { ts: Date.now(), error }); return { vitals: null, error }; };

/** One candidate's vitals for placement: this machine's, or another's no older than 45 s; null with why when it cannot answer. */
async function vitalsForPlacement(t) {
  try {
    if (t.local) return { vitals: await localVitals(), error: null };
    // The probe (every two minutes in the daemon, persisted for every other process): a host found down is not waited for.
    await probeRestored;
    const p = lastProbe.get(t.route);
    if (p && p.up === false && Date.now() - p.ts < PROBE_DOWN_MS) return { vitals: null, error: `down at the last probe${p.error ? `: ${p.error}` : ''}` };
    const f = placeFailures.get(t.route);
    if (f && Date.now() - f.ts < PLACE_BACKOFF_MS) return { vitals: null, error: `not asked again for ${Math.ceil((PLACE_BACKOFF_MS - (Date.now() - f.ts)) / 1000)} s: it failed ${Math.round((Date.now() - f.ts) / 1000)} s ago (${f.error})` };
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), PLACE_WAIT_MS); timer.unref?.(); });
    const r = await Promise.race([remoteVitals(t.route, { maxAgeMs: 45_000, timeoutMs: PLACE_TIMEOUT_MS }), late]).finally(() => clearTimeout(timer));
    if (!r) return placeFailed(t.route, `no vitals within ${PLACE_WAIT_MS / 1000} s`);
    if (r.meta.error) return placeFailed(t.route, r.meta.error);
    placeFailures.delete(t.route);
    const age = Date.now() - Date.parse(r.value?.ts ?? '');
    if (!(age < 5 * 60_000)) return { vitals: null, error: `its last sample is ${Number.isFinite(age) ? `${Math.round(age / 60_000)} min` : 'of unknown'} age` };
    return { vitals: r.value, error: null };
  } catch (e) { return placeFailed(t.route, e.message); }
}

const given = (v) => v !== undefined && v !== null && v !== '';

// Memory placed on each host in the last few minutes (fleet.place reserve: true), which its vitals may not show yet: a
// sample can be up to 150 s old on the host and 45 s more in this cache, so back-to-back launches would all see the
// same free memory and pile onto one host. Kept in the process that answers fleet.place (the daemon, when one runs).
const RESERVE_MS = 4 * 60_000;
const reserved = new Map();   // route -> [{ ts, gb }]
/** Tests: forget every reservation. */
export const _resetReservations = () => reserved.clear();
function reservedGB(route, now = Date.now()) {
  const list = (reserved.get(route) ?? []).filter((r) => now - r.ts < RESERVE_MS);
  if (list.length) reserved.set(route, list); else reserved.delete(route);
  return list.reduce((n, r) => n + r.gb, 0);
}

/** Hold gb on route for the next few minutes (a launch placed there); returns what is held there now. */
function placeReserve(route, gb) {
  reserved.set(route, [...(reserved.get(route) ?? []), { ts: Date.now(), gb }]);
  return Math.round(reservedGB(route) * 10) / 10;
}

async function placeHere({ class: className = 'claude-session', exclude = [], prefer, needMemGB, reserve = false } = {}) {
  const t0 = Date.now();
  const { cat, me, targets } = await fleetHostsFor('placement');
  const classes = placement.classesOf(cat);
  const base = classes[className];
  if (!base) throw new Error(`unknown class ${JSON.stringify(className)}: one of ${Object.keys(classes).join(', ')}`);
  const cls = given(needMemGB) ? { ...base, needMemGB: Number(needMemGB) } : base;
  if (!Number.isFinite(Number(cls.needMemGB)) || Number(cls.needMemGB) < 0) throw new Error('needMemGB must be a number of GB');
  const ex = new Set((Array.isArray(exclude) ? exclude : [exclude]).filter((s) => typeof s === 'string' && s).map((s) => s.toLowerCase()));
  const namesOf = (t) => [t.route, t.display, ...(t.entry ? placement.hostNames(t.entry) : []), ...(t.local ? ['local', ...me.names] : [])].map((n) => String(n).toLowerCase());
  const excluded = targets.filter((t) => namesOf(t).some((n) => ex.has(n)));
  const judged = await Promise.all(targets.filter((t) => !excluded.includes(t)).map(async (t) => {
    const { vitals: v, error } = await vitalsForPlacement(t);
    const route = t.local ? 'local' : t.route;
    return { name: route, display: t.display, ...placement.judge({ vitals: v, policy: t.entry?.placement ?? {}, thresholds: placement.thresholdsFor(cat, t.entry), cls, className, error, pendingMemGB: reservedGB(route) }) };
  }));
  // The caller's own machine wins a near tie unless another is preferred: moving work costs something.
  const pref = !given(prefer) || targets.find((t) => namesOf(t).includes(String(prefer).toLowerCase()))?.local ? 'local' : String(prefer);
  const best = placement.choose(judged, { prefer: pref });
  return {
    ...(best && (reserve === true || reserve === 'true') ? { reserved: placeReserve(best.name, Number(cls.needMemGB) || 0) } : {}),
    host: best?.name ?? null, alias: best?.display ?? null, class: className, identity: me.identity, reason: placement.reasonFor(best, judged, className), score: best?.score ?? 0,
    candidates: judged.map(({ name, display, eligible, score, why, facts }) => ({ host: name, name: display, eligible, score, why, facts })),
    ...(excluded.length ? { excluded: excluded.map((t) => t.display) } : {}), ...(cat.found ? {} : { catalog: null }), ms: Date.now() - t0,
  };
}

// ssh's own words for a connection that never opened: the launch did not reach the host, so placing it again is safe.
const NEVER_CONNECTED = /connect to host .* (timed out|Connection refused|No route to host)|Could not resolve hostname|Network is unreachable/i;

/**
 * Every launch that runs on this machine, whoever asked (CLI, MCP, HTTP, a peer's rpc, the local leg of host "auto"):
 * the launch gate (core/launch-gate.js) is asked first when DROVER_LAUNCH_GATE is set, and with no gate this is exactly
 * launchMod.launch. A gate that says elsewhere (or hold, with another machine eligible) moves the launch to the machine
 * fleet.place picks with this one excluded; that machine starts it with force, so two guarded machines never hand a
 * launch back and forth (its own judge already refused a host whose guard is over its cap). force: true skips the gate.
 * The result carries gate: { decision, reason, movedTo, waitedS }.
 */
async function launchGated(args) {
  const className = launchGate.launchClassName(args);
  const adm = await launchGate.admit({ className, force: args.force, place: (o) => front['fleet.place']({ class: className, reserve: true, ...o }) });
  if (adm.proceed) {
    const r = await launchMod.launch(args, { actor: args.actor ?? OWNER });
    return adm.gate ? { ...r, gate: adm.gate } : r;
  }
  const { placement: _p, placementExclude: _x, force: _f, ...rest } = args;
  const r = await dispatch('launch.start', { ...rest, host: adm.place.host, force: true });
  return { ...r, gate: adm.gate };
}

/**
 * launch.start with host "auto": fleet.place for the launch's class (placement, else the engine's session class), then
 * the launch there. A chosen host that turns out to be unreachable (its vitals were recent, the host went down since)
 * is excluded and the launch placed once more; any other failure is the caller's, since the launch may have started.
 */
async function launchPlaced(args) {
  const { placement: placementClass, placementExclude, ...launchArgs } = args;
  const className = launchGate.launchClassName(args);
  const exclude = (Array.isArray(placementExclude) ? placementExclude : placementExclude ? [placementExclude] : []).map(String);
  let failed = null;
  for (let attempt = 0; ; attempt++) {
    const p = await front['fleet.place']({ class: className, reserve: true, ...(exclude.length ? { exclude } : {}) });
    if (!p.host) throw new Error(`nothing was started: ${p.reason}${failed ? `; before that ${failed}` : ''}`);
    try {
      // The local leg keeps the class: this machine's launch gate is asked about that same one.
      const r = p.host === 'local' ? await dispatchLocal('launch.start', { ...launchArgs, ...(placementClass ? { placement: placementClass } : {}) }) : await dispatch('launch.start', { ...launchArgs, host: p.host });
      return { ...r, placement: { host: r.gate?.movedTo ?? (p.host === 'local' ? hosts.localShortName() : p.host), class: className, reason: p.reason, ...(failed ? { retriedAfter: failed } : {}) } };
    } catch (e) {
      if (p.host === 'local' || attempt > 0 || !NEVER_CONNECTED.test(String(e?.message ?? ''))) throw e;
      failed = `${p.host} could not be reached (${String(e.message).slice(0, 160)})`;
      exclude.push(p.host);
    }
  }
}

/**
 * One host's docker.stacks through the read cache (see docker.fleet). A host that cannot answer and has nothing cached is
 * { ok: false, error }; one that runs Drover from before these ops is named as such.
 */
async function hostStacks(h, args, { fresh }) {
  const remote = h !== hosts.LOCAL;
  const host = remote ? h : hosts.localShortName(), route = remote ? h : 'local';
  const t1 = Date.now();
  const key = cache.keyFor('docker.stacks', remote ? { ...args, host: h } : args, { host: remote ? h : undefined });
  try {
    // A provider's host without Drover cannot answer the rpc (exit 97); its provider reads docker there instead.
    const provider = plugins.hostProvider(h);
    const load = () => callOn(remote ? h : '', 'docker.stacks', args, dispatchLocal, { timeoutMs: 45_000 })
      .catch((e) => (provider?.dockerStacks && /exited 97|Drover not installed/.test(e.message ?? '') ? provider.dockerStacks(h, args) : Promise.reject(e)));
    const r = await cache.get(key, load, { ttl: CACHE_POLICY['docker.stacks'], maxStale: 24 * 3600_000, fresh });
    return { ...r.value, host, route, ok: true, ms: Date.now() - t1, cache: r.meta };
  } catch (e) {
    const error = /unknown op docker\.stacks/.test(e.message ?? '') ? `${h} runs Drover code from before docker stacks: update Drover there (${UPDATE_HINT})` : e.message;
    return { host, route, ok: false, ms: Date.now() - t1, error, stacks: [] };
  }
}

/**
 * The fleet hosts a machine of this identity may read, from the fleet catalog (core/placement.js): with a catalog,
 * this identity's catalog machines only (a listed host the catalog leaves out, or gives another identity, is never
 * asked); a catalog that does not parse leaves only this machine; with none, every known host. named: the hosts a
 * caller named, refused when the catalog gives one to another identity (an uncatalogued name, a provider's host or
 * an ssh alias, stays the caller's choice). Pure: { known, refused } (test/search-coverage.test.js).
 */
export function fleetScope(known, cat, me, named = []) {
  if (!cat?.found) {
    if (cat?.invalid) return { known: known.filter((h) => h.name === hosts.LOCAL), refused: named.filter((n) => n !== hosts.LOCAL).map((n) => ({ host: n, reason: `this machine's fleet catalog is invalid (${cat.errors?.[0] ?? cat.file})` })) };
    return { known, refused: [] };
  }
  const mine = new Set(placement.scoped(cat, me?.identity).flatMap((h) => placement.hostNames(h)));
  const catalogued = new Set(cat.hosts.flatMap((h) => placement.hostNames(h)));
  const fleet = me?.identity ? `the ${me.identity} fleet` : 'this machine\'s fleet (this machine has no identity in the catalog)';
  return {
    known: known.filter((h) => h.name === hosts.LOCAL || mine.has(String(h.name).toLowerCase())),
    refused: named.filter((n) => n !== hosts.LOCAL && catalogued.has(String(n).toLowerCase()) && !mine.has(String(n).toLowerCase()))
      .map((n) => ({ host: n, reason: `${n} is not a host of ${fleet}` })),
  };
}

/**
 * The hosts a fleet-wide search asks: the ones named, or local plus every host of this machine's fleet (fleetScope)
 * that answered the last probe. Never probed on this machine (and no persisted probe): probe once now rather than
 * silently searching only here.
 */
async function fleetTargets(names) {
  const cat = await placement.loadCatalog();
  const me = await placement.whoAmI(cat, hosts.localShortName());
  const { known, refused } = fleetScope(await hosts.knownHosts(), cat, me, names ?? []);
  if (names?.length) {
    if (refused.length) throw new Error(refused[0].reason);
    for (const t of names) await hosts.assertKnownHost(t);
    return { targets: names, known };
  }
  await probeRestored;
  const others = known.filter((h) => h.name !== hosts.LOCAL).map((h) => h.name);
  if (!lastProbe.size) rememberProbe(await hosts.probeAll(others).catch(() => []));
  return { targets: [hosts.LOCAL, ...others.filter((n) => lastProbe.get(n)?.up)], known };
}

/** search.fleet's index searches: search.semantic on the fleet's hosts (args say remote: false), { perHost, coverage }. */
async function searchHosts(names, args) {
  const { targets, known } = await fleetTargets(names);
  const perHost = await askHosts(targets, 'search.semantic', args,
    (r, { route }) => ({ results: (r.results ?? []).map((x) => ({ ...x, route })), vector: r.vector ?? null, index: r.index ?? null, notes: r.notes ?? [], searchMs: r.ms ?? null }));
  return { perHost, coverage: fleetCoverage({ known, targets, perHost, probes: lastProbe, chosen: Boolean(names?.length), vectors: args.mode !== 'keyword' }) };
}
/** A search for remote kinds only (kinds: ["brain"]) asks no host; hosts it names must still be known. */
export const PROMPTS_HOST_MS = 12_000;
async function noHosts(names) {
  for (const t of names ?? []) await hosts.assertKnownHost(t);
  return { perHost: [], coverage: { searched: [], notCovered: [], partial: [] } };
}

/**
 * One op on every target host in parallel, this one included. A host answers { host, ok, ms, ...shape(r, where) },
 * or { host, ok: false, ms, error, results: [] } when it failed; where.host is the name its hits are shown under (this
 * machine's short name for local), where.route the alias to open a hit's session with (a host's own hostname need not
 * be an ssh alias). ms is the round trip from here; the search shapes add searchMs, the host's own time, so a slow
 * link or a busy front daemon is told apart from a slow host (ui/fleet-time.js).
 */
async function askHosts(targets, op, args, shape, { timeoutMs = 45_000, deadline = false } = {}) {
  return Promise.all(targets.map(async (h) => {
    const host = h === hosts.LOCAL ? hosts.localShortName() : h, route = h === hosts.LOCAL ? 'local' : h;
    const t1 = Date.now();
    try {
      const call = callOn(h === hosts.LOCAL ? '' : h, op, args, dispatchLocal, { timeoutMs });
      // deadline: this machine's own answer is held to the same time as a peer's (a local read has no timeout of its
      // own, and a busy daemon's can take longer than any peer's). The read itself goes on and warms what it reads.
      const r = await (deadline && h === hosts.LOCAL ? withDeadline(call, timeoutMs, `${host}: ${op} did not answer in ${Math.round(timeoutMs / 1000)} s`) : call);
      return { host, ok: true, ms: Date.now() - t1, ...shape(r, { host, route }) };
    } catch (e) { return { host, ok: false, ms: Date.now() - t1, error: e.message, results: [] }; }
  }));
}
function withDeadline(promise, ms, message) {
  let timer;
  promise.catch(() => {});   // settled late, after the deadline answered: nothing is left to hear it
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}

/**
 * The current titles of the fleet's live sessions, by session id, from the board's cached rows (no ssh, no read): a
 * prompt is filed under the label it was typed with, while every other surface names its session by the title it
 * has now, so the same work looked like two things (seen 2026-12-16: a prompt labelled by its folder, a session
 * titled by its task). A session that is no longer live has no entry.
 */
async function liveTitles() {
  let known = [];
  try { known = await hosts.knownHosts(); } catch { /* no fleet file */ }
  const out = new Map();
  for (const route of [hosts.LOCAL, ...known.map((h) => h.name).filter((n) => n !== hosts.LOCAL)]) {
    const v = cachedOnly(cache.keyFor('fleet.host', {}, { host: route }));
    for (const row of Array.isArray(v?.sessions) ? v.sessions : []) {
      const name = typeof row?.name === 'string' ? row.name.trim() : '';
      if (!name) continue;
      for (const id of [row.sessionId, row.id, row.threadId]) if (typeof id === 'string' && id && !out.has(id)) out.set(id, name);
    }
  }
  return out;
}
/** A prompt row with its session's identity: sessionTitle when the session is live, and { title, folder, host }. */
export function withPromptIdentity(p, titles) {
  const sessionTitle = typeof p.session === 'string' ? titles.get(p.session) ?? null : null;
  const folder = typeof p.cwd === 'string' && p.cwd ? p.cwd.replace(/\/+$/, '').split('/').at(-1) : '';
  const title = sessionTitle ?? (typeof p.label === 'string' && p.label ? p.label : null) ?? p.project ?? (typeof p.session === 'string' ? p.session.slice(0, 8) : '');
  return { ...p, ...(sessionTitle ? { sessionTitle } : {}), identity: { title, ...(folder && folder !== '~' ? { folder } : {}), host: p.route ?? p.host ?? null } };
}

/**
 * What a fleet search could not see, so an empty answer is honest: every fleet host that was not asked (down at the
 * last probe, with its error) or that failed, and in partial the hosts that answered without vectors (keyword only).
 * Hosts from a host provider (core/plugins.js) are left out unless asked for by name: they come and go, and most run
 * no Drover. With hosts chosen by the caller, only those count.
 */
export function fleetCoverage({ known = [], targets = [], perHost = [], probes = new Map(), chosen = false, vectors = true } = {}) {
  const asked = new Set(targets);
  const notCovered = [], partial = [];
  if (!chosen) {
    for (const h of known) {
      if (h.name === hosts.LOCAL || h.ephemeral || plugins.hostProvider(h.name) || asked.has(h.name)) continue;
      const p = probes.get(h.name);
      notCovered.push({ host: h.name, reason: p ? `down at the last probe${p.error ? `: ${String(p.error).slice(0, 120)}` : ''}` : 'never probed' });
    }
  }
  for (const p of perHost) {
    if (!p.ok) notCovered.push({ host: p.host, reason: String(p.error ?? 'failed').slice(0, 200) });
    else if (vectors && p.vector && p.vector !== 'ok') partial.push({ host: p.host, reason: `keyword only (vectors ${p.vector})` });
  }
  return { searched: perHost.filter((p) => p.ok).map((p) => p.host), notCovered, partial };
}

const lastProbe = new Map(); // host -> { up, ms, ts }
/** Record probe results, stamped now; restored ones (keepTs) keep the time they were taken. */
export function rememberProbe(list, { keepTs = false } = {}) {
  for (const p of list) lastProbe.set(p.host, { ...p, ts: keepTs && Number.isFinite(p.ts) ? p.ts : Date.now() });
}
// Restore the last probe from the persisted cache so a restarted daemon (or a fresh CLI / MCP
// process, which shares the cache directory) knows which hosts answered. Awaitable: search.fleet
// in a one-shot `drover search` must not pick its hosts before this lands. Each restored row keeps the time it was
// taken: placement trusts a "down" only while it is recent, and a copy from yesterday must not read as fresh.
const probeRestored = (async () => { const p = await cache.get(cache.keyFor('host.probe.last'), async () => [], { ttl: Infinity, maxStale: Infinity }).catch(() => null); if (p?.value?.length) rememberProbe(p.value, { keepTs: true }); })();

/** Dispatch an op locally. */
export async function dispatchLocal(op, args = {}) {
  const fn = local[op] ?? front[op];
  if (!fn) throw new Error(`unknown op ${op}${typeof op === 'string' && op.startsWith('docker.') ? `: ${docker.NOT_OFFERED}` : ''}`);
  return fn(args ?? {});
}

/**
 * How long a forwarded op may take on the other host. Ops that move git objects over the network get as long as a
 * launch (a plugin names its own: core/plugins.js hostTimeoutMs), the docker verbs stop
 * their own docker within 110 s (core/docker.js), and remote.js keeps a retired peer alive longer than any of these
 * (150 s). files.wait gets its whole wait plus a minute for ssh, the remote rpc starting and the last stat pass. Run
 * from `drover op` it has a peer of its own, which nothing else can retire; through a daemon (where MCP caps it at
 * 110 s) a longer wait would still end at 150 s if a rollout retired that peer under it.
 */
const HOST_TIMEOUT_MS = { 'docker.restart': 120_000, 'docker.start': 120_000, 'docker.exec': 120_000, 'docker.run': 120_000, 'prompts.sync': 140_000 };
const WAIT_REPLY_EVERY_MS = 2000;
/** sessions.waitReply's timeout: 60 s unless given, between 1 s and 10 minutes. */
export function waitReplyLimits({ timeoutSec } = {}) {
  const n = timeoutSec === undefined || timeoutSec === null || timeoutSec === '' ? 60 : Number(timeoutSec);
  if (!Number.isFinite(n) || n < 1) throw new Error('timeoutSec must be a number of seconds, 1 or more');
  return { timeoutSec: Math.min(600, n) };
}
export const _waitReply = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))) };

export function hostTimeoutMs(op, args = {}) {
  if (op === 'files.wait') return waitLimits(args).timeoutSec * 1000 + 60_000;
  if (op === 'agents.wait') return waitReplyLimits(args).timeoutSec * 1000 + 60_000;
  if (op === 'agents.send' && Number(args.waitFor) > 0) return waitReplyLimits({ timeoutSec: args.waitFor }).timeoutSec * 1000 + 90_000;
  if (op === 'sessions.waitReply') return waitReplyLimits(args).timeoutSec * 1000 + 60_000;
  return HOST_TIMEOUT_MS[op] ?? (op.startsWith('launch') ? 120_000 : 60_000);
}

/**
 * search.semantic as the front answers it: a plugin's remote source (the brain) is asked here, once, beside the index
 * search on the host named (this one by default), and its hits fused in by rank (core/search/remote.js). The index
 * search goes out with remote: false and without callerCwd, so the host, or this host's daemon behind the search
 * service, does not ask the source again; a call for remote kinds only searches no index.
 */
async function semanticFront(host, args) {
  const t0 = Date.now();
  str(args.query, 'query', { max: 2000 });
  const leg = remoteSearch.begin(args, { host });
  const indexSearch = (a) => (!host || host === hosts.LOCAL ? dispatchLocal('search.semantic', a) : callOn(host, 'search.semantic', a, dispatchLocal, { timeoutMs: hostTimeoutMs('search.semantic', a) }));
  const noIndex = async () => {
    if (host) await hosts.assertKnownHost(host);
    return { host: hosts.localShortName(), query: args.query, mode: ['keyword', 'semantic'].includes(args.mode) ? args.mode : 'hybrid', vector: null, results: [], sessions: [], notes: [] };
  };
  const [r, rem] = await Promise.all([leg.local ? indexSearch(leg.localArgs) : noIndex(), leg.done]);
  if (!rem.remote) return r;
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
  return { ...r, ...(leg.local ? {} : { ms: Date.now() - t0 }), results: remoteSearch.withRemote(r.results ?? [], rem.lists, limit), remote: rem.remote };
}

/**
 * Dispatch with host routing: {host:'box-a'} forwards to that box's drover rpc. Every call is timed by op name
 * (core/perf.js, daemon.perf), an op on another host under "<op> @host" so a slow machine is told from a slow op.
 */
export function dispatch(op, args = {}) {
  const h = args?.host;
  return perf.time(typeof op === 'string' && h && h !== hosts.LOCAL && !FRONT_ONLY.has(op) ? `${op} @host` : String(op), () => dispatchRouted(op, args));
}

// ---- the fleet manager lives on one host, and its ops find it
// Not sessions.seen: it marks a Grok bot's thread read and takes no other id, so it must reach its own check and say so.
const MANAGER_SESSION_OPS = new Set(['sessions.message', 'sessions.transcript', 'sessions.get', 'sessions.lastReply', 'sessions.answer']);
/** An op for the fleet manager: any openclaw.* op, or a session op on its id ("manager", "openclaw"). */
export function isManagerOp(op, args) {
  if (typeof op !== 'string') return false;
  return op.startsWith('openclaw.') || (MANAGER_SESSION_OPS.has(op) && openclaw.isManagerId(args?.id));
}
export const _managerDeps = { configured: () => openclaw.configured(), where: () => managerWhere.get(), isDaemon: () => isDaemon() };

/**
 * The host a manager op goes to when the caller named none. This machine when it has a manager; else the host one
 * was last seen on (core/manager-where.js). Before, such a call ran here and answered "session not found", which
 * is what every client showed whenever its board had just lost the manager's host to a failed read. A session op
 * for a manager nobody has seen says so; an openclaw.* op still runs here and answers "not configured on this host".
 */
async function managerHostFor(op, rest) {
  if (_managerDeps.configured()) return null;
  const known = await _managerDeps.where().catch(() => null);
  if (known?.host && known.host !== hosts.LOCAL) return known.host;
  if (!known?.host && MANAGER_SESSION_OPS.has(op)) throw Object.assign(new Error("the manager's host is not known yet"), { managerHost: null });
  return null;
}

/** A manager op whose host did not answer says which host and why; what that host itself answered passes as it is. */
const managerUnreachable = (host) => (e) => { throw e?.remote || /^manager host /.test(e?.message ?? '') ? e : Object.assign(new Error(`manager host ${host} is unreachable: ${e?.message ?? e}`), { managerHost: host, unreachable: true }); };

/**
 * sessions.message to a manager on another host. Its reply streams back over the same link (core/remote.js
 * RELAYED) while the call runs there for up to the manager's own 15 minutes. wait: false in the daemon answers as
 * soon as that host has recorded the message ({ ok, pending, event, turnId, thread, host }), as a local manager does;
 * the reply then arrives as `manager` notices and in the transcript. A host from before the notices sends none, so
 * the call answers when its reply does, as before. Any other process waits (it would exit under the reply).
 */
async function managerMessageOn(host, rest) {
  const noWait = rest.wait === false || rest.wait === 'false';
  const call = (onEvent) => callOn(host, 'sessions.message', rest, dispatchLocal, { timeoutMs: 905_000, ...(onEvent ? { onEvent } : {}) });
  if (!noWait || !_managerDeps.isDaemon()) return call().catch(managerUnreachable(host));
  return new Promise((resolve, reject) => {
    let pending = null;
    const run = call(({ event, data }) => {
      const t = data?.turn;
      if (pending || event !== 'turn' || t?.role !== 'user' || !t.id) return;
      pending = { thread: data.thread ?? 'main', turnId: `pending:${t.id}`, inReplyTo: t.id };
      resolve({ ok: true, pending: true, event: t.id, turnId: pending.turnId, thread: pending.thread, host, session: { id: 'manager', name: 'manager', status: 'busy' } });
    });
    run.then((r) => { if (!pending) resolve(r); }, (e) => {
      if (!pending) { try { managerUnreachable(host)(e); } catch (x) { reject(x); } return; }
      // The host answered the turn with an error: it already sent that as a notice and recorded it. A link that died
      // under the reply says so here, once; the reply may still land in the transcript (the host finishes what it runs).
      if (!e?.remote) relayEvent(host, 'manager', { ...pending, phase: 'error', linkLost: true, error: `lost the link to ${host} while the manager was answering (${String(e?.message ?? e).slice(0, 200)}); its reply may still arrive in the transcript` });
    });
  });
}

async function dispatchRouted(op, args = {}) {
  let { host, ...rest } = args ?? {};
  if (!host && isManagerOp(op, rest)) host = (await managerHostFor(op, rest)) ?? host;
  // host "auto": the fleet's placement picks the machine (core/placement.js), then the launch goes there.
  if (op === 'launch.start' && host === 'auto') return launchPlaced(rest);
  // A search's remote sources are asked here, at the front, only when the call says remote: true (core/search/remote.js);
  // any other search, a host's over rpc or an older client's, searches the index alone. callerCwd, which only the
  // front's work guard reads, never goes on to another host. search.fleet runs here whatever host it names, but its
  // guard still reads that host.
  if (op === 'search.semantic') {
    if (remoteSearch.frontCall(rest)) return semanticFront(host, rest);
    delete rest.callerCwd;
  }
  // host is an argument of these, not where they run.
  if ((op === 'search.fleet' || op === 'prompts.list' || op === 'focus.set' || op === 'agents.list') && host !== undefined) rest.host = host;
  // An op on one agent runs where the agent is: the host named, else here, else the one host whose board shows it.
  if (AGENT_OPS.has(op)) return agentRouted(op, host, rest);
  // A docker op this table does not have (down, rm, kill, ...) is refused here, never forwarded for another host to refuse.
  if (typeof op === 'string' && op.startsWith('docker.') && !local[op] && !front[op]) return dispatchLocal(op, rest);
  if (!host && op === 'sessions.message' && !openclaw.isManagerId(rest.id) && !grok.isGrokTarget(rest.id)) return messageHereOrWhereItLives(rest);
  if (FRONT_ONLY.has(op) || !host || host === hosts.LOCAL) return dispatchLocal(op, rest);
  // A key, keys, a forced paste or an answer on a pane there: the hub's holds for that host first (remoteHold).
  if (HELD_ACTS.has(op)) {
    const blocked = await remoteHold(host, op, rest);
    if (blocked) return { ok: false, refused: true, reason: blocked, host };
  }
  if (op === 'sessions.answer') return answerOn(host, rest);
  // A manager on another host answers inside the call (its drover rpc is not the daemon, so wait: false waits there):
  // it gets the manager's own 15-minute budget, and this daemon answers wait: false itself (managerMessageOn).
  if (op === 'sessions.message' && openclaw.isManagerId(rest.id)) return managerMessageOn(host, rest);
  if (isManagerOp(op, rest) && op !== 'sessions.answer') return callOn(host, op, rest, dispatchLocal, { timeoutMs: hostTimeoutMs(op, rest) }).catch(managerUnreachable(host));
  if (op === 'launch.start' && rest.engine === hermes.ENGINE) await requireHermesLaunch(host);
  else if (op === 'launch.start' && effortGiven(rest.effort)) await requireLaunchEfforts(host);
  // A completion text is checked here first; a host whose Drover predates it drops the field and starts the session
  // anyway, so the result says the session is not tracked (no probe op: an unknown one would retire that host's peer).
  if (op === 'launch.start' && launchMod.checkDone(rest.engine ?? 'claude', rest)) {
    const r = await callOn(host, op, rest, dispatchLocal, { timeoutMs: hostTimeoutMs(op, rest) });
    return r && typeof r === 'object' && !r.done ? { ...r, doneIgnored: `${host} runs Drover code from before launch completion texts: the session started, but is not tracked for done; update Drover there (${UPDATE_HINT})` } : r;
  }
  if (op === 'files.wait') return callOn(host, op, rest, dispatchLocal, { timeoutMs: hostTimeoutMs(op, rest) }).catch((e) => {
    throw /unknown op files\.wait/.test(e?.message ?? '') ? new Error(`${host} runs Drover code from before files.wait: update Drover there (${UPDATE_HINT})`) : e;
  });
  if (op === 'sessions.message' && !grok.isGrokTarget(rest.id)) return messageThere(host, rest);
  return callOn(host, op, rest, dispatchLocal, { timeoutMs: hostTimeoutMs(op, rest) });
}

/** sessions.message to another host: past a question the hub's delegate holds there, as a turn of its own (remoteQuestion). */
async function messageThere(host, rest) {
  const held = await remoteQuestion(host, 'sessions.message', rest);
  const r = await messageOrQueue(host, held ? { ...rest, turn: true } : rest);
  return held ? { ...r, held: true, queued: true, note: HELD_TURN_NOTE } : r;
}

/**
 * sessions.message with no host named. Senders rarely name one (751 of 844 sends in a month of this fleet's agent
 * transcripts did not), and the commonest failure was "session not found" for a session that is live on another
 * machine: the sender then read the error's hint and sent again. When this machine does not have the session
 * (nothing was delivered or recorded) and the board's cached rows show it live on exactly one other host, by its
 * full id or its exact name and read within the last two minutes, the message goes there, and the result says so
 * (routedTo). The two minutes are asOf, the time those rows were read: a failed refresh stamps ts with the failure
 * and can keep sessions for a day. Anything less certain (two candidates, an id prefix, an old or undated row, a
 * missing seenAgoS) stays the error with its hint.
 */
const ROUTE_SEEN_MAX_S = 120;
/**
 * An op on one agent (core/agents.js ROUTED). The manager and a Grok bot are reached as sessions.message reaches them
 * (their gateway, their inbox: no screen to read). With a host named it runs there; a host whose Drover predates
 * agents.* gets the same act through the ops it has (agents.js legacy), and a send to a host that cannot be reached
 * waits in the mailbox as sessions.message's does. With no host it runs here, and when this machine has no such agent
 * and the board shows it live on exactly one other host (read in the last two minutes), there.
 */
async function agentRouted(op, host, rest) {
  const id = typeof rest.id === 'string' ? rest.id.trim() : '';
  if (op === 'agents.send' && (openclaw.isManagerId(id) || grok.isGrokTarget(id))) {
    const r = await dispatchRouted('sessions.message', { ...(host ? { host } : {}), id, text: rest.text, actor: rest.actor, ...(rest.wait === undefined ? {} : { wait: rest.wait }), ...(rest.thread === undefined ? {} : { thread: rest.thread }) });
    return { ...r, ok: r?.ok !== false, via: 'inbox' };
  }
  const there = async (h, args) => {
    const call = (o, a) => callOn(h, o, a, dispatchLocal, { timeoutMs: hostTimeoutMs(o, a) });
    // A key or an answer on its pane there: the hub's holds for that host first (remoteHold).
    const blocked = await remoteHold(h, op, args);
    if (blocked) return { ok: false, refused: true, reason: blocked, host: h };
    // A message that would answer a question the delegate holds there goes in as a turn of its own (remoteQuestion).
    const held = op === 'agents.send' && await remoteQuestion(h, op, args);
    try { const r = await call(op, held ? { ...args, turn: true } : args); return held ? { ...r, held: true, queued: true, note: HELD_TURN_NOTE } : r; }
    catch (e) {
      if (String(e?.message ?? '').includes(`unknown op ${op}`)) return agentLegacy(op, args, call, h);
      // That host cannot be reached at all: a plain message waits for it, as sessions.message's does.
      if (op === 'agents.send' && mailbox.isUnreachable(e)) return { ...(await messageOrQueue(h, { id: args.id, text: args.text, actor: args.actor })), via: 'inbox' };
      throw e;
    }
  };
  if (host && host !== hosts.LOCAL) return there(host, rest);
  try { return await dispatchLocal(op, rest); }
  catch (e) {
    if (!e?.agentNotFound || host === hosts.LOCAL) throw e;
    // Not on this machine: the board's cached rows (no ssh) may show it live on another.
    const elsewhere = TMUX_TARGET_RE.test(id) ? [] : await elsewhereFromCache(id, { exclude: [hosts.LOCAL] }).catch(() => []);
    const only = elsewhere.length === 1 ? elsewhere[0] : null;
    if (!only || !(only.id === id || only.name === id) || !(Number.isFinite(only.seenAgoS) && only.seenAgoS <= ROUTE_SEEN_MAX_S) || !only.route || only.route === hosts.LOCAL) {
      if (elsewhere.length) { e.message = withElsewhere(e.message, elsewhere); e.elsewhere = elsewhere; }
      throw e;
    }
    const r = await there(only.route, { ...rest, id: only.id });
    return { ...r, routedTo: { host: only.route, id: only.id, name: only.name ?? null, why: `not on this machine; the board shows it on ${only.route} only` } };
  }
}

async function messageHereOrWhereItLives(rest) {
  try { return await dispatchLocal('sessions.message', rest); }
  catch (e) {
    const want = typeof rest.id === 'string' ? rest.id.trim() : '';
    const found = Array.isArray(e?.elsewhere) ? e.elsewhere : [];
    const only = found.length === 1 ? found[0] : null;
    if (!only || !/^session not found/.test(e.message ?? '') || !(only.id === want || only.name === want) || !(Number.isFinite(only.seenAgoS) && only.seenAgoS <= ROUTE_SEEN_MAX_S) || !only.route || only.route === hosts.LOCAL) throw e;
    const r = await messageThere(only.route, rest);
    return { ...r, routedTo: { host: only.route, id: only.id, name: only.name ?? null, why: `not on this machine; live on ${only.route} as of ${only.seenAgoS} s ago, the only host that shows it` } };
  }
}

/**
 * sessions.message to another host. When ssh cannot reach that host at all (core/mailbox.js isUnreachable), the
 * message waits in this host's mailbox for that host to collect (its daemon pulls when DROVER_MAILBOX_PULL names
 * it) instead of failing; the result says queued and why. Any answer from the host itself, errors included, is
 * passed on as it is.
 */
async function messageOrQueue(host, rest) {
  try { return await callOn(host, 'sessions.message', rest, dispatchLocal, { timeoutMs: hostTimeoutMs('sessions.message', rest) }); }
  catch (e) {
    // That host has no such session: the board's cached rows here may show it live on another (this one included).
    if (/^session not found/.test(e?.message ?? '') && !e.elsewhere && !/resend with/.test(e.message)) {
      const elsewhere = await elsewhereFromCache(rest.id, { exclude: [host] }).catch(() => []);
      if (elsewhere.length) { e.message = withElsewhere(e.message, elsewhere, host); e.elsewhere = elsewhere; }
      throw e;
    }
    if (!mailbox.isUnreachable(e)) throw e;
    const text = str(rest.text, 'text');
    const mid = await mailbox.enqueue({ to: host, id: str(rest.id, 'id', { max: 200 }), text, actor: rest.actor, why: e.message });
    await events.append({ type: 'message', to: { kind: 'claude', host, id: rest.id }, text, delivery: { ok: false, queued: true, via: 'mailbox', mailbox: mid } }, { actor: rest.actor ?? OWNER }).catch(() => {});
    return { ok: false, queued: true, mailbox: mid, host, why: `${host} is not reachable from here (${e.message}); the message waits in this host's mailbox until ${host} collects it (it must set DROVER_MAILBOX_PULL)` };
  }
}

/**
 * sessions.answer on another host. A host whose Drover predates the op answers "unknown op" (after callOn has
 * retired a stale peer once, core/remote.js): then the window is looked up there with sessions.get and the key
 * pressed with tmux.answer, which every host has, so a dialog anywhere can be answered before every box updates.
 */
async function answerOn(host, args) {
  try { return await callOn(host, 'sessions.answer', args, dispatchLocal, { timeoutMs: hostTimeoutMs('sessions.answer') }); }
  catch (e) {
    if (!/unknown op sessions\.answer/.test(e?.message ?? '')) throw e;
    const id = str(args.id, 'id', { max: 200 });
    let target = WINDOW_TARGET.test(id) ? id : null;
    if (!target) {
      const s = await callOn(host, 'sessions.get', { id }, dispatchLocal, { timeoutMs: 25_000 });
      if (!s) throw new Error('session not found');
      // As answerTarget: only a Claude session's registry names its pane, so the fallback presses nothing the op would not.
      if ((s.engine ?? 'claude') !== 'claude' || !s.tmux) throw new Error(NO_PANE);
      target = windowOf(s.tmux);
    }
    const r = await callOn(host, 'tmux.answer', { target, key: args.key, expect: args.expect, actor: args.actor }, dispatchLocal, { timeoutMs: hostTimeoutMs('tmux.answer') });
    return { ...r, target };
  }
}

/**
 * Before a Hermes launch goes to another host, make sure the code that will run it launches Hermes: older code reads
 * any engine but codex as claude and would start a Claude session. Code that launches Hermes knows hermes.status (an
 * effort on the launch is covered too: it came with efforts), and callOn first retires a peer that predates the
 * host's update, so only a host that really runs old code is refused, and nothing is started there.
 */
async function requireHermesLaunch(host) {
  try { await callOn(host, 'hermes.status', {}, dispatchLocal, { timeoutMs: 60_000 }); }
  catch (e) {
    if (/unknown op hermes\.status/.test(e?.message ?? '')) throw new Error(`${host} runs Drover code that cannot launch Hermes (it would start Claude instead), so nothing was started; update Drover there (${UPDATE_HINT})`);
    throw e;
  }
}

/**
 * Before a launch with an effort goes to another host, make sure the code that will run it knows efforts.
 * An older daemon (pre-rename apxw included) would drop the unknown field and start the agent at its default effort; it answers
 * "unknown op launch.efforts" instead, and callOn first retires a peer that predates the host's update
 * (core/remote.js), so only a host that really runs old code is refused, and nothing is started there.
 */
async function requireLaunchEfforts(host) {
  try { await callOn(host, 'launch.efforts', {}, dispatchLocal, { timeoutMs: 60_000 }); }
  catch (e) {
    if (/unknown op launch\.efforts/.test(e?.message ?? '')) {
      throw new Error(`${host} runs Drover code that cannot set a launch effort (it does not know launch.efforts), so nothing was started; update Drover there (${UPDATE_HINT}) or launch without effort`);
    }
    throw e;
  }
}

/**
 * Read ops served through the stale-while-revalidate cache (ttl in ms). A
 * cached answer comes back at once; if it is older than ttl the daemon refreshes
 * behind it. Pass `fresh: true` to force a load. Mutations invalidate below.
 */
export const CACHE_POLICY = {
  'prs.list': 60_000, 'prs.get': 30_000,
  'tmux.windows': 5_000, 'tmux.sessions': 10_000, 'sessions.list': 10_000, 'sessions.get': 10_000,
  'host.facts': 60_000, 'host.identity': 600_000, 'host.list': 60_000, 'launch.profiles': 60_000,
  'events.state': 5_000, 'events.tail': 5_000, 'features.list': 5_000, 'features.get': 5_000, 'memory.overview': 30_000, 'memory.repos': 300_000,
  'reflections.list': 30_000, 'reflections.repos': 30_000, 'skills.workshop.list': 15_000, 'skills.workshop.changes': 15_000, 'skills.workshop.drafts': 15_000, 'skills.workshop.usage': 60_000, 'terminals.list': 5_000, 'headless.list': 3_000,
  'credentials.status': 3_000, 'survey.list': 10_000,
  'files.roots': 30_000, 'openclaw.status': 30_000, 'openclaw.check': 30_000, 'openclaw.feed': 10_000, 'native.summary': 5_000, 'native.board': 3_000, 'agents.list': 3_000, 'openclaw.threads': 3_000, 'prompts.list': 15_000,
  'docker.stacks': 30_000, 'hermes.status': 10_000,
};
const INVALIDATES = {
  'agents.send': ['events.', 'tmux.', 'openclaw.threads', 'native.'], 'agents.answer': ['tmux.', 'fleet.', 'events.', 'native.', 'sessions.', 'agents.'], 'agents.keys': ['tmux.'], 'agents.interrupt': ['tmux.', 'fleet.', 'native.', 'sessions.', 'headless.'],
  'agents.seen': ['sessions.', 'fleet.', 'native.', 'agents.'], 'agents.report': ['sessions.', 'tmux.', 'fleet.', 'native.', 'agents.'], 'agents.release': ['sessions.', 'tmux.', 'fleet.', 'native.', 'agents.'],
  'tmux.send': ['tmux.'], 'tmux.keys': ['tmux.'], 'tmux.new': ['tmux.', 'fleet.', 'native.'], 'tmux.kill': ['tmux.', 'fleet.', 'native.'], 'tmux.rename': ['tmux.', 'fleet.'],
  'sessions.message': ['events.', 'openclaw.threads'], 'launch.start': ['sessions.', 'tmux.', 'fleet.', 'events.', 'headless.', 'credentials.', 'native.'],
  'headless.send': ['headless.', 'events.'], 'headless.stop': ['headless.', 'sessions.', 'fleet.', 'native.'], 'headless.interrupt': ['headless.', 'sessions.', 'native.'],
  'events.append': ['events.', 'features.'], 'events.importLegacy': ['events.', 'features.'], 'features.upsert': ['events.', 'features.'],
  'memory.handoff.write': ['memory.', 'events.'], 'reflections.add': ['reflections.', 'memory.'], 'reflections.mark': ['reflections.', 'memory.'],
  'reflections.edit': ['reflections.', 'memory.'], 'reflections.apply': ['reflections.', 'memory.'],
  'skills.workshop.archive': ['skills.'], 'skills.workshop.restore': ['skills.'], 'skills.workshop.undo': ['skills.'],
  'skills.workshop.applyDraft': ['skills.'], 'skills.workshop.discardDraft': ['skills.'], 'skills.workshop.setMode': ['skills.'],
  'terminals.open': ['terminals.'], 'terminals.close': ['terminals.'],
  'credentials.throttle': ['credentials.'], 'survey.run': ['survey.', 'events.'],
  'tmux.answer': ['tmux.', 'fleet.', 'events.', 'native.'], 'sessions.answer': ['tmux.', 'fleet.', 'events.', 'native.', 'sessions.', 'agents.'],
  'settings.set': ['settings.', 'events.'], 'settings.reset': ['settings.', 'events.'], 'notify.mute': ['settings.', 'events.'], 'notify.unmute': ['settings.', 'events.'],
  'notify.test': ['notify.', 'events.'], 'notify.send': ['notify.', 'events.'],
  'sessions.seen': ['events.', 'sessions.'],
  'openclaw.sweep': ['openclaw.', 'events.'], 'openclaw.settings.set': ['openclaw.', 'events.'], 'openclaw.settings.reset': ['openclaw.', 'events.'],
  'uploads.put': ['uploads.', 'events.'], 'uploads.remove': ['uploads.', 'events.'], 'files.write': ['files.', 'events.'],
  'docker.restart': ['docker.'], 'docker.start': ['docker.'], 'docker.exec': ['docker.'], 'docker.run': ['docker.'],
  'prompts.sync': ['prompts.'], 'prompts.mark': ['prompts.', 'events.'],
  'ask.create': ['events.', 'notify.'], 'ask.cancel': ['events.'], 'ask.deliver': ['events.'], 'ask.mark': ['events.'], 'ask.page': ['events.'],
};

// Keys whose value is a secret, the redactor's list ("credentials" plural only, so a launch's credential pool id stays).
const SECRET_KEY = /token|secret|passw(?:or)?d|api[-_]?key|access[-_]?key|private[-_]?key|authorization|credentials/i;
// A long flag whose value is a credential (--password x, --github-token x, --client-secret x). Short flags are left
// alone: -p is a port to docker and a password only to a few tools.
const SECRET_FLAG = /^--(?:[\w-]*[-_])?(?:token|password|passwd|secret|api[-_]?key|access[-_]?key|private[-_]?key|authorization|credentials?)$/i;

// Text is redacted over its first WAL_WINDOW characters only: the log keeps 240, and some redaction rules cost the
// square of a long run (a 2 MB tmux.send text took minutes and froze the daemon inside the log write).
const WAL_WINDOW = 2048;
const walText = (s) => native.redactSecrets(s.slice(0, WAL_WINDOW), { hexSafe: true });

/**
 * One value for the op log, which syncs to every host: secret-named keys dropped and secrets redacted at any depth
 * (an exec argv, a nested env, a text), text redacted before it is trimmed so a cut never leaves half a secret, lists
 * and nesting capped.
 */
function walValue(v, depth = 0) {
  if (typeof v === 'string') { const r = walText(v); return r.length > 240 || v.length > WAL_WINDOW ? `${r.slice(0, 240)}… (+${v.length - 240})` : r; }
  if (Array.isArray(v)) return depth >= 4 ? '<list>' : v.slice(0, 20).map((x, i) => walItem(v[i - 1], x, depth + 1));
  if (v && typeof v === 'object') return depth >= 4 ? '<object>' : Object.fromEntries(Object.entries(v).filter(([k]) => !SECRET_KEY.test(k)).map(([k, x]) => [k, walValue(x, depth + 1)]));
  return v;
}

/**
 * One list item, read with the one before it: an argv value is redacted on its own, so the value after a credential
 * flag is withheld outright, and -u user:pass (curl) keeps the user (a docker uid:gid, digits:digits, stays).
 */
function walItem(prev, x, depth) {
  if (typeof x === 'string' && typeof prev === 'string') {
    if (SECRET_FLAG.test(prev)) return '[redacted]';
    if (prev === '-u' || prev === '--user') return walValue(x.replace(/^(?!\d+:\d+$)([^:]*:)[\s\S]+/, '$1[redacted]'), depth);
  }
  return walValue(x, depth);
}

/** Compact copy of args for the op log: no secrets, long text trimmed, event bodies summarized. */
function walArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (SECRET_KEY.test(k)) continue;
    // File bodies never reach the WAL: uploads keep path + bytes (in their own event), writes keep a hash.
    if (k === 'data' || k === 'content') out[k] = typeof v === 'string' ? `<${v.length} chars>` : '<omitted>';
    else if (k === 'event' && v && typeof v === 'object') out[k] = walValue({ type: v.type, ...(v.fid && { fid: v.fid }), ...(v.target && { target: v.target }), ...(v.about && { about: v.about }) });
    // A reflections.apply batch: which op on which id (edit bodies stay in the reflections log, not here).
    else if (k === 'ops' && Array.isArray(v) && v.some((o) => o && typeof o === 'object')) out[k] = v.slice(0, 50).map((o) => walValue(o && typeof o === 'object' ? { op: o.op, id: o.id } : o));
    else out[k] = walValue(v);
  }
  return out;
}
/** Every mutating op is written to the truth file as an `op` event (the WAL): who did what, where, with what result. */
async function wal(op, args, { ok, ms, error, result }) {
  if (op === 'events.append' || op === 'events.importLegacy' || op === 'sessions.seen') return; // those are WAL writes already (sessions.seen: its receipt)
  try {
    const summary = result && typeof result === 'object' ? Object.fromEntries(Object.entries(result).filter(([k, v]) => ['ok', 'refused', 'target', 'headlessId', 'sessionId', 'threadId', 'id', 'event', 'via', 'queuedBehindTurn', 'turnId', 'number', 'url', 'credential', 'effort', 'ref', 'sha', 'branch', 'running', 'project', 'service', 'verb', 'count', 'exitCode', 'timedOut', 'done'].includes(k) && (typeof v !== 'object' || v === null)).map(([k, v]) => [k, k === 'url' || k === 'done' ? walValue(v) : v])) : undefined;   // a URL can carry user:password@; done is a launch's completion text, as the host that ran it took it; the rest are ids
    await events.append({ type: 'op', op, target: args?.host ?? 'local', args: walArgs(args), ok, ms, ...(error && { error: walText(String(error)).slice(0, 300) }), ...(summary && { result: summary }) }, { actor: args?.actor ?? OWNER });
  } catch { /* the WAL must never break the op */ }
}

/** A write: recorded in the truth file wherever it runs. */
export const isWrite = (op) => isMutating(op) || Boolean(INVALIDATES[op]);
/**
 * A manager turn was announced (its own, or relayed from the host that runs it): the cached thread list is now wrong.
 * A send with wait: false returns, and drops that cache, before the reply exists, so the list read while the reply
 * was streaming said busy and was served again after it finished: clients showed "answering" on a finished thread.
 */
export function noteProgress(event, data) { if (event === 'turn' && data?.id === 'manager') cache.invalidate('openclaw.threads'); }

/**
 * Run an op the way every front must: a write (a mutating op, or one that drops cache entries) is recorded in the
 * truth file with its actor and outcome, and the cache entries it touches are dropped; a read passes straight through,
 * uncached. The daemon reaches this through dispatchCached; the CLI and the MCP server with no daemon to answer call
 * it directly, so their writes are recorded too. actor: who, when the args name nobody (the WAL's default is the owner).
 */
export async function dispatchRecorded(op, args = {}, { actor } = {}) {
  const inv = INVALIDATES[op];
  if (!isWrite(op)) return dispatch(op, args);
  const rec = actor && !args?.actor ? { ...args, actor } : args ?? {};
  const t0 = Date.now();
  let result;
  try { result = await dispatch(op, rec); }
  catch (e) { await wal(op, rec, { ok: false, ms: Date.now() - t0, error: e.message }); throw e; }
  if (inv) cache.invalidate(...inv);
  await wal(op, rec, { ok: true, ms: Date.now() - t0, result });
  // features.list and features.get are folds of the same truth file: any write may have added a feature event.
  cache.invalidate('events.', 'features.');
  return result;
}

// Per-op cache rules beyond the ttl. prompts.list: opening Prompts asked every host live each time (tens of seconds
// on a loaded fleet, measured 2026-12-16). Its browse pages (a who/engine/label/hosts choice, no words, no cursor, no
// time range) are a small set of keys, so those are answered from memory and refreshed behind; a search or a later
// page is always live. Never older than ten minutes, and never written to disk (the spool already holds the text).
const PROMPTS_LIVE_ARGS = ['q', 'before', 'beforeTs', 'since', 'until', 'session', 'cwd', 'id'];
const CACHE_OPTS = { 'prompts.list': { maxStale: 10 * 60_000, persist: false, when: (a) => !PROMPTS_LIVE_ARGS.some((k) => a?.[k] !== undefined && a[k] !== null && a[k] !== '') } };

/** Dispatch with caching: returns { result, cache } where cache is the SWR metadata (null for uncached ops). */
export async function dispatchCached(op, args = {}) {
  const { fresh, ...rest } = args ?? {};
  const opts = CACHE_OPTS[op];
  const ttl = opts?.when && !opts.when(rest) ? 0 : CACHE_POLICY[op], force = fresh === true || fresh === 'true';
  // An uncached op that keeps its own cache (fleet.summary, or a plugin's) still has to hear fresh.
  if (!ttl) return { result: await dispatchRecorded(op, force ? { ...rest, fresh: true } : rest), cache: null };
  const key = cache.keyFor(op, rest, { host: rest.host });
  // native.board and native.summary are built from fleet.summary's own cache: a forced read refreshes that one too,
  // or a session started seconds ago would stay missing until fleet.summary turned over. The key leaves fresh out.
  const load = force && FRESH_THROUGH.has(op) ? () => dispatch(op, { ...rest, fresh: true }) : () => dispatch(op, rest);
  const how = { ttl, ...(opts?.maxStale ? { maxStale: opts.maxStale } : {}), ...(opts?.persist === false ? { persist: false } : {}) };
  let r = await cache.get(key, load, { ...how, fresh: force });
  // A cached miss is not an answer: a session started since (seconds ago) would stay "not found" until the cache
  // turned over, so a lookup that found nothing is read again before it is believed.
  if (MISS_RELOAD.has(op) && r.meta.hit && (r.value === null || r.value === undefined)) r = await cache.get(key, () => dispatch(op, rest), { ...how, fresh: true });
  return { result: r.value, cache: r.meta };
}
// Lookups whose cached "nothing" (null) is loaded again instead of served (dispatchCached).
const MISS_RELOAD = new Set(['sessions.get']);
// Cached ops that keep an inner cache of their own, which a forced read passes fresh on to (dispatchCached).
const FRESH_THROUGH = new Set(['native.board', 'native.summary', 'sessions.list']);

Object.assign(local, survey.ops, credentialOps, settingsOps, notifyOps, uploadOps, fileOps, fileWaitOps, openclaw.consoleOps, native.ops, searchOps, docker.ops, askOps, prs.ops, prompts.ops);
// The mailbox for hosts that take no inbound ssh (core/mailbox.js): the puller on such a host calls these over rpc.
Object.assign(local, { 'mailbox.take': (a) => mailbox.take(a), 'mailbox.ack': (a) => mailbox.ack(a), 'mailbox.status': () => mailbox.status() });
// Asks (core/ask): this host's ops, a peer's over its ssh rpc, and the alerts every client shows.
askDeps.dispatch = (op, args) => dispatchLocal(op, args);
askDeps.call = (host, op, args, opts) => (!host || host === hosts.LOCAL ? dispatchLocal(op, args) : callOn(host, op, args, dispatchLocal, opts));
askDeps.notify = async (alert) => (await notifier.emit([alert]))[0] ?? null;
survey._deps.dispatch = (op, args) => dispatch(op, args);
native._deps.dispatch = (op, args) => dispatch(op, args);
native._deps.localNames = () => new Set([hosts.localShortName(), hostname().split('.')[0]]);
local['cache.stats'] = async () => cache.stats();
// What this process's event loop and ops cost (core/perf.js): the daemon measures its loop, any process its ops.
local['daemon.perf'] = perf.ops_['daemon.perf'];
Object.assign(local, focus.ops);
// agents.*: one agent, one send (core/agents.js), built from the ops above.
const agentsApi = agentOps({
  local, dispatch: (op, args) => dispatch(op, args), sessionById,
  successor: (id) => handoffSuccessor(id, null),
  // An Antigravity session names no pane in its record: the one its own process holds, verified by pid.
  panelessTarget: async (s) => (s?.engine === antigravity.ENGINE && antigravity.configured() ? antigravity.verifiedPane(s) : null),
  engineInterrupt: (h) => engineInterrupt(h),
  waitLimits: waitReplyLimits, now: () => _waitReply.now(), sleep: (ms) => _waitReply.sleep(ms),
});
Object.assign(local, agentsApi.local);
Object.assign(front, agentsApi.front);
local['cache.invalidate'] = async ({ ops } = {}) => {
  const prefixes = Array.isArray(ops) ? ops.filter((p) => typeof p === 'string') : [];   // strings only: a last object is invalidate's options
  return { dropped: cache.invalidate(...(prefixes.length ? prefixes : [''])) };
};
export { cache, notifier };

export const OPS = [...Object.keys(local), ...Object.keys(front)];

/**
 * Load the plugins (core/plugins.js) once and add their ops, metadata, cache rules and host timeouts to this table.
 * Every entry point that dispatches (the daemon, drover op / rpc / mcp / search, the tests that need a plugin) awaits
 * this first; a plugin's op that collides with a core op is refused, so a plugin can add but never replace.
 */
export async function loadPlugins(opts) {
  const list = await plugins.load(opts);
  for (const p of list) applyPlugin(p);
  return list;
}

const applied = new WeakSet();
/** Add one loaded plugin's ops and rules (loadPlugins, and tests that plugins.register a definition). */
export function applyPlugin(p) {
  if (applied.has(p)) return;
  applied.add(p);
  const own = new Set();
  const add = (table, ops = {}, isFront = false) => {
    for (const [op, fn] of Object.entries(ops ?? {})) {
      if (typeof fn !== 'function') continue;
      if (local[op] || front[op]) { plugins.errors().push({ dir: p.dir, error: `plugin ${p.name}: op ${op} is already defined` }); continue; }
      table[op] = fn; OPS.push(op); own.add(op);
      if (isFront) FRONT_ONLY.add(op);
    }
  };
  add(local, p.ops); add(front, p.front, true);
  // How an op is cached, routed and timed belongs to the plugin that defines it: a rule for any other op (a core op, or
  // one of its own that was refused above) is refused, so a plugin cannot turn a core write into a cached read.
  const mine = (field, op) => { if (own.has(op)) return true; plugins.errors().push({ dir: p.dir, error: `plugin ${p.name}: ${field} for ${op}, which is not its op` }); return false; };
  for (const op of p.frontOnly ?? []) if (mine('frontOnly', op)) FRONT_ONLY.add(op);
  for (const [op, ttl] of Object.entries(p.cachePolicy ?? {})) if (Number.isFinite(ttl) && mine('cachePolicy', op)) CACHE_POLICY[op] = ttl;
  for (const [op, ms] of Object.entries(p.hostTimeoutMs ?? {})) if (Number.isFinite(ms) && mine('hostTimeoutMs', op)) HOST_TIMEOUT_MS[op] = ms;
  // A write may also drop a plugin's cached answers (a core write such as events.append making the plugin's reads
  // stale): that adds to what the op already drops, never replaces it. A core read stays a read: invalidations would
  // make it count as a write (isWrite), recorded and never cached.
  for (const [op, prefixes] of Object.entries(p.invalidates ?? {})) if (Array.isArray(prefixes) && (isWrite(op) || mine('invalidates', op))) INVALIDATES[op] = [...new Set([...(INVALIDATES[op] ?? []), ...prefixes])];
  addMeta(p.meta ?? {});
}
