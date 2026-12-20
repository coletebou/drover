#!/usr/bin/env node
// A stand-in for the imsg CLI (test/ask-imessage.test.js): `imsg account` prints FAKE_IMSG_ACCOUNT; `imsg rpc --json`
// speaks imsg's JSON-RPC on stdio (watch.subscribe, send), logs every request to FAKE_IMSG_LOG, and turns each new
// line of FAKE_IMSG_INBOX into a {method: "message", params: {message}} notification. `status` lists poll.send, and
// poll.send creates a poll (guid FAKE-POLL-…, option ids opt-<i>), only while the file FAKE_IMSG_POLLS names exists;
// poll.send fails while FAKE_IMSG_POLL_FAIL's file exists, and a send with a file while FAKE_IMSG_FILE_FAIL's does.
// Synthetic data only.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const [cmd] = process.argv.slice(2);
if (cmd === 'account') { process.stdout.write(process.env.FAKE_IMSG_ACCOUNT ?? 'Account: drover@example.com\n'); process.exit(0); }
if (cmd !== 'rpc') { process.stderr.write(`fake imsg: unknown command ${cmd}\n`); process.exit(2); }

const log = (o) => { if (process.env.FAKE_IMSG_LOG) appendFileSync(process.env.FAKE_IMSG_LOG, JSON.stringify(o) + '\n'); };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let rowid = 1000, seen = 0, subscribed = false;
// FAKE_IMSG_SUBSCRIBE_FAIL names a file: while it exists, watch.subscribe fails.
const require0 = () => existsSync(process.env.FAKE_IMSG_SUBSCRIBE_FAIL);
const polls = () => Boolean(process.env.FAKE_IMSG_POLLS) && existsSync(process.env.FAKE_IMSG_POLLS);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    log({ method: req.method, params: req.params });
    if (req.method === 'watch.subscribe' && process.env.FAKE_IMSG_SUBSCRIBE_FAIL && require0()) out({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'database not readable (Full Disk Access)' } });
    else if (req.method === 'watch.subscribe') { subscribed = true; out({ id: req.id, result: { subscription: 1 }, jsonrpc: '2.0' }); }
    // A message GUID is unique, as Messages' are, across restarts of this child too (each restart counts rowids from 1000).
    else if (req.method === 'status') out({ jsonrpc: '2.0', id: req.id, result: { version: '0.0.0-fake', bridge: { ready: polls() }, methods: ['initialize', 'status', 'send', ...(polls() ? ['poll.send', 'poll.vote'] : [])] } });
    else if (req.method === 'poll.send' && !polls()) out({ jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'The bridge is not started.' } });
    else if (req.method === 'poll.send' && process.env.FAKE_IMSG_POLL_FAIL && existsSync(process.env.FAKE_IMSG_POLL_FAIL)) out({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'pollPayloadMessage selector unavailable' } });
    else if (req.method === 'poll.send') { rowid++; const guid = `FAKE-POLL-${process.pid}-${rowid}`; out({ jsonrpc: '2.0', id: req.id, result: { ok: true, event: 'imessage.poll.created', guid, message_id: guid, comment: { requested: false, sent: false }, poll: { kind: 'created', event: 'imessage.poll.created', question: req.params.question, options: req.params.options.map((text, i) => ({ id: `opt-${i}`, text })) } } }); }
    // An attachment send fails with imsg's no-receipt error while the file FAKE_IMSG_FILE_FAIL names exists.
    else if (req.method === 'send' && req.params?.file && process.env.FAKE_IMSG_FILE_FAIL && existsSync(process.env.FAKE_IMSG_FILE_FAIL)) out({ jsonrpc: '2.0', id: req.id, error: { code: -32001, message: 'send not confirmed', data: { retry_safe: false } } });
    else if (req.method === 'send') { rowid++; out({ jsonrpc: '2.0', id: req.id, result: { ok: true, rowid, guid: `FAKE-GUID-${process.pid}-${rowid}` } }); }
    else out({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found', data: req.method } });
  }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {
  const f = process.env.FAKE_IMSG_INBOX;
  if (!subscribed || !f || !existsSync(f)) return;
  const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
  for (const l of lines.slice(seen)) out({ jsonrpc: '2.0', method: 'message', params: { message: JSON.parse(l) } });
  seen = lines.length;
}, 40);
