// Fenced code in the chat's Markdown (lib/chat.js markdownBlocks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdownBlocks } from '../lib/chat.js';

test('markdown blocks: a fence with any info string opens a code block, so the text after it stays text', () => {
  // The language is the info string's first word; `info` is all of it when it is more than that word.
  for (const [info, lang] of [['c#', 'c#'], ['js title="app.js"', 'js'], ['ts {1,3}', 'ts'], ['12:20:src/app.ts', '12:20:src/app.ts'], [' diff a.txt ', 'diff']]) {
    assert.deepEqual(markdownBlocks(`Before\n\`\`\`${info}\nx = 1\n\`\`\`\nAfter **this**`), [
      { type: 'p', text: 'Before' }, { type: 'code', lang, info: info.trim(), text: 'x = 1' }, { type: 'p', text: 'After **this**' },
    ], info);
  }
  assert.deepEqual(markdownBlocks('~~~md `a`\nx\n~~~\nAfter'), [{ type: 'code', lang: 'md', info: 'md `a`', text: 'x' }, { type: 'p', text: 'After' }], 'a tilde fence may have backticks after it');
  assert.deepEqual(markdownBlocks('```npm test``` passes\nAfter'), [{ type: 'p', text: '```npm test``` passes\nAfter' }], 'inline code is not a fence');
});

test('markdown blocks: a line separator (U+2028, U+2029) in the info string still opens the block', () => {
  for (const sep of ['\u2028', '\u2029']) {
    for (const f of ['~~~', '```']) {
      assert.deepEqual(markdownBlocks(`${f}js a${sep}b\nx\n${f}\nAfter`), [{ type: 'code', lang: 'js', info: `js a${sep}b`, text: 'x' }, { type: 'p', text: 'After' }]);
    }
  }
});

test('markdown blocks: a long run of fence characters is read in linear time', () => {
  const t0 = Date.now();
  for (const c of ['~', '`']) {
    for (const end of ['\u2028', '\u2028`', ' x', ' x`']) markdownBlocks(c.repeat(100_000) + end);
    // A long line inside a block, checked against the closing fence.
    const line = `${c.repeat(100_000)}${' '.repeat(100_000)}x`;
    assert.deepEqual(markdownBlocks(`${c.repeat(3)}\n${line}`), [{ type: 'code', lang: '', text: line }]);
  }
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

test('markdown blocks: only a bare fence of the same character, at least as long, closes a block', () => {
  const after = { type: 'p', text: 'After' };
  // A fence line with an info string is content.
  assert.deepEqual(markdownBlocks('```md\n```js a\nx\n```\nAfter'), [{ type: 'code', lang: 'md', text: '```js a\nx' }, after]);
  // A longer bare fence closes, spaces after it too.
  assert.deepEqual(markdownBlocks('```\nx\n`````  \nAfter'), [{ type: 'code', lang: '', text: 'x' }, after]);
  // A shorter fence, or one of the other character, does not.
  assert.deepEqual(markdownBlocks('````md\n```js\nx\n```\n````\nAfter'), [{ type: 'code', lang: 'md', text: '```js\nx\n```' }, after]);
  assert.deepEqual(markdownBlocks('~~~\n```\n~~~\nAfter'), [{ type: 'code', lang: '', text: '```' }, after]);
  // Never closed: it runs to the end.
  assert.deepEqual(markdownBlocks('```md\nx\n```js a\ny'), [{ type: 'code', lang: 'md', text: 'x\n```js a\ny' }]);
  assert.deepEqual(markdownBlocks('```js a\r\nx\r\n```\r\nAfter'), [{ type: 'code', lang: 'js', info: 'js a', text: 'x' }, after], 'CRLF');
});

test('markdown blocks: the tildes under an error in a traceback do not open a code block', () => {
  const trace = 'Traceback (most recent call last):\n  File "/srv/app/total.py", line 9, in <module>\n    print(rate(3, 0))\n          ~~~~^^^^^^\n  File "/srv/app/total.py", line 4, in rate\n    return a / b\n           ~~^~~\nZeroDivisionError: division by zero';
  assert.deepEqual(markdownBlocks(`${trace}\n\nThe **fix**:\n\n- one`), [{ type: 'p', text: trace }, { type: 'p', text: 'The **fix**:' }, { type: 'ul', items: ['one'] }]);
  for (const mark of ["    ~~~~~~~~ expected ';'", '\t~~~^~~~']) {
    assert.deepEqual(markdownBlocks(`x = 1\n${mark}\n\nAfter`), [{ type: 'p', text: `x = 1\n${mark}` }, { type: 'p', text: 'After' }], mark);
  }
  // At the left margin too: a dedented traceback, a compiler's range underline, one that starts with a caret.
  for (const [src, mark] of [['  rate(3, 0)', '  ~~~~^^^^^^'], ['  abc = def', '  ~~~ ^ ~~~'], ['  x = y', '  ^~~~~'], ['x', '~~~~^^^^']]) {
    assert.deepEqual(markdownBlocks(`${src}\n${mark}\nErr\n\nAfter **b**\n\n- one`), [{ type: 'p', text: `${src}\n${mark}\nErr` }, { type: 'p', text: 'After **b**' }, { type: 'ul', items: ['one'] }], mark);
  }
  // Up to three spaces in, any other info string opens a block; further in (a fence in a list item), one word does.
  assert.deepEqual(markdownBlocks('   ~~~js title="a"\nx\n~~~\nAfter'), [{ type: 'code', lang: 'js', info: 'js title="a"', text: 'x' }, { type: 'p', text: 'After' }]);
  assert.deepEqual(markdownBlocks('    ~~~js\nx\n    ~~~\nAfter'), [{ type: 'code', lang: 'js', text: 'x' }, { type: 'p', text: 'After' }]);
  assert.deepEqual(markdownBlocks('    ```js title="a"\nx\n    ```\nAfter'), [{ type: 'code', lang: 'js', info: 'js title="a"', text: 'x' }, { type: 'p', text: 'After' }]);
});

test('markdown blocks: text after a fence that is more than a language word is kept in `info`, to be shown', () => {
  for (const [src, info, text] of [
    ['~~~struck~~~ text', 'struck~~~ text', ''],
    ['``` is the marker for code', 'is the marker for code', ''],
    ['~~~ Section ~~~', 'Section ~~~', ''],
    ['~~~~~ expected x', 'expected x', ''],
    ['See this:\n\n```12:20:src/app.ts\nq\n```\nDone', '12:20:src/app.ts', 'q'],
  ]) {
    const b = markdownBlocks(src).find((x) => x.type === 'code');
    assert.deepEqual([b.info, b.text], [info, text], src);
  }
  // A bare language word, or nothing, is not shown: no `info`.
  for (const lang of ['js', 'python', 'c++', 'objective-c', '']) {
    assert.deepEqual(markdownBlocks(`\`\`\`${lang}\nx\n\`\`\``), [{ type: 'code', lang, text: 'x' }], lang);
  }
});
