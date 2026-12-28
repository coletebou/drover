// What the event stream is doing, as one small state machine fed by connectStream's state callbacks (lib/sse.js).
// Pure. The point is the split between the two kinds of failure:
//   - 401/403: the daemon refused the token or origin. Terminal until the owner pairs again ("rejected").
//   - anything else (a 5xx, a restart, a dropped connection, a missed ping): transient. connectStream reconnects
//     with backoff (1 s doubling to 30 s, reset by a stream open for 10 s); nothing here may latch that into "stopped".
import { classifyStreamStatus } from './sse.js';

export const REJECTED_TEXT = 'Token rejected: pair again';
/** A rejected stream is tried again this long after it was refused (the owner may have fixed the token on the daemon). */
export const REJECT_RETRY_MS = 5 * 60_000;

export const streamInit = () => ({ phase: 'idle', rejected: null, attempt: 0, reason: null, openAt: null, since: null, everOpen: false });

/**
 * @param {ReturnType<typeof streamInit>} s
 * @param {'connecting'|'open'|'retrying'|'error'|'closed'} state connectStream's state
 * @param {{ status?: number, attempt?: number, reason?: string }} [info]
 */
export function streamReduce(s, state, info = {}, now = Date.now()) {
  switch (state) {
    case 'connecting': return s.rejected ? s : { ...s, phase: 'connecting', since: s.since ?? now };
    case 'open': return { ...s, phase: 'open', attempt: 0, reason: null, rejected: null, openAt: now, since: now, everOpen: true };
    case 'retrying': return { ...s, phase: 'retrying', attempt: info.attempt ?? s.attempt + 1, reason: info.reason ?? 'network', since: s.since ?? now };
    case 'error':
      if (classifyStreamStatus(info.status) === 'rejected') return { ...s, phase: 'rejected', rejected: { status: info.status, at: now }, reason: `http-${info.status}`, since: now };
      // Not a refusal: never a latch. The stream itself is already retrying.
      return { ...s, phase: 'retrying', reason: info.status ? `http-${info.status}` : 'network' };
    case 'closed': return s.rejected ? s : { ...s, phase: 'idle', openAt: null };
    default: return s;
  }
}

/** May a rejected stream be tried again now? */
export const mayRetryRejected = (s, now = Date.now()) => !s.rejected || now - s.rejected.at >= REJECT_RETRY_MS;

/** One line for a header or tooltip. */
export function streamText(s) {
  if (s.phase === 'rejected') return REJECTED_TEXT;
  if (s.phase === 'open') return 'Live';
  if (s.phase === 'retrying' || s.phase === 'connecting') return 'Reconnecting…';
  return '';
}
