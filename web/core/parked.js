// Parked Claude Code sessions: a session whose process exited on purpose to free memory (a parking tool such as
// cc-park sends /exit), whose tmux pane is back at a shell prompt with the command that resumes it typed and not run:
// `cd <dir> && claude <flags> --resume <session id>`. Pressing Enter in that pane brings the conversation back.
//
// sessions.message resumes such a session before it delivers to it (core/api.js): one Enter in that pane through the
// guarded send (tmux.send refuses a pane that shows a dialog), a wait for the new process's inbox, then the message.
// Only a pane that shows the typed command counts. A session that crashed, was ended by hand, or runs headless leaves
// no such pane and keeps the error it had. The checks, every one of them read again just before the Enter:
//
// - the pane's foreground process is a shell (no program that a key would reach);
// - it is not in copy mode, not dead, and its window does not have synchronize-panes on (that would send the Enter to
//   every pane of the window);
// - the cursor is on the screen's last non-blank row, and the rows up to it end in `--resume <the full session id>`,
//   so the command is typed at the prompt and nothing follows it. Claude Code prints `claude --resume <id>` when it
//   exits; that is output above a fresh prompt and does not count;
// - the id at the end is not drawn faint: a shell's autosuggestion (grey text after the cursor) would complete a
//   command nobody typed, and Enter runs only what was typed;
// - exactly one pane shows it.
import * as tmux from './tmux.js';
import * as claude from './claude.js';

