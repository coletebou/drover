// Asks: a question an agent puts to the owner by text message (Telegram, iMessage, SMS) and the answer that comes
// back. This file is the pure part: the shape of an ask event, the fold of the truth file into asks, the short codes
// the owner answers with, and every text that is sent. No I/O here; core/ask/router.js and core/ask/ops.js do that.
//
// One event type, `ask`, with a phase (docs/ask.md):
//   created    the asking host recorded the question (askId, questions, sessionId, urgency, expiresAt, channels)
//   routed     the hub took the ask and gave it a code; it carries a copy of the ask, so the hub's fold is whole
//   sent       a text went out on a channel (kind ask, batch, reminder, escalation, ack), or failed to
//   answered   a verified answer: source <owner>:<channel>, the provider's message id, the sender, the raw text
//   delivered  the answer reached the asking session (or did not, and why)
//   cancelled  the asker withdrew it; expired: nobody answered in time
//   inbound    a reply that was not taken as an answer (unverified sender, no matching ask): untrusted
//   control    the owner's own commands: pause asks for a while, stop, resume
//   page       a heads-up for the owner that is not a question: a bot needs them or is blocked, or raised an urgent
//              alert (pageId, source, key, title, body, urgent); or withdraw: true, which drops the source's pages
//              not texted yet (the bot moved on). Texted by the hub like an ask (kind page), never answered.
//              direct: true marks a message someone sent the owner on purpose (ask.page): it goes as its own text,
//              with its files (name, path of the hub's copy, bytes, sha256, type) where the channel carries them.
import { OWNER_NAME } from '../owner.js';

export const PHASES = ['created', 'routed', 'sent', 'answered', 'delivered', 'cancelled', 'expired', 'inbound', 'control', 'page', 'escalated'];
export const CHANNELS = ['telegram', 'imessage', 'sms'];
export const URGENCY = ['normal', 'urgent'];
export const SEND_KINDS = ['ask', 'batch', 'reminder', 'escalation', 'ack', 'notice', 'page'];
// optin: the owner's START/UNSTOP by SMS, the carrier's opt-in (SMS back in rotation; no pause or stop of Drover's lifted).
export const CONTROL = ['pause', 'resume', 'stop', 'optin', 'delegate-off', 'delegate-on', 'undo'];
export const TERMINAL = new Set(['answered', 'cancelled', 'expired']);
export const LIMITS = Object.freeze({ questions: 9, options: 9, question: 600, option: 80, raw: 2000, answer: 2000, total: 1200 });
// What one text may hold on each channel (Twilio refuses a body over 1600 characters, Telegram a message over 4096).
export const TEXT_LIMITS = Object.freeze({ sms: 1600, telegram: 4096, imessage: 4000 });
// A direct page's files (ask.page): pictures and PDFs only, each at most 10 MB (Telegram's photo limit), 20 MB together.
export const FILE_TYPES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', pdf: 'application/pdf' });
export const FILE_LIMITS = Object.freeze({ files: 4, bytes: 10 * 1024 * 1024, total: 20 * 1024 * 1024, name: 120, body: 1500 });
const MIMES = new Set(Object.values(FILE_TYPES));

/**
 * The type a file's first bytes show, as one of FILE_TYPES' values, or null. A file is sent only when its name and its
 * bytes agree, so a renamed archive or script never goes out as a picture.
 */
