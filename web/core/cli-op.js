// `drover op` on the command line. A read runs in this process, live and uncached. A write goes to the daemon when one
// answers, so it is recorded once, there: search.reindex (and a plugin's daemon-side writes) hand themselves to the
// daemon anyway, and a CLI that recorded them too would log them twice. With no daemon, a write runs here and is recorded the same way. Actor
// cli unless the args name one. Tests: test/op-audit.test.js.
import { dispatchRecorded, isWrite } from './api.js';
import { daemonEndpoint, callDaemon } from './daemon-client.js';
import { HUB_ONLY_OPS, hubOnlyRefusal } from './ask/ops.js';
import { isReservedActor } from './owner.js';

// A person at a terminal: both ends of the command are a terminal. An agent's shell tool runs commands with neither.
const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);
export const _deps = { daemonEndpoint, callDaemon, dispatchRecorded, interactive };

/**
 * The owner, the owner's clients and the owner's delegate are let past a delegate's hold on a dialog and may answer in
 * the owner's own words (core/delegate-items.js answerBlock, core/requests.js). The MCP server never lets a tool call
 * name one (mcp/server.js writeActor). On the command line the owner may (web/README.md: `"actor":"owner"` for the
 * manager's defaults), so a reserved actor is taken only from a person at a terminal: an agent that runs `drover op`
 * through its shell, or a prompt injected into one, is refused before anything runs. Not a sandbox (a process of the
 * same account can still read the daemon's token): it keeps the documented command from handing over the owner's name.
 */
export function reservedActorRefusal(args, { interactive = _deps.interactive } = {}) {
  const named = args?.actor;
  if (named == null || !isReservedActor(named) || interactive()) return null;
  return Object.assign(new Error(`actor ${JSON.stringify(String(named))} is the owner's (or the owner's delegate's): drover op takes it only from a person at an interactive terminal, not from a script or an agent. Leave actor out (it is then cli).`), { code: 'RESERVED_ACTOR', exitCode: 2 });
}
// A search runs its remote sources (the brain) here, at the front (remote: true unless the args say otherwise), behind a
// work guard that also reads the checkout the command runs in (core/search/remote.js), whatever callerCwd the args name.
const CALLER_CWD = new Set(['search.semantic', 'search.fleet']);

// Reading a Grok bot's thread from the CLI reads the bot's replies to the CLI, never the owner's (read receipts,
// core/bots/grok.js): the reads and sessions.seen name the CLI whatever the args say (other sessions ignore it).
const SEEN_BY = new Set(['sessions.transcript', 'sessions.lastReply']);

/** Run one op for the CLI; its result, as dispatch returns it. */
export async function cliOp(op, args = {}) {
  if (HUB_ONLY_OPS.has(op)) throw hubOnlyRefusal(op);
  if (CALLER_CWD.has(op)) args = { remote: true, ...args, callerCwd: process.cwd() };
  if (SEEN_BY.has(op)) args = { ...args, seenBy: 'cli' };
  if (op === 'sessions.seen') args = { ...args, actor: 'cli' };
  // After the CLI's own overrides: an actor this command always replaces (sessions.seen) is never the caller's to name.
  const refused = reservedActorRefusal(args);
  if (refused) throw refused;
  const ep = isWrite(op) ? await _deps.daemonEndpoint() : null;
  if (!ep) return _deps.dispatchRecorded(op, args, { actor: 'cli' });
  // A daemon call that fails is not retried here: the write may already have run there.
  // An op told to wait (spaces.start waitMs) gets that long plus a minute, never less than five minutes.
  const waitMs = Number(args?.waitMs);
  const timeoutMs = Math.max(300_000, Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, 3_600_000) + 60_000 : 0);
  return _deps.callDaemon(ep, op, args.actor ? args : { ...args, actor: 'cli' }, { timeoutMs });
}
