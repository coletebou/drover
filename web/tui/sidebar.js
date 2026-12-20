// The sidebar (herder's tui-design.md §2.1, §3.2): every agent on the board as a tree grouped by host (or, with `v`, by
// project: the folder of its working directory), each group carrying the rolled-up state of its sessions and how many
// need the owner, then an "attention" list: every session that needs you, has an error, finished since you looked
// (done) or is working, flat, by priority then by how long it has been so. A state is a glyph plus a colour, never
// colour alone; the sidebar never animates. As in herdr, an agent that is doing something (or waits on you) carries a
// second, dim line: what it does now (activity-model activityText: "Bash npm test", "approve Edit: app.js"). Rows are held by key (a group's or a strip's), never by position: the
// board re-sorts on every event. Pure; tests in test/tui-sidebar.test.js.
import { stateOf, rollup, glyphOf, activityText, STATES, STATE_WORDS } from '../ui/activity-model.js';
import { isHelper } from '../ui/wall-model.js';
import { identityOf } from './cohesion.js';
import { stateStyle } from './style.js';
import { strWidth, truncate, oneLine } from './width.js';

/** The states the attention list holds, in its order (the roll-up's priority). */
export const ATTENTION = ['needs-you', 'error', 'done', 'working'];
const rank = (s) => { const i = STATES.indexOf(s); return i < 0 ? STATES.length : i; };
const ms = (v) => (v == null ? NaN : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v));
const folderOf = (cwd) => { const p = String(cwd ?? '').replace(/\/+$/, ''); return p ? p.slice(p.lastIndexOf('/') + 1) || '/' : ''; };
/** One letter for the engine, on the right of a row (codex x, cursor u: three engines start with c). */
const ENGINE_MARK = { claude: 'c', codex: 'x', cursor: 'u', hermes: 'h', antigravity: 'a', openclaw: 'o', grok: 'g', headless: 'p', shell: '$' };
export const engineMark = (e) => (e ? ENGINE_MARK[e] ?? String(e)[0] : '');

/** "40s", "3m", "2h", "5d". */
export function shortAge(at, now = Date.now()) {
  const t = ms(at); if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 172800 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

/** Whether the sidebar lists a strip: not a program's run of a few seconds, not an ended agent (unless it needs you). */
export function listed(s, state) {
  if (state === 'needs-you') return true;
  return !isHelper(s) && state !== 'ended';
}

/**
 * The tree and the attention list. strips: the board's; state(strip) the state to show (the DoneTracker's: done is per
 * client); group 'host' or 'project'; hosts the board's hosts (a host with no agent is still a row, offline or not);
 * hostLabel(h) a host as a person reads it; keep: a strip key always listed (the open session).
 * -> { groups: [{ key, name, state, needs, offline, error, sessions: [{ key, strip, state, title, folder, host }] }],
 *      attention: [{ key, strip, state, title, host }] }
 */
export function agentTree(strips, { state = stateOf, group = 'host', hosts = [], hostLabel = (h) => h, keep = null, now = Date.now() } = {}) {
  const groups = new Map();
  const add = (key, name, extra = {}) => { if (!groups.has(key)) groups.set(key, { key, name, sessions: [], ...extra }); return groups.get(key); };
  if (group === 'host') for (const h of hosts) add(`host:${h.name}`, hostLabel(h.name), { host: h.name, offline: h.up === false, stale: Boolean(h.stale), error: h.error ?? null });
  const attention = [];
  for (const s of strips) {
    const st = state(s);
    if (!listed(s, st) && s.key !== keep) continue;
    const id = identityOf(s);
    const host = hostLabel(s.host ?? 'local');
    const folder = id.folder || folderOf(s.cwd);
    const row = { key: s.key, strip: s, state: st, title: id.title || oneLine(s.name ?? s.id ?? ''), folder, host, engine: s.engine ?? null, since: s.activity?.since ?? s.since ?? null };
    const g = group === 'project' ? add(`project:${folder || '(no folder)'}`, folder || '(no folder)') : add(`host:${s.host ?? 'local'}`, host, { host: s.host ?? 'local' });
    g.sessions.push(row);
    if (ATTENTION.includes(st)) attention.push(row);
  }
  const out = [...groups.values()].map((g) => {
    g.sessions.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || String(a.key).localeCompare(String(b.key)));
    return { ...g, state: g.sessions.length ? rollup(g.sessions.map((x) => x.state)) : g.offline ? 'error' : 'unknown', needs: g.sessions.filter((x) => x.state === 'needs-you').length };
  });
  // Hosts in a fixed order (this machine first, then by name): muscle memory. Projects by attention, then by name.
  if (group === 'host') out.sort((a, b) => Number(b.host === 'local') - Number(a.host === 'local') || a.name.localeCompare(b.name));
  else out.sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name));
  attention.sort((a, b) => rank(a.state) - rank(b.state) || (ms(a.since) || Infinity) - (ms(b.since) || Infinity) || a.title.localeCompare(b.title));
  return { groups: out, attention, now };
}