export function sniffType(head) {
  const b = head instanceof Uint8Array ? head : new Uint8Array(0);
  const at = (i, ...xs) => xs.every((x, j) => b[i + j] === x);
  const ascii = (i, s) => at(i, ...[...s].map((c) => c.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(0, '%PDF-')) return 'application/pdf';
  if (ascii(4, 'ftyp') && ['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].some((brand) => ascii(8, brand))) return 'image/heic';
  return null;
}

// Codes are one letter and a number: K7. The letter rotates so a code is not reused for 24 asks; the number is the
// smallest one no open ask holds and no ask closed in the last REUSE_MS held, so "7b" (number only) cannot land on a
// newer question that took the number of one just answered. No I or O: they read as 1 and 0.
export const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
export const CODE_RE = /^([A-HJ-NP-Z])(\d{1,2})$/;
export const REUSE_MS = 30 * 60_000;
export const MAX_NUMBER = 99;

const isStr = (v) => typeof v === 'string';
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1).replace(/[\ud800-\udbff]$/, '')}…` : t; };   // never half an emoji
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The questions of a create call: {question, options} or questions: [{question, options}]. Throws on bad input. */
export function normalizeQuestions({ question, options, questions } = {}) {
  let list;
  if (questions !== undefined) {
    if (question !== undefined) throw new Error('give question or questions, not both');
    if (!Array.isArray(questions) || !questions.length) throw new Error('questions must be a non-empty array');
    list = questions.map((q) => (isStr(q) ? { question: q } : q));
  } else list = [{ question, options }];
  if (list.length > LIMITS.questions) throw new Error(`at most ${LIMITS.questions} questions in one ask`);
  return list.map((q, i) => {
    if (!q || typeof q !== 'object') throw new Error(`question ${i + 1} must be an object`);
    const text = isStr(q.question) ? q.question.trim() : '';
    if (!text) throw new Error(`question ${i + 1} must be a non-empty string`);
    if (text.length > LIMITS.question) throw new Error(`question ${i + 1} is over ${LIMITS.question} characters`);
    let opts = q.options;
    if (isStr(opts)) opts = opts.split(',');
    if (opts === undefined || opts === null) opts = [];
    if (!Array.isArray(opts)) throw new Error(`options of question ${i + 1} must be a list`);
    opts = opts.map((o) => (isStr(o) ? oneLine(o) : '')).filter(Boolean);
    if (opts.length > LIMITS.options) throw new Error(`at most ${LIMITS.options} options per question`);
    if (opts.some((o) => o.length > LIMITS.option)) throw new Error(`an option is over ${LIMITS.option} characters`);
    if (opts.length === 1) throw new Error(`question ${i + 1} has one option; give two or more, or none for a free answer`);
    return { question: text, options: opts };
  }).map((q, _i, all) => {
    // One ask must fit one text message, the smallest channel's (SMS), with its header and reply line.
    const total = all.reduce((n, x) => n + x.question.length + x.options.reduce((m, o) => m + o.length + 4, 0), 0);
    if (total > LIMITS.total) throw new Error(`too long for one text message: ${total} characters across questions and options, at most ${LIMITS.total}`);
    return q;
  });
}

/** The ask event's own rules (core/events.js validateEvent calls this for type ask). Throws on bad input. */
export function validateAskEvent(ev) {
  if (!PHASES.includes(ev.phase)) throw new Error(`ask.phase must be one of ${PHASES.join(', ')}`);
  const needsId = !['inbound', 'control', 'page'].includes(ev.phase) && !(ev.phase === 'sent' && Array.isArray(ev.askIds));
  if (needsId && (!isStr(ev.askId) || !ev.askId)) throw new Error(`ask ${ev.phase} needs askId`);
  switch (ev.phase) {
    case 'created':
      normalizeQuestions({ questions: ev.questions });
      if (ev.urgency !== undefined && !URGENCY.includes(ev.urgency)) throw new Error('ask.urgency must be normal or urgent');
      if (ev.channels !== undefined && (!Array.isArray(ev.channels) || ev.channels.some((c) => !CHANNELS.includes(c)))) throw new Error(`ask.channels must be a list of ${CHANNELS.join(', ')}`);
      break;
    case 'routed':
      if (!isStr(ev.code) || !CODE_RE.test(ev.code)) throw new Error('ask routed needs a code like K7');
      break;
    case 'sent':
      if (!CHANNELS.includes(ev.channel)) throw new Error('ask sent needs a channel');
      if (!SEND_KINDS.includes(ev.kind)) throw new Error(`ask sent kind must be one of ${SEND_KINDS.join(', ')}`);
      break;
    case 'answered':
      if (!Array.isArray(ev.answers) || !ev.answers.length) throw new Error('ask answered needs answers');
      // The owner on a verified channel, or a delegate (core/delegates.js) through its own credential.
      if (!isStr(ev.source) || !(/^[a-z][a-z0-9_-]{0,40}:(telegram|imessage|sms)$/.test(ev.source) || (/^delegate:[a-z][a-z0-9-]{0,30}$/.test(ev.source) && ev.channel === 'delegate'))) throw new Error('ask answered needs a source like <owner>:<channel> (or delegate:<id> with channel delegate)');
      if (ev.untrusted !== false) throw new Error('only a verified answer is an answer; record an unverified reply as phase inbound');
      break;
    // A delegate sent the ask to the owner at once (it could not or should not answer it).
    case 'escalated':
      if (!isStr(ev.by) || !isStr(ev.reason)) throw new Error('ask escalated needs by and reason');
      break;
    case 'inbound':
      if (!CHANNELS.includes(ev.channel)) throw new Error('ask inbound needs a channel');
      if (ev.untrusted !== true && ev.untrusted !== false) throw new Error('ask inbound needs untrusted true or false');
      break;
    case 'control':
      if (!CONTROL.includes(ev.command)) throw new Error(`ask control command must be one of ${CONTROL.join(', ')}`);
      break;
    case 'page':
      if (!isStr(ev.source) || !ev.source) throw new Error('ask page needs a source');
      if (ev.withdraw === true) break;
      if (!isStr(ev.pageId) || !ev.pageId) throw new Error('ask page needs pageId');
      // A delegate closed a held page (handled) or sent it to the owner now (escalate): the page's id is enough.
      if (ev.handled === true || ev.escalate === true) { if (!isStr(ev.by)) throw new Error('a delegate\'s page event needs by'); break; }
      if (!isStr(ev.key) || !ev.key) throw new Error('ask page needs key');
      if (!isStr(ev.title) || !ev.title.trim()) throw new Error('ask page needs a title');
      if (ev.direct !== undefined && typeof ev.direct !== 'boolean') throw new Error('ask page direct must be true or false');
      if (ev.files !== undefined) {
        if (!Array.isArray(ev.files) || ev.files.length > FILE_LIMITS.files) throw new Error(`ask page files must be a list of at most ${FILE_LIMITS.files}`);
        for (const f of ev.files) {
          if (!f || typeof f !== 'object' || !isStr(f.name) || !f.name || f.name.length > FILE_LIMITS.name || !isStr(f.path) || !f.path) throw new Error('an ask page file needs a name and a path');
          if (!Number.isInteger(f.bytes) || f.bytes < 0 || f.bytes > FILE_LIMITS.bytes) throw new Error(`an ask page file needs its size in bytes, at most ${FILE_LIMITS.bytes}`);
          if (!isStr(f.sha256) || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error('an ask page file needs its sha256');
          if (!MIMES.has(f.type)) throw new Error(`an ask page file's type must be one of ${[...MIMES].join(', ')}`);
        }
      }
      break;
    default: break;
  }
  return ev;
}

