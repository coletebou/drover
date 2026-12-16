// "Needs you": ONE number, computed by the daemon (native/CONTRACT.md "Attention"). Pure.
//
// `attention.count` = sessions that need the owner (the waiting lane plus stalled work, one per session). Every
// badge, meter and header shows that number and never one the client counted itself; where there is room it shows
// the split ("2 waiting · 5 stalled"). A daemon from before the field has no `attention`: the waiting total stands in.
import { normalizeIdentity } from './identity.js';

export const ATTENTION_KINDS = Object.freeze(['decision', 'question', 'held', 'owner-ask', 'unsent-input', 'unfinished']);
/** The kinds that are the waiting lane; the rest are stalled work. */
export const WAITING_KINDS = Object.freeze(['decision', 'question', 'held']);
const MAX_ITEMS = 50;

const str = (v, max = 400) => (typeof v === 'string' ? v.slice(0, max) : v == null ? '' : String(v).slice(0, max));
const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const time = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

/** @returns {{ count: number, waiting: number, stalled: number, oldestSince: string|null, items: object[] }|null} null when the daemon sent none */
export function normalizeAttention(raw) {
  if (!raw || typeof raw !== 'object' || !Number.isFinite(raw.count)) return null;
  const items = (Array.isArray(raw.items) ? raw.items : []).slice(0, MAX_ITEMS).map((x) => {
    if (!x || typeof x !== 'object') return null;
    const id = str(x.id, 200);
    if (!id) return null;
    const identity = normalizeIdentity(x.identity);
    return {
      id,
      name: str(x.name, 120) || id.slice(0, 8),
      host: str(x.host, 120) || 'local',
      engine: str(x.engine, 40) || 'claude',
      kind: ATTENTION_KINDS.includes(x.kind) ? x.kind : 'unfinished',
      since: time(x.since),
      headline: str(x.headline, 140),
      ...(identity ? { identity } : {}),
    };
  }).filter(Boolean);
  const total = count(raw.count);
  const waiting = Number.isFinite(raw.waiting) ? count(raw.waiting) : items.filter((i) => WAITING_KINDS.includes(i.kind)).length;
  const stalled = Number.isFinite(raw.stalled) ? count(raw.stalled) : Math.max(0, total - waiting);
  return { count: total, waiting, stalled, oldestSince: time(raw.oldestSince), items };
}

/** The number for a badge, meter or header: the daemon's count, else the waiting total (what it always was). */
export function attentionCount(data) {
  if (data?.attention && Number.isFinite(data.attention.count)) return count(data.attention.count);
  return Number.isFinite(data?.totals?.waiting) ? count(data.totals.waiting) : 0;
}

/** "2 waiting · 5 stalled" ("" when the daemon sent no split, or nothing is stalled). */
export function attentionSplit(data) {
  const a = data?.attention;
  if (!a || !a.stalled) return '';
  return `${a.waiting} waiting · ${a.stalled} stalled`;
}

/** The stalled items: the attention items that are not already in the waiting lane. */
export function stalledItems(data) {
  const a = data?.attention;
  if (!a) return [];
  const waitingIds = new Set([...(data.waiting ?? [])].map((w) => `${w.host}\u0000${w.id}`));
  return a.items.filter((i) => !WAITING_KINDS.includes(i.kind) && !waitingIds.has(`${i.host}\u0000${i.id}`));
}

/** Plain words for a stalled kind. */
export const ATTENTION_LABEL = Object.freeze({
  decision: 'Needs a decision', question: 'Asked a question', held: 'Message held',
  'owner-ask': 'Asked you something', 'unsent-input': 'Typed, not sent', unfinished: 'Stopped before it finished',
});
