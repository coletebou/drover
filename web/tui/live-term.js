// TERMINAL mode of Agents › Herd (views/herd.js): the agent's real tmux pane shown live and typed into directly, Herdr
// style, inside the frame's term tab. Every key goes to its terminal through agents.keys (agent-send.js keysToAgent:
// tmux.keys on an older daemon) as the owner's own keys (the terminal UI names no actor), which a dialog the owner's
// delegate holds takes like any of the owner's: the hold guards agents, not the owner. A refusal for any other reason
// is shown and never retried, and what was typed before it came back is dropped, not sent after it.
// Typed characters are batched, one call per pause in the typing, as one tmux key per character, so a typed word such as
// "Enter" or "Up" is typed and never pressed (tmux.keys has no -l); a named key (Enter, Up, C-c ...) goes in a call of
// its own, in order after the text before it; a paste goes as one bracketed paste (tmux.send, enter false, force: past
// a dialog, as typing it would). Every call names the agent it was typed for and is dropped when that agent has left
// the board. The pane is read every LIVE_MS while TERMINAL mode is on (tmux.captureMany with its colours, else
// agents.read) and not at all otherwise. PREFIX (Ctrl-\) then Esc or q leaves, a jumps to the real pane, Ctrl-\ again
// sends one to the pane. paneKey is pure; tests in test/tui-herd.test.js.
import { keysToAgent, pasteToAgent, readScreen, termTargetOf } from './agent-send.js';
import { stripKey } from './board.js';
import { parseAnsi } from '../ui/ansi.js';
import { lineSegs } from './views/wall.js';
import { block, ago } from './ui.js';
import { oneLine, truncate } from './width.js';

export const PREFIX = 'C-\\';
export const PREFIX_LABEL = 'C-\\';
/** How often the pane is read while TERMINAL mode is on (4 a second), and how long typing pauses before a batch goes. */
export const LIVE_MS = 250;
export const BATCH_MS = 25;
const REFUSAL_MS = 10_000;

// Key events (keys.js ids) as tmux key names.
const NAMED = { enter: 'Enter', escape: 'Escape', tab: 'Tab', 'S-tab': 'BTab', backspace: 'BSpace', 'M-backspace': 'M-BSpace', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pgup: 'PPage', pgdn: 'NPage', delete: 'DC', insert: 'IC', 'S-up': 'S-Up', 'S-down': 'S-Down', 'S-left': 'S-Left', 'S-right': 'S-Right', 'C-up': 'C-Up', 'C-down': 'C-Down', 'C-left': 'C-Left', 'C-right': 'C-Right', 'M-enter': 'M-Enter', 'S-enter': 'S-Enter', 'C-space': 'C-Space' };
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = `F${i}`;

/**
 * What a key event sends to the pane: { text } one literal character, { key } a tmux key name, { paste } a paste, or
 * null (nothing: a mouse report, a key tmux has no name for).
 */
export function paneKey(ev) {
  if (!ev || ev.name === 'mouse') return null;
  if (ev.id === 'paste') return ev.text ? { paste: ev.text } : null;
  if (NAMED[ev.id]) return { key: NAMED[ev.id] };
  if (ev.id === 'space' || (ev.ch === ' ' && !ev.ctrl && !ev.alt)) return { text: ' ' };
  if (ev.ctrl && !ev.alt && /^([a-z\\\]^_])$/.test(ev.name ?? '')) return { key: `C-${ev.name}` };
  if (ev.alt && ev.ch && !ev.ctrl) return { key: `M-${ev.ch}` };
  if (ev.ch && !ev.ctrl && !ev.alt) return { text: ev.ch };
  return null;
}

/** Literal text as tmux key names: one key per character (a space is Space), so no word in it is read as a key name. */
export const literalKeys = (t) => [...String(t ?? '')].map((c) => (c === ' ' ? 'Space' : c));

const blank = (runs) => !(runs ?? []).some((r) => (r.bg && r.bg !== 'default') || /\S/.test(r.text ?? ''));

export class LiveTerm {
  constructor(app) {
    this.app = app; this.active = false; this.sk = null; this.last = null;
    this.buf = ''; this.prefix = false; this.refusal = null; this.gen = 0; this.chain = Promise.resolve();
    this.lines = null; this.error = null; this.at = 0; this.busy = false; this.many = null; this.reads = 0; this.h = 20;
  }
  #strip(key) { return this.app.board.strips.find((x) => stripKey(x) === key) ?? null; }
  /** TERMINAL mode on, on this agent: its pane is read at once and then every LIVE_MS. */
  start(s) {
    this.stop({ flush: false });
    this.active = true; this.sk = stripKey(s); this.last = s; this.lines = null; this.error = null; this.refusal = null; this.prefix = false;
    this.#poll(0);
  }
  /** TERMINAL mode off: no more reads. flush: what was typed just before goes to the agent it was typed for (else dropped). */
  stop({ flush = true } = {}) {
    if (flush) this.flush(); else { this.buf = ''; clearTimeout(this.flushTimer); }
    clearTimeout(this.pollTimer); this.pollTimer = null;
    this.active = false; this.prefix = false;
  }

