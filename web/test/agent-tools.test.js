// What a month of this fleet's agent transcripts showed about how agents call Drover (aggregated counts only):
// the whole board did not fit a conversation, and the commonest refused calls used the argument names agents reach
// for by habit. The fixes: a compact board and compact vitals over MCP, and those names taken as the real ones.
import './isolate-cache.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.DROVER_STATE = await mkdtemp(path.join(tmpdir(), 'drover-agent-tools-'));
const api = await import('../core/api.js');
const mcp = await import('../mcp/server.js');

const big = 'x'.repeat(4000);
const full = { ts: '2026-12-16T07:00:00.000Z', hosts: [
  { host: 'local', ok: true, ms: 40, ts: '2026-12-16T07:00:00.000Z', asOf: '2026-12-16T07:00:00.000Z', cache: { stale: false },
    sessions: [
      { id: 's1', sessionId: 's1', name: 'build fix', engine: 'claude', status: 'idle', live: true, tmux: 'main:1.0', cwd: '/home/u/code/webapp', statusUpdatedAt: 1_800_000_000_000, transcript: '/home/u/.claude/projects/x/s1.jsonl', preview: big, reply: { end: big } },
      { id: 't1', threadId: 't1', preview: 'a codex thread with a very long preview '.repeat(10), kind: 'codex', status: 'active', live: true },
    ],
    windows: [
      { target: 'main:1', name: 'build', agent: { sessionId: 's1' }, screen: { state: 'dialog' }, dialog: { question: 'Allow rm -rf build?', options: ['Yes', 'No'] }, tail: [big, big], hash: 'h1' },
      { target: 'main:2', name: 'idle one', screen: { state: 'idle' }, tail: [big] },
      { target: 'main:3', name: 'held one', held: true, heldFrom: 'peer', screen: { state: 'idle' }, tail: [big] },
    ],
    notify: { items: [{ id: 'a1', body: big }] },
    stalls: [{ kind: 'owner-ask', host: 'local', id: 's1', sessionId: 's1', name: 'build fix', engine: 'claude', tmux: 'main:1', since: 1_800_000_000_000, minutes: 12, text: 'Which one?' }] },
  { host: 'box-a', ok: false, stale: true, asOf: '2026-12-16T06:58:00.000Z', ts: '2026-12-16T07:00:00.000Z', ms: 25_000, error: 'box-a: sessions.list timed out', sessions: [{ id: 'r1', name: 'remote', engine: 'claude', status: 'busy', live: true }], windows: [], stalls: [] },
  { host: 'box-b', ok: false, ms: 5, ts: '2026-12-16T07:00:00.000Z', error: 'down', sessions: [], windows: [{ target: 'w:1', tail: [big] }], fallback: { source: 'tmux-inventory', ts: '2026-12-16T05:00:00.000Z' }, stalls: [] },
] };

describe('the compact board', () => {
  const c = api.compactFleet(full);
  test('is a fraction of the whole and says it is compact', () => {
    assert.equal(c.compact, true); assert.equal(c.ts, full.ts);
    assert.ok(JSON.stringify(c).length < JSON.stringify(full).length / 10, `${JSON.stringify(c).length} of ${JSON.stringify(full).length}`);
    assert.ok(!JSON.stringify(c).includes('xxxxxxxxxxxx'), 'no screens, tails, transcripts paths or alert bodies');
    assert.ok(!JSON.stringify(c).includes('.jsonl'));
  });
  test('keeps what an agent decides on: each session in one row, the windows that wait, the stalls, each host\'s state', () => {
    const [local, a, b] = c.hosts;
    assert.deepEqual(local.sessions[0], { id: 's1', name: 'build fix', engine: 'claude', status: 'idle', tmux: 'main:1.0', cwd: '/home/u/code/webapp', statusUpdatedAt: 1_800_000_000_000 });
    assert.equal(local.sessions[1].id, 't1'); assert.equal(local.sessions[1].engine, 'codex'); assert.equal(local.sessions[1].name.length, 80);
    assert.deepEqual(local.counts, { sessions: 2, windows: 3 });
    assert.deepEqual(local.waitingWindows, [{ target: 'main:1', name: 'build', state: 'dialog', sessionId: 's1', question: 'Allow rm -rf build?' }, { target: 'main:3', name: 'held one', state: 'held' }]);
    assert.deepEqual(local.stalls, full.hosts[0].stalls);
    assert.deepEqual([local.ok, local.stale, local.error], [true, undefined, undefined]);
    assert.deepEqual([a.ok, a.stale, a.asOf, a.error, a.sessions.length], [false, true, '2026-12-16T06:58:00.000Z', 'box-a: sessions.list timed out', 1], 'a stale host says so and keeps its rows');
    assert.deepEqual([b.ok, b.fallback.source, b.counts.windows, b.waitingWindows.length], [false, 'tmux-inventory', 1, 0]);
  });
  test('nothing to compact is still an answer', () => assert.deepEqual(api.compactFleet({ ts: 't', hosts: [] }), { ts: 't', compact: true, hosts: [] }));
});

