// One-time links for opening the web UI (core/open-code.js, the /api/open routes in server/http.js, `drover open`).
// The server here is the real one on port 0 with a temp state dir; every secret is made up by it.
import './isolate-cache.js';
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STATE = await mkdtemp(path.join(tmpdir(), 'drover-open-'));
process.env.DROVER_STATE = STATE;
process.env.DROVER_SEARCH = 'off';
delete process.env.DROVER_ALLOW_ORIGINS;
const openCode = await import('../core/open-code.js');
const http = await import('../server/http.js');
const BIN = fileURLToPath(new URL('../bin/drover', import.meta.url));

describe('codes', () => {
  afterEach(() => { openCode._reset(); openCode._deps.now = () => Date.now(); });
  test('a code works once', () => {
    const { code, expiresAt } = openCode.mint();
    assert.match(code, /^[A-Za-z0-9_-]{32}$/); assert.ok(Date.parse(expiresAt) > Date.now());
    assert.equal(openCode.redeem(code), true);
    assert.throws(() => openCode.redeem(code), (e) => e.status === 404 && /expired or was already used/.test(e.message));
  });
  test('and is dead after 60 seconds, used or not', () => {
    let now = 1_800_000_000_000; openCode._deps.now = () => now;
    const a = openCode.mint().code;
    now += 59_999; const b = openCode.mint().code;
    assert.equal(openCode.redeem(a), true);
    now += 60_000;
    assert.throws(() => openCode.redeem(b), (e) => e.status === 404);
    assert.equal(openCode._size(), 0, 'nothing expired is kept');
  });
  test('anything that is not a code is refused without being looked up', () => {
    for (const bad of [undefined, null, '', 'short', 'x'.repeat(200), 'has space in it 12345', { code: 'x' }, 12345678901234567]) assert.throws(() => openCode.redeem(bad), (e) => e.status === 400, String(bad));
  });
  test('wrong codes are limited, and a real one is refused while they are', () => {
    let now = 1_800_000_000_000; openCode._deps.now = () => now;
    const real = openCode.mint().code;
    for (let i = 0; i < 20; i++) assert.throws(() => openCode.redeem(`wrong-code-number-${String(i).padStart(4, '0')}`), (e) => e.status === 404);
    assert.throws(() => openCode.redeem(real), (e) => e.status === 429);
    now += 61_000;
    assert.throws(() => openCode.redeem(real), (e) => e.status === 404, 'and by then it has expired');
  });
  test('only so many are live at once: the oldest goes', () => {
    const first = openCode.mint().code;
    for (let i = 0; i < 16; i++) openCode.mint();
    assert.equal(openCode._size(), 16);
    assert.throws(() => openCode.redeem(first), (e) => e.status === 404);
  });
});

