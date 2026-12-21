// The agent frame's model (views/herd.js): which glyph set the terminal takes, the one state of any strip and how it is
// drawn (glyph and style, never colour alone), the fleet summary as glyph+count, the sidebar's rows (the manager pinned
// first, an ATTENTION section, then GROUPS by project, host or tmux session with their rolled-up state, collapsible),
// the filters (text and the b w d i state toggles), the layout at a width (a phone gets the list or the agent, never
// both), the inline ask of a blocked agent and the readable lines of agents.explain. Pure: no clock but `now`, no I/O;
// tests in test/tui-herd.test.js.
import { STATES, isState, stateOf, stateLabel, stateGlyph, rollup, projectOf } from '../ui/agents.js';
import { answerKeys } from './board.js';
import { requestModel } from '../ui/answer-model.js';
import { strWidth, truncate, fit, oneLine } from './width.js';
import { ago, tilde } from './ui.js';

// ---------------------------------------------------------------- glyphs and state

/**
 * 'unicode' or 'ascii': DROVER_ASCII=1 forces ascii and 0 unicode; else ascii only when the locale says the terminal
 * is not UTF-8 (LANG=C, a Latin-1 locale). No locale at all says nothing, and the rest of the TUI draws box lines anyway.
 */
export function glyphSet(env = process.env) {
  const forced = String(env.DROVER_ASCII ?? '').trim().toLowerCase();
  if (/^(1|yes|true|on)$/.test(forced)) return 'ascii';
  if (/^(0|no|false|off)$/.test(forced)) return 'unicode';
  const loc = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  return loc && !/utf-?8/i.test(loc) ? 'ascii' : 'unicode';
}

// How a background run ended, for a strip from a daemon that sends no state (its lane says idle, its status the rest).
const ENDED = Object.freeze({ done: 'done', failed: 'error', error: 'error', crashed: 'error', dead: 'ended', stopped: 'ended', exited: 'ended' });
/** The one state of a board strip: its own (a current daemon), else what its lane and status meant. */
export function agentStateOf(s) {
  if (isState(s?.state)) return s.state;
  if (s?.lane === 'idle' && Object.hasOwn(ENDED, s.status)) return ENDED[s.status];
  return stateOf(s);
}

/** The style of a state's glyph: done is news (bold), idle recedes (dim). */
export const STATE_STYLE = Object.freeze({ blocked: 'waitBold', error: 'errBold', done: 'doneBold', working: 'work', idle: 'dim', unknown: 'dim', ended: 'dim' });
/** The style of an agent's name in a list, by its state. */
export const NAME_STYLE = Object.freeze({ blocked: 'bold', error: 'bold', done: 'doneBold', working: null, idle: 'dim', unknown: 'dim', ended: 'dim' });
/** [glyph, style] for a state. */
export const stateCell = (state, set = 'unicode') => [stateGlyph(state, set), STATE_STYLE[isState(state) ? state : 'unknown']];

/** The fleet as glyph+count segments, most urgent first ("◉2 ✗1 ✓1 ●5 ○12"); idle only when withIdle. Empty: none. */
export function summarySegs(rows, { set = 'unicode', withIdle = true } = {}) {
  const c = countByState(rows ?? []);
  const out = [];
  for (const s of ['blocked', 'error', 'done', 'working', ...(withIdle ? ['idle'] : [])]) {
    if (!c[s]) continue;
    if (out.length) out.push([' ', null]);
    out.push([`${stateGlyph(s, set)}${c[s]}`, STATE_STYLE[s]]);
  }
  return out;
}

// ---------------------------------------------------------------- filters and grouping

export const GROUPINGS = Object.freeze(['project', 'host', 'session']);
export const GROUP_TITLE = Object.freeze({ project: 'PROJECTS', host: 'HOSTS', session: 'TMUX SESSIONS' });
export const nextGrouping = (by) => GROUPINGS[(GROUPINGS.indexOf(by) + 1) % GROUPINGS.length];
/** The state toggles of NAVIGATE and the go-to picker (Herdr's go-to filters). */
export const STATE_KEYS = Object.freeze({ b: 'blocked', w: 'working', d: 'done', i: 'idle' });

/** The fleet manager has its own pinned row; it is not one of the groups' agents. */
export const isManagerStrip = (s) => s?.id === 'manager' || s?.engine === 'openclaw';

