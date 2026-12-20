import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod } from 'node:fs/promises';
import { realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyScreen, dialogSummary, heldMessage, assertTarget, assertName, keyFitsDialog, tmuxArg, listWindows, listPanes, listSessions, SEP, screenHash, capture, captureMany, stripAnsi, CAPTURE_MANY_MAX } from '../core/tmux.js';
import { hasTmux, startPrivateTmux } from './private-tmux.js';
import { withoutSidePane, inputBox as boxOf, answer as answerDialog, newWindow, dialogRegion } from '../core/tmux.js';
import { WIDTH, PANE, PANE_LATER, DIALOG, dialogScreen, dialogAlone, idleScreen } from './docked-screen.js';
import { bashDialog, writeDialog, questionDialog, conversation, planDialog, importsDialog } from './dialog-screens.js';

test('assertTarget accepts tmux target forms and rejects shell-ish input', () => {
  for (const ok of ['agents:30', 'agents:@68.%73', 'films:1', '=main:2', '%5', 'fleet-channel-merge:1']) assert.equal(assertTarget(ok), ok);
  for (const bad of ['', 'a b', 'x;rm', 'a`b`', 'a\nb', '$(x)', 'x'.repeat(200)]) assert.throws(() => assertTarget(bad));
});

test('assertName rejects separators', () => {
  assert.equal(assertName('agents'), 'agents');
  assert.throws(() => assertName('a:b'));
  assert.throws(() => assertName('a b'));
});

test('AskUserQuestion: the review screen is a dialog, and a dialog drawn twice in the scrollback lists its options once', () => {
  const review = `\n ←  ☒ Fixtures  ☒ Scope  ✔ Submit  →\n\n Review your answers\n\n  ● Should the review cover the fixtures?\n    → Yes, all of them\n\n Ready to submit your answers?\n\n ❯ 1. Submit answers\n   2. Cancel`;
  assert.equal(classifyScreen(review).state, 'dialog');
  assert.deepEqual(dialogSummary(review).options.map((o) => o.label), ['Submit answers', 'Cancel']);
  const q = ' Which fixtures?\n ❯ 1. All\n   2. New ones\n\n Enter to select · Esc to cancel';
  assert.deepEqual(dialogSummary(`${q}\n\n${q.replace('❯ 1', '  1').replace('   2', ' ❯ 2')}`).options.map((o) => [o.n, o.selected]), [[1, false], [2, true]]);
});

test('classifyScreen: an answered dialog left in the scrollback above the live prompt is not a dialog', () => {
  const dialog = ' Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel';
  const idle = 'Done. The tests pass.\n\n╭──────────╮\n│ >        │\n╰──────────╯\n  ? for shortcuts                bypass permissions on';
  assert.equal(classifyScreen(`${dialog}\n${idle}`).state, 'idle');
  assert.equal(classifyScreen(`${dialog}\n⏺ Bash(npm test)\n✻ Running… (3s · esc to interrupt)`).state, 'busy');
  assert.equal(classifyScreen(`✻ Thinking… (esc to interrupt)\n${dialog}`).state, 'dialog', 'a spinner above a live dialog does not hide it');
  assert.equal(classifyScreen(`${idle}\n${dialog}`).state, 'dialog', 'a new dialog under an old prompt is live');
  const newPrompt = 'Done.\n────────────\n❯ \n────────────\n  model · 11% context';
  assert.equal(classifyScreen(`${dialog}\n${newPrompt}`).state, 'idle', 'the 2.1.3xx bare ❯ prompt counts as live');
  const held = ' Held message from another session\n Another Claude session sent a message: from demo-review\n ❯ 1. Deliver\n   2. Drop\n Esc to cancel';
  assert.ok(heldMessage(held));
  assert.equal(heldMessage(`${held}\n${newPrompt}`), null, 'a held message already handled is history');
});

test('classifyScreen: idle recap mentioning yes/no is not a dialog', () => {
  const screen = `Yes, the tests pass. No further changes are needed.\nShould I open the MR? Yes or no works.\n\n╭───────────────╮\n│ >             │\n╰───────────────╯\n  ? for shortcuts                                    bypass permissions on`;
  assert.equal(classifyScreen(screen).state, 'idle');
});

