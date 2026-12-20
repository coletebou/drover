// The sidebar: the tree by host or by project with rolled-up states, the attention list in priority order, the rows it
// draws (held by key, scrolled to the cursor, glyphs and never colour alone), the collapsed strip and the phone summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentTree, treeRows, sidebarRows, stripRows, stateSummary, listed, shortAge, ATTENTION } from '../tui/sidebar.js';
import { rowText } from '../tui/screen.js';
import { DoneTracker, stateOf } from '../ui/activity-model.js';

const ago = (s) => new Date(Date.now() - s * 1000).toISOString();
const strip = (id, state, extra = {}) => ({ key: `${extra.host ?? 'local'}|${id}`, id, sessionId: id, name: id, host: 'local', engine: 'claude', kind: 'session', cwd: '/home/demo/code/demo', activity: { state, since: ago(extra.age ?? 60) }, ...extra });
const STRIPS = [
  strip('build', 'needs-you', { age: 30 }), strip('work', 'working', { age: 90 }), strip('idle', 'idle', { age: 600 }),
  strip('err', 'error', { age: 20, cwd: '/home/demo/code/other' }), strip('remote', 'working', { host: 'box-a', age: 5, cwd: '/srv/other' }),
  strip('helper', 'working', { entrypoint: 'sdk-cli', tmux: null }), strip('gone', 'ended'),
];
const HOSTS = [{ name: 'local', up: true }, { name: 'box-a', up: true }, { name: 'box-b', up: false, error: 'ssh timed out' }];

test('the tree by host: this machine first, hosts with no agent kept, states rolled up (needs-you > error > done > working > idle)', () => {
  const t = agentTree(STRIPS, { hosts: HOSTS, hostLabel: (h) => (h === 'local' ? 'fakehost' : h) });
  assert.deepEqual(t.groups.map((g) => g.name), ['fakehost', 'box-a', 'box-b']);
  const local = t.groups[0];
  assert.equal(local.state, 'needs-you', 'the strongest state of its sessions');
  assert.equal(local.needs, 1);
  assert.deepEqual(local.sessions.map((s) => s.title), ['build', 'err', 'idle', 'work'], 'by title: rows do not jump as states change');
  assert.equal(t.groups[1].state, 'working');
  assert.equal(t.groups[2].offline, true); assert.equal(t.groups[2].sessions.length, 0);
  assert.ok(!local.sessions.some((s) => s.title === 'helper' || s.title === 'gone'), 'a program\'s run and an ended agent are left out');
  assert.equal(listed({ entrypoint: 'sdk-cli' }, 'needs-you'), true, 'unless it needs you');
});

test('the attention list: needs you, error, done, working; the longest waiting first; idle is not in it', () => {
  const done = new DoneTracker();
  for (const s of STRIPS) done.observe(s.key, 'working');
  done.observe('local|idle', 'idle');   // went working -> idle while the owner looked elsewhere: done
  const t = agentTree(STRIPS, { state: (s) => done.shown(s.key, stateOf(s)), hosts: HOSTS });
  assert.deepEqual(t.attention.map((a) => [a.title, a.state]), [['build', 'needs-you'], ['err', 'error'], ['idle', 'done'], ['work', 'working'], ['remote', 'working']]);
  assert.deepEqual(ATTENTION, ['needs-you', 'error', 'done', 'working']);
  done.seen('local|idle');
  assert.equal(agentTree(STRIPS, { state: (s) => done.shown(s.key, stateOf(s)) }).attention.some((a) => a.title === 'idle'), false, 'opened: seen, no longer done');
});

test('grouped by project (v): the folder of the working directory, sorted by attention then name', () => {
  const t = agentTree(STRIPS, { group: 'project', hosts: HOSTS });
  assert.deepEqual(t.groups.map((g) => [g.name, g.state]), [['demo', 'needs-you'], ['other', 'error']]);
  assert.deepEqual(t.groups[1].sessions.map((s) => s.title), ['err', 'remote'], 'across hosts');
});

