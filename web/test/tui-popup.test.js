// drover manager popup and keys (tui/popup.js): the plan (pure), the bindings snippet, and the real thing in nested
// private tmux servers: an outer server whose pane holds a client of an inner one (the stand-in for the owner's), so a
// popup has a client to open on. Nothing here talks to the user's tmux server or a real daemon.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync, symlinkSync, mkdirSync, lstatSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { parsePopupArgs, popupPlan, managerState, pidUnder, PID_OPTION, popupStyles, POPUP_STYLE, sessionFor, isManagerSession, socketOf, keysSnippet, conflicts, freeKeys, parseKeysArgs, configFile, configTargetProblem, writeAtomic, keysCli } from '../tui/popup.js';
import { startFakeDaemon, CAPTURE } from '../tui/test-support/fake-daemon.js';
import { hasTmux, scratch, testEnv, server, waitFor } from '../tui/test-support/tmux-harness.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drover');
const facts = (extra = {}) => ({ client: '/dev/ttys001', clientSession: 'work', origin: { session: 'work', windowId: '@12', paneId: '%40', label: 'work:3 editor' }, sessionExists: false, clientSize: { w: 200, h: 50 }, command: ['/node', '/drover'], socket: '/tmp/tmux-1/default', env: { DROVER_STATE: '/s', HOME: '/h' }, ...extra });

// An existing session whose pane runs the manager TUI (marker alive under the pane), or one tmux-resurrect restored.
const liveSession = (extra = {}) => ({ sessionExists: true, sessionThread: 'main', sessionPane: { dead: false, pid: 4100, command: 'node', start: '/node /drover tui --manager --from %40' }, tuiPid: 4100, tuiAlive: true, ...extra });
const restoredSession = (extra = {}) => ({ sessionExists: true, sessionThread: null, sessionPane: { dead: false, pid: 5200, command: 'zsh', start: "cat '/h/.tmux/resurrect/pane_contents/x'; exec /bin/zsh" }, tuiPid: null, tuiAlive: false, ...extra });

test('popup args: sizes, thread names, one way to pick a thread', () => {
  assert.deepEqual(parsePopupArgs([]), { width: '85%', height: '80%' });
  assert.deepEqual(parsePopupArgs(['--independent', '--width', '90%', '--height', '30', '--client', '/dev/ttys004', '--fresh']), { width: '90%', height: '30', independent: true, client: '/dev/ttys004', fresh: true });
  assert.throws(() => parsePopupArgs(['--independent', '--thread', 'x']), /one/);
  assert.throws(() => parsePopupArgs(['--thread', 'no spaces']), /thread/);
  assert.throws(() => parsePopupArgs(['--width', 'wide']), /percentage/);
  assert.throws(() => parsePopupArgs(['--client', "x'; rm"]), /client/);
  assert.throws(() => parsePopupArgs(['--bogus']), /unknown/);
});

test('session names come from the thread, tmux-safe and one per thread; $TMUX names the socket', () => {
  assert.equal(sessionFor('main'), 'drover-manager');
  assert.equal(sessionFor('ops'), 'drover-manager-ops', 'a name tmux takes as it is stays as it is');
  assert.match(sessionFor('win-@12'), /^drover-manager-win-12-[0-9a-f]{6}$/, 'no @ in a session name: set-option -t cannot find one');
  assert.match(sessionFor('ops:night.1'), /^drover-manager-ops_night_1-[0-9a-f]{6}$/);
  const names = ['ops.a', 'ops_a', 'ops:a', 'ops@a', 'opsa', 'win-@12', 'win-12', 'win-%12'].map(sessionFor);
  assert.equal(new Set(names).size, names.length, `threads that encode alike still get their own session: ${names.join(' ')}`);
  assert.ok(isManagerSession('drover-manager') && isManagerSession('drover-manager-win-12') && !isManagerSession('drover') && !isManagerSession('work'));
  assert.equal(socketOf({ TMUX: '/private/tmp/tmux-501/default,1234,0' }), '/private/tmp/tmux-501/default');
  assert.equal(socketOf({ TMUX: '/tmp/a,b/sock,1,2' }), '/tmp/a,b/sock');
  assert.equal(socketOf({}), null);
});

