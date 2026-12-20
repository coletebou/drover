// The request panel (herder's tui-design.md §5.3, OpenCode's permission panel): what a session waits on, drawn in
// place of the composer, answered with one key. Three kinds, one card:
//   - an approval the daemon holds (activity.request, kind approval): `△ <title> · <tool>`, the summary, the detail
//     (15 rows, then `f` shows it all), `[ allow ]   deny`; y / n, or ←/→ then Enter;
//   - a question (kind question): `? <question>`, its numbered options (1-9 pick; a multi-select question ticks them
//     and Enter sends the ticked ones), then "type an answer" (Enter puts the cursor in the composer: what is typed
//     answers it); a request of several questions steps through them and sends every answer at once;
//   - a dialog read from the screen (an older daemon, or an agent with no hook): its question, options and keys, pressed
//     with the screen hash the panel showed (activity-model falls back to answerModel).
// The panel holds no I/O: key() says what to do ({ answer }, { keys }, { type }, ...) and the session view does it.
// Pure apart from its own cursor; tests in test/tui-request.test.js.
import { requestModel, requestKey, STATE_WORDS } from '../ui/activity-model.js';
import { wrap, truncate, oneLine, strWidth, sanitize } from './width.js';

export const DETAIL_ROWS = 15;
const msOf = (v) => (v == null ? NaN : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v));
function ageWords(at, now) {
  const t = msOf(at); if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  return `asked ${s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`} ago`;
}

/** The card for a strip or session row (activity-model requestModel), or null when it waits on nothing a key answers. */
export function cardOf(x) {
  const m = requestModel(x);
  if (!m) return null;
  if (m.mode === 'keys' && !m.buttons?.length) return null;
  return m;
}
/** A card's identity: a request by its id, a screen dialog by its hash (a new dialog is a new card). */
export const cardId = (m) => (!m ? null : m.mode === 'request' ? `rq:${m.id}` : `${m.mode}:${m.hash ?? m.question ?? ''}`);

export class RequestPanel {
  constructor() { this.m = null; this.id = null; this.choice = 0; this.qi = 0; this.answers = {}; this.ticks = new Set(); this.full = false; this.hits = []; }
  /** Show this card; a different card starts over (choice on its first button, the first question). */
  set(m) {
    const id = cardId(m);
    this.m = m;
    if (id !== this.id) {
      this.id = id; this.qi = 0; this.answers = {}; this.ticks = new Set(); this.full = false;
      // A screen dialog starts on what Enter would do there (its highlighted option, else the Enter key), never on 1.
      const bs = this.buttons();
      this.choice = m?.mode === 'keys' ? Math.max(0, bs.findIndex((b) => b.selected) >= 0 ? bs.findIndex((b) => b.selected) : bs.findIndex((b) => b.key === 'Enter')) : 0;
    }
    return this;
  }
  get active() { return Boolean(this.m) && (this.m.mode === 'request' || this.m.mode === 'keys'); }
  question() { return this.m?.mode === 'request' && this.m.kind === 'question' ? this.m.questions[this.qi] ?? null : null; }
  /** The buttons in order: [{ id, label, kind }]. */
  buttons() {
    const m = this.m; if (!m) return [];
    if (m.mode === 'request' && m.kind === 'approval') return m.choices.map((c) => ({ id: c.id, label: c.label.toLowerCase(), kind: 'decision' }));
    if (m.mode === 'request') { const q = this.question(); return [...(q?.options ?? []).map((o) => ({ id: o.n, label: o.label, kind: 'option', n: o.n, description: o.description })), { id: 'type', label: 'type an answer', kind: 'type' }]; }
    if (m.mode === 'keys') return m.buttons.map((b) => ({ id: b.key, label: b.label, kind: b.kind, key: b.key, selected: b.selected }));
    return [];
  }

  /**
   * What a key does: { answer: <requestAnswer choice> }, { keys: <dialog key> }, { type: true } (answer in the composer),
   * { full: true }, { navigate: true } (Esc: it stays pending), { moved: true } (the cursor moved, redraw), or null.
   */
  key(ev) {
    const m = this.m; if (!m) return null;
    const id = ev.id;
    if (id === 'escape') { if (this.full) { this.full = false; return { moved: true }; } return { navigate: true }; }
    if (id === 'f' && (m.detail || m.mode === 'keys')) { this.full = !this.full; return { moved: true }; }
    const bs = this.buttons();
    const step = (d) => { if (bs.length) this.choice = (this.choice + d + bs.length) % bs.length; return { moved: true }; };
    if (['left', 'h', 'up', 'k', 'S-tab'].includes(id)) return step(-1);
    if (['right', 'l', 'down', 'j', 'tab'].includes(id)) return step(1);
    if (m.mode === 'request' && m.kind === 'approval') {
      const k = id === 'enter' ? null : requestKey(m, id === 'y' ? 'y' : id === 'n' ? 'n' : id);
      if (k) return { answer: k };
      if (id === 'enter') { const b = bs[this.choice]; return b ? { answer: b.id } : null; }
      return null;
    }
    if (m.mode === 'request') {
      const q = this.question(); if (!q) return null;
      if (/^[1-9]$/.test(id)) {
        const o = q.options.find((x) => x.n === Number(id)); if (!o) return null;
        if (q.multiSelect) { if (this.ticks.has(o.n)) this.ticks.delete(o.n); else this.ticks.add(o.n); this.choice = o.n - 1; return { moved: true }; }
        return this.#pick(q, o.label);
      }
      if (id === 'space' && q.multiSelect) { const b = bs[this.choice]; if (b?.kind === 'option') { if (this.ticks.has(b.n)) this.ticks.delete(b.n); else this.ticks.add(b.n); } return { moved: true }; }
      if (id === 'enter') {
        const b = bs[this.choice];
        if (b?.kind === 'type') return { type: true, question: q.question };
        if (q.multiSelect) { const picked = q.options.filter((o) => this.ticks.has(o.n)).map((o) => o.label); if (!picked.length && b?.kind === 'option') picked.push(b.label); return picked.length ? this.#pick(q, picked) : null; }
        return b ? this.#pick(q, b.label) : null;
      }
      return null;
    }
    if (m.mode === 'keys') {
      // Enter presses the button under the cursor (an option's digit, or the key itself); a key the dialog takes presses it.
      if (id === 'enter') { const b = bs[this.choice]; return b ? { keys: b.key } : null; }
      const want = id === 'space' ? 'Space' : /^[1-9yn]$/.test(id) ? id : null;
      if (want && bs.some((b) => b.key === want)) return { keys: want };
      return null;
    }
    return null;
  }
  /** Answer the current question; the last one sends every answer (a request of several questions asks each in turn). */
  #pick(q, label) {
    this.answers[q.question] = label;
    if (this.qi + 1 < this.m.questions.length) { this.qi++; this.choice = 0; this.ticks = new Set(); return { moved: true, next: true }; }
    return { answer: { answers: { ...this.answers } } };
  }
  /** Typed text answers the question asked by "type an answer". */
  typed(text) { const q = this.question(); return q ? this.#pick(q, text) : null; }

  /**
   * The panel's rows at a width, at most maxH (the detail folds past DETAIL_ROWS, or fills the view when `full`).
   * hits: [{ y, x0, x1, button }] for the mouse.
   */
  rows(width, maxH, { now = Date.now(), ascii = false, session = null } = {}) {
    const m = this.m; const W = Math.max(20, width); const out = []; this.hits = [];
    if (!m) return out;
    const bar = ascii ? '|' : '┃';
    // One column of gutter, as the transcript and the composer have: the bar lines up with theirs.
    const line = (segs) => out.push([[` ${bar} `, 'waitBold'], ...segs]);
    const right = (left, rt) => { const lw = left.reduce((n, [t]) => n + strWidth(t), 3); const r = truncate(rt ?? '', Math.max(0, W - lw - 2)); return [...left, [' '.repeat(Math.max(1, W - lw - strWidth(r) - 1)), null], [r, 'dim']]; };
    const wrapped = (text, style, indent = '') => { for (const l of String(text ?? '').split('\n')) for (const w of wrap(sanitize(l), W - 4 - indent.length)) line([[indent, null], [w, style]]); };
    const age = ageWords(m.askedAt ?? session?.since, now);
    if (m.mode === 'request' && m.kind === 'approval') {
      line(right([[ascii ? '^ ' : '△ ', 'waitBold'], [oneLine(m.title), 'bold'], [m.tool ? ` · ${m.tool}` : '', 'dim']], age));
      if (m.summary) wrapped(m.summary, 'code');
      // The detail often starts with the summary (the whole command after its first line): not said twice.
      const detail = String(m.detail ?? '').split('\n');
      if (m.summary && detail[0]?.trim() === String(m.summary).trim()) detail.shift();
      if (detail.join('').trim()) {
        const all = []; for (const l of detail) for (const w of wrap(sanitize(l), W - 6)) all.push(w);
        const cap = this.full ? Math.max(3, maxH - 6) : DETAIL_ROWS;
        for (const w of all.slice(0, cap)) line([['  ', null], [w, 'dim']]);
        if (all.length > cap) line([['  ', null], [`… ${all.length - cap} more lines · f ${this.full ? 'fold' : 'full'}`, 'dim']]);
      }
      line([]);
      this.#buttonRow(line, W, 'y allow · n deny · ←/→ Enter', out.length);
    } else if (m.mode === 'request') {
      const q = this.question();
      const many = m.questions.length > 1 ? ` (${this.qi + 1}/${m.questions.length})` : '';
      line(right([['? ', 'waitBold'], [truncate(oneLine(q?.question ?? m.summary ?? m.title), Math.max(8, W - 22)), 'bold'], [many, 'dim']], age));
      if (q?.header) line([[q.header, 'dim']]);
      const bs = this.buttons();
      bs.forEach((b, i) => {
        const on = i === this.choice;
        const y = out.length;
        if (b.kind === 'type') line([[on ? (ascii ? '> ' : '▸ ') : '  ', 'accent'], ['or type an answer', on ? 'bold' : 'dim']]);
        else {
          const tick = q?.multiSelect ? (this.ticks.has(b.n) ? '[x] ' : '[ ] ') : '';
          line([[on ? (ascii ? '> ' : '▸ ') : '  ', 'accent'], [`${b.n} `, 'key'], [tick, 'accent'], [truncate(oneLine(b.label), Math.max(4, W - 12)), on ? 'bold' : null], ...(b.description && W > 50 ? [[`  ${truncate(oneLine(b.description), Math.max(0, W - 18 - strWidth(b.label)))}`, 'dim']] : [])]);
        }
        this.hits.push({ y, x0: 0, x1: W, button: i });
      });
      line([[q?.multiSelect ? '1-9 tick · Enter send' : `1-${Math.max(1, bs.length - 1)} pick · Enter on "type" answers in the prompt`, 'dim'], [' · Esc navigate', 'dim']]);
    } else if (m.mode === 'keys') {
      line(right([[ascii ? '^ ' : '△ ', 'waitBold'], [truncate(oneLine(m.question ?? 'A dialog is open'), Math.max(8, W - 22)), 'bold']], age || 'on screen'));
      for (const o of m.options ?? []) {
        const y = out.length;
        line([[o.selected ? (ascii ? '> ' : '❯ ') : '  ', 'accent'], [`${o.n} `, 'key'], [truncate(oneLine(o.label), W - 8), o.selected ? 'bold' : null]]);
        const bi = this.buttons().findIndex((b) => b.key === String(o.n)); if (bi >= 0) this.hits.push({ y, x0: 0, x1: W, button: bi });
      }
      line([]);
      const ks = this.buttons().filter((b) => !/^[1-9]$/.test(String(b.key)));
      const segs = []; let x = 3;
      for (const b of ks) { const t = ` ${b.key === 'Escape' ? 'Esc' : b.key} ${b.label === b.key || b.label === 'Esc' ? '' : b.label} `.replace(/\s+ $/, ' '); segs.push([t, 'button'], ['  ', null]); this.hits.push({ y: out.length, x0: x, x1: x + strWidth(t), button: this.buttons().indexOf(b) }); x += strWidth(t) + 2; }
      line([...segs, ['digits pick · from the screen', 'dim']]);
    } else if (m.mode === 'reply') {
      line([['? ', 'waitBold'], [truncate(oneLine(m.question ?? ''), W - 6), 'bold']]);
      line([['answer it in the prompt below', 'dim']]);
    } else if (m.mode === 'approval') {
      line([['△ ', 'waitBold'], [truncate(oneLine(m.question ?? ''), W - 6), 'bold']]);
      line([['a bot approval: answer it on the board or with drover approvals answer', 'dim']]);
    }
    return out.slice(0, Math.max(1, maxH));
  }
  #buttonRow(line, W, help, y) {
    const bs = this.buttons(); const segs = []; let x = 3;
    bs.forEach((b, i) => {
      const t = i === this.choice ? `[ ${b.label} ]` : `  ${b.label}  `;
      segs.push([t, i === this.choice ? 'buttonOn' : b.id === 'deny' ? 'err' : null], ['  ', null]);
      this.hits.push({ y, x0: x, x1: x + strWidth(t), button: i });
      x += strWidth(t) + 2;
    });
    const room = W - x - 1;
    line([...segs, [' '.repeat(Math.max(1, room - strWidth(help))), null], [room > strWidth(help) ? help : '', 'dim']]);
  }
  /** The mode bar's words for the state of a card. */
  static badge(m) { return m?.mode === 'request' || m?.mode === 'keys' ? 'REQUEST' : null; }
}

export { STATE_WORDS };