  // ------------------------------------------------------------ keys
  /**
   * One key in TERMINAL mode. Returns what the frame does next: 'leave', 'jump', 'prefix' (waiting for the key after
   * the prefix), 'cancel' (a key the prefix does not take: nothing sent) or 'sent' (queued for the pane, or nothing to send).
   */
  key(ev) {
    if (this.prefix) {
      this.prefix = false;
      if (ev.id === 'escape' || ev.id === 'q') return 'leave';
      if (ev.id === 'a') return 'jump';
      if (ev.id === PREFIX) { this.#named('C-\\'); return 'sent'; }
      return 'cancel';
    }
    if (ev.id === PREFIX) { this.prefix = true; return 'prefix'; }
    const k = paneKey(ev);
    if (!k) return 'sent';
    if (k.text != null) {
      this.buf += k.text;
      clearTimeout(this.flushTimer); this.flushTimer = setTimeout(() => this.flush(), BATCH_MS); this.flushTimer.unref?.();
    } else if (k.key) this.#named(k.key);
    else if (k.paste != null) { this.flush(); this.#queue({ paste: k.paste }); }
    return 'sent';
  }
  #named(name) { this.flush(); this.#queue({ keys: [name] }); }
  /** The characters typed so far, as one call. */
  flush() {
    clearTimeout(this.flushTimer);
    const t = this.buf; this.buf = '';
    if (t) this.#queue({ keys: literalKeys(t) });
  }
  /** One call after the one before it, for the agent it was typed for; dropped after a refusal or once that agent left the board. */
  #queue(job) {
    const key = this.sk; const gen = this.gen;
    this.chain = this.chain.then(async () => {
      if (gen !== this.gen) return;
      const s = this.#strip(key);
      if (!s) return;
      let r;
      try { r = job.paste != null ? await pasteToAgent(this.app, s, job.paste) : await keysToAgent(this.app, s, job.keys); }
      catch (e) { this.#refuse(e.message ?? String(e), key); return; }
      if (r?.refused || r?.ok === false) { this.#refuse(r.reason ?? r.error ?? 'refused', key); return; }
      if (this.active && this.sk === key && !this.busy) { clearTimeout(this.pollTimer); this.#poll(40); }
    });
    return this.chain;
  }
  #refuse(why, key) {
    this.gen++;
    this.buf = ''; clearTimeout(this.flushTimer);
    if (key === this.sk) this.refusal = { text: oneLine(why), at: Date.now() };
    this.app.invalidate();
  }
  /** The last refusal, while it is recent: the footer shows it. */
  refused() { return this.refusal && Date.now() - this.refusal.at < REFUSAL_MS ? this.refusal.text : null; }

  // ------------------------------------------------------------ reading the pane
  #poll(ms) {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(async () => {
      if (!this.active) return;
      await this.read();
      if (this.active) this.#poll(LIVE_MS);
    }, ms);
    this.pollTimer.unref?.();
  }
  async read() {
    const s = this.#strip(this.sk) ?? this.last;
    if (!s || this.busy) return;
    this.busy = true; this.last = s;
    const lines = Math.max(10, Math.min(400, this.h));
    const host = s.host && s.host !== 'local' ? { host: s.host } : {};
    try {
      let text = null;
      const target = termTargetOf(s);
      if (this.many !== false && target) {
        try {
          const r = await this.app.client.call('tmux.captureMany', { targets: [target], lines, escapes: true, ...host });
          this.many = true;
          const c = r?.captures?.[0];
          if (!c || c.ok === false) throw new Error(c?.error ?? 'the pane was not captured');
          text = c.text ?? '';
        } catch (e) { if (!e?.unknownOp) throw e; this.many = false; }
      }
      if (text === null) text = (await readScreen(this.app, s, lines))?.text ?? '';
      const parsed = parseAnsi(text, { maxLines: 400, maxCols: 600 });
      while (parsed.length > 1 && blank(parsed.at(-1))) parsed.pop();
      this.lines = parsed; this.error = null; this.at = Date.now(); this.reads++;
    } catch (e) { this.error = e.message ?? String(e); }
    finally { this.busy = false; }
    this.app.invalidate();
  }

  // ------------------------------------------------------------ drawing
  /** The pane as h rows of width columns: a status row, then its bottom h - 1 lines as they are, colours kept. */
  render(width, h, { glyph = ['●', 'accent'] } = {}) {
    this.h = Math.max(1, h - 1);
    const s = this.last;
    const target = s ? termTargetOf(s) : null;
    const head = [[' ', null], glyph, [' live', 'accent'], [` · ${target ?? 'its terminal'} · every key goes to it · ${PREFIX_LABEL} then Esc leaves`, 'dim']];
    if (this.error) head.push([`  last read ${ago(this.at) || 'never'}: ${truncate(this.error, 60)}`, 'err']);
    if (!this.lines) return block([head, [[this.error ? '' : ' reading its terminal…', 'dim']]], h);
    const view = this.lines.slice(-this.h).map((runs) => [[' ', null], ...lineSegs(runs, Math.max(1, width - 1))]);
    return block([head, ...view], h);
  }
}