/** Every row the tree shows, top to bottom, folded groups hiding their sessions: [{ kind: 'group' | 'session', key, ... }]. */
export function treeRows(tree, folded = new Set()) {
  const rows = [];
  for (const g of tree.groups) {
    rows.push({ kind: 'group', key: g.key, group: g });
    if (!folded.has(g.key)) for (const s of g.sessions) rows.push({ kind: 'session', key: s.key, item: s, group: g });
  }
  return rows;
}

/**
 * The sidebar's rows at a size: a header (drover and the attention number), the tree, a rule, the attention list.
 * cursor: the key the cursor is on (drawn on the selection when focused); open: the open session's key (bold, a bar);
 * attentionText: what the header says on its right. -> { rows, hits: [{ y, kind, key }] } with y from the sidebar's top.
 */
/** The dim line under an agent: what it does now, for the states where that says something (not idle, not unknown). */
export function statusLine(item, now = Date.now(), width = 40) {
  if (!item?.strip || !['needs-you', 'working', 'error'].includes(item.state)) return '';
  // Working: the tool first (the age is on the agent's row already), as herdr's one-line status.
  const tool = item.state === 'working' ? item.strip.activity?.tool : null;
  const t = oneLine(tool?.name ? `${tool.name}${tool.summary ? ` ${tool.summary}` : ''}` : activityText(item.strip, now, { width: Math.max(8, width) }) || '');
  return t && t !== item.title ? t : '';
}

