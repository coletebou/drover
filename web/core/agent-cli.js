// `drover agent ...`, `drover agents`, `drover integration` and `drover tmux`: the agent ops (core/agents.js) from a
// shell. One noun, the agent, named by its id, an id prefix, its name or the tmux window or pane it runs in.
//
// Exit codes, for scripts: 0 done; 1 an error; 2 usage; 3 refused (the agent is blocked: a dialog is on its screen);
// 4 a wait that timed out.
import { spawnSync, spawn } from 'node:child_process';
import { stateGlyph, stateLabel, stateOf, summaryLine, STATES } from '../ui/agents.js';

export const USAGE = `  drover agents [--state S,..] [--host H] [--engine E] [--project P] [--all] [--json] [words...]
                                                            every agent on the fleet, most urgent first (blocked, failed, done, working;
                                                            --all adds the idle ones). Alias: drover agent list
  drover agent start [<prompt...|->] [--engine claude|codex|hermes|cursor|antigravity] [--host H|auto] [--cwd DIR] [--name N]
                     [--profile P] [--model M] [--effort E] [--headless] [--session S] [--resume ID] [--wait [SEC]] [--json]
                                                            start an agent in a tmux window (or --headless) on any machine; --host auto
                                                            lets the fleet place it. Default engine claude, default cwd this directory
  drover agent send <agent> <text...|-> [--via inbox|pane] [--queue] [--force] [--key K] [--wait [SEC]] [--host H] [--json]
                                                            message an agent by the best channel: its inbox, else its terminal. A slash
                                                            command is typed into its terminal (// sends the words). A dialog on its screen:
                                                            a message waits in its inbox (read once it is answered) and the ask is shown;
                                                            what would be typed over it (a command, an agent with no inbox, --via pane) is
                                                            refused (exit 3) unless --force. - reads the text from stdin. Alias: prompt
  drover agent answer <agent> <key> [--expect HASH]           one key for the dialog it shows: Enter, Escape, 1..9, y, n
  drover agent interrupt <agent> [--force]                    stop the turn it is running, through its engine where Drover reaches it,
                                                            else Escape in its terminal (refused, exit 3, when it is not working)
  drover agent keys <agent> <key...>                          raw keys to its terminal (Escape, C-c, Up ...)
  drover agent read <agent> [--screen | --chat] [--turns N] [--lines N] [--json]
                                                            what it last said, or what its terminal shows
  drover agent wait <agent> [--until idle,blocked,..] [--timeout SEC] [--since T] [--json]
                                                            until it is idle, done, blocked or failed (exit 4 at the timeout)
  drover agent get <agent> | explain <agent> [--json]         its state now; and the evidence behind it
  drover agent attach <agent>                                 jump to its terminal: switch this tmux client there, or attach (ssh for
                                                            another machine). Alias: jump
  drover agent seen <agent>                                   mark its finished turn looked at
  drover agent report --state blocked|working|idle|error [--session ID | --pane %N] [--event E] [--message M] [--agent NAME]
                                                            an agent says what it is doing (for its hooks; inside tmux its pane names it)
  drover agent release [--session ID | --pane %N]             stop reporting for it
  drover integration status | install claude [--print] [--settings FILE] | uninstall claude [--settings FILE] | answers [on|off] | help
                                                            wire an agent's hooks to Drover, so it reports its state and its terminal is
                                                            read only as a fallback
  drover tmux status [--long]                                 the fleet in a tmux status line: #(drover tmux status)
  drover tmux menu                                            a tmux menu of the agents that want you or are working; pick one to jump to it
  drover tmux install [--print]                               the status segment, prefix + A for that menu and prefix + a for the full picker
`;

