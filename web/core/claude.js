// Claude Code adapter: live session registry, direct messaging over the UDS
// inbox, transcript reading, and spawning (tmux or headless).
//
// Protocol (verified against claude 2.1.296): each interactive session writes
// ~/.claude/sessions/<pid>.json and <pid>.<sha256(socketPath)>.key, and listens
// on messagingSocketPath for newline-delimited JSON:
//   {"type":"auth","token":<peerToken>}
//   {"type":"user","message":{"role":"user","content":"..."}}
import { readdir, readFile, stat, open } from 'node:fs/promises';
import { existsSync, createReadStream, watch as fsWatch } from 'node:fs';
import { createHash } from 'node:crypto';
import { connect } from 'node:net';
import path from 'node:path';
import { pidAlive, run, startLines } from './proc.js';
import { listWindows, capture as tmuxCapture, classifyScreen } from './tmux.js';
import { uuidv7 } from './ids.js';
import { checkEffort } from './effort.js';
import { toolSummary, toolDescription, resultEntry } from './toolcalls.js';
import { peerSender, queuedMessage } from './claude-queued.js';
import { endedStatus } from './session-filter.js';
import { watchDir } from './dir-watch.js';

export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME, '.claude');
const SESSIONS_DIR = path.join(CLAUDE_HOME, 'sessions');
export const PROJECTS_DIR = path.join(CLAUDE_HOME, 'projects');

/**
 * The ~/.claude/projects folder of a working directory, as Claude Code names it: every character that is not a letter
 * or a digit becomes '-' (so ~/code/app/.claude/worktrees/feat_x is -home-me-code-app--claude-worktrees-feat-x).
 * Replacing only separators left a worktree's '.claude' and any '_' in place, and its transcript was never found.
 */