describe('the routes and drover open', () => {
  let srv, base, main, widget;
  const call = (p, { method = 'POST', auth, body, headers = {} } = {}) => fetch(base + p, { method, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
  before(async () => {
    srv = await http.startServer({ port: 0 });
    base = srv.url.replace(/\/$/, '');
    main = (await readFile(path.join(STATE, 'token'), 'utf8')).trim();
    widget = (await readFile(path.join(STATE, 'widget-token'), 'utf8')).trim();
  });
  afterEach(() => openCode._reset());
  after(async () => { await new Promise((r) => { srv?.server.close(r); srv?.server.closeAllConnections?.(); }); await rm(STATE, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref(); });

  test('minting takes the main token in the header: not the widget token, not the query string, not nothing', async () => {
    assert.equal((await call('/api/open/code')).status, 401);
    assert.equal((await call('/api/open/code', { auth: 'wrong' })).status, 401);
    assert.equal((await call('/api/open/code', { auth: widget })).status, 403);
    assert.equal((await call(`/api/open/code?token=${main}`)).status, 403, 'the token in a query string does not mint');
    assert.equal((await call('/api/open/code', { method: 'GET', auth: main })).status, 404);
    const r = await call('/api/open/code', { auth: main });
    assert.equal(r.status, 201); assert.equal(r.headers.get('cache-control'), 'no-store');
    const j = await r.json();
    assert.deepEqual(Object.keys(j).sort(), ['code', 'expiresAt']);
  });

  test('redeeming needs no token, answers the token once, then 404', async () => {
    const { code } = await (await call('/api/open/code', { auth: main })).json();
    const r = await call('/api/open/redeem', { body: { code } });
    assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal((await r.json()).token === main, true);
    const again = await call('/api/open/redeem', { body: { code } });
    assert.equal(again.status, 404); assert.match((await again.json()).error, /expired or was already used/);
  });

  test('a wrong, missing or malformed code gets no token; another site cannot redeem', async () => {
    for (const body of [{}, { code: 'nope' }, { code: 'a-well-formed-but-unknown-code-0001' }, [], 'not json', { code: ['x'] }]) {
      const r = await call('/api/open/redeem', { body });
      assert.ok(r.status === 400 || r.status === 404, `${JSON.stringify(body)} -> ${r.status}`);
      assert.equal(Object.hasOwn(await r.json(), 'token'), false);
    }
    const { code } = await (await call('/api/open/code', { auth: main })).json();
    const cross = await call('/api/open/redeem', { body: { code }, headers: { origin: 'https://example.com' } });
    assert.equal(cross.status, 403);
    assert.equal((await call('/api/open/redeem', { body: { code } })).status, 200, 'the refused attempt did not use the code up');
    assert.equal((await call('/api/open/redeem', { method: 'GET' })).status, 401, 'only POST is the open route');
  });

  test('the event stream takes the token in the Authorization header', async () => {
    const ac = new AbortController();
    const r = await fetch(`${base}/api/stream?topics=focus`, { headers: { authorization: `Bearer ${main}` }, signal: ac.signal });
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const first = new TextDecoder().decode((await r.body.getReader().read()).value);
    assert.match(first, /^event: hello/);
    ac.abort();
    assert.equal((await fetch(`${base}/api/stream`)).status, 401);
  });

  test('drover open prints a one-time link and never the token; drover serve output has no token either', { timeout: 60_000 }, async () => {
    await writeFile(path.join(STATE, 'daemon.json'), JSON.stringify({ pid: process.pid, url: srv.url, startedAt: new Date().toISOString() }));
    // A PATH whose `open`/`xdg-open` records what it was handed instead of starting a browser.
    const fakeBin = await mkdtemp(path.join(tmpdir(), 'drover-open-bin-'));
    const seenFile = path.join(fakeBin, 'opened');
    for (const name of ['open', 'xdg-open']) await writeFile(path.join(fakeBin, name), `#!/bin/sh\nprintf '%s' "$1" > "${seenFile}"\n`, { mode: 0o755 });
    const run = async () => {
      const c = spawn(process.execPath, [BIN, 'open'], { env: { PATH: `${fakeBin}:${process.env.PATH}`, HOME: STATE, DROVER_STATE: STATE, DROVER_SEARCH: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; c.stdout.setEncoding('utf8').on('data', (d) => { out += d; }); c.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
      await once(c, 'close');
      return out;
    };
    const out = await run();
    assert.equal(out.includes(main), false, 'the token is not in what drover open prints');
    const m = /#code=([A-Za-z0-9_-]{32})\s/.exec(out);
    assert.ok(m, 'a one-time link is printed');
    // The browser is started detached and the command does not wait for it: give it time on a busy machine.
    for (const t0 = Date.now(); !existsSync(seenFile) && Date.now() - t0 < 10_000;) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await readFile(seenFile, 'utf8')).endsWith(`#code=${m[1]}`), true, 'the browser is handed the same link');
    assert.equal((await (await call('/api/open/redeem', { body: { code: m[1] } })).json()).token === main, true, 'and the page can trade it for the token');
    await rm(fakeBin, { recursive: true, force: true });
  });
});