/** Whether a strip has every word of q in its name, host, engine, project, folder, window or what it says or asks. */
export function matchesQuery(s, q) {
  const words = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [s.name, s.host, s.engine, s.project, s.cwd, s.tmux, s.windowName, s.headline, s.dialog?.question, s.ask?.text, s.sessionId].filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** The strips a filter keeps: every word of query, and one of states (an empty set keeps every state). */
export function filterAgents(strips, { query = '', states = new Set() } = {}) {
  return (strips ?? []).filter((s) => !isManagerStrip(s) && matchesQuery(s, query) && (!states.size || states.has(agentStateOf(s))));
}

/** The group a strip belongs to under a grouping: its project, host, or tmux session. */
export function groupKeyOf(s, by) {
  if (by === 'host') return s.host ?? 'local';
  if (by === 'session') return String(s.tmux ?? '').split(':')[0] || 'no terminal';
  return s.project ?? projectOf(s.cwd) ?? 'no project';
}

/**
 * Groups for the sidebar: [{ id, label, state (rolled up), counts, agents }], the groups with the most urgent state
 * first, then by name; agents inside in the order given (the board's own).
 */
export function groupsOf(strips, by = 'project') {
  const map = new Map();
  for (const s of strips ?? []) {
    const k = groupKeyOf(s, by);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(s);
  }
  const P = { blocked: 6, error: 5, done: 4, working: 3, idle: 1, unknown: 0, ended: 0 };
  const out = [...map].map(([id, agents]) => ({ id, label: id, state: rollup(agents.map(agentStateOf)), counts: countByState(agents), agents }));
  return out.sort((a, b) => P[b.state] - P[a.state] || a.label.localeCompare(b.label));
}
function countByState(rows) { const c = Object.fromEntries(STATES.map((s) => [s, 0])); for (const r of rows) c[agentStateOf(r)]++; return c; }

/** The agents that want attention: blocked, failed, done; most urgent first, the board's order inside a state. */
export function attentionOf(strips) {
  const P = { blocked: 0, error: 1, done: 2 };
  return (strips ?? []).map((s, i) => ({ s, i, st: agentStateOf(s) })).filter((x) => x.st in P).sort((a, b) => P[a.st] - P[b.st] || a.i - b.i).map((x) => x.s);
}

const stripKeyOf = (s) => s.key ?? `${s.host ?? 'local'}|${s.kind === 'window' ? s.tmux ?? s.id : s.sessionId ?? s.id}`;

/**
 * The tab bar's one count, in the agents' words and from the same strips as the sidebar's summary (the manager left
 * out), so the bar and the frame never disagree: "◉2 need you", with room "◉2 need you · ✗1 failed · ✓1 done" (a zero
 * part left out); narrow, the first part only; "nothing needs you" when nothing does. { text, blocked, first: the first
 * blocked strip in the board's order, or null }.
 */
export function needYou(strips, { set = 'unicode', wide = true } = {}) {
  const agents = (strips ?? []).filter((s) => !isManagerStrip(s));
  const c = countByState(agents);
  const parts = [];
  if (c.blocked) parts.push(`${stateGlyph('blocked', set)}${needsYouText(c.blocked)}`);
  if (c.error) parts.push(`${stateGlyph('error', set)}${c.error} failed`);
  if (c.done) parts.push(`${stateGlyph('done', set)}${c.done} done`);
  const text = !parts.length ? 'nothing needs you' : wide ? parts.join(' · ') : parts[0];
  return { text, blocked: c.blocked, first: agents.find((s) => agentStateOf(s) === 'blocked') ?? null };
}

/** "1 needs you", "3 need you". */
export const needsYouText = (n) => `${n} need${n === 1 ? 's' : ''} you`;

const COUNT_WORDS = [['blocked', needsYouText, 'waitBold'], ['error', (n) => `${n} failed`, 'errBold'], ['done', (n) => `${n} done`, 'doneBold'], ['working', (n) => `${n} working`, 'dim'], ['idle', (n) => `${n} idle`, 'dim']];
/**
 * The board's counts in the agents' words, most urgent first, the manager left out: [[text, style]] with " · " between,
 * "1 needs you · 1 failed · 1 done · 1 working · 5 idle" (a zero part left out; "no agents" at none). The words of
 * ui/agents.js summaryLine, read with agentStateOf so an older board's lanes and run statuses count the same. The
 * headers of Lanes and the Wall say this; the tab bar says its first parts (needYou).
 */
export function countsSegs(strips) {
  const c = countByState((strips ?? []).filter((s) => !isManagerStrip(s)));
  const out = [];
  for (const [st, word, style] of COUNT_WORDS) {
    if (!c[st]) continue;
    if (out.length) out.push([' · ', 'dim']);
    out.push([word(c[st]), style]);
  }
  return out.length ? out : [['no agents', 'dim']];
}
export const countsText = (strips) => countsSegs(strips).map(([t]) => t).join('');

/**
 * Which finished turn a strip shows, or null when it is not done: its key and when it finished. An agent on screen
 * when this changes to a new value has finished a turn under the owner's eyes (agent-send.js seeFinish).
 */
export const finishKey = (s) => (s && agentStateOf(s) === 'done' ? `${stripKeyOf(s)}|${s.since ?? s.stateSince ?? ''}` : null);

/**
 * The sidebar's rows, top to bottom. Each row: { id, kind, ... } where kind is
 *   manager  the fleet manager, pinned: { status: up | down | unreachable | unknown, host }
 *   section  a heading: { label, n }
 *   agent    { key (strip key), strip, state, where: 'attention' | 'group', indent }
 *   group    { gid, label, state, counts, collapsed, n }
 *   blank    spacing
 * opts: manager (the board's manager block), groupBy, collapsed (a Set of group ids), query, states (a Set), and
 * whether the ATTENTION section is shown at all. A filter expands every group (collapsing would hide what matched).
 */
export function sidebarRows(strips, { manager = null, groupBy = 'project', collapsed = new Set(), query = '', states = new Set(), withAttention = true } = {}) {
  const rows = [];
  const status = !manager ? 'unknown' : manager.reachable === false ? 'unreachable' : manager.up ? 'up' : 'down';
  rows.push({ id: 'manager', kind: 'manager', status, host: manager?.host ?? null });
  const kept = filterAgents(strips, { query, states });
  const filtering = Boolean(String(query ?? '').trim()) || states.size > 0;
  const att = withAttention ? attentionOf(kept) : [];
  if (att.length) {
    rows.push({ id: 'blank:att', kind: 'blank' }, { id: 'h:att', kind: 'section', label: 'ATTENTION', n: att.length });
    for (const s of att) rows.push({ id: `att:${stripKeyOf(s)}`, kind: 'agent', key: stripKeyOf(s), strip: s, state: agentStateOf(s), where: 'attention', indent: 1 });
  }
  rows.push({ id: 'blank:groups', kind: 'blank' }, { id: 'h:groups', kind: 'section', label: GROUP_TITLE[groupBy] ?? 'GROUPS', n: kept.length });
  if (!kept.length) rows.push({ id: 'none', kind: 'note', text: filtering ? 'nothing matches' : 'no agents yet' });
  for (const g of groupsOf(kept, groupBy)) {
    const gid = `${groupBy}:${g.id}`;
    const shut = !filtering && collapsed.has(gid);
    rows.push({ id: `g:${gid}`, kind: 'group', gid, label: g.label, state: g.state, counts: g.counts, collapsed: shut, n: g.agents.length });
    if (!shut) for (const s of g.agents) rows.push({ id: `grp:${stripKeyOf(s)}`, kind: 'agent', key: stripKeyOf(s), strip: s, state: agentStateOf(s), where: 'group', indent: 2, gid });
  }
  return rows;
}

/** Rows the cursor can stop on. */
export const selectable = (row) => row && (row.kind === 'agent' || row.kind === 'group' || row.kind === 'manager');

/**
 * Where the cursor goes when the rows change: the same row id if it is still there; else the same agent in another
 * section; else its group; else the nearest selectable row at the old position. Returns a row id or null.
 */
export function keepCursor(rows, cursor, { key = null, gid = null, index = 0 } = {}) {
  if (cursor && rows.some((r) => r.id === cursor && selectable(r))) return cursor;
  if (key) { const r = rows.find((x) => x.kind === 'agent' && x.key === key && x.where === 'group') ?? rows.find((x) => x.kind === 'agent' && x.key === key); if (r) return r.id; }
  if (gid) { const r = rows.find((x) => x.kind === 'group' && x.gid === gid); if (r) return r.id; }
  for (let d = 0; d < rows.length; d++) for (const i of [index + d, index - d]) if (selectable(rows[i])) return rows[i].id;
  return null;
}

/** The selectable row n steps from cursor (clamped). */
export function moveCursor(rows, cursor, n) {
  const sel = rows.filter(selectable);
  if (!sel.length) return null;
  const i = sel.findIndex((r) => r.id === cursor);
  return sel[Math.max(0, Math.min(sel.length - 1, (i < 0 ? 0 : i) + n))].id;
}

// ---------------------------------------------------------------- drawing a row

/** The short right-hand hint of an agent row: elapsed time when blocked, else where it is (host, or project by host). */
export function rowHint(s, { groupBy = 'project', hostLabel = (h) => h, now = Date.now() } = {}) {
  const st = agentStateOf(s);
  if (st === 'blocked') return ago(s.since, now);
  if (groupBy === 'host') return s.project ?? projectOf(s.cwd) ?? '';
  return hostLabel(s.host ?? 'local') ?? '';
}

/** The counts of a group as glyph+number, the urgent ones first, idle last ("◉1 ●2 ○3"). */
export function countSegs(counts, set = 'unicode') {
  const out = [];
  for (const s of ['blocked', 'error', 'done', 'working', 'idle']) if (counts?.[s]) { if (out.length) out.push([' ', null]); out.push([`${stateGlyph(s, set)}${counts[s]}`, s === 'idle' ? 'dim' : STATE_STYLE[s]]); }
  return out;
}

const segW = (segs) => segs.reduce((n, [t]) => n + strWidth(t ?? ''), 0);

/**
 * One sidebar row as segments exactly `width` wide: the cursor bar, indent, glyph, name and the right-aligned hint (or
 * counts). opts: set, cursor (this row is the cursor), open (this agent is the one shown in the main pane), groupBy,
 * hostLabel, now. Returns { segs, bg } for the cursor row, else segs.
 */
export function sidebarRow(row, width, { set = 'unicode', cursor = false, open = false, focused = true, groupBy = 'project', hostLabel = (h) => h, now = Date.now(), hovered = false } = {}) {
  const W = Math.max(4, width);
  const bar = [cursor ? (focused ? '▌' : '▏') : open ? '▏' : ' ', 'accent'];
  let left = [], right = [];
  if (row.kind === 'manager') {
    const st = { up: ['up', 'idle'], down: ['down', 'err'], unreachable: ['unreachable', 'wait'], unknown: ['', 'dim'] }[row.status];
    left = [[set === 'ascii' ? '#' : '◆', 'mgr'], [' ', null], ['manager', 'mgr']];
    right = [[st[0], st[1]]];
  } else if (row.kind === 'section') {
    left = [[row.label, 'dim']];
    right = row.n ? [[String(row.n), 'dim']] : [];
  } else if (row.kind === 'note') {
    left = [[`  ${row.text}`, 'dim']];
  } else if (row.kind === 'group') {
    const [g, gs] = stateCell(row.state, set);
    left = [[row.collapsed ? (set === 'ascii' ? '+' : '▸') : (set === 'ascii' ? '-' : '▾'), 'dim'], [' ', null], [g, gs], [' ', null], [oneLine(groupBy === 'host' ? hostLabel(row.label) : row.label), 'bold']];
    right = countSegs(row.counts, set);
  } else if (row.kind === 'agent') {
    const s = row.strip;
    const [g, gs] = stateCell(row.state, set);
    const stale = s.faded || s.stale;
    left = [[' '.repeat(row.indent ?? 0), null], [g, stale && row.state !== 'blocked' ? 'dim' : gs], [' ', null], [oneLine(s.name ?? s.id ?? ''), stale ? 'dim' : NAME_STYLE[row.state] ?? null]];
    const hint = rowHint(s, { groupBy: row.where === 'attention' ? 'project' : groupBy, hostLabel, now });
    right = hint ? [[hint, row.state === 'blocked' ? 'wait' : 'dim']] : [];
  } else return [];
  // An agent's name wins over its hint (the hint is cut, then dropped); a group's counts lose their least urgent
  // first; the glyph always stays.
  const room = W - 1;
  let rw = segW(right);
  if (row.kind === 'agent' && rw) {
    const free = room - segW(left) - 1;
    if (free < rw) right = free >= 4 ? [[truncate(right[0][0], free), right[0][1]]] : [];
    rw = segW(right);
  }
  if (rw > Math.floor(room / 2)) { right = right.length === 1 ? [[truncate(right[0][0], Math.floor(room / 2)), right[0][1]]] : dropFromEnd(right, Math.floor(room / 2)); rw = segW(right); }
  const lroom = Math.max(1, room - rw - (rw ? 1 : 0));
  const lsegs = cutSegs(left, lroom);
  const pad = Math.max(0, room - segW(lsegs) - rw);
  const segs = [bar, ...lsegs, [' '.repeat(pad), null], ...right];
  if (cursor) return { segs, bg: focused ? 'sel' : 'hover' };
  if (hovered) return { segs, bg: 'hover' };
  return segs;
}
function cutSegs(segs, w) {
  const out = []; let used = 0;
  for (const [t, st] of segs) {
    if (used >= w) break;
    const s = String(t ?? ''); const sw = strWidth(s);
    if (used + sw <= w) { out.push([s, st]); used += sw; } else { out.push([truncate(s, w - used), st]); used = w; }
  }
  return out;
}
/** Whole segments from the start that fit in w (a group's counts lose their least urgent first). */
function dropFromEnd(segs, w) {
  const out = []; let used = 0;
  for (const [t, st] of segs) { const sw = strWidth(t ?? ''); if (used + sw > w) break; out.push([t, st]); used += sw; }
  while (out.length && out.at(-1)[0] === ' ') out.pop();
  return out;
}

// ---------------------------------------------------------------- layout

/** A phone: the list or the agent fills the screen, never both (Herdr's mobile layout). */
export const PHONE_COLS = 64;
/** The frame at a width: { phone, sideW, mainW } (sideW includes the divider column). */
export function herdLayout(cols) {
  if (cols <= PHONE_COLS) return { phone: true, sideW: cols, mainW: cols };
  const sideW = cols >= 110 ? 30 : cols >= 90 ? 26 : 22;
  return { phone: false, sideW, mainW: cols - sideW - 1 };
}

// ---------------------------------------------------------------- the main pane

/** The tabs an agent has: chat when it has a transcript, term when it has a terminal, info always. */
export function paneTabs(s) {
  const tabs = [];
  if (hasChat(s)) tabs.push('chat');
  if (hasTerm(s)) tabs.push('term');
  tabs.push('info');
  return tabs;
}
export const hasChat = (s) => Boolean(s) && s.kind !== 'window' && Boolean(s.sessionId ?? s.id);
export const hasTerm = (s) => Boolean(s) && Boolean(s.tmux || s.pane || s.kind === 'window');
/** The tab an agent opens on: chat when it has a transcript, else its terminal. */
export const defaultTab = (s) => (hasChat(s) ? 'chat' : hasTerm(s) ? 'term' : 'info');

/**
 * What the agent is doing now, the line under the pane's header (the one-session TUI's activity line): a working
 * agent's tool in flight (activity.tool, where the board carries it) or else the board's own line for it, with how long
 * it has been at it; an agent with background jobs, how many. Empty when there is nothing to add (the header's why and
 * the ask say the rest).
 */
export function nowLine(s, now = Date.now()) {
  if (!s) return '';
  const st = agentStateOf(s);
  const a = s.activity && typeof s.activity === 'object' ? s.activity : null;
  if (st === 'working') {
    const took = ago(a?.turn?.startedAt ?? a?.since ?? s.since, now);
    const what = a?.tool ? `${a.tool.name}${a.tool.summary ? ` ${a.tool.summary}` : ''}` : s.headline ?? (Array.isArray(s.tail) ? s.tail.at(-1) : '') ?? '';
    return ['working', took && `for ${took}`, oneLine(what)].filter(Boolean).join(' · ');
  }
  if (a?.background > 0) return `${stateLabel(st)} · ${a.background} background ${a.background === 1 ? 'job' : 'jobs'}`;
  return '';
}

/** The command that resumes its conversation in a terminal (the one-session TUI's details), or null. */
export function resumeCommand(s) {
  if (!s || s.kind === 'window') return null;
  const id = s.threadId ?? s.sessionId ?? s.id;
  if (!id || id === 'manager') return null;
  const e = s.engine;
  const cmd = e === 'codex' ? `codex resume ${id}` : e === 'hermes' ? `hermes --tui --resume ${id}` : e === 'antigravity' ? `agy --conversation=${id}` : e === 'claude' || !e ? `claude --resume ${id}` : null;
  return cmd ? `${s.cwd ? `cd ${tilde(s.cwd)} && ` : ''}${cmd}` : null;
}

/** Whether the state needs its "why" in the header: anything but plain working or idle that its engine reported. */
export function showWhy(s) {
  const st = agentStateOf(s);
  if (!s?.stateWhy) return false;
  return !((st === 'working' || st === 'idle') && (s.stateSource === 'engine' || !s.stateSource));
}

/** Lines of an approval's detail the ask shows before "… N more lines". */
export const ASK_DETAIL_LINES = 8;

/**
 * A request its hook holds as the inline ask: answered by its id, never with the dialog's keys. An approval takes y
 * (allow) and n (deny); a question with one answer to pick takes its digits, and Esc dismisses it. A question with
 * several answers (several questions, or boxes to tick) is answered on its card in the browser or in its terminal:
 * here only Esc (dismiss). request: the card's model (ui/answer-model.js requestModel).
 */
function requestAsk(m, s) {
  const base = { request: m, hash: m.id, from: m.from };
  if (m.kind === 'approval') {
    const detail = String(m.detail ?? '').trim();
    return { ...base, label: `asks to ${m.title.replace(/^./, (c) => c.toLowerCase())}`, question: oneLine(`${m.tool ?? 'tool'}: ${m.summary}`), detail: detail && detail !== String(m.summary ?? '').trim() ? detail.split('\n') : [], options: [],
      keys: [{ key: 'y', label: 'allow', hint: 'allow' }, { key: 'n', label: 'deny', hint: 'deny' }] };
  }
  const q = m.questions[0];
  const one = m.questions.length === 1 && q && !q.multiSelect;
  return { ...base, label: 'asks you', question: oneLine(q?.question ?? m.summary ?? s.ask?.text ?? ''), detail: [], options: (q?.options ?? []).map((o) => ({ n: o.n, label: o.description ? `${o.label} (${o.description})` : o.label })),
    keys: [...(one ? q.options.map((o) => ({ key: String(o.n), label: o.label, hint: o.label })) : []), { key: 'Escape', label: 'dismiss', hint: 'dismiss' }],
    ...(one ? {} : { note: 'several answers: answer it on its card in the browser, or in its terminal (C-t)' }) };
}

/**
 * The inline ask of a blocked agent that keys answer: { question, label, options, keys } or null (it is not blocked,
 * or what it asks is answered with words or elsewhere: a reply, a bot's approval). A request its hook holds is the
 * request's ask instead (requestAsk), answered by its id.
 */
export function askOf(s) {
  if (!s || agentStateOf(s) !== 'blocked') return null;
  const req = requestModel(s);
  if (req) return requestAsk(req, s);
  const keys = answerKeys({ ...s, lane: 'wait' });
  if (!keys.length) return null;
  return { label: s.held ? `held message${s.heldFrom ? ` from ${s.heldFrom}` : ''}` : s.ask?.label ?? 'needs you', question: oneLine(s.dialog?.question ?? s.ask?.text ?? s.headline ?? ''), options: s.dialog?.options ?? s.ask?.options ?? [], keys, hash: s.hash ?? null };
}

const iso = (v) => { const t = typeof v === 'number' ? v : Date.parse(v ?? ''); return Number.isFinite(t) ? t : NaN; };
const agoWords = (v, now) => { const t = iso(v); return Number.isFinite(t) ? `${ago(t, now) || '0s'} ago` : null; };

/**
 * agents.explain as [label, value, style?] lines a person reads: what decided the state and why, each piece of
 * evidence, whether the board reads its screen, and how a message and a /command would travel.
 */
export function explainLines(x, { now = Date.now() } = {}) {
  if (!x || typeof x !== 'object') return [];
  const out = [];
  const d = x.decided ?? {};
  if (d.state) out.push(['state', `${stateLabel(d.state)}, decided by its ${d.by ?? 'evidence'}${d.verified ? ' (its screen shows it too)' : ''}`, STATE_STYLE[d.state] ?? null]);
  if (d.why) out.push(['why', d.why]);
  const ev = x.evidence ?? {};
  if (ev.engine) out.push(['engine', ev.engine.status ? `status ${ev.engine.status}${ev.engine.since ? `, since ${agoWords(ev.engine.since, now)}` : ''}` : 'no status']);
  if (ev.report) out.push(['report', [ev.report.state, ev.report.event, ev.report.at ? agoWords(ev.report.at, now) : null, ev.report.source].filter(Boolean).join(' · ') + (ev.report.message ? `: ${oneLine(ev.report.message)}` : '')]);
  if (ev.transcript) out.push(['transcript', [`written ${ev.transcript.writtenAgoS ?? '?'}s ago`, ev.transcript.openTool ? `open tool ${ev.transcript.openTool}` : null, ev.transcript.pendingAsk ? `asks: ${oneLine(ev.transcript.pendingAsk)}` : null].filter(Boolean).join(' · ')]);
  if (ev.screen) out.push(['screen', ev.screen.error ? `not read: ${oneLine(ev.screen.error)}` : [ev.screen.state, ev.screen.reason, ev.screen.held ? 'a held message' : null, ev.screen.question ? `"${oneLine(ev.screen.question)}"` : null].filter(Boolean).join(' · ')]);
  if (ev.seenAt) out.push(['seen', agoWords(ev.seenAt, now)]);
  if (x.boardReadsItsScreen) out.push(['its screen', x.boardReadsItsScreen.yes ? `read by the board on its own (${x.boardReadsItsScreen.why})` : `not read on its own: ${x.boardReadsItsScreen.why}`]);
  const reach = x.reach ?? {};
  if (reach.channels) out.push(['reached by', reach.channels.length ? reach.channels.join(', ') : 'nothing']);
  const way = (p) => (!p ? null : p.refused ? `refused: ${oneLine(p.reason ?? '')}` : `${p.channel === 'inbox' ? 'inbox' : 'its terminal'}: ${oneLine(p.why ?? '')}`);
  if (reach.aMessage) out.push(['a message', way(reach.aMessage), reach.aMessage.refused ? 'wait' : null]);
  if (reach.aCommand) out.push(['a /command', way(reach.aCommand), reach.aCommand.refused ? 'wait' : null]);
  return out;
}

/** The same, from a strip alone, for a daemon without agents.explain. */
export function stripInfoLines(s, { hostLabel = (h) => h } = {}) {
  if (!s) return [];
  const st = agentStateOf(s);
  return [
    ['state', `${stateLabel(st)}${s.stateSource ? `, decided by its ${s.stateSource}` : s.lane ? ` (its lane: ${s.lane})` : ''}`, STATE_STYLE[st]],
    ['why', s.stateWhy ?? null], ['engine', s.engine ?? null], ['status', s.status ?? null], ['host', hostLabel(s.host ?? 'local')],
    ['tmux', s.tmux ?? null], ['cwd', s.cwd ?? null], ['session', s.sessionId ?? (s.kind === 'session' ? s.id : null)],
    ['reached by', Array.isArray(s.channels) ? (s.channels.join(', ') || 'nothing') : null],
  ].filter(([, v]) => v !== null && v !== undefined && v !== '');
}

/** A label fitted to w columns, right-padded (exported for the pane header). */
export const fitTo = (s, w) => fit(String(s ?? ''), Math.max(0, w));

// ---------------------------------------------------------------- the go-to picker

/**
 * The go-to picker's list: every agent on every host (not the manager), kept by the state toggles, ranked by how well
 * the text matches its name (then where it is and what it says), and with no text the most urgent first in board
 * order. score is the palette's (views/overlays.js), passed in to keep this file free of views.
 */
export function gotoMatches(strips, { query = '', states = new Set(), score, hostLabel = (h) => h } = {}) {
  const P = { blocked: 0, error: 1, done: 2, working: 3, idle: 4, unknown: 5, ended: 6 };
  const q = String(query ?? '').trim();
  const rows = (strips ?? []).map((s, i) => ({ s, i, st: agentStateOf(s) })).filter((x) => !isManagerStrip(x.s) && (!states.size || states.has(x.st)));
  if (!q) return rows.sort((a, b) => P[a.st] - P[b.st] || a.i - b.i).map((x) => x.s);
  const text = (s) => [s.name, hostLabel(s.host ?? 'local'), s.project ?? projectOf(s.cwd), s.engine, s.tmux].filter(Boolean).join(' ');
  return rows.map((x) => ({ ...x, sc: Math.max(score(q, String(x.s.name ?? '')) * 2, score(q, text(x.s))) })).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc || P[a.st] - P[b.st] || a.i - b.i).map((x) => x.s);
}