export function projectSlug(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export function transcriptPath(cwd, sessionId) {
  return path.join(PROJECTS_DIR, projectSlug(cwd), `${sessionId}.jsonl`);
}

// Whether the last registry read skipped a pid file written in the last few seconds that did not parse yet, or did not
// name its session yet: a session starting, whose file was read half written. findSession reads the registry once
// more before it gives up on a name or id prefix then (a message to a session started seconds earlier missed it, and
// a retry by hand found it).
const UNSETTLED_MS = 10_000;
let registryUnsettled = false;
/** Whether the last listRegistry() skipped a just-written pid file it could not read yet. */
export const registryWasUnsettled = () => registryUnsettled;
async function freshFile(file) { try { return Date.now() - (await stat(file)).mtimeMs < UNSETTLED_MS; } catch { return false; } }

/** Live registry entries (pid files whose process is alive). */
export async function listRegistry() {
  registryUnsettled = false;
  if (!existsSync(SESSIONS_DIR)) return [];
  const names = await readdir(SESSIONS_DIR);
  const out = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    const file = path.join(SESSIONS_DIR, n);
    let d;
    try { d = JSON.parse(await readFile(file, 'utf8')); } catch { if (await freshFile(file)) registryUnsettled = true; continue; }
    if (!d?.pid || !d.sessionId) { if (await freshFile(file)) registryUnsettled = true; continue; }
    const alive = pidAlive(d.pid);
    out.push({
      kind: 'claude', pid: d.pid, sessionId: d.sessionId, cwd: d.cwd, name: d.name, nameSource: d.nameSource,
      status: alive ? (d.status ?? 'unknown') : 'dead', alive, tmux: d.tmux ?? null, entrypoint: d.entrypoint,
      sessionKind: d.kind, version: d.version, peerProtocol: d.peerProtocol, startedAt: d.startedAt,
      updatedAt: d.updatedAt, statusUpdatedAt: d.statusUpdatedAt, socket: d.messagingSocketPath ?? null,
      // What a session in status "waiting" waits for, in its own words ("permission prompt"): Claude Code writes it itself.
      ...(typeof d.waitingFor === 'string' && d.waitingFor.trim() ? { waitingFor: d.waitingFor.trim().slice(0, 120) } : {}),
      transcript: d.cwd ? transcriptPath(d.cwd, d.sessionId) : null,
    });
  }
  return out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/**
 * Watch the registry: onRow(row) each time a session's pid file changes, so a status change (busy, waiting while a
 * dialog is up, idle, shell) reaches the board in about a second instead of on the next pass. row: { sessionId, pid,
 * status, alive, statusUpdatedAt, waitingFor?, tmux, name, cwd }. A pid file that goes away is that session ending
 * (Claude Code removes it on exit): status dead. Coalesced per file (100 ms). Returns a stop(), whose armed() says
 * whether it still hears the directory (core/dir-watch.js): false when it was missing (Claude Code makes it; it is
 * never made here) or the watch failed, so the board's pass can start it again (core/agent-watch.js rearm).
 */
export function watchRegistry(onRow, { dir = SESSIONS_DIR, watch = fsWatch, readFirst = false } = {}) {
  const known = new Map();   // file name -> { sessionId, pid }: who a removed file was
  const read = async (name) => {
    let d;
    try { d = JSON.parse(await readFile(path.join(dir, name), 'utf8')); }
    catch (e) {
      // Gone: the session ended. Half written: the next change reads it.
      if (e?.code === 'ENOENT' && known.has(name)) { const k = known.get(name); known.delete(name); onRow({ sessionId: k.sessionId, pid: k.pid, status: 'dead', alive: false, statusUpdatedAt: Date.now(), tmux: null, name: null, cwd: null }); }
      return;
    }
    if (!d?.pid || !d.sessionId) return;
    known.set(name, { sessionId: d.sessionId, pid: d.pid });
    const alive = pidAlive(d.pid);
    onRow({
      sessionId: d.sessionId, pid: d.pid, status: alive ? (d.status ?? 'unknown') : 'dead', alive, statusUpdatedAt: d.statusUpdatedAt ?? null,
      ...(typeof d.waitingFor === 'string' && d.waitingFor.trim() ? { waitingFor: d.waitingFor.trim().slice(0, 120) } : {}),
      tmux: d.tmux ?? null, name: d.name ?? null, cwd: d.cwd ?? null,
    });
  };
  return watchDir(dir, read, { accept: (f) => /^\d+\.json$/.test(f), watch, readFirst });
}

// After a timed-out `claude agents` (a hung keychain makes every call hang), skip the CLI for a doubling pause
// (1 min up to 15 min) instead of starting another one on every 10 s poll; the registry files still list sessions.
const AGENTS_PAUSE_MIN_MS = 60_000, AGENTS_PAUSE_MAX_MS = 15 * 60_000;
// Every caller within this long of a run shares its answer (or its run, while that is still going). Only background
// sessions come from the CLI, and one that shows up a minute late is fine; the registry lists interactive ones live.
const AGENTS_TTL_MS = 60_000;
const agentsCli = { pausedUntil: 0, pauseMs: 0, shared: null };   // shared: { at, value: Promise<array> }
/** Test hook: forget the timeout pause and the shared answer. */
export function resetAgentsCliPause() { agentsCli.pausedUntil = 0; agentsCli.pauseMs = 0; agentsCli.shared = null; }

// This poll must never touch the Claude login. With an access token that is expired or within about five minutes of
// expiry, `claude agents` starts an OAuth refresh and exits (after ~90 ms) without waiting for the answer. Refresh
// tokens are single use, so a reply nobody saves kills the login, and each run leaks a .oauth_refresh.lock.owner.tmp.*
// file (33,045 on one box). CLAUDE_CODE_SIMPLE=1 (what `--bare` sets) skips keychain and OAuth reads: measured on
// Claude Code 2.1.358 with fake credentials, no connection and no lock file, and the same list as without it.
const agentsEnv = () => ({ ...process.env, CLAUDE_CODE_SIMPLE: '1' });

async function runAgentsCli(runner, now) {
  try {
    const { stdout } = await runner('claude', ['agents', '--json', '--all'], { timeoutMs: 15_000, group: true, env: agentsEnv() });
    agentsCli.pauseMs = 0;
    const arr = JSON.parse(stdout);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    if (e?.timedOut) {
      agentsCli.pauseMs = Math.min(AGENTS_PAUSE_MAX_MS, Math.max(AGENTS_PAUSE_MIN_MS, agentsCli.pauseMs * 2));
      agentsCli.pausedUntil = now() + agentsCli.pauseMs;
    }
    return [];
  }
}

/**
 * `claude agents --json` also lists background (headless) sessions; merge for completeness. Concurrent and repeated
 * callers share one run for a minute (a failed run's empty answer too, so a broken CLI is not started on every poll);
 * fresh: true starts a new run regardless.
 */
export async function listAgentsCli({ runner = run, now = Date.now, fresh = false } = {}) {
  if (now() < agentsCli.pausedUntil) return [];
  const at = now(), shared = agentsCli.shared;
  if (!fresh && shared && at - shared.at < AGENTS_TTL_MS) return shared.value;
  const value = runAgentsCli(runner, now);
  agentsCli.shared = { at, value };
  return value;
}

/** A session whose process runs: a pid, and that pid alive (a `claude agents` entry without one is not). */
export const running = (s) => Boolean(s?.pid) && s.alive === true;

export async function listSessions({ fresh = false } = {}) {
  const [reg, cli] = await Promise.all([listRegistry(), listAgentsCli({ fresh })]);
  // One entry per session id. A session started again under its id can leave its earlier process's registry file
  // behind: the running entry stands for it, else the one that started last.
  const byId = new Map();
  for (const r of reg) { const cur = byId.get(r.sessionId); if (!cur || (running(r) && !running(cur))) byId.set(r.sessionId, r); }
  for (const a of cli) {
    if (!a.sessionId || byId.has(a.sessionId)) continue;
    byId.set(a.sessionId, {
      kind: 'claude', pid: a.pid ?? null, sessionId: a.sessionId, cwd: a.cwd, name: a.name, status: a.state ?? a.status ?? 'unknown',
      // Without a pid, its state says: any state that means it ended (completed, done, failed, ...) is not alive.
      alive: a.pid ? pidAlive(a.pid) : !endedStatus(a.state ?? a.status), tmux: null, sessionKind: a.kind, startedAt: a.startedAt,
      socket: null, transcript: a.cwd ? transcriptPath(a.cwd, a.sessionId) : null, fromCli: true,
    });
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------- stale busy
// Claude Code writes its status into its registry file. A session whose turn ended without the file being written again
// (a crash in the turn, a killed tool) stays "busy" there for hours or days while it sits at its prompt, and every board,
// stall report and sessions.list counted it as working. A busy entry is checked only once both its registry status
// and its transcript have been still for STALE_BUSY_MS: then its pane is read, and an idle screen makes it idle, with
// statusReconciled saying so. A screen that is busy (a long tool shows "esc to interrupt"), a dialog, or no pane to read
// leaves the status as it is, marked statusStale. Pane reads are memoized per session for a minute.
export const STALE_BUSY_MS = 60 * 60_000;
const STALE_MEMO_MS = 60_000;
const staleMemo = new Map();   // sessionId -> { key, at, state }
const msOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' ? (Date.parse(v) || 0) : 0);
async function mtimeMs(file) { try { return (await stat(file)).mtimeMs; } catch { return 0; } }
/** Tests: forget the memoized pane reads. */
export const _resetStaleBusy = () => staleMemo.clear();

/**
 * The sessions with every stale "busy" entry checked against its pane (see above). Entries that are not busy, not
 * running, or not stale come back as they are (the same objects).
 */
export async function reconcileStaleBusy(list = [], { now = Date.now(), staleMs = STALE_BUSY_MS, capture = tmuxCapture, classify = classifyScreen, mtime = mtimeMs } = {}) {
  return Promise.all((Array.isArray(list) ? list : []).map(async (s) => {
    if (s?.status !== 'busy' || !running(s)) return s;
    const statusAt = msOf(s.statusUpdatedAt) || msOf(s.updatedAt);
    if (!statusAt || now - statusAt < staleMs) return s;
    const wrote = s.transcript ? await mtime(s.transcript) : 0;
    if (wrote && now - wrote < staleMs) return s;
    const quietMin = Math.round((now - Math.max(statusAt, wrote)) / 60_000);
    if (!s.tmux) return { ...s, statusStale: true };
    const key = `${statusAt}|${wrote}|${s.tmux}`;
    let hit = staleMemo.get(s.sessionId);
    if (!hit || hit.key !== key || now - hit.at > STALE_MEMO_MS) {
      let state = 'unknown';
      try { state = classify(await capture(String(s.tmux).replace(/\.%\d+$/, ''), { lines: 40 })).state; } catch { /* window gone */ }
      hit = { key, at: now, state };
      staleMemo.set(s.sessionId, hit);
      if (staleMemo.size > 500) staleMemo.delete(staleMemo.keys().next().value);
    }
    if (hit.state !== 'idle') return { ...s, statusStale: true };
    return { ...s, status: 'idle', statusReconciled: { from: 'busy', why: `the registry said busy with no status change or transcript write for ${quietMin} min, and the screen is idle` } };
  }));
}

export async function findSession(idOrName, { windows = listWindows, registry = listRegistry, sessions = listSessions, unsettled = registry === listRegistry ? registryWasUnsettled : () => false, settleMs = 250 } = {}) {
  if (typeof idOrName !== 'string' || !idOrName) return null;
  const hit = (s) => typeof s?.sessionId === 'string' && (s.sessionId === idOrName || s.name === idOrName || s.sessionId.startsWith(idOrName));
  // Fast path: every live interactive session (the ones with an inbox) has a registry file, read in about a
  // millisecond. The full list also runs `claude agents` (a CLI spawn, ~120 ms), so only pay that on a miss.
  const live = (await registry()).find((s) => running(s) && hit(s));
  if (live) return live;
  const wasUnsettled = unsettled();
  const all = await sessions();
  // A name or an id prefix can also match sessions that ended: a running one answers first.
  const found = all.find((s) => running(s) && hit(s)) ?? all.find(hit);
  if (found) return found;
  // Else the name of the tmux window a session runs in: the name a launch gave, for a session launched before
  // launches passed --name, or one started by hand in a window someone named.
  const wins = await windows().catch(() => []);
  const byName = byWindowName(all, idOrName, wins);
  if (byName) return byName;
  // A session starting right now may have had its pid file read half written: read the registry once more.
  if (wasUnsettled || unsettled()) {
    await new Promise((r) => setTimeout(r, settleMs));
    const again = await registry();
    return again.find((s) => running(s) && hit(s)) ?? byWindowName(again, idOrName, wins);
  }
  return null;
}

/**
 * The one running session whose registry tmux field (`<session>:@<window id>.%<pane>`, or `<session>:<index>…`)
 * is in a window called `name`; null when none is, or when several are (a message must not guess between them).
 */
export function byWindowName(sessions, name, windows) {
  const keys = new Set();
  for (const w of windows ?? []) if (w.name === name) { keys.add(`${w.session}:${w.windowId}`); keys.add(`${w.session}:${w.index}`); }
  if (!keys.size) return null;
  const inThem = sessions.filter((s) => {
    const m = running(s) && String(s.tmux ?? '').match(/^(.+?):(@?\d+)/);
    return Boolean(m) && keys.has(`${m[1]}:${m[2]}`);
  });
  return inThem.length === 1 ? inThem[0] : null;
}

async function readPeerToken(pid, socketPath) {
  const sha = createHash('sha256').update(path.resolve(socketPath)).digest('hex');
  const f = path.join(SESSIONS_DIR, `${pid}.${sha}.key`);
  try { return JSON.parse(await readFile(f, 'utf8')).peerToken ?? null; } catch { /* fall through */ }
  // Fallback: any key file for this pid (socket path canonicalization differences).
  const names = await readdir(SESSIONS_DIR).catch(() => []);
  for (const n of names) {
    if (n.startsWith(`${pid}.`) && n.endsWith('.key')) {
      try { return JSON.parse(await readFile(path.join(SESSIONS_DIR, n), 'utf8')).peerToken ?? null; } catch { /* next */ }
    }
  }
  return null;
}

/**
 * Permission-mode evidence in a session's transcript tail: `user` is the mode on
 * the newest user line (the effective mode when the person last typed), `record`
 * the newest `permission-mode` entry. The two disagree in practice: a session
 * resumed with --dangerously-skip-permissions writes `bypassPermissions` on its
 * user lines but keeps appending `permission-mode` records that say `auto`
 * (Claude Code 2.1.330, 2026-11-25), so the newest match of either kind is not
 * the session's mode.
 */
export async function permissionEvidence(transcript, { tailBytes = 512 * 1024 } = {}) {
  const out = { user: null, record: null };
  if (!transcript) return out;
  let fh;
  try {
    fh = await open(transcript, 'r');
    const { size } = await fh.stat();
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    for (const line of buf.toString('utf8').split('\n')) {
      const m = line.match(/"permissionMode":"([A-Za-z]+)"/);
      if (!m) continue;
      if (/"type":"user"/.test(line)) out.user = m[1];
      else out.record = m[1];
    }
  } catch { /* unreadable: no evidence */ } finally { await fh?.close(); }
  return out;
}

/** Latest permission mode in a transcript: the newest user line's, else the newest record's. */
export async function latestPermissionMode(transcript, opts) {
  const { user, record } = await permissionEvidence(transcript, opts);
  return user ?? record;
}

/**
 * Peer envelope, byte-compatible with Claude Code 2.1.296's own sender
 * (`<cross-session-message from-name=".." from-mode="..">\n<body>\n</cross-session-message>`).
 * A session that bypasses permission prompts holds any peer message that does
 * not declare its sender's mode class ("no-mode-asserted"), so a bare frame
 * shows the "Held message from an unidentified session" dialog. Drover relays
 * the human's own typing, so it declares the target's class: "bypass" for a
 * bypassPermissions target, nothing for a prompting one (prompting sessions
 * accept undeclared senders). The receiver re-renders the envelope and drops
 * the attributes unless the round trip is exact, so the body's closing-tag
 * text is escaped the way the receiver escapes it ("<\").
 */
export const PEER_TAG = 'cross-session-message';
export function peerEnvelope(body, { fromName = 'drover', fromMode } = {}) {
  const attrs = [];
  const name = String(fromName ?? '').replace(/["<>\n\r]/g, '').trim().slice(0, 120);
  if (name) attrs.push(`from-name="${name}"`);
  if (fromMode === 'bypass' || fromMode === 'prompting') attrs.push(`from-mode="${fromMode}"`);
  const safe = String(body).replace(new RegExp(`<(?!\\\\)(?=/${PEER_TAG}(?:[^A-Za-z0-9_-]|$))`, 'giu'), '<\\');
  return `<${PEER_TAG}${attrs.length ? ' ' + attrs.join(' ') : ''}>\n${safe}\n</${PEER_TAG}>`;
}

/**
 * Claude Code's inbox drops a message whose content equals one the same sending process delivered a moment ago,
 * and still closes the socket cleanly, so the send looks delivered. Measured on 2.1.333 with one process sending
 * the same text: the repeats 14 s and 28 s after the first never reached the session and the one at 42 s did,
 * while four separate processes sending it 14 s apart all got through. An extra field on the frame (uuid, id)
 * changes nothing. The daemon is one process for every caller, so a second "yes" or "continue" inside that
 * window was lost. Trailing spaces make the content differ and read the same, so a repeat gets as many as it
 * takes to be new for this socket. The window is four times the measured one: a needless space costs nothing.
 */
export const REPEAT_WINDOW_MS = 120_000;
const sentLately = new Map(); // socket path -> Map(envelope content -> sent at)
function reserveDistinct(socket, body, envelope, now) {
  let sent = sentLately.get(socket);
  if (!sent) sentLately.set(socket, sent = new Map());
  for (const [content, at] of sent) if (now - at >= REPEAT_WINDOW_MS) sent.delete(content);
  let pad = 0;
  let content = envelope(body);
  while (sent.has(content)) content = envelope(body + ' '.repeat(++pad));
  // Reserved before the write, so two identical sends racing each other do not both go out unpadded.
  sent.set(content, now);
  return { content, pad, release: () => { sent.delete(content); if (!sent.size) sentLately.delete(socket); } };
}
/** Claude's class rule: bypassPermissions, or plan mode with bypass available. */
export function modeClass(permissionMode, { bypassAvailable = false } = {}) {
  if (!permissionMode) return undefined;
  if (permissionMode === 'bypassPermissions') return 'bypass';
  if (permissionMode === 'plan' && bypassAvailable) return 'bypass';
  return 'prompting';
}

/** Mode flags from a claude argv: launch mode and whether bypass is available. */
export function modeFromArgv(args) {
  const a = String(args ?? '').split(/\s+/);
  const skip = a.includes('--dangerously-skip-permissions');
  const allow = skip || a.includes('--allow-dangerously-skip-permissions');
  const i = a.findIndex((x) => x === '--permission-mode' || x.startsWith('--permission-mode='));
  const pm = i < 0 ? null : a[i].includes('=') ? a[i].split('=')[1] : a[i + 1] ?? null;
  return { mode: skip ? 'bypassPermissions' : pm, bypassAvailable: allow || pm === 'bypassPermissions' };
}

async function defaultModeFromSettings() {
  try { return JSON.parse(await readFile(path.join(CLAUDE_HOME, 'settings.json'), 'utf8'))?.permissions?.defaultMode ?? null; } catch { return null; }
}

/**
 * Best evidence of a live session's permission class: the newest user line's mode,
 * else a skip-permissions launch flag, else the newest permission-mode record (tracks
 * shift+tab changes), else other launch flags, else the settings default.
 */
export async function sessionModeClass(session) {
  let argv = { mode: null, bypassAvailable: false };
  if (session?.pid) { try { argv = modeFromArgv((await run('ps', ['-o', 'args=', '-p', String(session.pid)], { timeoutMs: 3000 })).stdout); } catch { /* gone */ } }
  const ev = await permissionEvidence(session?.transcript);
  // The user line is what the person last ran under; a skip-permissions launch outranks the
  // stale permission-mode records a resumed session keeps writing (see permissionEvidence).
  const mode = ev.user ?? (argv.mode === 'bypassPermissions' ? argv.mode : null) ?? ev.record ?? argv.mode
    ?? (await defaultModeFromSettings());
  return { mode, cls: modeClass(mode, { bypassAvailable: argv.bypassAvailable }) };
}

/**
 * Deliver a user message into a live interactive session through its inbox.
 * Resolves after the frames are flushed and the socket closes cleanly.
 */
export async function sendToSession(session, text, { timeoutMs = 5000, fromName = 'drover', now = Date.now } = {}) {
  if (!session?.socket) throw new Error('session has no messaging socket (headless or old version)');
  if (!session.alive) throw new Error('session process is not alive');
  if (typeof text !== 'string' || !text.trim()) throw new Error('empty message');
  const token = await readPeerToken(session.pid, session.socket);
  const { mode: targetMode, cls } = await sessionModeClass(session);
  // Only declare "bypass"; a prompting target accepts an undeclared sender.
  const { content, pad, release } = reserveDistinct(session.socket, text,
    (body) => peerEnvelope(body, { fromName, fromMode: cls === 'bypass' ? 'bypass' : undefined }), now());
  const frames = [];
  if (token) frames.push(JSON.stringify({ type: 'auth', token }));
  frames.push(JSON.stringify({ type: 'user', message: { role: 'user', content } }));
  const payload = frames.join('\n') + '\n';
  await new Promise((resolve, reject) => {
    const sock = connect(session.socket);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('inbox write timed out')); }, timeoutMs);
    let replied = '';
    sock.on('connect', () => sock.end(payload));
    sock.on('data', (d) => { replied += d; });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    sock.on('close', () => { clearTimeout(timer); resolve(replied); });
  }).catch((e) => { release(); throw e; });   // nothing reached the inbox: the next send of this text needs no padding
  return { ok: true, authed: Boolean(token), targetMode, declaredMode: cls === 'bypass' ? 'bypass' : null, queuedBehindTurn: session.status === 'busy',
    ...(pad ? { repeatPadded: pad } : {}) };
}

/**
 * A message another session (or Drover, relaying the owner) put in the inbox: Claude Code records it as a meta user
 * turn whose origin names the sender and carries the body. Shown as what was said, not as a harness turn.
 */
function peerTurn(d) {
  const who = peerSender(d.origin);
  return who ? { role: 'user', ts: d.timestamp, uuid: d.uuid, text: d.origin.body, meta: false, ...who } : null;
}

/**
 * A message that reached the session while a turn ran (claude-queued.js): the owner's typing (via 'queued', from the
 * prompt box or a subagent's agent panel), an inbox message or the coordinator's, marked queued.
 */
function queuedTurn(d) {
  const q = queuedMessage(d);
  if (!q) return null;
  return { role: 'user', ts: d.timestamp, uuid: d.uuid, text: q.text, meta: false, via: q.via, queued: true,
    ...(q.kind === 'human' ? {} : { from: q.from, actor: q.actor }), ...(q.images ? { images: q.images } : {}) };
}

/** Parse transcript JSONL lines into a compact chat-ish list. */
export function parseTranscriptLine(line) {
  let d; try { d = JSON.parse(line); } catch { return null; }
  const t = d.type;
  if (t === 'user') {
    const peer = peerTurn(d);
    if (peer) return peer;
    const c = d.message?.content;
    if (typeof c === 'string') return { role: 'user', ts: d.timestamp, uuid: d.uuid, text: c, meta: Boolean(d.isMeta) };
    if (Array.isArray(c)) {
      const texts = c.filter((b) => b.type === 'text').map((b) => b.text);
      const results = c.filter((b) => b.type === 'tool_result');
      const images = c.filter((b) => b.type === 'image').length;
      if (texts.length) return { role: 'user', ts: d.timestamp, uuid: d.uuid, text: texts.join('\n'), meta: Boolean(d.isMeta), ...(images ? { images } : {}) };
      if (results.length) return { role: 'tool_result', ts: d.timestamp, uuid: d.uuid, count: results.length, text: summarizeToolResults(results), results: results.map((r) => resultEntry(r.tool_use_id, r.content, { isError: r.is_error })) };
      if (images) return { role: 'user', ts: d.timestamp, uuid: d.uuid, text: '', meta: Boolean(d.isMeta), images };
    }
    return null;
  }
  if (t === 'assistant') {
    const c = d.message?.content ?? [];
    const texts = c.filter((b) => b.type === 'text').map((b) => b.text);
    const tools = c.filter((b) => b.type === 'tool_use').map((b) => {
      const description = toolDescription(b.name, b.input);
      return { id: b.id ?? null, name: b.name, input: compactInput(b.input), summary: toolSummary(b.name, b.input), ...(description ? { description } : {}) };
    });
    const thinking = c.some((b) => b.type === 'thinking');
    if (!texts.length && !tools.length) return thinking ? { role: 'thinking', ts: d.timestamp, uuid: d.uuid } : null;
    return { role: 'assistant', ts: d.timestamp, uuid: d.uuid, text: texts.join('\n'), tools, model: d.message?.model ?? d.requestedModel };
  }
  if (t === 'attachment') return queuedTurn(d);
  if (t === 'ai-title') return { role: 'title', ts: d.timestamp, text: d.title ?? d.content ?? '' };
  if (t === 'queue-operation') return { role: 'queue', ts: d.timestamp, text: `${d.operation}: ${String(d.content ?? '').slice(0, 200)}` };
  return null;
}

function compactInput(input) {
  if (!input || typeof input !== 'object') return input;
  const s = JSON.stringify(input);
  return s.length > 300 ? s.slice(0, 300) + '…' : input;
}
function summarizeToolResults(results) {
  return results.map((r) => {
    const c = r.content;
    const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
    return (r.is_error ? '[error] ' : '') + txt.slice(0, 400);
  }).join('\n---\n');
}

/**
 * Read the transcript tail. `since` is a byte offset (returned as `offset`) so
 * the UI can poll incrementally. Returns the last `limit` parsed turns.
 */
export async function readTranscript(file, { since = 0, limit = 200, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!file || !existsSync(file)) return { turns: [], offset: 0, exists: false };
  const s = await stat(file);
  let start = Math.max(0, Number(since) || 0);
  if (start > s.size) start = 0;                 // file was truncated/rotated
  if (!since && s.size > maxBytes) start = s.size - maxBytes;
  const fh = await open(file, 'r');
  try {
    const len = s.size - start;
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0 && !since) { const nl = text.indexOf('\n'); text = nl >= 0 ? text.slice(nl + 1) : ''; }
    const turns = [];
    for (const line of text.split('\n')) { if (!line.trim()) continue; const p = parseTranscriptLine(line); if (p) turns.push(p); }
    return { turns: turns.slice(-limit), offset: s.size, exists: true, bytes: s.size };
  } finally { await fh.close(); }
}

/**
 * The last thing the assistant said in a transcript (its final text block),
 * read from the tail only so it stays cheap on multi-megabyte transcripts.
 * A long run of tool calls leaves no text in the tail (a working session's
 * last words were 700 KB back, behind tool output and request records): the
 * read then goes four times further back, up to maxBytes, before it gives up.
 * Returns { text, ts, model } or null.
 */
export async function lastAssistantText(file, { tailBytes = 384 * 1024, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!file || !existsSync(file)) return null;
  const s = await stat(file);
  const fh = await open(file, 'r');
  try {
    let seen = s.size;   // lines from here to the end were read by the pass before
    for (let tail = tailBytes; ; tail *= 4) {
      const start = Math.max(0, s.size - Math.min(tail, maxBytes));
      const buf = Buffer.alloc(seen - start);
      await fh.read(buf, 0, buf.length, start);
      // The first line is cut wherever the read began (in bytes: it can begin inside a character): it is left for
      // the next pass, which starts further back and reads it whole.
      const nl = start > 0 ? buf.indexOf(0x0a) : -1;
      const whole = start === 0 ? buf : nl < 0 ? buf.subarray(buf.length) : buf.subarray(nl + 1);
      if (start > 0 && nl >= 0) seen = start + nl;
      const lines = whole.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"assistant"')) continue;
        const p = parseTranscriptLine(lines[i]);
        if (p?.role === 'assistant' && p.text?.trim()) return { text: p.text.trim(), ts: p.ts ?? null, model: p.model ?? null };
      }
      if (start === 0 || tail >= maxBytes) return null;
    }
  } finally { await fh.close(); }
}

