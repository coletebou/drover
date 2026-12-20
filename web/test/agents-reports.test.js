// What agents report about themselves (core/agent-reports.js), the hook script that files a report for Claude Code
// (integrations/claude-code/drover-hooks/hooks/report.sh), and the seen marks behind "done".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, utimes, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-reports-'));
process.env.DROVER_STATE = path.join(tmp, 'state');
const r = await import('../core/agent-reports.js');
const HOOK = fileURLToPath(new URL('../../integrations/claude-code/drover-hooks/hooks/report.sh', import.meta.url));
const SID = '11111111-2222-4333-8444-555555555555';
const dir = r.reportsDir();
const hook = (event, input, env = {}) => spawnSync('sh', [HOOK, event], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp, DROVER_STATE: process.env.DROVER_STATE, DROVER_HOOKS_TMUX: '0', ...env } });
const one = async (sid = SID) => (await r.readReports()).bySession.get(sid) ?? null;

test('the hook files one small report per session, replaced on every event, and never fails the turn', async () => {
  const base = { session_id: SID, transcript_path: '/home/me/.claude/projects/x/y.jsonl', cwd: '/home/me/code/app', permission_mode: 'default' };
  let p = hook('prompt', { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'deploy "it" to prod' });
  assert.deepEqual([p.status, p.stdout, p.stderr], [0, '', '']);
  assert.deepEqual(await one().then((x) => [x.state, x.event, x.agent, x.source]), ['working', 'prompt', 'claude', 'hook']);
  // A permission request names the tool and nothing else: not the command, not a path.
  p = hook('permission', { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'curl -H "Authorization: Bearer sk-live-abc" https://example.test', session_id: 'nested' } });
  assert.equal(p.status, 0);
  const raw = await readFile(path.join(dir, `${SID}.json`), 'utf8');
  assert.deepEqual(await one().then((x) => [x.state, x.event, x.message]), ['blocked', 'permission', 'Bash']);
  assert.doesNotMatch(raw, /sk-live|curl|example\.test|nested|home/);
  assert.equal((await stat(path.join(dir, `${SID}.json`))).mode & 0o077, 0, 'only its owner reads it');
  // Notifications: a permission prompt blocks; waiting for a prompt is idle, not a question; any other is ignored.
  hook('notify', { ...base, hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  assert.deepEqual(await one().then((x) => [x.state, x.event]), ['idle', 'idle']);
  hook('notify', { ...base, hook_event_name: 'Notification', notification_type: 'auth_success' });
  assert.equal((await one()).event, 'idle', 'unchanged');
  hook('notify', { ...base, hook_event_name: 'Notification', notification_type: 'permission_prompt' });
  assert.deepEqual(await one().then((x) => [x.state, x.event]), ['blocked', 'permission']);
  hook('ask', { ...base, hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [] } });
  assert.deepEqual(await one().then((x) => [x.state, x.event, x.message]), ['blocked', 'ask', 'AskUserQuestion']);
  hook('failed', { ...base, hook_event_name: 'StopFailure' });
  assert.equal((await one()).state, 'error');
  hook('stop', { ...base, hook_event_name: 'Stop', last_assistant_message: 'All done.' });
  assert.deepEqual(await one().then((x) => [x.state, x.event]), ['idle', 'stop']);
  assert.deepEqual((await readdir(dir)).filter((n) => !n.startsWith('.')), [`${SID}.json`], 'one file, no leftovers');
  // The session ends: its report goes.
  hook('end', { ...base, hook_event_name: 'SessionEnd' });
  assert.equal(await one(), null);
});

test('the hook takes nothing it cannot trust: a session id that is not one, input that is not JSON, an unknown event', async () => {
  assert.equal(hook('stop', { session_id: '../../etc/passwd' }).status, 0);
  assert.equal(hook('stop', 'this is not json').status, 0);
  assert.equal(hook('wat', { session_id: SID }).status, 0);
  assert.equal(hook('stop', { session_id: SID }, { DROVER_HOOKS: '0' }).status, 0);
  assert.deepEqual((await readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json')), []);
  // No session id but a tmux pane: filed under the pane, for an agent whose hook passes none.
  assert.equal(hook('prompt', 'not json', { TMUX_PANE: '%7' }).status, 0);
  const got = await r.readReports();
  assert.deepEqual([got.byPane.get('%7').state, got.bySession.size], ['working', 0]);
  assert.equal(r.reportFor(got, { sessionId: 'someone-else', pane: '%7' }).state, 'working');
  await r.releaseReport({ pane: '%7' });
});

test('writeReport and readReports: validated, remembered until the file changes, aged out', async () => {
  await assert.rejects(r.writeReport({ session: SID, state: 'sleeping' }), /state must be one of/);
  await assert.rejects(r.writeReport({ state: 'idle' }), /name the agent/);
  await assert.rejects(r.writeReport({ session: '../x', state: 'idle' }), /session must be an id/);
  await assert.rejects(r.writeReport({ pane: 'work:3', state: 'idle' }), /pane must be/);
  const w = await r.writeReport({ session: SID, pane: '%12', state: 'blocked', event: 'permission', message: '  Bash:\n rm  -rf   target/ ', agent: 'codex' });
  assert.deepEqual([w.report.state, w.report.message, w.report.pane, w.report.agent], ['blocked', 'Bash: rm -rf target/', '%12', 'codex']);
  const a = await r.readReports(), b = await r.readReports();
  assert.equal(a.bySession.get(SID), b.bySession.get(SID), 'the same object: not read again');
  assert.equal(a.byPane.get('%12').session, SID);
  // A report whose own time runs ahead of the clock is held to when its file was written.
  await writeFile(path.join(dir, 'ahead.json'), JSON.stringify({ v: 1, session: 'ahead', state: 'working', at: Date.now() + 86_400_000 }));
  assert.ok((await r.readReports()).bySession.get('ahead').at <= Date.now() + 2000);
  // Anything that is not a report is left out; a week-old one is removed.
  await writeFile(path.join(dir, 'junk.json'), '{"state":"blocked"');
  await writeFile(path.join(dir, 'old.json'), JSON.stringify({ v: 1, session: 'old', state: 'working', at: 1 }));
  const longAgo = new Date(Date.now() - r.REPORT_MAX_AGE_MS - 60_000);
  await utimes(path.join(dir, 'old.json'), longAgo, longAgo);
  const got = await r.readReports();
  assert.deepEqual([...got.bySession.keys()].sort(), [SID, 'ahead']);
  assert.equal((await readdir(dir)).includes('old.json'), false);
  assert.equal(r.parseReport('{"v":1,"session":"s","state":"idle","at":1766200000}').at, 1766200000000, 'seconds or milliseconds');
  assert.equal((await r.releaseReport({ session: SID })).removed, 1);
});

test('seen: the first run counts everything before it as seen; marks move forward and are kept', async () => {
  r._reset();
  const t0 = Date.now();
  const first = await r.readSeen();
  assert.ok(first.get('*') >= t0 - 1000, 'a baseline, so every idle session there already was is not "done"');
  assert.equal(await r.markSeen(['a', 'b', '*', '', 7]), 2);
  assert.equal(await r.markSeen(['a'], { now: Date.now() + 5000, minGapMs: 30_000 }), 0, 'marked a moment ago: left alone');
  assert.equal(await r.markSeen(['a'], { now: Date.now() + 60_000, minGapMs: 30_000 }), 1);
  r._reset();   // another process: reads what was written
  const again = await r.readSeen();
  assert.deepEqual([again.has('a'), again.has('b'), again.get('*') === first.get('*')], [true, true, true]);
});