describe('over MCP', () => {
  const server = (answer) => { const calls = []; return { calls, s: mcp.createServer({ dispatch: async (op, args) => { calls.push({ op, args }); return answer(op, args); }, log: () => {} }) }; };
  const call = (s, name, args) => s.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

  test('the board and the vitals are asked for compact unless the call says otherwise', async () => {
    const { s, calls } = server(() => ({ ok: true }));
    await call(s, 'drover_fleet_summary', {});
    await call(s, 'drover_fleet_summary', { compact: false, fresh: true });
    await call(s, 'drover_fleet_vitals', { hosts: ['box-a'] });
    assert.deepEqual(calls.map((c) => [c.op, c.args]), [['fleet.summary', { compact: true }], ['fleet.summary', { compact: false, fresh: true }], ['fleet.vitals', { hosts: ['box-a'], compact: true }]]);
  });

  test('drover_send takes target or session for id, and message or prompt for text', async () => {
    const { s, calls } = server(() => ({ ok: true }));
    for (const args of [{ target: 'build-fix', message: 'hello' }, { session: 'build-fix', prompt: 'hello' }, { sessionId: 'build-fix', text: 'hello' }, { id: 'build-fix', text: 'hello' }]) {
      const r = await call(s, 'drover_send', args);
      assert.equal(r.result?.isError ?? false, false, JSON.stringify(r));
    }
    assert.ok(calls.every((c) => c.op === 'sessions.message' && c.args.id === 'build-fix' && c.args.text === 'hello'), JSON.stringify(calls));
    assert.ok(calls.every((c) => !('target' in c.args) && !('message' in c.args) && !('prompt' in c.args) && !('session' in c.args)));
  });

  test('the real name wins over a habit, and a name that fits nothing is still refused', async () => {
    const { s, calls } = server(() => ({ ok: true }));
    await call(s, 'drover_send', { id: 'real', target: 'habit', text: 'x' }).catch(() => null);
    assert.equal(calls.length, 0, 'both given: the unknown one is refused, not silently dropped');
    const r = await call(s, 'drover_send', { recipient: 'build-fix', text: 'x' });
    const said = JSON.stringify(r);
    assert.match(said, /missing required argument \\?"id\\?" \(this tool takes: .*\bid\b.*\btext\b.*; not recipient\)/);
  });

  test('drover_feature_upsert takes id for fid', async () => {
    const { s, calls } = server(() => ({ ok: true }));
    const r = await call(s, 'drover_feature_upsert', { id: 'latency-audit', title: 'needs-owner: approve the restart', state: 'in-progress' });
    assert.equal(r.result?.isError ?? false, false, JSON.stringify(r));
    assert.equal(calls[0].args.fid, 'latency-audit'); assert.equal('id' in calls[0].args, false);
  });
});

