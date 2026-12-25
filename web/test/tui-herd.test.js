// The agent frame (Agents › Herd, where `drover tui` lands): the pure sidebar model (glyphs, the one state of a strip,
// ATTENTION and GROUPS, filters, the cursor kept through re-sorts, rows exactly as wide as asked with wide names), the
// layout at a width, the inline ask, explain as lines, the go-to ranking; the one send helper (agents.* first, the old
// ops on an older daemon, the receipt words); the jump plan; then the view in a stub app (modes and their badge, a
// dialog answered with its hash, a refused send turning into the ask with the text kept, the queued message, x, the
// phone layout, the mouse, the go-to picker) and the real `drover tui` in a private tmux against the fake daemon.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { glyphSet, agentStateOf, summarySegs, sidebarRows, sidebarRow, keepCursor, moveCursor, herdLayout, paneTabs, defaultTab, askOf, explainLines, gotoMatches, groupsOf, attentionOf, filterAgents, nextGrouping, showWhy, needYou, finishKey, countsText, countsSegs, nowLine, resumeCommand } from '../tui/herd-model.js';
import { paneKey, literalKeys } from '../tui/live-term.js';
import { TABLES } from '../tui/views/tables.js';
import { receiptOf, sendToAgent, answerAgent, keysToAgent, readScreen, markSeen, attachInfo, legacyChannels, agentIdOf, seeFinish } from '../tui/agent-send.js';
import { jumpPlan, popupClient } from '../tui/jump.js';
import { score } from '../tui/views/overlays.js';
import { GotoPicker } from '../tui/views/goto.js';
import { App } from '../tui/app.js';
import { OpError } from '../tui/client.js';
import { rowText, rowWidth } from '../tui/screen.js';
import { strWidth } from '../tui/width.js';
import { startFakeDaemon, HASH, REQUEST } from '../tui/test-support/fake-daemon.js';
import { hasTmux, scratch, testEnv, server, waitFor } from '../tui/test-support/tmux-harness.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drover');
const ago = (s) => new Date(Date.now() - s * 1000).toISOString();
const key = (id) => ({ name: id, id, ch: id.length === 1 ? id : undefined, ctrl: id.startsWith('C-'), alt: false, shift: false });
const text = (rows) => rows.map((r) => rowText(r)).join('\n');

// A synthetic fleet: a blocked dialog, a failed run, an unseen done turn, working and idle agents on two hosts, a window
// with no transcript, a manager strip that must not be listed as an agent.
const BUILD = { key: 'local|s-build', id: 's-build', name: 'demo-build', host: 'local', engine: 'claude', lane: 'wait', state: 'blocked', stateSource: 'screen', stateWhy: 'a permission dialog is on its screen', channels: ['inbox', 'pane'], project: 'demo', kind: 'session', tmux: 'work:1', since: ago(90), answer: 'keys', hash: HASH, keys: ['1', '2', '3', 'Enter', 'Escape'], ask: { label: 'needs a decision', text: 'Do you want to proceed?' }, dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'Yes, always' }, { n: 3, label: 'No' }] } };
const FAIL = { key: 'box-a|s-fail', id: 's-fail', name: 'nightly', host: 'box-a', engine: 'headless', lane: 'idle', status: 'failed', kind: 'session', project: 'ops', since: ago(400) };
const DONE = { key: 'local|s-done', id: 's-done', name: 'api-migrate', host: 'local', engine: 'claude', lane: 'idle', state: 'done', channels: ['inbox', 'pane'], project: 'api', kind: 'session', tmux: 'api:1', since: ago(300) };
const WORK = { key: 'local|s-work', id: 's-work', name: 'demo-work', host: 'local', engine: 'claude', lane: 'work', state: 'working', stateSource: 'engine', channels: ['inbox', 'pane'], project: 'demo', kind: 'session', tmux: 'work:2', since: ago(40) };
const FAR = { key: 'box-a|s-far', id: 's-far', name: 'web-lint', host: 'box-a', engine: 'codex', lane: 'idle', state: 'idle', channels: ['inbox'], project: 'web', kind: 'session', since: ago(3600) };
const WIN = { key: 'box-a|web:3', id: 'web:3', name: 'shell-tail', host: 'box-a', engine: 'shell', lane: 'idle', state: 'idle', channels: ['pane'], project: 'web', kind: 'window', tmux: 'web:3', since: ago(7200) };
const MGR = { key: 'local|manager', id: 'manager', name: 'manager', host: 'local', engine: 'openclaw', lane: 'idle', state: 'idle', kind: 'session' };
const FLEET = [BUILD, WORK, FAIL, DONE, FAR, WIN, MGR];

// ------------------------------------------------------------ the model
test('glyphs: Unicode unless the locale is not UTF-8; DROVER_ASCII forces either way', () => {
  assert.equal(glyphSet({ LANG: 'en_US.UTF-8' }), 'unicode');
  assert.equal(glyphSet({}), 'unicode', 'no locale says nothing');
  assert.equal(glyphSet({ LANG: 'C' }), 'ascii');
  assert.equal(glyphSet({ LC_ALL: 'en_US.ISO-8859-1', LANG: 'en_US.UTF-8' }), 'ascii', 'LC_ALL wins');
  assert.equal(glyphSet({ LANG: 'en_US.UTF-8', DROVER_ASCII: '1' }), 'ascii');
  assert.equal(glyphSet({ LANG: 'C', DROVER_ASCII: '0' }), 'unicode');
});

test('one state per strip: its own, else what an older board\'s lane and run status meant', () => {
  assert.equal(agentStateOf(DONE), 'done');
  assert.equal(agentStateOf(FAIL), 'error', 'a failed background run');
  assert.equal(agentStateOf({ lane: 'idle', status: 'dead' }), 'ended');
  assert.equal(agentStateOf({ lane: 'wait' }), 'blocked');
  assert.equal(agentStateOf({ lane: 'work' }), 'working');
  assert.equal(agentStateOf({}), 'unknown');
  const sum = (set) => summarySegs(FLEET.filter((s) => s !== MGR), { set }).map(([t]) => t).join('');
  assert.equal(sum('unicode'), '◉1 ✗1 ✓1 ●1 ○2', 'most urgent first, glyph and count');
  assert.equal(sum('ascii'), '!1 x1 v1 *1 o2');
});

test('the sidebar: the manager pinned first, ATTENTION most urgent first, GROUPS by project with their rolled-up state', () => {
  const rows = sidebarRows(FLEET, { manager: { up: true, host: 'local' } });
  assert.deepEqual(rows.map((r) => r.id), [
    'manager', 'blank:att', 'h:att', 'att:local|s-build', 'att:box-a|s-fail', 'att:local|s-done',
    'blank:groups', 'h:groups', 'g:project:demo', 'grp:local|s-build', 'grp:local|s-work', 'g:project:ops', 'grp:box-a|s-fail',
    'g:project:api', 'grp:local|s-done', 'g:project:web', 'grp:box-a|s-far', 'grp:box-a|web:3',
  ]);
  assert.equal(rows[0].status, 'up');
  assert.equal(rows.find((r) => r.id === 'g:project:demo').state, 'blocked', 'a group takes its most urgent agent\'s state');
  assert.deepEqual(rows.find((r) => r.id === 'g:project:web').counts.idle, 2);
  assert.ok(!rows.some((r) => r.strip?.engine === 'openclaw'), 'the manager is its own row, never a listed agent');
  assert.equal(sidebarRows(FLEET, { manager: { up: false, reachable: false } })[0].status, 'unreachable');
  // By host, by tmux session; a folded group hides its agents; a filter opens every group.
  assert.deepEqual(groupsOf(FLEET.filter((s) => s !== MGR), 'host').map((g) => g.id), ['local', 'box-a']);
  assert.deepEqual(groupsOf([BUILD, WORK, FAR], 'session').map((g) => g.id), ['work', 'no terminal']);
  assert.equal(nextGrouping('project'), 'host'); assert.equal(nextGrouping('session'), 'project');
  const shut = sidebarRows(FLEET, { collapsed: new Set(['project:web']) });
  assert.ok(shut.find((r) => r.id === 'g:project:web').collapsed);
  assert.ok(!shut.some((r) => r.id === 'grp:box-a|s-far'));
  const found = sidebarRows(FLEET, { collapsed: new Set(['project:web']), query: 'lint' });
  assert.deepEqual(found.filter((r) => r.kind === 'agent').map((r) => r.key), ['box-a|s-far'], 'words filter, and open what they found');
  assert.deepEqual(filterAgents(FLEET, { states: new Set(['working', 'done']) }).map((s) => s.id), ['s-work', 's-done']);
  assert.deepEqual(attentionOf(FLEET).map((s) => s.id), ['s-build', 's-fail', 's-done']);
  assert.equal(sidebarRows([], {}).find((r) => r.kind === 'note').text, 'no agents yet');
});

test('the cursor stays on its agent when the board re-sorts, falls back to its group or place, and moves over selectable rows only', () => {
  const rows = sidebarRows(FLEET, {});
  assert.equal(keepCursor(rows, 'grp:local|s-work'), 'grp:local|s-work');
  // demo-build answered: it leaves ATTENTION; the cursor that was on its attention row goes to its group row.
  const after = sidebarRows([{ ...BUILD, state: 'working', lane: 'work' }, ...FLEET.slice(1)], {});
  assert.equal(keepCursor(after, 'att:local|s-build', { key: 'local|s-build' }), 'grp:local|s-build');
  assert.equal(keepCursor(sidebarRows(FLEET, { collapsed: new Set(['project:web']) }), 'grp:box-a|s-far', { key: 'box-a|s-far', gid: 'project:web' }), 'g:project:web', 'folded away: its group');
  assert.equal(moveCursor(rows, 'manager', 1), 'att:local|s-build', 'blank rows and headings are skipped');
  assert.equal(moveCursor(rows, 'manager', -1), 'manager', 'clamped at the top');
  assert.equal(moveCursor(rows, 'grp:box-a|web:3', 5), 'grp:box-a|web:3');
});