const C = { blocked: '33;1', error: '31;1', done: '32', working: '36', idle: '2', unknown: '2', ended: '2' };
const paint = (on, code, s) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
const pad = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, Math.max(1, n - 1))}…` : t.padEnd(n); };

/** Flags and words of a command line: { flags: { name: value | true }, words: [...] }. valued: the flags that take a value. */
export function parseArgs(args, valued = []) {
  const flags = {}, words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { words.push(...args.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const [name, inline] = a.slice(2).split(/=(.*)/s);
      if (inline !== undefined) flags[name] = inline;
      else if (valued.includes(name) && i + 1 < args.length) flags[name] = args[++i];
      else flags[name] = true;
    } else words.push(a);
  }
  return { flags, words };
}

/** The list as text: a summary line, then one row per agent (glyph, state, name, engine, host, window, what it is on). */
export function formatList(r, { color = false, width = 120, all = false } = {}) {
  const rows = r.agents ?? [];
  const shown = all ? rows : rows.filter((a) => { const s = stateOf(a); return s !== 'idle' && s !== 'unknown' && s !== 'ended'; });
  const hidden = rows.length - shown.length;
  const out = [`${summaryLine(rows)}${r.hosts?.length ? `   ${r.hosts.filter((h) => h.up !== false).length}/${r.hosts.length} hosts` : ''}`];
  const down = (r.hosts ?? []).filter((h) => h.up === false).map((h) => h.name);
  if (down.length) out.push(paint(color, '31', `not answering: ${down.join(', ')}`));
  if (shown.length) out.push('');
  const nameW = Math.min(28, Math.max(8, ...shown.map((a) => String(a.name ?? '').length)));
  const hostW = Math.min(14, Math.max(4, ...shown.map((a) => String(a.host ?? '').length)));
  const winW = Math.min(16, Math.max(4, ...shown.map((a) => String(a.window ?? a.tmux ?? '').length)));
  for (const a of shown) {
    const s = stateOf(a);
    const head = `${paint(color, C[s], `${stateGlyph(s)} ${pad(stateLabel(s), 9)}`)}  ${pad(a.name, nameW)}  ${pad(a.engine, 9)}  ${pad(a.host, hostW)}  ${pad(a.window ?? a.tmux ?? '', winW)}  `;
    const room = Math.max(10, width - (13 + nameW + 9 + hostW + winW + 10));
    const text = String(s === 'blocked' ? a.ask?.text ?? a.headline ?? '' : a.headline ?? '').replace(/\s+/g, ' ');
    out.push(head + (text.length > room ? `${text.slice(0, room - 1)}…` : text));
  }
  if (hidden > 0) out.push('', paint(color, '2', `${hidden} idle: --all shows them`));
  if (r.truncated) out.push(paint(color, '2', `${r.truncated} more: narrow it with --state, --host or words`));
  return out.join('\n') + '\n';
}

/** What a blocked agent asks, with the keys that answer it, as lines. */
export function formatAsk(r, { color = false } = {}) {
  const out = [];
  const q = r.ask?.text ?? r.dialog?.question;
  if (q) out.push(paint(color, C.blocked, `  ${q}`));
  for (const o of r.dialog?.options ?? r.ask?.options ?? []) out.push(`    ${o.n}  ${o.label}`);
  if (r.keys?.length) out.push(paint(color, '2', `  keys: ${r.keys.join(' ')}`));
  return out;
}

const who = (a) => (a ? `${a.name ?? a.id}${a.host ? `@${a.host}` : ''}` : 'the agent');

/** One line for a send's result, and the ask when the agent is blocked (refused, or delivered to wait in its inbox). */
export function formatSend(r, { color = false, id = '' } = {}) {
  const answerIt = `  answer it:        drover agent answer ${id || r.agent?.id} <key>`;
  if (r.refused) {
    const lines = [`${paint(color, C.blocked, `${stateGlyph('blocked')} not sent`)}: ${who(r.agent)} ${r.blocked ? 'is blocked' : r.typed ? 'has unsent text' : 'cannot take it'}. ${r.reason ?? ''}`.trim(), ...formatAsk(r, { color })];
    if (r.typed) lines.push(`  typed there: ${r.typed}`, '  send anyway:      --force (typed after it)');
    // The inbox is offered only for words to an agent that has one: a command only runs typed.
    if (r.blocked) lines.push(answerIt, `  or send anyway:   ${!r.command && r.channels?.includes('inbox') ? '--via inbox (waits in its inbox: read once the dialog is answered)   ' : ''}--force (typed into its terminal)`);
    return lines.join('\n') + '\n';
  }
  if (r.queued && !r.ok) return `queued for ${r.host ?? who(r.agent)}: ${r.why ?? 'it is not reachable; the message waits in the mailbox'}\n`;
  // Delivered to a blocked agent: it waits in the inbox, and what it waits on is shown so someone can answer it.
  if (r.blocked && r.via === 'inbox') {
    const extra = [r.routedTo ? `on ${r.routedTo.host}` : null, r.duplicate ? 'already sent with this key' : null, r.note ?? null].filter(Boolean);
    return [`${paint(color, C.done, 'sent')} to ${who(r.agent)} through its inbox: ${paint(color, C.blocked, `${stateGlyph('blocked')} it is blocked`)}, and reads it once its question is answered${extra.length ? ` (${extra.join('; ')})` : ''}`, ...formatAsk(r, { color }), answerIt].join('\n') + '\n';
  }
  const how = r.command ? (r.via === 'pane' ? `ran ${r.command} in its terminal` : `sent ${r.command} as words`) : r.via === 'pane' ? 'typed into its terminal' : 'through its inbox';
  const extra = [r.queued ? 'it is mid-turn: read at its next step' : null, r.fallback ? `its inbox did not take it (${r.fallback.why})` : null, r.routedTo ? `on ${r.routedTo.host}` : null, r.duplicate ? 'already sent with this key' : null, r.legacy ?? null].filter(Boolean);
  const head = r.command && r.via === 'pane' ? `${paint(color, C.done, 'ran')} ${r.command} in the terminal of ${who(r.agent)}` : `${paint(color, C.done, 'sent')} to ${who(r.agent)} ${how}`;
  return `${head}${extra.length ? ` (${extra.join('; ')})` : ''}\n`;
}

function formatRow(a, { color = false } = {}) {
  const s = stateOf(a);
  const out = [`${paint(color, C[s], `${stateGlyph(s)} ${stateLabel(s)}`)}  ${who(a)}  ${a.engine ?? ''}${a.tmux ? `  ${a.tmux}${a.pane ? ` ${a.pane}` : ''}` : ''}`];
  if (a.stateWhy) out.push(paint(color, '2', `  ${a.stateWhy} (${a.stateSource ?? 'engine'}${a.verified ? ', and its screen shows it' : ''})`));
  if (a.activity) out.push(`  ${a.activity}`);
  out.push(...formatAsk(a, { color }));
  if (a.channels) out.push(paint(color, '2', `  reached by: ${a.channels.join(', ') || 'nothing'}${a.cwd ? `   in ${a.cwd}` : ''}`));
  return out;
}

/** Switch this terminal to an agent's tmux window: inside tmux, switch the client; outside, attach; another machine, over ssh. */
export function attachPlan(where, { remote = null, insideTmux = false } = {}) {
  const win = where.window, pane = where.pane ? `${where.window}.${where.pane}` : null;
  if (remote) return [{ argv: ['ssh', '-t', remote, 'tmux', 'attach-session', '-t', win], tty: true }];
  if (insideTmux) return [{ argv: ['tmux', 'switch-client', '-t', win] }, ...(pane ? [{ argv: ['tmux', 'select-pane', '-t', pane] }] : [])];
  return [...(pane ? [{ argv: ['tmux', 'select-pane', '-t', pane] }] : []), { argv: ['tmux', 'attach-session', '-t', win], tty: true }];
}

/** The fleet as a few characters for a tmux status line: "◉2 ✓1 ●5" (long: with words). Empty when nothing is going on. */
export function statusSegment(r, { long = false } = {}) {
  const c = r.counts ?? {};
  const part = (s) => (c[s] ? (long ? `${stateGlyph(s)} ${c[s]} ${stateLabel(s)}` : `${stateGlyph(s)}${c[s]}`) : null);
  return ['blocked', 'error', 'done', 'working'].map(part).filter(Boolean).join(long ? '  ' : ' ');
}

/** What `drover tmux install` adds to a tmux config. */
export const TMUX_SNIPPET = `# Drover: the fleet in the status line, a menu of the agents that want you, and the full picker.
set -ga status-right ' #(drover tmux status)'
bind-key A run-shell -b 'drover tmux menu'
bind-key a display-popup -E -w 85% -h 80% 'drover tui --view agents'
`;

// The key each menu item takes: 1 to 9, then the letters; q is left out, it closes a tmux menu.
const MENU_KEYS = [...Array.from({ length: 9 }, (_, i) => String(i + 1)), ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)).filter((c) => c !== 'q')];
const tmuxQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * The arguments of `tmux display-menu` for a list of agents: one item per agent that wants attention or is working
 * (at most `max`), most urgent first, each jumping to the agent's own tmux window. An agent on this machine switches
 * the client there; one on another machine opens a window that attaches to it over ssh; one with no terminal is
 * listed but cannot be picked. Empty when there is nothing to show. Pure.
 */
export function tmuxMenu(rows, { max = 24, title = 'Drover', local = 'local' } = {}) {
  const want = (rows ?? []).filter((a) => { const s = stateOf(a); return s === 'blocked' || s === 'error' || s === 'done' || s === 'working'; }).slice(0, max);
  if (!want.length) return [];
  const clean = (t, n) => { const x = String(t ?? '').replace(/\s+/g, ' ').replace(/#/g, '##').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
  const args = ['display-menu', '-T', `#[align=centre] ${title}: ${summaryLine(rows).replace(/#/g, '##')} `, '-x', 'C', '-y', 'C'];
  let last = null;
  want.forEach((a, i) => {
    const s = stateOf(a);
    if (last !== null && last !== s) args.push('');
    last = s;
    const text = s === 'blocked' ? a.ask?.text ?? a.headline : a.headline;
    const label = `${stateGlyph(s)} ${clean(a.name, 28)}${a.host && a.host !== local ? `  @${clean(a.host, 14)}` : ''}${text ? `  ${clean(text, 46)}` : ''}`;
    const win = a.tmux ? String(a.tmux).replace(/\.%\d+$/, '') : null;
    const cmd = !win ? '' : a.host && a.host !== local
      ? `new-window -n ${tmuxQuote(clean(a.name, 20))} ${tmuxQuote(`ssh -t ${a.host} tmux attach-session -t ${tmuxQuote(win)}`)}`
      : `switch-client -t ${tmuxQuote(win)}`;
    // An item with no command is drawn dim and cannot be chosen: a headless agent has no terminal to jump to.
    args.push(win ? label : `-${label}`, MENU_KEYS[i] ?? '', cmd);
  });
  return args;
}

