// The budget check a launch on a `budget` profile asks (profiles.json "budget"): `agent-budget pick`, run on the host
// where the agent will run. It answers which route has room (a consumer subscription first, rotated by remaining
// limits, Bedrock last) as one of three things this module tells apart, so core/launch.js never guesses:
//   pick    exit 0, a route with its engine and Drover profile (and the pool credential for a Bedrock route);
//   none    exit 3, nothing fits: the launch is refused, never moved to Bedrock quietly;
//   failed  the script is missing, errored, timed out or answered something unreadable: the profile's fallbackProfile.
// Nothing here reads or returns a credential value; the answer names a route, a profile and `auto` or nothing.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { envvar } from './envvars.js';

/** The engines Drover can launch that agent-budget may route to, in the order it is asked. */
export const BUDGET_ENGINES = ['claude', 'codex', 'cursor', 'antigravity'];
/** The budget engines that run in a tmux window only: a headless launch never asks for them. */
export const TMUX_ONLY_ENGINES = ['cursor', 'antigravity'];
/** How long the check may run before the launch falls back (agent-budget reads usage over the network). */
export const BUDGET_TIMEOUT_MS = 60_000;
const CLASS_RE = /^[a-z][a-z-]{0,20}$/;
/** Exit code agent-budget uses for "nothing fits". */
const EXIT_NONE = 3;

/** The agent-budget executable: DROVER_AGENT_BUDGET_BIN (a leading ~ is this user's home), else ~/.dotfiles/scripts/agent-budget. */
export function budgetBin(env = process.env) {
  const own = envvar('AGENT_BUDGET_BIN', env);
  const home = env.HOME || process.env.HOME || '';
  if (own) return own.replace(/^~(?=$|\/)/, home);
  return path.join(home, '.dotfiles', 'scripts', 'agent-budget');
}

/** A profile's budget class (its `budget` field): a short lowercase word such as important or grunt. */
export function checkClass(profileId, value) {
  if (typeof value !== 'string' || !CLASS_RE.test(value)) throw new Error(`profile ${profileId}: budget must be a class name such as "important" or "grunt"`);
  return value;
}

const text = (b) => String(b ?? '').slice(0, 400).replace(/\s+/g, ' ').trim();

/**
 * Run the check. `engines` are the routes' engines this launch can take; `repo` is the launch directory (a work repo
 * limits the answer to Bedrock inside agent-budget). Resolves, never rejects:
 *   { status: 'pick', pick: { route, engine, profile, credential, reason } }
 *   { status: 'none', reason }
 *   { status: 'failed', reason }
 */
export function runBudget({ cls, engines, repo, env = process.env }) {
  const bin = budgetBin(env);
  const timeoutMs = Number(envvar('AGENT_BUDGET_TIMEOUT_MS', env)) > 0 ? Number(envvar('AGENT_BUDGET_TIMEOUT_MS', env)) : BUDGET_TIMEOUT_MS;
  const args = ['pick', '--class', cls, '--engines', engines.join(','), ...(repo ? ['--repo', repo] : []), '--json'];
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1 << 20, env, windowsHide: true }, (err, stdout, stderr) => {
      let body = null;
      try { body = JSON.parse(String(stdout ?? '')); } catch { /* handled by status below */ }
      if (err) {
        if (err.code === EXIT_NONE) return resolve({ status: 'none', reason: text(body?.reason) || 'agent-budget reports no route has room' });
        if (err.killed || err.signal) return resolve({ status: 'failed', reason: `agent-budget did not answer within ${Math.round(timeoutMs / 1000)} s` });
        if (err.code === 'ENOENT' || err.code === 'EACCES') return resolve({ status: 'failed', reason: `agent-budget is not runnable at ${bin} (${err.code})` });
        return resolve({ status: 'failed', reason: `agent-budget exited ${err.code}${text(stderr) ? `: ${text(stderr)}` : ''}` });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return resolve({ status: 'failed', reason: 'agent-budget printed no JSON answer' });
      if (body.route === null) return resolve({ status: 'none', reason: text(body.reason) || 'agent-budget reports no route has room' });
      const { route, engine, profile, credential, reason } = body;
      if (typeof route !== 'string' || !route || typeof engine !== 'string' || typeof profile !== 'string' || !profile) return resolve({ status: 'failed', reason: 'agent-budget answered without a route, engine and profile' });
      if (!engines.includes(engine)) return resolve({ status: 'failed', reason: `agent-budget picked engine ${engine}, which this launch did not allow (${engines.join(', ')})` });
      return resolve({ status: 'pick', pick: { route, engine, profile, credential: credential === 'auto' ? 'auto' : null, reason: text(reason) } });
    });
  });
}
