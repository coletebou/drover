// Fenced code in the chat's Markdown (lib/chat.js markdownBlocks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdownBlocks } from '../lib/chat.js';

test('markdown blocks: a fence with any info string opens a code block, so the text after it stays text', () => {
  // The language is the info string's first word; the rest (a title, line numbers, a path) is not shown.
  for (const [info, lang] of [['c#', 'c#'], ['js title="app.js"', 'js'], ['ts {1,3}', 'ts'], ['12:20:src/app.ts', '12:20:src/app.ts'], [' diff a.txt ', 'diff']]) {
    assert.deepEqual(markdownBlocks(`Before\n\`\`\`${info}\nx = 1\n\`\`\`\nAfter **this**`), [
      { type: 'p', text: 'Before' }, { type: 'code', lang, text: 'x = 1' }, { type: 'p', text: 'After **this**' },
    ], info);
  }
  assert.deepEqual(markdownBlocks('~~~md `a`\nx\n~~~\nAfter'), [{ type: 'code', lang: 'md', text: 'x' }, { type: 'p', text: 'After' }], 'a tilde fence may have backticks after it');
  assert.deepEqual(markdownBlocks('```npm test``` passes\nAfter'), [{ type: 'p', text: '```npm test``` passes\nAfter' }], 'inline code is not a fence');
});