/**
 * Run the command. io: { run(op, args, opts) -> result (the daemon when one answers, else here), out(text), err(text),
 * stdin() -> text, tty: bool, env, columns }. Returns the exit code.
 */
export async function agentCli(cmd, args, io) {
  const color = io.tty && !io.env.NO_COLOR;
  const json = (r) => io.out(JSON.stringify(r, null, 2) + '\n');
  const usage = (line) => { io.err(`usage: ${line}\n`); return 2; };

  if (cmd === 'agents' || (cmd === 'agent' && (args[0] === 'list' || args[0] === 'ls' || args[0] === undefined))) {
    const { flags, words } = parseArgs(cmd === 'agent' ? args.slice(1) : args, ['state', 'host', 'engine', 'project', 'limit']);
    for (const s of String(flags.state === true ? '' : flags.state ?? '').split(',').filter(Boolean)) if (!STATES.includes(s)) return usage(`drover agents --state ${STATES.slice(0, 6).join('|')}`);
    const r = await io.run('agents.list', { ...(flags.state && flags.state !== true ? { state: flags.state } : {}), ...(flags.host ? { host: flags.host } : {}), ...(flags.engine ? { engine: flags.engine } : {}), ...(flags.project ? { project: flags.project } : {}), ...(words.length ? { q: words.join(' ') } : {}), ...(flags.limit ? { limit: Number(flags.limit) } : {}), ...(flags.fresh ? { fresh: true } : {}) });
    if (flags.json) json(r); else io.out(formatList(r, { color, width: io.columns ?? 120, all: Boolean(flags.all || flags.state || words.length) }));
    return 0;
  }

  if (cmd === 'tmux') {
    const sub = args[0] ?? 'status';
    if (sub === 'status') {
      // A status line asks every few seconds: only the daemon's cached board answers it, and silence when there is none.
      try { io.out(statusSegment(await io.run('agents.list', {}, { daemonOnly: true, timeoutMs: 4000 }), { long: args.includes('--long') }) + '\n'); } catch { io.out('\n'); }
      return 0;
    }
    if (sub === 'install') {
      if (args.includes('--print')) { io.out(TMUX_SNIPPET); return 0; }
      const file = await io.tmuxInstall(TMUX_SNIPPET);
      io.out(`wrote ${file}\nadd to ~/.tmux.conf:   source-file ${file}\nthen:                 tmux source-file ~/.tmux.conf\n`);
      return 0;
    }
    if (sub === 'menu') {
      // A menu is drawn by the tmux client that asked: outside tmux there is none.
      if (!io.env.TMUX) { io.err('drover tmux menu runs inside tmux (bind it: drover tmux install)\n'); return 1; }
      let r; try { r = await io.run('agents.list', {}, { daemonOnly: true, timeoutMs: 4000 }); } catch { r = null; }
      const argv = r ? tmuxMenu(r.agents) : [];
      if (args.includes('--print')) { io.out(JSON.stringify(argv) + '\n'); return 0; }
      if (!argv.length) { await io.exec(['tmux', 'display-message', r ? 'Drover: no agent needs you, and none is working' : 'Drover: the daemon is not answering (drover status)']); return 0; }
      return (await io.exec(['tmux', ...argv])) === 0 ? 0 : 1;
    }
    return usage('drover tmux status [--long] | menu | install [--print]');
  }

  if (cmd === 'integration' || cmd === 'integrations') {
    const integ = await import('./integration.js');
    const reports = await import('./agent-reports.js');
    const { flags, words } = parseArgs(args, ['settings']);
    const sub = words[0] ?? 'status';
    const file = flags.settings && flags.settings !== true ? flags.settings : integ.claudeSettingsFile(io.env);
    if (sub === 'help') { io.out(integ.GENERIC); return 0; }
    if (sub === 'status') {
      const st = await integ.claudeStatus({ file });
      const n = (await reports.readReports().catch(() => ({ count: 0 }))).count;
      const answersEnv = { ...process.env, ...io.env };   // where this machine's state is: the caller's env over the process's
      const answers = integ.answersOn(answersEnv);
      if (flags.json) { json({ claude: st, reporting: n, answers: { on: answers, file: integ.answersFile(answersEnv) } }); return 0; }
      io.out(`claude   ${st.installed ? 'hooks installed' : st.events.length ? `partly installed (missing ${st.missing.join(', ')})` : 'no hooks'} in ${st.file}${st.error ? ` (${st.error})` : ''}\n`);
      io.out(`         the drover-hooks plugin does the same: /plugin install drover-hooks\n`);
      io.out(`answers  ${answers ? 'on: a permission dialog is answered by its id from any client (drover integration answers off)' : 'off: dialogs are answered with keys (drover integration answers on)'}\n`);
      io.out(`${n} agent${n === 1 ? '' : 's'} reporting now (${reports.reportsDir()})\n`);
      io.out(`others   drover integration help\n`);
      return 0;
    }
    if (sub === 'answers') {
      const want = words[1];
      if (want && want !== 'on' && want !== 'off') return usage('drover integration answers [on|off]');
      const answersEnv = { ...process.env, ...io.env };
      const r = want ? await integ.setAnswers(want === 'on', { env: answersEnv }) : { on: integ.answersOn(answersEnv), file: integ.answersFile(answersEnv), changed: false };
      if (flags.json) { json(r); return 0; }
      io.out(want ? `answers by request id ${r.on ? 'on' : 'off'}${r.changed ? '' : ' (it already was)'} on this machine\n` : `answers by request id: ${r.on ? 'on' : 'off'} (${r.file})\n`);
      if (want === 'on' && r.changed) io.out('a permission dialog from now on waits in its hook for an answer by id from any Drover client; the dialog stays usable in the pane\n');
      return 0;
    }
    if ((sub === 'install' || sub === 'uninstall') && words[1] === 'claude') {
      if (flags.print) { io.out(JSON.stringify(integ.claudeHooks(), null, 2) + '\n'); return 0; }
      const r = await integ.installClaude({ file, remove: sub === 'uninstall' });
      if (flags.json) json(r);
      else io.out(r.changed ? `${sub === 'install' ? 'installed' : 'removed'} Drover's hooks in ${r.file}${r.backup ? `\nthe file as it was: ${r.backup}` : ''}\n${sub === 'install' ? 'sessions started from now on report their state; running ones do after /hooks reloads or a restart\n' : ''}` : `nothing to change in ${r.file}\n`);
      return 0;
    }
    return usage('drover integration status | install claude [--print] [--settings FILE] | uninstall claude | answers [on|off] | help');
  }

  // ---- drover agent <verb> <agent> ...
  const verb = { prompt: 'send', tell: 'send', jump: 'attach', open: 'attach', show: 'get', why: 'explain' }[args[0]] ?? args[0];
  const rest = args.slice(1);

  if (verb === 'start' || verb === 'launch' || verb === 'new') {
    const pre = rest.flatMap((a, i) => (a === '--wait' && !/^\d+$/.test(rest[i + 1] ?? '') ? ['--wait=120'] : [a]));
    const { flags, words } = parseArgs(pre, ['engine', 'host', 'cwd', 'name', 'profile', 'model', 'effort', 'session', 'resume', 'wait']);
    let prompt = words.join(' ');
    if (prompt === '-') prompt = (await io.stdin()).replace(/\n+$/, '');
    const val = (k) => (flags[k] && flags[k] !== true ? flags[k] : undefined);
    // An agent started on this machine works where the command was typed; on another machine the path must be named.
    const cwd = val('cwd') ?? (val('host') && val('host') !== 'local' ? undefined : io.cwd?.());
    const args = Object.fromEntries(Object.entries({ engine: val('engine') ?? 'claude', mode: flags.headless ? 'headless' : 'tmux', host: val('host'), cwd, name: val('name'), profile: val('profile'), model: val('model'), effort: val('effort'), tmuxSession: val('session'), resume: val('resume'), prompt: prompt.trim() ? prompt : undefined }).filter(([, v]) => v !== undefined));
    const r = await io.run('launch.start', args, { timeoutMs: 180_000 });
    // What names the new agent: a headless one by the id the daemon holds it under, a tmux one by its session id when the
    // launch fixed one, else by its window (which is that session as soon as its registry entry appears).
    const id = r?.headlessId ?? r?.sessionId ?? r?.threadId ?? r?.target ?? null;
    const where = r?.placement?.host ?? r?.host ?? (args.host && args.host !== 'auto' ? args.host : null);
    const waitFor = flags.wait === undefined ? 0 : Number(flags.wait) || 120;
    const waited = waitFor && id && prompt.trim() ? await io.run('agents.wait', { id, ...(where ? { host: where } : {}), timeoutSec: waitFor }, { timeoutMs: (waitFor + 90) * 1000 }).catch((e) => ({ done: false, state: 'unknown', note: e.message })) : null;
    if (flags.json) { json(waited ? { ...r, waited } : r); return waited && !waited.done ? 4 : 0; }
    io.out(`${paint(color, C.done, 'started')} ${args.engine}${r?.name ?? args.name ? ` ${r?.name ?? args.name}` : ''}${where ? ` on ${where}` : ''}${r?.target ? ` in ${r.target}` : args.mode === 'headless' ? ' (headless)' : ''}${id ? `   id ${id}` : ''}\n`);
    if (r?.doneIgnored) io.out(paint(color, '2', `${r.doneIgnored}\n`));
    if (id) io.out(paint(color, '2', `  drover agent send ${r?.name ?? id} "..."    drover agent wait ${r?.name ?? id}    drover agent attach ${r?.name ?? id}\n`));
    if (waited) {
      io.out(`${paint(color, C[waited.state] ?? '2', `${stateGlyph(waited.state)} ${stateLabel(waited.state)}`)}${waited.done ? '' : `  (still waiting after ${waitFor} s)`}\n`);
      if (waited.state === 'blocked') io.out(formatAsk(waited, { color }).join('\n') + '\n'); else if (waited.reply?.text) io.out(`\n${waited.reply.text}\n`);
    }
    return waited && !waited.done ? 4 : 0;
  }

  if (verb === 'report' || verb === 'release') {
    const { flags } = parseArgs(rest, ['state', 'session', 'pane', 'event', 'message', 'agent']);
    const reports = await import('./agent-reports.js');
    const named = { session: flags.session && flags.session !== true ? flags.session : undefined, pane: flags.pane && flags.pane !== true ? flags.pane : (!flags.session && /^%\d+$/.test(io.env.TMUX_PANE ?? '') ? io.env.TMUX_PANE : undefined) };
    // Straight to the report file: a hook must work with no daemon, and must never hold a turn on one.
    if (verb === 'release') { const r = await reports.releaseReport(named); if (flags.json) json(r); return 0; }
    if (!flags.state || flags.state === true) return usage('drover agent report --state blocked|working|idle|error [--session ID | --pane %N] [--event E] [--message M] [--agent NAME]');
    const r = await reports.writeReport({ ...named, state: flags.state, event: flags.event === true ? undefined : flags.event, message: flags.message === true ? undefined : flags.message, agent: flags.agent === true ? undefined : flags.agent, source: 'cli' });
    if (flags.json) json(r.report);
    return 0;
  }

  const valued = { send: ['via', 'key', 'host', 'wait', 'actor'], answer: ['expect', 'host'], keys: ['host'], interrupt: ['host'], read: ['turns', 'lines', 'host'], wait: ['until', 'timeout', 'since', 'host'], get: ['host'], explain: ['host'], attach: ['host'], seen: ['host'] }[verb];
  if (!valued) return usage('drover agent list | start | send | answer | keys | interrupt | read | wait | get | explain | attach | seen | report | release   (drover help shows each)');
  // --wait takes its seconds only when a number follows: `send x --wait hello` is a wait and the word hello.
  const pre = verb === 'send' ? rest.flatMap((a, i) => (a === '--wait' && !/^\d+$/.test(rest[i + 1] ?? '') ? ['--wait=60'] : [a])) : rest;
  const { flags, words } = parseArgs(pre, valued);
  const id = words[0];
  if (!id) return usage(`drover agent ${verb} <agent> ...   (an id, an id prefix, a name, or a tmux window or pane)`);
  const host = flags.host && flags.host !== true ? { host: flags.host } : {};

  if (verb === 'send') {
    let text = words.slice(1).join(' ');
    if (text === '-' || (!text && !io.tty)) text = (await io.stdin()).replace(/\n+$/, '');
    if (!text.trim()) return usage('drover agent send <agent> <text...|->');
    const waitFor = flags.wait === undefined ? 0 : Number(flags.wait) || 60;
    const r = await io.run('agents.send', { id, text, ...host, ...(flags.via && flags.via !== true ? { via: flags.via } : {}), ...(flags.queue ? { queue: true } : {}), ...(flags.force ? { force: true } : {}), ...(flags.key && flags.key !== true ? { key: flags.key } : {}), ...(waitFor ? { waitFor } : {}) }, { timeoutMs: (waitFor + 120) * 1000 });
    if (flags.json) json(r); else {
      io.out(formatSend(r, { color, id }));
      if (r.waited) {
        const w = r.waited;
        // What it said since the send, then what it stopped on, if anything.
        if (w.replied && w.reply?.text) io.out(`${w.reply.text}\n`);
        // Blocked before the send and still on the same question: the send's lines already show it.
        const sameAsk = r.blocked && !w.replied && (!w.hash || w.hash === r.hash);
        if (w.state === 'blocked') { if (!sameAsk) io.out([`${paint(color, C.blocked, `${stateGlyph('blocked')} ${w.replied ? 'then it stopped on a question' : 'it stopped on a question'}`)}`, ...formatAsk(w, { color })].join('\n') + '\n'); }
        else if (!w.done) io.out(`still ${w.state} after ${waitFor} s${w.note ? `: ${w.note}` : ''}\n`);
        else if (!w.replied) io.out(`${w.reply?.text ?? '(it said nothing)'}\n`);
      }
    }
    return r.refused ? 3 : r.ok === false && !r.queued ? 1 : r.waited && !r.waited.done ? 4 : 0;
  }
  if (verb === 'answer') {
    const key = words[1];
    if (!key) return usage('drover agent answer <agent> <key> [--expect HASH]');
    const r = await io.run('agents.answer', { id, key, ...host, ...(flags.expect && flags.expect !== true ? { expect: flags.expect } : {}) });
    if (flags.json) json(r); else io.out(r.ok ? `pressed ${key} for ${who(r.agent)}${r.dialog?.question ? `: ${r.dialog.question}` : ''}\n` : `not pressed: ${r.reason ?? 'refused'}\n${formatAsk(r, { color }).join('\n')}${r.dialog ? '\n' : ''}`);
    return r.ok ? 0 : 3;
  }
  if (verb === 'interrupt') {
    const r = await io.run('agents.interrupt', { id, ...host, ...(flags.force ? { force: true } : {}) });
    if (flags.json) json(r); else io.out(r.ok ? `interrupted ${who(r.agent)}${interruptPath(r)}\n` : `not interrupted: ${r.reason ?? 'refused'}\n${formatAsk(r, { color }).join('\n')}${r.ask || r.dialog ? '\n' : ''}`);
    return r.ok ? 0 : 3;
  }
  if (verb === 'keys') {
    const keys = words.slice(1);
    if (!keys.length) return usage('drover agent keys <agent> <key...>   (tmux key names: Escape, C-c, Enter, Up)');
    const r = await io.run('agents.keys', { id, keys, ...host });
    if (flags.json) json(r); else io.out(`sent ${keys.join(' ')} to ${who(r.agent)}\n`);
    return 0;
  }
  if (verb === 'read') {
    const r = await io.run('agents.read', { id, ...host, source: flags.screen ? 'screen' : flags.chat ? 'chat' : 'auto', ...(flags.turns && flags.turns !== true ? { limit: Number(flags.turns) } : {}), ...(flags.lines && flags.lines !== true ? { lines: Number(flags.lines) } : {}) });
    if (flags.json) { json(r); return 0; }
    io.out(formatRow(r, { color }).join('\n') + '\n\n');
    if (r.source === 'screen') io.out(`${r.text}\n`);
    else if (r.turns) for (const t of r.turns) io.out(`${paint(color, '1', t.role ?? '')}${t.ts ? paint(color, '2', `  ${t.ts}`) : ''}\n${t.text ?? ''}\n\n`);
    else io.out(`${r.reply?.text ?? '(it has said nothing yet)'}\n`);
    return 0;
  }
  if (verb === 'wait') {
    const timeoutSec = flags.timeout && flags.timeout !== true ? Number(flags.timeout) : 60;
    const r = await io.run('agents.wait', { id, ...host, timeoutSec, ...(flags.until && flags.until !== true ? { until: flags.until } : {}), ...(flags.since && flags.since !== true ? { since: flags.since } : {}) }, { timeoutMs: (timeoutSec + 90) * 1000 });
    if (flags.json) json(r); else {
      io.out(`${paint(color, C[r.state] ?? '2', `${stateGlyph(r.state)} ${stateLabel(r.state)}`)}  ${who(r.agent)}${r.done ? '' : `  (still waiting after ${timeoutSec} s)`}\n`);
      if (r.reply?.text && (r.replied || r.state !== 'blocked')) io.out(`\n${r.reply.text}\n`);
      if (r.state === 'blocked') io.out(formatAsk(r, { color }).join('\n') + '\n');
      if (r.note) io.out(paint(color, '2', `${r.note}\n`));
    }
    return r.done ? 0 : 4;
  }
  if (verb === 'get') { const r = await io.run('agents.get', { id, ...host }); if (flags.json) json(r); else io.out(formatRow(r, { color }).join('\n') + '\n'); return 0; }
  if (verb === 'explain') {
    const r = await io.run('agents.explain', { id, ...host });
    if (flags.json) { json(r); return 0; }
    const e = r.evidence ?? {};
    io.out([
      ...formatRow(r.agent, { color }), '',
      `decided by ${r.decided.by}: ${r.decided.why}${r.decided.verified ? ` (${r.decided.verified})` : ''}`,
      `  engine      ${e.engine?.status ?? 'says nothing'}${e.engine?.waitsFor ? ` for: ${e.engine.waitsFor}` : ''}${e.engine?.since ? ` since ${e.engine.since}` : ''}`,
      `  report      ${e.report ? `${e.report.state}${e.report.event ? ` (${e.report.event})` : ''}${e.report.at ? ` at ${e.report.at}` : ''}, from ${e.report.source}` : 'none: nothing reports on this agent (drover integration status)'}`,
      `  transcript  ${e.transcript ? `written ${e.transcript.writtenAgoS} s ago${e.transcript.openTool ? `; open: ${e.transcript.openTool}` : ''}${e.transcript.pendingAsk ? `; asks: ${e.transcript.pendingAsk}` : ''}` : 'none read'}`,
      `  screen      ${e.screen ? (e.screen.error ? e.screen.error : `${e.screen.state}${e.screen.reason ? ` (${e.screen.reason})` : ''}`) : 'it has no terminal'}`,
      `the board ${r.boardReadsItsScreen.yes ? 'reads' : 'does not read'} its pane: ${r.boardReadsItsScreen.why}`,
      `a message goes by ${r.reach.aMessage.channel ?? 'nothing'}${r.reach.aMessage.refused ? ` (refused now: ${r.reach.aMessage.reason})` : ''}; a /command by ${r.reach.aCommand.channel ?? 'nothing'}${r.reach.aCommand.refused ? ` (refused now: ${r.reach.aCommand.reason})` : ''}`,
    ].join('\n') + '\n');
    return 0;
  }
  if (verb === 'seen') { const r = await io.run('agents.seen', { id, ...host }); if (flags.json) json(r); else io.out(`marked ${r.id} seen\n`); return 0; }
  if (verb === 'attach') {
    const r = await io.run('agents.attach', { id, ...host });
    const remote = r.routedTo?.host ?? (host.host && host.host !== 'local' ? host.host : null);
    if (flags.json || flags.print) { json({ ...r, commands: attachPlan(r, { remote, insideTmux: Boolean(io.env.TMUX) }).map((s) => s.argv) }); return 0; }
    for (const step of attachPlan(r, { remote, insideTmux: Boolean(io.env.TMUX) })) {
      const code = await io.exec(step.argv, { tty: Boolean(step.tty) });
      if (code !== 0 && step.argv[1] !== 'select-pane') { io.err(`${step.argv.join(' ')} exited ${code}\n`); return 1; }
    }
    return 0;
  }
  return usage('drover agent <verb> <agent>');
}