test('the shared manager: created detached at the popup size, options set, then attached inside display-popup', () => {
  const p = popupPlan(parsePopupArgs([]), facts());
  assert.equal(p.action, 'popup'); assert.equal(p.mode, 'shared'); assert.equal(p.thread, 'main'); assert.equal(p.session, 'drover-manager');
  const env = ['-e', 'DROVER_TUI_POPUP=shared', '-e', 'DROVER_TUI_SESSION=drover-manager', '-e', 'DROVER_STATE=/s'];
  const tui = ['/node', '/drover', 'tui', '--manager', '--from', '%40'];
  assert.deepEqual(p.before, [
    ['new-session', '-d', '-s', 'drover-manager', '-x', '168', '-y', '38', ...env, ...tui],
    ['set-option', '-t', '=drover-manager:', '@drover-thread', 'main'],
    ['set-option', '-t', '=drover-manager:', 'status', 'off'],
    ['set-option', '-t', '=drover-manager:', 'key-table', 'drover-manager'],
    ['set-option', '-t', '=drover-manager:', '@drover-from', '%40'],
  ]);
  assert.deepEqual(p.popup, ['display-popup', '-c', '/dev/ttys001', '-E', '-w', '85%', '-h', '80%', '-T', ' drover manager · shared ', 'env', '-u', 'TMUX', 'tmux', '-S', '/tmp/tmux-1/default', 'new-session', '-A', '-s', 'drover-manager', ...env, ...tui]);
  const again = popupPlan(parsePopupArgs([]), facts(liveSession()));
  assert.deepEqual(again.before.map((s) => s.slice(0, 4).join(' ')), ['set-option -t =drover-manager: status', 'set-option -t =drover-manager: key-table', 'set-option -t =drover-manager: @drover-from'], 'a live manager is set up again (an older one had root keys), told where it was opened from, and otherwise untouched');
  assert.equal(again.repair, undefined);
  const old = popupPlan(parsePopupArgs([]), facts(liveSession({ sessionThread: null })));
  assert.equal(old.action, 'popup', 'a shared session from before the mark ran main');
  assert.equal(old.repair, undefined);
});

test('the popup takes the terminal\'s colors, not tmux 3.8\'s grey theme, where the server knows -s and -S', () => {
  for (const v of ['3.3', '3.3a', '3.4', '3.8', 'next-3.9', 'openbsd-7.6', '4.0']) assert.ok(popupStyles(v), v);
  for (const v of ['3.2a', '3.1c', '2.9', null, '']) assert.ok(!popupStyles(v), String(v));
  const p = popupPlan(parsePopupArgs([]), facts({ version: '3.8' }));
  const at = p.popup.indexOf('-T');
  assert.deepEqual(p.popup.slice(at + 2, at + 2 + POPUP_STYLE.length), ['-s', 'bg=terminal,fg=terminal', '-S', 'bg=terminal,fg=terminal']);
  assert.ok(popupPlan(parsePopupArgs(['--fresh']), facts({ version: '3.8' })).popup.includes('bg=terminal,fg=terminal'), 'a fresh popup too');
  assert.ok(!popupPlan(parsePopupArgs([]), facts({ version: '3.2a' })).popup.includes('bg=terminal,fg=terminal'), 'an older server would refuse the flags');
});

test('a live manager session is reused only for the thread it holds', () => {
  const s = sessionFor('ops.a');
  assert.throws(() => popupPlan(parsePopupArgs(['--thread', 'ops.a']), facts(liveSession({ sessionThread: 'ops_a' }))), new RegExp(`${s} holds thread ops_a, not ops.a; end it \\(tmux kill-session -t =${s}\\)`));
  assert.throws(() => popupPlan(parsePopupArgs(['--thread', 'ops']), facts(liveSession({ sessionThread: null }))), /holds a manager from an older drover, not ops/);
  assert.throws(() => popupPlan(parsePopupArgs([]), facts(liveSession({ sessionThread: 'win-@3' }))), /holds thread win-@3, not main/);
  const ok = popupPlan(parsePopupArgs(['--thread', 'ops.a']), facts(liveSession({ sessionThread: 'ops.a' })));
  assert.deepEqual([ok.session, ok.before.map((x) => x[0])], [s, ['set-option', 'set-option', 'set-option']]);
  const made = popupPlan(parsePopupArgs(['--thread', 'ops.a']), facts());
  assert.deepEqual(made.before[1], ['set-option', '-t', `=${s}:`, '@drover-thread', 'ops.a'], 'a new session is marked with its thread');
});

