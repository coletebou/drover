// core/focus.js: the session the owner is looking at, shared between surfaces. In memory only.
import './isolate-cache.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakePeer } from './fake-peer.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-focus-'));
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'box-a\n');
const focus = await import('../core/focus.js');
const api = await import('../core/api.js');
const remote = await import('../core/remote.js');
const events = await import('../core/events.js');
const { META, isMutating } = await import('../core/ops-meta.js');
const NOW = Date.parse('2026-12-16T07:00:00Z');
afterEach(() => { focus._reset(); focus._deps.now = () => Date.now(); remote.stopAll(); });

test('set answers the focus and tells every listener; get returns it', () => {
  focus._deps.now = () => NOW;
  const heard = []; focus.onFocus((f) => heard.push(f));
  assert.deepEqual(focus.ops['focus.get'](), { focus: null });
  const r = focus.ops['focus.set']({ id: 'abc123', host: 'box-a', source: 'web', name: 'Tidy the release notes' });
  const want = { id: 'abc123', host: 'box-a', name: 'Tidy the release notes', source: 'web', at: '2026-12-16T07:00:00.000Z' };
  assert.deepEqual(r, { ok: true, focus: want });
  assert.deepEqual(heard, [want]);
  assert.deepEqual(focus.ops['focus.get'](), { focus: want });
  assert.deepEqual(focus.ops['focus.set']({ id: 'x', source: 'tui' }).focus, { id: 'x', host: 'local', name: null, source: 'tui', at: want.at }, 'no host is this machine, no name is null');
});

test('it is gone after 12 hours', () => {
  focus._deps.now = () => NOW;
  focus.ops['focus.set']({ id: 'abc', source: 'mac' });
  focus._deps.now = () => NOW + 12 * 3600_000 - 1;
  assert.equal(focus.ops['focus.get']().focus.id, 'abc');
  focus._deps.now = () => NOW + 12 * 3600_000 + 1;
  assert.deepEqual(focus.ops['focus.get'](), { focus: null });
});

test('a bad call is refused and changes nothing', () => {
  focus.ops['focus.set']({ id: 'kept', source: 'web' });
  const heard = []; focus.onFocus((f) => heard.push(f));
  for (const bad of [{ source: 'web' }, { id: 'a' }, { id: 'a', source: 'agent' }, { id: 'a\nb', source: 'web' }, { id: 'a', source: 'web', host: 'h'.repeat(201) }, { id: 'a', source: 'web', name: 'x\x1b[2J' }, { id: '  ', source: 'web' }]) {
    assert.throws(() => focus.ops['focus.set'](bad), /must be|too long/, JSON.stringify(bad));
  }
  assert.equal(focus.ops['focus.get']().focus.id, 'kept'); assert.equal(heard.length, 0);
});

test('a listener that throws does not fail the op', () => {
  focus.onFocus(() => { throw new Error('boom'); });
  assert.equal(focus.ops['focus.set']({ id: 'a', source: 'chrome' }).ok, true);
});

test('through the op table: host is an argument (nothing is sent to that host) and nothing is recorded', async () => {
  const peers = fakePeer(remote, () => 'ERR:must not be asked');
  const before = (await events.readAll()).length;
  const r = await api.dispatchRecorded('focus.set', { id: 'abc123', host: 'box-a', source: 'menubar', name: 'one' });
  assert.equal(r.focus.host, 'box-a');
  assert.deepEqual((await api.dispatchRecorded('focus.get', {})).focus, r.focus);
  assert.deepEqual((await api.dispatchRecorded('focus.get', { host: 'box-a' })).focus, r.focus, 'a host on focus.get is ignored: the focus lives in the daemon asked');
  assert.equal(peers.calls.length, 0);
  assert.equal((await events.readAll()).length, before, 'where the owner looks is not work: no truth-file line');
  assert.equal(isMutating('focus.set'), false); assert.ok(META['focus.set'].d.length > 80); assert.deepEqual(META['focus.set'].s.required, ['id', 'source']);
});
