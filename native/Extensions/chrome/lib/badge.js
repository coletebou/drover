// Toolbar badge state from the polled summary. Pure.
import { truncate } from './text.js';
import { attentionCount } from './attention.js';
import { staleHostLines } from './freshness.js';

export const BADGE_COLORS = Object.freeze({
  unconfigured: '#9c9c95',
  error: '#de8c82',
  waiting: '#e2a73e',
  quiet: '#8db6df',
});

const TEXT = '#16191e';

/**
 * The badge number is the daemon's `attention.count` (waiting lane plus stalled work) when it sends one, else the
 * waiting total; the tooltip carries the split and any host whose rows are a last good read.
 * @param {{ configured: boolean, data: any, error: {kind:string,message:string}|null, now?: number }} s
 */
export function badgeFor({ configured, data, error, now }) {
  if (!configured) {
    return { text: '?', color: BADGE_COLORS.unconfigured, textColor: TEXT, title: 'Drover: set the server and token in options' };
  }
  if (error) {
    return { text: '!', color: BADGE_COLORS.error, textColor: TEXT, title: `Drover: ${truncate(error.message, 120)}` };
  }
  const t = data?.totals ?? {};
  const waiting = Number.isFinite(t.waiting) ? t.waiting : 0;
  const working = Number.isFinite(t.working) ? t.working : 0;
  const idle = Number.isFinite(t.idle) ? t.idle : 0;
  const a = data?.attention;
  const need = attentionCount(data);
  const stale = staleHostLines(data?.hosts, now).slice(0, 3).join('; ');
  const head = a && a.stalled > 0 ? `${need} need you (${a.waiting} waiting, ${a.stalled} stalled)` : `${waiting} waiting`;
  const title = `Drover: ${head}, ${working} working, ${idle} idle${stale ? `. ${stale}` : ''}`;
  if (need > 0) {
    return { text: need > 99 ? '99+' : String(need), color: BADGE_COLORS.waiting, textColor: TEXT, title };
  }
  return { text: '', color: BADGE_COLORS.quiet, textColor: TEXT, title };
}
