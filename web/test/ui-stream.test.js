// The event stream client (ui/stream.js): the SSE wire format, the bearer header (never the URL), and the reconnect
// state machine: backoff 1 s doubling to 30 s and back to 1 s once data flows, 45 s without a ping is dead, a rejected
// token stops, close() stops everything. A fake fetch with a scripted body and mocked timers stand in for the daemon.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SseParser, createStream, backoffMs, BACKOFF, DEAD_MS } from '../ui/stream.js';

const parse = (chunks) => { const out = []; const p = new SseParser({ onEvent: (e) => out.push(['ev', e.event, e.data]), onComment: (c) => out.push(['c', c]) }); for (const c of chunks) p.push(c); return out; };

describe('SSE parsing', () => {
  test('events, data, comment pings', () => {
    assert.deepEqual(parse(['event: hello\ndata: {"a":1}\n\n: ping\n\nevent: board\ndata: {"b":2}\n\n']), [['ev', 'hello', '{"a":1}'], ['c', 'ping'], ['ev', 'board', '{"b":2}']]);
  });
  test('a chunk may end anywhere, even between \\r and \\n', () => {
    const whole = 'event: board\r\ndata: {"x":"é"}\r\n\r\n: ping\r\n\r\n';
    for (let i = 1; i < whole.length; i++) assert.deepEqual(parse([whole.slice(0, i), whole.slice(i)]), [['ev', 'board', '{"x":"é"}'], ['c', 'ping']], `split at ${i}`);
    assert.deepEqual(parse(['event: a\rdata: 1\r\rid: 2\n']), [['ev', 'a', '1']], 'bare \\r line ends');
  });
  test('several data lines join with a newline; a missing event name is "message"; id is kept; a blank block does nothing', () => {
    assert.deepEqual(parse(['data: one\ndata: two\n\n\n\nid: 7\ndata: x\n\n']), [['ev', 'message', 'one\ntwo'], ['ev', 'message', 'x']]);
  });
  test('field without a space, field without a value, unknown fields and retry are ignored safely', () => {
    assert.deepEqual(parse(['event:board\ndata:{"n":1}\nretry: 10\nweird: x\n\n']), [['ev', 'board', '{"n":1}']]);
    assert.deepEqual(parse(['data\n\n']), [['ev', 'message', '']]);
  });
  test('a half event dropped by a reconnect does not leak into the next one', () => {
    const out = []; const p = new SseParser({ onEvent: (e) => out.push(e) });
    p.push('event: board\ndata: {"half"'); p.buf = ''; p.reset(); p.push('event: hello\ndata: {}\n\n');
    assert.deepEqual(out.map((e) => [e.event, e.data]), [['hello', '{}']]);
  });
});

describe('backoff', () => {
  test('1 s doubling to 30 s', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffMs(n)), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    assert.deepEqual(BACKOFF, { min: 1000, max: 30000 }); assert.equal(DEAD_MS, 45_000);
  });
});

