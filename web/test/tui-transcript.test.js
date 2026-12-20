// The session's chat, OpenCode style: one dense line per tool call with a glyph per tool, a block when expanded (10
// lines, then "… N more lines", then all), the owner's bar with the receipt and QUEUED badge, thinking folded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolLine, toolKind, editCounts, transcriptItems, transcriptRows, blockLines, itemText, BLOCK_LINES } from '../tui/transcript.js';
import { rowText } from '../tui/screen.js';

const line = (name, input, result, opts) => toolLine({ name, input, result }, opts).join(' ');

test('a tool call is one line: a glyph per tool, its words, +N −M on an edit, the count of a search', () => {
  assert.equal(line('Bash', { command: 'npm test' }), '$ npm test');
  assert.equal(line('Read', { file_path: '/home/demo/code/demo/src/parser.js' }), '→ Read ~/code/demo/src/parser.js');
  assert.equal(line('Edit', { file_path: 'src/api.rs', old_string: 'a', new_string: 'b\nc\nd' }), '← Edit src/api.rs  +3 −1');
  assert.equal(line('Write', { file_path: 'notes.md', content: 'one\ntwo\n' }), '← Write notes.md  +2');
  assert.equal(line('MultiEdit', { file_path: 'x.js', edits: [{ old_string: 'a\nb', new_string: 'c' }, { old_string: 'd', new_string: 'e\nf' }] }), '← Edit x.js  +3 −3');
  assert.equal(line('Grep', { pattern: 'Router::new', path: 'src' }, { isError: false, text: 'src/a.rs\nsrc/b.rs\nsrc/c.rs' }), '✱ Grep "Router::new" in src · 3');
  assert.equal(line('Glob', { pattern: '**/*.md' }, { isError: false, text: 'No files found' }), '✱ Glob "**/*.md" · 0');
  assert.equal(line('WebFetch', { url: 'https://example.com/x' }), '◈ Fetch https://example.com/x');
  assert.equal(line('WebSearch', { query: 'tmux popup' }), '◈ Search tmux popup');
  assert.equal(line('TodoWrite', { todos: [{ status: 'completed' }, { status: 'in_progress' }, { status: 'pending' }] }), '☐ Todos 1/3');
  assert.equal(line('Task', { description: 'write the tests', subagent_type: 'Explore' }), '◇ Explore write the tests');
  assert.equal(line('mcp__drover__drover_send', { id: 'x', message: 'hi' }), '⚙ mcp__drover__drover_send x');
  assert.equal(line('shell', { command: ['git', 'status'] }), '$ git status', 'Codex names its shell differently');
  assert.equal(line('Edit', { file_path: 'a', old_string: 'x', new_string: 'y' }, null, { ascii: true }), '< Edit a  +1 -1', 'ASCII at a phone width');
  assert.equal(toolKind('apply_patch'), 'write');
  assert.equal(editCounts('Read', { file_path: 'x' }), null);
});

const TURNS = [
  { role: 'user', uuid: 'u1', ts: '2026-12-20T05:00:00Z', text: 'Make the parser keep line numbers.' },
  { role: 'thinking', uuid: 'th1' },
  { role: 'assistant', uuid: 'a1', text: 'I will **read** it first.', tools: [{ id: 't1', name: 'Read', input: { file_path: 'src/parser.js' } }, { id: 't2', name: 'Bash', input: { command: 'npm test' } }] },
  { role: 'tool_result', uuid: 'r1', results: [{ toolUseId: 't1', text: 'line\n'.repeat(25) }, { toolUseId: 't2', isError: true, text: '1 failing' }] },
  { role: 'assistant', uuid: 'a2', text: '', tools: [{ id: 't3', name: 'Edit', input: { file_path: 'src/parser.js', old_string: 'old', new_string: 'new' } }] },
];

test('items: one per tool call, results joined by id, thinking kept as one item', () => {
  const items = transcriptItems(TURNS);
  assert.deepEqual(items.map((i) => i.kind), ['user', 'thinking', 'text', 'tool', 'tool', 'tool']);
  assert.equal(items[3].result.text.split('\n').length, 26);
  assert.equal(items[4].result.isError, true);
  assert.equal(items[5].result, null, 'no result yet: running');
  const old = transcriptItems([{ role: 'assistant', text: '', tools: [{ name: 'Bash', input: { command: 'ls' } }, { name: 'Bash', input: { command: 'pwd' } }] }, { role: 'tool_result', text: 'a\n---\n[error] b' }]);
  assert.deepEqual(old.map((i) => [i.result.text, i.result.isError]), [['a', false], ['b', true]], 'the old daemon\'s joined text');
});

test('rows: the owner\'s bar with the receipt and QUEUED, Markdown text indented, tool lines, a block of 10 then more, then all', () => {
  const items = transcriptItems([...TURNS, { role: 'user', uuid: 'local-1', text: 'and run them again', local: true, receipt: ['queued: it runs after the current turn', 'queued'], queued: true }]);
  let { rows, spans } = transcriptRows(items, 80);
  let text = rows.map(rowText);
  assert.match(text[0], /^ ┃ Make the parser keep line numbers\.\s+(\w{3} \d+ )?\d\d:\d\d$/, 'the time right of the first line');
  assert.ok(text.some((r) => /^ {3}∴ Thinking$/.test(r)), 'thinking folded into one line');
  assert.ok(text.some((r) => /^ {3}I will read it first\.$/.test(r)), 'Markdown, no frame');
  assert.ok(text.some((r) => /^ {3}→ Read src\/parser\.js ▸$/.test(r)), 'a done call can expand');
  assert.ok(text.some((r) => /^ {3}\$ npm test ▸$/.test(r)));
  assert.ok(text.some((r) => /^ {3}← Edit src\/parser\.js {2}\+1 −1…$/.test(r)), 'a running call: no result yet');
  assert.ok(text.some((r) => /┃ and run them again {2} QUEUED $/.test(r)), 'the QUEUED badge while it waits behind a turn');
  assert.ok(text.some((r) => /┃ queued: it runs after the current turn$/.test(r)), 'the receipt under the sent turn');
  assert.equal(spans.length, items.length);
  const read = items.findIndex((i) => i.name === 'Read');
  ({ rows } = transcriptRows(items, 80, { expanded: new Map([[items[read].key, 1]]), selected: read }));
  text = rows.map(rowText);
  assert.equal(text.filter((r) => r.includes('┃ line')).length, BLOCK_LINES);
  assert.ok(text.some((r) => r.includes('… 15 more lines  e all')));
  assert.ok(text.some((r) => r.startsWith('▌  → Read')), 'the item cursor in the gutter');
  ({ rows } = transcriptRows(items, 80, { expanded: new Map([[items[read].key, 2]]) }));
  assert.equal(rows.map(rowText).filter((r) => r.includes('┃ line')).length, 25, 'all of it');
  const edit = items.find((i) => i.name === 'Edit');
  assert.deepEqual(blockLines(edit).map(([l, st]) => [l, st]).slice(0, 2), [['- old', 'diffDel'], ['+ new', 'diffAdd']], 'an edit expands to its diff');
  assert.equal(itemText(items.find((i) => i.name === 'Bash')), '$ npm test\n1 failing');
});