/** A blank ask, filled by the events that name it. */
function blank(askId) {
  return { askId, answeredQs: new Set(), merged: [], status: 'open', code: null, origin: null, deliverTo: null, sessionId: null, sessionName: null, questions: [], urgency: 'normal', expiresAt: null, channels: null, createdAt: null, createdBy: null, routedAt: null, closedAt: null, escalation: null, answers: [], followUps: [], deliveries: [], sends: [], inbound: [], why: null };
}

/** The ask's own fields from a created or routed event (routed carries a copy for asks made on another host). */
function fill(a, src, e) {
  if (Array.isArray(src.questions) && !a.questions.length) a.questions = src.questions;
  for (const k of ['origin', 'sessionId', 'sessionName', 'cwd', 'expiresAt', 'channels', 'context']) if (src[k] !== undefined && src[k] !== null && (a[k] === null || a[k] === undefined)) a[k] = src[k];
  if (src.urgency && a.urgency === 'normal') a.urgency = src.urgency;
  if (!a.createdAt && (src.createdAt || e.phase === 'created')) a.createdAt = src.createdAt ?? e.ts;
  if (!a.createdBy && (src.createdBy || e.phase === 'created')) a.createdBy = src.createdBy ?? e.actor ?? null;
}

/**
 * Fold the truth file's ask events into asks. Pure and order-tolerant: the same ask can arrive from two files (the
 * asking host's created and the hub's routed, merged by dotsync), and the first answer, cancel or expiry wins.
 * Returns { asks: Map askId -> ask, sends: [sent events], controls: [control events] }.
 */
