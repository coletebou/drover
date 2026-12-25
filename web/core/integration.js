// `drover integration`: wire an agent's own hooks to Drover, so the agent says what it is doing and Drover reads
// its terminal only as a fallback (core/agent-reports.js).
//
// Claude Code: the drover-hooks plugin (integrations/claude-code/drover-hooks) is the same thing as a plugin
// (`/plugin install drover-hooks`). This installs its hooks into a settings file instead, for a machine that wants
// one command and no plugin: every entry runs the plugin's report.sh from this checkout. It only ever adds or removes
// entries whose command names that script; everything else in the file is left as it is, and the file is saved
// beside a dated copy of what it was.
import { readFile, writeFile, rename, copyFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir } from './paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOOK_SCRIPT = path.join(HERE, '..', '..', 'integrations', 'claude-code', 'drover-hooks', 'hooks', 'report.sh');
const MARK = 'drover-hooks/hooks/report.sh';

/** Claude Code event -> the word report.sh takes, and the tools it is for (a matcher), in the order they are written. */
export const CLAUDE_EVENTS = [
  ['SessionStart', 'start'], ['UserPromptSubmit', 'prompt'],
  ['PreToolUse', 'ask', 'AskUserQuestion|ExitPlanMode'], ['PostToolUse', 'answered', 'AskUserQuestion|ExitPlanMode'],
  ['PermissionRequest', 'permission'], ['Notification', 'notify'], ['Stop', 'stop'], ['StopFailure', 'failed'], ['SessionEnd', 'end'],
];

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * How long Claude Code lets a PermissionRequest hook run: on a machine that answers by request id (answersOn) the hook
 * waits there for any client's answer while the dialog stays usable in the pane; the daemon lets go first (3500 s).
 */
export const PERMISSION_TIMEOUT_S = 3600;

/** The hooks block for Claude Code's settings: { hooks: { <Event>: [{ matcher?, hooks: [{ type, command, async, timeout }] }] } }. */
export function claudeHooks(script = HOOK_SCRIPT) {
  const hooks = {};
  for (const [event, word, matcher] of CLAUDE_EVENTS) {
    // SessionEnd waits for its hook (the report is removed before the process goes). PermissionRequest runs in step,
    // because only a hook Claude Code waits for can answer: it is drawn while the hook runs, so it holds nothing, and
    // where answers are off it ends in milliseconds. The rest never hold a turn.
    const sync = event === 'SessionEnd' || event === 'PermissionRequest';
    hooks[event] = [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${shq(script)} ${word}`, ...(sync ? {} : { async: true }), timeout: event === 'PermissionRequest' ? PERMISSION_TIMEOUT_S : 5 }] }];
  }
  return { hooks };
}

/**
 * Answers by request id, per machine (docs/specs/2026-12-20-one-agent.md): while <state dir>/hook-answers exists, the
 * hook hands each permission dialog to this machine's daemon and prints the answer any client gives it by its id.
 * Off by default; `drover integration answers on` turns it on.
 */
export const answersFile = (env = process.env) => path.join(stateDir(env), 'hook-answers');
export const answersOn = (env = process.env) => existsSync(answersFile(env));
/** Turn answers by request id on or off on this machine. Returns { on, file, changed }. */
export async function setAnswers(on, { env = process.env, now = () => new Date() } = {}) {
  const file = answersFile(env);
  const was = existsSync(file);
  if (on && !was) { await mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await writeFile(file, `on since ${now().toISOString()}\n`, { mode: 0o600 }); }
  if (!on && was) await unlink(file).catch(() => {});
  return { on: Boolean(on), file, changed: Boolean(on) !== was };
}

export const claudeSettingsFile = (env = process.env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME ?? '', '.claude'), 'settings.json');

const isOurs = (group) => Array.isArray(group?.hooks) && group.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(MARK));

/** A settings object with Drover's hooks added (replacing any it had from an older checkout path) or removed. Pure. */
export function mergeClaudeHooks(settings, { script = HOOK_SCRIPT, remove = false } = {}) {
  const out = { ...(settings ?? {}) };
  const hooks = { ...(out.hooks ?? {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    if (kept.length) hooks[event] = kept; else delete hooks[event];
  }
  if (!remove) for (const [event, groups] of Object.entries(claudeHooks(script).hooks)) hooks[event] = [...(hooks[event] ?? []), ...groups];
  if (Object.keys(hooks).length) out.hooks = hooks; else delete out.hooks;
  return out;
}

/** Which of Drover's events a settings object already runs report.sh for. Pure. */
export function installedEvents(settings) {
  return CLAUDE_EVENTS.map(([event]) => event).filter((event) => (settings?.hooks?.[event] ?? []).some(isOurs));
}

async function readSettings(file) {
  if (!existsSync(file)) return { settings: {}, exists: false };
  const text = await readFile(file, 'utf8');
  try { return { settings: text.trim() ? JSON.parse(text) : {}, exists: true }; }
  catch (e) { throw new Error(`${file} is not plain JSON (${e.message}): add the hooks by hand from \`drover integration install claude --print\``); }
}

/**
 * Install (or remove) the hooks in a Claude Code settings file. Returns { file, changed, events, backup? }.
 * A file that is a symlink or generated by other tooling is the owner's to decide on: `print` shows the block to add.
 */
export async function installClaude({ file = claudeSettingsFile(), script = HOOK_SCRIPT, remove = false, now = () => new Date() } = {}) {
  if (!remove && !existsSync(script)) throw new Error(`the hook script is not at ${script}: run this from a Drover checkout`);
  const { settings, exists } = await readSettings(file);
  const next = mergeClaudeHooks(settings, { script, remove });
  const before = JSON.stringify(settings), after = JSON.stringify(next);
  if (before === after) return { file, changed: false, events: installedEvents(next) };
  await mkdir(path.dirname(file), { recursive: true });
  let backup = null;
  if (exists) { backup = `${file}.bak-drover-${now().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}`; await copyFile(file, backup); }
  const tmp = `${file}.drover-${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2) + '\n');
  await rename(tmp, file);
  return { file, changed: true, events: installedEvents(next), ...(backup ? { backup } : {}) };
}

/** Whether the hooks are in a settings file, without changing anything. */
export async function claudeStatus({ file = claudeSettingsFile() } = {}) {
  try { const { settings, exists } = await readSettings(file); const events = installedEvents(settings); return { file, exists, installed: events.length === CLAUDE_EVENTS.length, events, missing: CLAUDE_EVENTS.map(([e]) => e).filter((e) => !events.includes(e)) }; }
  catch (e) { return { file, exists: true, installed: false, events: [], error: e.message }; }
}

/** What any other agent runs to report: one line per moment, for its own hook, plugin or notify program. */
export const GENERIC = `Any agent can report its state. From its hook, plugin or notify program, run:

  drover agent report --state working            a turn started
  drover agent report --state blocked --message "<what it asks>"
  drover agent report --state idle               the turn ended
  drover agent report --state error              the turn failed
  drover agent release                           it exited

Inside tmux the agent is named by its pane ($TMUX_PANE) on its own; outside, pass --session <id>.
An argument the caller appends (a notify payload) is ignored.

Codex runs one notify program when a turn ends. If yours is free, in ~/.codex/config.toml:
  notify = ["drover", "agent", "report", "--state", "idle", "--event", "stop", "--agent", "codex"]
If it is taken, run that same command from the program you already have.
`;
