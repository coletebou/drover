// Local tmux adapter: list, capture, send (with the dialog guard ported from
// pw), new window/session. Targets are validated before use.
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { run, tryRun } from './proc.js';

// Field separator for -F output, printable on purpose: tmux 3.4 escapes control characters in format output, so
// the old U+001F separator arrived as the four characters "\037", no line split, and every window lost its fields
// (seen 2026-10-18); tmux 3.8 prints them raw. No proper prefix of "<|>" is also a suffix, so a split can only
// shift on a value that holds the whole sequence, and names, commands and paths don't.
export const SEP = '<|>';
const TARGET_RE = /^=?[A-Za-z0-9_.@%:$+-]{1,120}$/;
const NAME_RE = /^[A-Za-z0-9_.-]{1,60}$/;

export function assertTarget(t) {
  if (typeof t !== 'string' || !TARGET_RE.test(t)) throw new Error(`bad tmux target ${JSON.stringify(t)}`);
  return t;
}
export function assertName(n) {
  if (typeof n !== 'string' || !NAME_RE.test(n)) throw new Error(`bad tmux name ${JSON.stringify(n)}`);
  return n;
}

/**
 * One argument for the tmux command line, passed through literally. tmux reads its own argv as a command
 * sequence: an argument that ends in ";" ends the command and the next argument starts a new tmux command
 * (tmux 3.7c, 2026-10-15: `new-window prog 'x;' rename-session hijacked` renamed the session, and 'abc;'
 * reached prog as "abc"). A trailing "\;" is tmux's literal ";", so only a final ";" is escaped: semicolons
 * inside an argument, braces, #{formats}, ~ and $VARS pass through unchanged (the program gets the exact
 * string, checked in test/launch-effort.test.js against a real tmux server).
 */
export function tmuxArg(s) {
  return typeof s === 'string' && s.endsWith(';') ? `${s.slice(0, -1)}\\;` : s;
}

export async function serverUp() {
  const r = await tryRun('tmux', ['list-sessions']);
  return r.code === 0;
}

/** All windows across all sessions, with the active pane's pid/cmd/path and optional @ai_state/@ai_gist summaries. */
export async function listWindows() {
  if (!(await serverUp())) return [];
  const fmt = ['#{session_name}', '#{window_index}', '#{window_id}', '#{window_name}', '#{window_active}', '#{window_panes}', '#{pane_id}', '#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}', '#{window_activity}', '#{session_attached}', '#{@ai_state}', '#{@drover_state}', '#{@ai_gist}'].join(SEP);
  const { stdout } = await run('tmux', ['list-windows', '-a', '-F', fmt]);
  return stdout.split('\n').filter(Boolean).map((line) => {
    const parts = line.split(SEP);
    const [session, index, windowId, name, active, panes, paneId, panePid, cmd, cwd, activity, attached, aiStateRaw, droverStateRaw] = parts;
    const aiState = (aiStateRaw ?? '').trim();
    // What the agent in this window last reported through its hooks (integrations/claude-code/drover-hooks).
    const droverState = (droverStateRaw ?? '').trim();
    const aiGist = parts.slice(14).join(SEP).trim();
    return {
      target: `${session}:${index}`, session, index: Number(index), windowId, name,
      active: active === '1', panes: Number(panes), paneId, panePid: Number(panePid), cmd, cwd,
      activityTs: Number(activity) * 1000 || null, sessionAttached: attached !== '0',
      ...(aiGist ? { aiGist } : {}),
      ...(aiState ? { aiState } : {}),
      ...(droverState ? { droverState } : {}),
    };
  });
}

/** Every pane's tty and its window ("session:@id"), for an agent that records the terminal it runs in (a Hermes REPL). */
export async function paneTtys() {
  if (!(await serverUp())) return [];
  const { stdout } = await run('tmux', ['list-panes', '-a', '-F', ['#{pane_tty}', '#{session_name}:#{window_id}', '#{pane_id}'].join(SEP)]);
  return stdout.split('\n').filter(Boolean).map((l) => { const [tty, window, paneId] = l.split(SEP); return { tty, window, paneId }; });
}

export async function listPanes(target) {
  assertTarget(target);
  const fmt = ['#{pane_id}', '#{pane_index}', '#{pane_pid}', '#{pane_current_command}', '#{pane_current_path}', '#{pane_active}', '#{pane_width}', '#{pane_height}'].join(SEP);
  const { stdout } = await run('tmux', ['list-panes', '-t', target, '-F', fmt]);
  return stdout.split('\n').filter(Boolean).map((l) => {
    const [paneId, index, pid, cmd, cwd, active, w, h] = l.split(SEP);
    return { paneId, index: Number(index), pid: Number(pid), cmd, cwd, active: active === '1', width: Number(w), height: Number(h) };
  });
}

/** escapes: keep the colour and attribute escapes (-e), for telling typed text from a faint suggestion (typedInput). */
export async function capture(target, { lines = 200, join = true, escapes = false } = {}) {
  assertTarget(target);
  const n = Math.max(1, Math.min(5000, Number(lines) || 200));
  const argv = ['capture-pane', '-p', '-t', target, '-S', `-${n}`];
  if (join) argv.splice(2, 0, '-J');
  if (escapes) argv.splice(2, 0, '-e');
  const { stdout } = await run('tmux', argv);
  return stdout.trimEnd();
}