/** How an interrupt went, after the agent's name: through its engine (and which call), or Escape in its terminal. Nothing for a host that does not say. */
export function interruptPath(r) {
  if (r?.via === 'engine') return ` through its engine (${r.how ?? 'its own interrupt'})`;
  if (r?.via === 'pane' && r.how === 'keys') return ': its dialog denied with its own key in its terminal (no hook held the request any more)';
  if (r?.via === 'pane') return `: Escape in its terminal${r.fallback ? ` (its engine did not take it: ${r.fallback.why})` : ''}`;
  return '';
}

const WRITES = new Set(['agents.send', 'agents.answer', 'agents.keys', 'agents.interrupt', 'agents.seen', 'agents.report', 'agents.release']);

/**
 * The real io for agentCli. An op goes to the daemon when one answers (its board is already read, and a write is
 * recorded once, there); with no daemon, or one started before this checkout knew the op, it runs in this process,
 * which only then loads the op table, the secrets and the plugins.
 */
export async function realIo() {
  const { daemonEndpoint, callDaemon } = await import('./daemon-client.js');
  let here = null;
  const inProcess = async (op, args) => {
    if (!here) {
      const env = await import('./env.js');
      await env.loadEnvFile({ file: env.secretsFile() });
      const api = await import('./api.js');
      await api.loadPlugins();
      here = api;
    }
    return here.dispatchRecorded(op, args, { actor: 'cli' });
  };
  const run = async (op, args, { timeoutMs = 60_000, daemonOnly = false } = {}) => {
    const ep = await daemonEndpoint().catch(() => null);
    if (!ep) { if (daemonOnly) throw new Error('no daemon'); return inProcess(op, args); }
    try { return await callDaemon(ep, op, WRITES.has(op) && !args.actor ? { ...args, actor: 'cli' } : args, { timeoutMs }); }
    catch (e) {
      if (daemonOnly || !String(e?.message ?? '').includes(`unknown op ${op}`)) throw e;
      return inProcess(op, args);
    }
  };
  const close = async () => {
    if (!here) return;
    (await import('./remote.js')).stopAll();
    const codex = await import('./codex.js'); codex.sharedClient().stop(); codex.stopReadClient();
  };
  return {
    run, close, env: process.env, cwd: () => process.cwd(), tty: Boolean(process.stdout.isTTY), columns: process.stdout.columns,
    out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s),
    stdin: async () => { let s = ''; for await (const c of process.stdin) s += c; return s; },
    exec: (argv, { tty } = {}) => (tty
      ? new Promise((resolve) => { const p = spawn(argv[0], argv.slice(1), { stdio: 'inherit' }); p.on('exit', (c) => resolve(c ?? 1)); p.on('error', () => resolve(127)); })
      : Promise.resolve(spawnSync(argv[0], argv.slice(1), { stdio: 'ignore' }).status ?? 1)),
    tmuxInstall: async (snippet) => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const path = (await import('node:path')).default;
      const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME ?? '', '.config'), 'drover');
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, 'agents.tmux.conf');
      await writeFile(file, snippet);
      return file;
    },
  };
}