export function foldAsks(events = []) {
  const asks = new Map();
  const sends = [];
  const controls = [];
  const handled = new Set();   // provider message ids already read (answers, commands, replies that answered nothing)
  const pages = new Map();     // pageId -> page (heads-ups for the owner, not questions)
  const pageSends = [];        // sent events of kind page, applied after the loop (the fold is order-tolerant)
  const withdrawals = [];      // { source, ts }: that source's pages not texted by then are dropped
  const get = (id) => { let a = asks.get(id); if (!a) { a = blank(id); asks.set(id, a); } return a; };
  for (const e of events) {
    if (e?.type !== 'ask') continue;
    if (e.providerMessageId && (e.phase === 'answered' || e.phase === 'control' || (e.phase === 'inbound' && e.untrusted === false))) handled.add(e.providerMessageId);
    switch (e.phase) {
      case 'created': { const a = get(e.askId); fill(a, e, e); a.origin ??= e.origin ?? e.host ?? null; break; }
      case 'routed': {
        const a = get(e.askId);
        if (e.ask && typeof e.ask === 'object') fill(a, e.ask, e);
        if (!a.code) { a.code = e.code; a.routedAt = e.ts; a.hub = e.hub ?? e.host ?? null; }
        if (e.origin && !a.origin) a.origin = e.origin;
        // The hub's routed event names the asking host as the hub reaches it (its ssh alias), which can differ from
        // the name that host gives itself: that one is where answers go.
        if (e.origin && !a.deliverTo) a.deliverTo = e.origin;
        break;
      }
      case 'sent': {
        sends.push(e);
        if (e.kind === 'page') pageSends.push(e);
        for (const id of e.askIds ?? [e.askId]) if (id) get(id).sends.push({ ts: e.ts, channel: e.channel, kind: e.kind, ok: e.ok !== false, providerId: e.providerId ?? null, error: e.error ?? null, messageIds: e.messageIds ?? null });
        break;
      }
      case 'answered': {
        const a = get(e.askId);
        const ans = { ts: e.ts, answers: e.answers, source: e.source, channel: e.channel ?? null, providerMessageId: e.providerMessageId ?? null, sender: e.sender ?? null, raw: e.raw ?? null, untrusted: false };
        // The same provider message recorded twice (the hub's event and the asking host's copy): one answer.
        if (a.answers.some((x) => x.providerMessageId && x.providerMessageId === ans.providerMessageId && x.source === ans.source)) break;
        // Each question takes its first answer; the ask is answered once every question has one. An answer that adds no
        // question (or comes after a cancel or expiry) is a follow-up: kept, still passed on, never reopening the ask.
        const fresh = a.status === 'open' ? e.answers.filter((x) => !a.answeredQs.has(x.q)) : [];
        if (fresh.length) {
          a.answers.push(ans);
          // Each question's answer keeps the reply it came in (several replies may answer one ask, on several
          // channels), so every decision can be checked against its own provider message.
          for (const x of fresh) { a.answeredQs.add(x.q); a.merged[x.q] = { ...x, source: ans.source, channel: ans.channel, providerMessageId: ans.providerMessageId, sender: ans.sender, ts: ans.ts }; }
          if (a.answeredQs.size >= Math.max(1, a.questions.length)) { a.status = 'answered'; a.closedAt = e.ts; }
        } else a.followUps.push(ans);
        break;
      }
      case 'delivered': get(e.askId).deliveries.push({ ts: e.ts, ok: e.ok !== false, final: e.final === true, error: e.error ?? null, to: e.to ?? null, kind: e.kind ?? 'answer', providerMessageId: e.providerMessageId ?? null }); break;
      case 'cancelled': case 'expired': {
        const a = get(e.askId);
        if (a.status === 'open') { a.status = e.phase; a.closedAt = e.ts; a.why = e.reason ?? null; }
        break;
      }
      case 'escalated': { const a = get(e.askId); a.escalation ??= { by: e.by, reason: e.reason ?? '', ts: e.ts }; break; }
      case 'inbound': if (e.askId) get(e.askId).inbound.push({ ts: e.ts, channel: e.channel, sender: e.sender ?? null, untrusted: e.untrusted, reason: e.reason ?? null }); break;
      case 'control': controls.push(e); break;
      case 'page': {
        if (e.withdraw === true) { withdrawals.push({ source: e.source, ts: e.ts }); break; }
        if (e.handled === true) { const p = pages.get(e.pageId); if (p && !p.withdrawnAt && !p.sentAt) { p.withdrawnAt = e.ts; p.handledBy = e.by; if (isStr(e.coveredBy)) p.coveredBy = e.coveredBy; } break; }
        if (e.escalate === true) { const p = pages.get(e.pageId); if (p) p.escalatedBy ??= e.by; break; }
        if (!pages.has(e.pageId)) pages.set(e.pageId, { pageId: e.pageId, source: e.source, key: e.key, title: e.title, body: e.body ?? '', urgent: e.urgent === true, direct: e.direct === true, files: Array.isArray(e.files) ? e.files : [], ts: e.ts, sentAt: null, withdrawnAt: null, failures: [], escalatedBy: e.escalatedBy ?? null });
        break;
      }
      default: break;
    }
  }
  for (const e of pageSends) {
    for (const id of e.pageIds ?? []) {
      const p = pages.get(id);
      if (!p) continue;
      if (e.ok !== false) { if (!p.sentAt || e.ts < p.sentAt) p.sentAt = e.ts; } else p.failures.push(e.ts);
    }
  }
  for (const w of withdrawals) for (const p of pages.values()) if (p.source === w.source && !p.sentAt && p.ts <= w.ts && !p.withdrawnAt) p.withdrawnAt = w.ts;
  for (const p of pages.values()) p.failures.sort();
  // An ask the fold only heard about through sends or inbound replies has no question: not an ask to show.
  for (const [id, a] of asks) if (!a.questions.length) asks.delete(id);
  return { asks, sends, controls, handled, pages };
}

