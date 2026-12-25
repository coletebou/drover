// The chat rendering rule in the TUI (tui/chat.js) and its Markdown (tui/markdown.js), on synthetic turns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatItems, chatRows, groupSummary, toolSummary, userTurn, answerCardRows, keyHints, rowsText } from '../tui/chat.js';
import { renderMarkdown, inline, wrapSegs, tableCells, tableAligns } from '../tui/markdown.js';
import { answerKeys } from '../tui/board.js';
import { strWidth } from '../tui/width.js';

const t0 = '2026-10-20T12:00:00.000Z';
const at = (s) => new Date(Date.parse(t0) + s * 1000).toISOString();
// The daemon's shape: tools carry id and summary, results come by call id.
const call = (id, name, summary, input = {}) => ({ id, name, input, summary });
const NEW = [
  { role: 'user', ts: at(0), uuid: 'u1', text: 'Fix the parser and run the tests' },
  { role: 'thinking', ts: at(1), uuid: 'th1' },
  { role: 'assistant', ts: at(2), uuid: 'a1', text: 'I will read the parser first.', tools: [] },
  { role: 'assistant', ts: at(3), uuid: 'a2', text: '', tools: [call('t1', 'Read', '~/code/x/src/parser.js')] },
  { role: 'tool_result', ts: at(4), uuid: 'r1', results: [{ toolUseId: 't1', isError: false, text: 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6' }] },
  { role: 'thinking', ts: at(5), uuid: 'th2' },
  { role: 'assistant', ts: at(6), uuid: 'a3', text: ' \n', tools: [call('t2', 'Bash', 'npm test'), call('t3', 'Bash', 'npm run lint')] },
  { role: 'tool_result', ts: at(7), uuid: 'r2', results: [{ toolUseId: 't3', isError: false, text: 'lint ok' }, { toolUseId: 't2', isError: true, text: '1 failing' }] },
  { role: 'assistant', ts: at(8), uuid: 'a4', text: '', tools: [call('t4', 'Grep', '"throw" in src')] },
  { role: 'tool_result', ts: at(9), uuid: 'r3', results: [{ toolUseId: 't4', isError: false, text: 'src/parser.js:3' }] },
  { role: 'assistant', ts: at(10), uuid: 'a5', text: 'One test fails; fixing it.', tools: [call('t5', 'Edit', '~/code/x/src/parser.js')] },
  { role: 'user', ts: at(11), uuid: 'm1', text: '<system-reminder>x</system-reminder>', meta: true },
];

test('consecutive tool turns form one group; text breaks it; results attach by call id', () => {
  const items = chatItems(NEW);
  assert.deepEqual(items.map((i) => i.kind), ['user', 'text', 'tools', 'text', 'tools'], 'thinking hides and does not split a group; the meta turn is hidden');
  const g = items[2];
  assert.deepEqual(g.calls.map((c) => [c.name, c.summary, c.result?.text, c.result?.isError]), [
    ['Read', '~/code/x/src/parser.js', 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6', false],
    ['Bash', 'npm test', '1 failing', true],
    ['Bash', 'npm run lint', 'lint ok', false],
    ['Grep', '"throw" in src', 'src/parser.js:3', false],
  ]);
  assert.equal(g.error, true, 'a group with an error result says so');
  assert.equal(groupSummary(g.calls), 'Read 1 file, ran 2 commands, searched 1 time');
  assert.equal(items[4].calls[0].name, 'Edit', 'a turn with text and tools shows the text, then its calls');
  assert.equal(chatItems(NEW, { showMeta: true }).at(-1).who, 'system', 'meta turns show when asked for');
});

test('the group line counts by verb, as the spec words it', () => {
  const names = (...n) => n.map((name) => ({ name }));
  assert.equal(groupSummary(names('Bash', 'Bash', 'Bash')), 'Ran 3 commands');
  assert.equal(groupSummary(names('Read', 'Read', 'Edit', 'Write', 'NotebookEdit', 'MultiEdit')), 'Read 2 files, edited 4 files');
  assert.equal(groupSummary(names('Grep', 'Glob')), 'Searched 2 times');
  assert.equal(groupSummary(names('WebFetch', 'WebSearch')), 'Fetched 2 pages');
  assert.equal(groupSummary(names('Task', 'Agent')), 'Ran 2 agents');
  assert.equal(groupSummary(names('TodoWrite', 'TodoWrite')), 'Updated the todo list');
  assert.equal(groupSummary(names('mcp__drover__drover_send')), 'Used mcp__drover__drover_send');
  assert.equal(groupSummary(names('shell', 'exec_command', 'apply_patch')), 'Ran 2 commands, edited 1 file', 'Codex calls');
});

test('the old turn shape: no summaries (computed here), results as one joined text in call order', () => {
  const OLD = [
    { role: 'assistant', ts: at(1), uuid: 'o1', text: '', tools: [{ name: 'Bash', input: { command: 'npm test', description: 'run tests' } }] },
    { role: 'tool_result', ts: at(2), uuid: 'o2', count: 1, text: '[error] 2 failing' },
    { role: 'assistant', ts: at(3), uuid: 'o3', text: '', tools: [{ name: 'Read', input: '{"file_path":"/Users/someone/code/x/a.js","limit":20' + '…' }, { name: 'Grep', input: { pattern: 'TODO', path: 'src' } }] },
    { role: 'tool_result', ts: at(4), uuid: 'o4', count: 2, text: 'content\n---\nsrc/a.js:1' },
  ];
  const [g] = chatItems(OLD);
  assert.deepEqual(g.calls.map((c) => [c.summary, c.result?.text, c.result?.isError]), [['npm test', '2 failing', true], ['~/code/x/a.js', 'content', false], ['"TODO" in src', 'src/a.js:1', false]]);
  assert.equal(toolSummary('WebFetch', { url: 'https://example.com/a' }), 'https://example.com/a');
  assert.equal(toolSummary('WebSearch', { query: 'tmux popup' }), 'tmux popup');
  assert.equal(toolSummary('TodoWrite', { todos: [1, 2, 3] }), '3 items');
  assert.equal(toolSummary('Task', { description: 'review the diff', prompt: 'long' }), 'review the diff');
  assert.equal(toolSummary('Custom', { a: 1, b: 'first string' }), 'first string');
  assert.ok(toolSummary('Bash', { command: 'x'.repeat(500) }).length <= 200);
});

test('user turns: the owner is "you", a relayed peer message names its sender', () => {
  assert.equal(userTurn({ text: 'hi' }).who, 'you');
  assert.deepEqual(userTurn({ text: '<cross-session-message from-name="drover (owner)" from-mode="bypass">\nship it\n</cross-session-message>' }), { who: 'you', text: 'ship it' });
  assert.equal(userTurn({ text: '<cross-session-message from-name="drover (mcp)">\nstatus?\n</cross-session-message>' }).who, 'mcp');
  assert.equal(userTurn({ text: '<cross-session-message from-name="webapp-f8">\ndone\n</cross-session-message>' }).who, 'webapp-f8');
  assert.equal(userTurn({ text: 'x', actor: 'grok:scout' }).who, 'grok:scout');
});

test('rows: a collapsed group is one line, Enter levels show calls, then all output; a selection gutter', () => {
  const items = chatItems(NEW);
  const collapsed = rowsText(chatRows(items, 80).rows);
  const groupLine = collapsed.find((r) => r.includes('Read 1 file, ran 2 commands'));
  assert.ok(groupLine.includes('▸') && groupLine.includes('1 error'), groupLine);
  assert.ok(!collapsed.some((r) => r.includes('line 1')), 'results are hidden while collapsed');
  const one = rowsText(chatRows(items, 80, { expanded: new Map([[items[2].key, 1]]) }).rows);
  assert.ok(one.some((r) => r.includes('Bash') && r.includes('npm test')));
  assert.ok(one.some((r) => r.includes('line 4')) && !one.some((r) => r.includes('line 5')), 'the first four lines of a result');
  assert.ok(one.some((r) => r.includes('… 2 more lines (Enter shows all)')));
  const all = rowsText(chatRows(items, 80, { expanded: new Map([[items[2].key, 2]]) }).rows);
  assert.ok(all.some((r) => r.includes('line 6')));
  const { rows, spans } = chatRows(items, 80, { selected: 1, working: true });
  const [a, b] = spans[1];
  assert.ok(rowsText(rows.slice(a, b)).every((r) => r.startsWith('▌')), 'every row of the selected item is marked');
  assert.match(rowsText(rows).at(-1), /working…/);
  for (const r of rows) assert.ok(strWidth(r.map(([t]) => t).join('')) <= 80);
});

test('the answer card shows the question, each option (the highlighted one marked) and the keys', () => {
  const strip = { lane: 'wait', name: 'demo-build', ask: { label: 'needs a decision' }, dialog: { question: 'Do you want to proceed?', options: [{ n: 1, label: 'Yes', selected: true }, { n: 2, label: "Yes, and don't ask again" }, { n: 3, label: 'No' }] }, keys: ['1', '2', '3', 'Enter', 'Escape'], hash: 'h1' };
  const rows = rowsText(answerCardRows(strip, answerKeys(strip), 70));
  assert.deepEqual(rows, [
    ' ┌ needs a decision',
    ' │ Do you want to proceed?',
    ' │ ❯ 1 Yes',
    " │   2 Yes, and don't ask again",
    ' │   3 No',
    ' └ 1-3 pick · Enter approve (1) · Esc deny',
  ]);
  assert.equal(keyHints([{ key: 'Enter', label: 'deliver', hint: 'deliver' }, { key: 'Escape', label: 'drop', hint: 'drop' }]).map(([t]) => t).join(''), 'Enter deliver · Esc drop');
});

test('Markdown: headings, lists with hanging indents, verbatim code, quotes, inline styles', () => {
  const md = '# Status\n\nThree **waiting**, see `drover tui` and [the board](https://x.example/b).\n\n- first item that is long enough to wrap onto a second line\n  - nested\n1. one\n\n> quoted\n\n```js\nconst x = 1;   // spaces kept\n```\n---';
  const rows = renderMarkdown(md, 40);
  const text = rowsText(rows);
  assert.equal(text[0], 'Status');
  assert.ok(text.includes('• first item that is long enough to wrap'));
  assert.ok(text.includes('  onto a second line'), 'the hanging indent');
  assert.ok(text.includes('  • nested'));
  assert.ok(text.includes('1. one'));
  assert.ok(text.includes('│ quoted'));
  assert.ok(text.includes('  const x = 1;   // spaces kept'), 'code is verbatim');
  assert.ok(text.at(-1).startsWith('────'));
  for (const r of text) assert.ok(strWidth(r) <= 40, r);
  assert.deepEqual(inline('a **b** `c` _d_ snake_case_x [e](http://u)'), [['a ', null], ['b', 'bold'], [' ', null], ['c', 'code'], [' ', null], ['d', 'italic'], [' snake_case_x ', null], ['e', 'link'], [' (http://u)', 'dim']]);
});

test('a code fence opens whatever its info string says, so the text after the block is not swallowed as code', () => {
  for (const [open, label] of [['```12:14:src/app.js', '12:14:src/app.js'], ['```ts title="a.ts"', 'ts title="a.ts"'], ['``` js {1,3}', 'js {1,3}'], ['~~~sh `x`', 'sh `x`']]) {
    const rows = renderMarkdown(`Before\n\n${open}\n# a comment\nconst a = b * c * d;\n${open.slice(0, 3)}\n\nAfter **bold**\n\n- item`, 40);
    assert.deepEqual(rowsText(rows), ['Before', '', `  ${label}`, '  # a comment', '  const a = b * c * d;', '', 'After bold', '', '• item'], open);
    assert.deepEqual(rows[3].at(-1), ['# a comment', 'code'], `${open}: the block is code`);
    assert.deepEqual(rows[6].at(-1), ['bold', 'bold'], `${open}: the text after it is Markdown again`);
  }
  for (const indent of ['', ' ', '      ']) {
    const long = renderMarkdown(`\`\`\`1:9:${'src/deep/'.repeat(9)}app.js\nx\n\`\`\``, 24, { indent });
    assert.ok(long.every((r) => r.reduce((w, [t]) => w + strWidth(t), 0) <= 24), `a long label is cut to the width, indent ${indent.length}`);
  }
  for (const sep of ['\u2028', '\u2029']) assert.deepEqual(rowsText(renderMarkdown(`\`\`\`js${sep}\n# c\n\`\`\`\nafter **b**`, 40)), ['  js', '  # c', 'after b'], 'a Unicode line separator in the fence line does not hide the fence');
  assert.deepEqual(rowsText(renderMarkdown('```npm test``` runs it\n\nAfter **bold**', 40)), ['npm test runs it', '', 'After bold'], 'backticks closed on the same line are inline code, not a fence');
});

test('the tildes that underline an error in a traceback or a compiler message open no code block', () => {
  const trace = ['  File "total.py", line 4, in rate', '    return a / b', '           ~~^~~', '    print(rate(3, 0))', '          ~~~~^^^^^^'];
  const rows = renderMarkdown([...trace, 'ZeroDivisionError', '', 'The **fix**'].join('\n'), 60);
  assert.deepEqual([rowsText(rows)[4], ...rowsText(rows).slice(5)], [trace[4], 'ZeroDivisionError', '', 'The fix']);
  assert.ok(!rows.flat().some(([, style]) => style === 'code'), 'nothing in it is code');
  assert.deepEqual(rowsText(renderMarkdown('- step\n\n    ~~~sh\n    # c\n    ~~~\n\nafter **b**', 40)), ['• step', '', '  sh', '  # c', '', 'after b'], 'a one-word tilde fence in a nested block still opens');
  // At the left margin too: a dedented traceback, a compiler's range underline, one that starts with a caret.
  for (const [src, mark] of [['  rate(3, 0)', '  ~~~~^^^^^^'], ['  abc = def', '  ~~~ ^ ~~~'], ['  x = y', '  ^~~~~'], ['x', '~~~~^^^^'], ['    a / b', '    ~~~~^^^^']]) {
    const got = renderMarkdown(`${src}\n${mark}\nErr **b**\n\nAfter **b**`, 60);
    assert.deepEqual([rowsText(got)[0], ...rowsText(got).slice(2)], [src, 'Err b', '', 'After b'], `${mark}: the text after it is Markdown`);
    assert.ok(!got.flat().some(([, style]) => style === 'code'), `${mark}: nothing is code`);
  }
  // Up to three columns in, any other info string opens a block; from the fourth, one word at most does.
  assert.deepEqual(rowsText(renderMarkdown('   ~~~js title="a.js"\n   # c\n   ~~~\nafter **b**', 40)), ['  js title="a.js"', '  # c', 'after b']);
  assert.deepEqual(rowsText(renderMarkdown('    ~~~js title="a.js"\n    x **b**', 40)), ['    ~~~js title="a.js"', '    x b']);
});

test('a long wrapped paragraph keeps every word once, in order: continuation rows do not share their prefix', () => {
  const words = Array.from({ length: 120 }, (_, i) => `w${i}`);
  for (const md of [`- ${words.join(' ')}`, `  ${words.join(' ')}`, `> ${words.join(' ')}`, words.join(' ')]) {
    const rows = rowsText(renderMarkdown(md, 30, { indent: ' ' }));
    const got = rows.join(' ').split(/\s+/).filter((w) => /^w\d+$/.test(w));
    assert.deepEqual(got, words, `every word exactly once for ${JSON.stringify(md.slice(0, 4))}`);
    assert.ok(rows.length < 40, `${rows.length} rows: no runaway`);
    for (const r of rows) assert.ok(strWidth(r) <= 30, r);
  }
  const first = [['>', null]], rest = [['   ', null]];
  wrapSegs([['one two three four five six seven eight nine ten', null]], 12, { first, rest });
  assert.deepEqual([first, rest], [[['>', null]], [['   ', null]]], 'the prefixes passed in are not changed');
});

// ------------------------------------------------------------ tables
const TABLE = [
  '| What | Memory |',
  '|------|-------:|',
  '| TypeScript language server for the `durbofly-awesome` session | **2.9 GB** |',
  '| 21 Claude Code processes | 6.75 GB |',
].join('\n');
const textRows = (rows) => rows.map((r) => r.map(([t]) => t ?? '').join(''));
const rowW = (r) => r.reduce((n, [t]) => n + strWidth(t ?? ''), 0);

test('a pipe table is drawn in a box: bold headers, the delimiter row\'s alignment, inline Markdown in the cells', () => {
  const rows = renderMarkdown(TABLE, 100);
  const long = 'TypeScript language server for the durbofly-awesome session';
  const bar = (l, m, r) => `${l}${'─'.repeat(long.length + 2)}${m}${'─'.repeat(9)}${r}`;
  assert.deepEqual(textRows(rows), [
    bar('┌', '┬', '┐'),
    `│ ${'What'.padEnd(long.length)} │  Memory │`,
    bar('├', '┼', '┤'),
    `│ ${long} │  2.9 GB │`,
    `│ ${'21 Claude Code processes'.padEnd(long.length)} │ 6.75 GB │`,
    bar('└', '┴', '┘'),
  ], 'the Memory column is right-aligned (---:)');
  assert.equal(new Set(rows.map(rowW)).size, 1, 'every row the same width');
  assert.ok(rows[1].some(([t, st]) => t === 'What' && st === 'bold'), 'the header is bold');
  assert.ok(rows[3].some(([t, st]) => t === 'durbofly-awesome' && st === 'code'), 'code in a cell');
  assert.ok(rows[3].some(([t, st]) => t === '2.9 GB' && st === 'bold'), 'bold in a cell, the ** gone');
});

test('a table wider than the screen narrows its widest column, wraps its cells and rules between rows', () => {
  for (const w of [30, 40, 50, 64]) {
    const rows = renderMarkdown(TABLE, w, { indent: ' ' });
    assert.ok(rows.every((r) => rowW(r) <= w), `nothing past ${w}: ${textRows(rows).join('\n')}`);
    const t = textRows(rows).join('\n');
    for (const word of ['TypeScript', 'session', '6.75', 'Memory', ...(w >= 40 ? ['durbofly-awesome'] : [])]) assert.ok(t.includes(word), `${word} whole at ${w}:\n${t}`);
    assert.ok(t.includes(' │  2.9 GB │') || t.includes(' │ 2.9 GB │'), 'the narrow column keeps its width');
    assert.equal(textRows(rows).filter((r) => r.startsWith(' ├')).length, 2, 'a rule under the header and one between the wrapped rows');
  }
  const wide = renderMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |', 80);
  assert.equal(textRows(wide).filter((r) => r.startsWith('├')).length, 1, 'rows that fit on one line need no rules between them');
});

test('a table too narrow to box without breaking words becomes "header: value" blocks', () => {
  const t = textRows(renderMarkdown(TABLE, 18));
  assert.ok(!t.some((r) => /[┌│└]/.test(r)), t.join('\n'));
  assert.equal(t[0], 'What: TypeScript');
  assert.ok(t.includes('Memory: 2.9 GB') && t.includes('Memory: 6.75 GB'));
  assert.ok(t.every((r) => strWidth(r) <= 18));
});

test('table cells: escaped pipes and pipes in code spans stay in their cell; ragged rows are evened out', () => {
  assert.deepEqual(tableCells('| a \\| b | `x | y` | c |'), ['a | b', '`x | y`', 'c']);
  assert.deepEqual(tableCells('no | outer | pipes'), ['no', 'outer', 'pipes']);
  assert.deepEqual(tableAligns('|:--|:-:|--:|---|'), ['left', 'center', 'right', 'left']);
  assert.equal(tableAligns('---'), null, 'a rule, not a delimiter row');
  assert.equal(tableAligns('| a | b |'), null);
  const t = textRows(renderMarkdown('| k | v |\n|---|:-:|\n| one |\n| two | 2 | extra |', 40));
  assert.equal(t[3], '│ one │   │');
  assert.equal(t[4], '│ two │ 2 │', 'a cell past the header is dropped, a centred one centred');
  assert.equal(textRows(renderMarkdown('| only | header |\n|---|---|', 40)).length, 4, 'a header with no rows is still a box');
});

test('pipes that are not a table stay as written, and a table ends at the first line without a pipe', () => {
  assert.deepEqual(textRows(renderMarkdown('a | b\nplain text', 40)), ['a | b', 'plain text']);
  assert.deepEqual(textRows(renderMarkdown('| a | b |\n---', 40)), ['| a | b |', '─'.repeat(40)], 'a lone rule under it is a rule');
  assert.deepEqual(textRows(renderMarkdown('| a | b | c |\n|---|---|', 40)), ['| a | b | c |', '┼───┼───┼'], 'a delimiter row with another column count is not a table');
  const t = textRows(renderMarkdown('| a |\n|---|\n| 1 |\nafter the table', 40));
  assert.equal(t.at(-1), 'after the table');
  assert.equal(t.at(-2), '└───┘');
});