test('managerState: the marked pid alive under the pane is the proof; a restored shell, a dead pane or a gone pid is not', () => {
  assert.deepEqual(managerState(liveSession()), { live: true });
  assert.match(managerState(restoredSession()).why, /runs zsh, not the manager, as after a tmux restore/);
  assert.match(managerState(restoredSession({ tuiPid: 31337 })).why, /manager \(pid 31337\) is not running in it; the pane runs zsh/, 'the options came back with the session, the process did not');
  assert.match(managerState(liveSession({ sessionPane: { dead: true, pid: 4100, command: 'node', start: '' } })).why, /pane is dead/);
  assert.match(managerState(liveSession({ tuiAlive: false })).why, /not running in it/, 'a marker whose pid is gone, in a pane that still runs something');
  assert.match(managerState(liveSession({ sessionPane: null })).why, /could not be read/);
  const marker = (command, start) => liveSession({ tuiPid: null, tuiAlive: false, sessionPane: { dead: false, pid: 1, command, start } });
  assert.deepEqual(managerState(marker('node', '"/node" "/drover" tui --manager --from %4')), { live: true }, 'a TUI from before the marker is judged by what its pane runs');
  assert.equal(managerState(marker('-zsh', '"/node" "/drover" tui --manager')).live, false, 'a shell, even one started as the manager, is not it');
  assert.equal(managerState(marker('node', 'sleep 600')).live, false);
});

test('a session that is not running the manager is repaired in place, never attached as it is', () => {
  const env = ['-e', 'DROVER_TUI_POPUP=shared', '-e', 'DROVER_TUI_SESSION=drover-manager', '-e', 'DROVER_STATE=/s'];
  const tui = ['/node', '/drover', 'tui', '--manager', '--from', '%40'];
  // The case seen on a real machine: tmux-resurrect restored drover-manager as `cat <screen>; exec zsh`, key-table and all.
  const p = popupPlan(parsePopupArgs([]), facts(restoredSession()));
  assert.equal(p.action, 'popup');
  assert.match(p.repair, /runs zsh, not the manager/);
  assert.deepEqual(p.before, [
    ['set-option', '-u', '-t', '=drover-manager:', PID_OPTION],
    ['respawn-pane', '-k', '-t', '=drover-manager:', ...env, ...tui],
    ['set-option', '-t', '=drover-manager:', '@drover-thread', 'main'],
    ['set-option', '-t', '=drover-manager:', 'status', 'off'],
    ['set-option', '-t', '=drover-manager:', 'key-table', 'drover-manager'],
    ['set-option', '-t', '=drover-manager:', '@drover-from', '%40'],
  ]);
  assert.ok(!p.before.some((x) => ['new-session', 'kill-session'].includes(x[0])), 'the session and its window stay');
  assert.match(p.popup.join(' '), /new-session -A -s drover-manager /, 'the popup attaches to it afterwards');
  // A dead pane (remain-on-exit), a marker whose process is gone, and a thread mark that belongs to another conversation.
  assert.match(popupPlan(parsePopupArgs([]), facts(liveSession({ sessionPane: { dead: true, pid: 9, command: 'node', start: '' } }))).repair, /dead/);
  assert.match(popupPlan(parsePopupArgs([]), facts(liveSession({ tuiAlive: false }))).repair, /not running in it/);
  const other = popupPlan(parsePopupArgs([]), facts(restoredSession({ sessionThread: 'win-@3' })));
  assert.ok(other.repair && other.before.some((x) => x[0] === 'set-option' && x[3] === '@drover-thread' && x[4] === 'main'), 'a stale session is re-marked for the thread asked for: nothing of it is kept');
  // The per-window session (--independent) is repaired the same way, with its own thread and session name.
  const ind = popupPlan(parsePopupArgs(['--independent']), facts(restoredSession({ sessionThread: 'win-@12' })));
  const name = sessionFor('win-@12');
  assert.equal(ind.session, name);
  assert.deepEqual(ind.before.map((x) => x[0]), ['set-option', 'respawn-pane', 'set-option', 'set-option', 'set-option', 'set-option']);
  assert.ok(ind.before.every((x) => x.includes(`=${name}:`)));
  assert.ok(ind.before[1].includes('--thread') && ind.before[1].includes('win-@12'));
  assert.ok(ind.before[1].includes('DROVER_TUI_POPUP=independent'));
  assert.equal(popupPlan(parsePopupArgs(['--thread', 'ops']), facts(liveSession({ sessionThread: 'ops' }))).repair, undefined);
  assert.equal(popupPlan(parsePopupArgs(['--fresh']), facts(restoredSession())).session, null, '--fresh never looks at a session');
});

test('pidUnder: the pid itself or a descendant of the pane process; a gone pid, a recycled one elsewhere in the tree, or nonsense is not', async () => {
  const parents = { 10: 5, 5: 2, 2: 1 };
  const ps = async (pid) => parents[pid] ?? null;
  assert.equal(await pidUnder(5, 5, ps), true);
  assert.equal(await pidUnder(10, 5, ps), true, 'under a wrapper shell');
  assert.equal(await pidUnder(10, 99, ps), false, 'a recycled pid that runs under something else');
  assert.equal(await pidUnder(77, 5, ps), false, 'gone');
  for (const bad of [0, 1, NaN, 'x', null]) assert.equal(await pidUnder(bad, 5, ps), false);
  assert.equal(await pidUnder(10, 0, ps), false);
});

