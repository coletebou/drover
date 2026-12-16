// Chrome glue: the service worker's own stream (topics summary and alerts). A summary event is stored and shown
// on the badge as a poll would be, with no request; an alerts event checks the notifications at once instead of
// on the next alarm. The stream lives as long as the worker does. MV3 workers sleep, and a sleeping worker takes
// its stream with it, so the worker reconnects on every wake (background.js calls ensureStream at load, on each
// event and on the alarm). Only a 401/403 is a rejection; every other failure reconnects (lib/stream-health.js).
import { connectStream } from '../lib/sse.js';
import { streamInit, streamReduce, mayRetryRejected } from '../lib/stream-health.js';
import { routeEvent, honoursTopics } from '../lib/topics.js';
import { getClient } from '../ext/client.js';

export const BG_TOPICS = Object.freeze(['summary', 'alerts']);

let conn = null;
let starting = null;
let legacy = false;
let alertTimer = null;
let generation = 0;
let health = streamInit();

/**
 * @param {{ onSummary: (raw: any) => Promise<any>, onAlerts: () => Promise<any> }} handlers
 */
export function ensureStream(handlers, { now = Date.now() } = {}) {
  if (health.rejected) {
    // Refused with 401/403: wait for the owner to pair again (settings change resets this), trying once in a while
    // in case the token was fixed on the daemon's side.
    if (!mayRetryRejected(health, now)) return Promise.resolve();
    health = streamInit();
  }
  if (conn || starting) return starting ?? Promise.resolve();
  const mine = generation;
  starting = (async () => {
    try {
      const { client } = await getClient();
      if (mine !== generation) return;
      conn = connectStream({
        request: client.streamRequest({ topics: BG_TOPICS }),
        fetch: globalThis.fetch.bind(globalThis),
        onEvent: (name, data) => {
          const r = routeEvent(name, data, BG_TOPICS);
          if (r.kind === 'hello') legacy = !honoursTopics(r.data);
          else if (r.kind === 'summary') handlers.onSummary(r.data).catch(() => {});
          else if (r.kind === 'alerts' || (legacy && r.kind === 'legacy' && name === 'notify')) {
            // Several alerts land together: one check for the lot.
            clearTimeout(alertTimer);
            alertTimer = setTimeout(() => { handlers.onAlerts().catch(() => {}); }, 400);
          }
        },
        onState: (state, info) => {
          if (mine !== generation) return;
          health = streamReduce(health, state, info);
          // A rejected token or origin: stop until the settings change (the alarm keeps polling). A transient
          // failure is connectStream's to retry with backoff, and must not stop anything here.
          if (health.rejected) { const keep = health; stopStream(); health = keep; }
        },
      });
    } catch { /* not configured or no access: polling only */ }
    finally { if (mine === generation) starting = null; }
  })();
  return starting;
}

export function stopStream() {
  generation++;
  if (!health.rejected) health = streamInit();
  starting = null;
  legacy = false;
  try { conn?.close(); } catch { /* ignore */ }
  conn = null;
  clearTimeout(alertTimer);
}

export function resetStream() {
  stopStream();
  health = streamInit();
}

/** A connection is held (it may still be connecting or between retries). */
export const streamOpen = () => conn !== null;
/** The stream is delivering: open right now. */
export const streamLive = () => health.phase === 'open';
/** The stream's state for diagnostics: phase, reason for the last failure, and whether the token was refused. */
export const streamStatus = () => ({ ...health });
