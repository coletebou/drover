// The iMessage channel (core/ask/channels/imessage.js) against a fake imsg that speaks its JSON-RPC (test/fake-imsg.js):
// the watch, the AppleScript-pinned send, who counts as the owner (not this account, the owner's handle, the
// one-to-one chat), the cursor that survives a restart, and the health check that refuses a self-chat.
import './isolate-cache.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNet } from 'node:net';
import { mkdtemp, mkdir, writeFile, readFile, chmod, appendFile, rm, symlink, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-ask-imsg-'));
const OWNER = '+15005550123';
const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-imsg.js');
await chmod(FAKE, 0o755);
// A temp HOME and none of this machine's ask settings: the work-identity fence reads ~/.df-profile, and drover
// children read ~/.config/drover/*.env and ~/.env_secrets.
for (const k of Object.keys(process.env)) if (k.startsWith('DROVER_ASK_')) delete process.env[k];
Object.assign(process.env, {
  HOME: tmp, DROVER_STATE: path.join(tmp, 'state'), DROVER_DOTFILES: path.join(tmp, 'dotfiles'), DROVER_EVENTS: path.join(tmp, 'events.jsonl'),
  DROVER_PLUGINS: '', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), CODEX_HOME: path.join(tmp, 'codex'),
  DROVER_HOST: 'mini', DROVER_ASK_HUB: 'mini', DROVER_ASK_QUIET: 'off', DROVER_ASK_CHANNELS: 'imessage', DROVER_ASK_RATE: '120', DROVER_WORK_CONTEXT: 'none', DROVER_OWNER: 'owner', DROVER_OWNER_NAME: 'Owner',
  DROVER_ASK_IMSG: FAKE, DROVER_ASK_IMESSAGE_TO: '+1 (500) 555-0123', FAKE_IMSG_LOG: path.join(tmp, 'imsg.log'), FAKE_IMSG_INBOX: path.join(tmp, 'imsg.inbox'), FAKE_IMSG_POLL_FAIL: path.join(tmp, 'poll-fails'), FAKE_IMSG_FILE_FAIL: path.join(tmp, 'file-fails'),
  DROVER_FLEET_CATALOG: path.join(tmp, 'no-catalog.json'),
});
for (const k of ['DROVER_ASK_TELEGRAM_TOKEN', 'DROVER_ASK_TWILIO_AUTH_TOKEN', 'DF_IDENTITY']) delete process.env[k];
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
await writeFile(process.env.DROVER_EVENTS, '');
const bin = path.join(tmp, 'bin');
await mkdir(bin, { recursive: true });
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n');
for (const b of ['claude', 'codex']) await chmod(path.join(bin, b), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const SESSION = 'a5c0ffee-0000-4000-8000-0000000000aa';
const inbox = [];
const sock = path.join(tmp, 'asker.sock');
const inboxSrv = createNet((c) => { let buf = ''; c.setEncoding('utf8'); c.on('data', (d) => { buf += d; }); c.on('end', () => { for (const l of buf.split('\n').filter(Boolean)) { const f = JSON.parse(l); if (f.type === 'user') inbox.push(String(f.message.content)); } c.end(); }); });
await new Promise((r) => inboxSrv.listen(sock, r));
await writeFile(path.join(tmp, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SESSION, cwd: tmp, name: 'asker', status: 'idle', kind: 'interactive', startedAt: Date.now() - 60_000, messagingSocketPath: sock }));

const imessage = await import('../core/ask/channels/imessage.js');
imessage._deps.platform = () => 'darwin';
const { dispatch } = await import('../core/api.js');
const { router } = await import('../core/ask/router.js');

const lines = async (f) => { try { return (await readFile(f, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const readdirOr = async (d) => { try { return await readdir(d); } catch { return []; } };
const until = async (pred, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 30)); } return false; };
const incoming = (m) => appendFile(process.env.FAKE_IMSG_INBOX, JSON.stringify(m) + '\n');
let stop, row = 50;
const msg = (over) => ({ id: ++row, guid: `IN-${row}`, chat_guid: `iMessage;-;${OWNER}`, sender: OWNER, is_from_me: false, text: '', service: 'iMessage', ...over });

before(async () => {
  stop = await imessage.start((m) => router.inbound(m), { log: () => {} });
  router.running = true;
  assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'watch.subscribe')), 'subscribed');
});
after(async () => { router.running = false; stop?.(); inboxSrv.close(); await rm(tmp, { recursive: true, force: true }); });