/**
 * What a stopped session left for the human, from raw transcript lines (oldest
 * first): its last assistant text and an AskUserQuestion tool call that has no
 * tool_result yet. Pure; askContext() feeds it the transcript tail.
 */
export function askFromLines(lines) {
  let text = null, ts = null;
  const pending = new Map(); // tool_use id -> { question, options }
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    const content = d.message?.content;
    if (d.type === 'assistant' && Array.isArray(content)) {
      const t = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (t) { text = t; ts = d.timestamp ?? null; }
      for (const b of content) {
        if (b.type !== 'tool_use' || b.name !== 'AskUserQuestion') continue;
        const q = Array.isArray(b.input?.questions) ? b.input.questions[0] : b.input;
        pending.set(b.id, { question: String(q?.question ?? q?.header ?? '').trim() || null, options: (Array.isArray(q?.options) ? q.options : []).map((o, i) => ({ n: i + 1, label: String(o?.label ?? o ?? '').slice(0, 120) })).filter((o) => o.label) });
      }
    } else if (d.type === 'user') {
      if (Array.isArray(content)) for (const b of content) if (b.type === 'tool_result' && b.tool_use_id) pending.delete(b.tool_use_id);
      // A typed reply after the question also answers it.
      if (typeof content === 'string' || (Array.isArray(content) && content.some((b) => b.type === 'text'))) { if (!d.isMeta) pending.clear(); }
    }
    // So does one typed while a turn ran (a queued_command attachment, claude-queued.js).
    else if (d.type === 'attachment' && queuedMessage(d)?.kind === 'human') pending.clear();
  }
  const pendingAsk = [...pending.values()].at(-1) ?? null;
  return { text, ts, pendingAsk };
}