/** The number in a code (K7 -> 7), or null. */
export const numberOf = (code) => { const m = CODE_RE.exec(String(code ?? '')); return m ? Number(m[2]) : null; };

/**
 * The next code: the smallest number 1..99 that no open ask holds and no ask closed in the last REUSE_MS held, with
 * the letter after the last one given. Null when every number is taken (99 open asks).
 */
export function nextCode(asks, now = Date.now()) {
  const taken = new Set();
  let last = null;
  for (const a of asks) {
    if (!a.code) continue;
    if (!last || (a.routedAt ?? '') > (last.routedAt ?? '')) last = a;
    const closedRecently = a.closedAt && now - Date.parse(a.closedAt) < REUSE_MS;
    if (a.status === 'open' || closedRecently) taken.add(numberOf(a.code));
  }
  let n = 1;
  while (taken.has(n) && n <= MAX_NUMBER) n++;
  if (n > MAX_NUMBER) return null;
  const li = last ? LETTERS.indexOf(last.code[0]) : -1;
  return `${LETTERS[(li + 1) % LETTERS.length]}${n}`;
}

// ---------------------------------------------------------------- texts
// Plain text everywhere (no Markdown: a question is an agent's words and must not format the message). SMS keeps to the
// GSM alphabet when it can, since one character outside it turns every segment into a 70-character UCS-2 one:
// typographic marks take their plain forms, and a letter GSM lacks loses only its accent (São -> Sao; é, ü and ñ are
// GSM and stay). A character with no GSM form at all (Chinese, Cyrillic, an emoji) sends the text as written, in UCS-2:
// a few more segments, never a question with letters missing.
const GSM = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà^{}\\[~]|€');
const PLAIN = [[/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ''], [/\t/g, ' '], [/[‘’‚‛`]/g, "'"], [/[“”„‟]/g, '"'], [/[‐‑‒–—―−]/g, '-'], [/[→⇒]/g, '->'], [/[←⇐]/g, '<-'], [/[·•]/g, '-'], [/×/g, 'x']];
function sms(text) {
  let t = String(text ?? '').normalize('NFC');   // a decomposed é becomes the GSM letter, not e and a stray mark
  for (const [re, to] of PLAIN) t = t.replace(re, to);
  let out = '';
  for (const ch of t) {
    if (GSM.has(ch)) { out += ch; continue; }
    const base = ch.normalize('NFKD').replace(/\p{M}/gu, '');   // á -> a, … -> ..., a no-break space -> a space
    if ([...base].some((c) => !GSM.has(c))) return t;
    out += base;   // empty only for a lone mark (a variation selector): nothing readable goes
  }
  return out;
}
export const forChannel = (text, channel) => (channel === 'sms' ? sms(text) : text);
const letter = (i) => String.fromCharCode(97 + i);
export const optionLine = (opts) => opts.map((o, i) => `${letter(i)}) ${o}`).join('  ');

/** Who is asking, as one short label: name@host, name, or host. */
export function whoLabel(a) {
  const name = a.sessionName || (a.sessionId ? String(a.sessionId).slice(0, 8) : null);
  return name && a.origin ? `${name} on ${a.origin}` : name || a.origin || 'an agent';
}

// The least of a session's name kept in an ask's text while a delegate's reason can still give way, and after it.
const NAME_FIRST = 60, NAME_LEAST = 8;
/** words cut (to `least` characters at the least) until make(words), a text in the form its channel sends, fits limit. */
function cutToFit(words, least, limit, make) {
  let n = words.length;
  const cut = () => (n ? clip(words, n) : '');
  for (;;) {
    const over = make(cut()).length - limit;
    if (over <= 0 || n <= least) return cut();
    n = Math.max(least, n - over);
  }
}

/**
 * One ask as a text. The words around the question give way when the text is over the channel's limit as sent: a long
 * session name, then a delegate's reason, then the rest of the name. The questions, their options, the code and the
 * reply line are never cut (normalizeQuestions bounds them, counted as written).
 */
export function askText(a, { channel = 'telegram', reminder = false, escalation = false } = {}) {
  const limit = TEXT_LIMITS[channel] ?? 1600;
  let name = a.sessionName ? String(a.sessionName) : '';
  let reason = a.escalation ? clip(oneLine(a.escalation.reason), 200) : '';
  const text = () => askLines(name ? { ...a, sessionName: name } : a, reason, { channel, reminder, escalation });
  if (text().length <= limit) return text();
  const fitName = (least) => { name = cutToFit(name, least, limit, (x) => { name = x; return text(); }); };
  fitName(NAME_FIRST);
  reason = cutToFit(reason, 0, limit, (x) => { reason = x; return text(); });
  fitName(NAME_LEAST);
  return text();
}

function askLines(a, reason, { channel, reminder, escalation }) {
  const head = `${reminder ? 'Reminder: ' : escalation ? 'Still waiting: ' : ''}Drover ask ${a.code} · ${whoLabel(a)}${a.urgency === 'urgent' ? ' (urgent)' : ''}${a.questions.length > 1 ? ` · ${a.questions.length} questions` : ''}`;
  const lines = [head];
  // Sent on by a delegate: its reason first (its own words, so marked as the delegate's).
  if (a.escalation) lines.push(`(${String(a.escalation.by).replace(/^delegate:/, '')} sends this to you${reason ? `: ${reason}` : ''})`);
  if (a.questions.length === 1) {
    const q = a.questions[0];
    lines.push(q.question);
    if (q.options.length) lines.push(optionLine(q.options));
    lines.push(q.options.length ? `Reply: ${a.code} ${letter(0)}${channel === 'telegram' ? ', tap a button,' : ''} or any text` : `Reply: ${a.code} <your answer>`);
  } else {
    a.questions.forEach((q, i) => lines.push(`${i + 1}) ${q.question}${q.options.length ? `  ${optionLine(q.options)}` : ''}`));
    const sample = a.questions.map((q, i) => `${i + 1}${q.options.length ? letter(Math.min(1, q.options.length - 1)) : ' yes'}`).join('; ');
    // A ; or a line break splits one answer from the next, so a free-text answer does not swallow a later question.
    lines.push(`Reply like: ${a.code} ${sample} (or one answer per line)`);
  }
  if (a.expiresAt && !reminder) lines.push(`Expires ${shortTime(a.expiresAt)}`);
  return forChannel(lines.join('\n'), channel);
}

/** Several asks in one text (held asks released together). */
export function batchText(list, { channel = 'telegram' } = {}) {
  if (list.length === 1) return askText(list[0], { channel });
  const lines = [`Drover: ${list.length} asks`];
  for (const a of list) {
    const q = a.questions[0];
    const first = `${a.code} · ${whoLabel(a)}${a.urgency === 'urgent' ? ' (urgent)' : ''}: ${a.questions.length > 1 ? `${a.questions.length} questions. 1) ` : ''}${q.question}${q.options.length ? `  ${optionLine(q.options)}` : ''}`;
    lines.push(first);
    a.questions.slice(1).forEach((x, i) => lines.push(`   ${i + 2}) ${x.question}${x.options.length ? `  ${optionLine(x.options)}` : ''}`));
  }
  lines.push(`Reply like: ${list.slice(0, 2).map((a) => `${a.code} ${a.questions[0].options.length ? 'a' : 'yes'}`).join('; ')}`);
  return forChannel(lines.join('\n'), channel);
}

/** The answer to help: how to reply. An SMS acknowledgement is cut at 300 characters (core/ask/router.js ack). */
export function helpText({ channel = 'telegram', open = 0 } = {}) {
  return `Drover texts you agents' questions here, each with a code like K7. Answer with the code and a letter (K7 b, or 7b), any words (K7 after lunch), several at once (1a; 2b; 3 yes), or a button. Also: status, pause asks 2h, stop, resume${channel === 'sms' ? ' (after STOP on SMS: START)' : ''}.${open ? ` ${open} open now: reply status.` : ''}`;
}

