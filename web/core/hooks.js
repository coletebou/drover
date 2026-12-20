// Drover's hook in Claude Code's and Codex's settings (docs/specs/2026-12-20-one-session.md): the entries that make
// a session report what it does to this machine's daemon, and answer its approvals and questions from any client.
//
// Three ways in, one command line (bin/drover-hook):
// - `drover hooks install` adds them to ~/.claude/settings.json (marked by the command, idempotent): every session on
//   the machine, started by hand, by a wrapper or by Drover;
// - with DROVER_LAUNCH_HOOKS=1, a plain Claude launch from Drover passes them with --settings (added to the user's own
//   hooks, as herder does) when the settings do not have them;
// - a settings file another tool writes (a dotfiles generator) adds the same entries at its source (hooks.status says
//   whether a session will get them).
// Codex 0.171 reads Claude-shaped hooks from ~/.codex/hooks.json and knows PermissionRequest, but whether a late
// decision closes its approval dialog is not verified, so its PermissionRequest only reports (never waits).
import { readFile, writeFile, rename, copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOOK_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drover-hook');
const MARK = /(^|\/)drover-hook(['"]?)(\s|$)/;

/**
 * The events Drover listens to. PermissionRequest waits for an answer (the daemon lets go after 3500 s; Claude's own
 * limit is the timeout here). The rest tell and go, a few milliseconds each (curl to loopback).
 */
export const EVENTS = {
  claude: {
    PermissionRequest: { wait: true, timeout: 3600, matcher: '*' },
    UserPromptSubmit: { timeout: 5 }, PreToolUse: { timeout: 5, matcher: '*' }, PostToolUse: { timeout: 5, matcher: '*' },
    Stop: { timeout: 5 }, StopFailure: { timeout: 5 }, SessionStart: { timeout: 5 }, SessionEnd: { timeout: 5 },
  },
  codex: {
    PermissionRequest: { timeout: 5, matcher: '*' },
    UserPromptSubmit: { timeout: 5 }, PreToolUse: { timeout: 5, matcher: '*' }, PostToolUse: { timeout: 5, matcher: '*' },
    Stop: { timeout: 5 }, SessionStart: { timeout: 5 }, SessionEnd: { timeout: 5 },
  },
};

const quote = (p) => (/^[A-Za-z0-9_./~:-]+$/.test(p) ? p : `'${String(p).replace(/'/g, `'\\''`)}'`);
export const commandFor = (engine, { wait = false, bin = HOOK_BIN } = {}) => `${quote(bin)} ${engine}${wait ? ' wait' : ''}`;
const isOurs = (h) => typeof h?.command === 'string' && MARK.test(h.command);

/** The hooks object for one engine: { Event: [{ matcher?, hooks: [{ type, command, timeout }] }] }. */
export function hookEntries(engine = 'claude', { bin = HOOK_BIN } = {}) {
  const out = {};
  for (const [ev, o] of Object.entries(EVENTS[engine] ?? {})) {
    out[ev] = [{ ...(o.matcher ? { matcher: o.matcher } : {}), hooks: [{ type: 'command', command: commandFor(engine, { wait: o.wait, bin }), timeout: o.timeout }] }];
  }
  return out;
}

/** What a Claude launch passes as --settings: the hooks alone (JSON, added to the user's own settings). */
export const launchSettings = ({ bin = HOOK_BIN } = {}) => JSON.stringify({ hooks: hookEntries('claude', { bin }) });

/** Where each engine's hooks live on this machine. */
export function settingsFile(engine, env = process.env) {
  if (engine === 'codex') return path.join(env.CODEX_HOME ?? path.join(env.HOME ?? '', '.codex'), 'hooks.json');
  return path.join(env.CLAUDE_CONFIG_DIR ?? path.join(env.HOME ?? '', '.claude'), 'settings.json');
}

async function readJson(file) {
  if (!existsSync(file)) return {};
  const raw = await readFile(file, 'utf8');
  if (!raw.trim()) return {};
  const v = JSON.parse(raw);   // a file that does not parse is never rewritten
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${file} is not a JSON object`);
  return v;
}

/** A settings object with our entries taken out (pure): every group keeps its other hooks; empty groups go. */
export function withoutOurs(settings) {
  const hooks = settings?.hooks && typeof settings.hooks === 'object' ? settings.hooks : null;
  if (!hooks) return settings ?? {};
  const next = {};
  for (const [ev, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) { next[ev] = groups; continue; }
    const kept = groups.map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g)).filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (kept.length) next[ev] = kept;
  }
  return { ...settings, hooks: next };
}

