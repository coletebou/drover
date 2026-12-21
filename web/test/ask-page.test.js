// Pages: heads-ups for the owner that are not questions (a Grok bot's needs-owner or blocked status, its urgent
// alert), texted by the ask hub under the ask rules (core/ask/router.js page). A router with fake channels and an
// in-memory truth file; every number and id is made up.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Router, _deps } from '../core/ask/router.js';
import { foldAsks, validateAskEvent, pageText, directPageText, sniffType } from '../core/ask/model.js';
import { readConfig } from '../core/ask/policy.js';
import * as delegates from '../core/delegates.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// No delegate here, whatever this machine's own state holds: a delegate would hold every page (core/delegates.js).
const noDelegates = mkdtempSync(path.join(tmpdir(), 'drover-page-state-'));
delegates._deps.stateDir = () => noDelegates;

const T0 = Date.parse('2026-11-10T15:00:00Z');   // 10:00 in New York: outside quiet hours
let now = T0, events = [], texts = [], failSms = false;
const env = { DROVER_ASK_HUB: 'hub' };
const fakeSms = {
  configured: () => true,
  send: async ({ text }) => { if (failSms) throw new Error('twilio down'); texts.push({ channel: 'sms', text }); return { providerId: `SM${texts.length}` }; },
};
const fakeTelegram = { configured: () => true, send: async ({ text }) => { texts.push({ channel: 'telegram', text }); return { providerId: `TG${texts.length}` }; } };

function setup(extraEnv = {}) {
  now = T0; events = []; texts = []; failSms = false;
  for (const k of Object.keys(env)) if (k !== 'DROVER_ASK_HUB') delete env[k];
  Object.assign(env, extraEnv);
  Object.assign(_deps, {
    append: async (ev) => { const e = validateAskEvent({ ...ev, ts: new Date(now).toISOString() }); events.push(e); return e; },
    readEvents: async () => events,
    now: () => now,
    hostName: () => 'hub',
    env,
    channels: { sms: fakeSms, telegram: fakeTelegram, imessage: { configured: () => false } },
    log: () => {},
  });
  return new Router();
}
const page = (r, over = {}) => r.page({ source: 'grok:izzy', key: 'grok:izzy|status|needs-owner|disk low', title: 'Izzy needs you', body: 'disk low on the Mac mini', ...over });