const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'mksh', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish']);
/** Whether a pane's foreground command (#{pane_current_command}) is a shell; a login shell shows as "-zsh". */
export const isShell = (cmd) => SHELLS.has(String(cmd ?? '').replace(/^-/, '').replace(/^.*\//, ''));

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// With every blank taken out (a shell may break a long command across rows at any character, a session id included).
const RESUME_END = new RegExp(`--resume=?['"]?(${UUID})['"]?$`, 'i');
const ROWS_JOINED = 8;   // how many rows a typed command may span (cc-park's own check reads as many)

/**
 * The session id of a resume command typed at a shell prompt, from a pane's visible screen read row by row
 * (capture-pane without -J, so row N is cursor row N) and the same screen with its escapes: { sessionId, line } when
 * the cursor's row is the last non-blank one and the rows up to it end in `--resume <id>`, not drawn faint; null
 * otherwise. line is the last row, for a report. Pure.
 */
export function typedResume({ plain, raw, cursorY }) {
  const rows = String(plain ?? '').split('\n').map((l) => l.trimEnd());
  let last = rows.length - 1;
  while (last >= 0 && !rows[last].trim()) last--;
  if (last < 0 || !Number.isInteger(cursorY) || cursorY !== last) return null;
  const joined = rows.slice(Math.max(0, last - ROWS_JOINED + 1), last + 1).join('').replace(/\s+/g, '');
  const m = joined.match(RESUME_END);
  if (!m) return null;
  const rawRows = String(raw ?? '').split('\n');
  if (rawRows.length > last && tmux.endsFaint(rawRows[last])) return null;
  return { sessionId: m[1].toLowerCase(), line: rows[last].trim().slice(-400) };
}

/** Whether the cursor sits on the screen's last non-blank row: a prompt the shell drew, as against a blank row below a command that runs. Pure. */
export function atPrompt({ plain, cursorY }) {
  const rows = String(plain ?? '').split('\n');
  let last = rows.length - 1;
  while (last >= 0 && !rows[last].trim()) last--;
  return last >= 0 && cursorY === last;
}

/** Why a pane cannot be typed into, or null. */
function paneRefusal(p) {
  if (p.dead) return 'its pane is dead';
  if (p.inMode) return 'its pane is in copy mode (keys sent there drive the mode)';
  if (p.synchronized) return 'its window has synchronize-panes on (an Enter there reaches every pane of the window)';
  if (!isShell(p.cmd)) return `its pane runs ${p.cmd || 'something'}, not a shell`;
  return null;
}

/** A pane's screen as typedResume reads it. */
async function readPane(p) {
  const [plain, raw] = await Promise.all([tmux.capture(p.paneId, { visible: true, join: false }), tmux.capture(p.paneId, { visible: true, join: false, escapes: true })]);
  return { plain, raw, cursorY: p.cursorY };
}

/** Test hook: stand-ins for the tmux reads. */
export const _deps = { panes: () => tmux.listAllPanes(), read: readPane };

/**
 * Every pane on this host's tmux server that holds a parked session: [{ sessionId, paneId, target, window, cwd, line }].
 * Panes that are not at a shell are not read, so the cost is one tmux list plus two captures per idle shell.
 */
export async function parkedPanes() {
  const panes = await _deps.panes().catch(() => []);
  const out = [];
  await Promise.all(panes.filter((p) => !paneRefusal(p)).map(async (p) => {
    let t = null;
    try { t = typedResume(await _deps.read(p)); } catch { /* the pane closed */ }
    if (t) out.push({ sessionId: t.sessionId, paneId: p.paneId, target: p.target, window: p.window, session: p.session, cwd: p.cwd, line: t.line });
  }));
  return out;
}

/**
 * The parked session that `id` names on this host: by its full session id, an id prefix of 8 characters or more, or
 * the name of the window it is parked in. { parked } when exactly one pane holds it, { ambiguous: [...] } when several
 * do (a message must not guess), null when none does.
 */
export async function findParked(id) {
  const want = typeof id === 'string' ? id.trim() : '';
  if (!want) return null;
  const all = await parkedPanes();
  const lower = want.toLowerCase();
  const byId = all.filter((p) => p.sessionId === lower || (lower.length >= 8 && p.sessionId.startsWith(lower)));
  const hits = byId.length ? byId : all.filter((p) => p.window === want);
  if (!hits.length) return null;
  // One session typed in two panes, or two sessions under one window name: either way not one place to press Enter.
  return hits.length === 1 ? { parked: hits[0] } : { ambiguous: hits };
}

// One resume at a time per session, in this process: a second message to a session that is being resumed waits for
// that resume instead of pressing Enter again (that Enter would reach the starting Claude Code, or a dialog it shows).
const resuming = new Map();   // sessionId -> Promise<registry entry>

/** Test hooks: timing, and the registry read. */
export const _resume = { timeoutMs: 90_000, everyMs: 400, enterTakesMs: 5_000, now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), registry: () => claude.listRegistry() };

const liveEntry = (reg, sessionId) => reg.find((e) => e.sessionId === sessionId && claude.running(e) && e.socket);

/**
 * Resume a parked session: check its pane again, press Enter there through the guarded send, and wait until the
 * session's new process has its inbox. Resolves to { session, waitedMs } (session: its registry entry, which
 * sessions.message delivers to); rejects with an Error whose resume field says how far it got ({ pressed, pane,
 * target, waitedMs, screen? }) when the pane changed, the Enter did not take, the command exited, a dialog came up
 * before the inbox did, or no inbox came within the timeout.
 */
export function resume(parked) {
  const id = parked.sessionId;
  if (resuming.has(id)) return resuming.get(id);
  const p = resumeOnce(parked).finally(() => resuming.delete(id));
  resuming.set(id, p);
  return p;
}

async function resumeOnce(parked) {
  const t0 = _resume.now();
  const info = { pressed: false, pane: parked.paneId, target: parked.target, window: parked.window };
  const fail = (message, extra = {}) => Object.assign(new Error(message), { resume: { ...info, ...extra, waitedMs: _resume.now() - t0 } });
  // Someone pressed Enter there already (or another message resumed it): nothing to press.
  const already = liveEntry(await _resume.registry(), parked.sessionId);
  if (already) return { session: already, waitedMs: 0, already: true };
  const pane = (await _deps.panes()).find((p) => p.paneId === parked.paneId);
  if (!pane) throw fail('its pane is gone');
  const why = paneRefusal(pane);
  if (why) throw fail(`not resumed: ${why}`);
  const now = typedResume(await _deps.read(pane));
  if (now?.sessionId !== parked.sessionId) throw fail('not resumed: its pane no longer shows the resume command at the prompt');
  const sent = await tmux.send(parked.paneId, '', { enter: true });
  if (!sent.ok) throw fail(`not resumed: ${sent.refused ? 'a dialog is on its screen' : 'the Enter was not sent'}`, sent.preview ? { screen: sent.preview } : {});
  info.pressed = true;
  for (;;) {
    await _resume.sleep(_resume.everyMs);
    const waitedMs = _resume.now() - t0;
    const live = liveEntry(await _resume.registry(), parked.sessionId);
    if (live) return { session: live, waitedMs };
    const p = (await _deps.panes().catch(() => [])).find((x) => x.paneId === parked.paneId);
    if (!p) throw fail('its pane closed after the Enter');
    let screen = null;
    try { screen = await _deps.read(p); } catch { /* read again next time */ }
    if (screen) {
      const shown = screen.plain.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-15).join('\n');
      // Still the typed command at the prompt: the Enter did not take.
      if (waitedMs >= _resume.enterTakesMs && isShell(p.cmd) && typedResume(screen)?.sessionId === parked.sessionId) throw fail('the Enter did not take: the resume command is still typed at the prompt', { screen: shown });
      // Back at a shell prompt with the command gone: it ran and exited (a launcher error, an expired login). A shell
      // still running a launcher function has its cursor on a blank row below the command, not on a prompt.
      if (waitedMs >= _resume.enterTakesMs && isShell(p.cmd) && atPrompt(screen) && !typedResume(screen)) throw fail('the resume command ran and the pane is back at a shell prompt: read the pane for why', { screen: shown });
      // Claude Code asks something before it opens its inbox: a person answers that, never this.
      if (!isShell(p.cmd) && tmux.classifyScreen(screen.plain).state === 'dialog') throw fail('resumed, but it shows a dialog before taking messages: read the pane and answer it (sessions.answer), then send again', { screen: shown, dialog: tmux.dialogSummary(screen.plain) });
    }
    if (waitedMs >= _resume.timeoutMs) throw fail(`resumed, but its inbox did not open within ${Math.round(_resume.timeoutMs / 1000)} s: read the pane, then send again`, screen ? { screen: screen.plain.split('\n').filter((l) => l.trim()).slice(-15).join('\n') } : {});
  }
}
