// The ask hub: the one daemon that texts the owner and reads the answers (DROVER_ASK_HUB names its host).
//
// Asks are recorded where they are asked (core/ask/ops.js ask.create). Every tick (15 s) the hub
//   1. pulls the open asks of the fleet hosts it may read (same identity, core/placement.js; or DROVER_ASK_HOSTS)
//      with ask.list over the ssh rpc peers it already holds, and takes the new ones; asks made on the hub itself
//      are taken at once
//   2. gives each a code and texts it, or holds it (quiet hours, a pause, the rate limit) and later sends the held
//      ones together in one text
//   3. reminds once before expiry, escalates an urgent ask to the next channel, expires what nobody answered
//   4. retries a delivery that did not reach the asking host
// A reply comes in through a channel (Telegram webhook or long poll, Twilio webhook, imsg watch). Only a verified one
// (the channel's own authentication, then the owner's sender id) is an answer; it is recorded, delivered to the asking
// session on its host (ask.deliver there, which uses sessions.message: handoff chains included), and acknowledged.
// Anything else is recorded as an untrusted inbound and never delivered as the owner's word.
//
// One in-process mutex orders every change (a tick, a reply, a create, a cancel), so an ask is never coded, sent or
// answered twice by this daemon. Network pulls run outside it.
import { foldAsks, normalizeQuestions, nextCode, askText, batchText, answerWords, whoLabel, forChannel, clip, oneLine, pageText, directPageText, TERMINAL, TEXT_LIMITS, FILE_LIMITS } from './model.js';
import { uuidv7 } from '../ids.js';
import { readConfig, mayText, channelOrder, reminderAt, pauseState, rateState } from './policy.js';
import { parseReply } from './parse.js';
import * as delegates from '../delegates.js';
import * as hubkey from './hubkey.js';
import { ADAPTERS, usableChannels } from './channels/index.js';
import { OWNER } from '../owner.js';

export const TICK_MS = 15_000;
const PULL_TIMEOUT_MS = 15_000;
const RETRY_MS = 2 * 60_000;
const UNTRUSTED_PER_HOUR = 30;
const RECENT_MS = 3_600_000;

export const _deps = {
  append: null,          // (event) => stored event       (core/ask/ops.js wires these)
  since: async (ts) => (await import('../events.js')).since(ts),   // truth-file events after a time
  readEvents: null,      // () => events
  call: null,            // (host, op, args, {timeoutMs}) => result; host 'local' runs here
  askHosts: async () => [],
  hostName: () => 'local',
  now: () => Date.now(),
  env: process.env,
  channels: ADAPTERS,
  log: (...a) => console.error('[ask]', ...a),
  publicBase: () => null,
  removeFiles: async () => {},   // (files) => delete the hub's copies of a direct page's files (core/ask/ops.js)
};