describe('pages', () => {
  let r;
  beforeEach(() => { r = setup(); });

  test('a needs-you page goes out by SMS at once, never on another channel, with no ask code', async () => {
    const res = await page(r);
    assert.equal(res.sent, true);
    assert.equal(texts.length, 1);
    assert.equal(texts[0].channel, 'sms');
    assert.match(texts[0].text, /^Drover: Izzy needs you: disk low on the Mac mini/);
    assert.doesNotMatch(texts[0].text, /\b[A-HJ-NP-Z]\d{1,2}\b/);
    const st = foldAsks(events);
    assert.equal(st.pages.size, 1);
    assert.ok([...st.pages.values()][0].sentAt);
    assert.equal(st.asks.size, 0, 'a page is not an ask');
  });

  test('the same status inside the cooldown is the same page: one text', async () => {
    await page(r);
    now += 20 * 60_000;
    const again = await page(r);
    assert.equal(again.deduped, true);
    assert.equal(texts.length, 1);
    now += 41 * 60_000;   // past the 60-minute cooldown
    const later = await page(r);
    assert.equal(later.sent, true);
    assert.equal(texts.length, 2);
  });

  test('one text per source per gap: a new status inside it waits, then goes', async () => {
    await page(r);
    now += 2 * 60_000;
    const res = await page(r, { key: 'grok:izzy|status|blocked|ssh fails', title: 'Izzy is blocked', body: 'ssh fails' });
    assert.equal(res.sent, false);
    assert.equal(res.held.why, 'one text per source per gap');
    assert.equal(texts.length, 1);
    now += 9 * 60_000;
    await r.tick();
    assert.equal(texts.length, 2);
    assert.match(texts[1].text, /Izzy is blocked: ssh fails/);
  });

  test('another bot is its own source: not held by the first one\'s gap', async () => {
    await page(r);
    const res = await page(r, { source: 'grok:merlin', key: 'grok:merlin|status|needs-owner|x', title: 'Merlin needs you', body: 'x' });
    assert.equal(res.sent, true);
    assert.equal(texts.length, 2);
  });

  test('quiet hours (22:00-08:00 New York) hold a normal page until morning; urgent goes through', async () => {
    now = Date.parse('2026-11-10T04:00:00Z');   // 23:00 in New York
    const res = await page(r);
    assert.equal(res.sent, false);
    assert.equal(res.held.why, 'quiet hours');
    const urgent = await page(r, { source: 'grok:ben', key: 'grok:ben|alert|card declined', title: 'Ben: card declined', urgent: true });
    assert.equal(urgent.sent, true);
    assert.equal(texts.length, 1);
    assert.match(texts[0].text, /URGENT Ben: card declined/);
    now = Date.parse('2026-11-10T13:01:00Z');   // 08:01
    await r.tick();
    assert.equal(texts.length, 2);
    assert.match(texts[1].text, /Izzy needs you/);
  });

  test('a page left unsent past the stale window is dropped, not texted late', async () => {
    r = setup({ DROVER_ASK_PAGE_STALE_HOURS: '1' });
    now = Date.parse('2026-11-10T04:00:00Z');   // 23:00: held
    await page(r);
    now = Date.parse('2026-11-10T13:01:00Z');   // 08:01, 9 hours later
    await r.tick();
    assert.equal(texts.length, 0);
  });

  test('the bot moving on withdraws its pages not texted yet', async () => {
    now = Date.parse('2026-11-10T04:00:00Z');   // quiet: held
    await page(r);
    const w = await r.withdrawPages('grok:izzy');
    assert.equal(w.withdrawn, 1);
    now = Date.parse('2026-11-10T13:01:00Z');
    await r.tick();
    assert.equal(texts.length, 0);
    assert.deepEqual(await r.withdrawPages('grok:izzy'), { withdrawn: 0 });
  });

  test('pages count against the hourly limit of 6, shared with asks; held ones go out together after', async () => {
    for (let i = 0; i < 8; i++) await page(r, { source: `grok:bot${i}`, key: `k${i}`, title: `Bot${i} needs you` });
    assert.equal(texts.length, 6);
    now += 61 * 60_000;
    await r.tick();
    assert.equal(texts.length, 7, 'the two held pages go in one text');
    assert.match(texts[6].text, /2 updates/);
    assert.match(texts[6].text, /Bot6 needs you/);
    assert.match(texts[6].text, /Bot7 needs you/);
  });

  test('the owner\'s stop holds every page, urgent too', async () => {
    events.push({ type: 'ask', phase: 'control', command: 'stop', ts: new Date(now - 1000).toISOString() });
    const res = await page(r, { urgent: true });
    assert.equal(res.sent, false);
    assert.equal(res.held.why, 'stopped');
    assert.equal(texts.length, 0);
  });

  test('a failed send is retried with the backoff, then lands', async () => {
    failSms = true;
    const res = await page(r);
    assert.equal(res.sent, false);
    assert.equal(res.held.why, 'every channel failed');
    failSms = false;
    now += 30_000;
    await r.tick();
    assert.equal(texts.length, 0, 'inside the 2-minute backoff');
    now += 2 * 60_000;
    await r.tick();
    assert.equal(texts.length, 1);
  });

  test('DROVER_ASK_PAGES=off: nothing recorded or sent', async () => {
    r = setup({ DROVER_ASK_PAGES: 'off' });
    const res = await page(r);
    assert.match(res.skipped, /off/);
    assert.equal(events.length, 0);
    assert.equal(texts.length, 0);
  });

  test('DROVER_ASK_PAGE_CHANNELS picks the channels; none usable holds the page', async () => {
    r = setup({ DROVER_ASK_PAGE_CHANNELS: 'imessage' });
    const res = await page(r);
    assert.equal(res.held.why, 'no page channel is configured on the hub');
    assert.equal(texts.length, 0);
  });
});

