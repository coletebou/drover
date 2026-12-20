// iMessage through the imsg CLI (https://github.com/steipete/imsg) on a Mac, as the macOS user the daemon runs as.
//
//   DROVER_ASK_IMESSAGE_TO   the owner's handle (+17045550123 or an email): the only sender whose replies count
//   DROVER_ASK_IMSG          the imsg binary (default /opt/homebrew/bin/imsg)
//   DROVER_ASK_IMESSAGE_POLLS  off (or 0/no/false) to never send native polls; default on, used when imsg can
//
// Native polls: an ask with exactly one question that has options also goes out as a Messages poll, right after its
// text, when this imsg's rpc `status` lists poll.send (that needs imsg's injected bridge, `imsg launch`, and its
// pollPayloadMessage selector; the AppleScript transport cannot send a poll). The text always goes first and is the
// ask either way: a poll that cannot be sent (no bridge, an older imsg, a failed or slow send) is logged and the ask
// stays a plain text, answered by a reply as before. The owner's vote comes back through the same watch as a message
// with a `poll` object (kind vote, original_guid the poll's guid); it is read only under the same rules as a text
// reply (the owner's handle, the one-to-one chat, not this account), and only for a poll this channel sent (its guid,
// option ids and ask code kept in state/ask/imsg-polls.json), as a button press: ask:<code>:<q>:<o>, replyTo the
// poll's guid. A vote on any other poll carries no words and is ignored.
//
// One `imsg rpc --json` child does both directions: watch.subscribe for new messages (JSON-RPC notifications
// {method: "message", params: {message}}), and send, pinned to the AppleScript transport (imsg's IMCore bridge, when
// it is not injected, holds a send for about 150 s before falling back). A message counts as the owner's only when it
// is not from this account (is_from_me false), its sender is the owner's handle, and its chat is the one-to-one chat
// with that handle (a group's guid has ;+;). The account must not be the owner's own Apple ID: a text to yourself
// raises no alert and its replies could not be told from Drover's own (health refuses it).
//
// Only the one-to-one chat with the owner is read at all: other chats are never passed on or recorded.
// Another program may drive imsg as another macOS user (each user has its own Messages database); this one reads only
// the daemon user's. Two watchers on the same database collide, so nothing else should run imsg rpc as this user.
import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { envvar } from '../../envvars.js';
import { stateDir } from '../../paths.js';
import { e164 } from './sms.js';

export const NAME = 'imessage';
export const _deps = { spawn: nodeSpawn, execFile: nodeExecFile, env: process.env, platform: () => process.platform, exists: existsSync, stateDir: () => stateDir() };

/** A handle as compared: E.164 for a phone number, lower case for an email. */
export const handleOf = (s) => { const t = String(s ?? '').trim(); return t.includes('@') ? t.toLowerCase() : e164(t); };

const cfg = (env = _deps.env) => ({ to: handleOf(envvar('ASK_IMESSAGE_TO', env)), bin: envvar('ASK_IMSG', env) ?? '/opt/homebrew/bin/imsg', polls: !/^(off|0|no|false)$/i.test(String(envvar('ASK_IMESSAGE_POLLS', env) ?? '').trim()) });

export function missing(env = _deps.env) {
  const c = cfg(env);
  return [_deps.platform() !== 'darwin' && 'macOS (imsg runs only on a Mac)', !(/^\+\d{8,15}$/.test(c.to) || /^[^@\s]+@[^@\s]+$/.test(c.to)) && 'DROVER_ASK_IMESSAGE_TO', !_deps.exists(c.bin) && `the imsg binary (${c.bin})`].filter(Boolean);
}
export const configured = (env) => missing(env).length === 0;

/** The one-to-one chat's counterpart in a chat guid ("iMessage;-;+17045550123"), or null for a group or no guid. */
export function dmHandle(chatGuid) {
  const m = /^[^;]+;-;(.+)$/.exec(String(chatGuid ?? ''));
  return m ? handleOf(m[1]) : null;
}