test('classifyScreen: y/n prompt and numbered selector with Esc hint are dialogs', () => {
  assert.equal(classifyScreen('Overwrite file? (y/n) ').state, 'dialog');
  assert.equal(classifyScreen('Choose a model\n❯ 1. Opus\n  2. Sonnet\n\nEsc to cancel').state, 'dialog');
  assert.equal(classifyScreen('Run a dynamic workflow?\n❯ 1. Yes\n  2. No').state, 'dialog');
});

const timedDialog = (clock, elapsed = '59s') => [
  `✻ Running… (${elapsed} · esc to interrupt)`,
  ' Bash command', '   sleep 91', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' Esc to cancel',
  ` ⚠ Claude Code will automatically block this request in ${clock}, to avoid holding up an unattended session`,
].join('\n');

test('screenHash masks live timers while keeping the dialog text and selection', () => {
  const screen = timedDialog('1:31');
  assert.equal(screenHash(screen), screenHash(timedDialog('0:09', '1m 1s').replace('✻', '✶')));
  assert.equal(screenHash(screen), screenHash(timedDialog('about 9 seconds')));
  for (const [from, to] of [['sleep 91', 'sleep 90'], ['proceed?', 'allow?'], ['2. No', '2. Go back'], [' ❯ 1. Yes\n   2. No', '   1. Yes\n ❯ 2. No']]) {
    assert.notEqual(screenHash(screen), screenHash(screen.replace(from, to)), from);
  }
});

test('pane text costs linear time: a long blank line (wrapped lines are joined), thousands of blank lines, other line breaks', () => {
  const dialog = 'Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel';
  for (const [name, s] of [
    ['a 100K blank line', `${' '.repeat(100_000)}x\n${dialog}`], ['tabs and blanks', `${' \t'.repeat(50_000)}x\n${dialog}`], ['5,000 blank lines', `out${'\n'.repeat(5000)}${dialog}`],
    // A line the capture's \n split leaves whole can still hold line breaks of its own, and each starts a line for /m.
    ['carriage returns', `${'\r'.repeat(100_000)}x\n${dialog}`], ['line separators', `${'\u2028'.repeat(100_000)}x\n${dialog}`], ['paragraph separators', `${'\u2029'.repeat(100_000)}x\n${dialog}`],
  ]) {
    const t0 = Date.now();
    assert.equal(classifyScreen(s).state, 'dialog', name);
    assert.deepEqual(dialogSummary(s).options.map((o) => o.n), [1, 2], name);
    assert.equal(screenHash(s), screenHash(`${s}\n \t\n\n`), name);
    assert.ok(Date.now() - t0 < 1500, `${name}: took ${Date.now() - t0} ms`);
  }
});

test('the screen-is-lowest checks cost linear time too: a long run under no dialog, and one between an answered dialog and the prompt', () => {
  const dialog = 'Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel';
  for (const [name, run] of [['blanks', ' '], ['tabs and blanks', ' \t'], ['carriage returns', '\r'], ['line separators', '\u2028'], ['paragraph separators', '\u2029']]) {
    const long = `${run.repeat(100_000 / run.length)}x`;
    const t0 = Date.now();
    // No dialog anywhere: every check runs, the empty prompt line last.
    assert.equal(classifyScreen(long).state, 'unknown', name);
    assert.equal(heldMessage(long), null, name);
    assert.equal(classifyScreen(`${long}\n❯ `).state, 'idle', `${name}: the empty prompt line under it`);
    // The prompt under the dialog makes the dialog scrollback.
    assert.equal(classifyScreen(`${dialog}\n${long}\n? for shortcuts`).state, 'idle', `${name}: answered`);
    assert.ok(Date.now() - t0 < 1500, `${name}: took ${Date.now() - t0} ms`);
  }
});

test('keyFitsDialog: y/n only where the prompt takes them', () => {
  const claude = ' Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel';
  for (const k of ['Enter', 'Escape', '1', 'Down']) assert.equal(keyFitsDialog(claude, k).ok, true);
  assert.equal(keyFitsDialog(claude, 'y').ok, false);
  assert.match(keyFitsDialog(claude, 'n').reason, /Enter.*Escape.*digit/);
  assert.equal(keyFitsDialog('Overwrite file? (y/n) ', 'y').ok, true);
  assert.equal(keyFitsDialog('Proceed? [Y/n]', 'n').ok, true);
  const shortcut = '› 1. Yes, proceed (y)\n  2. No, tell me what to do (esc)';
  assert.equal(keyFitsDialog(shortcut, 'y').ok, true);
  assert.equal(keyFitsDialog(shortcut, 'n').ok, false);
});

