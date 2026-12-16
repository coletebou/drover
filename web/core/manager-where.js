// Where the fleet manager lives, remembered. A board finds the manager by looking for a live OpenClaw session in
// each host's row, so a board built while that host's read failed had no manager and no host: every client then
// sent the manager's ops to its own daemon, which has no manager and answered "session not found". The host a
// manager was last seen on is kept here (in memory and in the state dir, so a restarted daemon still knows), and
// the board, and the routing of manager ops that name no host (core/api.js), read it.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { stateDir } from './paths.js';

export const _deps = { file: () => path.join(stateDir(), 'manager-host.json'), now: () => Date.now() };

let last = null;      // { host, status, seenAt }
let loaded = false, writtenAt = 0;

/** What was last seen: { host, status, seenAt (ISO) } or null. Reads the state dir once. */
export async function get() {
  if (!loaded) {
    loaded = true;
    try {
      const d = JSON.parse(await readFile(_deps.file(), 'utf8'));
      if (!last && typeof d?.host === 'string' && d.host && typeof d.seenAt === 'string') last = { host: d.host, status: d.status ?? null, seenAt: d.seenAt };
    } catch { /* never seen, or unreadable: the next sighting writes it */ }
  }
  return last;
}

/** A live manager was seen on host (in a fresh read). The file is rewritten when the host changes, or once a minute. */
export async function seen(host, { status = null, at = _deps.now() } = {}) {
  if (typeof host !== 'string' || !host) return last;
  await get();
  const prev = last;
  last = { host, status, seenAt: new Date(at).toISOString() };
  if (!prev || prev.host !== host || at - writtenAt >= 60_000) {
    writtenAt = at;
    try { await mkdir(path.dirname(_deps.file()), { recursive: true, mode: 0o700 }); await writeFile(_deps.file(), JSON.stringify(last) + '\n', { mode: 0o600 }); } catch { /* memory still has it */ }
  }
  return last;
}

/** For tests. */
export function _reset() { last = null; loaded = false; writtenAt = 0; }
