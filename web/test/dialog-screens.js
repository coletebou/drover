// Dialog screens as Claude Code 2.1.353 draws them (captured from a real session, paths made up): a permission
// dialog for a Bash command or a new file, and an AskUserQuestion selector, each under a bit of conversation that
// echoes calls the way the real one does ("⏺ Bash(...)"), so a check that reads the whole screen instead of the
// dialog's own lines would be fooled by it.
const W = 120;
const rule = '─'.repeat(W);
const dashes = '╌'.repeat(W);

/** The conversation above a dialog: a past prompt and the calls it made, some of them other requests' commands. */
export function conversation(...calls) {
  return ['', '❯ run the checks the reviewer asked for', '', ...calls.flatMap((c) => [`⏺ ${c}`, '  ⎿  Waiting…', '']), ''].join('\n');
}

/** A Bash permission dialog: the command in its gutter between dashed rules, wrapped at the width like the real one. */
export function bashDialog(command, description = 'Run the command', { above = conversation(`Bash(${command.slice(0, 60)})`) } = {}) {
  const wrap = [];
  for (let s = command; s.length; s = s.slice(W - 4)) wrap.push(` │ ${wrap.length ? ' ' : ''}${s.slice(0, W - 4)}`);
  return [above, rule, ' Bash command', ` ${description}`, dashes, ...wrap, dashes, ' Do you want to proceed?', ' ❯ 1. Yes',
    '   2. Yes, and always allow access to /work/project from this project', '   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No', ' tab to amend · esc to cancel', ''].join('\n');
}

/** A Write permission dialog: the file's path relative to the project, its new lines numbered. */
export function writeDialog(file, lines = ['hello'], { above = conversation(`Write(${file})`) } = {}) {
  const name = file.split('/').pop();
  return [above, rule, ' Create file', ` ${file}`, dashes, ...lines.map((l, k) => `  ${k + 1} ${l}`), dashes, ` Do you want to create ${name}?`, ' ❯ 1. Yes',
    '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', '   3. No', ' tab to amend · esc to cancel', ''].join('\n');
}

/** An AskUserQuestion selector: its header chip, the question, options with their descriptions, then the free answer. */
export function questionDialog(question, options, { header = 'Probe', above = conversation() } = {}) {
  const opts = options.flatMap((o, k) => [`  ${k === 0 ? '❯' : ' '} ${k + 1}. ${o.label}`, ...(o.description ? [`       ${o.description}`] : [])]);
  return [above, rule, `  Ask · ${header}`, `  ${question}`, ...opts, `    ${options.length + 1}. Type something else`, '  ↑/↓ to navigate · enter to select · esc to cancel', ''].join('\n');
}
