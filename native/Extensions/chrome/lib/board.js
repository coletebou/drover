// Pure view model for the popup board. No chrome.*, no DOM.
import { sessionKey } from './summary.js';
import { safeMessage } from './api.js';
import { ago, KIND_LABEL } from './text.js';
import { hostFreshness } from './freshness.js';
import { receipt, refusalText, refusalActions } from './agents.js';

/**
 * @param {{at:number, data:any, error:any}|null} entry the stored summary entry
 * @param {number} [now]
 */
export function boardModel(entry, now = Date.now()) {
  const data = entry?.data ?? null;
  const error = entry?.error ?? null;
  const status = !entry || (!data && !error) ? 'empty' : !data ? 'error' : error ? 'stale' : 'ok';
  const since = (s) => Date.parse(s.since ?? '') || Infinity;
  const waiting = data
    ? [...data.waiting].sort((a, b) => since(a) - since(b)).map((s) => ({ ...s, key: sessionKey(s), ago: ago(s.since, now), kindLabel: KIND_LABEL[s.kind] ?? 'Waiting' }))
    : [];
  const working = data ? data.working.map((s) => ({ ...s, key: sessionKey(s) })) : [];
  // A host that did not answer keeps its last good rows: it is listed as "last known 3 min ago", not as current.
  const hosts = data ? data.hosts.map((h) => { const f = hostFreshness(h, now); return { name: h.name, up: h.up, stale: f.stale, error: f.error, label: f.label }; }) : [];
  const idle = {
    total: data?.totals.idle ?? 0,
    byHost: data ? data.hosts.filter((h) => h.idle > 0).map((h) => ({ name: h.name, idle: h.idle })) : [],
  };
  return {
    status,
    error,
    waiting,
    working,
    idle,
    hosts,
    totals: data?.totals ?? { waiting: 0, working: 0, idle: 0, hosts: 0 },
    manager: data?.manager ?? { up: false, lastNoteAt: null },
    updated: entry?.at ? ago(new Date(entry.at).toISOString(), now) : '',
  };
}

/** Reply box reducer. @param {{phase:string, message:string}|null} prev @param {{type:string, queued?:boolean, message?:string}} event */
export function replyState(prev, event) {
  const cur = prev ?? { phase: 'idle', message: '' };
  switch (event?.type) {
    case 'send':
      return cur.phase === 'sending' ? cur : { phase: 'sending', message: 'Sending' };
    case 'ok': {
      const result = event.result ?? {};
      if (result.agentsOp) {
        // agents.send: `queued` is a message read at the agent's next step; a `note` says it may not do what was meant.
        const where = safeMessage(result.routedTo);
        const note = safeMessage(result.note) ?? safeMessage(result.warning);
        const said = `${receipt(result)}${where ? ` (on ${where})` : ''}`;
        return { phase: note ? 'warning' : result.queued ? 'queued' : 'sent', message: [note ? `${said}.` : said, note].filter(Boolean).join(' ') };
      }
      const queued = result.queued === true;
      const busy = result.queuedBehindTurn === true || event.queued === true;
      const who = safeMessage(result.resolvedTo?.name) ?? safeMessage(result.resolvedTo?.id);
      const message = queued ? 'Queued for delivery' : busy ? 'Queued: the session is busy' : 'Sent';
      const warning = safeMessage(result.warning);
      return {
        phase: warning ? 'warning' : queued || busy ? 'queued' : 'sent',
        message: [who ? `${message} to ${who}.` : message, warning].filter(Boolean).join(' '),
      };
    }
    case 'fail':
      return { phase: 'error', message: event.message || 'Could not send.' };
    case 'refused': {
      // Nothing went and the text stays: what the agent asks, and the ways to send anyway.
      const result = event.result ?? {};
      return { phase: result.blocked ? 'blocked' : 'error', message: safeMessage(refusalText(result)) ?? 'Not sent.', ...refusalActions(result, { hasPane: event.hasPane === true }) };
    }
    case 'edit':
      return ['sent', 'queued', 'warning', 'error'].includes(cur.phase) ? { phase: 'idle', message: '' } : cur;
    default:
      return cur;
  }
}

/** HTTP currently sends routing hints in the error text. Also accept structured hints from newer daemons. */
export function deliveryError(err) {
  const base = safeMessage(err?.message) ?? 'Could not send.';
  const hosts = (Array.isArray(err?.elsewhere) ? err.elsewhere : [])
    .map((row) => safeMessage(row?.host ?? row?.route)).filter((host) => host && !base.includes(host));
  return hosts.length ? `${base} Try ${[...new Set(hosts)].join(', ')}.` : base;
}

export function replyTone(state) {
  return { error: 'err', sent: 'ok', queued: 'ok', warning: 'warn', blocked: 'warn' }[state.phase] ?? '';
}

/**
 * What the side panel's poll tick reads. The transcript every `every` ms (slower while live turns stream in); the
 * board every `boardEvery` while the stream is down (nothing pushes it then, so new waiting sessions, keys and screen
 * hashes would never show) and every `liveBoardEvery` while it is up. The stream pushes a board only when it
 * CHANGES, so on a quiet fleet the payload on screen would age past the 60 s a "Live" label allows; the slow read
 * keeps it honest and doubles as a probe that the daemon answers. A board older than `staleAfter` that cannot be
 * read again gives way to the summary.
 * @returns {{ transcript: boolean, board: boolean, dropBoard: boolean }}
 */
export function panelPoll({ now, live, streaming, lastTranscript, lastBoard, boardFailedAt = 0, every = 5000, liveEvery = 15000, boardEvery = 10000, liveBoardEvery = 30000, staleAfter = 60000 }) {
  const slack = 100;
  return {
    transcript: now - lastTranscript >= (live && streaming ? liveEvery : every) - slack,
    board: now - lastBoard >= (live ? liveBoardEvery : boardEvery) - slack,
    dropBoard: !live && boardFailedAt > lastBoard && now - lastBoard >= staleAfter,
  };
}
