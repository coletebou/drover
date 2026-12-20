// "Needs you", one number computed by the server (contract §1): native.board carries `attention` { count, waiting,
// stalled, oldestSince, items }, the waiting lane plus stalled work, one per session. Every badge and count in this UI
// that means "needs you" reads it here. Without it (an older daemon) the count is today's: the waiting strips.
// Pure. Tests in test/ui-attention.test.js.
import { waitingStrips } from './strips.js';

export const STALLED_KINDS = new Set(['owner-ask', 'unsent-input', 'unfinished']);
export const KIND_LABEL = {
  decision: 'needs a decision', question: 'asked a question', held: 'a message is held', 'owner-ask': 'asked you, no answer yet',
  'unsent-input': 'typed, never sent', unfinished: 'stopped before its finish text',
};
const int = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null);

/** { count, waiting, stalled, oldestSince, items, fromServer } for the page's board state. */
export function attentionOf(state) {
  const a = state?.board?.attention;
  const count = int(a?.count);
  if (a && count != null) {
    const items = Array.isArray(a.items) ? a.items.filter(Boolean) : [];
    const waiting = int(a.waiting) ?? items.filter((i) => !STALLED_KINDS.has(i.kind)).length;
    const stalled = int(a.stalled) ?? Math.max(0, count - waiting);
    return { count, waiting, stalled, oldestSince: a.oldestSince ?? null, items, fromServer: true };
  }
  const w = waitingStrips(state);
  return {
    count: w.length, waiting: w.length, stalled: 0, oldestSince: null, fromServer: false,
    items: w.map((s) => ({ id: s.sessionId ?? s.id, name: s.name, host: s.host, engine: s.engine, kind: s.held ? 'held' : s.ask?.kind === 'decision' || s.dialog ? 'decision' : 'question', since: s.since ?? null, headline: s.ask?.text ?? s.question ?? '', identity: s.identity ?? null, cwd: s.cwd ?? null })),
  };
}

/** "2 blocked · 5 stalled" (the stalled part only when there is some), or "" for nothing: blocked is the agents' own state word. */
export function splitText(a) {
  if (!a?.count) return '';
  if (!a.stalled) return `${a.waiting} blocked`;
  return [a.waiting ? `${a.waiting} blocked` : null, `${a.stalled} stalled`].filter(Boolean).join(' · ');
}

/** The items to show, stalled ones marked: waiting first (as the server ordered them), then stalled. */
export function attentionRows(a) {
  return (a?.items ?? []).map((i) => ({ ...i, stalled: STALLED_KINDS.has(i.kind), kindLabel: KIND_LABEL[i.kind] ?? i.kind ?? '' }));
}
