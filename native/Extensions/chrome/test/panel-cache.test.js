// The side panel paints its last good board and transcript at once on reopen, never across servers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCache, restoreCache, CACHE_TURNS } from '../lib/panel-cache.js';

const O = 'http://box-a:7337';
const turns = (n) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `turn ${i}`, ts: null, tools: [], calls: [], uuid: `u${i}` }));
const board = { generatedAt: '2026-12-16T11:59:00.000Z', strips: [{ id: 's-1', host: 'box-a', name: 'build', lane: 'work' }], manager: null };

test('a session transcript is stored as its last turns with the offset that goes with them', () => {
  const c = buildCache(null, { origin: O, board, boardAt: 5, view: { kind: 'session', host: 'box-a', id: 's-1', tstate: { turns: turns(200), offset: 4096, engine: 'claude', headless: false } } }, 99);
  assert.equal(c.view.turns.length, CACHE_TURNS);
  assert.equal(c.view.turns.at(-1).text, 'turn 199');
  assert.deepEqual([c.view.offset, c.view.engine, c.boardAt, c.at], [4096, 'claude', 5, 99]);
  const back = restoreCache(c, { origin: O, target: { host: 'box-a', id: 's-1' } });
  assert.deepEqual(back.board, board);
  assert.equal(back.view.turns.length, CACHE_TURNS);
});

test('the board alone, or the view alone, keeps the other half', () => {
  const a = buildCache(null, { origin: O, board, boardAt: 1 }, 1);
  const b = buildCache(a, { origin: O, view: { kind: 'session', host: 'local', id: 'x', tstate: { turns: turns(3), offset: 1, engine: 'claude' } } }, 2);
  assert.deepEqual(b.board, board);
  assert.equal(b.view.turns.length, 3);
  const c = buildCache(b, { origin: O, board: { ...board, generatedAt: 'later' }, boardAt: 9 }, 3);
  assert.equal(c.view.id, 'x');
  assert.equal(c.board.generatedAt, 'later');
});

test('another server never sees this server\'s data', () => {
  const c = buildCache(null, { origin: O, board, boardAt: 1, view: { kind: 'session', host: 'local', id: 'x', tstate: { turns: turns(3), offset: 1, engine: 'claude' } } });
  assert.deepEqual(restoreCache(c, { origin: 'http://box-b:7337', target: { host: 'local', id: 'x' } }), { board: null, boardAt: null, view: null });
  assert.equal(restoreCache(c, { origin: null }).board, null);
  // A write for a different origin starts over instead of mixing.
  const d = buildCache(c, { origin: 'http://box-b:7337', board: null });
  assert.deepEqual([d.board, d.view], [null, null]);
});

test('only the same target gets its transcript back, and an empty one is not restored', () => {
  const c = buildCache(null, { origin: O, view: { kind: 'session', host: 'box-a', id: 's-1', tstate: { turns: turns(3), offset: 1, engine: 'claude' } } });
  assert.equal(restoreCache(c, { origin: O, target: { host: 'box-a', id: 's-2' } }).view, null);
  assert.equal(restoreCache(c, { origin: O, target: { host: 'box-b', id: 's-1' } }).view, null);
  assert.equal(restoreCache(c, { origin: O, target: null }).view, null);
  assert.equal(restoreCache(buildCache(null, { origin: O, view: { kind: 'session', host: 'local', id: 'x', tstate: { turns: [] } } }), { origin: O, target: { host: 'local', id: 'x' } }).view, null);
  assert.equal(restoreCache('junk', { origin: O }).board, null);
  assert.equal(restoreCache({ v: 2, origin: O }, { origin: O }).board, null);
});

test('the manager conversation keeps only confirmed turns, and matches by id whatever host it is on', () => {
  const mturns = [
    { key: 'e1', id: 'e1', role: 'user', text: 'q', local: false }, { key: 'e2', id: 'e2', role: 'assistant', text: 'a', local: false },
    { key: 'local:1', id: null, role: 'user', text: 'sending…', local: true }, { key: 'local:1:reply', id: null, role: 'assistant', text: '', local: true, pending: true },
    { key: 's', id: 's', role: 'assistant', text: 'half', pending: true, streaming: true },
  ];
  const c = buildCache(null, { origin: O, view: { kind: 'manager', host: 'box-a', id: 'manager', turns: mturns } });
  assert.deepEqual(c.view.turns.map((t) => t.text), ['q', 'a']);
  assert.equal(restoreCache(c, { origin: O, target: { host: 'box-b', id: 'manager' } }).view.turns.length, 2);
});

test('a transcript too big for storage is trimmed instead of failing the write', () => {
  const fat = Array.from({ length: 60 }, (_, i) => ({ role: 'assistant', text: 'x'.repeat(20_000), ts: null, tools: [], calls: [], uuid: `f${i}` }));
  const c = buildCache(null, { origin: O, view: { kind: 'session', host: 'local', id: 'x', tstate: { turns: fat, offset: 1, engine: 'claude' } } });
  assert.ok(JSON.stringify(c).length <= 400_000 + 25_000);
  assert.ok(c.view.turns.length >= 10 && c.view.turns.length < 60);
  assert.equal(c.view.turns.at(-1).uuid, 'f59', 'the newest turns are kept');
});