/** captureMany takes at most this many targets in one call (a Wall of 6x5 tiles on two hosts fits). */
export const CAPTURE_MANY_MAX = 64;
const CAPTURE_MANY_PARALLEL = 16;

/**
 * Several panes at once, for the Wall: one capture per target, at most CAPTURE_MANY_PARALLEL tmux calls at a time,
 * in the order given. Each target is validated on its own, so one bad or gone target is an { ok: false, error } row,
 * never a failed call. With escapes the text keeps its SGR colours; the screen classification and hash are read from
 * the text with them stripped, so hash is the one tmux.answer's expect compares (screenHash of a plain capture).
 * @returns {Promise<Array<{ target, ok, text?, error?, hash?, screen? }>>}
 */
export async function captureMany(targets, { lines = 60, escapes = true } = {}) {
  if (!Array.isArray(targets)) throw new Error('targets must be an array of tmux targets');
  if (targets.length > CAPTURE_MANY_MAX) throw new Error(`at most ${CAPTURE_MANY_MAX} targets per call (got ${targets.length})`);
  const n = Math.max(1, Math.min(5000, Number(lines) || 60));
  const out = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++, target = targets[i];
      try {
        assertTarget(target);
        const text = await capture(target, { lines: n, escapes });
        const plain = escapes ? stripAnsi(text) : text;
        out[i] = { target, ok: true, text, hash: screenHash(plain), screen: classifyScreen(plain) };
      } catch (e) { out[i] = { target: typeof target === 'string' ? target : String(target), ok: false, error: String(e?.message ?? e).slice(0, 300) }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CAPTURE_MANY_PARALLEL, targets.length) }, worker));
  return out;
}

// ---- a pane docked beside the transcript
// Claude Code's fullscreen layout can dock a pane on the right of the transcript (a mod's panel). Every row it stands
// on is then "<transcript> │ <pane>", the │ in one column from the top of the screen down to the prompt, or to the last
// row while a dialog is up. Read whole, such a row puts the pane's words behind the transcript's: a dialog's question
// gains them, an option line grows past what an option may hold and is lost, a pane line that starts with a digit
// reads as an option, and the hash moves whenever the pane redraws (seen 2026-12-01: "Do you want to proceed?  ◈ renew
// the token …" with no options). So every reader of a screen reads it without the pane.
const SIDE_RULE = '│';
const SIDE_MIN_ROWS = 12;    // a docked pane stands on most of the screen; a table's border on a few rows is not one
const SIDE_MIN_WIDTH = 16;   // columns the pane holds, right of its rule
const SIDE_DRIFT = 8;        // a wide or zero-width character on a row moves the rule a column or two in the text

/**
 * A screen without the pane docked on its right: each row the pane stands on is cut at the pane's rule. A screen with
 * no such pane comes back as it is. Only rows that hold the rule are cut, so a misread (a tall table whose border
 * stands in one column) costs those rows the cells right of that border and nothing else. Linear in the text.
 */
export function withoutSidePane(text) {
  const s = String(text ?? '');
  if (!s.includes(SIDE_RULE)) return s;
  const lines = s.split('\n');
  if (lines.length < SIDE_MIN_ROWS) return s;
  let width = 0;
  for (const l of lines) if (l.length > width) width = l.length;
  // The pane takes the right of the screen (45% of it at most), and holds some columns of its own.
  const from = Math.ceil(width / 2), to = width - 1 - SIDE_MIN_WIDTH;
  if (to < from) return s;
  // The column the rule stands in on the most rows, and how long those rows are.
  const rows = new Map();
  for (const l of lines) for (let i = l.indexOf(SIDE_RULE, from); i >= 0 && i <= to; i = l.indexOf(SIDE_RULE, i + 1)) rows.set(i, (rows.get(i) ?? 0) + 1);
  let col = -1, most = 0;
  for (const [i, n] of rows) if (n > most) { col = i; most = n; }
  if (most < SIDE_MIN_ROWS / 2) return s;
  const lengths = new Map();
  for (const l of lines) if (l[col] === SIDE_RULE) lengths.set(l.length, (lengths.get(l.length) ?? 0) + 1);
  let full = 0, fullRows = 0;
  for (const [len, n] of lengths) if (n > fullRows) { full = len; fullRows = n; }
  // Where the rule is on each row: at that column; as far from the row's end as on the other rows (wide characters
  // left of it, a full-width row from capture-pane -J); or the nearest one within a few columns. -1: not on this row.
  const at = lines.map((l) => {
    if (l[col] === SIDE_RULE) return col;
    const fromEnd = l.length - (full - col);
    if (fromEnd >= 0 && l[fromEnd] === SIDE_RULE) return fromEnd;
    let best = -1;
    for (let i = l.indexOf(SIDE_RULE, Math.max(0, col - SIDE_DRIFT)); i >= 0 && i <= col + SIDE_DRIFT; i = l.indexOf(SIDE_RULE, i + 1)) if (best < 0 || Math.abs(i - col) < Math.abs(best - col)) best = i;
    return best;
  });
  // A pane stands on a run of rows; a rule in that column on a row here and there is something else.
  let longest = 0;
  for (let i = 0, run = 0; i < at.length; i++) { run = at[i] >= 0 ? run + 1 : 0; if (run > longest) longest = run; }
  if (longest < SIDE_MIN_ROWS) return s;
  return lines.map((l, i) => (at[i] >= 0 ? l.slice(0, at[i]) : l)).join('\n');
}

