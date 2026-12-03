// Antigravity CLI adapter (agy, https://antigravity.google/product/antigravity-cli). Google moved personal Google AI
// plans (Free, Pro, Ultra) off the Gemini CLI to this CLI. Drover starts it in a tmux window only: an interactive `agy`
// session in cwd with the prompt as its first input (--prompt-interactive). It bills the Google login on that host
// (agy keeps it in the OS keyring); Drover passes no API key and no credential pool entry reaches it. `agy usage` on
// the host shows whether that login is live and how much of its quota is left.
//
// agy 1.5.22 parses Go-style flags, so every value is passed as --flag=value: a prompt that starts with a dash stays
// a prompt. It asks "Do you trust the contents of this project?" when it starts in a folder that is not in
// trustedWorkspaces (core/trust.js writes it there first).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { envvar } from './envvars.js';

export const ENGINE = 'antigravity';

/** The agy executable: DROVER_AGY_BIN, else `agy` on the PATH. */
export const agyBin = (env = process.env) => envvar('AGY_BIN', env)?.trim() || 'agy';

/** The agy executable as it would run with this PATH: an absolute path, or null when there is none. */
export function findBin(PATH, env = process.env) {
  const bin = agyBin(env);
  if (path.isAbsolute(bin)) return existsSync(bin) ? bin : null;
  for (const d of String(PATH ?? '').split(path.delimiter)) {
    if (!d) continue;
    const f = path.join(d, bin);
    if (existsSync(f)) return f;
  }
  return null;
}

/**
 * The tmux window's argv: agy, the profile's argv, --model, --effort, then --conversation to resume (the prompt is
 * dropped) or --prompt-interactive with the prompt. agy runs in the window's cwd; it has no workspace flag.
 */
export function interactiveArgv(profile, { model, effort, prompt, resume, env = process.env } = {}) {
  const argv = [agyBin(env), ...(profile?.argv ?? [])];
  if (model) argv.push(`--model=${model}`);
  if (effort) argv.push(`--effort=${effort}`);
  if (resume) { argv.push(`--conversation=${resume}`); return argv; }
  if (prompt) argv.push(`--prompt-interactive=${prompt}`);
  return argv;
}
