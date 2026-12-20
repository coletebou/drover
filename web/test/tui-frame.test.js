// The one-session frame's pure parts: where the regions go at each width, rows put side by side with their own
// backgrounds, a box spliced over a row, and the details panel's sections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, regionAt, compose, sliceRow, spliceRow, fitRow, SIDEBAR } from '../tui/frame.js';
import { detailsOf, detailSections, detailsRows, resumeCommand } from '../tui/views/details.js';
import { rowText, rowWidth } from '../tui/screen.js';

test('layout: phone at 64 columns or fewer, a sidebar from 65, a details panel from 120; the mode bar has its own row', () => {
  const phone = layout(50, 30);
  assert.equal(phone.phone, true); assert.equal(phone.sidebar, null); assert.deepEqual(phone.main, { x: 0, w: 50 }); assert.equal(phone.body, 29);
  assert.equal(layout(64, 30).phone, true);
  const mid = layout(100, 30);
  assert.equal(mid.phone, false); assert.deepEqual(mid.sidebar, { x: 0, w: SIDEBAR.def }); assert.deepEqual(mid.main, { x: 31, w: 69 }); assert.equal(mid.details, null);
  const wide = layout(160, 45);
  assert.deepEqual(wide.details, { x: 120, w: 40 }); assert.deepEqual(wide.main, { x: 31, w: 88 }); assert.deepEqual(wide.rules, [30, 119]);
  assert.equal(layout(160, 45, { details: false }).details, null, 'the owner hid it');
  assert.equal(layout(120, 40).details.w, 36, 'at 120: 36 columns');
  assert.equal(layout(200, 50).details.w, 42, 'never wider than 42');
  assert.equal(layout(100, 30, { sidebar: 80 }).sidebar.w, 44, 'the sidebar is 44 at most');
  assert.equal(layout(100, 30, { sidebar: 5 }).sidebar.w, 22, 'and 22 at least');
  assert.equal(layout(100, 30, { collapsed: true }).sidebar.w, 3, 'collapsed: a strip of glyphs');
  const tight = layout(70, 20, { sidebar: 44 });
  assert.ok(tight.main.w >= 30, 'the main pane keeps a readable line');
  assert.equal(regionAt(wide, 0), 'sidebar'); assert.equal(regionAt(wide, 30), 'rule:0'); assert.equal(regionAt(wide, 31), 'main'); assert.equal(regionAt(wide, 119), 'rule:1'); assert.equal(regionAt(wide, 130), 'details');
});

test('compose: regions side by side, each cut and padded to its width with its own background', () => {
  const rows = compose([{ rows: [[['left side that is too long', 'bold']]], w: 8 }, { rule: true }, { rows: [{ segs: [['main', null]], bg: 'sel' }], w: 10 }], 2);
  assert.equal(rows.length, 2);
  assert.equal(rowText(rows[0]), 'left si…│main      ');
  assert.equal(rowWidth(rows[0]), 19);
  const main = rows[0].slice(2);
  assert.ok(main.every(([, , bg]) => bg === 'sel'), 'the selection colours the main pane only');
  assert.ok(rows[0].slice(0, 1).every(([, , bg]) => bg == null), 'not the sidebar');
  assert.equal(rowText(rows[1]), `${' '.repeat(8)}│${' '.repeat(10)}`, 'a missing row is blank');
});

test('slice and splice: a box over a row keeps what is left and right of it; a wide character cut in half is a space', () => {
  const row = [['abc', 'bold'], ['漢字', null], ['xyz', 'dim']];
  assert.equal(rowText(sliceRow(row, 1, 5)), 'bc漢');
  assert.equal(rowText(sliceRow(row, 4, 7)), ' 字', 'half of 漢 becomes a space');
  const out = spliceRow(row, 2, [['[box]', 'accent']], 5, 10);
  assert.equal(rowText(out), 'ab[box]xyz');
  assert.equal(rowWidth(out), 10);
  assert.equal(rowText(fitRow({ segs: [['hi']], bg: 'bar' }, 4)), 'hi  ');
  assert.equal(fitRow({ segs: [['hi']], bg: 'bar' }, 4).at(-1)[2], 'bar', 'the padding keeps the row background');
});

test('details: the session, its activity (where it was learned), the request, the resume command; sections fold', () => {
  const strip = { key: 'local|s1', id: 's1', sessionId: 's1', name: 'demo-build', host: 'local', engine: 'claude', cwd: '/home/demo/code/demo', tmux: 'work:@1.%3',
    activity: { state: 'needs-you', since: new Date(Date.now() - 65_000).toISOString(), source: 'hook', hooks: true, request: { id: 'rq1', kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'npm test' } } };
  const d = detailsOf({ strip, session: { model: 'opus', pid: 4242, gitBranch: 'feat/x' }, frontHost: 'fakehost' });
  assert.equal(d.title, 'demo-build'); assert.equal(d.host, 'fakehost'); assert.equal(d.tmux, 'work:@1'); assert.equal(d.pane, '%3'); assert.equal(d.branch, 'feat/x');
  assert.equal(d.resume, 'cd ~/code/demo && claude --resume s1');
  const secs = detailSections(d);
  assert.deepEqual(secs.map((x) => x.id), ['session', 'activity', 'request', 'resume']);
  const act = Object.fromEntries(secs[1].rows.map(([k, v]) => [k, v]));
  assert.equal(act.state, 'needs you'); assert.equal(act.source, 'hook'); assert.match(act.since, /^1m 0\ds ago$/);
  const { rows, hits } = detailsRows(d, 40, { folded: new Set(['session']) });
  const text = rows.map(rowText).join('\n');
  assert.match(text, /▶ Session/); assert.ok(!/model/.test(text), 'a folded section shows its heading only');
  assert.match(text, /▼ Activity/); assert.match(text, /source\s+hook/);
  assert.match(text, /claude --resume s1/);
  assert.deepEqual(hits.map((h) => h.section), ['session', 'activity', 'request', 'resume']);
  assert.equal(resumeCommand({ engine: 'codex', threadId: 't9' }), 'codex resume t9');
  const empty = detailsRows(null, 30).rows.map(rowText).join(' ');
  assert.match(empty, /Nothing picked: j\/k\s+in\s+the\s+sidebar/, 'an empty panel says what to do');
  const old = detailSections(detailsOf({ strip: { id: 'x', lane: 'work', host: 'local' } }))[1].rows;
  assert.deepEqual(old.find(([k]) => k === 'source'), ['source', 'lanes (older daemon)'], 'a row without activity: an older daemon');
});