describe('sessions.waitReply', () => {
  const T0 = Date.parse('2026-12-16T07:00:00Z');
  /** A session whose status and last reply follow a script, one step per read; time moves only when the op sleeps. */
  async function waitWith(steps, args = {}) {
    let now = T0, i = 0; const slept = [];
    const was = { now: api._waitReply.now, sleep: api._waitReply.sleep, last: api.local['sessions.lastReply'], claude: null };
    api._waitReply.now = () => now;
    api._waitReply.sleep = async (ms) => { slept.push(ms); now += ms; i = Math.min(i + 1, steps.length - 1); };
    api.local['sessions.lastReply'] = async () => { const st = steps[i]; return st.reply ? { id: 's1', name: 'build fix', engine: 'claude', text: st.reply.text, line: st.reply.text, ts: st.reply.ts, ask: null } : { id: 's1', name: 'build fix', engine: 'claude', text: null, line: null, ts: null, ask: null }; };
    api._sessionLookup.override = async () => ({ engine: 'claude', id: 's1', name: 'build fix', status: steps[i].status });
    try { return { r: await api.local['sessions.waitReply']({ id: 's1', ...args }), slept }; }
    finally { api._waitReply.now = was.now; api._waitReply.sleep = was.sleep; api.local['sessions.lastReply'] = was.last; api._sessionLookup.override = null; }
  }
  const at = (ms) => new Date(T0 + ms).toISOString();

  test('returns when the session has said something new and stopped working, not before', async () => {
    const { r, slept } = await waitWith([
      { status: 'idle', reply: { text: 'old answer', ts: at(-60_000) } },          // the message has not landed yet
      { status: 'busy', reply: { text: 'old answer', ts: at(-60_000) } },
      { status: 'busy', reply: { text: 'looking at it', ts: at(3000) } },          // said something, still working
      { status: 'idle', reply: { text: 'done: it was the cache', ts: at(5500) } },
    ]);
    assert.equal(r.done, true); assert.equal(r.reply.text, 'done: it was the cache'); assert.equal(r.status, 'idle'); assert.equal(r.waitedMs, 6000);
    assert.deepEqual(slept, [2000, 2000, 2000]);
  });

  test('a reply from before since does not count; at the timeout it says what it knows', async () => {
    const { r } = await waitWith([{ status: 'idle', reply: { text: 'old answer', ts: at(-1000) } }], { timeoutSec: 5 });
    assert.equal(r.done, false); assert.equal(r.working, false); assert.equal(r.waitedMs, 5000); assert.equal(r.reply.text, 'old answer');
    assert.equal(r.since, at(0)); assert.match(r.note, /may not have taken the message/);
    const busy = await waitWith([{ status: 'busy', reply: { text: 'still at it', ts: at(1000) } }], { timeoutSec: 4 });
    assert.equal(busy.r.done, false); assert.equal(busy.r.working, true); assert.match(busy.r.note, /still working/);
  });

  test('since given: a reply after it is the answer at once', async () => {
    const { r, slept } = await waitWith([{ status: 'idle', reply: { text: 'answered while you were away', ts: at(-30_000) } }], { since: at(-60_000) });
    assert.equal(r.done, true); assert.deepEqual(slept, []);
    const ms = await waitWith([{ status: 'idle', reply: { text: 'x', ts: at(-30_000) } }], { since: T0 - 60_000 });
    assert.equal(ms.r.done, true);
  });

  test('limits and bad arguments', async () => {
    assert.deepEqual(api.waitReplyLimits({}), { timeoutSec: 60 }); assert.deepEqual(api.waitReplyLimits({ timeoutSec: 5000 }), { timeoutSec: 600 });
    assert.throws(() => api.waitReplyLimits({ timeoutSec: 0 }), /1 or more/);
    await assert.rejects(api.local['sessions.waitReply']({ id: 's1', since: 'yesterday-ish' }), /since must be/);
    await assert.rejects(api.local['sessions.waitReply']({}), /id must be/);
    assert.equal(api.hostTimeoutMs('sessions.waitReply', { timeoutSec: 100 }), 160_000, 'a forwarded wait outlasts the wait itself');
  });

  test('over MCP the wait is capped under the client\'s own timeout', async () => {
    const calls = [];
    const s = mcp.createServer({ dispatch: async (op, args) => { calls.push({ op, args }); return { done: false }; }, log: () => {} });
    await s.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'drover_sessions_waitReply', arguments: { id: 's1', timeoutSec: 600 } } });
    assert.equal(calls[0].op, 'sessions.waitReply'); assert.equal(calls[0].args.timeoutSec, mcp.MCP_WAIT_MAX_SEC); assert.ok(calls[0].args.seenBy);
  });
});

describe('the cached manager thread list follows the manager\'s turns', () => {
  test('a manager turn drops it, so a finished reply is not read as still answering; other events and sessions leave it', async () => {
    const { cache, noteProgress } = await import('../core/api.js');
    let reads = 0;
    const read = () => cache.get(cache.keyFor('openclaw.threads', {}), async () => [{ thread: 'main', busy: ++reads === 1 }], { ttl: 60_000, persist: false });
    assert.equal((await read()).value[0].busy, true);
    assert.equal((await read()).value[0].busy, true, 'served from the cache while nothing changed');
    noteProgress('manager', { id: 'manager', phase: 'delta' });
    noteProgress('turn', { id: 'some-other-session' });
    assert.equal(reads, 1);
    noteProgress('turn', { id: 'manager', thread: 'main' });
    assert.equal((await read()).value[0].busy, false, 'read again after the reply turn');
    assert.equal(reads, 2);
  });
});