test('classifyScreen: plain shell prompt is unknown (not idle agent)', () => {
  assert.equal(classifyScreen('alice@mac webapp % ls\nREADME.md\nalice@mac webapp % ').state, 'unknown');
});

test('tmuxArg: only a trailing ";" (tmux\'s command separator) is escaped, as "\\;"', () => {
  assert.equal(tmuxArg('x;'), 'x\\;');
  assert.equal(tmuxArg(';'), '\\;');
  assert.equal(tmuxArg(' ;'), ' \\;');
  assert.equal(tmuxArg('a\\;'), 'a\\\\;', 'a value already ending in backslash-semicolon keeps its backslash');
  assert.deepEqual([...tmuxArg('a\\;')], ['a', '\\', '\\', ';']);
  for (const same of ['', 'plain', 'mid;dle', 'a;b', '\\', '#{session_name}', '~', '$HOME', '%1', '{', '}', 'line\nbreak']) assert.equal(tmuxArg(same), same);
  for (const other of [5, undefined, null]) assert.equal(tmuxArg(other), other, 'non-strings pass through untouched');
});

// A permission dialog and a held peer message as Claude Code draws them (moved here from notify.test.js, whose alerts
// read them).
const PERMISSION_DIALOG = ['⏺ Bash(rm -rf build)', '────────────────────────────────', ' Bash command', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and don\'t ask again', '   3. No, and tell Claude', 'Esc to cancel'].join('\n');
test('dialogSummary reads the question and the numbered options of a permission dialog', () => {
  assert.equal(classifyScreen(PERMISSION_DIALOG).state, 'dialog');
  const d = dialogSummary(PERMISSION_DIALOG);
  assert.equal(d.question, 'Do you want to proceed?');
  assert.deepEqual(d.options.map((o) => o.n), [1, 2, 3]);
  assert.equal(d.options[0].selected, true);
});

test('dialogRegion: the dialog\'s own lines from the rule over it, never the conversation above, which echoes calls', () => {
  const above = conversation('Bash(git push origin feat/x)', 'Bash(npm test)');
  const r = dialogRegion(bashDialog('npm test', 'Run the unit tests', { above }));
  assert.equal(r.question, 'Do you want to proceed?');
  assert.deepEqual(r.options.map((o) => o.n), [1, 2, 3, 4]);
  assert.deepEqual(r.body.map((l) => l.trim()).filter((l) => !/^╌+$/.test(l)), ['Bash command', 'Run the unit tests', 'npm test']);
  assert.ok(!r.text.some((l) => /git push|⏺|❯ run the checks/.test(l)), 'nothing from the conversation');
  assert.equal(r.text.at(-1).trim(), 'tab to amend · esc to cancel');
  const w = dialogRegion(writeDialog('src/notes.md', Array.from({ length: 40 }, (_, k) => `line ${k}`)));
  assert.equal(w.body[0].trim(), 'Create file', 'a dialog taller than the last 30 lines still starts at its rule');
  assert.equal(w.body[1].trim(), 'src/notes.md');
  const q = dialogRegion(questionDialog('Which fixture?', [{ label: 'all' }, { label: 'new ones' }]));
  assert.deepEqual([q.question, q.body.map((l) => l.trim())], ['Which fixture?', ['Ask · Probe']]);
  // No rule over it (a layout without one): up to the conversation.
  const bare = dialogRegion(`${conversation('Bash(rm -rf build)')}\n Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n`);
  assert.deepEqual(bare.body.map((l) => l.trim()), ['Bash command', 'npm test']);
  assert.equal(dialogRegion(idleScreen()), null, 'no dialog, no region');
  // A plan approval draws a rule of its own between its plan and its question: the dialog goes on above it.
  const plan = dialogRegion(planDialog(['Tidy the build', '1. Remove the dead step']));
  assert.equal(plan.question, 'Would you like to proceed?');
  assert.deepEqual(plan.body.map((l) => l.trim()).filter((l) => !/^[╌─]+$/.test(l)), ['Ready to code?', 'Here is Claude\'s plan:', 'Tidy the build', '1. Remove the dead step']);
  assert.ok(!plan.text.some((l) => /Updated plan|⏺/.test(l)), 'nothing from the conversation');
});