/** A settings object with our entries in (pure, idempotent): old ones (another path) are replaced, others untouched. */
export function withOurs(settings, engine = 'claude', opts) {
  const base = withoutOurs(settings ?? {});
  const hooks = { ...(base.hooks ?? {}) };
  for (const [ev, groups] of Object.entries(hookEntries(engine, opts))) hooks[ev] = [...(Array.isArray(hooks[ev]) ? hooks[ev] : []), ...groups];
  return { ...base, hooks };
}

/** Which of our events a settings object has, and with which command: { installed, events: { Event: command } }. */
export function oursIn(settings, engine = 'claude') {
  const events = {};
  for (const [ev, groups] of Object.entries(settings?.hooks ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) for (const h of Array.isArray(g?.hooks) ? g.hooks : []) if (isOurs(h)) events[ev] = h.command;
  }
  const want = Object.keys(EVENTS[engine] ?? {});
  return { installed: want.every((ev) => events[ev]), partial: want.some((ev) => events[ev]) && !want.every((ev) => events[ev]), events };
}

async function writeAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  if (existsSync(file)) await copyFile(file, `${file}.drover-bak`);
  const tmp = `${file}.drover-${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/** Add Drover's hooks to an engine's settings file. { file, changed, events }. */
export async function install(engine = 'claude', { env = process.env, bin = HOOK_BIN } = {}) {
  if (!EVENTS[engine]) throw new Error(`unknown engine ${engine}: claude or codex`);
  const file = settingsFile(engine, env);
  const cur = await readJson(file);
  const next = withOurs(cur, engine, { bin });
  const changed = JSON.stringify(cur) !== JSON.stringify(next);
  if (changed) await writeAtomic(file, next);
  return { engine, file, changed, events: Object.keys(EVENTS[engine]), backup: changed && existsSync(`${file}.drover-bak`) ? `${file}.drover-bak` : null };
}

/** Take Drover's hooks out of an engine's settings file. */
export async function uninstall(engine = 'claude', { env = process.env } = {}) {
  const file = settingsFile(engine, env);
  if (!existsSync(file)) return { engine, file, changed: false };
  const cur = await readJson(file);
  const next = withoutOurs(cur);
  const changed = JSON.stringify(cur) !== JSON.stringify(next);
  if (changed) await writeAtomic(file, next);
  return { engine, file, changed };
}

/** Whether sessions on this machine report through the hook, per engine, and where from. */
export async function status({ env = process.env } = {}) {
  const out = { bin: HOOK_BIN, binExists: existsSync(HOOK_BIN), launches: env.DROVER_LAUNCH_HOOKS === '1' && env.DROVER_HOOKS !== '0' };
  for (const engine of Object.keys(EVENTS)) {
    const file = settingsFile(engine, env);
    try { out[engine] = { file, ...oursIn(await readJson(file), engine) }; }
    catch (e) { out[engine] = { file, installed: false, error: e.message }; }
  }
  return out;
}

/**
 * Whether a Claude launch should pass the hooks itself (--settings): on unless DROVER_HOOKS=0, and not when the
 * user's settings already have them (a hook twice is harmless, since one dialog is one request, but wasteful).
 */
export async function launchNeedsHooks({ env = process.env } = {}) {
  if (env.DROVER_HOOKS === '0') return false;
  try { return !oursIn(await readJson(settingsFile('claude', env)), 'claude').installed; } catch { return true; }
}