// ---------------------------------------------------------------- native polls
// The polls this channel sent: poll guid -> { code, q, options: [{id, text}], ts }. Loaded at start(), written on
// every poll sent; a vote is read against it synchronously (readMessage). Kept for POLL_KEEP_MS, at most POLL_MAX.
const POLL_KEEP_MS = 14 * 24 * 3600_000, POLL_MAX = 500;
const polls = new Map();
const pollsFile = () => path.join(_deps.stateDir(), 'ask', 'imsg-polls.json');
async function loadPolls() {
  try {
    const o = JSON.parse(await readFile(pollsFile(), 'utf8'));
    for (const [g, p] of Object.entries(o ?? {})) if (p && typeof p.code === 'string' && Array.isArray(p.options)) polls.set(g, p);
  } catch { /* none yet */ }
}
async function savePolls() {
  const now = Date.now();
  for (const [g, p] of polls) if (!(now - Number(p.ts) < POLL_KEEP_MS)) polls.delete(g);
  while (polls.size > POLL_MAX) polls.delete(polls.keys().next().value);
  await mkdir(path.dirname(pollsFile()), { recursive: true, mode: 0o700 });
  const tmp = `${pollsFile()}.tmp`;
  await writeFile(tmp, JSON.stringify(Object.fromEntries(polls)) + '\n', { mode: 0o600 });
  await rename(tmp, pollsFile());
}
/** Test hook: forget (or seed) the polls this channel knows. */
export const _polls = polls;

/** The one question of these asks a poll can carry: one ask, one question, with options. Else null. */
export function pollFor(asks) {
  if (!Array.isArray(asks) || asks.length !== 1) return null;
  const a = asks[0];
  if (!a?.code || !Array.isArray(a.questions) || a.questions.length !== 1) return null;
  const opts = a.questions[0].options ?? [];
  return opts.length >= 2 ? { code: a.code, q: 0, question: a.questions[0].question, options: opts } : null;
}

/**
 * The owner's selection in a vote row, as { code, q, o, text }, for a poll this channel sent; else null. A vote row
 * carries the full snapshot of selections (`votes`); a removed one does not count. The row itself is already the
 * owner's (readMessage checks it first), and this account never votes, so in the one-to-one chat every selection is
 * the owner's: entries naming the owner are preferred, entries naming no one or a form of the handle imsg did not
 * normalize are read too. The latest selection is the one read.
 */
export function pollVote(poll, owner) {
  if (!poll || poll.kind !== 'vote') return null;
  const sent = polls.get(String(poll.original_guid ?? poll.poll_guid ?? ''));
  if (!sent) return null;
  const all = (Array.isArray(poll.votes) ? poll.votes : poll.vote ? [poll.vote] : []).filter((v) => v && String(v.event_type ?? 'selected') !== 'removed');
  const named = all.filter((v) => v.participant && handleOf(v.participant) === owner);
  for (const v of (named.length ? named : all).reverse()) {
    let o = sent.options.findIndex((x) => x.id && x.id === v.option_id);
    if (o < 0 && v.option_text) o = sent.options.findIndex((x) => x.text === v.option_text);
    if (o >= 0) return { code: sent.code, q: sent.q, o, text: sent.options[o].text, pollGuid: String(poll.original_guid ?? poll.poll_guid) };
  }
  return null;
}

/** A watched message as the router reads it. */
export function readMessage(m, { env = _deps.env } = {}) {
  const owner = cfg(env).to;
  const sender = handleOf(m?.sender);
  const dm = dmHandle(m?.chat_guid);
  const fromMe = m?.is_from_me === true || m?.is_from_me === 1;
  const why = fromMe ? 'sent by this account' : !owner || sender !== owner ? 'not the owner\'s handle' : dm !== owner ? 'not the one-to-one chat with the owner' : null;
  const base = { channel: NAME, verified: !why, reason: why, sender: `imsg:${sender || '?'}`, text: typeof m?.text === 'string' ? m.text : '', providerMessageId: `imsg:${m?.guid ?? m?.id ?? ''}`, replyTo: m?.reply_to_guid ? `imsg:${m.reply_to_guid}` : null, button: null, rowid: Number(m?.id) || null, fromMe };
  // A vote on one of our polls reads as a press of that option's button. Anything else poll-shaped (a poll someone
  // else made, a vote we cannot place, a vote taken back) has no words, so the router records it and reads nothing.
  if (m?.poll) {
    const v = why ? null : pollVote(m.poll, owner);
    return v ? { ...base, text: v.text, replyTo: `imsg:${v.pollGuid}`, button: { id: null, data: `ask:${v.code}:${v.q}:${v.o}` } } : { ...base, text: '' };
  }
  return base;
}

