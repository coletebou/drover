// Activity on the session ops (docs/specs/2026-12-20-one-session.md): sessions.list and sessions.get say what the board
// says. A dialog only the screen shows (no hook; a registry that still says idle) is needs-you on the rows too, read
// from the board's own window read, never from a new capture per row. Synthetic registry, no tmux.
import './isolate-cache.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-activity-ops-'));
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_EVENTS = path.join(tmp, 'state', 'events.jsonl');
process.env.CODEX_HOME = path.join(tmp, 'codex');
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
const api = await import('../core/api.js');

const SID = 'c0ffee00-1111-4222-8333-444455556666';
await writeFile(path.join(tmp, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, cwd: tmp, name: 'screen-only', status: 'idle', kind: 'interactive', startedAt: Date.now(), updatedAt: Date.now(), statusUpdatedAt: Date.now(), tmux: 'agents:@4.%9' }));
const rowOf = async () => (await api.local['sessions.list']({ includeRecent: false })).sessions.find((s) => s.sessionId === SID);

test('with no board read, the rows say what the registry says', async () => {
  api.cache.invalidate('tmux.windows');
  assert.deepEqual([(await rowOf()).activity.state, (await rowOf()).activity.source], ['idle', 'registry']);
});

test('a dialog the board read off the screen is needs-you on sessions.list and sessions.get, from the screen', async () => {
  const windows = [{ target: 'agents:4', session: 'agents', windowId: '@4', agent: { engine: 'claude', sessionId: SID, pane: 'agents:@4.%9' }, screen: { state: 'dialog' }, dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes' }] } }];
  await api.cache.get(api.cache.keyFor('tmux.windows', { classify: true }), async () => windows, { fresh: true });
  const row = await rowOf();
  assert.deepEqual([row.activity.state, row.activity.source], ['needs-you', 'screen']);
  const one = await api.local['sessions.get']({ id: SID });
  assert.deepEqual([one.activity.state, one.activity.source], ['needs-you', 'screen']);
});

test('a held peer message counts as well; a busy screen does not change a working row', async () => {
  await api.cache.get(api.cache.keyFor('tmux.windows', { classify: true }), async () => [{ target: 'agents:4', agent: { engine: 'claude', sessionId: SID }, screen: { state: 'idle' }, held: true }], { fresh: true });
  assert.equal((await rowOf()).activity.state, 'needs-you');
  await api.cache.get(api.cache.keyFor('tmux.windows', { classify: true }), async () => [{ target: 'agents:4', agent: { engine: 'claude', sessionId: SID }, screen: { state: 'busy' } }], { fresh: true });
  assert.equal((await rowOf()).activity.state, 'idle', 'only a dialog or a held message lifts the state');
});