test('a sidebar row is exactly as wide as asked, wide names included; the name wins over the hint; blocked shows its age', () => {
  const now = Date.now();
  const wide = { ...WORK, key: 'local|w', name: '漢字のエージェント名前👍🏽', since: ago(10) };
  for (const w of [18, 22, 26, 30, 64]) {
    for (const r of sidebarRows([BUILD, wide, FAIL, DONE, FAR], { manager: { up: true } })) {
      const row = sidebarRow(r, w, { now, hostLabel: (h) => (h === 'local' ? 'devbox' : h), cursor: r.id === 'grp:local|w' });
      if (r.kind === 'blank') continue;
      assert.equal(rowWidth(row), w, `${w}: ${rowText(row)}`);
    }
  }
  const b = rowText(sidebarRow({ id: 'x', kind: 'agent', key: BUILD.key, strip: BUILD, state: 'blocked', indent: 1 }, 30, { now }));
  assert.match(b, /^ {2}◉ demo-build\s+1m$/, 'blocked: how long it has waited');
  const idle = rowText(sidebarRow({ id: 'y', kind: 'agent', key: FAR.key, strip: FAR, state: 'idle', indent: 2 }, 30, { now }));
  assert.match(idle, /○ web-lint\s+box-a$/, 'grouped by project: the host');
  const narrow = rowText(sidebarRow({ id: 'z', kind: 'agent', key: FAR.key, strip: { ...FAR, name: 'a-very-long-agent-name' }, state: 'idle', indent: 2 }, 22, { now }));
  assert.match(narrow, /a-very-long-agen…$/, 'the hint gives way before the name'); assert.ok(!narrow.includes('box-a'));
  const ascii = rowText(sidebarRow({ id: 'y', kind: 'agent', key: FAR.key, strip: FAR, state: 'idle', indent: 2 }, 30, { now, set: 'ascii' }));
  assert.match(ascii, /^ {3}o web-lint/);
  const cur = sidebarRow({ id: 'y', kind: 'agent', key: FAR.key, strip: FAR, state: 'idle', indent: 2 }, 30, { now, cursor: true });
  assert.equal(cur.bg, 'sel'); assert.equal(cur.segs[0][0], '▌');
});

test('the layout: a phone (64 columns or fewer) shows one thing; wider, the sidebar narrows with the screen', () => {
  assert.deepEqual(herdLayout(60), { phone: true, sideW: 60, mainW: 60 });
  assert.deepEqual(herdLayout(64).phone, true);
  assert.deepEqual(herdLayout(80), { phone: false, sideW: 22, mainW: 57 });
  assert.deepEqual(herdLayout(100), { phone: false, sideW: 26, mainW: 73 });
  assert.deepEqual(herdLayout(120), { phone: false, sideW: 30, mainW: 89 });
});

test('the pane: chat when there is a transcript, term when there is a terminal, info always; the ask of a blocked agent', () => {
  assert.deepEqual(paneTabs(BUILD), ['chat', 'term', 'info']);
  assert.deepEqual(paneTabs(FAR), ['chat', 'info'], 'no terminal: no term tab');
  assert.deepEqual(paneTabs(WIN), ['term', 'info'], 'no transcript');
  assert.equal(defaultTab(WIN), 'term', 'no transcript: it opens on its terminal');
  assert.equal(defaultTab(BUILD), 'chat');
  const ask = askOf(BUILD);
  assert.equal(ask.question, 'Do you want to proceed?');
  assert.deepEqual(ask.keys.map((k) => k.key), ['1', '2', '3', 'Enter', 'Escape']);
  assert.equal(askOf(WORK), null);
  assert.equal(askOf({ ...BUILD, answer: 'reply' }), null, 'a question answered in words is not a keys ask');
  assert.equal(showWhy(BUILD), true); assert.equal(showWhy(WORK), false, 'plain working from its engine needs no why');
});

test('explain as lines a person reads', () => {
  const lines = explainLines({
    decided: { state: 'blocked', by: 'screen', why: 'a permission dialog is open', verified: true },
    evidence: { engine: { status: 'idle', since: ago(60) }, report: null, transcript: { writtenAgoS: 12, openTool: 'Bash', pendingAsk: null }, screen: { state: 'dialog', reason: 'claude dialog', question: 'Proceed?' }, seenAt: null },
    boardReadsItsScreen: { yes: true, why: 'a tmux pane on this host' },
    reach: { channels: ['inbox', 'pane'], aMessage: { channel: 'inbox', refused: true, reason: 'a dialog is on its screen' }, aCommand: { channel: 'pane', why: 'commands run in its terminal' } },
  });
  const t = lines.map(([k, v]) => `${k}: ${v}`).join('\n');
  assert.match(t, /^state: needs you, decided by its screen \(its screen shows it too\)$/m);
  assert.match(t, /^transcript: written 12s ago · open tool Bash$/m);
  assert.match(t, /^screen: dialog · claude dialog · "Proceed\?"$/m);
  assert.match(t, /^a message: refused: a dialog is on its screen$/m);
  assert.match(t, /^a \/command: its terminal: commands run in its terminal$/m);
  assert.deepEqual(explainLines(null), []);
});

test('go to: every agent but the manager, the most urgent first; typing ranks by name; state toggles filter', () => {
  assert.deepEqual(gotoMatches(FLEET, { score }).map((s) => s.id), ['s-build', 's-fail', 's-done', 's-work', 's-far', 'web:3']);
  assert.equal(gotoMatches(FLEET, { score, query: 'lint' })[0].id, 's-far');
  assert.deepEqual(gotoMatches(FLEET, { score, query: 'box-a' }).map((s) => s.id).sort(), ['s-fail', 's-far', 'web:3'], 'where it is counts too');
  assert.deepEqual(gotoMatches(FLEET, { score, states: new Set(['idle']) }).map((s) => s.id), ['s-far', 'web:3']);
});

// ------------------------------------------------------------ the one send helper
function stubApp(answers = {}) {
  const app = {
    caps: {}, calls: [], toasts: [], board: { strips: FLEET },
    toast(t, st) { app.toasts.push([t, st]); },
    client: { async call(op, args) { app.calls.push([op, args]); const a = answers[op]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(args) : a ?? {}; } },
  };
  return app;
}
const unknown = (op) => new OpError(`unknown op ${op}`);

test('receipts: what a send came to, in the words under the composer', () => {
  assert.deepEqual(receiptOf({ ok: true, via: 'inbox' }), ['sent · inbox', 'ok']);
  assert.deepEqual(receiptOf({ ok: true, via: 'pane' }), ['sent · typed into its terminal', 'ok']);
  assert.deepEqual(receiptOf({ ok: true, via: 'inbox', queued: true }), ['queued: it reads it at its next step', 'ok']);
  assert.deepEqual(receiptOf({ ok: true, via: 'pane', command: '/compact' }), ['ran /compact in its terminal', 'ok']);
  assert.deepEqual(receiptOf({ ok: true, via: 'inbox', queued: true }, { queueAsked: true }), ['queued: it reads it after its question is answered', 'ok']);
  // Delivered to a blocked agent: it waits in the inbox. Noticed when the owner did not ask for that (m), quiet when they did.
  assert.deepEqual(receiptOf({ ok: true, via: 'inbox', queued: true, blocked: true, keys: ['Enter'] }), ['queued: it reads it after its question is answered', 'wait']);
  assert.deepEqual(receiptOf({ ok: true, via: 'inbox', queued: true, blocked: true }, { queueAsked: true }), ['queued: it reads it after its question is answered', 'ok']);
  assert.deepEqual(receiptOf({ ok: true, via: 'pane', fallback: { from: 'inbox', why: 'the socket is gone' } }), ['sent · typed into its terminal: its inbox failed (the socket is gone)', 'wait']);
  assert.deepEqual(receiptOf({ ok: false, refused: true, blocked: true, reason: 'a dialog is open' }), ['not sent: a dialog is open', 'wait']);
  assert.deepEqual(receiptOf({ ok: true, via: 'inbox', note: '/compact went as plain text' }), ['sent · inbox. /compact went as plain text', 'wait']);
});