// ---------------------------------------------------------------- the rpc child
class Rpc {
  constructor({ bin, log, onMessage, sinceRowid }) {
    Object.assign(this, { bin, log, onMessage, sinceRowid });
    this.next = 1; this.waiting = new Map(); this.child = null; this.buf = ''; this.stopped = false; this.backoff = 1000; this.ready = null; this.subscribed = false; this.canPoll = null;
  }
  start() {
    if (this.stopped) return;
    const child = _deps.spawn(this.bin, ['rpc', '--json'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { this.buf += d; let i; while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (line.trim()) this.#line(line); } });
    child.stderr.on('data', (d) => this.log('imsg', String(d).trim().slice(0, 300)));
    child.on('error', (e) => this.log('imsg spawn', e.message));
    child.on('exit', (code) => {
      for (const w of this.waiting.values()) w.reject(new Error(`imsg rpc exited (${code})`));
      this.waiting.clear(); this.child = null; this.ready = null; this.subscribed = false; this.canPoll = null;
      if (this.stopped) return;
      this.log('imsg rpc exited', code, `restarting in ${this.backoff / 1000} s`);
      setTimeout(() => this.start(), this.backoff).unref?.();
      this.backoff = Math.min(60_000, this.backoff * 2);
    });
    const params = { attachments: false, include_reactions: false, ...(this.sinceRowid ? { since_rowid: this.sinceRowid } : {}) };
    // No watch, no channel: sending a question nobody can read the answer to helps no one. A failed subscribe restarts
    // the child (with its backoff), which subscribes again.
    this.ready = this.request('watch.subscribe', params, { timeoutMs: 30_000 }).then(() => { this.backoff = 1000; this.subscribed = true; }, (e) => { this.log('imsg watch.subscribe failed', e.message); try { child.kill('SIGTERM'); } catch { /* gone */ } });
  }
  #line(line) {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.id !== undefined && m.id !== null && this.waiting.has(m.id)) {
      const w = this.waiting.get(m.id); this.waiting.delete(m.id);
      // The JSON-RPC error code rides along: -32001 on a send means no receipt, and such a send is never retried.
      if (m.error) w.reject(Object.assign(new Error(`imsg ${w.method}: ${String(m.error.message ?? 'error').slice(0, 200)}`), { code: m.error.code ?? null })); else w.resolve(m.result);
      return;
    }
    if (m.method === 'message' && m.params?.message) { try { this.onMessage(m.params.message); } catch (e) { this.log('imsg message', e.message); } }
    else if (m.method === 'error') this.log('imsg error', JSON.stringify(m.params ?? {}).slice(0, 300));
  }
  request(method, params = {}, { timeoutMs = 45_000 } = {}) {
    if (!this.child) return Promise.reject(new Error('imsg rpc is not running'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting.delete(id); reject(new Error(`imsg ${method}: no answer in ${timeoutMs / 1000} s`)); }, timeoutMs);
      t.unref?.();
      this.waiting.set(id, { method, resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  stop() { this.stopped = true; try { this.child?.kill('SIGTERM'); } catch { /* gone */ } }
}

let rpc = null;
const cursorFile = () => path.join(_deps.stateDir(), 'ask', 'imsg-rowid');

/**
 * Watch for the owner's replies (the hub, on a Mac). onInbound gets readMessage() of every new message; the last
 * rowid seen is kept on disk so a restart replays what came in while it was down. Returns stop().
 */
export async function start(onInbound, { log = () => {}, env = _deps.env } = {}) {
  if (rpc) return () => {};
  let since = null;
  try { since = Number((await readFile(cursorFile(), 'utf8')).trim()) || null; } catch { /* first run */ }
  await loadPolls();
  // The highest rowid ever queued, kept only in memory: it drops a duplicate or stale replay notification (imsg's
  // own internal reconnect can redeliver one) without waiting on the chain below. It is not what gets persisted.
  let highest = since ?? 0;
  // Every message is handed to onInbound, and the cursor advanced, strictly in the order messages arrived: chaining
  // onto this one promise is what keeps a later reply from ever being checkpointed before an earlier one finishes.
  let chain = Promise.resolve();
  const onMessage = (m) => {
    const r = readMessage(m, { env });
    if (!r.rowid || r.rowid <= highest) return; // no new rowid: already queued or already finished
    highest = r.rowid;
    // Only the one-to-one chat with the owner is read. Every other chat is this account's own business: never passed
    // on, never recorded (a Telegram bot's or an SMS number's strangers are recorded as untrusted; these are not).
    const isOwner = !r.fromMe && dmHandle(m?.chat_guid) === cfg(env).to;
    chain = chain.then(async () => {
      if (isOwner) {
        // A handler that throws on every call must not wedge the channel forever: log it and still advance (the
        // router dedupes a replay by provider message id, so holding the cursor back would not get it answered).
        try { await onInbound(r); } catch (e) { log('imsg onInbound', e.message); }
      }
      // Only once this message's processing has settled does the cursor move: the value persisted to disk, and the
      // since_rowid a restarted child subscribes with, must be the last rowid whose processing finished, never one
      // still in flight behind a slow send or a busy router lock.
      if (rpc) rpc.sinceRowid = r.rowid;
      await mkdir(path.dirname(cursorFile()), { recursive: true, mode: 0o700 });
      const tmp = `${cursorFile()}.tmp`;
      await writeFile(tmp, `${r.rowid}\n`, { mode: 0o600 });
      await rename(tmp, cursorFile());
    }).catch((e) => { log('imsg cursor', e.message); });
  };
  rpc = new Rpc({ bin: cfg(env).bin, log, onMessage, sinceRowid: since });
  rpc.start();
  return () => { rpc?.stop(); rpc = null; };
}

const POLL_RECHECK_MS = 10 * 60_000;
/**
 * Whether this imsg child can send a native poll now: its rpc `status` lists poll.send. A yes holds for the child's
 * life; a no is asked again after POLL_RECHECK_MS (the bridge may be launched later), and logged once per child.
 */
async function canPoll(r) {
  const now = Date.now();
  if (r.canPoll === null || (r.canPoll.ok === false && now - r.canPoll.at >= POLL_RECHECK_MS)) {
    const at = now;
    const ok = await r.request('status', {}, { timeoutMs: 10_000 }).then((s) => Array.isArray(s?.methods) && s.methods.includes('poll.send'), (e) => { r.log('imsg status', e.message); return false; });
    if (!ok && !r.pollNoted) { r.pollNoted = true; r.log('imsg: no native polls (poll.send is not available: it needs imsg launch and an imsg with polls); asks go as text only'); }
    r.canPoll = { ok, at };
  }
  return r.canPoll.ok;
}

/**
 * The ask's question as a native poll, after its text. Never throws: the text already went, and it is the ask. A
 * reminder repeats a text, never a poll (the first poll still stands).
 */
async function sendPoll(r, c, asks, kind) {
  const p = c.polls && (kind === 'ask' || kind === 'escalation' || kind === undefined) ? pollFor(asks) : null;
  if (!p || !(await canPoll(r))) return null;
  try {
    const res = await r.request('poll.send', { chat_identifier: c.to, question: `${p.code}: ${p.question}`.slice(0, 300), options: p.options, suppress_comment: true }, { timeoutMs: 30_000 });
    const guid = res?.guid ?? res?.message_id;
    if (!guid) { r.log('imsg poll.send returned no guid; the ask stays text only'); return null; }
    const sentOpts = Array.isArray(res?.poll?.options) ? res.poll.options : [];
    const options = p.options.map((text, i) => ({ id: typeof sentOpts[i]?.id === 'string' ? sentOpts[i].id : null, text }));
    polls.set(String(guid), { code: p.code, q: p.q, options, ts: Date.now() });
    await savePolls().catch((e) => r.log('imsg polls file', e.message));
    return String(guid);
  } catch (e) {
    r.log('imsg poll.send failed; the ask stays text only', e.message);
    return null;
  }
}

/** Send one iMessage to the owner (and, for one ask with options, a native poll after it). Returns { providerId }. */
export const carriesFiles = true;

/**
 * The text, then each of a direct page's files as an attachment of its own (imsg's send takes one file). Once the
 * text is out, a file that fails is reported in fileErrors, never thrown: the page is not sent again. A send with no
 * receipt (imsg's -32001, retry_safe false) may still have gone, so it is reported as that and never retried.
 */
export async function send({ text, asks = [], kind, files = [] }, { env = _deps.env } = {}) {
  const c = cfg(env);
  if (!rpc) throw new Error('imsg is not running on this host (only the hub sends iMessages)');
  await rpc.ready;
  if (!rpc.subscribed) throw new Error('imsg is not watching for replies (watch.subscribe failed), so no question goes out on iMessage');
  const r = await rpc.request('send', { to: c.to, text, service: 'imessage', transport: 'applescript' }, { timeoutMs: 60_000 });
  const id = r?.guid ?? r?.rowid ?? r?.id ?? r?.message_id ?? '';
  const ids = id ? [`imsg:${id}`] : [];
  const pollGuid = await sendPoll(rpc, c, asks, kind);
  if (pollGuid) ids.push(`imsg:${pollGuid}`);
  const fileErrors = [];
  for (const f of files) {
    try {
      const m = await rpc.request('send', { to: c.to, file: f.path, service: 'imessage', transport: 'applescript' }, { timeoutMs: 90_000 });
      const fid = m?.guid ?? m?.rowid ?? m?.id ?? '';
      if (fid) ids.push(`imsg:${fid}`);
    } catch (e) {
      fileErrors.push({ name: f.name, error: Number(e?.code) === -32001 ? 'sent with no receipt from Messages (it may have arrived; not sent again)' : String(e?.message ?? e).slice(0, 200) });
    }
  }
  return { providerId: `imsg:${id}`, messageIds: ids, ...(pollGuid ? { poll: `imsg:${pollGuid}` } : {}), ...(files.length ? { fileErrors } : {}) };
}

const run = (bin, args, timeoutMs) => new Promise((resolve, reject) => {
  _deps.execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (e, stdout) => (e ? reject(e) : resolve(String(stdout))));
});

/**
 * The complete handles `imsg account` names (its "Account:" line and its "Aliases:" line), one per element. Split on
 * commas and newlines, never on plain whitespace, so a phone number's own spaces ("+1 (500) 555-0123") stay one
 * token and two aliases on the same line can never run together into one longer digit string.
 */
function accountHandles(out) {
  const text = String(out ?? '');
  // Emails as whole tokens wherever they stand, whatever labels the line; the rest per item with any "Label:" off.
  const emails = (text.match(/[^\s,;:<>()"']+@[^\s,;:<>()"']+/g) ?? []).map((e) => e.replace(/\.+$/, ''));
  const items = text.split('\n').map((line) => line.replace(/^\s*[A-Za-z][A-Za-z ]*:\s*/, ''))
    .flatMap((line) => line.split(',')).map((tok) => tok.trim()).filter((tok) => tok && !tok.includes('@'));
  return [...emails, ...items];
}

/** Whether a handle named by `imsg account` is the same handle as the owner's: a whole-token match, never a substring. */
function sameHandle(handle, owner) {
  if (handle.includes('@') || owner.includes('@')) return handle.includes('@') && owner.includes('@') && handle.toLowerCase() === owner.toLowerCase();
  const hd = handle.replace(/[^\d]/g, ''), od = owner.replace(/[^\d]/g, '');
  return hd.length >= 10 && od.length >= 10 && hd.slice(-10) === od.slice(-10);
}

/**
 * Health: imsg answers `account`, and that account is not the owner's own (a self-chat would raise no alert and
 * leave replies unverifiable). Handles are compared whole (never as a substring of the raw text, which would call a
 * bot-owner@example.com account the owner's own owner@example.com, or match two phone numbers run together on one
 * line). The aliases are compared, never returned.
 */
export async function health({ env = _deps.env } = {}) {
  const miss = missing(env);
  if (miss.length) return { ok: false, configured: false, missing: miss };
  const c = cfg(env);
  let out;
  try { out = await run(c.bin, ['account'], 15_000); } catch (e) { return { ok: false, configured: true, error: `imsg account failed: ${String(e.message).slice(0, 200)}` }; }
  if (!out.trim()) return { ok: false, configured: true, error: 'Messages is signed out of iMessage on this account (imsg account printed nothing)' };
  const mine = accountHandles(out).some((h) => sameHandle(h, c.to));
  if (mine) return { ok: false, configured: true, error: 'this Mac account\'s iMessage is the owner\'s own Apple ID: a text to the owner would be a note to self. Sign it into another Apple ID, or run the daemon as another macOS user' };
  return { ok: true, configured: true, watching: Boolean(rpc?.child) };
}
