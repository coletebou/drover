// The single source of truth: ~/.dotfiles/claude/drover-events.jsonl plus its daily segments in
// claude/drover-events/<YYYY-MM-DD>.jsonl, append-only. State is a fold over the events of every file.
// Nothing here rewrites a line.
import { appendFile, copyFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants, existsSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { envvar } from './envvars.js';
import { uuidv7 } from './ids.js';
import { stateDir } from './paths.js';
import { ownerActor } from './owner.js';
import * as plugins from './plugins.js';
import { validateAskEvent } from './ask/model.js';
import { SEGMENT_RE, segmentDir, segmentFor, segmentNames, segmented, storeFiles as storeFilesOf } from './segments.js';

export { SEGMENT_RE, segmentDir, segmentFor, segmented };
/** Every file of a truth file, oldest first: the base, then each segment by day. */
export const storeFiles = (file = EVENTS_PATH) => storeFilesOf(file);

export const DOTFILES = envvar('DOTFILES') ?? path.join(process.env.HOME, '.dotfiles');
const EVENTS_OVERRIDE = envvar('EVENTS');
export const EVENTS_PATH = EVENTS_OVERRIDE ?? path.join(DOTFILES, 'claude', 'drover-events.jsonl');
// The truth file's name before the rename. Boxes still on the old code keep
// appending there until they dotsync; see syncLegacyEvents.
export const LEGACY_EVENTS_PATH = path.join(DOTFILES, 'claude', 'apx-events.jsonl');
// APX_FEATURE_LOG is this override's pre-rename name (not APXW_, so envvar() does not cover it).
export const LEGACY_FEATURE_LOG = process.env.DROVER_FEATURE_LOG ?? process.env.APX_FEATURE_LOG ?? path.join(DOTFILES, 'claude', 'feature-log.jsonl');

export const FEATURE_STATES = ['not-started', 'in-progress', 'shipped', 'abandoned'];
export const EVENT_TYPES = ['feature', 'note', 'pin', 'unpin', 'message', 'launch', 'survey', 'survey-item', 'handoff', 'chat', 'failover', 'review', 'op', 'notify', 'settings', 'file-write', 'upload', 'status', 'receipt', 'approval', 'ask', 'prompt-mark', 'delegate'];
// A plugin adds its own event types with a validator each (core/plugins.js eventTypes).

export function shortHost() {
  return (envvar('HOST') ?? hostname()).split('.')[0];
}

/** Validate an event body (without id/ts/host which we add). Throws on bad input. */
export function validateEvent(ev) {
  if (!ev || typeof ev !== 'object') throw new Error('event must be an object');
  if (!EVENT_TYPES.includes(ev.type)) {
    const validate = typeof ev.type === 'string' ? plugins.eventValidator(ev.type) : null;
    if (!validate) throw new Error(`unknown event type ${JSON.stringify(ev.type)}`);
    validate(ev);
    return ev;
  }
  switch (ev.type) {
    case 'feature':
      if (!ev.fid || typeof ev.fid !== 'string') throw new Error('feature.fid required');
      if (ev.state !== undefined && !FEATURE_STATES.includes(ev.state)) throw new Error(`bad feature.state ${ev.state}`);
      // Additive edits (fold): appendNotes adds a line under the notes, addLinks joins the links. Older events have neither.
      if (ev.appendNotes !== undefined && typeof ev.appendNotes !== 'string') throw new Error('feature.appendNotes must be a string');
      if (ev.addLinks !== undefined && (!Array.isArray(ev.addLinks) || ev.addLinks.some((l) => typeof l !== 'string'))) throw new Error('feature.addLinks must be a list of strings');
      break;
    case 'note':
      if (!ev.about || typeof ev.text !== 'string') throw new Error('note.about and note.text required');
      break;
    case 'pin': case 'unpin':
      if (!ev.target) throw new Error(`${ev.type}.target required`);
      break;
    case 'message':
      if (!ev.to || typeof ev.text !== 'string') throw new Error('message.to and message.text required');
      break;
    case 'launch':
      if (!ev.engine || !ev.mode) throw new Error('launch.engine and launch.mode required');
      break;
    case 'handoff':
      if (!ev.path) throw new Error('handoff.path required');
      break;
    case 'notify':
      if (typeof ev.message !== 'string') throw new Error('notify.message required');
      break;
    case 'settings':
      if (!ev.patch || typeof ev.patch !== 'object' || Array.isArray(ev.patch)) throw new Error('settings.patch must be an object');
      break;
    case 'file-write': case 'upload':
      if (typeof ev.path !== 'string' || !Number.isFinite(ev.bytes)) throw new Error(`${ev.type}.path and ${ev.type}.bytes required`);
      if ('content' in ev || 'data' in ev) throw new Error(`${ev.type} records path and size only, never content`);
      break;
    // A question to the owner by text and what came of it (core/ask: docs/ask.md).
    case 'ask': validateAskEvent(ev); break;
    // An agent's own report of what it is doing (Grok bots through the bot gateway: core/bots/grok.js).
    case 'status':
      if (typeof ev.agent !== 'string' || !ev.agent || typeof ev.state !== 'string' || !ev.state) throw new Error('status.agent and status.state required');
      break;
    // Who read which message or reply (core/bots/grok.js receipts): of names one id or up to 200.
    case 'receipt': {
      const ids = typeof ev.of === 'string' ? [ev.of] : ev.of;
      if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((x) => typeof x !== 'string' || !x || x.length > 200)) throw new Error('receipt.of must be an id or a list of 1 to 200 ids');
      if (ev.state !== 'read' || typeof ev.by !== 'string' || !ev.by) throw new Error('receipt.state (read) and receipt.by required');
      break;
    }
    // A Grok bot's approval request, the owner's decision on it, or its withdrawal (core/bots/approvals.js).
    case 'approval':
      if (typeof ev.aid !== 'string' || !/^ap_[a-f0-9]{12}$/.test(ev.aid) || !['pending', 'decided', 'withdrawn'].includes(ev.state) || typeof ev.bot !== 'string' || !ev.bot) throw new Error('approval.aid (ap_ and 12 hex digits), approval.state (pending, decided or withdrawn) and approval.bot required');
      if (ev.state === 'decided' && (!Number.isInteger(ev.decision?.n) || typeof ev.decision?.label !== 'string')) throw new Error('a decided approval needs decision { n, label }');
      break;
    // What a delegate did or was refused, or what the owner did to one (core/delegates.js).
    case 'delegate':
      if (typeof ev.delegate !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(ev.delegate)) throw new Error('delegate.delegate (the delegate id) required');
      if (!['notice', 'answer', 'escalate', 'timeout', 'refused', 'suspend', 'resume', 'add', 'revoke', 'rotate', 'policy', 'undo'].includes(ev.action)) throw new Error('delegate.action must be notice, answer, escalate, timeout, refused, suspend, resume, add, revoke, rotate, policy or undo');
      break;
    // The owner's word on whether prompts are theirs (core/prompts.js prompts.mark): mine true or false, null to clear.
    case 'prompt-mark':
      if (!Array.isArray(ev.prompts) || !ev.prompts.length || ev.prompts.length > 500 || ev.prompts.some((x) => typeof x !== 'string' || !/^p_[0-9a-f]{16}$/.test(x))) throw new Error('prompt-mark.prompts must be 1 to 500 prompt ids (p_ and 16 hex digits)');
      if (ev.mine !== true && ev.mine !== false && ev.mine !== null) throw new Error('prompt-mark.mine must be true, false or null');
      break;
    default: break;
  }
  return ev;
}