test('send: agents.send with the agent\'s id and host; an older daemon gets the same rule here, through sessions.message or tmux.send', async () => {
  const app = stubApp({ 'agents.send': { ok: true, via: 'inbox', agent: 's-far', queued: true } });
  const r = await sendToAgent(app, FAR, 'look at the lint');
  assert.deepEqual(app.calls, [['agents.send', { id: 's-far', text: 'look at the lint', host: 'box-a' }]]);
  assert.deepEqual(r.receipt, ['queued: it reads it at its next step', 'ok']);
  assert.equal(agentIdOf(WIN), 'web:3', 'a window is reached by its tmux target');
  // Older daemon: unknown op once, remembered; a /command to an agent with a terminal is typed there.
  const old = stubApp({ 'agents.send': unknown('agents.send'), 'sessions.message': { ok: true } });
  assert.deepEqual((await sendToAgent(old, WORK, 'hello')).receipt, ['sent · inbox', 'ok']);
  assert.deepEqual((await sendToAgent(old, WORK, '/compact')).receipt, ['ran /compact in its terminal', 'ok']);
  assert.deepEqual(old.calls.map(([op]) => op), ['agents.send', 'sessions.message', 'tmux.send']);
  assert.deepEqual(old.calls[2][1], { target: 'work:2', text: '/compact', enter: true });
  assert.equal(old.caps.agents, false);
  // A dialog on screen, decided here as the daemon would: a message waits in the inbox, with the ask the board shows;
  // a command (typed, where Enter would answer the dialog) is refused and nothing is sent.
  const waits = await sendToAgent(old, BUILD, 'go on');
  assert.deepEqual(old.calls.at(-1), ['sessions.message', { id: 's-build', text: 'go on' }]);
  assert.deepEqual([waits.ok, waits.via, waits.queued, waits.blocked, waits.hash, waits.dialog.question], [true, 'inbox', true, true, HASH, 'Do you want to proceed?']);
  assert.deepEqual(waits.receipt, ['queued: it reads it after its question is answered', 'wait']);
  const refused = await sendToAgent(old, BUILD, '/compact');
  assert.deepEqual([refused.refused, refused.blocked], [true, true]);
  assert.equal(old.calls.length, 4, 'the command was not sent');
  const q = await sendToAgent(old, BUILD, 'after that, run the linter', { queue: true });
  assert.deepEqual(old.calls.at(-1), ['sessions.message', { id: 's-build', text: 'after that, run the linter' }]);
  assert.deepEqual(q.receipt, ['queued: it reads it after its question is answered', 'ok'], 'queue (m) is the same delivery, said quietly');
  assert.deepEqual(legacyChannels({ kind: 'session', id: 'x', engine: 'claude', tmux: 'a:1' }), ['inbox', 'pane']);
  // Another failure is not "unknown op": it is thrown for the caller to show, the text kept.
  const bad = stubApp({ 'agents.send': new OpError('session not found') });
  await assert.rejects(sendToAgent(bad, WORK, 'x'), /session not found/);
});

test('answer, keys, screen, seen, attach: agents.* first, the older ops after', async () => {
  const app = stubApp({ 'agents.answer': { ok: true }, 'agents.keys': { ok: true }, 'agents.read': { text: 'pane text', screen: { state: 'idle' } }, 'agents.seen': { ok: true }, 'agents.attach': { ok: true, window: 'work:@1', pane: '%7', session: 'work', name: 'demo-build' } });
  await answerAgent(app, BUILD, '2');
  assert.deepEqual(app.calls.at(-1), ['agents.answer', { id: 's-build', key: '2', expect: HASH }]);
  await keysToAgent(app, WORK, ['Escape']);
  assert.deepEqual(app.calls.at(-1), ['agents.keys', { id: 's-work', keys: ['Escape'] }]);
  assert.equal((await readScreen(app, WORK)).text, 'pane text');
  assert.deepEqual(app.calls.at(-1), ['agents.read', { id: 's-work', source: 'screen', lines: 400, mark: false }], 'reading the terminal does not mark it seen');
  assert.equal(await markSeen(app, DONE), true);
  assert.deepEqual(await attachInfo(app, BUILD), { window: 'work:@1', pane: '%7', session: 'work', name: 'demo-build' });
  const old = stubApp({ 'agents.answer': unknown('agents.answer'), 'sessions.answer': { ok: true, via: 'sessions.answer' }, 'tmux.capture': { text: 'cap' } });
  await answerAgent(old, BUILD, '1');
  assert.deepEqual(old.calls.map(([op]) => op), ['agents.answer', 'sessions.answer']);
  assert.deepEqual(old.calls[1][1], { id: 's-build', key: '1', expect: HASH });
  assert.equal((await readScreen(old, WIN)).text, 'cap', 'remembered: no second agents.* call');
  assert.deepEqual(old.calls.at(-1), ['tmux.capture', { target: 'web:3', lines: 400, host: 'box-a' }]);
  await keysToAgent(old, WORK, ['Escape']);
  assert.deepEqual(old.calls.at(-1), ['tmux.keys', { target: 'work:2', keys: ['Escape'] }]);
  assert.equal(await markSeen(old, DONE), false, 'an older daemon cannot mark it seen; no error');
  assert.deepEqual(await attachInfo(old, { ...BUILD, tmux: 'work:@1.%5' }), { window: 'work:@1', pane: '%5', session: 'work', name: 'demo-build' });
});

// ------------------------------------------------------------ the jump
test('jump: same machine inside tmux switches the client then the pane; in the popup it moves the owner\'s client and closes; another host opens a window over ssh; outside tmux, the command', () => {
  const where = { window: 'work:@12', pane: '%40', name: 'demo-build' };
  assert.deepEqual(jumpPlan({ where, inTmux: true }), { steps: [['switch-client', '-t', 'work:@12'], ['select-pane', '-t', '%40']], command: "tmux attach-session -t 'work:@12'", hide: false });
  const popup = jumpPlan({ where, inTmux: true, popup: { client: '/dev/ttys004', session: 'main' } });
  assert.deepEqual(popup.steps[0], ['switch-client', '-c', '/dev/ttys004', '-t', 'work:@12']); assert.equal(popup.hide, true);
  const far = jumpPlan({ where, inTmux: true, remote: 'box-a' });
  assert.deepEqual(far.steps, [['new-window', '-n', 'box-a:demo-build', "ssh -t box-a tmux attach-session -t 'work:@12'"]]);
  assert.deepEqual(jumpPlan({ where, inTmux: true, remote: 'box-a', popup: { client: 'c', session: 'main' } }).steps[0].slice(0, 3), ['new-window', '-t', 'main:'], 'from the popup, in the session the owner looks at');
  assert.deepEqual(jumpPlan({ where, remote: 'box-a' }), { steps: [], command: "ssh -t box-a tmux attach-session -t 'work:@12'", hide: false });
  assert.equal(jumpPlan({ where: { window: 'w;rm -rf' } }).error, 'no tmux window to jump to');
  assert.match(jumpPlan({ where, remote: 'box a', inTmux: true }).error, /not a host name/);
  const clients = 'c1\tdrover-manager\t900\nc2\tmain\t500\nc3\twork\t800\n';
  assert.deepEqual(popupClient(clients, { fromSession: 'main' }), { client: 'c2', session: 'main' }, 'the client the popup was opened from');
  assert.deepEqual(popupClient(clients), { client: 'c3', session: 'work' }, 'else the most recent, never the popup\'s own');
  assert.equal(popupClient('c1\tdrover-manager\t1\n'), null);
});