/** "14:05 ET"-style time for texts, in the owner's zone. */
export function shortTime(iso, tz = 'America/New_York') {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(iso)); } catch { return String(iso); }
}

/** One answer as words: "b (no, tomorrow)" or "\"ship it after lunch\"". */
export function answerWords(q, x) {
  if (x.option !== null && x.option !== undefined && q?.options?.[x.option] !== undefined) return `${letter(x.option)} (${q.options[x.option]})${x.text ? ` + "${clip(oneLine(x.text), 300)}"` : ''}`;
  return `"${clip(oneLine(x.text ?? ''), 600)}"`;
}

/** What the asking session receives: provenance first, then the answer, then how to check it. remaining: open questions. */
/**
 * standing: question -> the answer an earlier message gave it, for the parts of a partly fresh reply that answer a
 * question again: those parts are follow-ups (the first answer stands), the rest the owner's decision.
 */
export function deliveryText(a, ans, { followUp = false, channel, ownerName = OWNER_NAME, remaining = [], standing = null } = {}) {
  const via = channel ?? ans.channel ?? String(ans.source ?? '').split(':')[1] ?? 'text';
  const again = (x) => (standing?.has(x.q) ? ` (follow-up: question ${x.q + 1} was answered ${answerWords(a.questions[x.q], standing.get(x.q))} first; that answer stands)` : '');
  const parts = a.questions.length === 1
    ? [answerWords(a.questions[0], ans.answers[0] ?? {})]
    : ans.answers.map((x) => `${x.q + 1}: ${answerWords(a.questions[x.q], x)}${again(x)}`);
  // A delegate's answer says whose it is: never the owner's verified header.
  const dlg = /^delegate:([a-z][a-z0-9-]{0,30})$/.exec(String(ans.source ?? ''));
  const head = dlg
    ? `[${dlg[1][0].toUpperCase()}${dlg[1].slice(1)} for ${ownerName}, delegate${followUp ? ', follow-up' : ''}] ${a.code ?? 'ask'} → ${parts.join(' · ')}`
    : `[${ownerName} via ${via}, verified${followUp ? ', follow-up' : ''}] ${a.code ?? 'ask'} → ${parts.join(' · ')}`;
  const q = a.questions.length === 1 ? `Question: ${clip(a.questions[0].question, 300)}` : `Questions: ${a.questions.map((x, i) => `${i + 1}) ${clip(x.question, 120)}`).join(' ')}`;
  const still = remaining.length ? `\nStill open: ${remaining.map((i) => `${i + 1}) ${clip(a.questions[i]?.question ?? '', 80)}`).join(' ')}` : '';
  return `${head}\n${q}${still}\n(ask ${a.askId}; check it with drover_ask_get)`;
}