// ---------------------------------------------------------------- the connection
/** A response whose body the test feeds; cancel() ends a pending read. */
function body() {
  const queue = []; let waiting = null; let ended = false; let cancelled = false;
  return {
    push(text) { queue.push({ done: false, value: new TextEncoder().encode(text) }); wake(); },
    end() { ended = true; wake(); },
    get cancelled() { return cancelled; },
    getReader: () => ({
      read: () => new Promise((resolve) => { waiting = resolve; wake(); }),
      cancel: async () => { cancelled = true; ended = true; wake(); },
    }),
  };
  function wake() { if (waiting && queue.length) { const w = waiting; waiting = null; w(queue.shift()); } else if (waiting && ended) { const w = waiting; waiting = null; w({ done: true, value: undefined }); } }
}
/** What fetch rejects with when its signal aborts. */
const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
function harness(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = []; const states = []; const events = []; let script = [];
  let clock = 1_000_000;
  const fetchFn = async (url, init) => {
    requests.push({ url, init });
    if (init.signal.aborted) throw aborted();
    const step = script.shift() ?? { status: 503 };
    if (step.throw) throw new Error(step.throw);
    // A connection nobody answers: pending until its signal aborts it, as fetch is. step.answer(res) answers late.
    if (step.hang) return new Promise((resolve, reject) => { step.answer = resolve; init.signal.addEventListener('abort', () => reject(aborted())); });
    const b = step.body ?? body();
    return { status: step.status ?? 200, ok: (step.status ?? 200) < 400, body: step.status && step.status >= 400 ? null : b, _b: b };
  };
  const timers = { set: (f, ms) => setTimeout(f, ms), clear: (x) => clearTimeout(x) };
  const make = (opts = {}) => createStream({ url: '/api/stream?topics=board', headers: () => ({ authorization: 'Bearer test-value' }), fetchFn, onEvent: (type, data) => events.push([type, data]), onState: (s, info) => states.push([s, info.retryInMs, info.error]), timers, now: () => clock, ...opts });
  return { requests, states, events, setScript: (s) => { script = s; }, make, tickClock: (ms) => { clock += ms; t.mock.timers.tick(ms); }, flush: async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); } };
}