describe('page events and text', () => {
  test('validation', () => {
    assert.throws(() => validateAskEvent({ type: 'ask', phase: 'page', source: 'grok:x', key: 'k' }), /pageId/);
    assert.throws(() => validateAskEvent({ type: 'ask', phase: 'page', pageId: 'p', key: 'k', title: 't' }), /source/);
    assert.doesNotThrow(() => validateAskEvent({ type: 'ask', phase: 'page', source: 'grok:x', withdraw: true }));
    assert.doesNotThrow(() => validateAskEvent({ type: 'ask', phase: 'sent', askIds: [], pageIds: ['p'], channel: 'sms', kind: 'page' }));
  });
  test('the fold is order-tolerant: a send read before its page still marks it sent', () => {
    const st = foldAsks([
      { type: 'ask', phase: 'sent', askIds: [], pageIds: ['p1'], channel: 'sms', kind: 'page', ok: true, ts: '2026-11-10T15:00:01Z' },
      { type: 'ask', phase: 'page', pageId: 'p1', source: 'grok:x', key: 'k', title: 'X needs you', ts: '2026-11-10T15:00:00Z' },
    ]);
    assert.equal(st.pages.get('p1').sentAt, '2026-11-10T15:00:01Z');
  });
  test('one SMS fits however many pages', () => {
    const pages = Array.from({ length: 30 }, (_, i) => ({ title: `Bot${i} needs you`, body: 'x'.repeat(500), urgent: false }));
    assert.ok(pageText(pages).length <= 1600);
  });
  test('defaults: SMS only, 60-minute cooldown, 10-minute gap, 12-hour staleness', () => {
    const c = readConfig({});
    assert.deepEqual(c.pageChannels, ['sms']);
    assert.equal(c.pageCooldownMs, 3_600_000);
    assert.equal(c.pageGapMs, 600_000);
    assert.equal(c.pageStaleMs, 12 * 3_600_000);
    assert.equal(c.pages, true);
  });
});

// Direct pages (ask.page): a message someone wrote to the owner on purpose, with files. The same router and fake
// channels; Telegram here carries files, SMS does not.
describe('direct pages', () => {
  let r, removed, tgFiles, failTgFile;
  const file = (name, type = 'image/png') => ({ name, path: `/hub/state/ask/files/x/${name}`, bytes: 10, sha256: 'a'.repeat(64), type });
  const direct = (over = {}) => r.page({ source: 'board:laptop', key: `direct|${Math.random()}`, title: 'Build finished', body: 'all green\nsee picture', direct: true, files: [file('chart.png')], ...over });
  beforeEach(() => {
    r = setup();
    removed = []; tgFiles = []; failTgFile = false;
    _deps.removeFiles = async (files) => { removed.push(...files.map((f) => f.name)); };
    _deps.channels.telegram = {
      configured: () => true, carriesFiles: true,
      send: async ({ text, files = [] }) => { texts.push({ channel: 'telegram', text }); tgFiles.push(...files.map((f) => f.name)); return { providerId: `TG${texts.length}`, ...(files.length ? { fileErrors: failTgFile ? [{ name: files[0].name, error: 'telegram sendPhoto: too big' }] : [] } : {}) }; },
    };
    _deps.channels.sms = { ...fakeSms, carriesFiles: false };
  });

  test('goes on a channel that carries files though the page channel is SMS, in a text of its own with its lines', async () => {
    const res = await direct();
    assert.equal(res.sent, true);
    assert.equal(res.channel, 'telegram');
    assert.deepEqual(tgFiles, ['chart.png']);
    assert.match(texts[0].text, /^Drover: Build finished\nall green\nsee picture\n/);
    assert.deepEqual(removed, ['chart.png'], 'the hub\'s copies go once the page is out');
  });

  test('never merged with bot pages, and no per-source gap: each message is its own text', async () => {
    now = Date.parse('2026-11-10T04:00:00Z');   // quiet hours: everything waits
    await page(r);
    await direct({ title: 'First' });
    await direct({ title: 'Second' });
    assert.equal(texts.length, 0);
    now = Date.parse('2026-11-10T13:01:00Z');
    await r.tick();
    assert.equal(texts.length, 3, 'the bot page, then each direct page on its own');
    assert.match(texts.find((t) => t.channel === 'sms').text, /Izzy needs you/);
    assert.deepEqual(texts.filter((t) => t.channel === 'telegram').map((t) => t.text.split('\n')[0]), ['Drover: First', 'Drover: Second']);
  });

  test('urgent skips quiet hours; the hourly limit holds a normal one', async () => {
    now = Date.parse('2026-11-10T04:00:00Z');
    assert.equal((await direct({ urgent: true })).sent, true);
    assert.match(texts[0].text, /^Drover: URGENT Build finished/);
    r = setup({ DROVER_ASK_RATE: '1' });
    _deps.channels.telegram = { configured: () => true, carriesFiles: true, send: async ({ text }) => { texts.push({ channel: 'telegram', text }); return { providerId: 'T' }; } };
    assert.equal((await direct({ title: 'one' })).sent, true);
    const held = await direct({ title: 'two' });
    assert.equal(held.sent, false);
    assert.equal(held.held.why, 'rate limit');
  });

  test('with SMS alone the text names the files it could not carry', async () => {
    _deps.channels.telegram = { configured: () => false };
    const res = await direct({ files: [file('a.png'), file('b.pdf', 'application/pdf')] });
    assert.equal(res.channel, 'sms');
    assert.deepEqual(res.unsentFiles, ['a.png', 'b.pdf']);
    assert.match(texts[0].text, /\(2 files not sent by sms: a\.png, b\.pdf\)/);
  });

  test('a file that fails after the text is reported and never makes the text go twice', async () => {
    failTgFile = true;
    const res = await direct();
    assert.equal(res.sent, true);
    assert.deepEqual(res.fileErrors, [{ name: 'chart.png', error: 'telegram sendPhoto: too big' }]);
    now += 5 * 60_000;
    await r.tick();
    assert.equal(texts.length, 1);
    const sent = events.find((e) => e.phase === 'sent' && e.kind === 'page');
    assert.deepEqual(sent.files, ['chart.png']);
    assert.equal(sent.fileErrors[0].name, 'chart.png');
  });

  test('a stale or withdrawn one has its copies removed without being sent', async () => {
    r = setup({ DROVER_ASK_PAGE_STALE_HOURS: '1' });
    _deps.removeFiles = async (files) => { removed.push(...files.map((f) => f.name)); };
    now = Date.parse('2026-11-10T04:00:00Z');
    await direct({ files: [file('late.png')] });
    now = Date.parse('2026-11-10T13:01:00Z');
    await r.tick();
    assert.equal(texts.length, 0);
    assert.deepEqual(removed, ['late.png']);
  });

  test('recorded only (send: false) when the router runs in another process: the daemon\'s tick sends it', async () => {
    const res = await direct({ send: false });
    assert.deepEqual([res.sent, res.queued], [false, true]);
    assert.equal(texts.length, 0);
    await r.tick();
    assert.equal(texts.length, 1);
  });
});