/** askFromLines over the last few hundred KB of a transcript file. */
export async function askContext(file, { tailBytes = 384 * 1024 } = {}) {
  if (!file || !existsSync(file)) return { text: null, ts: null, pendingAsk: null };
  const s = await stat(file);
  const start = Math.max(0, s.size - tailBytes);
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(s.size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return askFromLines(lines);
  } finally { await fh.close(); }
}

/** One line that says what a tool call is doing: "Bash: run the tests", "Edit: api.js", "Agent: review the diff". Pure. */
export function toolLine(name, input = {}) {
  const base = (p) => String(p ?? '').split('/').filter(Boolean).at(-1) ?? '';
  const first = (v) => String(v ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';
  const what = input.description ? first(input.description)
    : input.command ? first(input.command)
    : input.file_path || input.notebook_path ? base(input.file_path ?? input.notebook_path)
    : input.pattern ? first(input.pattern)
    : input.url ? first(input.url)
    : input.query ? first(input.query)
    : input.prompt ? first(input.prompt)
    : input.skill ? first(input.skill) : '';
  const line = what ? `${name}: ${what}` : String(name);
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

/**
 * What a turn is on, from the lines at the end of a transcript: { text, ts, pendingAsk, tool, line }.
 *   pendingAsk  a question the session asked and nobody answered yet (askFromLines), or a plan it wants approved
 *               (ExitPlanMode with no result): { question, options, plan? }. It waits on its owner, whatever its
 *               status says.
 *   tool        the tool call still open (no result yet): { name, line }; null between calls.
 *   line        one line for a board: the open tool call, else the last line it said.
 * Pure.
 */
export function turnFromLines(lines) {
  const { text, ts, pendingAsk } = askFromLines(lines);
  const open = new Map();   // tool_use id -> { name, input }
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.isSidechain) continue;
    const content = d.message?.content;
    if (!Array.isArray(content)) { if (d.type === 'user' && typeof content === 'string' && !d.isMeta) open.clear(); continue; }
    if (d.type === 'assistant') { for (const b of content) if (b.type === 'tool_use' && b.id) open.set(b.id, { name: String(b.name ?? 'tool'), input: b.input ?? {} }); }
    else if (d.type === 'user') {
      for (const b of content) if (b.type === 'tool_result' && b.tool_use_id) open.delete(b.tool_use_id);
      if (content.some((b) => b.type === 'text') && !d.isMeta) open.clear();   // a new prompt: whatever was open is over
    }
  }
  const last = [...open.values()].at(-1) ?? null;
  const plan = [...open.values()].some((t) => t.name === 'ExitPlanMode');
  const ask = pendingAsk ?? (plan ? { question: 'Approve this plan?', options: [], plan: true } : null);
  const tool = last ? { name: last.name, line: toolLine(last.name, last.input) } : null;
  const said = text ? lastLine(text) : null;
  return { text, ts, pendingAsk: ask, tool, line: tool?.line ?? (said ? (said.length > 100 ? `${said.slice(0, 99)}…` : said) : null) };
}

