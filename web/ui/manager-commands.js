// The manager's settings commands, parsed once for every client that has a composer (the TUI, the web chat): /model,
// /effort (also /think and /thinking, and the gateway's /think:<level> spelling) and /settings. They never reach the
// manager as chat text: a client turns them into the openclaw.settings ops (core/manager-settings.js) and shows the
// answer as a local note. Pure: no daemon, no DOM.

export const MODEL_WORDS = ['model'];
export const EFFORT_WORDS = ['effort', 'think', 'thinking'];
/** Every command word this module owns, for completion. */
export const SETTINGS_COMMAND_WORDS = ['/model', '/effort', '/think', '/thinking', '/settings'];
export const RESET_WORDS = ['default', 'reset', 'inherit', 'clear'];
const MAX_ARG = 200;

export const SETTINGS_USAGE = [
  '/model                      this conversation\'s model, the default, and the choices',
  '/model <name>               use that model in this conversation only (provider/id, a unique id or part of one)',
  '/effort <level>             same for the effort (also /think and /thinking); off minimal low medium high xhigh adaptive max ultra',
  '/model default              clear the override: this conversation inherits the default again (/effort default likewise)',
  '/settings                   DEFAULT, EFFECTIVE and whether an override is active',
  '/settings default model <name>      change the manager\'s default model (saved; survives drover manager setup)',
  '/settings default effort <level>    change the default effort',
  '/settings default reset [model|effort|all]   put the saved default(s) back to the install template',
].join('\n');

const isReset = (s) => RESET_WORDS.includes(String(s).toLowerCase());

/**
 * One composer line -> null when it is not one of these commands, else
 *   { kind: 'show' } | { kind: 'help' }
 *   { kind: 'set', scope: 'session' | 'default', model? , effort? }   (model/effort may be 'default': clear the override)
 *   { kind: 'reset', scope, what }
 *   { kind: 'error', message }
 */
export function parseSettingsCommand(line) {
  const m = /^\/(model|effort|think|thinking|settings)(?::|\s|$)\s*([\s\S]*)$/i.exec(String(line ?? '').trim());
  if (!m) return null;
  const word = m[1].toLowerCase(); const rest = m[2].trim();
  if (rest.length > MAX_ARG) return { kind: 'error', message: `that is too long for a ${word}; ${MAX_ARG} characters at most` };
  if (word === 'model' || EFFORT_WORDS.includes(word)) {
    const field = word === 'model' ? 'model' : 'effort';
    if (!rest) return { kind: 'show' };
    if (/^(help|\?)$/i.test(rest)) return { kind: 'help' };
    return { kind: 'set', scope: 'session', [field]: isReset(rest) ? 'default' : rest };
  }
  // /settings ...
  if (!rest) return { kind: 'show' };
  const [sub, ...tail] = rest.split(/\s+/);
  const s = sub.toLowerCase();
  if (s === 'help' || s === '?') return { kind: 'help' };
  if (s === 'reset') return { kind: 'reset', scope: 'session', what: tail[0] ? tail[0].toLowerCase() : 'all' };
  if (s !== 'default') return { kind: 'error', message: `/settings takes default, reset or help, not "${sub}"` };
  if (!tail.length) return { kind: 'show' };
  const [what, ...arg] = tail; const w = what.toLowerCase(); const value = arg.join(' ').trim();
  if (w === 'reset') return { kind: 'reset', scope: 'default', what: (arg[0] ?? 'all').toLowerCase() };
  if (w === 'model' || EFFORT_WORDS.includes(w)) {
    if (!value) return { kind: 'error', message: `/settings default ${w} needs a value; /${w === 'model' ? 'model' : 'effort'} alone lists the choices` };
    return { kind: 'set', scope: 'default', [w === 'model' ? 'model' : 'effort']: value };
  }
  return { kind: 'error', message: `/settings default takes model <name>, effort <level> or reset, not "${what}"` };
}

/** The op and arguments for a parsed command (thread and host are the caller's). */
export function settingsOp(cmd) {
  if (cmd.kind === 'show') return { op: 'openclaw.settings', args: {} };
  if (cmd.kind === 'set') { const { kind: _k, ...args } = cmd; return { op: 'openclaw.settings.set', args }; }
  if (cmd.kind === 'reset') return { op: 'openclaw.settings.reset', args: { scope: cmd.scope, what: cmd.what } };
  return null;
}

/** What to say after the op answered: the daemon's own plain-text view, framed by what was done. */
export function settingsReply(cmd, r) {
  if (!r?.configured && r?.configured === false) return `no manager on ${r.host ?? 'this host'}${r.reason ? `: ${r.reason}` : ''}`;
  const body = r?.text ?? '';
  if (cmd.kind === 'show') return `${body}\n\n/model <name> and /effort <level> change this conversation only; /settings help lists the rest`;
  if (cmd.kind === 'reset') return `${cmd.scope === 'default' ? 'defaults put back to the install template and applied' : 'override cleared for this conversation'}\n${body}`;
  if (cmd.scope === 'default') return `default changed: saved, and applied to the live config\n${body}`;
  const changed = r?.changed?.length ? r.changed.join(' and ') : null;
  return `${changed ? `${changed} ${changed.includes(' and ') ? 'are' : 'is'} now set for this conversation only` : 'nothing changed in this conversation'}\n${body}`;
}

/** Tab completion for the argument of a settings command: the matching candidates, given the typed partial. */
export function completeSettingsArg(line, { models = [], efforts = [] } = {}) {
  const m = /^(\/(?:model|effort|think|thinking))\s+(\S*)$/i.exec(line);
  const d = /^(\/settings)\s+(?:(default)\s+(?:(model|effort|think|thinking)\s+(\S*)|(\S*))|(\S*))$/i.exec(line);
  const norm = (s) => s.toLowerCase();
  // Models match anywhere in the name ("luna" finds amazon-bedrock-mantle/openai.gpt-6-luna); everything else by its start.
  const pick = (cands, partial, anywhere = false) => {
    const p = norm(partial);
    return [...new Set(cands.filter((c) => (anywhere ? norm(c).includes(p) : norm(c).startsWith(p))))];
  };
  if (m) { const isModel = norm(m[1]) === '/model'; return { prefix: m[1], partial: m[2], matches: pick(['default', ...(isModel ? models : efforts)], m[2], isModel) }; }
  if (d) {
    if (d[3] !== undefined) { const isModel = norm(d[3]) === 'model'; return { prefix: `/settings default ${d[3]}`, partial: d[4], matches: pick(isModel ? models : efforts, d[4], isModel) }; }
    if (d[5] !== undefined) return { prefix: '/settings default', partial: d[5], matches: pick(['model', 'effort', 'reset'], d[5]) };
    if (d[6] !== undefined) return { prefix: '/settings', partial: d[6], matches: pick(['default', 'reset', 'help'], d[6]) };
  }
  return null;
}
