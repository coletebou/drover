// End to end: the real `drover tui` in a private tmux server (160x45) against a fake daemon (synthetic data). Keys go
// in with send-keys, assertions read capture-pane and the calls the daemon received.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeDaemon, HASH, REPLY, OWNER_ACTOR } from '../tui/test-support/fake-daemon.js';
import { hasTmux, scratch, testEnv, server, waitFor } from '../tui/test-support/tmux-harness.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drover');
const count = (hay, needle) => hay.split(needle).length - 1;
/**
 * Where needle is on a captured screen (column and row from 0), searching from row `from` and column `minX` (the main
 * pane starts right of the sidebar: MAIN at 160 columns); the first match.
 */
const at = (screen, needle, from = 0, minX = 0) => { const lines = screen.split('\n'); for (let y = from; y < lines.length; y++) { const x = lines[y].indexOf(needle, minX); if (x >= 0) return { x, y }; } throw new Error(`${needle} is not on the screen:\n${screen}`); };
const MAIN = 31;   // the sidebar (30 columns) and its rule
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// The pane runs the TUI under this wrapper, which writes its exit code (or signal) to a file: tmux only knows a dead
// pane's status once it has reaped the child, and on some hosts (GitHub-hosted Ubuntu) #{pane_dead_status} stays empty.
const RECORD_EXIT = "const r = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' }); require('node:fs').writeFileSync(process.env.DROVER_TUI_EXIT_FILE, String(r.status ?? r.signal))";

function start(mode) {
  const ctx = {};
  before(async () => {
    ctx.s = scratch();
    ctx.daemon = await startFakeDaemon({ mode });
    ctx.daemon.writeState(ctx.s.p('state'));
    ctx.exitFile = ctx.s.p('tui-exit');
    ctx.tmux = server(`drover-tui-test-${process.pid}-${mode}`, testEnv(ctx.s, { DROVER_TUI_EXIT_FILE: ctx.exitFile }));
    const r = ctx.tmux.run(['-f', '/dev/null', 'new-session', '-d', '-s', 't', '-x', '160', '-y', '45', process.execPath, '-e', RECORD_EXIT, BIN, 'tui']);
    assert.equal(r.status, 0, r.stderr);
    ctx.tmux.run(['set-option', '-t', 't', 'remain-on-exit', 'on']);
    ctx.screen = () => ctx.tmux.capture('t');
    ctx.until = (pred, what) => waitFor(() => { const s = ctx.screen(); return pred(s) ? s : null; }, { what: `${what}\n--- screen ---\n${ctx.screen()}` });
  });
  after(async () => { ctx.tmux?.kill(); await ctx.daemon?.close(); ctx.s?.rm(); });
  return ctx;
}

