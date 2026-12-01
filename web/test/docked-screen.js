// Screens as Claude Code's fullscreen layout draws them with a pane docked on the right of the transcript (a mod's
// panel), for the tests of core/tmux.js withoutSidePane and of everything that reads a screen through it. Every row the
// pane stands on is "<transcript, padded to the rule> │ <pane, padded to the width>"; the prompt's rows under the pane
// are the screen's whole width, and while a dialog is up the pane stands down to the last row. The shapes are the ones
// captured from Claude Code 2.1.333 on 2026-12-01 (170 columns, rule in column 113). Synthetic text only.

export const WIDTH = 150, RULE = 100;

/** Cells a string takes: two for the CJK characters these fixtures use, one for the rest. */
const cells = (s) => [...s].reduce((n, ch) => n + (/[　-鿿＀-｠]/.test(ch) ? 2 : 1), 0);
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - cells(s)));

/** Rows of the transcript beside rows of the pane, the shorter list padded with blank rows. */
export function docked(left, pane, { width = WIDTH, rule = RULE } = {}) {
  const rows = Math.max(left.length, pane.length);
  return Array.from({ length: rows }, (_, i) => `${pad(left[i] ?? '', rule)}│${pad(pane[i] ?? '', width - rule - 1)}`);
}

/** A row the whole width of the screen (the prompt's rules, the prompt, the footer). */
export const whole = (s, width = WIDTH) => pad(s, width);
const line = (n) => '─'.repeat(n);

// The pane: a board of other sessions. Its lines are what a careless reader takes for this session's own dialog: a
// question, a (y/n), a destructive command, a dialog's footer, and (beside the dialog's blank row) a line that starts
// with a digit.
export const PANE = [
  '', '▌BOARD  ◆ 2  ● 3  ○ 12', '3/3 hosts · manager up', '', '1: Needs you 4  2: Working 3  3: Fleet 17', line(WIDTH - RULE - 1), '',
  'WAITING ON YOU 2', '◆ demo-deploy', '  claude · box-a · needs a decision · 3m', '  Do you want to proceed? (y/n)', '◆ demo-db',
  '  claude · box-b · needs a decision · 8m', '  Would you like to run git push --force now?', '', 'STALLED 2', '◇ demo-review',
  '  claude · local · asked you · 44m', '  Say go and I merge it.', '  Or always skip the review', '◇ demo-clean',
  '  claude · local · unfinished · 1h', '  rm -rf build, then Enter to confirm', '', 'DECISIONS 3',
  '◈ renew the demo token so the nightly job can run', '  demo · decision · 34m', '◈ pick A or B for the cache key',
  '  demo · decision · 43m', '◈ say go for the release', '  demo · decision · 45m', 'NOTES 2', '  1. Tell the reviewer first',
  '  2. Say go and I merge it', 'r: refresh  g: manager  q: close',
];
/** The same pane a minute on: other counts, other ages, another note. */
export const PANE_LATER = PANE.map((l) => l.replace('◆ 2  ● 3', '◆ 1  ● 4').replace('· 3m', '· 4m').replace('· 44m', '· 45m').replace('1. Tell the reviewer first', '1. Tell nobody'));
/** The pane with no destructive command on it, for what the delegate's rule makes of an option's label alone. */
export const PANE_CALM = PANE.map((l) => l.replace('git push --force', 'the suite').replace('rm -rf build', 'tidy the build'));

const HEAD = ['', ' ▐▛███▛█   Claude Code v2.1.333', '▝▜██████▀  Opus 5.5 · API', ' ▝▝   ▝▝   ~/work/demo', '', '❯ run the unit tests', ''];
export const DIALOG = [
  line(RULE), ' Bash command', '', '   npm test', '   Run the unit tests', '', ' Do you want to proceed?', ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for npm test commands in this project", '   3. No, and tell Claude what to do differently (esc)', '',
  ' Esc to cancel · Tab to amend',
];
/** The transcript's rows while the permission dialog is up: the dialog at the bottom of a 35-row screen. */
export const dialogLeft = (dialog = DIALOG) => {
  const body = [...HEAD, '⏺ Bash(npm test)', '  ⎿  Waiting…'];
  return [...body, ...Array(Math.max(0, PANE.length - body.length - dialog.length)).fill(''), ...dialog];
};
/** A permission dialog with the pane beside it, down to the last row. */
export const dialogScreen = (pane = PANE, dialog = DIALOG) => docked(dialogLeft(dialog), pane).join('\n');
/** The same screen with no pane docked: what the readers must make of the one above. */
export const dialogAlone = (dialog = DIALOG) => dialogLeft(dialog).join('\n');

/** The idle screen: the pane beside the transcript, and under both the prompt and its footer, the screen's whole width. */
export const idleScreen = (typed = '', pane = PANE) => [
  ...docked([...HEAD, '⏺ The suite passes: 42 tests.', '', '✻ Brewed for 12s'], pane.slice(0, -4)),
  whole(`${line(WIDTH - 8)} demo ─`), whole(`❯ ${typed}`.trimEnd()), whole(line(WIDTH)), whole('  ⏵⏵ auto mode on · ? for shortcuts'),
].join('\n');