/**
 * Dialog/selector/permission-prompt detection (ported from pw status).
 * A dialog needs a structural marker (a numbered/arrowed option list or a y/n
 * prompt), not just the words "yes"/"no" in prose: an idle Claude recap that
 * says "yes, the tests pass" is not a dialog (false positives seen 2026-10-11).
 */
// Blanks after the marker are matched only when a marker is there: two blank runs around an optional one tried every
// way of splitting a blank run between them (1,000 blank lines took 0.6 s, 5,000 took 41 s). And the leading blanks stay
// on their line (no \n, \r, U+2028 or U+2029): each of those starts a line for /m, and a scan from each across the rest
// of a run of them was quadratic. An option after blank lines still matches from its own line.
const OPTION_LIST = /^[^\S\n\r\u2028\u2029]*(?:[❯>›]\s*)?\d\.\s+\S/m;             // "❯ 1. Yes" / "  2. No"
const DIALOG_PATTERNS = [
  /Do you want to (proceed|allow|run|make this edit|create|continue)/i,
  /Run a dynamic workflow\?/i,
  /Allow .{1,80} to (run|read|write|edit)/i,
  /\(y\/n\)/i, /\[Y\/n\]/, /\[y\/N\]/,
  /Enter to confirm/i,
  /Select an option/i,
  /Press Enter to continue/i,
  /Would you like to/i,
  // AskUserQuestion with several questions ends on a review screen: "Review your answers", then 1. Submit answers.
  /Ready to submit your answers\?/i,
  /Review your answers/i,
];
// Dialogs whose options are not numbered (a ❯ marks the highlighted one), known by their own words and the footer
// that names their keys. Claude Code 2.1.353 asks this one when a session starts whose CLAUDE.md imports files from
// outside its folder ("❯ No, disable external imports", "Yes, allow external imports", "enter to confirm · esc to
// disable"): Enter takes the highlighted option, Escape disables the imports. A bare "❯ text" is also the input box
// holding typed text, so such options alone never make a dialog.
const UNNUMBERED_DIALOGS = [/Allow external CLAUDE\.md file imports\?/i];
const unnumberedDialog = (tail) => UNNUMBERED_DIALOGS.some((re) => re.test(tail)) && /Enter to confirm/i.test(tail);
// Claude Code's footer under its prompt: the shortcuts hint, or the permission mode it is in (auto mode included).
const CLAUDE_IDLE = /\? for shortcuts|bypass permissions on|accept edits on|plan mode on|auto mode on/i;

// What a working or waiting-for-input agent shows at the bottom: Claude's footer, its spinner, an empty prompt.
// Claude Code 2.1.3xx draws its input as a bare ❯ between two rules; older ones as a │ > │ box.
const LIVE_PROMPT = (l) => CLAUDE_IDLE.test(l) || /esc to interrupt/i.test(l) || /^[›>❯]\s*$/.test(l.trim()) || /^│\s*[>❯]\s/.test(l.trim());
// Antigravity CLI (agy 1.5.22) lists a command it is still running under the prompt as "● [HH:MM:SS] <what> running"
// (a spinner glyph while it thinks); its idle prompt is a bare ">", which LIVE_PROMPT already reads as idle.
const AGY_TASK_LINE = /^\s*[●•⏺◐◓◑◒]\s*\[\d{1,2}:\d{2}:\d{2}\]/;
// An option line as OPTION_LIST reads it, blanks after the marker only with a marker: a long blank line took 6.5 s.
const DIALOG_LINE = (l) => DIALOG_PATTERNS.some((re) => re.test(l)) || /^\s*(?:[❯>›]\s*)?\d\.\s+\S/.test(l) || /Esc to cancel|Enter to (select|confirm)/i.test(l);

export function classifyScreen(text) {
  const all = withoutSidePane(text).split('\n').slice(-40);
  // The screen is what is lowest: a prompt or spinner below the last dialog line means the dialog was answered and
  // is only scrollback above the live screen (an agent that clears and redraws leaves it there), so judge what is under it.
  let lastDialog = -1, lastLive = -1;
  all.forEach((l, i) => { if (DIALOG_LINE(l)) lastDialog = i; if (LIVE_PROMPT(l)) lastLive = i; });
  const tail = (lastDialog >= 0 && lastLive > lastDialog ? all.slice(lastDialog + 1) : all).join('\n');
  const yn = /\(y\/n\)|\[Y\/n\]|\[y\/N\]/i.test(tail);
  const question = DIALOG_PATTERNS.some((re) => re.test(tail));
  const options = OPTION_LIST.test(tail) && /❯|Esc to cancel|Enter to (select|confirm)/i.test(tail);
  if (yn || (question && options) || (options && /Esc to cancel/i.test(tail)) || unnumberedDialog(tail)) return { state: 'dialog', reason: 'a selector or permission prompt is on screen' };
  if (/esc to interrupt/i.test(tail)) return { state: 'busy', reason: 'agent is working (esc to interrupt visible)' };
  // An Antigravity background command still running sits under its prompt even when the turn itself is idle.
  if (tail.split('\n').some((l) => AGY_TASK_LINE.test(l) && /\brunning\b/i.test(l))) return { state: 'busy', reason: 'an Antigravity background task is still running' };
  if (CLAUDE_IDLE.test(tail)) return { state: 'idle', reason: 'claude prompt footer visible' };
  // The empty input line: › or > (Codex, shells), or Claude Code 2.1.3xx's ❯ between rules with a status line under it.
  // Its leading blanks stay on their line, as OPTION_LIST's do: across a run of \r or U+2028 it was quadratic.
  if (/^[^\S\n\r\u2028\u2029]*[›>❯]\s*$/m.test(tail.split('\n').slice(-5).join('\n'))) return { state: 'idle', reason: 'empty prompt line' };
  return { state: 'unknown', reason: 'could not classify' };
}