test('keys --install never writes through a symlink, and writes atomically', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'drover-tui-keys-'));
  try {
    const xdg = path.join(dir, 'xdg'); const file = path.join(xdg, 'drover', 'manager.tmux.conf'); const victim = path.join(dir, 'tmux.conf');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(victim, 'set -g mouse on\n');
    symlinkSync(victim, file);
    assert.match(configTargetProblem(file), /is a symbolic link \(to .*tmux\.conf\); nothing is written through it/);
    const out = []; const errs = [];
    // TMUX_TMPDIR in the scratch dir and no TMUX: if anything reached tmux it would find no server, never the user's.
    const code = await keysCli(['--install'], { env: { HOME: dir, XDG_CONFIG_HOME: xdg, TMUX_TMPDIR: dir, PATH: process.env.PATH }, log: (x) => out.push(x), err: (x) => errs.push(x) });
    assert.equal(code, 1);
    assert.match(errs.join(''), /symbolic link.*Nothing changed/s);
    assert.equal(readFileSync(victim, 'utf8'), 'set -g mouse on\n', 'the link target is untouched');
    assert.ok(lstatSync(file).isSymbolicLink(), 'and the link is left as it was');
    rmSync(file);
    mkdirSync(file);
    assert.match(configTargetProblem(file), /not a regular file/);
    rmSync(file, { recursive: true });
    writeAtomic(file, 'one\n'); writeAtomic(file, 'two\n');
    assert.equal(readFileSync(file, 'utf8'), 'two\n');
    assert.deepEqual(readdirSync(path.dirname(file)), ['manager.tmux.conf'], 'no temp file left behind');
    assert.equal(configTargetProblem(file), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('independent, a named thread, fresh, and the toggle', () => {
  const ind = popupPlan(parsePopupArgs(['--independent']), facts());
  assert.deepEqual([ind.thread, ind.session, ind.mode], ['win-@12', sessionFor('win-@12'), 'independent']);
  assert.ok(ind.before[0].includes('--thread') && ind.before[0].includes('win-@12'));
  const th = popupPlan(parsePopupArgs(['--thread', 'ops']), facts());
  assert.deepEqual([th.thread, th.session, th.mode], ['ops', 'drover-manager-ops', 'thread']);
  const fresh = popupPlan(parsePopupArgs(['--fresh']), facts());
  assert.deepEqual(fresh.before, []);
  assert.deepEqual(fresh.popup.slice(-6), ['/node', '/drover', 'tui', '--manager', '--from', '%40'], 'the TUI straight in the popup');
  assert.deepEqual(popupPlan(parsePopupArgs([]), facts({ clientSession: 'drover-manager' })), { action: 'detach', argv: ['detach-client', '-t', '/dev/ttys001'] }, 'pressed inside a manager: hide it');
  assert.deepEqual(popupPlan(parsePopupArgs(['--independent']), facts({ client: null, clientSession: sessionFor('win-@12') })), { action: 'detach', argv: ['detach-client', '-s', `=${sessionFor('win-@12')}`] });
  assert.throws(() => popupPlan(parsePopupArgs([]), facts({ origin: null })), /no window/);
  const nopass = popupPlan(parsePopupArgs([]), facts({ env: {} }));
  assert.ok(!nopass.popup.some((a) => String(a).startsWith('DROVER_STATE=')), 'only variables that are set are passed');
});

test('the bindings snippet: run-shell with the client and pane, quoted for tmux and sh', () => {
  const s = keysSnippet({ command: ['/opt/node', '/home/alice/dir with space/drover'] });
  assert.match(s, /^bind-key g run-shell -b '"\/opt\/node" "\/home\/alice\/dir with space\/drover" manager popup --quiet --client "#\{client_name\}" --from "#\{pane_id\}"'$/m);
  assert.match(s, /^bind-key G run-shell -b '.* manager popup --independent --quiet --client "#\{client_name\}" --from "#\{pane_id\}"'$/m);
  assert.match(keysSnippet({ command: ['/n', '/a#b$c'] }), /"\/a##b\\\$c"/, 'tmux formats and sh expansions escaped');
  assert.throws(() => keysSnippet({ command: ["/it's"] }), /quote/);
  assert.throws(() => keysSnippet({ key: 'M', independentKey: 'M' }), /different/);
  assert.throws(() => keysSnippet({ key: 'Escape' }), /letter/);
  assert.deepEqual(parseKeysArgs(['--install', '--key', 'O', '--force']), { key: 'O', independentKey: 'G', install: true, force: true });
  assert.equal(configFile({ HOME: '/h' }), '/h/.config/drover/manager.tmux.conf');
  assert.equal(configFile({ HOME: '/h', XDG_CONFIG_HOME: '/x' }), '/x/drover/manager.tmux.conf');
});

test('conflicts: tmux defaults and our own bindings may be replaced, a binding someone chose may not', () => {
  const list = [
    'bind-key    -T prefix M       select-pane -M',
    'bind-key    -T prefix m       select-pane -m',
    'bind-key    -T prefix N       run-shell -b "drover manager popup --independent"',
    'bind-key -r -T prefix O       resize-pane -U',
    'bind-key    -T copy-mode M    send-keys -X x',
  ].join('\n');
  assert.deepEqual(conflicts(list, ['M', 'N']), []);
  assert.deepEqual(conflicts(list, ['O']), [{ key: 'O', binding: 'resize-pane -U' }]);
  assert.deepEqual(conflicts('bind-key    -T prefix g       switch-client -T move', ['g', 'G']), [], "tmux 3.8's own prefix + g (its move menu) may be replaced");
  const mine = 'bind-key    -T prefix M       set-option -g mouse \\; display-message "mouse: #{?mouse,on,off}"';
  assert.equal(conflicts(mine, ['M', 'N'])[0].key, 'M', 'a mouse toggle someone bound to prefix + M is protected');
  assert.deepEqual(freeKeys(`${list}\n${mine}`, 2), ['G', 'J']);
});

describe('real tmux: the bindings open, hide and reopen the manager; /look captures the window it came from', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let s, daemon, inner, outer, env;
  before(async () => {
    s = scratch();
    daemon = await startFakeDaemon();
    daemon.writeState(s.p('state'));
    env = testEnv(s);
    inner = server(`drover-tui-test-${process.pid}-in`, env);
    outer = server(`drover-tui-test-${process.pid}-out`, env);
    assert.equal(inner.run(['-f', '/dev/null', 'new-session', '-d', '-s', 'work', '-x', '150', '-y', '42', '-n', 'editor', 'sh', '-c', 'printf "editor window text\\n"; exec sleep 600']).status, 0);
    inner.run(['new-window', '-d', '-t', 'work', '-n', 'logs', 'sleep', '600']);
    assert.equal(outer.run(['-f', '/dev/null', 'new-session', '-d', '-s', 'o', '-x', '160', '-y', '45', 'env', '-u', 'TMUX', 'tmux', '-L', inner.name, 'attach', '-t', 'work']).status, 0);
    await waitFor(() => inner.run(['list-clients', '-F', '#{client_name}']).stdout.trim(), { what: 'the inner client' });
  });
  after(async () => { outer?.kill(); inner?.kill(); await daemon?.close(); s?.rm(); });
  const screen = () => outer.capture('o');
  const until = (pred, what) => waitFor(() => { const x = screen(); return pred(x) ? x : null; }, { what: `${what}\n--- screen ---\n${screen()}` });
  const cli = (...args) => spawnSync(process.execPath, [BIN, 'manager', ...args], { env: inner.paneEnv('%0'), encoding: 'utf8' });

  test('keys --install writes the snippet and loads it into the server it runs in', () => {
    const r = cli('keys', '--install');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(configFile(env)), 'the snippet file');
    assert.match(readFileSync(configFile(env), 'utf8'), /bind-key g run-shell/);
    assert.match(inner.run(['list-keys', '-T', 'prefix']).stdout, /^bind-key\s+-T prefix g\s+run-shell -b .*manager popup --quiet/m, 'tmux 3.7 lists nothing for list-keys -T prefix g: read the table');
    assert.match(r.stdout, /never edits ~\/\.tmux\.conf/);
    const busy = cli('keys', '--install', '--key', 'c');
    assert.equal(busy.status, 1, 'prefix + c (new-window) belongs to someone');
    assert.match(busy.stderr, /prefix \+ c is already bound to: new-window/);
  });

  test('prefix g opens the shared manager over the window; inside it, prefix g hides it; the draft is still there', async () => {
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    await until((x) => x.includes('drover manager · shared') && x.includes('thread main') && x.includes(daemon.url.replace(/^http:\/\/|\/$/g, '')), 'the popup on the fake daemon');
    assert.match(inner.run(['show-options', '-t', '=drover-manager:', '-qv', '@drover-from']).stdout, /^%0\s*$/, 'the window it came from');
    assert.match(inner.run(['show-options', '-t', '=drover-manager:', '-v', 'status']).stdout, /off/);
    outer.type('o', 'a draft that survives');
    await until((x) => x.includes('a draft that survives'), 'the draft');
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    await until((x) => !x.includes('drover manager · shared') && x.includes('editor window text'), 'the popup hidden');
    assert.match(inner.run(['list-sessions', '-F', '#{session_name} #{session_attached}']).stdout, /^drover-manager 0$/m, 'the manager keeps running, detached');
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    const x = await until((y) => y.includes('drover manager · shared') && y.includes('a draft that survives'), 'the same manager back');
    assert.ok(!x.includes('[0/0]'), 'nothing in view mode over it (the binding is quiet)');
  });

  test('/look captures the origin pane and goes with the next message; prefix G gives another window its own thread', async () => {
    outer.keys('o', 'C-u');   // drop the draft
    outer.type('o', '/look'); outer.keys('o', 'Enter');
    await until((x) => x.includes('attached 4 lines of tmux window work:0 "editor" (pane %0)'), '/look');
    assert.deepEqual(daemon.callsOf('tmux.capture').at(-1).args, { target: '%0', lines: 60 });
    outer.type('o', 'what is this?'); outer.keys('o', 'Enter');
    const call = await waitFor(() => daemon.callsOf('sessions.message').at(-1), { what: 'the message' });
    assert.equal(call.args.thread, 'main');
    assert.ok(call.args.text.startsWith('what is this?\n\n[tmux window work:0 "editor" (pane %0) on fakehost, last 4 lines]\n```\n'), call.args.text.slice(0, 120));
    assert.ok(call.args.text.includes(CAPTURE));
    await until((x) => x.includes('+ attached tmux window work:0 "editor" (pane %0) on fakehost, 4 lines'), 'the attachment shown as one line');
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    await until((x) => !x.includes('drover manager · shared'), 'hidden');
    outer.keys('o', 'C-b'); outer.keys('o', '1');
    await new Promise((r) => setTimeout(r, 300));
    outer.keys('o', 'C-b'); outer.keys('o', 'G');
    await until((x) => x.includes('drover manager · win-@1') && x.includes('thread win-@1'), 'the independent manager');
    const ind = sessionFor('win-@1');
    assert.ok(inner.run(['list-sessions', '-F', '#{session_name}']).stdout.split('\n').includes(ind), ind);
    assert.match(inner.run(['show-options', '-t', `=${ind}:`, '-qv', '@drover-from']).stdout, /^%1\s*$/);
    assert.match(inner.run(['show-options', '-t', `=${ind}:`, '-qv', '@drover-thread']).stdout, /^win-@1\s*$/, 'the session knows its thread');
    await waitFor(() => daemon.callsOf('sessions.transcript').some((c) => c.args.id === 'manager' && c.args.thread === 'win-@1'), { what: 'the independent thread read' });
    outer.keys('o', 'C-b'); outer.keys('o', 'G');
    await until((x) => !x.includes('drover manager · win-@1'), 'prefix G hides it too');
  });

  // Background colors of the cells on the row that holds `needle`, from capture-pane -e (SGR 40-47, 100-107, 48;...).
  const backgrounds = (needle) => {
    const line = outer.run(['capture-pane', '-e', '-p', '-t', 'o']).stdout.split('\n').find((l) => l.replace(/\x1b\[[0-9;:]*m/g, '').includes(needle)) ?? '';
    return [...line.matchAll(/\x1b\[([0-9;:]*)m/g)].flatMap((m) => m[1].split(';')).filter((p, i, all) => /^(4[0-7]|10[0-7])$/.test(p) || (p === '48' && all[i - 1] !== '38'));
  };

  test('the popup is drawn on the terminal\'s own background (tmux 3.8 greys a popup that does not say so)', async () => {
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    await until((x) => x.includes('drover manager · shared') && x.includes('thread main'), 'the popup');
    assert.deepEqual(backgrounds('manager · thread main'), [], 'no background on a plain row of the TUI inside the popup');
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    await until((x) => !x.includes('drover manager · shared'), 'hidden');
    const [maj, min] = inner.run(['display-message', '-p', '#{version}']).stdout.match(/(\d+)\.(\d+)/)?.slice(1).map(Number) ?? [0, 0];
    if (maj > 3 || (maj === 3 && min >= 8)) {
      // The control: the same capture sees the grey on a popup opened without -s, so the check above can fail.
      const client = inner.run(['list-clients', '-F', '#{client_name}']).stdout.trim().split('\n')[0];
      // display-popup returns only when the popup closes: start it in the background.
      spawn('tmux', ['-L', inner.name, 'display-popup', '-c', client, '-E', 'sh -c "echo plain popup row; sleep 30"'], { env, stdio: 'ignore', detached: true }).unref();
      await until((x) => x.includes('plain popup row'), 'a popup without -s');
      assert.notDeepEqual(backgrounds('plain popup row'), [], 'tmux 3.8 greys it');
      inner.run(['display-popup', '-C', '-c', client]);
      await until((x) => !x.includes('plain popup row'), 'closed');
    }
  });

  test('with the mouse on in tmux, a click inside the popup reaches the TUI', async () => {
    inner.run(['set-option', '-g', 'mouse', 'on']);
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    let x = await until((y) => y.includes('drover manager · shared') && y.includes('2 Agents'), 'the popup');
    const lines = x.split('\n'); const y = lines.findIndex((l) => l.includes('2 Agents'));
    outer.mouse('o', lines[y].indexOf('2 Agents') + 1, y);
    x = await until((z) => z.includes(' Herd ') && z.includes('ATTENTION'), 'Agents › Herd, by a click on its tab inside the popup');
    const subs = x.split('\n'); const sy = subs.findIndex((l) => l.includes(' Lanes '));
    outer.mouse('o', subs[sy].indexOf(' Lanes ') + 1, sy);
    x = await until((z) => z.includes('Select an agent'), 'the board, by a click on its sub-tab inside the popup');
    const w = x.split('\n'); const r = w.findIndex((l) => l.includes('demo-work'));
    outer.mouse('o', w[r].indexOf('demo-work'), r);
    await until((z) => z.includes('demo-work  claude on'), 'a strip selected by a click inside the popup');
    const t = x.split('\n'); const m = t.findIndex((l) => l.includes('1 Manager'));
    outer.mouse('o', t[m].indexOf('1 Manager') + 1, m);
    await until((z) => z.includes('thread main'), 'back to the manager');
    outer.keys('o', 'C-b'); outer.keys('o', 'g');
    await until((z) => !z.includes('drover manager · shared'), 'hidden');
    inner.run(['set-option', '-g', 'mouse', 'off']);
  });

  // The popup holds a second client of the owner's server, so the owner's root-table keys reached it: Alt+s bound to
  // switch-client -n (a phone-friendly session cycle) moved the popup's own client off the manager and onto another
  // session, which then showed inside the manager's frame. Esc then s within escape-time is the same key.
  test('keys the owner bound in the root table (Alt+s switch-client) do not move the popup off the manager', async () => {
    inner.run(['bind-key', '-n', 'M-s', 'switch-client', '-n']);
    inner.run(['bind-key', '-n', 'M-h', 'previous-window']);
    const sessionsOfClients = () => inner.run(['list-clients', '-F', '#{session_name}']).stdout.split('\n').filter(Boolean).sort();
    try {
      outer.keys('o', 'C-b'); outer.keys('o', 'g');
      await until((x) => x.includes('drover manager · shared') && x.includes('thread main'), 'the popup');
      assert.deepEqual(sessionsOfClients(), ['drover-manager', 'work'], 'the popup client is on the manager');
      outer.keys('o', 'M-s'); outer.keys('o', 'M-s'); outer.keys('o', 'M-h');
      await new Promise((r) => setTimeout(r, 400));
      assert.deepEqual(sessionsOfClients(), ['drover-manager', 'work'], 'Alt+s and Alt+h left the popup client where it was');
      assert.ok(screen().includes('thread main'), `the manager still shows\n--- screen ---\n${screen()}`);
      outer.keys('o', 'C-b'); outer.keys('o', 'g');
      await until((x) => !x.includes('drover manager · shared'), 'prefix g still hides it');
      assert.deepEqual(sessionsOfClients(), ['work'], 'the popup client is gone');
      outer.keys('o', 'M-s');
      await waitFor(() => inner.run(['list-clients', '-F', '#{session_name}']).stdout.includes('drover-manager') || null, { what: 'outside the popup, Alt+s still switches sessions' });
      inner.run(['switch-client', '-t', '=work']);
    } finally {
      inner.run(['unbind-key', '-n', 'M-s']); inner.run(['unbind-key', '-n', 'M-h']);
    }
  });
});

// The case seen on a real machine: tmux-resurrect restored the manager's session as a pane running
// `cat <old screen>; exec zsh`, with its options. Real tmux, a real TUI on a fake daemon: the plan from the CLI's own
// facts repairs it (respawn-pane), the TUI then marks its pid, and the next plan reuses that session untouched.
describe('real tmux: a manager session tmux-resurrect restored as a shell is repaired, a live one is reused', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let s, daemon, srv;
  before(async () => {
    s = scratch();
    daemon = await startFakeDaemon();
    daemon.writeState(s.p('state'));
    srv = server(`drover-tui-test-${process.pid}-rs`, testEnv(s));
    assert.equal(srv.run(['-f', '/dev/null', 'new-session', '-d', '-s', 'work', '-x', '150', '-y', '42', '-n', 'editor', 'sleep', '600']).status, 0);
  });
  after(async () => { srv?.kill(); await daemon?.close(); s?.rm(); });
  const plan = (...args) => {
    const r = spawnSync(process.execPath, [BIN, 'manager', 'popup', '--dry-run', '--from', '%0', ...args], { env: srv.paneEnv('%0'), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const opt = (session, name) => srv.run(['show-options', '-t', `=${session}:`, '-qv', name]).stdout.trim();
  const pane = (session, f) => srv.run(['list-panes', '-t', `=${session}:`, '-F', `#{${f}}`]).stdout.trim();
  const restore = (session, thread) => {
    // What tmux-resurrect makes: a shell that first prints the saved screen, in a session that still has its options.
    assert.equal(srv.run(['new-session', '-d', '-s', session, '-x', '150', '-y', '42', `printf 'the old screen\\n'; exec sh`]).status, 0);
    srv.run(['set-option', '-t', `=${session}:`, '@drover-thread', thread]);
    srv.run(['set-option', '-t', `=${session}:`, '@drover-tui-pid', '999999']);
    srv.run(['set-option', '-t', `=${session}:`, 'key-table', 'drover-manager']);
  };
  const apply = (p) => { for (const step of p.before) assert.equal(srv.run(step).status, 0, `tmux ${step.join(' ')}`); };

  for (const [what, args, session, thread] of [['the shared manager', [], 'drover-manager', 'main'], ['a window\'s own manager', ['--independent'], sessionFor('win-@0'), 'win-@0']]) {
    test(`${what}: a restored shell is repaired in place, then reused untouched`, async () => {
      restore(session, thread);
      const first = plan(...args);
      assert.match(first.repair, /not running in it|not the manager/, JSON.stringify(first.repair));
      assert.equal(first.before[1][0], 'respawn-pane');
      apply(first);
      // The TUI is what the pane runs now, and says so: its own pid, alive under the pane's process.
      await waitFor(() => /^\d+$/.test(opt(session, '@drover-tui-pid')) && opt(session, '@drover-tui-pid') !== '999999' || null, { what: `the TUI to mark ${session}` });
      assert.equal(pane(session, 'pane_dead'), '0');
      assert.equal(opt(session, '@drover-thread'), thread);
      assert.equal(opt(session, 'status'), 'off');
      await waitFor(() => srv.capture(`=${session}:`).includes(`thread ${thread}`) || null, { what: `the manager TUI on screen in ${session}\n${srv.capture(`=${session}:`)}` });
      assert.ok(!srv.capture(`=${session}:`).includes('exec sh'));
      // Reused: the plan has no repair, and applying it leaves the same process in the pane.
      const pid = pane(session, 'pane_pid');
      const again = plan(...args);
      assert.equal(again.repair, undefined, JSON.stringify(again));
      assert.ok(!again.before.some((x) => x[0] === 'respawn-pane' || x[0] === 'new-session'));
      apply(again);
      assert.equal(pane(session, 'pane_pid'), pid, 'the live manager was not restarted');
      assert.equal(pane(session, 'pane_dead'), '0');
    });
  }

  test('a session whose manager exited and left a dead pane is repaired, and the owner\'s other sessions are never touched', async () => {
    const session = sessionFor('ops');
    assert.equal(srv.run(['new-session', '-d', '-s', session, '-x', '150', '-y', '42', 'sleep', '600']).status, 0);
    srv.run(['set-option', '-w', '-t', `=${session}:`, 'remain-on-exit', 'on']);
    srv.run(['set-option', '-t', `=${session}:`, '@drover-thread', 'ops']);
    process.kill(Number(pane(session, 'pane_pid')), 'SIGKILL');
    await waitFor(() => pane(session, 'pane_dead') === '1' || null, { what: 'the pane to die' });
    const before = srv.run(['list-sessions', '-F', '#{session_name} #{session_windows}']).stdout.split('\n').filter((l) => l && !l.startsWith(session)).sort();
    const p = plan('--thread', 'ops');
    assert.match(p.repair, /dead/);
    apply(p);
    await waitFor(() => pane(session, 'pane_dead') === '0' && /^\d+$/.test(opt(session, '@drover-tui-pid')) || null, { what: 'a living manager' });
    const after = srv.run(['list-sessions', '-F', '#{session_name} #{session_windows}']).stdout.split('\n').filter((l) => l && !l.startsWith(session)).sort();
    assert.deepEqual(after, before, 'no other session was created, killed or changed');
  });
});
