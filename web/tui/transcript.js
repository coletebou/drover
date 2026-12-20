// A session's conversation as the session view draws it (OpenCode's chat, by way of herder's tui-design.md §5.1):
//   - the owner's message behind a coloured left bar ┃ (another sender's in another colour), the receipt of a send
//     the owner made here under it (what the daemon did with it: activity-model receiptText) and a QUEUED badge while
//     it waits behind a running turn;
//   - the agent's text as Markdown, indented, no frame;
//   - every tool call one dense line, a glyph per tool ($ Bash, → Read, ← Write/Edit with +N −M, ✱ Grep/Glob, ◈ web,
//     ☐ todos, ◇ Agent, ⚙ the rest), which expands into a block on a panel: 10 lines, then "… N more lines", then all;
//   - thinking folded into one line.
// Each item has a stable key, so what is expanded survives a reload and an item cursor can stand on it. Pure; tests in
// test/tui-transcript.test.js. (The manager view keeps chat.js, its own grouped rendering.)
import { renderMarkdown } from './markdown.js';
import { sanitize, oneLine, truncate, wrap, strWidth } from './width.js';
import { toolSummary, userTurn, clock } from './chat.js';

export const BLOCK_LINES = 10;
const HOME = /(?:\/Users|\/home)\/[^/\s"']+/g;
const short = (s) => String(s ?? '').replace(HOME, '~');

const GLYPH = {
  unicode: { bash: '$', read: '→', write: '←', search: '✱', web: '◈', todo: '☐', agent: '◇', other: '⚙', thinking: '∴' },
  ascii: { bash: '$', read: '>', write: '<', search: '*', web: '@', todo: '[]', agent: '+', other: '>', thinking: '~' },
};
const KIND = [
  [/^(Bash|shell|exec_command|local_shell|BashOutput|KillShell|KillBash|commandExecution|terminal)$/i, 'bash'],
  [/^(Read|NotebookRead|read_file|view)$/i, 'read'],
  [/^(Write|Edit|MultiEdit|NotebookEdit|apply_patch|write_file|edit_file|str_replace_editor|fileChange)$/i, 'write'],
  [/^(Grep|Glob|LS|grep|glob|search_files|find)$/i, 'search'],
  [/^(WebFetch|WebSearch|web_search|fetch|browser.*)$/i, 'web'],
  [/^(TodoWrite|TodoRead|update_plan|todo.*)$/i, 'todo'],
  [/^(Task|Agent|spawn_agent|subagent)$/i, 'agent'],
];
/** The kind of a tool by its name (the provider's own names: Claude Bash, Edit; Codex shell, apply_patch). */
export const toolKind = (name) => KIND.find(([re]) => re.test(String(name ?? '')))?.[1] ?? 'other';
export const toolGlyph = (name, { ascii = false } = {}) => GLYPH[ascii ? 'ascii' : 'unicode'][toolKind(name)];

const objOf = (input) => { if (input && typeof input === 'object') return input; if (typeof input === 'string') { try { const o = JSON.parse(input); return o && typeof o === 'object' ? o : null; } catch { return null; } } return null; };
const lines = (s) => (typeof s === 'string' && s.length ? s.replace(/\n$/, '').split('\n').length : 0);

/** +added −removed of an edit, when its input says (Edit, MultiEdit, Write); null when it does not. */
export function editCounts(name, input) {
  const o = objOf(input); if (!o) return null;
  if (Array.isArray(o.edits)) { let a = 0, r = 0; for (const e of o.edits) { a += lines(e?.new_string); r += lines(e?.old_string); } return { added: a, removed: r }; }
  if (typeof o.new_string === 'string' || typeof o.old_string === 'string') return { added: lines(o.new_string), removed: lines(o.old_string) };
  if (typeof o.content === 'string' && /^Write$/i.test(name)) return { added: lines(o.content), removed: 0 };
  return null;
}

/** "3/5" of a todo list's items that are done, when the input holds the list. */
function todoCount(input) {
  const o = objOf(input); const list = Array.isArray(o?.todos) ? o.todos : Array.isArray(o?.plan) ? o.plan : null;
  if (!list) return null;
  return `${list.filter((t) => /^(completed|done)$/i.test(String(t?.status ?? ''))).length}/${list.length}`;
}

/**
 * The one line of a tool call: [glyph, words] (words without the glyph), e.g. ['$', 'npm test'], ['←', 'Edit
 * src/api.rs  +12 −1'], ['✱', 'Grep "Router::new" in src · 3'].
 */
export function toolLine(call, { ascii = false } = {}) {
  const name = String(call.name ?? 'tool');
  const kind = toolKind(name);
  const summary = call.summary || toolSummary(name, call.input) || '';
  const glyph = GLYPH[ascii ? 'ascii' : 'unicode'][kind];
  const o = objOf(call.input);
  switch (kind) {
    case 'bash': return [glyph, summary || name];
    case 'read': return [glyph, `Read ${summary}`.trim()];
    case 'write': {
      const n = editCounts(name, call.input);
      const verb = /^Write|write_file$/i.test(name) ? 'Write' : /^apply_patch|fileChange$/i.test(name) ? 'Patch' : 'Edit';
      const counts = n ? `  +${n.added}${n.removed ? ` ${ascii ? '-' : '−'}${n.removed}` : ''}` : '';
      return [glyph, `${verb} ${summary}${counts}`.trim()];
    }
    case 'search': {
      const found = call.result && !call.result.isError ? resultCount(call.result.text) : null;
      return [glyph, `${/^Glob$/i.test(name) ? 'Glob' : /^LS$/i.test(name) ? 'List' : 'Grep'} ${summary}${found != null ? ` · ${found}` : ''}`.trim()];
    }
    case 'web': return [glyph, `${/search/i.test(name) ? 'Search' : 'Fetch'} ${summary}`.trim()];
    case 'todo': { const c = todoCount(call.input); return [glyph, `Todos${c ? ` ${c}` : ''}`]; }
    case 'agent': return [glyph, `${o?.subagent_type ? `${o.subagent_type} ` : 'Agent '}${summary}`.trim()];
    default: return [glyph, `${name}${summary ? ` ${summary}` : ''}`];
  }
}
function resultCount(text) {
  const t = String(text ?? '').trim();
  if (!t || /^No (files|matches) found/i.test(t)) return 0;
  const m = t.match(/^Found (\d+) (files?|lines?|matches?)/i); if (m) return Number(m[1]);
  return t.split('\n').filter((l) => l.trim()).length;
}

/**
 * Transcript turns as items: { kind: 'user' | 'text' | 'thinking' | 'tool' | 'note', key, ... }. A tool call is its
 * own item with its result attached (by its id, else the first call without one, as the old daemon's joined text).
 */
export function transcriptItems(turns, { showMeta = false } = {}) {
  const items = []; const byId = new Map(); let open = [];
  const keyOf = (t, i) => t.uuid ?? t.id ?? `${t.role}|${t.ts ?? ''}|${i}`;
  turns.forEach((t, i) => {
    switch (t.role) {
      case 'assistant': {
        const text = typeof t.text === 'string' ? t.text : '';
        if (text.trim()) items.push({ kind: 'text', key: keyOf(t, i), text, ts: t.ts, model: t.model ?? null, pending: Boolean(t.pending), error: t.error ?? null });
        (Array.isArray(t.tools) ? t.tools : []).forEach((u, j) => {
          const call = { kind: 'tool', key: `tool|${u.id ?? `${keyOf(t, i)}:${j}`}`, id: u.id ?? null, name: String(u.name ?? 'tool'), input: u.input, summary: typeof u.summary === 'string' ? truncate(oneLine(short(u.summary)), 240) : toolSummary(u.name, u.input), description: u.description ?? null, result: null, ts: t.ts };
          items.push(call); open.push(call); if (call.id) byId.set(call.id, call);
        });
        return;
      }
      case 'tool_result': {
        if (Array.isArray(t.results) && t.results.length) {
          for (const r of t.results) {
            const call = (r.toolUseId && byId.get(r.toolUseId)) ?? open.find((c) => !c.result);
            if (call) call.result = { isError: Boolean(r.isError), text: String(r.text ?? '') };
          }
        } else {
          for (const p of String(t.text ?? '').split('\n---\n')) { const call = open.find((c) => !c.result); if (!call) break; const err = p.startsWith('[error] '); call.result = { isError: err, text: err ? p.slice(8) : p }; }
        }
        open = open.filter((c) => !c.result);
        return;
      }
      case 'thinking': items.push({ kind: 'thinking', key: keyOf(t, i), text: typeof t.text === 'string' ? t.text : '', ts: t.ts }); return;
      case 'title': return;
      case 'user': {
        if (t.meta && !showMeta) return;
        const u = userTurn(t);
        items.push({ kind: 'user', key: keyOf(t, i), who: t.meta ? 'system' : u.who, text: u.text, attachment: u.attachment ?? null, ts: t.ts, pending: Boolean(t.sending), error: t.error ?? null, local: Boolean(t.local), receipt: t.receipt ?? null, queued: Boolean(t.queued), via: t.via ?? null });
        return;
      }
      default: {
        const text = t.role === 'queue' ? `queued: ${t.text ?? ''}` : t.role === 'result' ? `${t.text ?? ''}${t.cost != null ? `  ($${Number(t.cost).toFixed(3)})` : ''}` : t.text ?? '';
        if (String(text).trim()) items.push({ kind: 'note', key: keyOf(t, i), text, ts: t.ts, style: t.style ?? (t.role === 'error' ? 'err' : 'dim') });
      }
    }
  });
  return items;
}

/** The text a tool call's block shows: its diff (an edit), its content (a write), else its result. [[text, style]] lines. */
export function blockLines(call) {
  const o = objOf(call.input);
  const kind = toolKind(call.name);
  const out = [];
  if (kind === 'write' && o) {
    const edits = Array.isArray(o.edits) ? o.edits : (typeof o.old_string === 'string' || typeof o.new_string === 'string') ? [o] : null;
    if (edits) {
      for (const e of edits) {
        for (const l of String(e?.old_string ?? '').split('\n').filter((x, i, a) => x || i < a.length - 1)) out.push([`- ${l}`, 'diffDel']);
        for (const l of String(e?.new_string ?? '').split('\n').filter((x, i, a) => x || i < a.length - 1)) out.push([`+ ${l}`, 'diffAdd']);
      }
    } else if (typeof o.content === 'string') for (const l of o.content.replace(/\n$/, '').split('\n')) out.push([`+ ${l}`, 'diffAdd']);
    if (call.result?.isError) for (const l of sanitize(call.result.text).trimEnd().split('\n')) out.push([l, 'panelErr']);
    if (out.length) return out;
  }
  if (kind === 'bash' && o && typeof o.command === 'string' && o.command.includes('\n')) for (const l of o.command.split('\n')) out.push([`$ ${l}`, 'panelDim']);
  if (!call.result) { out.push(['(running…)', 'panelDim']); return out; }
  const text = sanitize(call.result.text ?? '').trimEnd();
  if (!text) { out.push(['(no output)', 'panelDim']); return out; }
  for (const l of text.split('\n')) out.push([l, call.result.isError ? 'panelErr' : 'panel']);
  return out;
}

/**
 * Rows for items at a width. expanded: Map key -> 1 (a block of BLOCK_LINES) | 2 (all of it). selected: the item
 * cursor (its rows carry a ▌ in the gutter). -> { rows, spans: [[start, end)] per item }.
 */
export function transcriptRows(items, width, { expanded = new Map(), selected = -1, ascii = false, names = {}, footer = [] } = {}) {
  const rows = []; const spans = [];
  const W = Math.max(16, width - 1);     // column 0 is the item cursor's gutter
  const bar = ascii ? '|' : '┃';
  let prev = null;
  items.forEach((it, i) => {
    const start = rows.length; const out = [];
    const gap = () => { if (rows.length || out.length) out.push([]); };
    if (it.kind === 'user') {
      gap();
      const style = it.who === 'you' ? 'userBar' : 'other';
      const text = sanitize(String(it.text ?? '')).replace(/\s+$/, '');
      const body = text.split('\n').flatMap((l) => (l ? wrap(l, W - 3) : ['']));
      const badge = it.queued ? [['  ', null], [' QUEUED ', 'badgeRequest']] : [];
      if (it.who !== 'you') out.push([[`${bar} `, style], [`from ${it.who}`, 'dim']]);
      // The time sits right of the first line when there is room; a receipt (what the daemon did with a send made
      // here), "sending…" or why it was not sent gets a row of its own under the message.
      const time = clock(it.ts);
      body.forEach((l, j) => {
        const segs = [[`${bar} `, style], [l, null], ...(j === 0 ? badge : [])];
        const used = segs.reduce((n, [t]) => n + strWidth(t), 0);
        if (j === 0 && time && used + strWidth(time) + 2 <= W) segs.push([' '.repeat(W - used - strWidth(time)), null], [time, 'dim']);
        out.push(segs);
      });
      if (it.attachment) out.push([[`${bar} `, style], [`+ attached ${it.attachment}`, 'dim']]);
      const meta = [it.pending ? 'sending…' : null, it.error ? null : it.receipt?.[0] ?? null].filter(Boolean).join(' · ');
      if (it.error) out.push([[`${bar} `, 'err'], [`not sent: ${oneLine(it.error)}`, 'err']]);
      else if (meta) out.push([[`${bar} `, style], [meta, it.receipt?.[1] === 'warn' || it.receipt?.[1] === 'refused' ? 'wait' : 'dim']]);
    } else if (it.kind === 'text') {
      if (prev && prev !== 'text') gap();
      out.push(...renderMarkdown(it.text, W, { indent: '  ' }));
      if (it.pending) out.at(-1)?.push(['▌', 'accent']);
      if (it.error) out.push([['  ', null], [`error: ${oneLine(it.error)}`, 'err']]);
    } else if (it.kind === 'thinking') {
      if (prev === 'user' || prev === 'text') gap();
      const first = oneLine(it.text ?? '');
      const level = expanded.get(it.key) ?? 0;
      out.push([['  ', null], [GLYPH[ascii ? 'ascii' : 'unicode'].thinking, 'dim'], [first ? ` Thought: ${truncate(first, W - 14)}` : ' Thinking', { fg: '#8a8f98', italic: true }]]);
      if (level && it.text) for (const l of wrap(sanitize(it.text), W - 4)) out.push([['    ', null], [l, 'dim']]);
    } else if (it.kind === 'tool') {
      if (prev === 'user' || prev === 'text') gap();
      const [glyph, words] = toolLine(it, { ascii });
      const level = expanded.get(it.key) ?? 0;
      const pending = !it.result; const err = it.result?.isError;
      const gs = err ? 'errBold' : pending ? 'dim' : 'accent';
      const ws = err ? 'err' : pending ? 'dim' : null;
      const hint = level === 0 && !pending ? (ascii ? ' +' : ' ▸') : level ? (ascii ? ' -' : ' ▾') : '';
      out.push([['  ', null], [glyph, gs], [' ', null], [truncate(words, Math.max(4, W - strWidth(glyph) - 6)) + (pending ? '…' : ''), ws], [hint, 'dim']]);
      if (level) {
        const all = blockLines(it);
        const shown = level >= 2 ? all.slice(0, 4000) : all.slice(0, BLOCK_LINES);
        for (const [l, st] of shown) for (const w of wrap(l, Math.max(8, W - 6), { words: false })) out.push([['  ', null], [`${bar} `, 'toolBar'], [w, st], [' '.repeat(Math.max(0, W - 4 - strWidth(w))), 'panel']]);
        const more = all.length - shown.length;
        if (more > 0) out.push([['  ', null], [`${bar} `, 'toolBar'], [`… ${more} more line${more === 1 ? '' : 's'}`, 'panelDim'], [level >= 2 ? '' : '  e all', 'panelDim']]);
      }
    } else if (it.kind === 'note') {
      if (prev && prev !== 'note') gap();
      for (const line of sanitize(it.text).trimEnd().split('\n')) for (const w of wrap(line, W - 2)) out.push([['  ', null], [w, it.style ?? 'dim']]);
    }
    const sel = i === selected;
    for (const r of out) rows.push([[sel ? (ascii ? '>' : '▌') : ' ', sel ? 'accent' : null], ...r]);
    spans.push([start, rows.length]);
    prev = it.kind;
  });
  for (const f of footer) rows.push(f);
  return { rows, spans };
}

/** The text of an item as the owner would paste it (c copies it). */
export function itemText(it) {
  if (!it) return '';
  if (it.kind === 'tool') { const [g, w] = toolLine(it); const out = blockLines(it).map(([l]) => l); return [`${g} ${w}`, ...out].join('\n'); }
  return String(it.text ?? '');
}