test('the rows: a header with the attention word, groups with glyph and count, sessions with engine and age, then attention', () => {
  const t = agentTree(STRIPS, { hosts: HOSTS, hostLabel: (h) => (h === 'local' ? 'fakehost' : h) });
  const { rows, hits } = sidebarRows(t, { width: 30, height: 20, cursor: 'local|work', focused: true, open: 'local|build', attentionWord: '1 need you' });
  const text = rows.map(rowText);
  assert.match(text[0], /^ drover\s+1 need you$/);
  assert.match(text[1], /^ ▾ ◉ fakehost\s+1$/);
  assert.match(text.find((r) => r.includes('build')), /^▌  ◉ build\s+c 30s$/, 'the open session carries a bar');
  assert.match(text.find((r) => r.includes('box-b')), /offline$/);
  assert.ok(text.some((r) => /^─ attention ─+ host$/.test(r)));
  assert.match(text.find((r) => r.includes('remote') && r.includes('box-a') && !r.includes('c ')), /^ ● remote\s+box-a$/);
  const cur = rows[text.findIndex((r) => r.includes(' work '))];
  assert.equal(cur.bg, 'sel', 'the cursor, when the sidebar has the keys');
  assert.ok(hits.some((h) => h.kind === 'group' && h.key === 'host:local') && hits.some((h) => h.kind === 'attention' && h.key === 'local|build'));
  assert.ok(text.every((r) => r.length <= 30));
  const ascii = sidebarRows(t, { width: 30, height: 20, ascii: true }).rows.map(rowText);
  assert.ok(ascii.some((r) => /^ - ! fakehost/.test(r)), 'ASCII glyphs at a phone width');
});

test('a folded group hides its sessions; a long tree scrolls to keep the cursor in view', () => {
  const t = agentTree(STRIPS, { hosts: HOSTS });
  assert.equal(treeRows(t, new Set(['host:local'])).filter((r) => r.kind === 'session').length, 1);
  const many = Array.from({ length: 40 }, (_, i) => strip(`s${String(i).padStart(2, '0')}`, 'idle'));
  const big = agentTree(many, {});
  const { rows, top } = sidebarRows(big, { width: 30, height: 15, cursor: 'local|s35', focused: true });
  assert.ok(top > 0);
  assert.ok(rows.some((r) => r.bg === 'sel' && rowText(r).includes('s35')), 'the cursor row is drawn');
  assert.match(rowText(rows[1]), /↑ \d+ more/);
  const empty = sidebarRows(agentTree([], {}), { width: 30, height: 10 }).rows.map(rowText).join('\n');
  assert.match(empty, /no agents yet/); assert.match(empty, /nothing needs you/);
});

test('the collapsed strip, the phone summary, short ages', () => {
  const t = agentTree(STRIPS, { hosts: HOSTS });
  const s = stripRows(t, { height: 10 });
  assert.equal(rowText(s.rows[0]), ' »');
  assert.equal(rowText(s.rows[1]), ' ◉');
  assert.equal(stateSummary(t).text, '1 need you · 1 error · 2 working');
  assert.equal(stateSummary(t, { ascii: true }).text, '1 need you - 1 error - 2 working');
  assert.equal(shortAge(ago(45)), '45s'); assert.equal(shortAge(ago(3 * 3600)), '3h');
});

test('herdr status lines: under an agent that works, needs you or failed, what it does now (dim), keyed to the agent', () => {
  const strips = [
    strip('build', 'needs-you', { activity: { state: 'needs-you', since: ago(30), request: { id: 'rq', kind: 'approval', tool: 'Bash', summary: 'npm test' } } }),
    strip('work', 'working', { activity: { state: 'working', since: ago(90), tool: { name: 'Bash', summary: 'npm run lint' } } }),
    strip('idle', 'idle'),
  ];
  const t = agentTree(strips, { hosts: [{ name: 'local', up: true }] });
  const off = sidebarRows(t, { width: 30, height: 20 });
  const on = sidebarRows(t, { width: 30, height: 20, status: true });
  assert.equal(on.rows.length, off.rows.length, 'the same height: the tree takes the lines from its blank space');
  const text = on.rows.map(rowText);
  const at = (id) => text.findIndex((r) => r.includes(` ${id}`));
  assert.match(text[at('build') + 1], /Bash/, 'the request under the agent that waits');
  assert.match(text[at('work') + 1], /^\s+Bash npm run lint/, 'the tool under the agent that works (its age is on its row)');
  assert.notEqual(on.hits.find((h) => h.y === at('idle') + 1)?.key, 'local|idle', 'nothing under an idle agent');
  const hit = on.hits.find((h) => h.y === at('build') + 1);
  assert.deepEqual([hit.kind, hit.key], ['session', 'local|build'], 'a click on the status line is a click on its agent');
  // The cursor's status line stays in view when the tree scrolls.
  const many = Array.from({ length: 30 }, (_, i) => strip(`w${String(i).padStart(2, '0')}`, 'working', { activity: { state: 'working', since: ago(10), tool: { name: 'Read', summary: `f${i}.js` } } }));
  const tt = agentTree(many, {});
  const last = tt.groups[0].sessions.at(-1).key;
  const r = sidebarRows(tt, { width: 30, height: 20, status: true, cursor: last, focused: true });
  const y = r.hits.filter((h) => h.key === last).map((h) => h.y);
  assert.equal(y.length, 2, 'its row and its status line are both on screen');
});