test('heldMessage finds the peer dialog and its sender', () => {
  const held = ['Held message from another session', 'Another Claude session sent a message: from webapp-06 [verified pid 4242]', 'Message body (this is what will be delivered):', 'please rebase', '❯ 1. Deliver this message to Claude', '  2. Drop it', 'Esc to cancel'].join('\n');
  assert.deepEqual(heldMessage(held), { from: 'webapp-06' });
  assert.equal(heldMessage(PERMISSION_DIALOG), null);
});

// ---------------------------------------------------------------- real tmux: the list parsers
// (Pressing a key on a dialog through a real tmux, with the screen-hash guard, is test/sessions-answer.test.js.)

describe('real tmux: listWindows, listPanes and listSessions keep every field', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  // tmux 3.4 escapes control characters in -F output, so a U+001F field separator arrived as the four characters
  // "\037" and no line split (seen 2026-10-18); tmux 3.8 prints them raw. The shim makes the installed tmux
  // escape them too, so a separator that needs raw control characters fails on every box. The names and the working
  // directory hold the separator's characters, and its proper prefixes and suffixes at their edges, where a
  // separator that overlaps itself would shift a split.
  const SESSION = 'drover-list-test', OTHER = 'second session';
  const NAMES = ['plain', 'two words', `a ${[...SEP].join(' ')} b`, `ends ${SEP.slice(0, -1)}`, `${SEP.slice(1)} starts`];
  let savedPath, server, workDir, shimDir, shimLog;

  before(async () => {
    savedPath = process.env.PATH;
    const tdir = await mkdtemp(path.join(tmpdir(), 'drovertl-'));
    workDir = path.join(tdir, `dir with spaces ${SEP.slice(0, -1)}`); shimDir = path.join(tdir, 'shim'); shimLog = path.join(tdir, 'shim.log');
    await mkdir(workDir); await mkdir(shimDir);
    // The first session's window opens in workDir, so the folder is made before the server starts.
    server = await startPrivateTmux({ dir: tdir, session: SESSION, sessionArgs: ['-n', NAMES[0], '-c', workDir], restoreEnv: true });
    const { bin: realTmux, tmux: tmuxCmd } = server;
    // The real tmux, with control characters other than tab and newline in its stdout escaped as octal, as tmux 3.4
    // prints U+001F (it uses \a, \r and the like where C has one). The backslash is String.fromCharCode(92), so
    // nothing here needs double escaping. It logs each subcommand, so the escaping case can prove it ran through here.
    const shim = path.join(shimDir, 'tmux');
    await writeFile(shim, [
      `#!${process.execPath}`,
      `require('node:fs').appendFileSync(${JSON.stringify(shimLog)}, process.argv[2] + ' ');`,
      "const { spawnSync } = require('node:child_process');",
      `const r = spawnSync(${JSON.stringify(realTmux)}, process.argv.slice(2), { stdio: ['inherit', 'pipe', 'inherit'] });`,
      'const out = [];',
      "for (const b of r.stdout) out.push(...((b < 0x20 && b !== 0x09 && b !== 0x0a) || b === 0x7f ? Buffer.from(String.fromCharCode(92) + b.toString(8).padStart(3, '0')) : [b]));",
      'process.stdout.write(Buffer.from(out));',
      'process.exitCode = r.status ?? 1;',
    ].join('\n'));
    await chmod(shim, 0o755);
    const ok = (r) => assert.equal(r.status, 0, r.stderr);
    for (const name of NAMES.slice(1)) ok(tmuxCmd(['new-window', '-d', '-t', SESSION, '-n', name, '-c', workDir, 'sleep', '3600']));
    ok(tmuxCmd(['new-session', '-d', '-s', OTHER, '-c', workDir, 'sleep', '3600']));
    // pane_current_command and pane_current_path come from the live process: wait until every pane runs sleep.
    const allSleep = () => { const cmds = tmuxCmd(['list-panes', '-a', '-F', '#{pane_current_command}']).stdout.split('\n').filter(Boolean); return cmds.length === NAMES.length + 1 && cmds.every((c) => c === 'sleep'); };
    for (let i = 0; i < 100 && !allSleep(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(allSleep(), 'every pane runs sleep within 5 s');
  });
  after(async () => { process.env.PATH = savedPath; await server?.stop(); });

  for (const escaping of [false, true]) {
    test(escaping ? 'when tmux escapes control characters in its output (3.4)' : 'as the installed tmux prints them', async () => {
      process.env.PATH = escaping ? `${shimDir}${path.delimiter}${savedPath}` : savedPath;
      const cwd = realpathSync(workDir);
      const wins = await listWindows();
      assert.deepEqual(wins.map((w) => w.target).sort(), [...NAMES.map((_, i) => `${SESSION}:${i}`), `${OTHER}:0`]);
      for (const w of wins) {
        assert.match(w.windowId, /^@\d+$/);
        assert.match(w.paneId, /^%\d+$/);
        assert.ok(Number.isInteger(w.panePid) && w.panePid > 0, `pane pid ${w.panePid}`);
        assert.equal(w.panes, 1);
        assert.equal(w.cmd, 'sleep');
        assert.equal(w.cwd, cwd);
        assert.ok(w.activityTs > 0, `activity ${w.activityTs}`);
        assert.equal(w.sessionAttached, false);
      }
      const mine = wins.filter((w) => w.session === SESSION).sort((a, b) => a.index - b.index);
      assert.deepEqual(mine.map((w) => w.name), NAMES);
      assert.deepEqual(mine.map((w) => w.active), NAMES.map((_, i) => i === 0));

      const panes = await listPanes(`${SESSION}:1`);
      assert.equal(panes.length, 1);
      const { width, height, ...pane } = panes[0];
      assert.deepEqual(pane, { paneId: mine[1].paneId, index: 0, pid: mine[1].panePid, cmd: 'sleep', cwd, active: true });
      assert.ok(width > 0 && height > 0, `size ${width}x${height}`);

      const sessions = await listSessions();
      assert.deepEqual(sessions.map((s) => [s.name, s.windows, s.attached]).sort(), [[SESSION, NAMES.length, false], [OTHER, 1, false]]);
      for (const s of sessions) assert.ok(s.createdTs > 0, `created ${s.createdTs}`);
      if (escaping) assert.match(readFileSync(shimLog, 'utf8'), /list-windows.*list-panes.*list-sessions/, 'the parsers ran through the shim');
    });
  }
});

// ---------------------------------------------------------------- real tmux: captureMany (the Wall's live tiles)
describe('real tmux: captureMany captures several panes in one call, a bad target is its own row', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const SESSION = 'drover-wall';
  const DIALOG = '\n Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel\n';
  let server;
  const shows = async (target, text) => { for (let i = 0; i < 100; i++) { if ((await capture(target, { lines: 20 }).catch(() => '')).includes(text)) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  before(async () => {
    server = await startPrivateTmux({ prefix: 'drover-wall-', session: SESSION, cmd: ['sh', '-c', "printf '\\033[31mred text\\033[0m plain\\n'; exec sleep 3600"], restoreEnv: true });
    const r = server.tmux(['new-window', '-d', '-t', SESSION, 'sh', '-c', `printf '%s' '${DIALOG.replace(/'/g, "'\\''")}'; exec sleep 3600`]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(await shows(`${SESSION}:0`, 'red text') && await shows(`${SESSION}:1`, 'Do you want to proceed?'), 'both panes drew');
  });
  after(async () => { await server?.stop(); });

  test('in order: colours kept by default, screen and hash read from the plain text; a malformed or gone target fails alone', async () => {
    const rows = await captureMany([`${SESSION}:0`, `${SESSION}:1`, 'x;rm -rf', `${SESSION}:9`, 42], { lines: 20 });
    assert.deepEqual(rows.map((r) => [r.target, r.ok]), [[`${SESSION}:0`, true], [`${SESSION}:1`, true], ['x;rm -rf', false], [`${SESSION}:9`, false], ['42', false]]);
    assert.ok(rows[0].text.includes('\x1b[31mred text'), 'SGR escapes kept');
    assert.equal(stripAnsi(rows[0].text).trim(), 'red text plain');
    assert.equal(rows[1].screen.state, 'dialog');
    assert.equal(rows[1].hash, screenHash(await capture(`${SESSION}:1`, { lines: 20 })), 'the hash tmux.answer compares, as from a plain capture');
    assert.match(rows[2].error, /bad tmux target/);
    assert.ok(rows[3].error, 'a window that is not there');
    const plain = await captureMany([`${SESSION}:0`], { escapes: false });
    assert.ok(!plain[0].text.includes('\x1b['));
  });
  test('more than CAPTURE_MANY_MAX targets is refused; an empty list is an empty answer', async () => {
    await assert.rejects(captureMany(Array.from({ length: CAPTURE_MANY_MAX + 1 }, () => `${SESSION}:0`)), /at most 64 targets/);
    await assert.rejects(captureMany(`${SESSION}:0`), /must be an array/);
    assert.deepEqual(await captureMany([]), []);
    const many = await captureMany(Array.from({ length: CAPTURE_MANY_MAX }, (_, i) => `${SESSION}:${i % 2}`), { lines: 5 });
    assert.equal(many.length, 64); assert.ok(many.every((r) => r.ok));
  });
});

describe('a pane docked beside the transcript (Claude Code fullscreen): every reader reads the screen without it', () => {
  const OPTIONS = [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: "Yes, and don't ask again for npm test commands in this project", selected: false }, { n: 3, label: 'No, and tell Claude what to do differently (esc)', selected: false }];

  test('a dialog beside the pane reads as the dialog alone: its question, its options, the keys it takes', () => {
    const s = dialogScreen();
    assert.equal(withoutSidePane(s).split('\n').map((l) => l.trimEnd()).join('\n'), dialogAlone());
    assert.equal(classifyScreen(s).state, 'dialog');
    assert.deepEqual(dialogSummary(s), { question: 'Do you want to proceed?', options: OPTIONS });
    assert.deepEqual(dialogSummary(s), dialogSummary(dialogAlone()));
    assert.equal(keyFitsDialog(s, 'y').ok, false, 'the (y/n) is another session\'s, on the pane');
    assert.equal(keyFitsDialog(s, '1').ok, true);
    assert.equal(heldMessage(s), null);
  });

  test('the hash is the dialog\'s: the pane redrawing does not move it, another dialog does', () => {
    assert.equal(screenHash(dialogScreen()), screenHash(dialogAlone()));
    assert.equal(screenHash(dialogScreen(PANE_LATER)), screenHash(dialogScreen()));
    assert.notEqual(screenHash(dialogScreen(PANE, DIALOG.map((l) => l.replace('npm test', 'npm run lint')))), screenHash(dialogScreen()));
  });

  test('the idle screen stays idle whatever the pane says, and what is typed in its input box is read', () => {
    assert.equal(classifyScreen(idleScreen()).state, 'idle');
    assert.equal(boxOf(idleScreen())?.text, '');
    assert.equal(boxOf(idleScreen('ship it'))?.text, 'ship it');
    assert.equal(heldMessage(idleScreen()), null);
  });

  test('a screen with no pane docked comes back as it is', () => {
    const boxed = ['╭──────────────────────────────────────╮', '│ Do you want to proceed?              │', '│ ❯ 1. Yes                             │', '│   2. No                              │', '╰──────────────────────────────────────╯', ' Esc to cancel'].join('\n');
    const table = Array.from({ length: 6 }, (_, i) => `│ row ${i} ${' '.repeat(60)}│ a value ${' '.repeat(30)}│`).join('\n');
    for (const s of ['', 'plain text\nno rule at all', dialogAlone(), boxed, table, `${table}\n${dialogAlone()}`, '│'.repeat(40), `${'│\n'.repeat(30)}${dialogAlone()}`]) assert.equal(withoutSidePane(s), s, JSON.stringify(s.slice(0, 30)));
    assert.equal(withoutSidePane(null), '');
    assert.equal(withoutSidePane(undefined), '');
  });

  test('a tall table is not a docked pane: only its own rows lose the cells right of its border, and a dialog under it is read whole', () => {
    const table = Array.from({ length: 14 }, (_, i) => `│ row ${String(i).padEnd(2)} ${' '.repeat(60)}│ a value ${' '.repeat(30)}│`);
    const s = [...table, ...DIALOG].join('\n');
    assert.equal(classifyScreen(s).state, 'dialog');
    assert.deepEqual(dialogSummary(s), dialogSummary(DIALOG.join('\n')));
    assert.deepEqual(withoutSidePane(s).split('\n').slice(14), DIALOG, 'rows without the rule are not touched');
  });

  test('wide characters left of the rule, and rows whose trailing blanks were trimmed', () => {
    const wide = DIALOG.map((l) => l.replace('   Run the unit tests', '   単体テストを実行する').replace('1. Yes', '1. はい'));
    const s = dialogScreen(PANE, wide);
    assert.ok(new Set(s.split('\n').map((l) => l.indexOf('│'))).size > 1, 'the rule is not in one column of the text');
    assert.deepEqual(dialogSummary(s), dialogSummary(dialogAlone(wide)));
    assert.equal(dialogSummary(s).options[0].label, 'はい');
    assert.equal(screenHash(s), screenHash(dialogAlone(wide)));
    const trimmed = dialogScreen().split('\n').map((l) => l.trimEnd()).join('\n');
    assert.deepEqual(dialogSummary(trimmed), dialogSummary(dialogAlone()));
    assert.equal(screenHash(trimmed), screenHash(dialogAlone()));
  });

  test('reading stays linear: a long line of rules, thousands of rows', () => {
    const t0 = Date.now();
    assert.deepEqual(dialogSummary(`${'│'.repeat(200_000)}\n${dialogAlone()}`).options.map((o) => o.n), [1, 2, 3]);
    const tall = Array.from({ length: 300 }, () => dialogScreen()).join('\n');
    assert.equal(classifyScreen(tall).state, 'dialog');
    assert.equal(screenHash(tall), screenHash(Array.from({ length: 300 }, () => dialogAlone()).join('\n')), 'as the same rows with no pane');
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  });
});

describe('real tmux: a dialog beside a docked pane is read and answered as that dialog, though the pane redrew', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  const SESSION = 'drover-side';
  let server;
  const draws = (text) => ['sh', '-c', `printf '%s' '${text.replace(/'/g, "'\\''")}'; exec sleep 3600`];
  const shows = async (target, text) => { for (let i = 0; i < 100; i++) { if ((await capture(target, { lines: 60 }).catch(() => '')).includes(text)) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  before(async () => {
    // Window 0 draws the screen as it was read, window 1 the same dialog a minute on: the pane beside it has redrawn.
    server = await startPrivateTmux({ prefix: 'drover-side-', session: SESSION, sessionArgs: ['-x', String(WIDTH), '-y', String(PANE.length + 2)], cmd: draws(dialogScreen()), restoreEnv: true });
    const r = server.tmux(['new-window', '-d', '-t', SESSION, ...draws(dialogScreen(PANE_LATER))]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(await shows(`${SESSION}:0`, 'Tell the reviewer first') && await shows(`${SESSION}:1`, 'Tell nobody'), 'both panes drew');
  });
  after(async () => { await server?.stop(); });

  test('the capture is cut at the rule: the dialog\'s own question and options, one hash for both drawings, and the key lands', async () => {
    const read = await capture(`${SESSION}:0`, { lines: 60 }), later = await capture(`${SESSION}:1`, { lines: 60 });
    assert.notEqual(read, later, 'the two screens differ, on the pane');
    assert.equal(classifyScreen(read).state, 'dialog');
    assert.deepEqual(dialogSummary(read), dialogSummary(dialogAlone()));
    assert.equal(screenHash(read), screenHash(dialogAlone()));
    assert.equal(screenHash(later), screenHash(read));
    const [tile] = await captureMany([`${SESSION}:1`], { lines: 60 });
    assert.equal(tile.hash, screenHash(read));
    assert.ok(tile.text.includes('BOARD'), 'the Wall still shows the whole screen, pane and all');
    const pressed = await answerDialog(`${SESSION}:1`, '1', { expect: screenHash(read) });
    assert.equal(pressed.ok, true, JSON.stringify(pressed).slice(0, 300));
    assert.deepEqual(pressed.dialog, dialogSummary(dialogAlone()));
    const refused = await answerDialog(`${SESSION}:1`, '1', { expect: 'another-screen' });
    assert.equal(refused.refused, true);
    assert.ok(!refused.preview.includes('BOARD'), 'the screen a refusal carries is the transcript\'s side');
  });
});

test('real tmux: a new window expands ~/ and a dialog stays answerable as the countdown changes', { skip: !hasTmux }, async (t) => {
  const server = await startPrivateTmux({ session: 'initial', restoreEnv: true });
  t.after(() => server.stop());
  const prevHome = process.env.HOME;
  process.env.HOME = server.dir;
  t.after(() => { if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome; });
  const cwd = path.join(server.dir, 'new window cwd');
  await mkdir(cwd);
  const { target } = await newWindow({ session: 'timer', cwd: '~/new window cwd', argv: [process.execPath, '-e', `
    console.log(process.cwd());
    console.log(${JSON.stringify(timedDialog('1:30'))});
    process.stdin.setRawMode(true);
    process.stdin.once('data', (key) => { console.log('received ' + key); process.stdin.pause(); });
    setInterval(() => {}, 60000);
  `] });
  const shows = async (needle) => {
    for (let i = 0; i < 100; i++) {
      const screen = await capture(target, { lines: 60 });
      if (screen.includes(needle)) return screen;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail(`pane did not show ${needle}`);
  };
  const latest = await shows('automatically block this request in 1:30');
  assert.ok(latest.includes(realpathSync(cwd)), latest);
  const before = latest.replace('in 1:30', 'in 1:31');
  assert.equal((await answerDialog(target, '1', { expect: screenHash(before) })).ok, true);
  await shows('received 1');
});

test('classifyScreen: a prompt showing a suggestion under the auto mode footer is idle', () => {
  // Claude Code 2.1.353, just started in auto mode: the input line holds a faint suggestion, so it is not an empty prompt line.
  const fresh = ' ▐▛███▛█   Claude Code v2.1.353\n────────────────────────────\n❯ Try "refactor <filepath>"\n────────────────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle)                    0 tokens';
  assert.deepEqual(classifyScreen(fresh), { state: 'idle', reason: 'claude prompt footer visible' });
  assert.equal(classifyScreen(`${fresh}\n✻ Thinking… (esc to interrupt)`).state, 'busy', 'a running turn still wins');
});

test('dialogSummary: the question is what asks, not the footer that names the keys, nor an option', () => {
  // Claude Code 2.1.353's own dialog, as its pane showed it under a finished turn.
  const teach = '⏺ PONG\n\n────────────\n❯ \n────────────\n  ⏵⏵ auto mode on (shift+tab to cycle)\n────────────\n  Teach auto mode about your environment?\n  Auto mode works better when it knows your environment. Takes about a minute.\n  ❯ 1. Yes\n    2. Not now\n    3. Don\'t show again\n  enter to confirm · esc to cancel';
  assert.equal(classifyScreen(teach).state, 'dialog');
  assert.deepEqual(dialogSummary(teach), { question: 'Teach auto mode about your environment?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: 'Not now', selected: false }, { n: 3, label: 'Don\'t show again', selected: false }] });
  const later = 'Send usage data to improve the product\n ❯ 1. Yes\n   2. Ask me later?\n Enter to confirm';
  assert.deepEqual(dialogSummary(later).options.map((o) => o.label), ['Yes', 'Ask me later?'], 'an option that ends in a question mark is an option');
  assert.equal(dialogSummary('Installed.\n\nPress Enter to continue').question, 'Press Enter to continue', 'a screen with nothing but that line keeps it');
  assert.equal(dialogSummary('  enter to confirm · esc to cancel').question, 'enter to confirm · esc to cancel');
});

test('Claude Code\'s CLAUDE.md imports dialog is a dialog, though its options are not numbered: a send waits, and only Enter or Escape answers it', () => {
  for (const highlighted of ['no', 'yes']) {
    const s = importsDialog({ highlighted, above: conversation() });
    assert.equal(classifyScreen(s).state, 'dialog', highlighted);
    assert.deepEqual(dialogSummary(s), { question: 'Allow external CLAUDE.md file imports?', options: [] });
    for (const key of ['Enter', 'Escape']) assert.equal(keyFitsDialog(s, key).ok, true);
    assert.equal(keyFitsDialog(s, 'y').ok, false, 'no y: the dialog does not take it');
  }
  // Answered: the prompt under it is the screen, the dialog only scrollback.
  assert.equal(classifyScreen(`${importsDialog()}\n────\n❯ \n────\n  ? for shortcuts`).state, 'idle');
  // Its words in the conversation (a session quoting them) are no dialog without its footer, nor is typed text after ❯.
  assert.notEqual(classifyScreen(`⏺ It asked "Allow external CLAUDE.md file imports?" and I said no.\n────\n❯ No, disable external imports\n────\n  ? for shortcuts`).state, 'dialog');
});
