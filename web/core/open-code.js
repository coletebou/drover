// One-time codes for opening the web UI. `drover open` used to print and open <url>/#token=<the main token>: the
// daemon's long-lived secret landed in the terminal's scrollback, in a tmux capture of that pane, and in the
// transcript of any agent that ran the command. Now it asks the daemon for a code (with the token, over the API),
// prints and opens <url>/#code=<code>, and the page trades the code for the token once.
//
// A code is 192 random bits, works once, and is dead after 60 seconds whether or not it was used. It exists only in
// this daemon's memory (never on disk, in the log or in the truth file), stored as its hash. What a code is worth
// is what the token file is worth, so only the main token can mint one, and the redeem route is the only thing
// that takes it.
import { randomBytes, createHash } from 'node:crypto';

export const TTL_MS = 60_000;
const MAX_LIVE = 16;            // more unredeemed codes than anyone opens tabs in a minute: the oldest goes
const MAX_BAD_PER_MIN = 20;     // wrong codes per minute before the route answers 429 (a guess cannot succeed anyway)
export const _deps = { now: () => Date.now(), random: () => randomBytes(24).toString('base64url') };

const live = new Map();         // sha256(code) -> expiresAt
let bad = [];                   // times of recent wrong codes
const hash = (code) => createHash('sha256').update(code).digest('hex');
function sweep(now) { for (const [k, exp] of live) if (exp <= now) live.delete(k); }

/** A new code: { code, expiresAt (ISO) }. The caller has already been checked for the main token. */
export function mint() {
  const now = _deps.now();
  sweep(now);
  while (live.size >= MAX_LIVE) live.delete(live.keys().next().value);
  const code = _deps.random();
  live.set(hash(code), now + TTL_MS);
  return { code, expiresAt: new Date(now + TTL_MS).toISOString() };
}

export class OpenCodeError extends Error { constructor(message, status) { super(message); this.status = status; } }

/** Use a code: true once, for a live code. Throws OpenCodeError (400 malformed, 404 unknown/used/expired, 429 too many wrong ones). */
export function redeem(code) {
  const now = _deps.now();
  sweep(now);
  bad = bad.filter((t) => now - t < 60_000);
  if (bad.length >= MAX_BAD_PER_MIN) throw new OpenCodeError('too many wrong codes: wait a minute, then run drover open again', 429);
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(code)) throw new OpenCodeError('code must be the one-time code from drover open', 400);
  const k = hash(code);
  if (!live.has(k)) { bad.push(now); throw new OpenCodeError('this link expired or was already used: run drover open again', 404); }
  live.delete(k);
  return true;
}

/** For tests. */
export function _reset() { live.clear(); bad = []; }
export const _size = () => live.size;