/** What the asking session receives when nobody answered in time, or the owner stopped asks. */
export function closedText(a, why) {
  return `[Drover ask ${a.code ?? a.askId}] ${why}. Question: ${clip(a.questions[0]?.question ?? '', 200)}\n(ask ${a.askId})`;
}

export { clip, oneLine, letter };

/**
 * head, body and foot as one text, the body cut so that the text fits the channel in the form it is sent in: SMS writes
 * some marks longer (the cut's own … is three characters there), and Twilio refuses a text one character over.
 */
function fitText(head, body, foot, channel) {
  const limit = TEXT_LIMITS[channel] ?? 1600;
  let room = Math.max(0, limit - head.length - foot.length);
  for (;;) {
    const text = `${head}${room ? clip(body, room) : ''}${foot}`;
    const over = forChannel(text, channel).length - limit;
    if (over <= 0 || !room) return text;
    room = Math.max(0, Math.min(room, body.length) - over);
  }
}

/**
 * One text for the owner's pending pages (heads-ups, not questions): one line each, newest last, cut to fit the
 * smallest channel. Never carries a code: nothing in it is answered.
 */
export function pageText(pages, { channel = 'sms' } = {}) {   // the channel's form (GSM for SMS) is applied as it is sent
  const head = `Drover: ${pages.length > 1 ? `${pages.length} updates\n` : ''}`;
  const foot = '\n(No reply needed. Reply pause asks 2h or stop to quiet texts.)';
  const lines = pages.map((p) => clip(oneLine(`${p.urgent ? 'URGENT ' : ''}${p.title}${p.body ? `: ${p.body}` : ''}`), pages.length > 1 ? 300 : 900));
  return fitText(head, lines.length > 1 ? lines.map((l) => `- ${l}`).join('\n') : lines[0] ?? '', foot, channel);
}

/**
 * The text of one direct page (ask.page): its title, then its body as written (lines kept), cut to the channel's
 * limit. unsent: its files this channel cannot carry, named so the owner knows they exist.
 */
export function directPageText(p, { channel = 'sms', unsent = [] } = {}) {
  const head = `Drover: ${p.urgent ? 'URGENT ' : ''}${oneLine(p.title)}`;
  const note = unsent.length ? `\n(${unsent.length} file${unsent.length > 1 ? 's' : ''} not sent by ${channel}: ${unsent.map((f) => f.name).join(', ')})` : '';
  const foot = '\n(No reply needed. Reply pause asks 2h or stop to quiet texts.)';
  const body = String(p.body ?? '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return fitText(`${head}${body ? '\n' : ''}`, body, `${note}${foot}`, channel);
}