describe('direct page events, files and text', () => {
  const ok = { type: 'ask', phase: 'page', pageId: 'p', source: 'board:x', key: 'k', title: 't', direct: true };
  const f = { name: 'a.png', path: '/s/a.png', bytes: 3, sha256: 'b'.repeat(64), type: 'image/png' };
  test('validation of files', () => {
    assert.doesNotThrow(() => validateAskEvent({ ...ok, files: [f] }));
    assert.throws(() => validateAskEvent({ ...ok, files: [{ ...f, sha256: 'x' }] }), /sha256/);
    assert.throws(() => validateAskEvent({ ...ok, files: [{ ...f, type: 'text/x-shellscript' }] }), /type/);
    assert.throws(() => validateAskEvent({ ...ok, files: [f, f, f, f, f] }), /at most 4/);
    assert.throws(() => validateAskEvent({ ...ok, direct: 'yes' }), /direct/);
  });
  test('the fold keeps direct and files', () => {
    const st = foldAsks([{ ...ok, files: [f], ts: '2026-11-10T15:00:00Z' }]);
    assert.equal(st.pages.get('p').direct, true);
    assert.deepEqual(st.pages.get('p').files, [f]);
  });
  test('sniffType reads the first bytes, never the name', () => {
    const b = (...xs) => Uint8Array.from(xs);
    const s = (t) => Uint8Array.from([...t].map((c) => c.charCodeAt(0)));
    assert.equal(sniffType(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0)), 'image/png');
    assert.equal(sniffType(b(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg');
    assert.equal(sniffType(s('GIF89a....')), 'image/gif');
    assert.equal(sniffType(s('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
    assert.equal(sniffType(s('%PDF-1.7')), 'application/pdf');
    assert.equal(sniffType(s('\0\0\0\x18ftypheic\0\0')), 'image/heic');
    assert.equal(sniffType(s('#!/bin/sh')), null);
    assert.equal(sniffType(undefined), null);
  });
  test('directPageText keeps lines, fits the channel and names unsent files', () => {
    const t = directPageText({ title: 'Hello', body: 'a\r\nb\n\n\n\nc', urgent: false }, { channel: 'telegram' });
    assert.match(t, /^Drover: Hello\na\nb\n\nc\n\(No reply needed/);
    const long = directPageText({ title: 'T', body: 'x'.repeat(5000) }, { channel: 'sms', unsent: [{ name: 'p.png' }] });
    assert.ok(long.length <= 1600);
    assert.match(long, /\(1 file not sent by sms: p\.png\)/);
  });
  test('DROVER_ASK_WORK_PAGES is off unless on', () => {
    assert.equal(readConfig({}).workPages, false);
    assert.equal(readConfig({ DROVER_ASK_WORK_PAGES: 'on' }).workPages, true);
  });
});
