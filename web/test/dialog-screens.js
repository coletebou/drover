// Dialog screens as Claude Code 2.1.353 draws them (each layout captured from a real session, paths made up): the
// permission dialogs of a Bash command, a new file, an edit, an overwrite, a notebook edit, a read outside the project,
// a fetch, a plan approval and an MCP tool, and an AskUserQuestion selector, each under a bit of conversation that
// echoes calls the way the real one does ("⏺ Bash(...)"), so a check that reads the whole screen instead of the
// dialog's own lines would be fooled by it.
const W = 120;
const rule = '─'.repeat(W);
const dashes = '╌'.repeat(W);

/** The conversation above a dialog: a past prompt and the calls it made, some of them other requests' commands. */
export function conversation(...calls) {
  return ['', '❯ run the checks the reviewer asked for', '', ...calls.flatMap((c) => [`⏺ ${c}`, '  ⎿  Waiting…', '']), ''].join('\n');
}

/**
 * A Bash permission dialog: the command in its gutter between dashed rules, wrapped at the width like the real one.
 * from: a subagent's type, for its dialog (the header names it, and the last line says how to stop background agents).
 */
export function bashDialog(command, description = 'Run the command', { above = conversation(`Bash(${command.slice(0, 60)})`), from = null } = {}) {
  const wrap = [];
  for (let s = command; s.length; s = s.slice(W - 4)) wrap.push(` │ ${wrap.length ? ' ' : ''}${s.slice(0, W - 4)}`);
  return [above, rule, from ? ` Bash command · from the ${from} agent` : ' Bash command', ` ${description}`, dashes, ...wrap, dashes, ' Do you want to proceed?', ' ❯ 1. Yes',
    '   2. Yes, and always allow access to /work/project from this project', '   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No',
    from ? ' tab to amend · ctrl+x ctrl+k twice to stop background agents · esc to cancel' : ' tab to amend · esc to cancel', ''].join('\n');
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

/** A Read permission dialog (a file outside the project): its call between dashed rules, the full path in it. */
export function readDialog(file, { above = conversation(`Read(${file})`) } = {}) {
  const dir = file.split('/').slice(0, -1).join('/');
  return [above, rule, ' Read file', '', dashes, ` Read(${file})`, dashes, '', ' Do you want to proceed?', ' ❯ 1. Yes',
    `   2. Yes, allow reading from ${dir} during this session`, '   3. No', '', ' tab to amend · esc to cancel', ''].join('\n');
}

/** An Edit (or Write over a file: header Overwrite file) dialog: the path as the dialog names it (from the project's folder, ../ included), then the diff. */
export function editDialog(shown, diff = ['1 -hello', '1 +goodbye'], { header = 'Edit file', question } = {}) {
  const name = shown.split('/').pop();
  const ask = question ?? (header === 'Overwrite file' ? `Do you want to overwrite ${name}?` : `Do you want to make this edit to ${name}?`);
  return [conversation(`Update(${shown})`), rule, ` ${header}`, ` ${shown}`, dashes, ...diff.map((l) => ` ${l}`), dashes, ` ${ask}`, ' ❯ 1. Yes',
    '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', '   3. No', ' tab to amend · esc to cancel', ''].join('\n');
}

/** A NotebookEdit dialog: the notebook's full path, what changes, then the diff. */
export function notebookDialog(file, diff = ['1 -print(1)', '1 +print(2)']) {
  return [conversation(), rule, ' Edit notebook', ` ${file}`, ' Replace cell contents for cell cell-0', dashes, ...diff.map((l) => `  ${l}`), dashes,
    ` Do you want to make this edit to ${file.split('/').pop()}?`, ' ❯ 1. Yes',
    '   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)', '   3. No', ' tab to amend · esc to cancel', ''].join('\n');
}

/** A WebFetch dialog: the host above, the url and the prompt between dashed rules. */
export function fetchDialog(url, prompt = 'What is the title of this page?') {
  const host = new URL(url).hostname;
  return [conversation(`Fetch(${url})`), rule, ' Fetch', ` Claude wants to fetch content from ${host}`, dashes, ` url: ${url}`, ` prompt: ${prompt}`, dashes,
    ' Do you want to allow Claude to fetch this content?', ' ❯ 1. Yes', `   2. Yes, and don't ask again for ${host}`, '   3. No, and tell Claude what to do differently',
    ' enter to confirm · esc to cancel', ''].join('\n');
}

/** A plan approval: the plan between dashed rules under "Ready to code?", a rule of its own, then its question; option 1 also turns on auto mode. */
export function planDialog(lines) {
  return [conversation(), '⏺ Updated plan', '  ⎿  /plan to preview', rule, ' Ready to code?', '', ' Here is Claude\'s plan:', dashes, ...lines.map((l) => ` ${l}`), dashes, rule,
    ' Would you like to proceed?', '', ' ❯ 1. Yes, and use auto mode', '   2. Yes, manually approve edits', '   3. Tell Claude what to change',
    '      shift+tab to approve with this feedback', '', ' ctrl+g to edit in Vim · ~/.claude/plans/a-plan.md · esc to cancel', ''].join('\n');
}

/** An MCP tool's dialog: server — title Tool: (MCP), its arguments a line each between dashed rules, then what the tool says it does. */
export function mcpDialog(server, title, args, description = 'Does a thing') {
  return [conversation(`${server} - ${title} (MCP)`), rule, ' Tool use', ` ${server} — ${title} Tool: (MCP)`, dashes, ...args.map((l) => ` ${l}`), dashes, '',
    ` About the ${server} — ${title} Tool:`, ` │ ${description}`, '', ' Do you want to proceed?', ' ❯ 1. Yes',
    `   2. Yes, and don't ask again for ${server} — ${title} commands in /work/project`, '   3. No', ' tab to amend · esc to cancel', ''].join('\n');
}

/**
 * Claude Code's "Allow external CLAUDE.md file imports?" (2.1.353, at the start of a session whose CLAUDE.md imports
 * files from outside its folder): two options that are not numbered, the highlighted one marked ❯.
 */
export function importsDialog({ highlighted = 'no', above = '' } = {}) {
  return [above, rule, '  Allow external CLAUDE.md file imports?',
    '  This project\'s CLAUDE.md or .claude/rules imports files outside the current working directory. Never allow this for third-party repositories.',
    '  External imports:', '    /Users/dev/notes/shared.CLAUDE.md',
    '  Important: Only use Claude Code with files you trust. Accessing untrusted files may pose security risks https://code.claude.com/docs/en/security',
    `  ${highlighted === 'no' ? '❯' : ' '} No, disable external imports`, `  ${highlighted === 'yes' ? '❯' : ' '} Yes, allow external imports`,
    '  enter to confirm · esc to disable', ''].join('\n');
}