describe('drover tui against a current daemon', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const c = start('new');

  test('the first frame: the manager view, the waiting strip with its keys, the conversation', async () => {
    const s = await c.until((x) => x.includes('thread main') && x.includes('demo-build'), 'the manager view');
    assert.match(s, /1 Manager/);
    assert.match(s, /1 waiting/);
    assert.match(s, /Do you want to proceed\?/);
    assert.match(s, /Enter approve \(1\)/);
    // The intended behaviour changed: the TUI also subscribes to `activity` (one-session live state).
    assert.ok(c.daemon.callsOf('stream').some((x) => x.args.topics === 'board,alerts,turn,manager,mutation,focus,activity'), 'subscribed with the TUI topics');
  });

  test('a message to the manager goes out async on thread main, and the streamed reply lands once', async () => {
    c.tmux.type('t', 'who is waiting on me?');
    c.tmux.keys('t', 'Enter');
    const call = await waitFor(() => c.daemon.callsOf('sessions.message').at(-1), { what: 'sessions.message' });
    assert.deepEqual(call.args, { id: 'manager', text: 'who is waiting on me?', wait: false, thread: 'main' });
    // The main pane is narrower beside the sidebar: the reply wraps there.
    const s = await c.until((x) => x.includes('asked about fixtures.') && !x.includes('▍'), 'the whole reply');
    assert.equal(count(s, 'Two sessions are waiting on you'), 1, 'the final reply replaced the streamed one');
    assert.equal(count(s, 'who is waiting on me?'), 1, 'the echo and the turn event are one turn');
    assert.ok(!s.includes(OWNER_ACTOR), `the turn the daemon records as its owner (${OWNER_ACTOR}) reads as you`);
    assert.ok(REPLY.startsWith('Two sessions'));
  });

  test('the board shows the waiting strip; a digit on the selected strip calls sessions.answer with the key and the hash', async () => {
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', '2');
    await c.until((x) => x.includes('Waiting on you') && x.includes('Working') && x.includes('Select an agent'), 'the board');
    c.tmux.keys('t', '1');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(c.daemon.callsOf('sessions.answer').length, 0, 'with nothing selected a digit answers nothing');
    assert.ok(!c.screen().includes('Select an agent'), 'it switched to the manager view instead');
    c.tmux.keys('t', '2');
    await c.until((x) => x.includes('Select an agent'), 'back on the board');
    c.tmux.keys('t', 'j');
    await c.until((x) => x.includes('1-3 pick') && x.includes("Yes, and don't ask again"), 'the selected strip with its dialog');
    c.tmux.keys('t', '1');
    const call = await waitFor(() => c.daemon.callsOf('sessions.answer').at(-1), { what: 'sessions.answer' });
    assert.deepEqual(call.args, { id: 's-build', key: '1', expect: HASH });
    await c.until((x) => x.includes('pressed 1 on demo-build'), 'the confirmation');
  });

  // The intended behaviour changed with the one-session frame: a session opens in PROMPT with chat and term tabs and
  // one line per tool call; Esc twice goes to the sidebar (the session stays shown); Tab moves the focus, so the
  // workspaces are digits here.
  test('workspaces switch with digits, sub-views with < and >; a session opens with its chat, one line per tool call', async () => {
    c.tmux.keys('t', 'j');   // demo-work: not waiting, so digits switch workspaces again
    await c.until((x) => x.includes('▌◐ demo-work') || x.includes('demo-work  claude on'), 'demo-work selected');
    c.tmux.keys('t', 'Enter');
    let s = await c.until((x) => / chat {3}term /.test(x) && x.includes('→ Read ~/code/demo/src/parser.js') && x.includes('$ npm test'), 'the session chat');
    assert.match(s, / PROMPT /, 'opening a session lands in the prompt');
    assert.ok(c.daemon.callsOf('follow').some((x) => x.args.id === 's-work' && x.args.on === true), 'the transcript is followed for turn events');
    c.tmux.keys('t', 'Escape'); await pause(120); c.tmux.keys('t', '['); await pause(80); c.tmux.keys('t', 'Enter');
    s = await c.until((x) => x.includes('┃ 1 failing: parser keeps line numbers'), 'the call expanded into a block with its output');
    assert.match(s, / NAVIGATE /);
    c.tmux.keys('t', 'Escape');
    s = await c.until((x) => /NAVIGATE\s+j k move/.test(x), 'Esc again: the sidebar has the keys');
    c.tmux.keys('t', '2');
    await c.until((x) => x.includes('Waiting on you') && x.includes(' Lanes '), 'a digit: Agents › Lanes');
    c.tmux.keys('t', '>');
    s = await c.until((x) => / Sessions {2}on fakehost {2}\d+ live/.test(x) && /│.claude +demo-work/.test(x), 'Agents › List, loaded (the sidebar always names demo-work)');
    assert.match(s.split('\n').find((l) => l.slice(MAIN - 1).startsWith('│▌')) ?? '', /demo-work/, `the agent selected in Lanes is the row selected in List\n${s}`);
    c.tmux.keys('t', '>');
    s = await c.until((x) => / Tmux {2}on fakehost/.test(x), 'Agents › Windows');
    c.tmux.keys('t', '3');
    s = await c.until((x) => x.includes('Prompts · Mine') && x.includes('Make the demo parser keep line numbers'), 'Prompts, by its digit');
    c.tmux.keys('t', '6'); c.tmux.keys('t', 'Escape');   // Find opens on Search, which types its query: stop typing
    c.tmux.keys('t', '>'); c.tmux.keys('t', '>');
    s = await c.until((x) => x.includes('a synthetic note'), 'Find › Events');
    c.tmux.keys('t', '?');
    // The help opens on the section for the view it was asked from (Find, here); the key tables come first in it.
    s = await c.until((x) => x.includes('Keys') && x.includes('the truth file, newest first'), 'help, on the Find section');
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', '1');
    await c.until((x) => x.includes('thread main'), 'back to the manager');
  });

  test('the mouse: tabs, a strip picked then opened, session tabs, the wheel, a footer hint, a dialog answered by a second click', async () => {
    let s = await c.until((x) => x.includes('thread main'), 'the manager');
    c.tmux.mouse('t', at(s, '2 Agents').x + 1, 0);
    s = await c.until((x) => / Tmux {2}on fakehost/.test(x), 'Agents, by a click on its tab: the sub-view it showed last');
    c.tmux.mouse('t', at(s, ' Lanes ').x + 1, 1);
    s = await c.until((x) => x.includes('Waiting on you') && x.includes('Esc clear'), 'Lanes, by a click on its sub-tab (the agent selected before is carried, not armed)');
    c.tmux.keys('t', 'Escape');
    s = await c.until((x) => x.includes('Select an agent'), 'nothing selected');
    c.tmux.mouse('t', 60, 6, 65); c.tmux.mouse('t', 60, 6, 64);
    await pause(250);
    assert.ok(c.screen().includes('Select an agent'), 'the wheel selects no strip');
    const work = at(s, 'demo-work', 2, MAIN);
    c.tmux.mouse('t', work.x, work.y);
    s = await c.until((x) => x.includes('demo-work  claude on'), 'demo-work selected by a click');
    c.tmux.mouse('t', work.x, work.y);
    s = await c.until((x) => / chat {3}term /.test(x) && x.includes('→ Read'), 'opened by a second click');
    // At 160 columns the details panel is drawn (no info tab); a click on a section's heading folds it.
    assert.match(s, /id\s+s-work/, 'the details panel names the session');
    c.tmux.mouse('t', at(s, '▼ Session').x + 2, at(s, '▼ Session').y);
    s = await c.until((x) => x.includes('▶ Session') && !/id\s+s-work/.test(x), 'the section folded by a click');
    c.tmux.mouse('t', at(s, '▶ Session').x + 2, at(s, '▶ Session').y);
    s = await c.until((x) => /id\s+s-work/.test(x), 'and open again');
    c.tmux.mouse('t', at(s, '6 Find').x + 1, 0);
    s = await c.until((x) => x.includes('a synthetic note'), 'Find › Events (shown there last), from inside a session');
    c.tmux.mouse('t', at(s, '/ filter', 44).x, 44);
    s = await c.until((x) => x.includes('filter: ▍'), 'filtering, by a click on the / hint');
    c.tmux.mouse('t', at(s, 'Esc clear', 44).x + 4, 44);
    s = await c.until((x) => !x.includes('filter:'), 'Esc, clicked, ends it');
    c.tmux.mouse('t', 2, 0);
    s = await c.until((x) => x.includes('Commands') && x.includes('Go to Agents'), 'the palette, by a click on the name');
    c.tmux.mouse('t', 0, 43);
    s = await c.until((x) => !x.includes('Go to Agents'), 'a click outside closes it');
    c.tmux.mouse('t', at(s, '1 Manager').x + 1, 0);
    s = await c.until((x) => x.includes('thread main') && x.includes('3 No'), 'the manager with the waiting dialog');
    const before = c.daemon.callsOf('sessions.answer').length;
    const no = at(s, '3 No');
    c.tmux.mouse('t', no.x + 2, no.y);
    await c.until((x) => x.includes('click 3 again'), 'the first click picks the strip');
    await pause(250);
    assert.equal(c.daemon.callsOf('sessions.answer').length, before, 'and presses nothing');
    c.tmux.mouse('t', no.x + 2, no.y);
    const call = await waitFor(() => c.daemon.callsOf('sessions.answer').slice(before)[0], { what: 'sessions.answer from the second click' });
    assert.deepEqual(call.args, { id: 's-build', key: '3', expect: HASH });
    s = await c.until((x) => x.includes('pressed 3 on demo-build'), 'the confirmation');
    const lines = s.split('\n'); const box = { x: MAIN, y: lines.findLastIndex((l) => l.slice(MAIN).startsWith('›')) };   // the composer
    c.tmux.mouse('t', box.x + 4, box.y);   // back to typing: a click on the composer
    await pause(150);
    c.tmux.type('t', 'typed after a click');
    await c.until((x) => x.includes('│› typed after a click'), 'the composer has the focus');
    c.tmux.keys('t', 'C-u'); c.tmux.keys('t', 'Escape');   // as the test before left it: not typing
  });

  test('seven workspaces and a sub-tab row; hover follows motion reports; Prompts list and detail; the Wall in colour', async () => {
    // A toast sits top right of the main pane for a few seconds (on the sub-tab row's question): wait it out.
    let s = await c.until((x) => x.includes('thread main') && /Manager\s+What should I do next\?/.test(x.split('\n')[1]), 'the manager, its sub-tab row clear of toasts');
    const lines = s.split('\n');
    assert.match(lines[0], /1 Manager\s+2 Agents\s+3 Prompts\s+4 Work\s+5 Fleet\s+6 Find\s+7 Settings/);
    assert.match(lines[1], /Manager\s+What should I do next\?/, 'the sub-tab row');
    // Hover: the pointer over a tab tints it (its background changes), and moves elsewhere take the tint away.
    const tab = at(s, '4 Work');
    const bgAt = (screen, needle) => { const row = screen.split('\n').find((l) => l.replace(/\x1b\[[0-9;]*m/g, '').includes(needle)) ?? ''; const i = row.indexOf(needle); return (row.slice(0, i).match(/\x1b\[[0-9;]*m/g) ?? []).join(''); };
    const before = bgAt(c.tmux.captureEscapes('t'), ' 4 Work ');
    c.tmux.move('t', tab.x + 1, 0);
    await waitFor(() => bgAt(c.tmux.captureEscapes('t'), ' 4 Work ') !== before, { what: 'the hover tint on the tab' });
    c.tmux.move('t', 20, 20);
    await waitFor(() => bgAt(c.tmux.captureEscapes('t'), ' 4 Work ') === before, { what: 'the tint gone when the pointer leaves' });
    assert.ok(c.screen().includes('thread main'), 'hovering a tab goes nowhere');
    // Prompts: newest first, the detail with the verbatim text; hovering a row previews it in the bottom bar.
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', '3');
    s = await c.until((x) => x.includes('Prompts · Mine') && x.includes('Keep the old API:'), 'Prompts with the detail');
    assert.match(s, /when host\s+engine\s+session\s+via\s+text/);
    assert.ok(c.daemon.callsOf('prompts.list').some((x) => x.args.who === 'mine'), 'Mine asks for what a person sent');
    const row = at(s, 'write the release notes (#2)');
    c.tmux.move('t', row.x, row.y);
    await c.until((x) => x.split('\n')[44].trimEnd().endsWith('write the release notes (#2)'), 'the hovered prompt previewed in the bottom bar');
    // The Wall: tiles with the pane in colour (the fake pane's green tick).
    c.tmux.keys('t', '2');
    s = await c.until((x) => x.includes(' Lanes '), 'Agents');
    c.tmux.mouse('t', at(s, ' Lanes ', 1).x + 1, 1);   // its first sub-tab (Lanes) by a click
    s = await c.until((x) => x.includes('Waiting on you'), 'Lanes');
    c.tmux.mouse('t', at(s, ' Wall ', 1).x + 1, 1);
    s = await c.until((x) => x.includes(' Wall  1 waiting · 1 working · 1 idle   Active 3') && x.includes('✗ 1 failing'), 'the Wall with captured panes');
    await c.until((x) => x.includes('Done. The parser keeps line numbers now'), 'the last reply of the agent with no pane');
    assert.ok(c.daemon.callsOf('tmux.captureMany').some((x) => x.args.escapes === true && x.args.targets.includes('work:1') && x.args.targets.includes('work:2')), 'one captureMany for both panes');
    assert.match(c.tmux.captureEscapes('t'), /\x1b\[[0-9;]*(32|38;5;\d+|38;2;13;188;121)[0-9;]*m✓/, 'the tick in green');
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', '1');
    await c.until((x) => x.includes('thread main'), 'back to the manager');
  });

  test('/settings, /model and /effort: DEFAULT vs EFFECTIVE, an override that belongs to its thread, a refusal that changes nothing', async () => {
    const chats = c.daemon.callsOf('sessions.message').length;
    c.tmux.keys('t', 'i');
    c.tmux.type('t', '/settings'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('DEFAULT   fake/manager at max effort') && x.includes('EFFECTIVE fake/manager at max effort in the main conversation') && x.includes('OVERRIDE  none'), '/settings');
    c.tmux.type('t', '/model small'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('model is now set for this conversation only') && x.includes('OVERRIDE  active here: model fake/small'), '/model small');
    c.tmux.type('t', '/think ultra'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('does not take effort ultra; it takes low, medium, high'), 'the refusal');
    assert.deepEqual(c.daemon.callsOf('openclaw.settings.set').map((x) => x.args), [{ scope: 'session', model: 'small', thread: 'main' }, { scope: 'session', effort: 'ultra', thread: 'main' }]);
    c.tmux.type('t', '/thread side'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('thread side'), 'the side thread');
    c.tmux.type('t', '/settings'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('EFFECTIVE fake/manager at max effort in thread side'), 'the side thread inherits the defaults');
    assert.equal(c.daemon.callsOf('openclaw.settings').at(-1).args.thread, 'side');
    c.tmux.type('t', '/thread main'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('thread main (shared by every client)'), 'back on main');
    c.tmux.type('t', '/model default'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('model is now set for this conversation only') && x.includes('OVERRIDE  none'), '/model default clears it');
    assert.deepEqual(c.daemon.callsOf('openclaw.settings.set').at(-1).args, { scope: 'session', model: 'default', thread: 'main' });
    c.tmux.type('t', '/help'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('/model') && x.includes('/effort') && x.includes('/settings'), '/help lists them');
    assert.equal(c.daemon.callsOf('sessions.message').length, chats, 'none of it was sent to the manager as a message');
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', 'Escape');   // the help sheet, then the text box: back to the keys, as the next test expects
  });

  test('slash commands: /status and /threads answer inline; q quits and gives the terminal back', async () => {
    c.tmux.keys('t', 'i');
    c.tmux.type('t', '/status'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('manager on fakehost (writes as manager-test)') && x.includes('$0.12 today'), '/status');
    c.tmux.type('t', '/threads'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('threads, newest first'), '/threads');
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', 'q');
    const exit = await waitFor(() => (existsSync(c.exitFile) ? readFileSync(c.exitFile, 'utf8') : null), { what: { toString: () => `the TUI to exit\n--- screen ---\n${c.screen()}` } });
    assert.equal(exit, '0', 'the TUI exits 0');
    assert.ok(!c.screen().includes('thread main'), 'the alternate screen is gone');
  });
});

describe('drover tui against a daemon from before the UX overhaul', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const c = start('old');

  test('the board comes from fleet.summary and a digit falls back to tmux.answer; the manager answers in the call', async () => {
    await c.until((x) => x.includes('thread main'), 'the manager view');
    c.tmux.type('t', 'echo still here'); c.tmux.keys('t', 'Enter');
    await c.until((x) => x.includes('still here') && count(x, 'still here') === 2, 'the blocking reply');
    c.tmux.keys('t', 'Escape'); c.tmux.keys('t', '2');
    await c.until((x) => x.includes('fleet.summary: this daemon has no native.board') && x.includes('demo-build'), 'the fallback board');
    // The alerts the fallback board needs are read alone, not with the whole truth file.
    const st = await waitFor(() => c.daemon.callsOf('events.state').at(0), { what: 'events.state for the alerts' });
    assert.deepEqual(st.args, { keys: ['notifies'] });
    c.tmux.keys('t', 'j');
    await c.until((x) => x.includes('1-2 pick'), 'keys derived from the dialog');
    c.tmux.keys('t', '2');
    const call = await waitFor(() => c.daemon.callsOf('tmux.answer').at(-1), { what: 'tmux.answer' });
    assert.deepEqual(call.args, { target: 'work:1', key: '2', expect: HASH });
    assert.equal(c.daemon.callsOf('sessions.answer').length, 1, 'sessions.answer was tried once');
    await c.until((x) => x.includes('pressed 2 on demo-build') && x.includes('(tmux.answer)'), 'the confirmation');
  });
});