// ------------------------------------------------------------ the view in an app
function fakeApp({ cols = 120, rows = 40, strips = FLEET, results = {}, env = { TERM: 'xterm-256color', LANG: 'en_US.UTF-8' }, opts = {}, stateDir = '/nonexistent-drover-test' } = {}) {
  const calls = [];
  const term = { active: true, mouse: true, size: () => ({ cols, rows }), write() {}, stop() {}, setMouse() {} };
  const answers = { 'native.board': { strips, hosts: [{ name: 'local', up: true }, { name: 'box-a', up: true }], totals: {}, manager: { up: true, host: 'local' } }, 'agents.send': { ok: true, via: 'inbox' }, 'agents.answer': { ok: true }, 'agents.keys': { ok: true }, 'agents.seen': { ok: true }, 'agents.read': { text: 'pane', screen: { state: 'idle' } }, 'agents.explain': null, 'sessions.transcript': { turns: [] }, ...results };
  const client = { base: new URL('http://127.0.0.1:7337/'), calls, call: async (op, args) => { calls.push([op, args]); const a = answers[op]; if (a instanceof Error) throw a; return typeof a === 'function' ? a(args) : a ?? {}; }, stream: () => ({ close() {} }), close() {}, follow: async () => true };
  const app = new App({ client, term, opts, env, stateDir });
  app.start();
  const frame = () => { let f; const d = app.screen.draw.bind(app.screen); app.screen.draw = (x, o) => { f = x; return d(x, o); }; app.draw(); app.screen.draw = d; return f; };
  const stop = () => { clearInterval(app.boardTimer); clearInterval(app.ageTimer); clearTimeout(app.boardSoon); for (const v of app.views.values()) v.hide?.(); app.modal = null; };
  return { app, calls, frame, stop, herd: app.views.get('herd'), ops: (p) => calls.filter(([op]) => op.startsWith(p)) };
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const footer = (f) => rowText(f.at(-1));

test('the frame: lands on Herd, the cursor on the most urgent agent, NAVIGATE with its badge; Enter on a blocked agent is BLOCKED, its digit answers with the hash', async () => {
  const f = fakeApp();
  try {
    await tick();
    let fr = f.frame();
    assert.equal(f.app.where(), 'agents/herd');
    assert.match(footer(fr), /^ {2}NAVIGATE {3}j\/k move/);
    assert.ok(fr.at(-1).segs.some(([t, st]) => t === ' NAVIGATE ' && st === 'modeNav'), 'a badge, not just a word');
    assert.match(text(fr), /◉1 ✗1 ✓1 ●1 ○2/);
    assert.match(text(fr), /▌ ◉ demo-build/);
    for (const r of fr.slice(2, -1)) assert.equal(rowWidth(r), 120, rowText(r));   // the frame's own rows: sidebar, divider, pane
    f.app.key(key('enter')); await tick();
    fr = f.frame();
    assert.match(footer(fr), /BLOCKED {3}1-3 pick {2}Enter approve \(1\) {2}Esc deny {2}m message/);
    assert.match(text(fr), /│ ❯ 1 Yes/);
    assert.deepEqual(f.ops('agents.seen'), [['agents.seen', { id: 's-build' }]], 'opened: marked seen once');
    f.app.key(key('2')); await tick();
    assert.deepEqual(f.ops('agents.answer'), [['agents.answer', { id: 's-build', key: '2', expect: HASH }]]);
    assert.equal(f.app.where(), 'agents/herd', 'the digit answered; it did not switch workspaces');
    // h leaves the ask for the sidebar; there digits switch workspaces again.
    f.app.key(key('h')); f.frame();
    assert.match(footer(f.frame()), /NAVIGATE/);
    f.app.key(key('1'));
    assert.equal(f.app.where(), 'manager/manager');
  } finally { f.stop(); }
});

test('PROMPT: one composer, Enter sends through agents.send, the receipt line says how; Esc back; m writes a message for after a dialog', async () => {
  const f = fakeApp({ results: { 'agents.send': (a) => (a.id === 's-work' ? { ok: true, via: 'inbox', queued: true } : a.queue ? { ok: true, via: 'inbox', queued: true } : { ok: true, via: 'inbox' }) } });
  try {
    await tick();
    const h = f.herd;
    h.selectKey('local|s-work', { open: true }); h.open(); f.frame();
    assert.match(footer(f.frame()), /PROMPT {3}Enter send/);
    for (const ch of 'go on') f.app.key({ ...key(ch === ' ' ? 'space' : ch), ch });
    f.app.key(key('enter')); await tick(20);
    assert.deepEqual(f.ops('agents.send').at(-1), ['agents.send', { id: 's-work', text: 'go on' }]);
    assert.match(text(f.frame()), /queued: it reads it at its next step/);
    f.app.key(key('escape')); assert.match(footer(f.frame()), /NAVIGATE/);
    // The blocked agent: m, a message, Enter: queued past the dialog.
    h.selectKey('local|s-build', { open: true }); h.open(); f.frame();
    assert.match(footer(f.frame()), /BLOCKED/);
    f.app.key(key('m')); f.frame();
    assert.match(footer(f.frame()), /PROMPT {3}Enter send after the dialog/);
    for (const ch of 'later') f.app.key({ ...key(ch), ch });
    f.app.key(key('enter')); await tick(20);
    assert.deepEqual(f.ops('agents.send').at(-1), ['agents.send', { id: 's-build', text: 'later', queue: true }]);
    assert.match(text(f.frame()), /queued: it reads it after its question is answered/);
  } finally { f.stop(); }
});

test('a send refused because a dialog came up shows the dialog in place of the composer and keeps the text', async () => {
  const f = fakeApp({ results: { 'agents.send': { ok: false, refused: true, blocked: true, reason: 'a dialog is open', answer: 'keys', keys: ['Enter', 'Escape'], hash: 'beef', dialog: { question: 'Allow the edit?', options: [] } } } });
  try {
    await tick();
    f.herd.selectKey('local|s-work', { open: true }); f.herd.open(); f.frame();
    for (const ch of 'ship it') f.app.key({ ...key(ch === ' ' ? 'space' : ch), ch });
    f.app.key(key('enter')); await tick(20);
    const fr = f.frame();
    assert.match(text(fr), /Allow the edit\?/);
    assert.match(footer(fr), /BLOCKED/);
    assert.match(text(fr), /m send your kept message after it/);
    assert.equal(f.herd.pane.composer.value, 'ship it');
    f.app.key(key('enter')); await tick();
    assert.deepEqual(f.ops('agents.answer').at(-1), ['agents.answer', { id: 's-work', key: 'Enter', expect: 'beef' }], 'answered with the hash of the dialog it drew');
  } finally { f.stop(); }
});

test('a message delivered to an agent that turned out to be blocked: the receipt says it waits, and the ask takes the composer\'s place', async () => {
  const f = fakeApp({ results: { 'agents.send': { ok: true, via: 'inbox', queued: true, blocked: true, answer: 'keys', keys: ['Enter', 'Escape'], hash: 'beef', dialog: { question: 'Allow the edit?', options: [] } } } });
  try {
    await tick();
    f.herd.selectKey('local|s-work', { open: true }); f.herd.open(); f.frame();
    for (const ch of 'ship it') f.app.key({ ...key(ch === ' ' ? 'space' : ch), ch });
    f.app.key(key('enter')); await tick(20);
    const fr = f.frame();
    assert.match(text(fr), /queued: it reads it after its question is answered/);
    assert.match(text(fr), /Allow the edit\?/, 'the question it waits on is shown');
    assert.match(footer(fr), /BLOCKED/);
    assert.equal(f.herd.pane.composer.value, '', 'delivered: nothing kept');
    f.app.key(key('enter')); await tick();
    assert.deepEqual(f.ops('agents.answer').at(-1), ['agents.answer', { id: 's-work', key: 'Enter', expect: 'beef' }], 'answered there, with the hash it carried');
  } finally { f.stop(); }
});

test('NAVIGATE keys: / filters, b w d i toggle states, g groups, h folds, x twice interrupts, Tab switches the pane\'s tab', async () => {
  const f = fakeApp();
  try {
    await tick(); f.frame();
    f.app.key(key('/')); for (const ch of 'lint') f.app.key({ ...key(ch), ch });
    assert.match(footer(f.frame()), /FILTER/);
    f.app.key(key('enter'));
    let t = text(f.frame());
    assert.match(t, /\/lint/); assert.match(t, /web-lint/); assert.ok(!t.includes('demo-work'));
    f.app.key(key('escape'));
    f.app.key(key('w')); t = text(f.frame());
    assert.ok(t.includes('demo-work') && !t.includes('web-lint'), 'working only');
    f.app.key(key('w'));
    f.app.key(key('g')); assert.match(text(f.frame()), /HOSTS/);
    f.app.key(key('g')); assert.match(text(f.frame()), /TMUX SESSIONS/);
    f.app.key(key('g')); assert.match(text(f.frame()), /PROJECTS/);
    f.herd.selectKey('box-a|s-far'); f.frame();
    f.app.key(key('h')); t = text(f.frame());
    assert.match(t, /▸ ○ web/); assert.ok(!t.split('\n').some((l) => l.slice(0, 30).includes('web-lint')), 'folded: gone from the sidebar');
    f.herd.selectKey('local|s-work'); f.frame();
    f.app.key(key('x')); assert.equal(f.ops('agents.keys').length, 0, 'one x only asks');
    f.app.key(key('x')); await tick();
    assert.deepEqual(f.ops('agents.keys'), [['agents.keys', { id: 's-work', keys: ['Escape'] }]]);
    f.app.key(key('x')); f.app.key(key('j')); assert.equal(f.ops('agents.keys').length, 1, 'any other key cancels');
    f.herd.selectKey('local|s-work'); f.frame();
    assert.equal(f.herd.pane.tab, 'chat');
    f.app.key(key('tab')); assert.equal(f.herd.pane.tab, 'term');
    f.app.key(key('tab')); assert.equal(f.herd.pane.tab, 'info');
  } finally { f.stop(); }
});

test('the go-to picker: Ctrl-G from any workspace, Tab steps the state filter, a name starting with b w d i still types, Enter opens the agent in Herd with its composer', async () => {
  const f = fakeApp();
  try {
    await tick();
    f.app.go('find/events'); f.frame();
    f.app.key(key('C-g'));
    assert.ok(f.app.modal instanceof GotoPicker);
    let t = text(f.frame());
    assert.match(t, /Go to an agent · 6/);
    f.app.key(key('tab')); assert.match(text(f.frame()), /Go to an agent · 1\b[^]*\[◉ blocked\]/, 'Tab: blocked only');
    for (let i = 0; i < 4; i++) f.app.key(key('tab'));
    assert.match(text(f.frame()), /Go to an agent · 6/, 'and round to every state');
    for (const ch of 'demo-w') f.app.key({ ...key(ch), ch });
    assert.match(text(f.frame()), /▸ ● demo-work/, 'd types: names start with the state letters');
    for (let i = 0; i < 6; i++) f.app.key(key('backspace'));
    for (const ch of 'lint') f.app.key({ ...key(ch), ch });
    t = text(f.frame());
    assert.match(t, /▸ ○ web-lint\s+idle · box-a · web/);
    f.app.key(key('enter')); await tick();
    assert.equal(f.app.modal, null);
    assert.equal(f.app.where(), 'agents/herd');
    assert.equal(f.herd.pane.sk, 'box-a|s-far');
    assert.match(footer(f.frame()), /PROMPT/);
    assert.deepEqual(f.ops('agents.seen').at(-1), ['agents.seen', { id: 's-far', host: 'box-a' }]);
  } finally { f.stop(); }
});

test('a phone (60 columns): the list fills the screen; Enter opens the agent full screen with a two-row header and a button bar; back returns', async () => {
  const f = fakeApp({ cols: 60, rows: 30 });
  try {
    await tick();
    let fr = f.frame();
    for (const r of fr.slice(2, -1)) assert.equal(rowWidth(r), 60, rowText(r));
    assert.ok(!text(fr).includes('│ ◉ needs you'), 'no side-by-side pane');
    f.app.key(key('enter')); await tick(); fr = f.frame();
    const t = text(fr).split('\n');
    assert.match(t[2], /^ ‹ back {2}◉ demo-build/);
    assert.match(t[3], /needs you · claude · this machine.*chat {3}term {3}info/);
    assert.match(t.at(-2), /‹ back {3}term {3}1 {3}2 {3}3 {3}Enter {3}Esc/);
    for (const r of fr.slice(2, -1)) assert.equal(rowWidth(r), 60, rowText(r));
    // The 2 button presses 2 on the ask the frame drew.
    const bar = t.at(-2); f.app.mouse({ name: 'mouse', id: 'mouse', kind: 'down', button: 0, x: bar.indexOf(' 2 ') + 1, y: t.length - 2 });
    await tick();
    assert.deepEqual(f.ops('agents.answer').at(-1), ['agents.answer', { id: 's-build', key: '2', expect: HASH }]);
    f.app.mouse({ name: 'mouse', id: 'mouse', kind: 'down', button: 0, x: 2, y: 2 });
    assert.match(text(f.frame()), /ATTENTION/, 'back to the list');
  } finally { f.stop(); }
});

test('the mouse: a click on a row selects and opens it, on a group folds it, on a tab switches it', async () => {
  const f = fakeApp();
  try {
    await tick();
    let t = text(f.frame()).split('\n');
    const y = t.findIndex((l) => l.includes('○ web-lint'));
    f.app.mouse({ name: 'mouse', id: 'mouse', kind: 'down', button: 0, x: 6, y });
    assert.equal(f.herd.pane.sk, 'box-a|s-far'); assert.equal(f.herd.focus, 'main');
    t = text(f.frame()).split('\n');
    const ty = t.findIndex((l) => /│ {2}chat {3}info/.test(l));
    f.app.mouse({ name: 'mouse', id: 'mouse', kind: 'down', button: 0, x: t[ty].indexOf('info') + 1, y: ty });
    assert.equal(f.herd.pane.tab, 'info');
    const gy = t.findIndex((l) => /▾ ● demo|▾ ◉ demo/.test(l));
    f.app.mouse({ name: 'mouse', id: 'mouse', kind: 'down', button: 0, x: 3, y: gy });
    assert.match(text(f.frame()), /▸ ◉ demo/);
  } finally { f.stop(); }
});

test('an ASCII terminal gets ASCII glyphs everywhere in the frame', async () => {
  const f = fakeApp({ env: { TERM: 'xterm-256color', LANG: 'C' } });
  try {
    await tick();
    const t = text(f.frame());
    assert.match(t, /!1 x1 v1 \*1 o2/);
    assert.match(t, /! demo-build/);
    assert.ok(!/[◉✗✓●○]/.test(t.split('\n').slice(2, 20).map((l) => l.slice(0, 30)).join('')), 'no Unicode state glyph in the sidebar');
  } finally { f.stop(); }
});

// ------------------------------------------------------------ the tab bar, finishes on screen, the one answer helper, --view agents
test('the tab bar\'s count: one count in the agents\' words, the same strips as the sidebar, never "waiting"', () => {
  assert.equal(needYou(FLEET).text, '◉1 needs you · ✗1 failed · ✓1 done');
  assert.equal(needYou(FLEET, { wide: false }).text, '◉1 needs you', 'narrow: the first part');
  assert.equal(needYou(FLEET, { set: 'ascii' }).text, '!1 needs you · x1 failed · v1 done');
  assert.equal(needYou([BUILD, { ...BUILD, key: 'local|s-b2', id: 's-b2' }, WORK]).text, '◉2 need you');
  assert.equal(needYou([DONE, WORK]).text, '✓1 done');
  assert.equal(needYou([WORK, FAR, { ...MGR, state: 'blocked' }]).text, 'nothing needs you', 'the manager is not counted');
  assert.equal(needYou(FLEET).first, BUILD); assert.equal(needYou([WORK]).first, null);
});

test('the board\'s counts in the agents\' words (Lanes\' and the Wall\'s headers): most urgent first, zero parts left out, the manager not counted', () => {
  assert.equal(countsText(FLEET), '1 needs you · 1 failed · 1 done · 1 working · 2 idle');
  assert.equal(countsText([BUILD, { ...BUILD, key: 'local|s-b2', id: 's-b2' }, WORK, FAR]), '2 need you · 1 working · 1 idle');
  assert.equal(countsText([WORK, MGR]), '1 working');
  assert.equal(countsText([{ key: 'local|old', lane: 'wait' }, { key: 'local|run', lane: 'idle', status: 'failed' }]), '1 needs you · 1 failed', 'an older board\'s lane and run status count the same');
  assert.equal(countsText([MGR]), 'no agents'); assert.equal(countsText(null), 'no agents');
  assert.deepEqual(countsSegs([BUILD, WORK]), [['1 needs you', 'waitBold'], [' · ', 'dim'], ['1 working', 'dim']]);
});

test('List and Windows: a row that is an agent on the board shows its one state, glyph and word; any other row keeps the daemon\'s word', () => {
  const v = { host: 'local', app: { board: { strips: FLEET }, frontHost: 'devbox', env: { LANG: 'en_US.UTF-8' } } };
  const col = (id) => TABLES.find((t) => t.id === id).columns.find((c) => c.title === 'state');
  assert.deepEqual(col('sessions').get({ sessionId: 's-build', live: true, status: 'busy' }, v), ['◉ needs you', 'waitBold']);
  assert.deepEqual(col('sessions').get({ sessionId: 's-done', live: true, status: 'idle' }, v), ['✓ done', 'doneBold']);
  assert.deepEqual(col('sessions').get({ sessionId: 's-gone', live: true, status: 'busy' }, v), ['busy', 'work'], 'not on the board: the daemon\'s word');
  assert.deepEqual(col('sessions').get({ sessionId: 's-build', live: false }, v), ['on disk', 'dim'], 'a recent session is not live');
  assert.deepEqual(col('tmux').get({ target: 'demo:2', agent: { sessionId: 's-work', status: 'busy' } }, v), ['● working', 'work']);
  assert.deepEqual(col('tmux').get({ target: 'misc:1', screen: { state: 'idle' } }, v), ['idle', 'idle'], 'a shell window: its screen\'s word');
});

test('a finished turn: finishKey names it; seeFinish asks agents.seen once per finish, and never for the finish an agent showed when it came on screen', async () => {
  assert.equal(finishKey(WORK), null);
  assert.equal(finishKey(DONE), `local|s-done|${DONE.since}`);
  const app = stubApp({ 'agents.seen': { ok: true } }); app.refreshBoardSoon = () => {};
  const memo = { key: finishKey(DONE) };
  assert.equal(seeFinish(app, DONE, memo), false, 'already done when it came on screen: still news');
  assert.equal(seeFinish(app, { ...DONE, state: 'working' }, memo), false); assert.equal(memo.key, null);
  const again = { ...DONE, since: ago(1) };
  assert.equal(seeFinish(app, again, memo), true, 'it finished on screen');
  assert.equal(seeFinish(app, again, memo), false, 'once, not on every board');
  await tick();
  assert.deepEqual(app.calls, [['agents.seen', { id: 's-done' }]]);
});

test('an agent open in the frame that finishes its turn is seen; agents not on screen stay done', async () => {
  const f = fakeApp();
  try {
    await tick();
    const seen = () => f.ops('agents.seen').map(([, a]) => a.id);
    const board = (strips) => f.app.setBoard({ ...f.app.board, strips });
    f.herd.selectKey('local|s-work', { open: true }); f.herd.open(); f.frame();
    assert.deepEqual(seen(), ['s-work'], 'opening it');
    const fin = { ...WORK, state: 'done', lane: 'idle', since: ago(1) };
    board([BUILD, fin, FAIL, DONE, FAR, WIN, MGR]);
    assert.deepEqual(seen(), ['s-work', 's-work'], 'it finished while open: seen');
    board([BUILD, fin, FAIL, DONE, FAR, WIN, MGR]); board([BUILD, fin, FAIL, DONE, FAR, WIN, MGR]);
    assert.deepEqual(seen(), ['s-work', 's-work'], 'once for that finish, not on every board');
    assert.match(text(f.frame()), /✓ api-migrate/, 'an agent not on screen stays done in the sidebar');
    // The cursor arriving on a done agent shows it and leaves it news; a later finish while it shows is seen.
    f.herd.focusSide(); f.app.key(key('k')); f.herd.selectKey('local|s-done'); f.frame();
    board([BUILD, fin, FAIL, DONE, FAR, WIN, MGR]);
    assert.ok(!seen().includes('s-done'), 'arriving on it is not looking at a finish');
    // Herd not in front: a finish is not seen.
    f.app.go('find/events'); f.frame();
    board([BUILD, fin, FAIL, { ...DONE, since: ago(2) }, FAR, WIN, MGR]);
    assert.ok(!seen().includes('s-done'));
    f.app.go('agents/herd'); f.frame();
    board([BUILD, fin, FAIL, { ...DONE, since: ago(0) }, FAR, WIN, MGR]);
    assert.deepEqual(seen().filter((x) => x === 's-done'), ['s-done'], 'back in front, its next finish is seen');
  } finally { f.stop(); }
});

test('a phone: only the agent opened full screen sees its finish; a session view sees its agent\'s finish too', async () => {
  const f = fakeApp({ cols: 60, rows: 30 });
  try {
    await tick();
    const seen = () => f.ops('agents.seen').map(([, a]) => a.id);
    const fin = { ...WORK, state: 'done', lane: 'idle', since: ago(1) };
    f.herd.selectKey('local|s-work'); f.frame();
    f.app.setBoard({ ...f.app.board, strips: [BUILD, fin, FAIL, DONE, FAR, WIN, MGR] });
    assert.deepEqual(seen(), [], 'the phone shows the list: the agent is not on screen');
    f.app.setBoard({ ...f.app.board, strips: FLEET });
    f.herd.open(); f.frame(); f.app.setBoard({ ...f.app.board, strips: [BUILD, fin, FAIL, DONE, FAR, WIN, MGR] });
    assert.deepEqual(seen(), ['s-work', 's-work'], 'opened (seen), then its finish full screen (seen)');
    // A session view in front: the finish of its agent is seen while it shows, not after it closed.
    f.app.openStrip(FAR); f.frame();
    const farDone = { ...FAR, state: 'done', since: ago(1) };
    f.app.setBoard({ ...f.app.board, strips: [BUILD, WORK, FAIL, DONE, farDone, WIN, MGR] });
    assert.deepEqual(f.ops('agents.seen').at(-1), ['agents.seen', { id: 's-far', host: 'box-a' }]);
    const n = seen().length;
    f.app.closeOverlay(); f.herd.back(); f.frame();   // the session view closed, the phone back on its list
    f.app.setBoard({ ...f.app.board, strips: [BUILD, WORK, FAIL, DONE, { ...farDone, since: ago(0) }, WIN, MGR] });
    assert.equal(seen().length, n, 'closed and the list in front: not on screen');
  } finally { f.stop(); }
});

test('the tab bar says the count once; a click on it opens Herd on the first agent that needs you, with nothing armed', async () => {
  const f = fakeApp();
  try {
    await tick();
    f.app.go('find/events');
    const top = rowText(f.frame()[0]);
    assert.match(top, /◉1 needs you · ✗1 failed · ✓1 done\s*$/);
    assert.ok(!/waiting/.test(top));
    f.app.mouse({ name: 'mouse', id: 'mouse', kind: 'down', button: 0, x: top.indexOf('◉1 needs you') + 2, y: 0 });
    assert.equal(f.app.where(), 'agents/herd');
    assert.equal(f.herd.pane.sk, 'local|s-build');
    assert.match(footer(f.frame()), /NAVIGATE/, 'selected, not armed');
    f.app.key(key('2'));
    assert.equal(f.ops('agents.answer').length, 0, 'a digit on the sidebar answers nothing');
    // Narrow: the first part only.
    const g = fakeApp({ cols: 100 });
    try { await tick(); assert.match(rowText(g.frame()[0]), /◉1 needs you\s*$/); } finally { g.stop(); }
  } finally { f.stop(); }
});

test('Lanes and the manager answer through the same helper as the frame: agents.answer with the drawn hash, the older ops after', async () => {
  const f = fakeApp();
  try {
    await tick();
    await f.app.answer(BUILD, '2');
    assert.deepEqual(f.ops('agents.answer'), [['agents.answer', { id: 's-build', key: '2', expect: HASH }]]);
    assert.equal(f.ops('sessions.answer').length, 0);
  } finally { f.stop(); }
  const o = fakeApp({ results: { 'agents.answer': unknown('agents.answer'), 'sessions.answer': { ok: true } } });
  try {
    await tick();
    await o.app.answer(BUILD, '1'); await o.app.answer(BUILD, '3');
    assert.deepEqual(o.calls.filter(([op]) => op.endsWith('.answer')).map(([op, a]) => [op, a.key]), [['agents.answer', '1'], ['sessions.answer', '1'], ['sessions.answer', '3']], 'unknown once, remembered');
  } finally { o.stop(); }
});

// ------------------------------------------------------------ a request its hook holds: answered by its id
const QREQ = { id: 'rq_99aa88bb', kind: 'question', tool: 'AskUserQuestion', title: 'Fruit', summary: 'Which fruit?', questions: [{ question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple', description: 'red' }, { label: 'Pear' }] }], answer: 'hook' };
// As native.board has it: the request, and the keys that press its card on a client that does not know requests.
const asking = (request, extra = {}) => ({ ...BUILD, stateSource: 'report', reported: true, request, hash: request.id, keys: ['1', '2', 'Enter', 'Escape'], dialog: { question: `${request.title}: ${request.summary}`, options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] }, ...extra });

test('a request is the ask: y allows and n denies an approval, a question\'s digits pick; one with several answers only dismisses here', () => {
  const a = askOf(asking(REQUEST));
  assert.deepEqual([a.label, a.question, a.detail, a.options, a.keys.map((k) => [k.key, k.hint]), a.request.id], ['asks to run a command', 'Bash: npm test', ['npm test', '# Run the suite once'], [], [['y', 'allow'], ['n', 'deny']], 'rq_0a1b2c3d']);
  const q = askOf(asking(QREQ));
  assert.deepEqual([q.label, q.question, q.options.map((o) => [o.n, o.label]), q.keys.map((k) => k.key)], ['asks you', 'Which fruit?', [[1, 'Apple (red)'], [2, 'Pear']], ['1', '2', 'Escape']]);
  const many = askOf(asking({ ...QREQ, questions: [{ ...QREQ.questions[0], multiSelect: true }] }));
  assert.deepEqual(many.keys.map((k) => k.key), ['Escape']);
  assert.match(many.note, /answer it on its card in the browser, or in its terminal/);
  // No request: the dialog's own keys, as before.
  assert.deepEqual(askOf(BUILD).keys.map((k) => k.key), ['1', '2', '3', 'Enter', 'Escape']);
  assert.equal(askOf(BUILD).request, undefined);
});

test('BLOCKED on a request: its detail in place of the composer, y answers it by its id (no key, no hash), a refusal says why', async () => {
  const replies = [{ ok: false, refused: true, reason: 'that request was already settled (answered in the pane)' }, { ok: true, via: 'hook', decision: 'allow' }];
  const f = fakeApp({ strips: [asking(REQUEST), WORK, DONE], results: { 'agents.answer': () => replies.shift() } });
  try {
    await tick();
    f.app.key(key('enter')); await tick();
    let fr = f.frame();
    assert.match(footer(fr), /BLOCKED {3}y allow {2}n deny {2}m message {2}h list/);
    assert.match(text(fr), /asks to run a command/);
    assert.match(text(fr), /│ Bash: npm test/);
    assert.match(text(fr), /│ {3}# Run the suite once/, 'the whole command, not only its summary');
    f.app.key(key('2')); await tick();
    assert.deepEqual(f.ops('agents.answer'), [], 'a digit is not an answer to a request: only y and n');
    f.app.key(key('y')); await tick(20);
    assert.deepEqual(f.ops('agents.answer'), [['agents.answer', { id: 's-build', request: 'rq_0a1b2c3d', decision: 'allow' }]]);
    fr = f.frame();
    assert.match(text(fr), /not answered: that request was already settled \(answered in the pane\)/);
    assert.match(footer(fr), /BLOCKED/, 'the board still shows it: it can be answered again');
    f.app.key(key('y')); await tick(20);
    assert.equal(f.ops('agents.answer').length, 2);
    fr = f.frame();
    assert.match(text(fr), /allowed Bash/);
    assert.doesNotMatch(footer(fr), /BLOCKED/, 'answered: the ask goes while the board catches up');
  } finally { f.stop(); }
});

test('BLOCKED on a question request: a digit answers with its label; Esc dismisses it', async () => {
  const f = fakeApp({ strips: [asking(QREQ), WORK], results: { 'agents.answer': { ok: true, via: 'keys', decision: 'allow' } } });
  try {
    await tick();
    f.app.key(key('enter')); await tick();
    const fr = f.frame();
    assert.match(footer(fr), /BLOCKED {3}1-2 pick {2}Esc dismiss {2}m message/);
    assert.match(text(fr), /❯? ?1 Apple \(red\)/);
    f.app.key(key('2')); await tick(20);
    assert.deepEqual(f.ops('agents.answer'), [['agents.answer', { id: 's-build', request: 'rq_99aa88bb', answers: { 'Which fruit?': 'Pear' } }]]);
    assert.match(text(f.frame()), /answered: Pear \(typed into its dialog\)/);
  } finally { f.stop(); }
});

test('--view agents (the tmux popup binding) opens Herd whatever Agents showed last; a path still picks its sub-view', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drover-tui-herd-'));
  try {
    writeFileSync(path.join(dir, 'tui-history.json'), JSON.stringify({ subs: { agents: 'lanes' } }));
    const f = fakeApp({ stateDir: dir, opts: { view: 'agents' } });
    try { assert.equal(f.app.where(), 'agents/herd'); } finally { f.stop(); }
    const g = fakeApp({ stateDir: dir, opts: { view: 'agents/lanes' } });
    try { assert.equal(g.app.where(), 'agents/lanes'); } finally { g.stop(); }
    const h = fakeApp({ stateDir: dir, opts: { view: 'manager' } });
    try { h.app.go('agents'); assert.equal(h.app.where(), 'agents/lanes', 'inside a run, 2 comes back where Agents was'); } finally { h.stop(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------ TERMINAL mode: the term tab live, typed into directly
const LIVE = { 'tmux.captureMany': ({ targets }) => ({ captures: targets.map((target) => ({ target, ok: true, text: `\x1b[32mlive line of ${target}\x1b[0m\n$ ` })) }) };
const ch = (c) => ({ ...key(c === ' ' ? 'space' : c), ch: c });

test('what a key sends to the pane: one literal character, a tmux key name, a paste; typed words are never read as key names', () => {
  assert.deepEqual(paneKey(ch('a')), { text: 'a' });
  assert.deepEqual(paneKey({ ...ch('A'), shift: true }), { text: 'A' });
  assert.deepEqual(paneKey(ch(' ')), { text: ' ' });
  assert.deepEqual(paneKey(key('enter')), { key: 'Enter' });
  assert.deepEqual(paneKey(key('backspace')), { key: 'BSpace' });
  assert.deepEqual(paneKey(key('up')), { key: 'Up' });
  assert.deepEqual(paneKey(key('S-tab')), { key: 'BTab' });
  assert.deepEqual(paneKey({ name: 'c', id: 'C-c', ctrl: true, alt: false }), { key: 'C-c' });
  assert.deepEqual(paneKey({ name: 'x', ch: 'x', id: 'M-x', ctrl: false, alt: true }), { key: 'M-x' });
  assert.deepEqual(paneKey({ name: 'paste', id: 'paste', text: 'two\nlines' }), { paste: 'two\nlines' });
  assert.equal(paneKey({ name: 'mouse', id: 'mouse' }), null);
  assert.deepEqual(literalKeys('Up Enter;'), ['U', 'p', 'Space', 'E', 'n', 't', 'e', 'r', ';'], 'one key per character: "Enter" is typed, never pressed');
});

test('the activity line under the header, and the command that resumes it', () => {
  const now = Date.now();
  assert.equal(nowLine({ ...WORK, since: new Date(now - 180_000).toISOString(), headline: 'Compiling the parser' }, now), 'working · for 3m · Compiling the parser');
  assert.equal(nowLine({ ...WORK, since: null, activity: { since: now - 5000, tool: { name: 'Bash', summary: 'npm test' } } }, now), 'working · for 5s · Bash npm test', 'the tool in flight, where the board carries it');
  assert.equal(nowLine({ ...FAR, activity: { background: 2 } }, now), 'idle · 2 background jobs');
  assert.equal(nowLine(FAR, now), '', 'nothing to add: no line');
  assert.equal(resumeCommand({ ...WORK, cwd: '/srv/demo' }), 'cd /srv/demo && claude --resume s-work');
  assert.equal(resumeCommand(FAR), 'codex resume s-far');
  assert.equal(resumeCommand(WIN), null, 'a window has no conversation to resume');
});

test('TERMINAL: Enter on the term tab enters it with its badge; keys go out as agents.keys, characters batched one key each, named keys alone and in order, Ctrl-C to the pane; Ctrl-\\ then Esc leaves', async () => {
  const f = fakeApp({ results: LIVE });
  let quit = false; f.app.quit = () => { quit = true; };
  try {
    await tick();
    f.herd.selectKey('local|s-work'); f.frame();
    f.app.key(key('tab')); assert.equal(f.herd.pane.tab, 'term');
    assert.match(footer(f.frame()), /Enter its terminal/);
    f.app.key(key('enter')); await tick(20);
    let fr = f.frame();
    assert.equal(f.herd.mode(), 'TERMINAL');
    assert.ok(fr.at(-1).segs.some(([t, st]) => t === ' TERMINAL ' && st === 'modeTerm'), 'its own badge');
    assert.match(footer(fr), /TERMINAL {3}keys go to its terminal {2}C-\\ Esc leave/);
    assert.match(text(fr), /live line of work:2/, 'the pane, read live');
    assert.match(text(fr), /typing into its terminal · C-\\ then Esc leaves/, 'one row in the composer\'s place');
    for (const c of 'hi Up') f.app.key(ch(c));
    f.app.key(key('enter'));
    f.app.key({ name: 'c', id: 'C-c', ctrl: true, alt: false, shift: false });
    f.app.key({ name: 'g', id: 'C-g', ctrl: true, alt: false, shift: false });
    f.app.key({ name: '1', ch: '1', id: '1', ctrl: false, alt: false, shift: false });
    await tick(80);
    assert.deepEqual(f.ops('agents.keys').map(([, a]) => a), [
      { id: 's-work', keys: ['h', 'i', 'Space', 'U', 'p'] }, { id: 's-work', keys: ['Enter'] }, { id: 's-work', keys: ['C-c'] }, { id: 's-work', keys: ['C-g'] }, { id: 's-work', keys: ['1'] },
    ]);
    assert.equal(quit, false, 'Ctrl-C went to the pane; the TUI did not quit');
    assert.equal(f.app.modal, null, 'Ctrl-G went to the pane; no go-to picker');
    assert.equal(f.app.where(), 'agents/herd', 'a digit went to the pane; no workspace switch');
    assert.equal(f.ops('agents.send').length, 0, 'the composer is not used');
    // The prefix: anything but its keys cancels it and sends nothing; then Esc leaves.
    f.app.key({ name: '\\', id: 'C-\\', ctrl: true, alt: false, shift: false });
    assert.match(footer(f.frame()), /TERMINAL {3}C-\\ Esc leave {2}a jump to its pane/);
    f.app.key(ch('z')); await tick(40);
    assert.equal(f.ops('agents.keys').length, 5, 'z after the prefix cancelled it: nothing sent');
    assert.equal(f.herd.mode(), 'TERMINAL');
    f.app.key({ name: '\\', id: 'C-\\', ctrl: true, alt: false, shift: false });
    f.app.key({ name: '\\', id: 'C-\\', ctrl: true, alt: false, shift: false }); await tick(20);
    assert.deepEqual(f.ops('agents.keys').at(-1)[1], { id: 's-work', keys: ['C-\\'] }, 'the prefix twice sends it');
    f.app.key({ name: '\\', id: 'C-\\', ctrl: true, alt: false, shift: false });
    f.app.key(key('escape')); fr = f.frame();
    assert.equal(f.herd.mode(), 'NAVIGATE');
    assert.equal(f.ops('agents.keys').length, 6, 'leaving sent nothing');
    assert.doesNotMatch(text(fr), /typing into its terminal/);
    // A blocked agent opens on its ask; on its term tab, i types into the terminal instead.
    f.herd.selectKey('local|s-build'); f.app.key(key('enter')); f.frame();
    assert.equal(f.herd.mode(), 'BLOCKED');
    f.app.key(key('tab')); assert.equal(f.herd.pane.tab, 'term');
    assert.match(f.herd.hints().map(([t]) => t).join(''), /i type in its terminal/);
    f.app.key(ch('i')); assert.equal(f.herd.mode(), 'TERMINAL');
    assert.equal(f.ops('agents.answer').length, 0, 'nothing answered on the way');
  } finally { f.stop(); }
});

test('TERMINAL: a held dialog refuses the keys: the reason in the footer, still TERMINAL, nothing retried and what was typed meanwhile dropped', async () => {
  const reason = 'refused: this dialog is with the owner\'s delegate (dg_7), which answers it first';
  let n = 0;
  const f = fakeApp({ results: { ...LIVE, 'agents.keys': async () => { n++; if (n === 1) { await tick(60); return { ok: false, refused: true, reason }; } return { ok: true }; } } });
  try {
    await tick();
    f.herd.selectKey('local|s-work'); f.frame();
    f.app.key(key('tab')); f.app.key(key('enter')); await tick(20);
    assert.equal(f.herd.mode(), 'TERMINAL');
    f.app.key(ch('y')); await tick(35);   // batched and sent; its answer is still on the way
    f.app.key(key('enter'));               // typed before the refusal came back
    await tick(80);
    const fr = f.frame();
    assert.equal(f.herd.mode(), 'TERMINAL', 'still TERMINAL');
    assert.match(footer(fr), new RegExp(`TERMINAL {3}not typed: ${reason.replace(/[()]/g, '\\$&')}`));
    assert.deepEqual(f.ops('agents.keys').map(([, a]) => a.keys), [['y']], 'the Enter typed while it was refused was not sent after it');
    assert.equal(f.calls.filter(([op]) => /^tmux\.(keys|send)$|^agents\.(send|answer)$/.test(op)).length, 0, 'no fallback, no retry');
    // The owner keeps typing: the next key goes out again (the daemon decides once more).
    f.app.key(ch('n')); await tick(40);
    assert.deepEqual(f.ops('agents.keys').map(([, a]) => a.keys), [['y'], ['n']]);
  } finally { f.stop(); }
});

test('TERMINAL: none for an agent with no terminal; the live pane is read only while it is on, and switching agents, leaving Herd or the agent leaving the board ends it with nothing more typed', async () => {
  const f = fakeApp({ results: LIVE });
  const reads = () => f.ops('tmux.captureMany').length;
  try {
    await tick();
    // No pane, no TERMINAL mode: Enter opens its composer, and asking for it says why.
    f.herd.selectKey('box-a|s-far'); f.frame();
    assert.ok(!f.herd.pane.tabs().includes('term'));
    f.app.key(key('enter')); assert.equal(f.herd.mode(), 'PROMPT');
    assert.equal(f.herd.enterTerminal(), false);
    assert.equal(f.herd.mode(), 'PROMPT');
    assert.match(f.app.toastMsg.text, /web-lint has no terminal .*: there is no TERMINAL mode for it/);
    f.app.key(key('escape'));
    // The term tab read-only: no live reads.
    f.herd.selectKey('local|s-work'); f.frame(); f.app.key(key('tab')); f.frame();
    await tick(600);
    assert.equal(reads(), 0, 'not in TERMINAL mode: no live reads');
    f.app.key(key('enter')); await tick(600);
    const on = reads();
    assert.ok(on >= 2 && on <= 4, `about 4 a second while on (${on} in 0.6 s)`);
    f.app.key({ name: '\\', id: 'C-\\', ctrl: true, alt: false, shift: false }); f.app.key(key('escape'));
    const off = reads(); await tick(600);
    assert.equal(reads(), off, 'left: no more reads');
    // Switching agents ends it (a click on another agent in the sidebar).
    f.app.key(key('enter')); await tick(20); assert.equal(f.herd.mode(), 'TERMINAL');
    f.herd.setCursor(f.herd.rows().find((r) => r.kind === 'agent' && r.key === 'local|s-done').id);
    assert.notEqual(f.herd.mode(), 'TERMINAL');
    assert.equal(f.herd.pane.live.active, false);
    // Leaving Herd ends it.
    f.herd.selectKey('local|s-work'); f.frame(); f.app.key(key('tab')); f.app.key(key('enter')); await tick(20);
    assert.equal(f.herd.mode(), 'TERMINAL');
    f.app.go('find/events');
    assert.equal(f.herd.pane.live.active, false); assert.notEqual(f.herd.focus, 'terminal');
    const gone = reads(); await tick(400); assert.equal(reads(), gone, 'Herd hidden: no reads');
    // The agent leaves the board with a key still being batched: TERMINAL ends and that key is never typed.
    f.app.go('agents/herd'); f.herd.selectKey('local|s-work'); f.frame(); f.app.key(key('enter')); await tick(20);
    assert.equal(f.herd.mode(), 'TERMINAL');
    const sent = f.ops('agents.keys').length;
    f.app.key(ch('z'));
    f.app.setBoard({ ...f.app.board, strips: f.app.board.strips.filter((s) => s.id !== 's-work') });
    await tick(60);
    assert.notEqual(f.herd.mode(), 'TERMINAL');
    assert.equal(f.ops('agents.keys').length, sent, 'nothing typed once the agent was lost');
  } finally { f.stop(); }
});

test('TERMINAL on a phone (60 columns): full screen with the same prefix to leave, back on the agent', async () => {
  const f = fakeApp({ cols: 60, rows: 30, results: LIVE });
  try {
    await tick();
    f.herd.selectKey('local|s-work'); f.frame();
    f.app.key(key('enter')); f.frame();
    assert.equal(f.herd.mode(), 'PROMPT');
    f.app.key(key('tab')); assert.equal(f.herd.pane.tab, 'term');
    f.app.key(key('enter')); await tick(20);
    const fr = f.frame(); const t = text(fr).split('\n');
    assert.equal(f.herd.mode(), 'TERMINAL');
    for (const r of fr.slice(2, -1)) assert.equal(rowWidth(r), 60, rowText(r));
    assert.ok(!text(fr).includes('ATTENTION'), 'full screen: no list');
    assert.match(text(fr), /live line of work:2/);
    assert.match(t.at(-2), /‹ leave \(C-\\ Esc\)/);
    f.app.key(ch('q')); await tick(40);
    assert.deepEqual(f.ops('agents.keys').at(-1)[1], { id: 's-work', keys: ['q'] }, 'q is the pane\'s');
    f.app.key({ name: '\\', id: 'C-\\', ctrl: true, alt: false, shift: false }); f.app.key(key('escape'));
    assert.equal(f.herd.mode(), 'PROMPT', 'left: the agent stays open full screen');
    assert.match(text(f.frame()), /‹ back/);
  } finally { f.stop(); }
});

// ------------------------------------------------------------ the real TUI
describe('the real `drover tui` lands on the agent frame (private tmux, fake daemon)', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let s, daemon, tmux;
  before(async () => {
    s = scratch();
    daemon = await startFakeDaemon({ herd: true });
    daemon.writeState(s.p('state'));
    tmux = server(`drover-tui-test-${process.pid}-herd`, testEnv(s));
    const r = tmux.run(['-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', '120', '-y', '40', process.execPath, BIN, 'tui']);
    assert.equal(r.status, 0, r.stderr);
  });
  after(async () => { tmux?.kill(); await daemon?.close(); s?.rm(); });
  const until = (pred, what) => waitFor(() => { const x = tmux.capture('t'); return pred(x) ? x : null; }, { what: `${what}\n--- screen ---\n${tmux.capture('t')}` });

  test('NAVIGATE, BLOCKED with the answer, go-to, PROMPT with the receipt', async () => {
    let x = await until((y) => y.includes('NAVIGATE') && y.includes('ATTENTION') && y.includes('web-lint'), 'the frame');
    assert.match(x, /◉1 ✓1 ●2 ○3/);
    tmux.keys('t', 'Enter');
    x = await until((y) => y.includes('BLOCKED') && y.includes('❯ 1 Yes'), 'the ask in place of the composer');
    tmux.keys('t', '3');
    const call = await waitFor(() => daemon.callsOf('agents.answer').at(-1), { what: 'agents.answer' });
    assert.deepEqual(call.args, { id: 's-build', key: '3', expect: HASH });
    tmux.keys('t', 'C-g');
    await until((y) => y.includes('Go to an agent'), 'the go-to picker');
    tmux.type('t', 'web-l'); tmux.keys('t', 'Enter');
    await until((y) => y.includes('PROMPT') && y.includes('to web-lint'), 'web-lint open, typing to it');
    tmux.type('t', 'run the linter again'); tmux.keys('t', 'Enter');
    const sent = await waitFor(() => daemon.callsOf('agents.send').at(-1), { what: 'agents.send' });
    assert.deepEqual(sent.args, { id: 's-far1', text: 'run the linter again', host: 'box-a' });
    await until((y) => y.includes('queued: it reads it at its next step'), 'the receipt');
  });

  test('`drover tui --view agents` (the popup binding) opens Herd even when Agents last showed Lanes', async () => {
    writeFileSync(s.p('state', 'tui-history.json'), JSON.stringify({ subs: { agents: 'lanes' } }));
    const r = tmux.run(['new-session', '-d', '-s', 'v', '-x', '120', '-y', '40', process.execPath, BIN, 'tui', '--view', 'agents']);
    assert.equal(r.status, 0, r.stderr);
    await waitFor(() => { const x = tmux.capture('v'); return x.includes('NAVIGATE') && x.includes('ATTENTION') ? x : null; }, { what: `Herd from --view agents\n${tmux.capture('v')}` });
  });
});

describe('the real `drover tui` types into an agent\'s terminal in TERMINAL mode (private tmux, fake daemon)', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let s, daemon, tmux;
  before(async () => {
    s = scratch();
    daemon = await startFakeDaemon({ herd: true });
    daemon.writeState(s.p('state'));
    tmux = server(`drover-tui-test-${process.pid}-terminal`, testEnv(s));
    const r = tmux.run(['-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', '120', '-y', '40', process.execPath, BIN, 'tui']);
    assert.equal(r.status, 0, r.stderr);
  });
  after(async () => { tmux?.kill(); await daemon?.close(); s?.rm(); });
  const until = (pred, what) => waitFor(() => { const x = tmux.capture('t'); return pred(x) ? x : null; }, { what: `${what}\n--- screen ---\n${tmux.capture('t')}` });

  test('Enter on the term tab, typed keys reach the pane through agents.keys and show live; a held dialog refuses them; Ctrl-\\ then Esc leaves', async () => {
    await until((y) => y.includes('NAVIGATE') && y.includes('demo-work'), 'the frame');
    tmux.keys('t', 'C-g'); await until((y) => y.includes('Go to an agent'), 'the go-to picker');
    tmux.type('t', 'demo-work'); tmux.keys('t', 'Enter');
    await until((y) => y.includes('PROMPT') && y.includes('to demo-work'), 'demo-work open');
    tmux.keys('t', 'Escape'); await until((y) => y.includes('NAVIGATE'), 'NAVIGATE');
    tmux.keys('t', 'Tab');
    await until((y) => y.includes('Enter its terminal'), 'the term tab');
    tmux.keys('t', 'Enter');
    await until((y) => y.includes('TERMINAL') && y.includes('live · work:2'), 'TERMINAL mode');
    tmux.type('t', 'ls -la'); tmux.keys('t', 'Enter');
    await until((y) => y.includes('› ls -la'), 'the typing, read back live from its pane');
    const keys = daemon.callsOf('agents.keys').map((c) => c.args);
    assert.deepEqual(keys.at(-1), { id: 's-work', keys: ['Enter'] });
    assert.deepEqual(keys.flatMap((a) => a.keys).join('|'), 'l|s|Space|-|l|a|Enter');
    daemon.held('s-work');
    tmux.type('t', 'y');
    await until((y) => y.includes("not typed: refused: this dialog is with the owner's delegate"), 'the refusal in the footer');
    assert.match(tmux.capture('t'), /TERMINAL/);
    tmux.keys('t', 'C-\\'); tmux.keys('t', 'Escape');
    await until((y) => y.includes('NAVIGATE') && !y.includes('typing into its terminal'), 'back to NAVIGATE');
  });
});

describe('the real `drover tui` answers a request its hook holds by its id (private tmux, fake daemon)', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let s, daemon, tmux;
  before(async () => {
    s = scratch();
    daemon = await startFakeDaemon({ herd: true, requests: true });
    daemon.writeState(s.p('state'));
    tmux = server(`drover-tui-test-${process.pid}-request`, testEnv(s));
    const r = tmux.run(['-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', '120', '-y', '40', process.execPath, BIN, 'tui']);
    assert.equal(r.status, 0, r.stderr);
  });
  after(async () => { tmux?.kill(); await daemon?.close(); s?.rm(); });
  const until = (pred, what) => waitFor(() => { const x = tmux.capture('t'); return pred(x) ? x : null; }, { what: `${what}\n--- screen ---\n${tmux.capture('t')}` });

  test('BLOCKED shows the request, y allows it by its id, and the board moves on', async () => {
    await until((y) => y.includes('NAVIGATE') && y.includes('demo-build'), 'the frame');
    tmux.keys('t', 'Enter');
    const x = await until((y) => y.includes('BLOCKED') && y.includes('Bash: npm test'), 'the request in place of the composer');
    assert.match(x, /# Run the suite once/);
    assert.match(x, /y allow {2}n deny/);
    tmux.keys('t', 'y');
    const call = await waitFor(() => daemon.callsOf('agents.answer').at(-1), { what: 'agents.answer' });
    assert.deepEqual(call.args, { id: 's-build', request: REQUEST.id, decision: 'allow' });
    await until((y) => y.includes('allowed Bash'), 'the receipt');
  });
});