/**
 * Claude Code's "Held message from another session" dialog (2.1.296): a peer
 * message the session will not deliver until a human approves it. Returns
 * { from } when the dialog is on screen, else null.
 */
export function heldMessage(text) {
  const all = withoutSidePane(text).split('\n').slice(-40);
  // As classifyScreen: a live prompt below the last held-message line means it was delivered or dropped already.
  let lastHeld = -1, lastLive = -1;
  all.forEach((l, i) => { if (/Held message from another session|Another Claude session sent a message/i.test(l)) lastHeld = i; if (LIVE_PROMPT(l)) lastLive = i; });
  if (lastHeld < 0 || lastLive > lastHeld) return null;
  const tail = all.join('\n');
  const m = tail.match(/sent a message: from ([^\n[(]{1,120})/i);
  return { from: m ? m[1].trim() : null };
}

/**
 * The question and options of an on-screen dialog, for an alert body and the
 * PiP board: the last line that reads like a question, then the numbered options.
 */
const OPTION_LINE = /^\s*(?:[❯>›]\s*)?\d\.\s+\S/;
/** A line that only names keys: "enter to confirm · esc to cancel", "Enter to select · ↑/↓ to navigate · Esc to cancel". */
const isKeyHint = (l) => String(l).split(/[·•|]/).every((part) => /^(?:enter|return|esc(?:ape)?|tab|space|shift\+tab|ctrl\+\w|↑\/↓|[←→↑↓]+)\s+to\s+[a-z ]+$/i.test(part.trim()));
export function dialogSummary(text) {
  const { tail, qi } = dialogLines(text);
  const question = qi >= 0 ? tail[qi].trim().slice(0, 300) : null;
  const options = [];
  for (const l of tail.slice(qi + 1)) {
    const m = l.match(/^\s*(?:[❯>›]\s*)?(\d)\.\s+(.{1,120})$/);
    if (!m) continue;
    // A number that comes round again is the dialog drawn again (scrollback holds the earlier drawing): keep the latest.
    if (options.some((o) => o.n === Number(m[1]))) options.length = 0;
    options.push({ n: Number(m[1]), label: m[2].trim(), selected: /❯|›/.test(l.slice(0, l.indexOf(m[1]))) });
  }
  return { question, options };
}

/**
 * A screen's lines that say something, box sides removed, and where the dialog's question is: { lines, tail, qi } with
 * tail the last 30 lines and qi the question's index in tail (-1: none). The question is the lowest line that asks:
 * not an option ("2. Ask me later?") and not the footer that only names keys ("enter to confirm · esc to cancel"),
 * which sits under the options. A screen with nothing else (a bare "Press Enter to continue", or only that footer)
 * keeps what it has.
 */
function dialogLines(text) {
  const lines = withoutSidePane(text).split('\n').map((l) => l.replace(/[│╭╮╰╯]/g, '').trimEnd()).filter((l) => l.trim());
  const tail = lines.slice(-30);
  const asks = (l) => DIALOG_PATTERNS.some((re) => re.test(l)) || /\?\s*$/.test(l);
  let qi = -1;
  for (let i = tail.length - 1; i >= 0; i--) if (asks(tail[i]) && !OPTION_LINE.test(tail[i]) && !isKeyHint(tail[i])) { qi = i; break; }
  // Nothing asks in so many words: the line the options stand under is the question.
  if (qi < 0) { const first = tail.findIndex((l) => OPTION_LINE.test(l)); if (first > 0) qi = first - 1; }
  if (qi < 0) for (let i = tail.length - 1; i >= 0; i--) if (asks(tail[i])) { qi = i; break; }
  return { lines, tail, qi };
}

// A line of the conversation above a dialog: Claude's bullets, a tool's result, a spinner, a past prompt.
const TRANSCRIPT_LINE = /^\s*(?:[⏺●⎿✻✳✶✢✽·]|❯ \S)/u;

/**
 * The dialog a screen shows, as an answer typed into it must check (core/api.js answerRequest): { question, options,
 * body, text }, or null when no dialog is on screen. body is the dialog's own lines above its question (what it is
 * about: the tool, the command, the file, its description), text every line of it from its top down: never the
 * conversation above it, which also echoes the call ("⏺ Bash(npm test)") and may echo other dialogs' calls. Its top
 * is the rule Claude Code draws over a dialog (or the top of the box older versions drew); with neither, the lines
 * above the question up to the conversation.
 */
export function dialogRegion(text) {
  return classifyScreen(text).state === 'dialog' ? regionOf(text) : null;
}
/** dialogRegion on a screen already known to show a dialog (core/delegate-items.js sig): the region, whatever its words. */
export function regionOf(text) {
  const { lines, tail, qi } = dialogLines(text);
  if (qi < 0) return null;
  const q = lines.length - tail.length + qi;   // the question, in lines
  let top = q;
  const up = () => { while (top > 0 && !RULE_LINE(lines[top - 1]) && !TRANSCRIPT_LINE.test(lines[top - 1])) top--; };
  up();
  // A plan approval (Claude Code 2.1.353) draws a rule of its own between its plan, closed by a dashed rule, and its
  // question: the dialog goes on above that rule, up to "Ready to code?" under the rule on top.
  while (top > 1 && RULE_LINE(lines[top - 1]) && DASHED_LINE(lines[top - 2])) { top--; up(); }
  const { question, options } = dialogSummary(text);
  return { question, options, body: lines.slice(top, q), text: lines.slice(top) };
}

// ---- what sits in an agent's input box, not yet submitted
// Claude Code 2.1.3xx draws its input between two full-width rules at the bottom, under them only its footer (status
// line, mode line); older versions in a ╭─╮ │ > │ ╰─╯ box. A past prompt in the scrollback is drawn as "❯ text" too, so
// only the box at the very bottom counts. Codex's › prompt has no frame to tell it from its scrollback: not read.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export const stripAnsi = (s) => String(s ?? '').replace(ANSI_RE, '');
const RULE_LINE = (l) => { const t = l.trim(); if (t.length < 8 || !t.startsWith('───')) return false; return (t.match(/─/g) ?? []).length >= t.length * 0.6; };
/** The dashed rule Claude Code 2.1.3xx draws round what a dialog is about (a command, a diff, a plan). */
export const DASHED_LINE = (l) => /^\s*╌{8,}\s*$/.test(l);
const BOX_TOP = (l) => /^\s*╭─{3,}.*╮\s*$/.test(l), BOX_BOTTOM = (l) => /^\s*╰─{3,}.*╯\s*$/.test(l);
const FOOTER_MAX = 6;   // lines under the box: Claude Code's status line (one to four lines) and its mode line

/**
 * The input box at the bottom of a plain screen: { text, lines } (lines: the box's line indexes in the last 40 lines
 * of text, the first one holding the prompt glyph), text '' when the box is empty; null when there is no box.
 */
export function inputBox(text) {
  const all = withoutSidePane(text).split('\n').slice(-40);
  const rules = [];
  all.forEach((l, i) => { if (RULE_LINE(l)) rules.push(i); });
  if (rules.length >= 2) {
    const r2 = rules.at(-1), r1 = rules.at(-2);
    if (all.length - 1 - r2 <= FOOTER_MAX && r2 - r1 >= 2 && r2 - r1 <= 31) {
      const m = all[r1 + 1].match(/^\s*❯\s?(.*)$/);
      if (m) {
        const lines = [];
        for (let i = r1 + 1; i < r2; i++) lines.push(i);
        return { text: [m[1], ...all.slice(r1 + 2, r2)].map((l) => l.trim()).join('\n').trim(), lines };
      }
    }
  }
  let bottom = -1;
  for (let i = all.length - 1; i >= Math.max(0, all.length - 1 - FOOTER_MAX); i--) if (BOX_BOTTOM(all[i])) { bottom = i; break; }
  if (bottom > 0) {
    let top = -1;
    for (let i = bottom - 1; i >= Math.max(0, bottom - 31); i--) if (BOX_TOP(all[i])) { top = i; break; }
    const m = top >= 0 ? all[top + 1]?.match(/^\s*│\s*>\s?(.*?)\s*│?\s*$/) : null;
    if (m && bottom - top >= 2) {
      const lines = [];
      for (let i = top + 1; i < bottom; i++) lines.push(i);
      const rest = all.slice(top + 2, bottom).map((l) => l.replace(/^\s*│/, '').replace(/│\s*$/, ''));
      return { text: [m[1], ...rest].map((l) => l.trim()).join('\n').trim(), lines };
    }
  }
  return null;
}

// Faint text: SGR 2, or a grey foreground (bright black, the 256-colour grey ramp's middle, an RGB grey). That is how a
// suggestion or a placeholder is drawn in the box (Claude Code's predicted next prompt); what was typed is not faint.
const GREY_256 = (n) => n === 8 || (n >= 236 && n <= 250);
function sgr(state, params) {
  const p = params === '' ? [0] : params.split(/[;:]/).map((x) => (x === '' ? 0 : Number(x)));
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === 0) { state.dim = false; state.grey = false; state.inverse = false; }
    else if (c === 2) state.dim = true;
    else if (c === 22) state.dim = false;
    else if (c === 7) state.inverse = true;
    else if (c === 27) state.inverse = false;
    else if (c === 39 || (c >= 30 && c <= 37) || (c >= 91 && c <= 97)) state.grey = false;
    else if (c === 90) state.grey = true;
    else if (c === 38 && p[i + 1] === 5) { state.grey = GREY_256(p[i + 2]); i += 2; }
    else if (c === 38 && p[i + 1] === 2) { const [r, g, b] = p.slice(i + 2, i + 5); const avg = (r + g + b) / 3; state.grey = Math.max(r, g, b) - Math.min(r, g, b) <= 16 && avg >= 70 && avg <= 190; i += 4; }
    else if (c === 48 && (p[i + 1] === 5 || p[i + 1] === 2)) i += p[i + 1] === 5 ? 2 : 4;   // a background says nothing
  }
}
/** Whether a raw (escape-coded) line shows a visible character in plain, not faint, text; skip: the prompt glyph's line. */
function hasPlainText(raw, { afterGlyph = false } = {}) {
  const state = { dim: false, grey: false, inverse: false };
  let seenGlyph = !afterGlyph;
  const re = /\x1b\[([0-9;:?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|([\s\S])/g;
  let m;
  while ((m = re.exec(raw))) {
    if (m[2] === 'm') { sgr(state, m[1]); continue; }
    if (m[3] === undefined) continue;
    const ch = m[3];
    if (!seenGlyph) { if (ch === '❯' || ch === '>') seenGlyph = true; continue; }
    if (/\s|│/.test(ch)) continue;
    if (!state.dim && !state.grey && !state.inverse) return true;
  }
  return false;
}

/**
 * What was typed into an agent's input box and not submitted, from a capture with escapes (capture-pane -e): { text }
 * or null when the box is empty, holds only a faint suggestion or placeholder, or there is no box.
 */
export function typedInput(raw) {
  const rawLines = String(raw ?? '').split('\n').slice(-40);
  const box = inputBox(rawLines.map(stripAnsi).join('\n'));
  if (!box?.text) return null;
  const typed = box.lines.some((i, k) => hasPlainText(rawLines[i] ?? '', { afterGlyph: k === 0 }));
  return typed ? { text: box.text.length > 300 ? box.text.slice(0, 299) + '…' : box.text } : null;
}

/** A short fingerprint of the bottom of a screen, so an answer is only sent to the dialog the human saw. */
export function screenHash(text) {
  const lines = withoutSidePane(text).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-20);
  // Only mask timers in Claude's status lines. Numbers in commands, prompts and options are part of the dialog.
  const stable = lines.map((line) => line
    .replace(/^(\s*(?:⚠\uFE0F? )?(?:Claude Code )?will automatically block this request in )(?:\d+:\d{2}|about \d+ (?:minutes?|seconds?))(?=(?:, to avoid holding up an unattended session)?[.!]?$)/i, '$1<timer>')
    .replace(/^(\s*)[✢✳✶✻✽·]( [^()\n]+… \()(?:(?:\d+h )?\d+m )?\d+s(?=\s*(?:·|\)))/u, '$1✻$2<timer>'));
  return createHash('sha1').update(stable.join('\n')).digest('hex').slice(0, 16);
}

// Space ticks an option of a multi-select AskUserQuestion (Enter then submits).
const ANSWER_KEYS = new Set(['Enter', 'Escape', 'Up', 'Down', 'Tab', 'Space', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
const YN_PROMPT = /\(y\/n\)|\[Y\/n\]|\[y\/N\]/i;
const KEY_SHORTCUT = { y: /\(y\)/i, n: /\(n\)/i };   // "1. Yes, proceed (y)"

/**
 * y/n only reach prompts that take them: a "(y/n)"-style prompt, or a dialog
 * that shows the letter as a shortcut. Claude Code's own dialogs stopped taking
 * y/n in 2.1.280 (Enter, Escape or a digit only), so a y/n sent there is a
 * silent no-op; refuse it and name the keys that work.
 */
/**
 * How many lines back a screen is read wherever its fingerprint (screenHash) is taken: the board's read, an agent's
 * row and the answer's own check. The fingerprint is of the last 20 lines that say something, so two reads of
 * different depth can differ on a sparse screen, and an answer to the dialog that was read would be refused as
 * "the screen changed" (the board read 40 lines where the answer read 60).
 */
export const SCREEN_LINES = 60;

/**
 * What an agent's pane shows, as the board needs it: { screen { state, reason }, held?, heldFrom?, dialog?, hash?,
 * input?, tail }. screen is classifyScreen's; a dialog or a held peer message comes with its question, options and
 * the fingerprint that answering it must match (answer's expect); text typed and not sent is input; tail is the
 * last three lines that say something. One capture, and a second with escapes only when the input box holds text
 * (to tell typed text from a faint suggestion).
 */
export async function readScreen(target, { lines = SCREEN_LINES } = {}) {
  const text = await capture(target, { lines });
  const out = { screen: classifyScreen(text) };
  const held = heldMessage(text);
  if (held) { out.held = true; out.heldFrom = held.from; }
  if (out.screen.state === 'dialog' || held) { out.dialog = dialogSummary(text); out.hash = screenHash(text); }
  else if (inputBox(text)?.text) { const typed = typedInput(await capture(target, { lines, escapes: true })); if (typed) out.input = typed; }
  // Last meaningful lines of the pane (skip the agent's footer and prompt box).
  out.tail = withoutSidePane(text).split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()
    && !/^[╭╰│╮╯─\s>›]+$/.test(l)
    && !CLAUDE_IDLE.test(l)
    && (l.match(/\|/g) ?? []).length < 3   /* tmux / claude status lines are pipe-separated */
    && !/^\s*[▶►⏵]{1,2}\s/.test(l)).slice(-3);
  return out;
}

// A pane that has not changed is not read again. tmux keeps each window's last activity (output from any of its
// panes), to the second: a read taken once that second was over shows everything it wrote, and stays true until
// the activity time moves. A board of forty idle agents then costs forty comparisons, not forty captures.
const screenMemo = new Map();   // key -> { activityTs, at, value }
const SCREEN_MEMO_MAX = 2000;
/** How long after a window's activity second a read is final: later output would have moved the activity time. */
export const SCREEN_SETTLE_MS = 2000;
export const scrapeTotals = { read: 0, memo: 0, skip: 0, since: Date.now() };

/**
 * readScreen, remembered: { ...readScreen's, from: 'read' | 'memo' }. key names the pane across calls (its target);
 * activityTs is its window's last activity (listWindows), in ms. Without an activity time nothing is remembered.
 */
export async function readScreenOnce(target, { key = target, activityTs = null, lines = SCREEN_LINES, now = Date.now } = {}) {
  const hit = activityTs ? screenMemo.get(key) : null;
  if (hit && hit.activityTs === activityTs && hit.at >= activityTs + SCREEN_SETTLE_MS) { scrapeTotals.memo++; return { ...hit.value, from: 'memo' }; }
  const value = await readScreen(target, { lines });
  scrapeTotals.read++;
  if (activityTs) {
    screenMemo.delete(key);
    screenMemo.set(key, { activityTs, at: now(), value });
    if (screenMemo.size > SCREEN_MEMO_MAX) screenMemo.delete(screenMemo.keys().next().value);
  }
  return { ...value, from: 'read' };
}
/** Forget what a pane showed: something was just typed or pressed there, and its next read must be a real one. */
export function forgetScreen(key) { if (key === undefined) screenMemo.clear(); else for (const k of screenMemo.keys()) if (k === key || k.startsWith(`${key}.`) || key.startsWith(`${k}.`)) screenMemo.delete(k); }

export function keyFitsDialog(text, key) {
  if (key !== 'y' && key !== 'n') return { ok: true };
  const tail = withoutSidePane(text).split('\n').slice(-40).join('\n');
  if (YN_PROMPT.test(tail) || KEY_SHORTCUT[key].test(tail)) return { ok: true };
  return { ok: false, reason: `this dialog does not take "${key}": Claude Code dialogs answer to Enter (highlighted option), Escape (deny) or a digit since 2.1.280` };
}

/**
 * Answer an on-screen dialog with one key, and only that dialog: refuses when no
 * dialog is showing, or when `expect` (a screenHash from the moment the human
 * read it) no longer matches. This is the safe path for notification actions
 * like Approve (Enter) and Deny (Esc).
 */
export async function answer(target, key, { expect } = {}) {
  assertTarget(target);
  if (!ANSWER_KEYS.has(key)) throw new Error(`key must be one of ${[...ANSWER_KEYS].join(', ')}`);
  const text = await capture(target, { lines: SCREEN_LINES });
  const cls = classifyScreen(text);
  const held = heldMessage(text);
  const hash = screenHash(text);
  if (cls.state !== 'dialog' && !held) return { ok: false, refused: true, reason: 'no dialog is on screen any more', screen: cls, hash };
  // The dialog now on screen goes with the refusal, so a client can show it at once instead of reading the pane again.
  if (expect && expect !== hash) return { ok: false, refused: true, reason: 'the screen changed since you read it; read it again', screen: cls, hash, dialog: dialogSummary(text), preview: withoutSidePane(text).split('\n').slice(-15).join('\n') };
  const fit = keyFitsDialog(text, key);
  if (!fit.ok) return { ok: false, refused: true, reason: fit.reason, screen: cls, hash, dialog: dialogSummary(text) };
  await run('tmux', ['send-keys', '-t', target, key]);
  return { ok: true, key, screen: cls, hash, dialog: dialogSummary(text) };
}

/**
 * Paste text into a pane via a tmux buffer (no key-by-key typing, no shell).
 * -p wraps it in bracketed-paste markers when the app asked for them (Claude
 * Code, Codex, zsh), so a multi-line prompt arrives as one paste instead of
 * keystrokes whose newlines can submit early.
 * Refuses when a dialog is on screen unless force=true.
 */
export async function send(target, text, { enter = true, force = false, bufferName = 'drover' } = {}) {
  assertTarget(target);
  if (typeof text !== 'string') throw new Error('text must be a string');
  const before = await capture(target, { lines: 60 });
  const cls = classifyScreen(before);
  if (cls.state === 'dialog' && !force) {
    return { ok: false, refused: true, screen: cls, preview: withoutSidePane(before).split('\n').slice(-15).join('\n') };
  }
  if (text.length > 0) {
    await run('tmux', ['load-buffer', '-b', bufferName, '-'], { input: text });
    await run('tmux', ['paste-buffer', '-p', '-d', '-b', bufferName, '-t', target]);
  }
  if (enter) {
    // Small delay lets TUIs settle the paste before Enter (paste-collapse guard from pw).
    await new Promise((r) => setTimeout(r, text.length > 2000 ? 400 : 150));
    await run('tmux', ['send-keys', '-t', target, 'Enter']);
  }
  return { ok: true, screen: cls };
}

export async function sendKeys(target, keys) {
  assertTarget(target);
  if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string' || k.length > 20)) throw new Error('keys must be short strings');
  // Escaped like every other argument, or keys ['a;', 'kill-server'] would run kill-server.
  await run('tmux', ['send-keys', '-t', target, ...keys.map(tmuxArg)]);
  return { ok: true };
}

/**
 * New window in an existing session (created if missing). argv runs in the
 * window (omit for a shell). env is passed with tmux's -e flags, so secrets
 * never appear in #{pane_start_command} the way an `env K=V` prefix would.
 * env.PATH also goes on the tmux client itself: tmux gives a new pane the PATH
 * of the client that runs new-window, over the server's and over -e PATH
 * (tmux 3.7c), so without it the window would get the daemon's PATH. That
 * client is still the tmux on this process's PATH: spawn looks a bare name up
 * in the child's PATH, which need not hold tmux at all.
 * Every argument goes through tmuxArg(), so the window runs exactly argv:
 * a prompt or model ending in ";" can neither lose it nor start a tmux command.
 * The target returned is "session:@id", the window's id: tmux renumbers windows under renumber-windows on (dropping
 * the placeholder of a new session does, and so does any window closing later), so a "session:index" can come to
 * name another window or none, while an id stays this window's until it closes.
 */
export async function newWindow({ session, name, cwd, argv, env }) {
  assertName(session);
  if (name) assertName(name);
  const envFlags = Object.entries(env ?? {}).flatMap(([k, v]) => { if (!/^[A-Z_][A-Z0-9_]*$/i.test(k)) throw new Error(`bad env name ${k}`); return ['-e', tmuxArg(`${k}=${v}`)]; });
  const dir = typeof cwd === 'string' && cwd.startsWith('~/') && process.env.HOME ? process.env.HOME + cwd.slice(1) : cwd;
  const dirFlags = dir ? ['-c', tmuxArg(dir)] : [];
  const [bin, clientOpts] = env?.PATH ? [ownTmux(), { env: { ...process.env, PATH: env.PATH } }] : ['tmux', {}];
  const created = !(await hasSession(session));
  // When this starts the tmux server, the server's global environment comes from this client too. It prints the id of
  // the session's placeholder window, which is dropped below.
  const placeholder = created ? (await run(bin, ['new-session', '-d', '-s', session, '-P', '-F', '#{window_id}', ...dirFlags], clientOpts)).stdout.trim() : null;
  // "=session:" is this session exactly and no window in it, so the window takes the next free index. A bare name is
  // a window first: tmux prefix-matches it against the window names of the current session, so session "work" hit its
  // window "work-notes" and the launch failed with "index 1 in use"; and without "=" another session can match it.
  const args = ['new-window', '-P', '-F', '#{session_name}:#{window_id}', '-t', `=${session}:`, ...envFlags, ...(name ? ['-n', name] : []), ...dirFlags, ...(argv?.length ? argv.map(tmuxArg) : [])];
  const { stdout } = await run(bin, args, clientOpts);
  const target = stdout.trim();
  // A fresh session comes with a placeholder shell window; drop it so the new window is the only one.
  if (placeholder) await run('tmux', ['kill-window', '-t', placeholder]).catch(() => {});
  return { target };
}

/** The tmux executable on this process's PATH, as an absolute path; bare 'tmux' when none is found. */
function ownTmux() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, 'tmux');
    try { if (statSync(f).isFile()) { accessSync(f, constants.X_OK); return f; } } catch { /* not here */ }
  }
  return 'tmux';
}