export function sidebarRows(tree, { width, height, folded = new Set(), cursor = null, open = null, focused = false, ascii = false, group = 'host', attentionWord = '', attentionStyle = 'dim', hover = null, top = 0, status = false } = {}) {
  const g = (st) => glyphOf(st, { ascii });
  const rows = []; const hits = [];
  const W = Math.max(8, width);
  const right = (left, rt, rtStyle = 'dim') => {
    const lw = left.reduce((n, [t]) => n + strWidth(t), 0);
    const room = W - lw - 1;
    const r = rt && room > 2 ? truncate(rt, Math.min(room, Math.max(3, strWidth(rt)))) : '';
    const pad = Math.max(1, W - lw - strWidth(r));
    return [...left, [' '.repeat(pad), null], [r, rtStyle]];
  };
  const cut = (t, n) => truncate(oneLine(t), Math.max(1, n));
  rows.push(right([[' drover', 'accentBold']], attentionWord, attentionStyle));
  hits.push({ y: 0, kind: 'header', key: 'header' });
  const rowsOf = treeRows(tree, folded);
  // Display lines: a row, and under a busy agent its status line (status: true), both keyed to the agent.
  const list = [];
  for (const r of rowsOf) {
    list.push(r);
    const st = status && r.kind === 'session' ? statusLine(r.item, tree.now, W - 7) : '';
    if (st) list.push({ kind: 'status', key: r.key, item: r.item, text: st });
  }
  const att = tree.attention;
  // The attention list takes up to a third of the height (at least three rows when it has items); the tree the rest.
  const bodyH = Math.max(1, height - 1);
  const attH = att.length ? Math.min(att.length + 1, Math.max(4, Math.floor(bodyH / 3))) : 2;
  const treeH = Math.max(1, bodyH - attH);
  // Keep the cursor in view (its row and its status line).
  const ci = cursor ? list.findIndex((r) => r.key === cursor && r.kind !== 'status') : -1;
  const ce = ci >= 0 && list[ci + 1]?.kind === 'status' && list[ci + 1].key === cursor ? ci + 1 : ci;
  const maxTop = Math.max(0, list.length - treeH);
  let t = Math.max(0, Math.min(top, maxTop));
  // The first and last rows of a scrolled tree say how many more there are: the cursor stays inside them.
  if (ci >= 0) {
    if (ci < t || (t > 0 && ci === t)) t = Math.max(0, ci - 1);
    const hasBelow = (x) => list.length - x - treeH > 0;
    if (ce >= t + treeH - (hasBelow(t) ? 1 : 0)) t = Math.min(maxTop, ce - treeH + 2);
    if (t > 0 && ci === t) t = Math.max(0, t - 1);
  }
  if (!list.length) {
    rows.push([[' no agents yet', 'dim']]);
    rows.push([[' n starts one', 'dim']]);
  }
  for (const r of list.slice(t, t + treeH)) {
    const y = rows.length;
    const isCur = focused && r.key === cursor; const isOpen = r.key === open; const isHover = hover === y;
    if (r.kind === 'group') {
      const G = r.group;
      const fold = folded.has(G.key) ? (ascii ? '+' : '▸') : (ascii ? '-' : '▾');
      const meta = G.offline ? (G.stale ? 'last known' : 'offline') : G.needs ? String(G.needs) : '';
      const segs = right([[` ${fold} `, 'dim'], [g(G.state), stateStyle(G.state)], [' ', null], [cut(G.name, W - 10), 'bold']], meta, G.offline ? 'err' : 'stateAttention');
      rows.push(isCur ? { segs, bg: 'sel' } : isHover ? { segs, bg: 'hover' } : segs);
    } else if (r.kind === 'status') {
      const segs = [[isOpen ? (ascii ? '>' : '▌') : ' ', 'openBar'], ['    ', null], [cut(r.text, W - 6), r.item.state === 'needs-you' ? 'stateAttention' : r.item.state === 'error' ? 'err' : 'dim']];
      rows.push(isCur ? { segs, bg: 'sel' } : isHover ? { segs, bg: 'hover' } : segs);
    } else {
      const s = r.item;
      const meta = [W >= 26 ? engineMark(s.engine) : '', shortAge(s.since, tree.now)].filter(Boolean).join(' ');
      const segs = right([[isOpen ? (ascii ? '>' : '▌') : ' ', 'openBar'], ['  ', null], [g(s.state), stateStyle(s.state)], [' ', null], [cut(s.title, W - 12), isOpen ? 'open' : null]], meta);
      rows.push(isCur ? { segs, bg: 'sel' } : isHover ? { segs, bg: 'hover' } : segs);
    }
    hits.push({ y, kind: r.kind === 'status' ? 'session' : r.kind, key: r.key });
  }
  // Scrolled: the first and last rows of the tree say how many more there are (a click scrolls), in place of a row.
  const mark = (y, segs, kind) => { rows[y] = segs; const h = hits.find((x) => x.y === y); if (h) { h.kind = kind; h.key = kind; } else hits.push({ y, kind, key: kind }); };
  if (t > 0 && rows.length > 1) mark(1, [[' ↑ ', 'dim'], [`${t} more`, 'dim']], 'more-up');
  const below = list.length - t - treeH;
  while (rows.length < 1 + treeH) rows.push([]);
  if (below > 0) mark(rows.length - 1, [[' ↓ ', 'dim'], [`${below + 1} more`, 'dim']], 'more-down');
  // The attention list.
  const ruleLeft = '─ attention ';
  rows.push([[ruleLeft + '─'.repeat(Math.max(0, W - strWidth(ruleLeft) - (group === 'project' ? 9 : 6))), 'rule'], [group === 'project' ? ' project' : ' host', 'dim']]);
  hits.push({ y: rows.length - 1, kind: 'attention-head', key: 'attention' });
  if (!att.length) rows.push([[' nothing needs you', 'dim']]);
  for (const a of att.slice(0, Math.max(0, attH - 1))) {
    const y = rows.length;
    const segs = right([[' ', null], [g(a.state), stateStyle(a.state)], [' ', null], [cut(a.title, W - 14), a.key === open ? 'open' : null]], group === 'project' ? a.host : a.host, 'dim');
    rows.push(hover === y ? { segs, bg: 'hover' } : segs);
    hits.push({ y, kind: 'attention', key: a.key });
  }
  if (att.length > attH - 1 && rows.length) rows[rows.length - 1] = [[` + ${att.length - (attH - 2)} more`, 'dim']];
  return { rows: rows.slice(0, height), hits: hits.filter((h) => h.y < height), top: t };
}

/** The collapsed sidebar: a strip of glyphs, the groups' then their sessions', one per row (herder's compact mode). */
export function stripRows(tree, { height, ascii = false, open = null } = {}) {
  const rows = [[[ascii ? '>>' : ' »', 'accent']]]; const hits = [{ y: 0, kind: 'expand', key: 'expand' }];
  for (const r of treeRows(tree)) {
    if (rows.length >= height) break;
    const st = r.kind === 'group' ? r.group.state : r.item.state;
    hits.push({ y: rows.length, kind: r.kind, key: r.key });
    rows.push([[r.key === open ? (ascii ? '>' : '▌') : ' ', 'openBar'], [glyphOf(st, { ascii }), stateStyle(st)]]);
  }
  return { rows, hits, top: 0 };
}

/** "2 need you · 3 working · 1 done", counted over the tree (the phone header). */
export function stateSummary(tree, { ascii = false } = {}) {
  const n = {}; for (const g of tree.groups) for (const s of g.sessions) n[s.state] = (n[s.state] ?? 0) + 1;
  const parts = ATTENTION.filter((s) => n[s]).map((s) => `${n[s]} ${s === 'needs-you' ? 'need you' : STATE_WORDS[s]}`);
  const top = rollup(Object.keys(n));
  return { text: parts.length ? parts.join(ascii ? ' - ' : ' · ') : 'nothing needs you', state: top, counts: n };
}