const sourceFor = (channel) => `${OWNER}:${channel}`;
// A reply with no words to read: bare media (an MMS photo, a sticker), or the text a phone sends for a reaction
// (iMessage tapbacks reach SMS and other phones as 'Liked "..."', and as 'Reacted 👍 to "..."' since iOS 18). It is
// recorded, never answered or acknowledged: a tap on the acknowledgement must not start a conversation.
const REACTION = /^(?:Liked|Loved|Disliked|Laughed at|Emphasized|Questioned|Reacted .{1,12}? to|Removed an? .{1,20}? from) (?:[“"'].*[”"']|an? (?:image|attachment|video|audio message|sticker))$/su;
export const wordless = (text) => !String(text ?? '').trim() || REACTION.test(String(text).trim());
const sameHost = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
/** Where an ask's answer goes: 'local' for the hub's own, else the alias the hub reached the asking host by. */
const targetOf = (a) => { const h = a.deliverTo ?? a.origin; return !h || sameHost(h, _deps.hostName()) ? 'local' : h; };
/** Exponential backoff from the WAL (so a restart keeps it): 2 min after the first failure, doubling, at most 30. */
export function retryDue(failures, lastTs, now) {
  if (!failures) return true;
  return now - Date.parse(lastTs) >= Math.min(30 * 60_000, RETRY_MS * 2 ** (failures - 1));
}

export class Router {
  constructor() {
    this.lock = Promise.resolve();
    this.timer = null;
    this.stops = [];
    this.seen = new Set();            // provider message ids handled in this process
    this.untrusted = new Map();       // channel -> [ts] of recorded untrusted inbounds (an hour)
    this.hostBackoff = new Map();     // host -> ms before which it is not pulled again
    this.running = false;
    this.disabled = new Map();        // channel -> why the hub will not use it (a failed safety check, the owner's carrier opt-out)
    this.tickSends = [];              // texts sent since the last fold was read: they count against the rate limit at once
    this.backAt = new Map();          // channel -> when it came back (an SMS opt-in): its failures before then are forgiven
    this.webhook = null;              // Telegram by webhook: { url, ok, tries, at } until Telegram has taken it
    this.cleaned = new Set();         // direct pages whose file copies this process removed (or tried to)
  }

  /** Run fn with the router's lock held; returns its result. */
  exclusive(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  config() { return readConfig(_deps.env); }
  usable(cfg = this.config()) { return usableChannels(cfg.order.concat(['telegram', 'imessage', 'sms'].filter((c) => !cfg.order.includes(c))), _deps.channels, _deps.env).filter((c) => !this.disabled.has(c)); }
  async state() { this.tickSends = []; return foldAsks(await _deps.readEvents()); }
  /** The sends the rate limit counts: the fold's, and those since (a tick sends several texts off one fold). */
  sendsSoFar(st) { return [...st.sends, ...this.tickSends]; }

  // ------------------------------------------------------------ taking and texting
  /** Give an ask its code (it is the hub's now) and try to text it. origin: the host alias to deliver back to. */
  async take(ask, alias = null) {
    const origin = alias ?? _deps.hostName();
    const st = await this.state();
    const known = st.asks.get(ask.askId);
    if (known?.code) return known;
    const now = _deps.now();
    // Another host's ask is that host's data: checked like a new one, so a malformed one is skipped, not every tick broken.
    let questions;
    try { questions = normalizeQuestions({ questions: ask.questions }); } catch (e) { _deps.log('skipping an ask from', alias ?? 'here', ask.askId, e.message); return null; }
    const code = nextCode([...st.asks.values()], now);
    if (!code) { _deps.log('no free code: 99 asks are open'); return null; }
    const copy = { origin, sessionId: ask.sessionId ?? null, sessionName: ask.sessionName ?? null, cwd: ask.cwd ?? null, questions, urgency: ask.urgency ?? 'normal', expiresAt: ask.expiresAt ?? null, channels: ask.channels ?? null, createdAt: ask.createdAt ?? null, createdBy: ask.createdBy ?? null };
    await _deps.append({ type: 'ask', phase: 'routed', askId: ask.askId, code, origin, hub: _deps.hostName(), ask: copy });
    if (alias && !sameHost(alias, _deps.hostName())) {
      // Signed, as every call the hub makes to an asking host (core/ask/hubkey.js): that host takes no unsigned one.
      const mark = { askId: ask.askId, phase: 'routed', code, hub: _deps.hostName() };
      hubkey.signCall('ask.mark', mark).then((sig) => _deps.call(alias, 'ask.mark', { ...mark, sig }, { timeoutMs: PULL_TIMEOUT_MS })).catch((e) => _deps.log('ask.mark routed', origin, e.message));
    }
    const taken = { ...copy, askId: ask.askId, code, deliverTo: origin, status: 'open', routedAt: new Date(now).toISOString(), escalation: null, sends: [], answers: [], followUps: [], deliveries: [] };
    const hold = this.delegateHold(taken, now);
    if (hold) {
      delegates.emitItem({ type: 'ask', delegate: hold.delegate, askId: ask.askId, code, origin, sessionId: copy.sessionId, sessionName: copy.sessionName, cwd: copy.cwd, createdBy: copy.createdBy, urgency: copy.urgency, expiresAt: copy.expiresAt, holdUntil: new Date(hold.until).toISOString(), questions: questions.map((q) => ({ question: q.question, options: q.options })) });
      delegates.audit(hold.delegate, 'notice', { item: `ask:${ask.askId}`, code, kind: 'ask', holdUntil: new Date(hold.until).toISOString() }).catch(() => {});
    }
    return taken;
  }

  /** While a delegate may answer an ask first: { delegate, until }, or null when the ask goes to the owner now. */
  delegateHold(a, now = _deps.now()) {
    if (a.escalation) return null;
    const h = delegates.holdFor(a.urgency);
    if (!h) return null;
    const until = Date.parse(a.routedAt ?? a.createdAt ?? new Date(now).toISOString()) + h.ms;
    if (now < until) return { delegate: h.delegate, until };
    if (!this.holdsOver) this.holdsOver = new Set();
    if (!this.holdsOver.has(a.askId)) { this.holdsOver.add(a.askId); delegates.audit(h.delegate, 'timeout', { item: `ask:${a.askId}`, code: a.code ?? null, kind: 'ask' }).catch(() => {}); }
    return null;
  }

  /** The open ask a delegate names, by code (K7) or id. */
  async openAsk(ref) {
    const st = await this.state();
    const r = String(ref ?? '').trim();
    const a = st.asks.get(r) ?? [...st.asks.values()].find((x) => x.code && x.code === r.toUpperCase() && x.status === 'open');
    return a ?? null;
  }

  /** A delegate sends an ask to the owner now, with its reason. */
  delegateEscalate(ref, { delegate, reason }) {
    return this.exclusive(async () => {
      const a = await this.openAsk(ref);
      if (!a) return { ok: false, status: 404, error: `no open ask ${ref}` };
      if (a.status !== 'open') return { ok: false, status: 409, error: `${a.code} is ${a.status}` };
      if (!a.escalation) await _deps.append({ type: 'ask', phase: 'escalated', askId: a.askId, by: delegates.actorOf(delegate), reason: clip(oneLine(reason || 'no reason given'), 300) });
      const after = (await this.state()).asks.get(a.askId);
      const texted = after.sends.some((s) => s.ok && ['ask', 'batch', 'escalation'].includes(s.kind));
      const r = texted ? { sent: [], held: [], already: true } : await this.textOut([after]);
      if (!texted) delegates.emitEscalation({ delegate, key: `ask|${a.askId}`, title: `${delegates.labelOf(delegate)}: ${a.code} needs you`, body: `${clip(oneLine(reason || ''), 200)} · ${clip(a.questions[0]?.question ?? '', 200)}`, urgent: a.urgency === 'urgent' });
      return { ok: true, askId: a.askId, code: a.code, sentTo: r.sent ?? [], held: r.held ?? [], ...(texted ? { alreadyWithOwner: true } : {}) };
    });
  }

  /**
   * A delegate's answer to an ask: read like the owner's reply (a letter, a number, words), recorded as the delegate's
   * (source delegate:<id>), and delivered to the asking session under the delegate's own header. An asking host whose
   * Drover predates delegate answers would refuse it: such an ask goes to the owner instead.
   */
  delegateAnswer(ref, { delegate, text, reason }) {
    return this.exclusive(async () => {
      const a = await this.openAsk(ref);
      if (!a) return { ok: false, status: 404, error: `no open ask ${ref}` };
      if (a.status !== 'open') return { ok: false, status: 409, error: `${a.code} is ${a.status}` };
      const words = String(text ?? '').trim();
      if (!words) return { ok: false, status: 400, error: 'an answer is required' };
      const r = parseReply(`${a.code} ${words}`, { asks: [a], target: a.askId });
      const mine = r.answers.find((x) => x.askId === a.askId);
      if (!mine) return { ok: false, status: 400, error: `could not read "${clip(words, 80)}" as an answer to ${a.code}` };
      const origin = targetOf(a);
      if (origin !== 'local') {
        const s = await _deps.call(origin, 'ask.status', {}, { timeoutMs: 10_000 }).catch(() => null);
        if (s?.delegateAnswers !== true) {
          await _deps.append({ type: 'ask', phase: 'escalated', askId: a.askId, by: delegates.actorOf(delegate), reason: `the asking host (${origin}) runs a Drover that cannot take a delegate's answer` });
          const after = (await this.state()).asks.get(a.askId);
          const t = await this.textOut([after]);
          return { ok: false, status: 409, error: `${origin} cannot take a delegate's answer yet: sent to the owner instead`, sentTo: t.sent };
        }
      }
      const pid = `delegate:${uuidv7()}`;
      const ev = await _deps.append({ type: 'ask', phase: 'answered', askId: a.askId, answers: mine.answers, source: delegates.actorOf(delegate), channel: 'delegate', providerMessageId: pid, sender: delegates.actorOf(delegate), raw: clip(words, 2000), untrusted: false, ...(reason ? { reason: clip(oneLine(reason), 500) } : {}) });
      const ans = { answers: mine.answers, source: ev.source, channel: 'delegate', providerMessageId: pid, sender: ev.sender, raw: ev.raw };
      const line = await this.#answer(a, mine.answers, { channel: 'delegate', providerMessageId: pid, sender: ev.sender }, { followUp: false, ans });
      return { ok: true, askId: a.askId, code: a.code, result: line };
    });
  }

  /** Text the asks that may go now, together per channel; failures fall over to the next channel. */
  async textOut(list, { kind = null } = {}) {
    const cfg = this.config();
    const st = await this.state();
    const now = _deps.now();
    const usable = this.usable(cfg);
    const groups = new Map();   // first channel -> asks
    const held = [];
    // Quiet hours, pauses and stops per ask here; the rate limit per text below, as each one goes.
    const unlimited = { ...cfg, ratePerHour: Infinity };
    for (const a of list) {
      // A delegate answers first: the ask waits for it (core/delegates.js), unless it was sent on, or the hold is over.
      const hold = this.delegateHold(a, now);
      if (hold) { held.push({ askId: a.askId, code: a.code, why: `with ${hold.delegate}`, until: hold.until }); continue; }
      const may = mayText(a, { now, config: unlimited, sends: [], controls: st.controls });
      if (!may.send) { held.push({ askId: a.askId, code: a.code, why: may.why, until: may.until }); continue; }
      const chans = channelOrder(a, { order: cfg.order, usable });
      if (!chans.length) { held.push({ askId: a.askId, code: a.code, why: 'no channel is configured on the hub', until: null }); continue; }
      // Urgent asks batch apart: a batch passes the rate limit only when all of it is urgent.
      const k = `${chans.join(',')}|${a.urgency === 'urgent' ? 'urgent' : 'normal'}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(a);
    }
    const sent = [];
    for (const [k, group] of groups) {
      const chans = k.split('|')[0].split(',');
      // A batch must fit every channel it may go out on, each measured as that channel writes it: the forms differ (SMS
      // rewrites marks and accents into the GSM alphabet; only Telegram's text names its buttons).
      const fits = (asks) => chans.every((c) => batchText(asks, { channel: c }).length <= (TEXT_LIMITS[c] ?? 1600));
      const chunks = [];
      for (const a of group) {
        const last = chunks.at(-1);
        if (last && fits([...last, a])) last.push(a); else chunks.push([a]);
      }
      for (const asks of chunks) {
        const urgent = asks.every((a) => a.urgency === 'urgent');
        const rate = rateState(this.sendsSoFar(st), now, cfg);
        if (!urgent && !rate.allowed) { for (const a of asks) held.push({ askId: a.askId, code: a.code, why: 'rate limit', until: rate.nextAt }); continue; }
        let done = false;
        for (const ch of chans.filter((c) => !this.disabled.has(c))) {
          const r = await this.sendOn(ch, asks, { kind: kind ?? (asks.length > 1 ? 'batch' : 'ask') });
          if (r.ok) { sent.push({ channel: ch, codes: asks.map((a) => a.code), providerId: r.providerId }); done = true; break; }
        }
        if (!done) for (const a of asks) held.push({ askId: a.askId, code: a.code, why: 'every channel failed', until: now + RETRY_MS });
      }
    }
    return { sent, held };
  }

  /**
   * One text on one channel for these asks; records it either way. files (a direct page's, on a channel that carries
   * them) go after the text; once the text is out, a file that fails is reported (fileErrors), not retried, so the
   * owner never gets the same text twice.
   */
  async sendOn(channel, asks, { kind = 'ask', text = null, extra = null, files = [] } = {}) {
    const adapter = _deps.channels[channel];
    // Every text goes through the channel's form (SMS: the GSM alphabet when the text fits it), acknowledgements and notices included.
    const body = text !== null ? forChannel(text, channel) : (kind === 'reminder' || kind === 'escalation' ? askText(asks[0], { channel, reminder: kind === 'reminder', escalation: kind === 'escalation' }) : asks.length > 1 ? batchText(asks, { channel }) : askText(asks[0], { channel }));
    try {
      const r = await adapter.send({ text: body, asks: kind === 'ack' || kind === 'notice' || kind === 'page' ? [] : asks, kind, ...(files.length ? { files } : {}) }, { env: _deps.env });
      const fileRecord = files.length ? { files: files.map((f) => f.name), fileErrors: (r.fileErrors ?? []).map((x) => ({ name: String(x.name ?? ''), error: clip(String(x.error ?? ''), 200) })) } : {};
      await _deps.append({ type: 'ask', phase: 'sent', askIds: asks.map((a) => a.askId), ...(asks.length === 1 ? { askId: asks[0].askId } : {}), ...(extra ?? {}), ...fileRecord, channel, kind, ok: true, providerId: r.providerId ?? null, messageIds: r.messageIds ?? [], text: clip(body, 1500) });
      this.tickSends.push({ ts: new Date(_deps.now()).toISOString(), kind, ok: true });
      return { ok: true, providerId: r.providerId, ...(files.length ? { fileErrors: fileRecord.fileErrors } : {}) };
    } catch (e) {
      _deps.log(`send ${channel} failed`, e.message);
      // Twilio 21610: the owner texted STOP, and the carrier opt-out blocks every text until they text START.
      if (channel === 'sms' && Number(e.code) === 21610) this.disabled.set('sms', 'the owner texted STOP to the SMS number: Twilio sends nothing until they text START');
      await _deps.append({ type: 'ask', phase: 'sent', askIds: asks.map((a) => a.askId), ...(asks.length === 1 ? { askId: asks[0].askId } : {}), ...(extra ?? {}), channel, kind, ok: false, error: clip(e.message, 300) });
      return { ok: false, error: e.message };
    }
  }

  /** A short text back to the owner on the channel a reply came in on (never counted against the rate limit). */
  async ack(channel, text, { button = null } = {}) {
    if (button && channel === 'telegram') { await _deps.channels.telegram.answerButton(button.id, text, { env: _deps.env }); return; }
    const st = await this.state();
    if (pauseState(st.controls, _deps.now()).stopped && !/^Stopped/.test(text) && !/^Resumed/.test(text)) return;   // after stop: silence
    await this.sendOn(channel, [], { kind: 'ack', text: channel === 'sms' ? clip(text, 300) : text }).catch(() => {});
  }

  /** Rewrite the Telegram messages that carried an ask (answered, expired, cancelled). Best effort. */
  async markMessages(ask, line) {
    if (!_deps.channels.telegram?.configured(_deps.env)) return;
    const st = await this.state();
    const mine = st.sends.filter((s) => s.channel === 'telegram' && s.ok !== false && s.providerId && (s.askIds ?? [s.askId]).includes(ask.askId) && s.kind !== 'ack');
    for (const s of mine) {
      const others = (s.askIds ?? []).filter((id) => id !== ask.askId);
      // A batch keeps its buttons for the asks still open in it: only a message about this ask alone is rewritten.
      if (others.some((id) => st.asks.get(id)?.status === 'open')) continue;
      await _deps.channels.telegram.edit(s.providerId, `${s.text ?? askText(ask)}\n\n${line}`, { env: _deps.env }).catch((e) => _deps.log('telegram edit', e.message));
    }
  }

  // ------------------------------------------------------------ the tick
  /** Pull open asks from the hosts the hub reads (outside the lock). Returns [{host, asks}] for the ones that answered. */
  async pull() {
    const hosts = (await _deps.askHosts().catch(() => [])).filter((h) => h && h !== 'local' && !sameHost(h, _deps.hostName()));
    const now = _deps.now();
    const out = [];
    await Promise.all(hosts.map(async (h) => {
      if ((this.hostBackoff.get(h) ?? 0) > now) return;
      try {
        const r = await _deps.call(h, 'ask.list', { mine: true, status: 'open', recentMs: RECENT_MS, limit: 200 }, { timeoutMs: PULL_TIMEOUT_MS });
        this.hostBackoff.delete(h);
        out.push({ host: h, asks: Array.isArray(r?.asks) ? r.asks : [] });
      } catch (e) {
        // An older Drover there (no ask.list) or a host that is down: try it again in a while.
        this.hostBackoff.set(h, now + (/unknown op ask\.list/.test(e?.message ?? '') ? 30 * 60_000 : 2 * 60_000));
      }
    }));
    return out;
  }

  async tick() {
    if (this.webhook && !this.webhook.ok && retryDue(this.webhook.tries, this.webhook.at, _deps.now())) await this.registerWebhook();
    const pulled = await this.pull();
    const report = await this.exclusive(() => this.#tick(pulled));
    for (const { a, ans, followUp } of report.redeliver.splice(0)) {
      const r = await this.deliver(a, ans, { followUp });
      report.delivered.push(`${a.code}:${r.ok ? 'ok' : r.final ? 'final' : 'failed'}`);
    }
    for (const a of report.renotify.splice(0)) await this.tellAsker(a, 'expired without an answer');
    delete report.redeliver; delete report.renotify;
    return report;
  }

  async #tick(pulled) {
    const now = _deps.now();
    const report = { taken: [], sent: [], held: [], reminded: [], escalated: [], expired: [], cancelled: [], delivered: [] };
    let st = await this.state();
    // 1. new asks: from the pulled hosts, and the hub's own not yet coded.
    for (const { host, asks } of pulled) {
      for (const a of asks) {
        const here = st.asks.get(a.askId);
        if (a.status === 'open' && !here?.code) { const t = await this.take(a, host); if (t) report.taken.push(t.code); }
        else if (here?.status === 'open' && (a.status === 'cancelled' || a.status === 'expired')) {
          await _deps.append({ type: 'ask', phase: a.status, askId: a.askId, reason: `${a.status} on ${host}${a.why ? `: ${a.why}` : ''}` });
          await this.markMessages(here, a.status === 'cancelled' ? 'Withdrawn by the asker.' : 'Expired.');
          report.cancelled.push(here.code);
        }
      }
    }
    for (const a of st.asks.values()) if (a.status === 'open' && !a.code && (!a.origin || sameHost(a.origin, _deps.hostName()))) { const t = await this.take(a); if (t) report.taken.push(t.code); }
    st = await this.state();
    // 2. expiry, then the asks never texted (held, or taken just now), then reminders and escalations.
    const open = [...st.asks.values()].filter((a) => a.status === 'open' && a.code);
    for (const a of open) {
      if (a.expiresAt && Date.parse(a.expiresAt) <= now) {
        const left = a.questions.length - a.answeredQs.size;
        const why = a.answeredQs.size ? `expired with ${left} of ${a.questions.length} questions unanswered` : 'expired without an answer';
        await _deps.append({ type: 'ask', phase: 'expired', askId: a.askId, reason: a.answeredQs.size ? why : 'nobody answered in time' });
        await this.markMessages(a, a.answeredQs.size ? `Expired: ${left} of ${a.questions.length} questions unanswered.` : 'Expired: no answer in time.');
        await this.tellAsker(a, why);
        report.expired.push(a.code);
      }
    }
    st = await this.state();
    const live = [...st.asks.values()].filter((a) => a.status === 'open' && a.code);
    const untexted = live.filter((a) => {
      if (a.sends.some((s) => s.ok && ['ask', 'batch', 'escalation'].includes(s.kind))) return false;
      // A channel that came back forgives what failed on it before: those asks go out now, not after the backoff.
      const failed = a.sends.filter((s) => !s.ok && ['ask', 'batch'].includes(s.kind) && !(Date.parse(s.ts) <= (this.backAt.get(s.channel) ?? -1)));
      return retryDue(failed.length, failed.at(-1)?.ts, now);
    });
    if (untexted.length) { const r = await this.textOut(untexted); report.sent.push(...r.sent); report.held.push(...r.held); }
    const cfg = this.config();
    const usable = this.usable(cfg);
    for (const a of live) {
      const ok = a.sends.filter((s) => s.ok && s.kind !== 'ack');
      if (!ok.length) continue;
      const remindAt = reminderAt(a);
      if (remindAt && remindAt <= now && !a.sends.some((s) => s.kind === 'reminder')) {
        const may = mayText(a, { now, config: cfg, sends: this.sendsSoFar(st), controls: st.controls });
        if (may.send) { const ch = ok[0].channel; const r = await this.sendOn(ch, [a], { kind: 'reminder' }); if (r.ok) report.reminded.push(a.code); }
      }
      if (a.urgency === 'urgent') {
        const last = Math.max(...ok.map((s) => Date.parse(s.ts)));
        const used = new Set(ok.map((s) => s.channel));
        // The channels the ask has not reached, in order. One whose escalation failed lately waits out the send backoff,
        // and a failure falls through to the next, so a dead channel never keeps a working one from being tried.
        const failedOn = (c) => a.sends.filter((s) => !s.ok && s.kind === 'escalation' && s.channel === c);
        const ready = (c) => { const f = failedOn(c); return retryDue(f.length, f.at(-1)?.ts, now); };
        if (now - last >= cfg.escalateMs && !pauseState(st.controls, now).stopped) {
          for (const c of channelOrder(a, { order: cfg.order, usable }).filter((x) => !used.has(x) && ready(x))) {
            const r = await this.sendOn(c, [a], { kind: 'escalation' });
            if (r.ok) { report.escalated.push(`${a.code}:${c}`); break; }
          }
        }
      }
    }
    // Pages (heads-ups, not questions) that may go now.
    const paged = await this.#sendPages();
    if (paged.sent.length) report.paged = paged.sent;
    // 3. answers recorded here that did not reach the asking host yet, and expiry notices that did not (sent after the
    // lock is let go).
    report.redeliver = [];
    report.renotify = [];
    // The hub's own asks too: there ask.mark records each try in this same truth file.
    for (const a of st.asks.values()) {
      if (a.status !== 'expired') continue;
      const ds = a.deliveries.filter((d) => d.kind === 'expired');
      if (ds.length && !ds.some((d) => d.ok || d.final) && retryDue(ds.length, ds.at(-1).ts, now)) report.renotify.push(a);
    }
    for (const a of st.asks.values()) {
      for (const ans of [...a.answers, ...a.followUps]) {
        if (!ans.providerMessageId) continue;
        const ds = a.deliveries.filter((d) => d.providerMessageId === ans.providerMessageId);
        if (ds.some((d) => d.ok || d.final)) continue;
        if (!retryDue(ds.length, ds.at(-1)?.ts, now)) continue;
        report.redeliver.push({ a, ans, followUp: ans !== a.answers[0] });
      }
    }
    return report;
  }

  // ------------------------------------------------------------ answers
  /** Hand an answer to the host that asked (ask.deliver there sends it to the session). Records how it went. */
  async deliver(a, ans, { followUp = false } = {}) {
    const origin = targetOf(a);
    const args = { askId: a.askId, code: a.code, answers: ans.answers, source: ans.source, channel: ans.channel, providerMessageId: ans.providerMessageId, sender: ans.sender, raw: ans.raw, followUp, hub: _deps.hostName() };
    try {
      if (origin !== 'local') args.sig = await hubkey.signCall('ask.deliver', args);
      const r = await _deps.call(origin, 'ask.deliver', args, { timeoutMs: 60_000 });
      // On the hub's own asks, ask.deliver here already recorded the delivery in this same truth file.
      if (origin !== 'local') await _deps.append({ type: 'ask', phase: 'delivered', askId: a.askId, ok: r?.ok !== false, final: r?.final === true, providerMessageId: ans.providerMessageId, to: { host: origin, sessionId: a.sessionId ?? null, resolvedTo: r?.resolvedTo ?? null }, ...(r?.ok === false ? { error: clip(r.error ?? 'refused', 300) } : {}), kind: followUp ? 'follow-up' : 'answer' });
      return { ok: r?.ok !== false, final: r?.final === true, error: r?.error ?? null, result: r };
    } catch (e) {
      await _deps.append({ type: 'ask', phase: 'delivered', askId: a.askId, ok: false, final: false, providerMessageId: ans.providerMessageId, to: { host: origin, sessionId: a.sessionId ?? null }, error: clip(e.message, 300), kind: followUp ? 'follow-up' : 'answer' });
      return { ok: false, final: false, error: e.message };
    }
  }

  /** Tell the asking session its ask closed without an answer (expired). Best effort. */
  async tellAsker(a, why) {
    const origin = targetOf(a);
    let ok = true, final = false, error = null;
    try {
      const mark = { askId: a.askId, phase: 'expired', code: a.code, hub: _deps.hostName(), why };
      const r = await _deps.call(origin, 'ask.mark', origin === 'local' ? mark : { ...mark, sig: await hubkey.signCall('ask.mark', mark) }, { timeoutMs: PULL_TIMEOUT_MS });
      // The asking host was reached but its session not told: a failure, retried unless the session is gone (final).
      if (r?.ok === false) { ok = false; final = r.final === true; error = clip(String(r.error ?? 'the session was not told'), 300); }
    }
    catch (e) { ok = false; error = clip(e.message, 300); _deps.log('ask.mark expired', origin, e.message); }
    // The hub's own asks: ask.mark here recorded it. Another host's: recorded here, and retried while it fails.
    if (origin !== 'local') await _deps.append({ type: 'ask', phase: 'delivered', askId: a.askId, ok, ...(final ? { final } : {}), kind: 'expired', to: { host: origin, sessionId: a.sessionId ?? null }, ...(error ? { error } : {}) });
  }

  /** Record a verified answer, deliver it, rewrite the message it answered, and return what to tell the owner. */
  /** Record one ask's answer from a message: in the truth file before anything is sent anywhere. */
  async #record(a, answers, msg) {
    const ev = await _deps.append({ type: 'ask', phase: 'answered', askId: a.askId, answers, source: sourceFor(msg.channel), channel: msg.channel, providerMessageId: msg.providerMessageId, sender: msg.sender, raw: clip(msg.text, 2000), untrusted: false });
    return { answers, source: ev.source, channel: msg.channel, providerMessageId: msg.providerMessageId, sender: msg.sender, raw: ev.raw };
  }

  async #answer(a, answers, msg, { followUp, ans = null }) {
    ans ??= await this.#record(a, answers, msg);
    const d = await this.deliver(a, ans, { followUp });
    // A multi-question ask stays open (its buttons too) until every question has an answer.
    const after = (await this.state()).asks.get(a.askId) ?? a;
    // A question another message answered first keeps that answer: the owner hears which one stands.
    const first = (x) => { const m = after.merged?.[x.q]; return m && m.providerMessageId !== msg.providerMessageId ? m : null; };
    const words = a.questions.length === 1 ? answerWords(a.questions[0], answers[0]) : answers.map((x) => `${x.q + 1}: ${answerWords(a.questions[x.q], x)}${first(x) ? ` (already ${answerWords(a.questions[x.q], first(x))}: that stands)` : ''}`).join(' · ');
    const left = after.questions.length - after.answeredQs.size;
    if (!followUp && after.status !== 'open') await this.markMessages(after, `✓ Answered: ${after.questions.length === 1 ? words : after.merged.map((x, i) => `${i + 1}: ${answerWords(after.questions[i], x)}`).join(' · ')}`);
    const where = whoLabel(a);
    const more = !followUp && after.status === 'open' && left > 0 ? ` (${left} more to answer)` : '';
    return d.ok ? `${a.code} → ${words}${followUp ? ' (follow-up)' : ''}: sent to ${where}${more}` : d.final ? `${a.code} → ${words}: recorded, but ${where} is not running (${clip(d.error ?? '', 120)})` : `${a.code} → ${words}: recorded; ${where} is out of reach, retrying`;
  }

  /**
   * A reply from a channel (already read by its adapter: verified or not). Returns what was done, for tests and logs.
   * Never throws for a bad reply.
   */
  inbound(msg) {
    return this.exclusive(() => this.#inbound(msg)).catch((e) => { _deps.log('inbound failed', e.message); return { error: e.message }; });
  }

  async #inbound(msg) {
    if (!msg) return { ignored: 'nothing to read' };
    const st = await this.state();
    if (!msg.verified) {
      const now = _deps.now();
      const recent = (this.untrusted.get(msg.channel) ?? []).filter((t) => now - t < RECENT_MS);
      if (recent.length < UNTRUSTED_PER_HOUR) {
        recent.push(now); this.untrusted.set(msg.channel, recent);
        await _deps.append({ type: 'ask', phase: 'inbound', channel: msg.channel, untrusted: true, sender: msg.sender, reason: msg.reason ?? 'unverified', providerMessageId: msg.providerMessageId ?? null, text: clip(oneLine(msg.text), 200) });
      }
      return { untrusted: true, reason: msg.reason };   // never an answer, never acknowledged
    }
    // Only the owner's messages reserve their ids: once handled here, or recorded (a restart forgets `seen`), never again.
    if (msg.providerMessageId && (this.seen.has(msg.providerMessageId) || st.handled.has(msg.providerMessageId))) return { duplicate: true };
    if (msg.providerMessageId) { this.seen.add(msg.providerMessageId); if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000)); }
    if (!msg.button && wordless(msg.text)) {
      await _deps.append({ type: 'ask', phase: 'inbound', channel: msg.channel, untrusted: false, sender: msg.sender, reason: 'no words to read (media or a reaction)', providerMessageId: msg.providerMessageId ?? null, text: clip(oneLine(msg.text), 200) });
      return { ignored: 'no words' };
    }
    // The carrier's opt-out over SMS (END, CANCEL, QUIT, or Advanced Opt-Out's OptOutType=STOP): Twilio now refuses our
    // texts to the owner whatever Drover reads, so it is a stop, never an answer to the one open ask.
    if (msg.channel === 'sms' && msg.optOut === 'stop') return this.#command({ command: 'stop' }, msg, st);
    // An edit changes a message the owner already sent: it is read only against the asks that message answered, as a
    // follow-up there, never against whatever is open now. An edit of a message that answered nothing is not read.
    let editAsks = null;
    if (msg.edit) {
      editAsks = [...st.asks.values()].filter((a) => [...a.answers, ...a.followUps].some((x) => x.providerMessageId === msg.original));
      if (!editAsks.length) {
        await _deps.append({ type: 'ask', phase: 'inbound', channel: msg.channel, untrusted: false, sender: msg.sender, reason: 'an edit of a message that answered no ask', providerMessageId: msg.providerMessageId ?? null, text: clip(oneLine(msg.text), 200) });
        await this.ack(msg.channel, 'An edited message is not read as a new answer: send it as a new message.');
        return { ignored: 'edit' };
      }
    }
    const now = _deps.now();
    const candidates = [...st.asks.values()].filter((a) => a.code && (a.status === 'open' || (a.closedAt && now - Date.parse(a.closedAt) < RECENT_MS)));
    // The message a reply or a button belongs to pins the ask exactly.
    // The newest send that carried this message id: ids can repeat over the truth file's life (a replaced Telegram bot
    // numbers its messages from 1 again, in a chat whose id is the owner's either way), and a reply or a tap can only
    // be to a message the owner still sees, the latest one.
    const sentWith = (id) => st.sends.findLast((s) => s.ok !== false && (s.messageIds ?? []).includes(id));
    if (msg.button) {
      const m = /^ask:([A-Z]\d{1,2}):(\d):(\d)$/.exec(msg.button.data);
      const s = msg.replyTo ? sentWith(msg.replyTo) : null;
      const a = m && s ? (s.askIds ?? [s.askId]).map((id) => st.asks.get(id)).find((x) => x?.code === m[1]) : null;
      if (!a) { await this.ack(msg.channel, 'That button is from an ask that is gone.', { button: msg.button }); return { stale: true }; }
      const q = Number(m[2]), o = Number(m[3]);
      if (!a.questions[q]?.options?.[o]) { await this.ack(msg.channel, 'That option does not exist.', { button: msg.button }); return { stale: true }; }
      if (a.status !== 'open' && a.answers.length) { await this.ack(msg.channel, `${a.code} is already answered.`, { button: msg.button }); return { already: true }; }
      if (a.answeredQs.has(q)) { await this.ack(msg.channel, `${a.code}${a.questions.length > 1 ? ` question ${q + 1}` : ''} is already answered.`, { button: msg.button }); return { already: true }; }
      if (a.status !== 'open') { await this.ack(msg.channel, `${a.code} is ${a.status}.`, { button: msg.button }); return { closed: a.status }; }
      const line = await this.#answer(a, [{ q, option: o, text: '' }], msg, { followUp: false });
      await this.ack(msg.channel, line, { button: msg.button });
      return { answered: [a.code] };
    }
    // A reply to one of our messages is bound to the asks it carried, whatever their age (a reply to an acknowledgement
    // or a notice carries none: then it is read like any other message).
    // "<delegate>: ..." is the owner talking to the delegate, never an answer to an ask: it goes to the delegate as the
    // owner's verified words (the only words a delegate may change its own rules on).
    const toDelegate = !editAsks && !msg.replyTo ? this.delegateAddressed(msg.text) : null;
    if (toDelegate) return this.#toDelegate(msg, toDelegate);
    const tied = !editAsks && msg.replyTo ? sentWith(msg.replyTo) : null;
    const tiedAsks = editAsks ?? (tied?.askIds ?? (tied?.askId ? [tied.askId] : [])).map((id) => st.asks.get(id)).filter(Boolean);
    const target = tiedAsks.length === 1 ? tiedAsks[0].askId : null;
    const scope = tiedAsks.length > 1 ? tiedAsks : target ? [...candidates.filter((a) => a.askId !== target), tiedAsks[0]] : candidates;
    const r = parseReply(msg.text, { asks: scope, target });
    if (r.command && !editAsks) return this.#command(r.command, msg, st);
    if (r.ambiguous) {
      const list = scope.filter((a) => a.status === 'open').map((a) => `${a.code} (${clip(a.questions[0].question, 50)})`).join(', ');
      await this.ack(msg.channel, `Which ask? Open: ${list}. Reply like ${scope.find((a) => a.status === 'open')?.code ?? 'K7'} b`);
      await _deps.append({ type: 'ask', phase: 'inbound', channel: msg.channel, untrusted: false, sender: msg.sender, reason: 'ambiguous: several asks are open', providerMessageId: msg.providerMessageId ?? null, text: clip(oneLine(msg.text), 200) });
      return { ambiguous: r.ambiguous.codes };
    }
    if (r.unmatched || !r.answers.length) {
      const d = delegates.active()[0];
      if (d) return this.#toDelegate(msg, d);
      await _deps.append({ type: 'ask', phase: 'inbound', channel: msg.channel, untrusted: false, sender: msg.sender, reason: 'no open ask', providerMessageId: msg.providerMessageId ?? null, text: clip(oneLine(msg.text), 200) });
      await this.ack(msg.channel, 'No open asks right now. (Reply status to list them.)');
      return { unmatched: true };
    }
    // Every answer the message holds is recorded before any is delivered: a delivery can wait a minute on another
    // host, and a restart then must not lose the rest (the message counts as handled once one answer is recorded).
    const recorded = [];
    for (const x of r.answers) { const a = st.asks.get(x.askId); recorded.push({ a, x, ans: await this.#record(a, x.answers, msg) }); }
    const lines = [];
    for (const { a, x, ans } of recorded) lines.push(await this.#answer(a, x.answers, msg, { followUp: a.status !== 'open' || Boolean(editAsks), ans }));
    await this.ack(msg.channel, lines.join('\n'));
    return { answered: r.answers.map((x) => x.code) };
  }

  /** The active delegate a message names first ("lux: ..." or "lux, ..."), or null. */
  delegateAddressed(text) {
    const m = /^\s*([a-z][a-z0-9-]{0,30})\s*[:,]\s*\S/i.exec(String(text ?? ''));
    if (!m) return null;
    return delegates.active().find((d) => d.id === m[1].toLowerCase()) ?? null;
  }

  /** The owner's verified message for the delegate: recorded with its id and words, handed over, acknowledged. */
  async #toDelegate(msg, d) {
    const text = clip(String(msg.text ?? '').trim(), 1000);
    const ev = await _deps.append({ type: 'ask', phase: 'inbound', channel: msg.channel, untrusted: false, sender: msg.sender, reason: `for ${d.id}`, providerMessageId: msg.providerMessageId ?? null, text });
    delegates.emitItem({ type: 'instruction', delegate: d.id, channel: msg.channel, messageId: msg.providerMessageId ?? null, text, at: ev?.ts ?? new Date(_deps.now()).toISOString() });
    delegates.audit(d.id, 'notice', { item: `instruction:${msg.channel}:${msg.providerMessageId ?? ''}`, kind: 'instruction', title: clip(oneLine(text), 200) }).catch(() => {});
    await this.ack(msg.channel, `Passed to ${delegates.labelOf(d.id)}.`);
    return { toDelegate: d.id };
  }

  /**
   * The owner's own verified message a delegate cites for a policy change: found in the hub's record of verified
   * inbound messages, sent to that delegate, under 30 minutes old and not used for a change before. Else null.
   */
  async ownerInstruction(delegate, { channel, messageId }) {
    if (!channel || !messageId) return null;
    const from = new Date(_deps.now() - 30 * 60_000).toISOString();
    const evs = await _deps.since(from);
    const m = evs.find((e) => e.type === 'ask' && e.phase === 'inbound' && e.untrusted === false && e.channel === channel && String(e.providerMessageId) === String(messageId) && e.reason === `for ${delegate}`);
    if (!m) return null;
    const used = evs.some((e) => e.type === 'delegate' && e.action === 'policy' && e.instruction?.channel === channel && String(e.instruction?.messageId) === String(messageId));
    return used ? null : { channel, messageId: String(messageId), text: m.text, at: m.ts, source: sourceFor(channel) };
  }

  async #command(c0, msg, st) {
    const now = _deps.now();
    const open = [...st.asks.values()].filter((a) => a.status === 'open' && a.code);
    // Over SMS, START and UNSTOP are the carrier's opt-in: Twilio takes the number back and confirms it itself. SMS is
    // back in rotation whatever Drover's own stop says (it may have gone out on a 21610 alone, or the stop was lifted
    // on another channel), and with no stop of Drover's to lift there is nothing for us to say.
    const optIn = msg.channel === 'sms' && /^(start|unstop)$/i.test(String(msg.text ?? '').trim());
    if (optIn) { this.disabled.delete('sms'); this.backAt.set('sms', now); }
    const stopped = pauseState(st.controls, now).stopped;
    if (optIn && !stopped) {
      await _deps.append({ type: 'ask', phase: 'control', command: 'optin', source: sourceFor(msg.channel), sender: msg.sender, providerMessageId: msg.providerMessageId ?? null });
      setTimeout(() => this.tick().catch(() => {}), 10).unref?.();
      return { command: 'optin' };
    }
    // Otherwise start resumes only after a stop; elsewhere it is hello.
    const c = c0.command === 'start' ? (stopped ? { command: 'resume' } : { command: 'help' }) : c0;
    if (c.command === 'delegate-off' || c.command === 'delegate-on') {
      // The owner's switch for a delegate, from a verified channel: off sends every held ask to them from now on.
      let r;
      try { r = c.command === 'delegate-off' ? await delegates.suspend(c.who, 'the owner texted off', 'owner') : await delegates.resume(c.who, 'owner'); }
      catch (e) { await this.ack(msg.channel, `Could not: ${clip(e.message, 120)}`); return { command: c.command, error: e.message }; }
      await _deps.append({ type: 'ask', phase: 'control', command: c.command, who: c.who, source: sourceFor(msg.channel), sender: msg.sender, providerMessageId: msg.providerMessageId ?? null });
      const who = c.who === '*' ? 'Delegates' : delegates.labelOf(c.who);
      await this.ack(msg.channel, c.command === 'delegate-off' ? `${who} off: everything comes to you directly now. Reply ${c.who === '*' ? 'delegates' : c.who} on to resume.` : `${who} on: asks go to ${c.who === '*' ? 'your delegates' : who} first again.`);
      if (c.command === 'delegate-off') setTimeout(() => this.tick().catch(() => {}), 10).unref?.();
      return { command: c.command, ...r };
    }
    if (c.command === 'undo') {
      const u = await delegates.undoPolicy();
      await _deps.append({ type: 'ask', phase: 'control', command: 'undo', source: sourceFor(msg.channel), sender: msg.sender, providerMessageId: msg.providerMessageId ?? null, ...(u ? { change: u.changeId } : {}) });
      await this.ack(msg.channel, u ? `Undone: ${delegates.labelOf(u.delegate)} is back to ${clip(u.summary.replace(/(\S+) (\S+) → (\S+)/g, '$1 $2'), 200)}.` : 'Nothing to undo: no delegate rule changed in the last day.');
      return { command: 'undo', undone: u?.changeId ?? null };
    }
    if (c.command === 'help') {
      await this.ack(msg.channel, `Drover texts you agents' questions here, each with a code like K7. Answer with the code and a letter (K7 b, or 7b), any words (K7 after lunch), several at once (1a 2b 3 yes), or a button. Also: status, pause asks 2h, stop, resume${msg.channel === 'sms' ? ' (after STOP on SMS: START)' : ''}.${open.length ? ` ${open.length} open now: reply status.` : ''}`);
      return { command: 'help' };
    }
    if (c.command === 'status') {
      const p = pauseState(st.controls, now);
      const head = p.stopped ? 'Stopped (reply resume). ' : p.pausedUntil ? `Paused until ${new Date(p.pausedUntil).toISOString().slice(11, 16)}Z. ` : '';
      await this.ack(msg.channel, open.length ? `${head}${open.length} open: ${open.map((a) => `${a.code} ${whoLabel(a)}: ${clip(a.questions[0].question, 60)}`).join(' | ')}` : `${head}No open asks.`);
      return { command: 'status' };
    }
    const until = c.command === 'pause' ? new Date(now + c.ms).toISOString() : null;
    if (msg.channel === 'sms' && c.command === 'stop') this.disabled.set('sms', 'the owner texted STOP to the SMS number: Twilio sends nothing until they text START');
    await _deps.append({ type: 'ask', phase: 'control', command: c.command, ...(c.ms ? { ms: c.ms, until } : {}), source: sourceFor(msg.channel), sender: msg.sender, providerMessageId: msg.providerMessageId ?? null });
    // Over SMS, STOP is also the carrier's opt-out: Twilio confirms it and blocks our texts until START.
    if (msg.channel === 'sms' && c.command === 'stop') return { command: 'stop' };
    const text = c.command === 'stop' ? `Stopped: no texts until you reply resume (on SMS: START). ${open.length} ask${open.length === 1 ? '' : 's'} stay open.`
      : c.command === 'resume' ? `Resumed. ${open.length} open ask${open.length === 1 ? '' : 's'}.`
      : `Paused normal asks until ${until.slice(11, 16)}Z (urgent ones still come).`;
    await this.ack(msg.channel, text);
    if (c.command === 'resume') setTimeout(() => this.tick().catch(() => {}), 10).unref?.();
    return { command: c.command };
  }

  /** Take one ask made on this host and text it now (ask.create in the hub's daemon). */
  takeNow(askId) {
    return this.exclusive(async () => {
      const a = (await this.state()).asks.get(askId);
      if (!a || a.status !== 'open') return null;
      if (a.code && a.sends.some((s) => s.ok && s.kind !== 'ack')) return { code: a.code, sent: [], held: [] };
      const t = a.code ? a : await this.take(a);
      if (!t) return null;
      return { code: t.code, ...(await this.textOut([t])) };
    });
  }

  // ------------------------------------------------------------ pages
  /**
   * A heads-up for the owner that is not a question (a bot needs them or is blocked, or its urgent alert). Recorded,
   * then texted under the ask rules: quiet hours, a pause and the hourly limit hold a normal one (sent with the next
   * pages that may go), urgent skips them, nothing skips a stop. The same key within the cooldown is the same page.
   * source: who it is about (a bot's id); key: what makes two pages the same (source, state, summary).
   */
  page({ source, key, title, body = '', urgent = false, byDelegate = null, covers = null, direct = false, files = [], send = true }) {
    return this.exclusive(async () => {
      const cfg = this.config();
      if (!cfg.pages) return { skipped: 'pages are off (DROVER_ASK_PAGES)' };
      const st = await this.state();
      const now = _deps.now();
      const k = String(key ?? '').slice(0, 300);
      const same = [...st.pages.values()].find((p) => p.key === k && !p.withdrawnAt && now - Date.parse(p.ts) < cfg.pageCooldownMs);
      if (same) return { deduped: true, pageId: same.pageId, sentAt: same.sentAt };
      // A delegate's page about a source (covers: a bot that raised an alert and paged for the same need) is one text
      // with that source's own page: when the owner already got the source's page, this one is not sent again.
      const about = byDelegate && covers ? String(covers).slice(0, 120) : null;
      const told = about && [...st.pages.values()].find((p) => p.source === about && p.sentAt && now - Date.parse(p.sentAt) < cfg.pageCooldownMs);
      if (told) return { deduped: true, pageId: told.pageId, sentAt: told.sentAt, covered: true };
      const pageId = uuidv7();
      // A direct page keeps its lines and says more (ask.page); a bot's page is one line.
      const text = direct ? clip(String(body ?? '').replace(/\r\n?/g, '\n').trim(), FILE_LIMITS.body) : clip(oneLine(body), 600);
      await _deps.append({ type: 'ask', phase: 'page', pageId, source: String(source).slice(0, 120), key: k, title: clip(oneLine(title), 200), body: text, urgent: urgent === true, ...(direct ? { direct: true } : {}), ...(direct && files.length ? { files } : {}), ...(byDelegate ? { escalatedBy: delegates.actorOf(byDelegate) } : {}) });
      // ...and the source's pages still held go with this text instead of after it.
      if (about) {
        for (const p of st.pages.values()) {
          if (p.source !== about || p.sentAt || p.withdrawnAt || p.escalatedBy) continue;
          await _deps.append({ type: 'ask', phase: 'page', pageId: p.pageId, source: p.source, by: delegates.actorOf(byDelegate), handled: true, coveredBy: pageId, reason: `sent on in ${pageId}` });
        }
      }
      // What a delegate sends on also reaches the owner's devices: the one alert they still show (core/delegates.js).
      if (byDelegate) delegates.emitEscalation({ delegate: byDelegate, key: k, title: clip(oneLine(title), 200), body: clip(oneLine(body), 600), urgent: urgent === true });
      // A delegate sees the page first (it may handle it or send it on); its own escalations go straight out, and so
      // does a direct page: someone wrote it to the owner on purpose.
      const h = byDelegate || direct ? null : delegates.holdFor(urgent ? 'urgent' : 'normal');
      if (h) {
        const holdUntil = new Date(_deps.now() + h.ms).toISOString();
        delegates.emitItem({ type: 'page', delegate: h.delegate, pageId, source: String(source).slice(0, 120), title: clip(oneLine(title), 200), body: clip(oneLine(body), 600), urgent: urgent === true, holdUntil });
        delegates.audit(h.delegate, 'notice', { item: `page:${pageId}`, kind: 'page', source: String(source).slice(0, 120), title: clip(oneLine(title), 200), holdUntil }).catch(() => {});
      }
      // Recorded by a process the router does not run in (drover op with no daemon): the daemon's tick sends it.
      if (!send) return { pageId, sent: false, queued: true, held: null };
      const r = await this.#sendPages();
      const out = r.sent.find((x) => x.pageIds.includes(pageId));
      return { pageId, sent: Boolean(out), ...(out ? { channel: out.channel } : {}), ...(out?.fileErrors?.length ? { fileErrors: out.fileErrors } : {}), ...(out?.unsentFiles?.length ? { unsentFiles: out.unsentFiles } : {}), held: r.held.find((x) => x.pageId === pageId) ?? null };
    });
  }

  /** A delegate closes a held page (handled: the owner is not told) or sends it on now (escalate). */
  delegatePage(pageId, { delegate, action, reason }) {
    return this.exclusive(async () => {
      const st = await this.state();
      const p = st.pages.get(String(pageId ?? ''));
      if (!p) return { ok: false, status: 404, error: `no page ${pageId}` };
      if (p.sentAt) return { ok: false, status: 409, error: 'that page already went to the owner' };
      // Sent on already, in the delegate's own page about the same need: escalating it again is that same text.
      if (p.coveredBy) return action === 'escalate' ? { ok: true, escalated: p.pageId, coveredBy: p.coveredBy, sent: false, held: null } : { ok: true, handled: p.pageId, coveredBy: p.coveredBy };
      if (p.withdrawnAt) return { ok: false, status: 409, error: 'that page is closed' };
      const by = delegates.actorOf(delegate);
      await _deps.append({ type: 'ask', phase: 'page', pageId: p.pageId, source: p.source, by, ...(action === 'escalate' ? { escalate: true } : { handled: true }), ...(reason ? { reason: clip(oneLine(reason), 300) } : {}) });
      if (action !== 'escalate') return { ok: true, handled: p.pageId };
      const r = await this.#sendPages();
      return { ok: true, escalated: p.pageId, sent: r.sent.some((x) => x.pageIds.includes(p.pageId)), held: r.held.find((x) => x.pageId === p.pageId) ?? null };
    });
  }

  /** The source moved on (a status that needs nobody): its pages not texted yet are dropped. */
  withdrawPages(source) {
    return this.exclusive(async () => {
      const st = await this.state();
      const pending = [...st.pages.values()].some((p) => p.source === source && !p.sentAt && !p.withdrawnAt);
      if (!pending) return { withdrawn: 0 };
      await _deps.append({ type: 'ask', phase: 'page', source: String(source).slice(0, 120), withdraw: true });
      return { withdrawn: [...st.pages.values()].filter((p) => p.source === source && !p.sentAt && !p.withdrawnAt).length };
    });
  }

  /**
   * Text the pages that may go now (called with the lock held): the bots' pages together in one text per urgency,
   * each direct page (ask.page) in a text of its own, with its files on a channel that carries them.
   */
  async #sendPages() {
    const cfg = this.config();
    const st = await this.state();
    const now = _deps.now();
    const out = { sent: [], held: [] };
    if (!cfg.pages) return out;
    const all = [...st.pages.values()];
    await this.#dropFiles(all, now, cfg);
    const pending = all.filter((p) => !p.sentAt && !p.withdrawnAt && now - Date.parse(p.ts) < cfg.pageStaleMs && retryDue(p.failures.length, p.failures.at(-1), now));
    // A page a delegate holds waits until it is sent on or its hold is over (core/delegates.js). A direct page is
    // never held for one: someone wrote it to the owner on purpose.
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (p.escalatedBy || p.direct) continue;
      const h = delegates.holdFor(p.urgent ? 'urgent' : 'normal');
      if (h && now < Date.parse(p.ts) + h.ms) { out.held.push({ pageId: p.pageId, why: `with ${h.delegate}`, until: Date.parse(p.ts) + h.ms }); pending.splice(i, 1); }
    }
    if (!pending.length) return out;
    const usable = this.usable(cfg);
    const chans = cfg.pageChannels.filter((c) => usable.includes(c));
    // A direct page goes on the page channels, then the ask channels, in their order; one with files goes first on
    // those that carry files. With none of those working it goes as a text that names its files.
    const askChans = cfg.order.filter((c) => usable.includes(c));
    const fileChans = [...new Set([...chans, ...askChans])].filter((c) => _deps.channels[c]?.carriesFiles === true);
    const channelsFor = (p) => (!p.direct ? chans : [...new Set([...(p.files.length ? fileChans : []), ...chans, ...askChans])]);
    // One text per source per gap: the source's last texted page holds the next one back until then.
    const lastSent = new Map();
    for (const p of all) if (p.sentAt) lastSent.set(p.source, Math.max(lastSent.get(p.source) ?? 0, Date.parse(p.sentAt)));
    const unlimited = { ...cfg, ratePerHour: Infinity };
    const go = { urgent: [], normal: [] };
    for (const p of pending.sort((a, b) => (a.ts < b.ts ? -1 : 1))) {
      const may = mayText({ urgency: p.urgent ? 'urgent' : 'normal' }, { now, config: unlimited, sends: [], controls: st.controls });
      if (!may.send) { out.held.push({ pageId: p.pageId, why: may.why, until: may.until }); continue; }
      // A delegate's escalation is its own decision that the owner is needed now: never held for the gap (the
      // delegate's escalation limit, core/delegates.js LIMITS, is what keeps those few). A direct page is not a
      // status that churns either; the hourly limit is what keeps those few.
      const gapEnds = p.escalatedBy || p.direct ? -Infinity : (lastSent.get(p.source) ?? -Infinity) + cfg.pageGapMs;
      if (gapEnds > now) { out.held.push({ pageId: p.pageId, why: 'one text per source per gap', until: gapEnds }); continue; }
      if (!channelsFor(p).length) { out.held.push({ pageId: p.pageId, why: 'no page channel is configured on the hub', until: null }); continue; }
      go[p.urgent ? 'urgent' : 'normal'].push(p);
    }
    for (const [kind, group] of Object.entries(go)) {
      if (!group.length) continue;
      const bots = group.filter((p) => !p.direct);
      const units = [...(bots.length ? [bots] : []), ...group.filter((p) => p.direct).map((p) => [p])];
      for (const unit of units) {
        const covered = unit.map((p) => p.pageId);
        if (kind === 'normal') {
          const rate = rateState(this.sendsSoFar(st), now, cfg);
          if (!rate.allowed) { for (const p of unit) out.held.push({ pageId: p.pageId, why: 'rate limit', until: rate.nextAt }); continue; }
        }
        const direct = unit[0].direct ? unit[0] : null;
        // Several pages of one source in one batch: only its newest goes, the board has the rest.
        const bySource = new Map();
        if (!direct) for (const p of unit) bySource.set(p.escalatedBy ? p.pageId : p.source, p);   // each escalation is its own need
        let done = false;
        for (const ch of channelsFor(unit[0]).filter((c) => !this.disabled.has(c))) {
          const carries = Boolean(direct) && _deps.channels[ch]?.carriesFiles === true;
          const files = carries ? direct.files : [];
          const unsent = direct && !carries ? direct.files : [];
          const text = direct ? directPageText(direct, { channel: ch, unsent }) : pageText([...bySource.values()], { channel: ch });
          const r = await this.sendOn(ch, [], { kind: 'page', text, files, extra: { pageIds: covered } });
          if (!r.ok) continue;
          out.sent.push({ channel: ch, pageIds: covered, ...(r.fileErrors?.length ? { fileErrors: r.fileErrors } : {}), ...(unsent.length ? { unsentFiles: unsent.map((f) => f.name) } : {}) });
          if (direct?.files.length) await this.#removeFiles(direct);
          done = true;
          break;
        }
        if (!done) for (const p of unit) out.held.push({ pageId: p.pageId, why: 'every channel failed', until: now + RETRY_MS });
      }
    }
    return out;
  }

  /** The hub's copies of a direct page's files go once the page went out, was withdrawn or went stale. */
  async #removeFiles(p) {
    if (this.cleaned.has(p.pageId)) return;
    this.cleaned.add(p.pageId);
    try { await _deps.removeFiles(p.files); } catch (e) { _deps.log('page files', e.message); }
  }

  async #dropFiles(all, now, cfg) {
    for (const p of all) {
      if (!p.direct || !p.files.length || this.cleaned.has(p.pageId)) continue;
      if (p.sentAt || p.withdrawnAt || now - Date.parse(p.ts) >= cfg.pageStaleMs) await this.#removeFiles(p);
    }
  }

  // ------------------------------------------------------------ withdrawals
  /** The asker withdrew an ask on this host: rewrite its messages. */
  async cancelled(askId) {
    return this.exclusive(async () => { const a = (await this.state()).asks.get(askId); if (a?.code) await this.markMessages(a, 'Withdrawn by the asker.'); });
  }

  // ------------------------------------------------------------ lifecycle
  /** Start the tick and the inbound watchers that run inside the daemon (imsg; Telegram long poll). Returns stop(). */
  start() {
    if (this.running) return () => this.stop();
    this.running = true;
    const cfg = this.config();
    const env = _deps.env;
    if (_deps.channels.imessage?.configured(env)) {   // also when only an ask's own channels name it
      // Checked before anything is read or sent: an account that is the owner's own Apple ID, or one signed out, is
      // not used at all (a text to yourself raises no alert, and a reply could not be told from Drover's own).
      this.disabled.set('imessage', 'checking');
      _deps.channels.imessage.health({ env }).then(async (h) => {
        if (!h.ok) { this.disabled.set('imessage', h.error ?? 'unhealthy'); _deps.log('imessage off:', h.error); return; }
        this.disabled.delete('imessage');
        this.stops.push(await _deps.channels.imessage.start((m) => this.inbound(m), { log: _deps.log, env }));
      }).catch((e) => { this.disabled.set('imessage', e.message); _deps.log('imessage off:', e.message); });
    }
    if (_deps.channels.telegram?.configured(env)) {
      const base = _deps.publicBase();
      if (_deps.channels.telegram.inboundMode({ publicBase: base, env }) === 'poll') this.stops.push(_deps.channels.telegram.startPolling((u) => this.inbound(_deps.channels.telegram.readUpdate(u, { env })), { log: _deps.log, env }));
      else { this.webhook = { url: `${base}/hooks/telegram`, ok: false, tries: 0, at: null }; this.disabled.set('telegram', 'registering its webhook'); this.registerWebhook().catch(() => {}); }
    }
    if (_deps.channels.sms?.configured(env) && _deps.channels.sms.inboundMode?.({ publicBase: _deps.publicBase(), env }) === 'poll') {
      this.stops.push(_deps.channels.sms.startPolling((m) => this.inbound(m), { log: _deps.log, env }));
    }
    const loop = () => { this.tick().catch((e) => _deps.log('tick', e.message)).finally(() => { if (this.running) { this.timer = setTimeout(loop, TICK_MS); this.timer.unref?.(); } }); };
    this.timer = setTimeout(loop, 1000); this.timer.unref?.();
    return () => this.stop();
  }

  /**
   * Telegram by webhook: nothing goes out on it until Telegram has taken the webhook (else no reply could come back),
   * and a failed registration is tried again from the tick, with the send backoff.
   */
  async registerWebhook() {
    const w = this.webhook;
    if (!w || w.ok) return;
    try {
      const r = await _deps.channels.telegram.ensureWebhook(w.url, { env: _deps.env });
      w.ok = true;
      this.disabled.delete('telegram'); this.backAt.set('telegram', _deps.now());
      if (r?.changed) _deps.log('telegram webhook set');
    } catch (e) {
      w.tries++; w.at = new Date(_deps.now()).toISOString();
      this.disabled.set('telegram', `its webhook is not registered yet, so no reply could come back (${clip(e.message, 120)}); retrying`);
      _deps.log('telegram webhook', e.message);
    }
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    for (const s of this.stops.splice(0)) { try { s(); } catch { /* stopping */ } }
  }
}

export const router = new Router();
export { TERMINAL };