// In-process listeners on every append (the notifier turns hook, manager and
// launch events into alerts). Only appends to the real truth file fan out.
const appendListeners = new Set();
export function onAppend(fn) { appendListeners.add(fn); return () => appendListeners.delete(fn); }

// ---------------------------------------------------------------- legacy truth file (until 2026-11-15)
// The first run on a box copies claude/apx-events.jsonl to drover-events.jsonl
// byte for byte. After that, whenever the legacy file's size or mtime changes (a
// laggard box appended and dotsync brought it here), every legacy line whose id
// the new file lacks is appended to the new file as it is (less a byte-order mark). The legacy file is
// only ever read: changing or deleting it on one box while laggards append to it
// would turn every dotsync into a rebase conflict. It is removed from dotfiles
// by hand when the apxw shim goes. An explicit DROVER_EVENTS skips all of this.
const legacySeen = new Map(); // "<file> < <legacy>" -> "size:mtimeMs" last imported

const legacyMarkFile = () => path.join(stateDir(), 'legacy-events.json');
async function readMarks(markFile) { try { return JSON.parse(await readFile(markFile, 'utf8')); } catch { return {}; } }
async function writeMark(markFile, key, sig) {
  try {
    const marks = await readMarks(markFile);
    marks[key] = sig;
    await mkdir(path.dirname(markFile), { recursive: true, mode: 0o700 });
    const tmp = `${markFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(marks) + '\n', { mode: 0o600 });
    await rename(tmp, markFile);
  } catch { /* the marker only saves work; the import is idempotent without it */ }
}

/**
 * Bring legacy events into the new truth file. Cheap when nothing changed (one
 * stat). Returns what it did: {copied}, {imported: n}, or {skipped: reason}.
 */
export async function syncLegacyEvents({ file = EVENTS_PATH, legacy = LEGACY_EVENTS_PATH, markFile = legacyMarkFile() } = {}) {
  let st; try { st = await stat(legacy); } catch { return { skipped: 'no legacy file' }; }
  const sig = `${st.size}:${st.mtimeMs}`;
  const key = `${file} < ${legacy}`;
  if (!existsSync(file)) {
    try { await copyFile(legacy, file, constants.COPYFILE_EXCL); } catch (e) { if (e.code !== 'EEXIST') throw e; return syncLegacyEvents({ file, legacy, markFile }); }
    legacySeen.set(key, sig); await writeMark(markFile, key, sig);
    return { copied: true, bytes: st.size };
  }
  if (legacySeen.get(key) === sig) return { skipped: 'unchanged' };
  if ((await readMarks(markFile))[key] === sig) { legacySeen.set(key, sig); return { skipped: 'unchanged' }; }
  const current = await readFile(file, 'utf8');
  const ids = new Set();
  for (const line of current.split('\n')) { const id = idOf(line); if (id) ids.add(id); }
  const add = [];
  for (const line of (await readFile(legacy, 'utf8')).split('\n')) {
    const id = idOf(line);
    if (!id || ids.has(id)) continue; // blank, torn (picked up once complete) or already here
    ids.add(id); add.push(line.replace(/^\ufeff/, '')); // a byte-order mark belongs to the start of that file, not here
  }
  if (add.length) await appendFile(file, (current && !current.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n', 'utf8');
  legacySeen.set(key, sig); await writeMark(markFile, key, sig);
  return { imported: add.length };
}

function idOf(line) {
  const id = parseLine(line)?.id;
  return typeof id === 'string' && id ? id : null;
}

// Only the default truth file has a legacy twin; tests and explicit files never do.
async function maybeSyncLegacy(file) {
  if (EVENTS_OVERRIDE !== undefined || file !== EVENTS_PATH) return;
  try { await syncLegacyEvents(); } catch { /* never block a read or an append on the migration */ }
}

// ---------------------------------------------------------------- daily segments
// GitHub refuses a push that carries a file over 100 MB, and the single truth file grew 3 to 7 MB a day
// (72 MB on 2026-11-08). Once the directory next to it exists (claude/drover-events/ for
// claude/drover-events.jsonl; the dotfiles repository tracks it), every append goes to the segment
// named for its own timestamp's UTC day, and the old file stays as a base that is read and no
// longer appended to (only the apx-events.jsonl import above, which ends 2026-11-15, still adds the
// lines a laggard box wrote there). The segment is a function of the event alone, so every host picks the same file without
// asking anyone: no segment is ever cut, moved or rewritten, and no host has to be the one that rotates.
// Each segment is merge=union like the base. A day is a few MB, far from the limit.
// Without the directory (tests, an explicit DROVER_EVENTS, a checkout before the switch) appends go to
// the file itself, as before. Path rules: core/segments.js.

/**
 * The file this host's appends land in now, for a reader that follows them (core/bots/subscriptions.js): the newest
 * segment up to today, or the base before any. A segment from a host whose clock runs ahead is not followed.
 */
export async function currentFile(file = EVENTS_PATH, now = new Date()) {
  if (!(await segmented(file))) return file;
  const today = `${now.toISOString().slice(0, 10)}.jsonl`;
  const names = (await segmentNames(file)).filter((n) => n <= today);
  return names.length ? path.join(segmentDir(file), names.at(-1)) : file;
}
/**
 * A string that changes whenever any file of the truth file does (one readdir and a stat per file), for caches that
 * used the base file's size and mtime: with segments the base never changes. Null when there is no file at all.
 */
export async function signature(file = EVENTS_PATH) {
  const parts = [];
  for (const f of await storeFiles(file)) {
    try { const s = await stat(f); parts.push(`${path.basename(f)}:${s.ino}:${s.size}:${s.mtimeMs}`); } catch { /* missing */ }
  }
  return parts.length ? parts.join('|') : null;
}

/**
 * Append one line. A file that does not end in a newline (a writer died part way, or something saved it without one)
 * gets one first: glued to that end, this line and the one before it would never parse again. Two writers that both
 * see it leave a blank line, which every reader skips.
 * The line goes out in one write, which O_APPEND keeps whole among other processes' appends. appendFile would cut it
 * into 512 KiB writes, and another line could land between two of them.
 */
async function appendLine(file, line) {
  const fh = await open(file, 'a+');
  try {
    const { size } = await fh.stat();
    const unended = size > 0 && (await readRange(fh, size - 1, 1))[0] !== 0x0a;
    const buf = Buffer.from(`${unended ? '\n' : ''}${line}\n`, 'utf8');
    // A short write (the disk nearly full): the rest cannot be atomic with it, but is written rather than dropped.
    for (let done = 0; done < buf.length;) {
      const { bytesWritten } = await fh.write(buf, done, buf.length - done);
      if (!bytesWritten) throw new Error(`append to ${file} stopped after ${done} of ${buf.length} bytes`);
      done += bytesWritten;
    }
  } finally { await fh.close(); }
}

/** Append one event. Returns the stored event (with id, ts, host, actor). */
export async function append(ev, { actor = 'drover', file = EVENTS_PATH } = {}) {
  validateEvent(ev);
  await maybeSyncLegacy(file);
  // A client that sends the generic "owner" is recorded as the configured owner (core/owner.js).
  const stored = { id: uuidv7(), ts: new Date().toISOString(), host: shortHost(), actor: ownerActor(actor), ...ev };
  await appendLine((await segmented(file)) ? segmentFor(stored.ts, file) : file, JSON.stringify(stored));
  if (file === EVENTS_PATH) for (const l of appendListeners) { try { l(stored); } catch { /* a listener must never break an append */ } }
  return stored;
}

// readAll keeps what it parsed, per file, and next time parses only the bytes appended
// since. Every state, tail, notify, settings, bot and manager read went through a full
// parse of the truth file (62k lines, 55 MB on 2026-11-03), behind a 5 s cache.
// The file only grows by appends, except when git rewrites it (dotsync's union merge
// puts another host's lines in the middle, a checkout or reset replaces it). So the
// cache is used only when the file is the same inode, no shorter, and the bytes at
// both ends of the part already read are unchanged; anything else is a full parse.
const CHECK_BYTES = 4096;
const RACY_MS = 2000;
const readCache = new Map(); // file -> { dev, ino, size, mtimeMs, stable, offset, head, tail, events, seen, carry, lastTs }

/** The event on a line, or null for one that holds none: blank, torn (a concurrent append), or JSON that is not an object. */
function parseLine(line) {
  if (!line.trim()) return null;
  // An editor that saves the file "with BOM" puts one before the first line; JSON.parse refuses it.
  let e; try { e = JSON.parse(line.charCodeAt(0) === 0xfeff ? line.slice(1) : line); } catch { return null; }
  return e && typeof e === 'object' && !Array.isArray(e) ? e : null;
}

// Where an event sorts: its ts. One without a ts string sorts with the line before it in its file, so it stays where
// it was written; compared as it is, it would equal every other event and leave the ones around it unsorted.
const carriedTs = new WeakMap(); // event without a ts string -> the ts it sorts by
const sortTs = (e) => (typeof e.ts === 'string' ? e.ts : carriedTs.get(e) ?? '');

/** Adds the events of these lines to events. carry is the sort ts of the line before them; returns that of the last. */
function parseLines(text, events, seen, carry) {
  for (const line of text.split('\n')) {
    const e = parseLine(line);
    if (!e) continue;
    if (typeof e.ts === 'string') carry = e.ts; else carriedTs.set(e, carry);
    // Two processes importing the same legacy lines at once, or a union merge, can repeat a line.
    if (e.id) { if (seen.has(e.id)) continue; seen.add(e.id); }
    events.push(e);
  }
  return carry;
}

const byTs = (a, b) => { const x = sortTs(a), y = sortTs(b); return x < y ? -1 : x > y ? 1 : 0; };
const lastSortTs = (events) => (events.length ? sortTs(events.at(-1)) : '');

async function readRange(fh, start, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fh.read(buf, got, length - got, start + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got === length ? buf : buf.subarray(0, got);
}

async function fullRead(file, fh, size) {
  const buf = await readRange(fh, 0, size);
  const events = [];
  const seen = new Set();
  // Before the first line of a daily segment comes its day, so an event without a ts there stays in that day.
  const name = path.basename(file);
  const carry = parseLines(buf.toString('utf8'), events, seen, SEGMENT_RE.test(name) ? name.slice(0, 10) : '');
  events.sort(byTs);
  // Resume after the last complete line. A final line still being written is parsed
  // again next time (its id is in seen if it already parsed, so it is not doubled).
  const offset = buf.lastIndexOf(0x0a) + 1;
  return {
    offset,
    head: Buffer.from(buf.subarray(0, Math.min(CHECK_BYTES, offset))),
    tail: Buffer.from(buf.subarray(Math.max(0, offset - CHECK_BYTES), offset)),
    events, seen, carry,
    lastTs: lastSortTs(events),
  };
}

// One read of a truth file at a time in this process: two overlapping incremental reads
// would both parse the same appended bytes and both advance the offset past them.
const readQueue = new Map(); // file -> the read in progress
export function readAll(file = EVENTS_PATH) {
  const run = (readQueue.get(file) ?? Promise.resolve()).catch(() => {}).then(() => readStoreOnce(file));
  readQueue.set(file, run);
  run.catch(() => {}).finally(() => { if (readQueue.get(file) === run) readQueue.delete(file); });
  return run;
}

/**
 * One file, read incrementally. Returns null for a missing file, else { c, added }: c is the file's cache entry (a new
 * object after a full parse), added the events parsed by this call when c is the same entry as before.
 */
async function readOne(file) {
  let fh;
  try { fh = await open(file, 'r'); } catch (e) { if (e.code === 'ENOENT') { readCache.delete(file); return null; } throw e; }
  try {
    const st = await fh.stat();
    let c = readCache.get(file);
    // Unchanged since the last read (same inode, size and mtime): nothing to check, so a day's segment that is no
    // longer written costs this one fstat. Only a stat whose mtime was already 2 s old when it was taken counts (git's
    // racy-entry rule): file times tick coarsely (about 4 ms on ext4), so a rewrite of the same size just after a
    // read can keep the mtime. Today's file, written every few seconds, takes the byte checks below as before.
    if (c && c.stable && c.dev === st.dev && c.ino === st.ino && c.size === st.size && c.mtimeMs === st.mtimeMs) return { c, added: [] };
    const usable = c && c.dev === st.dev && c.ino === st.ino && st.size >= c.offset
      && (await readRange(fh, 0, c.head.length)).equals(c.head)
      && (await readRange(fh, c.offset - c.tail.length, c.tail.length)).equals(c.tail);
    const added = [];
    if (!usable) {
      c = { dev: st.dev, ino: st.ino, ...(await fullRead(file, fh, st.size)) };
      readCache.set(file, c);
    } else if (st.size > c.offset) {
      const buf = await readRange(fh, c.offset, st.size - c.offset);
      const end = buf.lastIndexOf(0x0a) + 1;
      if (end > 0) {
        c.carry = parseLines(buf.subarray(0, end).toString('utf8'), added, c.seen, c.carry);
        if (added.length) {
          c.events.push(...added);
          // Appends are almost always newer; a host with a skewed clock is not.
          if (added.some((e) => sortTs(e) < c.lastTs) || added.some((e, i) => i && sortTs(e) < sortTs(added[i - 1]))) c.events.sort(byTs);
          c.lastTs = lastSortTs(c.events);
        }
        c.offset += end;
        c.tail = Buffer.from((await readRange(fh, Math.max(0, c.offset - CHECK_BYTES), Math.min(CHECK_BYTES, c.offset))));
        if (c.head.length < CHECK_BYTES) c.head = await readRange(fh, 0, Math.min(CHECK_BYTES, c.offset));
      }
      // Bytes after the last newline are a line still being written: read next time.
    }
    // Remember the stat only once everything up to the end is parsed: a torn last line must be read again.
    c.size = st.size; c.mtimeMs = st.mtimeMs; c.stable = c.offset === st.size && st.mtimeMs < Date.now() - RACY_MS;
    return { c, added };
  } finally { await fh.close(); }
}

// The events of every file of a truth file, merged: deduped by id across files (a host on older code can still
// append to the base, a union merge can repeat a line) and sorted by ts. Kept per truth file; an append to one file
// adds its new events, while a file parsed in full again (after a merge), or one that went away, rebuilds the merge
// from the per-file caches, without reading any other file again.
const storeCache = new Map(); // truth file -> { parts: Map(file -> cache entry), events, seen, lastTs }

function mergeParts(parts) {
  const events = [], seen = new Set();
  for (const c of parts.values()) {
    for (const e of c.events) {
      if (e.id) { if (seen.has(e.id)) continue; seen.add(e.id); }
      events.push(e);
    }
  }
  if (parts.size > 1) events.sort(byTs);
  return { parts, events, seen, lastTs: lastSortTs(events) };
}

async function readStoreOnce(file) {
  await maybeSyncLegacy(file);
  const parts = new Map(), adds = [];
  for (const f of await storeFiles(file)) {
    const r = await readOne(f);
    if (!r) continue;
    parts.set(f, r.c);
    adds.push([f, r]);
  }
  let s = storeCache.get(file);
  const rebuild = !s || [...s.parts].some(([f, c]) => parts.get(f) !== c);
  if (rebuild) {
    s = mergeParts(parts);
    if (parts.size) storeCache.set(file, s); else storeCache.delete(file);
  } else {
    let late = false;
    for (const [f, r] of adds) {
      // A file this merge has not seen yet (the first event of a day) brings all its events.
      for (const e of s.parts.has(f) ? r.added : r.c.events) {
        if (e.id) { if (s.seen.has(e.id)) continue; s.seen.add(e.id); }
        const ts = sortTs(e);
        if (ts < s.lastTs) late = true;
        s.events.push(e);
        if (!late) s.lastTs = ts;
      }
    }
    if (late) { s.events.sort(byTs); s.lastTs = lastSortTs(s.events); }
    s.parts = parts;
  }
  return s.events.slice();
}

/** Tail: events after a given id/ts. */
export async function since(tsOrId, file = EVENTS_PATH) {
  const all = await readAll(file);
  if (!tsOrId) return all;
  const idx = all.findIndex((e) => e.id === tsOrId);
  if (idx >= 0) return all.slice(idx + 1);
  return all.filter((e) => e.ts > tsOrId);
}

/** Fold the log into current state. Pure. */
export function fold(events) {
  const features = new Map();
  const notes = new Map();      // about -> [note]
  const pins = new Set();
  const chats = new Map();      // key -> [message]
  const launches = [];
  const surveys = [];
  const surveyItems = [];
  const ops = [];
  const notifies = new Map(); // sessionId -> latest notify
  let handoff = null;
  for (const e of events) {
    switch (e.type) {
      case 'feature': {
        const prev = features.get(e.fid) ?? { fid: e.fid, created: typeof e.ts === 'string' ? e.ts : undefined, state: 'not-started', title: '', repo: '', notes: '', links: [] };
        // notes replaces, then appendNotes adds a line under whatever the notes are now (so one event can do both).
        const notesNow = e.notes !== undefined ? e.notes : prev.notes;
        const appended = typeof e.appendNotes === 'string' && e.appendNotes !== '' ? (notesNow ? `${notesNow}\n${e.appendNotes}` : e.appendNotes) : undefined;
        const addLinks = [...(Array.isArray(e.links) ? e.links : []), ...(Array.isArray(e.addLinks) ? e.addLinks : [])];
        features.set(e.fid, {
          ...prev,
          updated: typeof e.ts === 'string' ? e.ts : prev.updated,
          ...(e.state !== undefined && { state: e.state }),
          ...(e.title !== undefined && { title: e.title }),
          ...(e.repo !== undefined && { repo: e.repo }),
          ...(e.notes !== undefined && { notes: e.notes }),
          ...(appended !== undefined && { notes: appended }),
          ...((Array.isArray(e.links) || Array.isArray(e.addLinks)) && { links: [...new Set([...(prev.links ?? []), ...addLinks])] }),
          // Written to by a Grok bot (an untrusted event, core/bots/tools.js): marked for good, with every bot that did.
          ...(e.untrusted === true && { untrusted: true, untrustedBy: [...new Set([...(prev.untrustedBy ?? []), e.source ?? e.actor])] }),
        });
        break;
      }
      case 'note': {
        const arr = notes.get(e.about) ?? []; arr.push(e); notes.set(e.about, arr); break;
      }
      case 'pin': pins.add(e.target); break;
      case 'unpin': pins.delete(e.target); break;
      case 'message': case 'chat': {
        const key = e.to ? `${e.to.kind}:${e.to.host ?? ''}:${e.to.id}` : e.key;
        const arr = chats.get(key) ?? []; arr.push(e); chats.set(key, arr); break;
      }
      case 'launch': launches.push(e); break;
      case 'survey': surveys.push(e); break;
      case 'survey-item': surveyItems.push(e); break;
      case 'handoff': handoff = e; break;
      case 'op': ops.push(e); break;
      // Only "needs you" alerts (and hook events from before categories existed)
      // mark a session as waiting; finished/error/mr alerts are history, not asks.
      // Detector dialogs are covered by the live screen state, so only hook and agent asks count.
      // Claude's bare idle reminder (no ask context, before enrichment existed) is not a question.
      case 'notify': if (e.sessionId && (!e.category || e.category === 'needs-you') && (!e.source || e.source === 'hook' || e.source === 'agent' || (e.source === 'detector' && e.ask?.kind === 'question')) && !e.test && (e.ask ? e.ask.kind !== 'finished' : e.kind !== 'idle_prompt')) notifies.set(e.sessionId, e); break;
      default: break;
    }
  }
  return {
    features: [...features.values()].sort((a, b) => ((a.updated ?? '') < (b.updated ?? '') ? 1 : -1)),
    notes: Object.fromEntries(notes),
    pins: [...pins],
    chats: Object.fromEntries(chats),
    launches: launches.slice().reverse(),
    surveys,
    surveyItems,
    handoff,
    ops: ops.slice(-200).reverse(),
    notifies: Object.fromEntries(notifies),
    count: events.length,
    last: events.at(-1)?.id ?? null,
  };
}

// ---------------------------------------------------------------- feature queries
// The folded features, narrowed where they are folded: agents asked for the whole state and filtered it with jq
// (`drover op events.state | jq '.features[] | select(...)'`), 163 times in two weeks, and a whole state over MCP ran
// past what one reply carries. These filters answer those questions with the features that match and nothing else.
export const FEATURE_FILTERS = ['fid', 'state', 'repo', 'titlePrefix', 'q', 'limit', 'compact'];
const givenArg = (v) => v !== undefined && v !== null && v !== '';
/** Whether any feature filter (other than compact, which only shapes rows) is given. */
export const featureFiltersGiven = (args = {}) => FEATURE_FILTERS.some((k) => k !== 'compact' && givenArg(args?.[k]));
const csvList = (v) => (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);
const truthy = (v) => v === true || v === 'true';
const COMPACT_NOTES = 200;

/** A feature row cut for a list: notes to their first 200 characters (notesChars keeps the full length). */
export function compactFeature(f) {
  const notes = typeof f?.notes === 'string' ? f.notes : '';
  return { ...f, notes: notes.length > COMPACT_NOTES ? notes.slice(0, COMPACT_NOTES - 1) + '…' : notes, ...(notes.length > COMPACT_NOTES ? { notesChars: notes.length } : {}) };
}

/**
 * The features that pass every filter given, in the fold's order (most recently updated first):
 * fid (one or several, comma-separated, exact), state (one or several of FEATURE_STATES), repo (any case; "drover"
 * also matches "owner/drover"), titlePrefix (the title starts with it, any case: "needs-owner:"), q (words found
 * anywhere in fid, title, repo, notes or links, any case; every word must be found). matched counts them before
 * limit keeps that many; total is every feature. compact cuts each row's notes. Bad values throw, so a typo is not
 * an empty answer.
 */
export function filterFeatures(features = [], { fid, state, repo, titlePrefix, q, limit, compact } = {}) {
  const all = Array.isArray(features) ? features : [];
  let out = all;
  if (givenArg(fid)) { const want = new Set(csvList(fid)); out = out.filter((f) => want.has(f?.fid)); }
  if (givenArg(state)) {
    const want = csvList(state);
    const bad = want.filter((s) => !FEATURE_STATES.includes(s));
    if (bad.length) throw new Error(`unknown feature state ${bad.join(', ')}; the states are ${FEATURE_STATES.join(', ')}`);
    const set = new Set(want); out = out.filter((f) => set.has(f?.state));
  }
  if (givenArg(repo)) {
    const r = String(repo).trim().toLowerCase();
    out = out.filter((f) => { const fr = String(f?.repo ?? '').toLowerCase(); return fr === r || fr.endsWith(`/${r}`); });
  }
  if (givenArg(titlePrefix)) { const p = String(titlePrefix).toLowerCase(); out = out.filter((f) => String(f?.title ?? '').toLowerCase().startsWith(p)); }
  if (givenArg(q)) {
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
    out = out.filter((f) => {
      const hay = [f?.fid, f?.title, f?.repo, f?.notes, ...(Array.isArray(f?.links) ? f.links : [])].map((x) => String(x ?? '')).join('\n').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }
  const matched = out.length;
  if (givenArg(limit)) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 0) throw new Error('limit must be a whole number, 0 or more');
    out = out.slice(0, n);
  }
  if (truthy(compact)) out = out.map(compactFeature);
  return { features: out, total: all.length, matched };
}

/**
 * One feature by fid: the exact fid, else the one feature whose fid starts with it. Throws when none does, or when a
 * prefix names several (listing them), so a caller never acts on a guess.
 */
export function findFeature(features = [], fid) {
  const id = String(fid ?? '').trim();
  if (!id) throw new Error('fid must be a non-empty string');
  const all = Array.isArray(features) ? features : [];
  const exact = all.find((f) => f?.fid === id);
  if (exact) return exact;
  const pre = all.filter((f) => typeof f?.fid === 'string' && f.fid.startsWith(id));
  if (pre.length === 1) return pre[0];
  if (pre.length > 1) throw Object.assign(new Error(`fid ${JSON.stringify(id)} is the start of ${pre.length} features: ${pre.slice(0, 10).map((f) => f.fid).join(', ')}${pre.length > 10 ? ', …' : ''}`), { candidates: pre.slice(0, 10).map((f) => f.fid) });
  throw new Error(`feature not found: ${JSON.stringify(id)} (features.list with q finds features by words)`);
}

/** One-time import of the legacy feature-log.jsonl rows as feature events (idempotent). */
export async function importLegacyFeatureLog({ legacy = LEGACY_FEATURE_LOG, file = EVENTS_PATH } = {}) {
  if (!existsSync(legacy)) return { imported: 0, skipped: 0, reason: 'no legacy file' };
  const existing = await readAll(file);
  const seen = new Set(existing.filter((e) => e.type === 'feature' && e.legacyTs).map((e) => `${e.fid}|${e.legacyTs}`));
  const text = await readFile(legacy, 'utf8');
  let imported = 0, skipped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseLine(line);
    if (!row?.id) { skipped++; continue; }
    const key = `${row.id}|${row.ts}`;
    if (seen.has(key)) { skipped++; continue; }
    await append({ type: 'feature', fid: row.id, legacyTs: row.ts, state: FEATURE_STATES.includes(row.state) ? row.state : undefined, title: row.title, repo: row.repo, notes: row.notes }, { actor: 'import:feature-log', file });
    seen.add(key); imported++;
  }
  return { imported, skipped };
}

/**
 * The truth file on disk: path is the base file, bytes and mtime cover it and every segment; segments counts the
 * segment files and segmentDir names their directory once appends go there.
 */
export async function fileInfo(file = EVENTS_PATH) {
  let bytes = 0, mtime = null, segments = 0, exists = false;
  for (const f of await storeFiles(file)) {
    let s; try { s = await stat(f); } catch { continue; }
    exists = true; bytes += s.size;
    if (f !== file) segments++;
    if (!mtime || s.mtime > mtime) mtime = s.mtime;
  }
  const dir = (await segmented(file)) ? { segmentDir: segmentDir(file) } : {};
  if (!exists) return { path: file, exists: false, bytes: 0, segments: 0, ...dir };
  return { path: file, exists: true, bytes, mtime: mtime.toISOString(), segments, ...dir };
}
