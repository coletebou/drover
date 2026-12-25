// One path for "this machine's board changed" (core/api.js localBoardChanged, from the daemon's watch and from a bot's
// session): the two warm reads behind the board row are renewed, at most one load running and one waiting each, and
// the row is built from what they read instead of loading the same ops a second time. Stand-in loaders on the two
// warm keys; a temp cache, state and dotfiles, so nothing here reads this machine's sessions or tmux.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-board-refresh-'));
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), '');

const api = await import('../core/api.js');
const { cache, notifier, localBoardChanged, boardReadKey, BOARD_READS } = api;
const rowKey = cache.keyFor('fleet.host', {}, { host: 'local' });

async function until(check, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = check(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); }
  return check();
}

/** Stand-in warm loaders on the two board reads; each load can be held until the test lets it go. */
function standIns({ hold = false } = {}) {
  const s = { sessions: 0, windows: 0, gates: [], offs: [] };
  const loader = (which) => () => {
    const k = ++s[which];
    const value = which === 'sessions' ? { sessions: [{ id: `s-${k}`, engine: 'claude', live: true }] } : [{ id: `w-${k}` }];
    if (!hold) return Promise.resolve(value);
    return new Promise((r) => s.gates.push({ which, k, go: () => r(value) }));
  };
  for (const which of ['sessions', 'windows']) s.offs.push(cache.warm(boardReadKey(which), loader(which), { every: 3600_000, persist: false }));
  s.release = (which, k) => { const g = s.gates.find((x) => x.which === which && x.k === k); assert.ok(g, `load ${which} #${k} is waiting`); g.go(); };
  return s;
}

describe('localBoardChanged', () => {
  before(() => { notifier.daemon = true; });
  after(() => { notifier.daemon = false; cache.stopWarmers(); });

  test('the board reads are the ones the row uses: BOARD_READS names them once', () => {
    assert.equal(boardReadKey('sessions'), cache.keyFor('sessions.list', { includeRecent: false, compact: true }));
    assert.equal(boardReadKey('windows'), cache.keyFor('tmux.windows', { classify: true }));
    assert.deepEqual(Object.keys(BOARD_READS).sort(), ['sessions', 'windows']);
  });

  test('a change renews each warm read once and builds the row from them; their values stay served meanwhile', async () => {
    const s = standIns();
    try {
      await until(() => cache.peek(boardReadKey('sessions')) && cache.peek(boardReadKey('windows')));
      assert.deepEqual([s.sessions, s.windows], [1, 1], 'the first ticks');
      const p = localBoardChanged({ also: ['agents.', 'tmux.'] });
      assert.ok(cache.peek(boardReadKey('windows')), 'the warm windows read is not dropped: it is being renewed');
      assert.ok(cache.peek(boardReadKey('sessions')), 'nor the sessions read');
      await p;
      assert.deepEqual([s.sessions, s.windows], [2, 2], 'one more load of each, none for the row itself');
      const row = cache.peek(rowKey)?.value;
      assert.equal(row?.ok, true);
      assert.deepEqual(row.windows, [{ id: 'w-2' }], 'the row holds what the renewed read read');
      assert.deepEqual(row.sessions.map((x) => x.id), ['s-2']);
    } finally { for (const off of s.offs) off(); cache.stopWarmers(); }
  });

  test('a burst of changes while the reads run costs one more read each, and the row ends on the newest', async () => {
    const s = standIns({ hold: true });
    try {
      await until(() => s.gates.length === 2);
      s.release('sessions', 1); s.release('windows', 1);
      await until(() => cache.peek(boardReadKey('sessions'))?.value?.sessions?.[0]?.id === 's-1' && cache.peek(boardReadKey('windows'))?.value?.[0]?.id === 'w-1');
      const first = localBoardChanged();
      await until(() => s.gates.length === 4);
      const burst = [1, 2, 3, 4].map(() => localBoardChanged());
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([s.sessions, s.windows], [2, 2], 'four changes while the renewed reads run: nothing more yet');
      s.release('sessions', 2); s.release('windows', 2);
      await first;
      await until(() => s.gates.length === 6);
      assert.deepEqual([s.sessions, s.windows], [3, 3], 'one more read each for the whole burst');
      s.release('sessions', 3); s.release('windows', 3);
      await Promise.all(burst);
      const row = cache.peek(rowKey)?.value;
      assert.deepEqual(row?.windows, [{ id: 'w-3' }], 'the row was built again from the newest reads');
      assert.deepEqual([s.sessions, s.windows], [3, 3]);
    } finally { for (const off of s.offs) off(); cache.stopWarmers(); }
  });

  test('outside the daemon nothing is read: the cached reads go and the answer is null', async () => {
    notifier.daemon = false;
    try {
      await cache.get(boardReadKey('sessions'), async () => ({ sessions: [] }), { persist: false });
      assert.equal(await localBoardChanged(), null);
      assert.equal(cache.peek(boardReadKey('sessions')), null, 'a cached read (not warm here) is dropped as before');
    } finally { notifier.daemon = true; }
  });
});