describe('the connection', () => {
  test('sends the token as a bearer header, never in the URL; connecting, then open on the first answer', async (t) => {
    const h = harness(t); const b = body(); h.setScript([{ body: b }]);
    const s = h.make();
    await h.flush();
    assert.equal(h.requests[0].url, '/api/stream?topics=board');
    assert.doesNotMatch(h.requests[0].url, /token/i);
    assert.equal(h.requests[0].init.headers.authorization, 'Bearer test-value');
    assert.equal(h.requests[0].init.headers.accept, 'text/event-stream');
    assert.deepEqual(h.states.map((x) => x[0]), ['connecting', 'open']);
    b.push('event: hello\ndata: {"host":"box-a"}\n\n: ping\n\nevent: board\ndata: {"n":1}\n\n');
    await h.flush();
    assert.deepEqual(h.events, [['hello', '{"host":"box-a"}'], ['board', '{"n":1}']]);
    assert.equal(s.status().lastEventAt, 1_000_000);
    s.close();
  });
  test('a closed connection reconnects after 1 s, then 2 s, 4 s ... capped at 30 s; data resets it to 1 s', async (t) => {
    const h = harness(t);
    h.setScript(Array.from({ length: 8 }, () => ({ status: 503 })));
    const s = h.make();
    const waits = [];
    for (let i = 0; i < 7; i++) {
      await h.flush();
      const last = h.states.filter((x) => x[0] === 'reconnecting').at(-1);
      waits.push(last[1]);
      h.tickClock(last[1]);
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    // now a connection that works and carries data, then drops: the next wait is 1 s again
    const b = body(); h.setScript([{ body: b }, { status: 503 }]);
    await h.flush();
    assert.equal(h.states.at(-1)[0], 'open');
    b.push('event: hello\ndata: {}\n\n'); await h.flush();
    b.end(); await h.flush();
    const last = h.states.filter((x) => x[0] === 'reconnecting').at(-1);
    assert.equal(last[1], 1000, 'backoff starts over after data flowed');
    assert.equal(last[2], 'the daemon closed the stream');
    s.close();
  });
  test('45 s without any bytes (not even a ping) is a dead stream: it is cut and reconnected', async (t) => {
    const h = harness(t); const b = body(); h.setScript([{ body: b }, { body: body() }]);
    const s = h.make();
    await h.flush();
    h.tickClock(30_000); b.push(': ping\n\n'); await h.flush();   // a ping at 30 s resets the 45 s wait
    h.tickClock(44_000); await h.flush();
    assert.equal(h.states.at(-1)[0], 'open', 'still alive 44 s after the last ping');
    h.tickClock(1000); await h.flush();
    assert.equal(h.states.at(-1)[0], 'reconnecting');
    assert.equal(h.states.at(-1)[2], 'no ping for 45 s');
    assert.equal(b.cancelled, true);
    h.tickClock(1000); await h.flush();
    assert.equal(h.requests.length, 2);
    assert.equal(h.states.at(-1)[0], 'open');
    s.close();
  });
  test('a connection attempt nobody answers is cut after 45 s and retried with the same backoff', async (t) => {
    const h = harness(t); const first = { hang: true }; const b = body(); h.setScript([first, { hang: true }, { body: b }, { status: 503 }]);
    const s = h.make(); await h.flush();
    h.tickClock(44_000); await h.flush();
    assert.deepEqual([h.states.at(-1)[0], h.requests[0].init.signal.aborted], ['connecting', false], 'still waiting at 44 s');
    h.tickClock(1000); await h.flush();
    assert.equal(h.requests[0].init.signal.aborted, true, 'the stalled request is aborted, not left open');
    assert.deepEqual(h.states.at(-1), ['reconnecting', 1000, 'no answer for 45 s']);
    h.tickClock(1000); await h.flush();
    assert.equal(h.requests.length, 2, 'retried after the first backoff step');
    // An answer to the first request now belongs to no connection.
    const late = body(); first.answer({ status: 200, ok: true, body: late }); late.push('event: board\ndata: {"old":1}\n\n'); await h.flush();
    assert.deepEqual([h.states.at(-1)[0], h.events], ['reconnecting', []]);
    h.tickClock(45_000); await h.flush();
    assert.deepEqual(h.states.at(-1), ['reconnecting', 2000, 'no answer for 45 s'], 'a stalled reconnect too, one step further');
    h.tickClock(2000); await h.flush();
    assert.deepEqual([h.requests.length, h.states.at(-1)[0], h.states.at(-1)[2]], [3, 'open', null]);
    b.push('event: hello\ndata: {}\n\n'); h.tickClock(44_000); await h.flush();
    assert.deepEqual([h.states.at(-1)[0], h.requests[2].init.signal.aborted, h.events], ['open', false, [['hello', '{}']]], 'the wait for the answer does not cut the open stream');
    b.end(); await h.flush();
    assert.equal(h.states.at(-1)[1], 1000, 'and the backoff started over');
    s.close();
  });
  test('an answer restarts the 45 s: a stream that opened late gets all of it before silence counts as dead', async (t) => {
    const h = harness(t); const step = { hang: true }; const b = body(); h.setScript([step]);
    const s = h.make(); await h.flush();
    h.tickClock(40_000); step.answer({ status: 200, ok: true, body: b }); await h.flush();
    assert.equal(h.states.at(-1)[0], 'open');
    h.tickClock(44_000); await h.flush();
    assert.deepEqual([h.states.at(-1)[0], b.cancelled], ['open', false], 'open 44 s after the answer, with no data yet');
    h.tickClock(1000); await h.flush();
    assert.deepEqual([h.states.at(-1), b.cancelled], [['reconnecting', 1000, 'no ping for 45 s'], true]);
    s.close();
  });
  test('an answer that lands as the 45 s run out is too late: no "open" in between, and the reason is kept', async (t) => {
    const h = harness(t); const step = { hang: true }; h.setScript([step]);
    const s = h.make(); await h.flush();
    step.answer({ status: 200, ok: true, body: body() }); h.tickClock(45_000);   // fetch has resolved, connect() has not run on yet
    await h.flush();
    assert.deepEqual(h.states.map((x) => x[0]), ['connecting', 'reconnecting']);
    assert.deepEqual(h.states.at(-1), ['reconnecting', 1000, 'no answer for 45 s']);
    s.close();
  });
  test('close() while a connection attempt is unanswered: aborted, no timer left, no retry', async (t) => {
    const h = harness(t); h.setScript([{ hang: true }]); const live = new Set();
    const s = h.make({ timers: { set: (f, ms) => { const x = setTimeout(() => { live.delete(x); f(); }, ms); live.add(x); return x; }, clear: (x) => { live.delete(x); clearTimeout(x); } } });
    await h.flush();
    assert.equal(live.size, 1, 'the attempt is timed');
    s.close(); await h.flush();
    assert.deepEqual([live.size, h.requests[0].init.signal.aborted, h.states.at(-1)[0]], [0, true, 'closed']);
    h.tickClock(120_000); await h.flush();
    assert.deepEqual([h.requests.length, h.states.at(-1)[0]], [1, 'closed']);
  });
  test('a rejected token ends it: closed, no retry', async (t) => {
    const h = harness(t); h.setScript([{ status: 401 }]);
    const s = h.make(); await h.flush();
    assert.equal(h.states.at(-1)[0], 'closed'); assert.match(h.states.at(-1)[2], /rejected/);
    h.tickClock(60_000); await h.flush(); assert.equal(h.requests.length, 1);
    s.close();
  });
  test('a fetch that throws is retried', async (t) => {
    const g = harness(t); g.setScript([{ throw: 'Failed to fetch' }, { body: body() }]);
    const s2 = g.make(); await g.flush();
    assert.equal(g.states.at(-1)[0], 'reconnecting'); assert.equal(g.states.at(-1)[2], 'Failed to fetch');
    g.tickClock(1000); await g.flush();
    assert.equal(g.states.at(-1)[0], 'open');
    s2.close();
  });
  test('close() stops it for good, and kick() skips the wait', async (t) => {
    const h = harness(t); h.setScript([{ status: 503 }, { body: body() }]);
    const s = h.make(); await h.flush();
    assert.equal(h.requests.length, 1);
    s.kick(); await h.flush();
    assert.equal(h.requests.length, 2, 'the network came back: no waiting for the backoff');
    s.close(); await h.flush();
    assert.equal(h.states.at(-1)[0], 'closed');
    h.tickClock(120_000); await h.flush();
    assert.equal(h.requests.length, 2);
  });
  test('a listener that throws does not stop the stream', async (t) => {
    const h = harness(t); const b = body(); h.setScript([{ body: b }]);
    const errs = console.error; console.error = () => {}; t.after(() => { console.error = errs; });
    const got = []; const s = h.make({ onEvent: (type) => { got.push(type); throw new Error('listener bug'); } });
    await h.flush();
    b.push('event: a\ndata: 1\n\nevent: b\ndata: 2\n\n'); await h.flush();
    assert.deepEqual(got, ['a', 'b']);
    s.close();
  });
});

describe('the first state reaches a listener that reads its own stream handle', () => {
  test('"connecting" is delivered after createStream returned, so `const s = createStream(...)` is usable inside onState', async () => {
    const seen = []; const errors = []; const realError = console.error; console.error = (...a) => errors.push(a);
    try {
      const s = createStream({ url: '/api/stream', headers: () => ({}), fetchFn: () => new Promise(() => {}), onEvent() {}, onState: (st) => seen.push([st, typeof s.close]) });
      assert.deepEqual(seen, [], 'nothing is delivered before the caller has the handle');
      await Promise.resolve();
      assert.deepEqual(seen, [['connecting', 'function']]);
      assert.deepEqual(errors, [], 'no listener error (this threw "Cannot access s before initialization" in the web UI)');
      s.close();
    } finally { console.error = realError; }
  });
  test('a stream closed at once never reports "connecting"', async () => {
    const seen = [];
    const s = createStream({ url: '/api/stream', headers: () => ({}), fetchFn: () => new Promise(() => {}), onEvent() {}, onState: (st) => seen.push(st) });
    s.close(); await Promise.resolve();
    assert.ok(!seen.includes('connecting'));
  });
});