describe('iMessage', () => {
  test('the watch subscribes without attachments or reactions', async () => {
    const sub = (await lines(process.env.FAKE_IMSG_LOG)).find((l) => l.method === 'watch.subscribe');
    assert.deepEqual(sub.params, { attachments: false, include_reactions: false });
  });
  test('an ask goes out through imsg rpc send, pinned to AppleScript, to the owner\'s handle', async () => {
    const r = await dispatch('ask.create', { question: 'Order the samples?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
    assert.match(r.note, /texted as .* on imessage/);
    const send = (await lines(process.env.FAKE_IMSG_LOG)).filter((l) => l.method === 'send').at(-1);
    assert.equal(send.params.to, OWNER); assert.equal(send.params.transport, 'applescript'); assert.equal(send.params.service, 'imessage');
    assert.match(send.params.text, new RegExp(`^Drover ask ${r.code} · asker on mini\\nOrder the samples\\?\\na\\) yes {2}b\\) no`));
    // Not the owner's one-to-one chat: this account's own message, a group chat, another person. Then the owner.
    await incoming(msg({ is_from_me: true, sender: 'drover@example.com', text: `${r.code} a` }));
    await incoming(msg({ chat_guid: 'iMessage;+;chat99', text: `${r.code} a` }));
    await incoming(msg({ sender: '+15005550188', chat_guid: 'iMessage;-;+15005550188', text: `${r.code} a` }));
    await incoming(msg({ text: `${r.code} b` }));
    assert.ok(await until(async () => inbox.length >= 1), 'delivered');
    await router.exclusive(() => {});
    assert.equal(inbox.length, 1);
    assert.match(inbox[0], new RegExp(`\\[Owner via imessage, verified\\] ${r.code} → b \\(no\\)`));
    const got = await dispatch('ask.get', { askId: r.askId });
    assert.equal(got.answer.source, 'owner:imessage'); assert.equal(got.answer.sender, `imsg:${OWNER}`);
    // Other chats are the account's own business: not one of them reached the truth file, untrusted or not.
    const inbound = (await lines(process.env.DROVER_EVENTS)).filter((e) => e.type === 'ask' && e.phase === 'inbound');
    assert.deepEqual(inbound, []);
    // The acknowledgement goes back on iMessage.
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'send' && /→ b \(no\): sent to asker on mini/.test(l.params.text))));
  });
  test('the last rowid is kept, so a restart replays only what it missed', async () => {
    assert.ok(await until(async () => { try { return Number(await readFile(path.join(process.env.DROVER_STATE, 'ask', 'imsg-rowid'), 'utf8')) === row; } catch { return false; } }));
    stop(); stop = null;
    await writeFile(process.env.FAKE_IMSG_LOG, '');
    stop = await imessage.start((m) => router.inbound(m), { log: () => {} });
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'watch.subscribe')));
    assert.equal((await lines(process.env.FAKE_IMSG_LOG)).find((l) => l.method === 'watch.subscribe').params.since_rowid, row);
  });
  test('an owner reply still being handled when the daemon restarts is replayed, not lost: the cursor advances only once processing finishes', async () => {
    const cursorPath = path.join(process.env.DROVER_STATE, 'ask', 'imsg-rowid');
    const readCursor = async () => { try { return (await readFile(cursorPath, 'utf8')).trim(); } catch { return ''; } }; // first run: no cursor yet, as start() itself tolerates
    const before = await readCursor();
    stop(); stop = null;
    let gotCall = false, release;
    const pending = new Promise((r) => { release = r; });
    const blocked = msg({ text: 'wait for it' });
    stop = await imessage.start(async (r) => { if (r.rowid === blocked.id) { gotCall = true; await pending; } }, { log: () => {} });
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'watch.subscribe')), 'resubscribed');
    await incoming(blocked);
    assert.ok(await until(() => gotCall), 'onInbound was called for the pending reply');
    await new Promise((r) => setTimeout(r, 150)); // give a buggy implementation time to checkpoint before onInbound settles
    assert.equal(await readCursor(), before, 'the cursor must not advance while this reply is still being processed');
    // The daemon "restarts" while that reply is still in flight: the in-memory promise chain is abandoned along with
    // the old channel, but the reply must come back, because the persisted cursor (and the since_rowid the new
    // child subscribes with) is still behind it rather than past it.
    stop(); stop = null;
    const replayed = [];
    stop = await imessage.start(async (r) => { replayed.push(r.rowid); }, { log: () => {} });
    assert.ok(await until(async () => replayed.includes(blocked.id)), 'the message is replayed after the restart instead of being skipped as already done');
    assert.ok(await until(async () => Number(await readCursor()) >= blocked.id), 'and the cursor now covers it');
    release();
    // Restore the shared channel the remaining tests expect.
    stop(); stop = null;
    stop = await imessage.start((m) => router.inbound(m), { log: () => {} });
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'watch.subscribe')), 'resubscribed');
  });
  test('health: works for a separate account, refuses the owner\'s own Apple ID and a signed-out one', async () => {
    process.env.FAKE_IMSG_ACCOUNT = 'Account: drover@example.com\nAliases: drover@example.com\n';
    assert.equal((await imessage.health()).ok, true);
    process.env.FAKE_IMSG_ACCOUNT = 'Account: owner@example.com\nAliases: +1 (500) 555-0123, owner@example.com\n';
    const self = await imessage.health();
    assert.equal(self.ok, false); assert.match(self.error, /note to self/);
    assert.equal(self.error.includes('555'), false, 'the aliases are compared, never repeated');
    process.env.FAKE_IMSG_ACCOUNT = '';
    assert.match((await imessage.health()).error, /signed out of iMessage/);
    delete process.env.FAKE_IMSG_ACCOUNT;
  });
  test('health compares whole handles, not substrings: a bot account merely containing or echoing the owner\'s handle is not a self-chat, but the exact handle in any case still is', async () => {
    // "bot-owner@example.com" ends with "owner@example.com", and a longer phone number can contain the owner's 10
    // digits in its middle: neither is the same handle as the owner's own.
    const emailOwner = { DROVER_ASK_IMESSAGE_TO: 'owner@example.com', DROVER_ASK_IMSG: FAKE };
    process.env.FAKE_IMSG_ACCOUNT = 'Account: bot-owner@example.com\nAliases: bot-owner@example.com\n';
    assert.equal((await imessage.health({ env: emailOwner })).ok, true, 'bot-owner@example.com merely ends with owner@example.com; not the same mailbox');
    const phoneOwner = { DROVER_ASK_IMESSAGE_TO: '+13105550100', DROVER_ASK_IMSG: FAKE };
    process.env.FAKE_IMSG_ACCOUNT = 'Account: bot-owner@example.com\nAliases: bot-owner@example.com, +1 310 555 0100999\n';
    assert.equal((await imessage.health({ env: phoneOwner })).ok, true, 'a longer number that merely contains the owner\'s 10 digits is not the owner\'s own number');
    // The exact handle, however it is cased, is still the same mailbox.
    process.env.FAKE_IMSG_ACCOUNT = 'Account: OWNER@Example.COM\n';
    const self = await imessage.health({ env: emailOwner });
    assert.equal(self.ok, false, 'the exact owner handle, in any case, is still refused');
    assert.match(self.error, /note to self/);
    delete process.env.FAKE_IMSG_ACCOUNT;
  });
  test('the hub checks the account before it reads or sends: the owner\'s own Apple ID keeps the channel off', async () => {
    const { Router, _deps: rd } = await import('../core/ask/router.js');
    const real = rd.channels;
    let started = false;
    rd.channels = { ...real, imessage: { ...imessage, configured: () => true, health: async () => ({ ok: false, error: 'this Mac account\'s iMessage is the owner\'s own Apple ID: a text to the owner would be a note to self' }), start: async () => { started = true; return () => {}; } } };
    const r = new Router();
    try {
      r.start();
      assert.ok(await until(async () => r.disabled.get('imessage') !== 'checking'));
      assert.match(r.disabled.get('imessage'), /note to self/);
      assert.equal(started, false, 'never watched');
      assert.deepEqual(r.usable({ order: ['imessage'] }), []);
    } finally { r.stop(); rd.channels = real; }
  });
  test('no watch, no iMessage: a failed subscribe refuses sends until the restarted child subscribes', async () => {
    const flag = path.join(tmp, 'subscribe-fails');
    await writeFile(flag, '1');
    process.env.FAKE_IMSG_SUBSCRIBE_FAIL = flag;
    stop(); stop = await imessage.start((m) => router.inbound(m), { log: () => {} });
    await assert.rejects(imessage.send({ text: 'x' }), /not watching for replies/);
    await rm(flag);
    assert.ok(await until(async () => { try { await imessage.send({ text: 'back' }); return true; } catch { return false; } }, 6000), 'recovers after the restart');
    delete process.env.FAKE_IMSG_SUBSCRIBE_FAIL;
  });
  test('a reply to an ask\'s own iMessage (reply_to_guid) is that ask\'s, even with another ask the only open one', async () => {
    const first = await dispatch('ask.create', { question: 'First by iMessage?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
    const sent = (await lines(process.env.DROVER_EVENTS)).find((e) => e.type === 'ask' && e.phase === 'sent' && e.ok && (e.askIds ?? []).includes(first.askId));
    const guid = String(sent.messageIds[0]).replace(/^imsg:/, '');
    const n = inbox.length;
    await incoming(msg({ text: `${first.code} a` }));
    assert.ok(await until(async () => inbox.length > n), 'answered');
    const second = await dispatch('ask.create', { question: 'Second by iMessage?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
    await incoming(msg({ text: 'b', reply_to_guid: guid }));
    assert.ok(await until(async () => inbox.length > n + 1), 'delivered');
    await router.exclusive(() => {});
    assert.match(inbox.at(-1), new RegExp(`\\[Owner via imessage, verified, follow-up\\] ${first.code} → b \\(no\\)`));
    assert.equal((await dispatch('ask.get', { askId: second.askId })).status, 'open', 'the open ask is not answered');
    await dispatch('ask.cancel', { askId: second.askId, actor: 'test' });
  });
  test('who counts as the owner, as read from a message', () => {
    assert.equal(imessage.readMessage(msg({ text: 'x' })).verified, true);
    assert.equal(imessage.readMessage(msg({ sender: 'OWNER@Example.com', chat_guid: 'iMessage;-;owner@example.com' }), { env: { DROVER_ASK_IMESSAGE_TO: 'owner@example.com' } }).verified, true);
    assert.equal(imessage.readMessage(msg({ is_from_me: 1 })).verified, false);
    assert.equal(imessage.dmHandle('any;-;+15005550123'), OWNER);
    assert.equal(imessage.dmHandle('iMessage;+;chat1'), null);
  });
  test('imsg starts on a hub whose default order leaves iMessage out, so an ask that names it can use it', async () => {
    const { Router, _deps: rd } = await import('../core/ask/router.js');
    const real = rd.channels, realOrder = process.env.DROVER_ASK_CHANNELS;
    let started = false;
    rd.channels = { ...real, imessage: { ...imessage, configured: () => true, health: async () => ({ ok: true }), start: async () => { started = true; return () => {}; } } };
    process.env.DROVER_ASK_CHANNELS = 'sms';
    const r = new Router();
    try {
      assert.deepEqual(r.config().order, ['sms']);
      r.start();
      assert.ok(await until(async () => started), 'imsg started though the default order is SMS only');
      assert.ok(r.usable(r.config()).includes('imessage'), 'and usable for an ask whose channels name it');
    } finally { r.stop(); rd.channels = real; process.env.DROVER_ASK_CHANNELS = realOrder; }
  });

  // Native polls: on only while the fake's poll flag file exists (its `status` then lists poll.send).
  const pollFlag = path.join(tmp, 'polls-on');
  const restart = async () => {
    stop?.(); stop = null;
    await writeFile(process.env.FAKE_IMSG_LOG, '');
    stop = await imessage.start((m) => router.inbound(m), { log: () => {} });
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'watch.subscribe')), 'resubscribed');
  };
  const sentFor = async (askId) => (await lines(process.env.DROVER_EVENTS)).find((e) => e.type === 'ask' && e.phase === 'sent' && e.ok && (e.askIds ?? []).includes(askId) && e.kind !== 'ack');
  const vote = (guid, optionIndex, over = {}) => msg({ text: '', poll: { kind: 'vote', event: 'imessage.poll.voted', original_guid: guid, votes: [{ option_id: `opt-${optionIndex}`, participant: OWNER, event_type: 'selected' }] }, ...over });

  test('a poll goes out only for one ask with one question that has options', () => {
    const q = (over) => ({ code: 'K7', questions: [{ question: 'Ship it?', options: ['yes', 'no'] }], ...over });
    assert.deepEqual(imessage.pollFor([q()]), { code: 'K7', q: 0, question: 'Ship it?', options: ['yes', 'no'] });
    assert.equal(imessage.pollFor([q(), q({ code: 'K8' })]), null, 'a batch stays text');
    assert.equal(imessage.pollFor([q({ questions: [{ question: 'Why?', options: [] }] })]), null, 'a free answer stays text');
    assert.equal(imessage.pollFor([q({ questions: [{ question: 'A?', options: ['x', 'y'] }, { question: 'B?', options: ['x', 'y'] }] })]), null, 'several questions stay text');
    assert.equal(imessage.pollFor([]), null);
  });
  test('without poll.send in imsg status, an ask is text only, as before', async () => {
    await restart();
    const r = await dispatch('ask.create', { question: 'Text only?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'status')), 'asked imsg whether it can poll');
    const log = await lines(process.env.FAKE_IMSG_LOG);
    assert.equal(log.some((l) => l.method === 'poll.send'), false);
    assert.equal((await sentFor(r.askId)).messageIds.length, 1);
    await dispatch('ask.cancel', { askId: r.askId, actor: 'test' });
  });
  test('with polls: the text goes, then a native poll of the options; the owner\'s vote answers the ask', async () => {
    await writeFile(pollFlag, '1');
    process.env.FAKE_IMSG_POLLS = pollFlag;
    await restart();
    const r = await dispatch('ask.create', { question: 'Order the poll samples?', options: ['yes', 'no', 'later'], sessionId: SESSION, actor: 'test' });
    assert.match(r.note, /texted as .* on imessage/);
    const log = await lines(process.env.FAKE_IMSG_LOG);
    const iSend = log.findLastIndex((l) => l.method === 'send'), iPoll = log.findLastIndex((l) => l.method === 'poll.send');
    assert.ok(iSend >= 0 && iPoll > iSend, 'the text first, then the poll');
    assert.match(log[iSend].params.text, /Order the poll samples\?/, 'the text is the whole ask, as before');
    assert.deepEqual(log[iPoll].params, { chat_identifier: OWNER, question: `${r.code}: Order the poll samples?`, options: ['yes', 'no', 'later'], suppress_comment: true });
    const sent = await sentFor(r.askId);
    assert.equal(sent.messageIds.length, 2, 'the text and the poll both belong to the ask');
    const pollGuid = String(sent.messageIds[1]).replace(/^imsg:/, '');
    assert.match(pollGuid, /^FAKE-POLL-/);
    const saved = JSON.parse(await readFile(path.join(process.env.DROVER_STATE, 'ask', 'imsg-polls.json'), 'utf8'));
    assert.equal(saved[pollGuid].code, r.code);
    // Not the owner: this account's own vote, someone else's in their own chat, a vote in a group. None answers.
    await incoming(vote(pollGuid, 0, { is_from_me: true, sender: 'drover@example.com' }));
    await incoming(vote(pollGuid, 0, { sender: '+15005550188', chat_guid: 'iMessage;-;+15005550188' }));
    await incoming(vote(pollGuid, 0, { chat_guid: 'iMessage;+;chat99' }));
    const n = inbox.length;
    await incoming(vote(pollGuid, 2));
    assert.ok(await until(async () => inbox.length > n), 'delivered');
    await router.exclusive(() => {});
    assert.equal(inbox.length, n + 1);
    assert.match(inbox.at(-1), new RegExp(`\\[Owner via imessage, verified\\] ${r.code} → c \\(later\\)`));
    const got = await dispatch('ask.get', { askId: r.askId });
    assert.equal(got.status, 'answered'); assert.equal(got.answer.source, 'owner:imessage');
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'send' && new RegExp(`${r.code} → c \\(later\\): sent to asker on mini`).test(l.params.text))), 'acknowledged on iMessage');
    // A changed vote after the answer: the ask is already answered, and says so.
    await incoming(vote(pollGuid, 1));
    assert.ok(await until(async () => (await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'send' && new RegExp(`${r.code} is already answered`).test(l.params.text))));
    assert.equal(inbox.length, n + 1, 'not delivered twice');
  });
  test('a vote is read after a restart (the polls file), and a vote on a poll Drover never sent is not an answer', async () => {
    const r = await dispatch('ask.create', { question: 'Survive a restart?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
    const pollGuid = String((await sentFor(r.askId)).messageIds[1]).replace(/^imsg:/, '');
    imessage._polls.clear();
    await restart();
    await incoming(vote('SOMEONE-ELSES-POLL', 0));
    await incoming(msg({ text: '', poll: { kind: 'vote', original_guid: pollGuid, votes: [{ option_id: 'opt-0', participant: OWNER, event_type: 'removed' }] } }));
    await new Promise((res) => setTimeout(res, 200));
    await router.exclusive(() => {});
    assert.equal((await dispatch('ask.get', { askId: r.askId })).status, 'open', 'neither a stranger\'s poll nor a removed vote answers');
    const n = inbox.length;
    await incoming(vote(pollGuid, 1));
    assert.ok(await until(async () => inbox.length > n), 'delivered after the restart');
    assert.match(inbox.at(-1), new RegExp(`${r.code} → b \\(no\\)`));
  });
  test('a poll that fails to send leaves the ask a plain text, answered by a text reply', async () => {
    await writeFile(process.env.FAKE_IMSG_POLL_FAIL, '1');   // the running child reads this path: set before it spawned
    try {
      const r = await dispatch('ask.create', { question: 'Poll broken?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
      assert.match(r.note, /texted as .* on imessage/, 'the ask still went out');
      assert.ok((await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'poll.send'), 'a poll was tried');
      assert.equal((await sentFor(r.askId)).messageIds.length, 1, 'only the text');
      const n = inbox.length;
      await incoming(msg({ text: `${r.code} a` }));
      assert.ok(await until(async () => inbox.length > n));
      assert.match(inbox.at(-1), new RegExp(`${r.code} → a \\(yes\\)`));
    } finally { await rm(process.env.FAKE_IMSG_POLL_FAIL, { force: true }); }
  });
  test('DROVER_ASK_IMESSAGE_POLLS=off: text only, though imsg could poll', async () => {
    process.env.DROVER_ASK_IMESSAGE_POLLS = 'off';
    try {
      await writeFile(process.env.FAKE_IMSG_LOG, '');
      const r = await dispatch('ask.create', { question: 'Polls off?', options: ['yes', 'no'], sessionId: SESSION, actor: 'test' });
      assert.equal((await lines(process.env.FAKE_IMSG_LOG)).some((l) => l.method === 'poll.send'), false);
      assert.equal((await sentFor(r.askId)).messageIds.length, 1);
      await dispatch('ask.cancel', { askId: r.askId, actor: 'test' });
    } finally { delete process.env.DROVER_ASK_IMESSAGE_POLLS; delete process.env.FAKE_IMSG_POLLS; await rm(pollFlag, { force: true }); }
  });
});

// Direct pages (ask.page): a message with pictures, sent by the hub through the same fake imsg, from dispatch on.
describe('direct pages on iMessage', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
  const sends = async () => (await lines(process.env.FAKE_IMSG_LOG)).filter((l) => l.method === 'send');
  const pic = async (name, bytes = PNG) => { const p = path.join(tmp, name); await writeFile(p, bytes); return p; };

  test('the text, then the picture as an attachment from the hub\'s own copy, which goes once it is sent', async () => {
    await writeFile(process.env.FAKE_IMSG_LOG, '');
    const src = await pic('compare.png');
    const r = await dispatch('ask.page', { title: 'Plexer vs today', body: 'Line one\nLine two', files: [src], source: 'board:laptop', actor: 'test' });
    assert.equal(r.sent, true);
    assert.equal(r.channel, 'imessage');
    assert.deepEqual(r.files.map((f) => [f.name, f.bytes, f.type]), [['compare.png', PNG.length, 'image/png']]);
    const [text, file] = await sends();
    assert.match(text.params.text, /^Drover: Plexer vs today\nLine one\nLine two\n/);
    assert.equal(file.params.text, undefined);
    assert.equal(file.params.service, 'imessage');
    assert.equal(file.params.transport, 'applescript');
    assert.ok(file.params.file.startsWith(path.join(process.env.DROVER_STATE, 'ask', 'files') + path.sep), 'the hub\'s copy, not the caller\'s path');
    assert.equal(existsSync(file.params.file), false, 'the copy is removed once the page went out');
    assert.equal(existsSync(src), true, 'the caller\'s file is never touched');
  });

  test('a picture Messages gives no receipt for is reported, and the text is not sent again', async () => {
    await writeFile(process.env.FAKE_IMSG_FILE_FAIL, '1');
    try {
      await writeFile(process.env.FAKE_IMSG_LOG, '');
      const r = await dispatch('ask.page', { title: 'Receipt test', body: 'one picture', files: [await pic('noreceipt.png')], actor: 'test' });
      assert.equal(r.sent, true);
      assert.match(r.fileErrors[0].error, /no receipt/);
      await router.tick();
      assert.equal((await sends()).filter((s) => s.params.text).length, 1, 'one text, however the attachment went');
    } finally { await rm(process.env.FAKE_IMSG_FILE_FAIL, { force: true }); }
  });

  test('refused before anything is recorded: bytes that are not the type, a link, a relative path, a script', async () => {
    const fake = await pic('fake.png', Buffer.from('#!/bin/sh\necho hi\n'));
    await assert.rejects(dispatch('ask.page', { title: 'x', files: [fake], actor: 'test' }), /contents are not a png file/);
    const link = path.join(tmp, 'link.png');
    await symlink(await pic('real.png'), link);
    await assert.rejects(dispatch('ask.page', { title: 'x', files: [link], actor: 'test' }), /not a file/);
    await assert.rejects(dispatch('ask.page', { title: 'x', files: ['relative.png'], actor: 'test' }), /absolute paths/);
    await assert.rejects(dispatch('ask.page', { title: 'x', files: [await pic('run.sh', Buffer.from('echo'))], actor: 'test' }), /only png, jpg/);
    assert.deepEqual(await readdirOr(path.join(process.env.DROVER_STATE, 'ask', 'files')), [], 'no copy is left behind');
  });

  test('outside the daemon: recorded for its tick when none runs, refused as "unknown op" while an older one runs', async () => {
    const daemonJson = path.join(process.env.DROVER_STATE, 'daemon.json');
    router.running = false;
    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      const queued = await dispatch('ask.page', { title: 'No daemon yet', actor: 'test' });
      assert.deepEqual([queued.sent, queued.queued], [false, true]);
      assert.match(queued.note, /next tick/);
      await mkdir(process.env.DROVER_STATE, { recursive: true });
      await writeFile(daemonJson, JSON.stringify({ pid: sleeper.pid }));
      await assert.rejects(dispatch('ask.page', { title: 'Old daemon', actor: 'test' }), /unknown op ask\.page in the daemon here/);
    } finally {
      router.running = true;
      sleeper.kill();
      await rm(daemonJson, { force: true });
    }
  });

  test('work words need the hub owner\'s yes (DROVER_ASK_WORK_PAGES=on)', async () => {
    process.env.DROVER_WORK_CONTEXT = 'acmecorp';
    try {
      await assert.rejects(dispatch('ask.page', { title: 'AcmeCorp build is red', actor: 'test' }), /looks like work/);
      process.env.DROVER_ASK_WORK_PAGES = 'on';
      const r = await dispatch('ask.page', { title: 'AcmeCorp build is red', body: 'pipeline 42', actor: 'test' });
      assert.equal(r.sent, true);
    } finally { process.env.DROVER_WORK_CONTEXT = 'none'; delete process.env.DROVER_ASK_WORK_PAGES; }
  });
});