async function resolveLastWindow(session) {
  const { stdout } = await run('tmux', ['list-windows', '-t', session, '-F', '#{session_name}:#{window_index}']);
  return stdout.trim().split('\n').filter(Boolean).at(-1);
}

export async function hasSession(session) {
  const r = await tryRun('tmux', ['has-session', '-t', `=${session}`]);
  return r.code === 0;
}

export async function listSessions() {
  if (!(await serverUp())) return [];
  const { stdout } = await run('tmux', ['list-sessions', '-F', ['#{session_name}', '#{session_windows}', '#{session_attached}', '#{session_created}'].join(SEP)]);
  return stdout.split('\n').filter(Boolean).map((l) => { const [name, windows, attached, created] = l.split(SEP); return { name, windows: Number(windows), attached: attached !== '0', createdTs: Number(created) * 1000 }; });
}

export async function renameWindow(target, name) {
  assertTarget(target); assertName(name);
  await run('tmux', ['rename-window', '-t', target, name]);
  return { ok: true };
}

export async function killWindow(target) {
  assertTarget(target);
  await run('tmux', ['kill-window', '-t', target]);
  return { ok: true };
}

/** Process subtree pids under a pane pid (BFS with pgrep -P), used for agent matching. */
export async function subtreePids(rootPid, { maxDepth = 6 } = {}) {
  const seen = new Set([rootPid]);
  let frontier = [rootPid];
  for (let d = 0; d < maxDepth && frontier.length; d++) {
    const next = [];
    for (const p of frontier) {
      const r = await tryRun('pgrep', ['-P', String(p)]);
      for (const c of r.stdout.split('\n').map((x) => Number(x)).filter(Boolean)) {
        if (!seen.has(c)) { seen.add(c); next.push(c); }
      }
    }
    frontier = next;
  }
  return [...seen];
}