const turnMemo = new Map();   // transcript path -> { size, mtimeMs, value }
const TURN_MEMO_MAX = 500;
/**
 * turnFromLines for a transcript file, with at (when the file was last written, ms): the structured read of a
 * running session that the board uses instead of its screen. Read again only when the file changed; null when
 * there is no file.
 */
export async function turnBrief(file, { tailBytes = 128 * 1024 } = {}) {
  if (!file) return null;
  let st; try { st = await stat(file); } catch { return null; }
  const hit = turnMemo.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
  const start = Math.max(0, st.size - tailBytes);
  let value = null;
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    value = { ...turnFromLines(lines), at: Math.round(st.mtimeMs) };
  } finally { await fh.close(); }
  turnMemo.delete(file);
  turnMemo.set(file, { size: st.size, mtimeMs: st.mtimeMs, value });
  if (turnMemo.size > TURN_MEMO_MAX) turnMemo.delete(turnMemo.keys().next().value);
  return value;
}

/** The last non-empty line of a reply, trimmed for an alert ("Done. 3 files changed."). */
export function lastLine(text, max = 200) {
  const lines = String(text ?? '').split('\n').map((l) => l.replace(/^[#>*\-\s`]+/, '').trim()).filter(Boolean);
  const l = lines.at(-1) ?? '';
  return l.length > max ? l.slice(0, max - 1) + '…' : l;
}

/** Follow a transcript file; calls onTurn for each new parsed line. Returns a stop(). */
export function followTranscript(file, onTurn, { pollMs = 700 } = {}) {
  let offset = 0, stopped = false, pending = '';
  (async () => { try { offset = (await stat(file)).size; } catch { offset = 0; } })();
  const tick = async () => {
    if (stopped) return;
    try {
      const s = await stat(file);
      if (s.size < offset) offset = 0;
      if (s.size > offset) {
        await new Promise((res, rej) => {
          const rs = createReadStream(file, { start: offset, end: s.size - 1, encoding: 'utf8' });
          rs.on('data', (d) => { pending += d; });
          rs.on('end', res); rs.on('error', rej);
        });
        offset = s.size;
        let i;
        while ((i = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, i); pending = pending.slice(i + 1);
          const p = parseTranscriptLine(line); if (p) onTurn(p);
        }
      }
    } catch { /* file may not exist yet */ }
    if (!stopped) setTimeout(tick, pollMs);
  };
  setTimeout(tick, pollMs);
  return () => { stopped = true; };
}

/**
 * `--effort <level>` for one session (verified on 2.1.301: the header reads "with <level> effort" and
 * ~/.claude/settings.json is untouched, unlike /effort typed inside a session). [] when not asked for.
 * Throws for a level Claude Code does not take, which it would otherwise only warn about.
 */
export function effortArgv(effort) {
  const e = checkEffort('claude', effort);
  return e ? ['--effort', e] : [];
}

/**
 * Request values never become options (verified on 2.1.301). The prompt goes after `--`: without it a prompt
 * of `--version` printed the version, and one of `--dangerously-skip-permissions` would turn the flag on.
 * `--resume` takes an optional value, so a separate id that starts with "-" is parsed as the next option
 * (`--resume --version` printed the version); `--resume=<id>` binds it ("--version" is not a UUID). `--model`
 * takes a required value, which commander consumes even when it starts with "-", so it stays as it is.
 */
function resumeArg(resume) { return `--resume=${resume}`; }

/**
 * What a Claude launch runs: the profile's `command` (a wrapper that starts Claude Code itself, such as a launcher
 * that points it at another endpoint, with its own leading arguments), else `claude`. resolveProfile
 * (core/launch.js) has already checked it and expanded a leading ~. Everything after it is Claude's own argv.
 */
export function claudeCommand(profile) {
  const c = profile?.command;
  return Array.isArray(c) && c.length ? [...c] : ['claude'];
}

/**
 * Build the argv for an interactive claude launch from a resolved profile: the command (claudeCommand), profile argv, model, effort, resume,
 * name, then -- and the prompt. `name` becomes the session's display name (`--name=<name>`, bound like
 * `--resume`), which is what the registry records and what findSession matches: without it Claude Code names
 * the session after its cwd (`<dir>-<suffix>`), so a launch's own name only reached the tmux window.
 */
export function interactiveArgv(profile, { model, effort, resume, name, prompt, extra = [] } = {}) {
  const argv = [...claudeCommand(profile), ...(profile.argv ?? [])];
  if (model) argv.push('--model', model);
  argv.push(...effortArgv(effort));
  if (resume) argv.push(resumeArg(resume));
  if (name) argv.push(`--name=${name}`);
  argv.push(...extra);
  if (prompt) argv.push('--', prompt);
  return argv;
}

/** The argv (after the `claude` binary) of a headless stream-json session. The prompt goes on stdin, never argv. */
export function headlessArgv(profile, { model, effort, resume, sessionId } = {}) {
  const argv = [...(profile?.argv ?? []), '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages'];
  if (resume) argv.push(resumeArg(resume)); else argv.push('--session-id', sessionId);
  if (model) argv.push('--model', model);
  argv.push(...effortArgv(effort));
  return argv;
}

/**
 * Headless (outside tmux) Claude session held open by the daemon. stream-json
 * both ways so the page can chat with it; it registers in the session registry
 * as an sdk-cli session so it shows up everywhere else too.
 */
export class HeadlessClaude {
  constructor({ cwd, profile, model, effort, resume, env, onEvent, onExit }) {
    this.sessionId = resume ?? uuidv7();
    this.cwd = cwd; this.onEvent = onEvent; this.onExit = onExit;
    const argv = headlessArgv(profile, { model, effort, resume, sessionId: this.sessionId });
    this.argv = argv;
    // The program and its leading arguments: `claude`, or the profile's command, with Claude's argv after them.
    const [bin, ...lead] = claudeCommand(profile);
    this.command = [bin, ...lead];
    this.child = startLines(bin, [...lead, ...argv], {
      cwd, env: { ...process.env, ...(env ?? {}) },
      onLine: (l) => { let d; try { d = JSON.parse(l); } catch { d = { type: 'raw', text: l }; } this.onEvent?.(d); },
      onStderr: (d) => this.onEvent?.({ type: 'stderr', text: d }),
      onExit: (code, sig) => this.onExit?.(code, sig),
    });
  }
  send(text) {
    const msg = { type: 'user', message: { role: 'user', content: text } };
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }
  /** End the running turn and keep the session (the stream-json control protocol's interrupt, as the Agent SDK sends it). */
  interrupt() {
    const msg = { type: 'control_request', request_id: `drover-${Date.now().toString(36)}`, request: { subtype: 'interrupt' } };
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }
  stop() { try { this.child.stdin.end(); } catch { /* already closed */ } setTimeout(() => this.child.kill('SIGTERM'), 2000).unref(); }
}

/** Recent transcript files across all projects (for the Sessions view when a session is not live; minBytes leaves out the near-empty ones). */
export async function recentTranscripts({ days = 4, limit = 300, minBytes = 2000 } = {}) {
  if (!existsSync(PROJECTS_DIR)) return [];
  const cutoff = Date.now() - days * 86400_000;
  const out = [];
  for (const slug of await readdir(PROJECTS_DIR)) {
    const dir = path.join(PROJECTS_DIR, slug);
    let names; try { names = await readdir(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const f = path.join(dir, n);
      let s; try { s = await stat(f); } catch { continue; }
      if (s.mtimeMs < cutoff || s.size < minBytes) continue;
      out.push({ kind: 'claude', sessionId: n.slice(0, -6), slug, transcript: f, mtime: s.mtime.toISOString(), bytes: s.size });
    }
  }
  out.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  return out.slice(0, limit);
}

/** The transcript file of a session id in any project, at any size and age (recentTranscripts leaves small and old ones out). */
export async function transcriptById(sessionId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId ?? ''))) return null;
  for (const slug of await readdir(PROJECTS_DIR).catch(() => [])) {
    const f = path.join(PROJECTS_DIR, slug, `${sessionId}.jsonl`);
    if (existsSync(f)) return f;
  }
  return null;
}

/** First user prompt + last assistant text of a transcript, cheaply. */
export async function transcriptSummary(file) {
  const head = await readTranscript(file, { since: 0, limit: 400, maxBytes: 256 * 1024 });
  const firstUser = head.turns.find((t) => t.role === 'user' && !t.meta && t.text && !t.text.startsWith('<'));
  const tail = await readTranscript(file, { limit: 60 });
  const lastAssistant = [...tail.turns].reverse().find((t) => t.role === 'assistant' && t.text);
  const title = [...tail.turns].reverse().find((t) => t.role === 'title')?.text;
  return { title: title ?? firstUser?.text?.slice(0, 120) ?? '', firstPrompt: firstUser?.text?.slice(0, 500) ?? '', lastReply: lastAssistant?.text?.slice(0, 800) ?? '', lastTs: tail.turns.at(-1)?.ts ?? null };
}
