// Display width, cutting and sanitizing for the TUI (tui/width.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { strWidth, truncate, fit, padStart, wrap, sanitize, oneLine, clusters, codePointWidth } from '../tui/width.js';

test('width counts columns the way terminals draw them', () => {
  assert.equal(strWidth('hello'), 5);
  assert.equal(strWidth(''), 0);
  assert.equal(strWidth('漢字'), 4, 'CJK is two columns each');
  assert.equal(strWidth('ｱｲ'), 2, 'halfwidth katakana is one column');
  assert.equal(strWidth('Ａ'), 2, 'fullwidth Latin is two');
  assert.equal(strWidth('한국'), 4, 'Hangul syllables are wide');
  assert.equal(strWidth('e\u0301'), 1, 'a combining mark adds nothing');
  assert.equal(strWidth('\u00e9'), 1, 'and the precomposed form is one column too');
  assert.equal(strWidth('a\u200bb'), 2, 'a zero width space adds nothing');
  assert.equal(strWidth('👍'), 2);
  assert.equal(strWidth('\u{1F44D}\u{1F3FD}'), 2, 'a skin tone joins its emoji');
  assert.equal(strWidth('\u{1F469}\u200D\u{1F4BB}'), 2, 'a ZWJ sequence is one cell');
  assert.equal(strWidth('\u{1F1FA}\u{1F1F8}'), 2, 'a flag is one cell');
  assert.equal(strWidth('\u263A'), 1, 'text presentation by default');
  assert.equal(strWidth('\u263A\uFE0F'), 2, 'VS16 asks for the emoji form');
  assert.equal(strWidth('1\uFE0F\u20E3'), 2, 'a keycap');
  assert.equal(strWidth('a\x07b'), 2, 'controls take no column');
  assert.equal(codePointWidth(0x4e00), 2);
  assert.equal(codePointWidth(0x0301), 0);
  assert.deepEqual(clusters('ab'), ['a', 'b']);
  assert.deepEqual(clusters('e\u0301\u{1F44D}\u{1F3FD}'), ['e\u0301', '\u{1F44D}\u{1F3FD}']);
  assert.equal(strWidth('a\u0301b\u0302'), 2, 'marks after each letter');
});

test('truncate cuts to the width with an ellipsis and never splits a wide character', () => {
  assert.equal(truncate('hello world', 20), 'hello world');
  assert.equal(truncate('hello world', 8), 'hello w…');
  assert.equal(strWidth(truncate('hello world', 8)), 8);
  assert.equal(truncate('漢字漢字漢字', 7), '漢字漢…', 'two columns per character, one for the ellipsis');
  assert.equal(truncate('漢字漢字漢字', 6), '漢字…', 'the third character would straddle the limit');
  assert.equal(strWidth(truncate('漢字漢字漢字', 6)), 5);
  assert.equal(truncate('abc', 1), '…');
  assert.equal(truncate('abc', 0), '');
  assert.equal(truncate('\u{1F469}\u200D\u{1F4BB}'.repeat(3), 5), '\u{1F469}\u200D\u{1F4BB}'.repeat(2) + '…');
  assert.equal(truncate('abcdef', 4, ''), 'abcd', 'no ellipsis when asked');
});

test('fit and padStart make exact widths', () => {
  assert.equal(fit('ab', 5), 'ab   ');
  assert.equal(fit('漢字漢字', 5), '漢字…');
  assert.equal(strWidth(fit('漢字漢字漢', 6)), 6);
  assert.equal(padStart('42', 5), '   42');
  assert.equal(padStart('toolong', 3), 'to…');
});

test('wrap moves words whole, breaks words longer than a line, keeps paragraphs and indentation', () => {
  assert.deepEqual(wrap('the quick brown fox jumps over the lazy dog', 10), ['the quick', 'brown fox', 'jumps over', 'the lazy', 'dog']);
  assert.deepEqual(wrap('a\n\nb', 10), ['a', '', 'b']);
  assert.deepEqual(wrap('  indented text that wraps around here', 12), ['  indented', 'text that', 'wraps around', 'here']);
  assert.deepEqual(wrap('averyveryverylongword ok', 8), ['averyver', 'yverylon', 'gword ok']);
  assert.deepEqual(wrap('漢字漢字漢字', 5, { words: false }), ['漢字', '漢字', '漢字']);
  for (const line of wrap('Two sessions are waiting on you: demo-build wants to run npm test 漢字 👍🏽 and more words here', 13)) assert.ok(strWidth(line) <= 13, line);
  assert.deepEqual(wrap('trailing spaces   ', 40), ['trailing spaces']);
});

test('sanitize removes escape sequences and controls, so data never drives the terminal', () => {
  assert.equal(sanitize('a\x1b[31mred\x1b[0mb'), 'aredb');
  assert.equal(sanitize('x\x1b]52;c;aGk=\x07y'), 'xy', 'an OSC 52 (clipboard) is dropped');
  assert.equal(sanitize('x\x1b]8;;http://e\x1b\\link\x1b]8;;\x1b\\y'), 'xlinky', 'hyperlink OSC with ST');
  assert.equal(sanitize('a\x00b\x08c\x9bd'), 'abcd', 'C0 and C1 controls go');
  assert.equal(sanitize('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(sanitize('a\tb', { tabSize: 4 }), 'a   b');
  assert.equal(sanitize('ab\tc', { tabSize: 8 }), 'ab      c');
  assert.equal(oneLine('  two\n lines\t here '), 'two lines here');
});

test('sanitize removes a whole escape sequence, never leaving its last bytes as text', () => {
  assert.equal(sanitize('\x1b[1mok\x1b(B\x1b[m done'), 'ok done', 'what tput sgr0 prints');
  assert.equal(sanitize('\x1b7saved\x1b8'), 'saved', 'save and restore cursor');
  for (const c of '78=>MDEHNOZc~|') assert.equal(sanitize(`a\x1b${c}b`), 'ab', `ESC ${c}`);
  for (const c of ['(B', '(0', ')0', '*B', '+B', '-A', '.A', '/A', '("4', '%G', '#8']) assert.equal(sanitize(`a\x1b${c}b`), 'ab', `ESC ${c}`);
  for (const c of ['[?25h', '[?2004l', '[0 q', '[>4;2m', '[!p']) assert.equal(sanitize(`a\x1b${c}b`), 'ab', `CSI: ESC ${c}`);
  for (const c of [']0;t\x07', ']0;t\x1b\\', 'P1$r0m\x1b\\', '_Gi=1\x1b\\', '^pm\x1b\\', 'Xsos\x1b\\', 'ktitle\x1b\\']) assert.equal(sanitize(`a\x1b${c}b`), 'ab', `string: ESC ${JSON.stringify(c)}`);
  for (const c of ['', '(', '[', '[?25', '[0 ', ']0;t', 'P1$r', '\x1b']) assert.equal(sanitize(`a\x1b${c}`), 'a', `cut off after ESC ${c}`);
  assert.equal(sanitize('a\x1b\nb'), 'a\nb', 'a line break after a stray ESC stays');
  assert.equal(sanitize('a\x1b[3\nb'), 'a\nb', 'and after an unfinished sequence');
  assert.equal(sanitize('a\x1b\tb'), 'a   b');
  assert.equal(sanitize('a\x1b漢 é'), 'a漢 é');
  assert.equal(sanitize('press \x1b to quit'), 'press  to quit', 'a stray ESC before a space takes no text with it');
  assert.equal(sanitize('f(B) = 7 > 8; #8 %G [31m ]0;t'), 'f(B) = 7 > 8; #8 %G [31m ]0;t', 'the same characters without an ESC are text');
});

test('sanitize takes no text with a sequence that is not one, or that was cut off', () => {
  for (const c of ['k', 'X']) assert.equal(sanitize(`a\x1b${c}title\nreal 1\nreal 2\nreal 3\x1b\\ tail`), 'atitle\nreal 1\nreal 2\nreal 3 tail', `ESC ${c} does not reach over a line break`);
  for (const t of ['--------------------\nnext', '#### Heading', '-- dash dash', '- item', '... more', '$5.00', '%d of 3', '[=====\nnext', '[-----\nnext']) assert.equal(sanitize(`\x1b${t}`), t.replace(/^\[/, ''), `ESC before ${JSON.stringify(t)}`);
  for (const c of ['$B', '$(D', '( @', '%/G']) assert.equal(sanitize(`a\x1b${c}b`), 'ab', `ESC ${c}`);
  for (const c of ['(', '$', '$(', '#', '%', '[', '[?25', '[0 ']) assert.equal(sanitize(`a\x1b${c}\r\nb`), 'a\nb', `cut off at a line break after ESC ${c}`);
  for (const c of [']0;t', 'P1$r', '_Gi=1', '^pm', ']0;t\x1b']) for (const nl of ['\n', '\r\n', '\r']) assert.equal(sanitize(`a\x1b${c}${nl}real 1\nreal 2\nreal 3`), 'a\nreal 1\nreal 2\nreal 3', `a string cut off after ESC ${JSON.stringify(c)} ends with its line`);
  assert.equal(sanitize('a\x1b]0;t\nreal 1\n\x1b]8;;http://e\x1b\\link\x1b]8;;\x1b\\ end'), 'a\nreal 1\nlink end', 'nor does it run on to a later terminator');
  assert.equal(sanitize('a\x1b]0;t\nreal 1\nreal 2\nreal 3\x07 tail'), 'a\nreal 1\nreal 2\nreal 3 tail', 'an OSC never spans lines, even to a terminator');
  assert.equal(sanitize('\x1bPq#0;2;0;0;0\n#0~~@@vv\n-~~\n\x1b\\after'), 'after', 'an ended DCS does (sixel image data)');
  for (const c of ['_Ga=T;AAAA', '^pm']) assert.equal(sanitize(`a\x1b${c}\nBBBB\n\x1b\\b`), 'ab', `and so does ESC ${c}`);
  for (const c of ['P1$r', '_q', '^pm']) assert.equal(sanitize(`a\x1b${c}\x07 real 1\nreal 2\n\x1b\\b`), 'a real 1\nreal 2\nb', `ESC ${c} ended by a BEL does not run on to a later ST`);
  assert.equal(sanitize('\x1b[31\x1b[0mred'), 'red', 'a CSI cut off by the next sequence');
  assert.equal(sanitize('ok \x1b[31…'), 'ok …', 'a CSI clipped with an ellipsis');
  assert.equal(sanitize('\x1b[38;5\tb'), '    b', 'a CSI cut off by a tab');
  assert.equal(sanitize('\x1b[31 = 31'), '31 = 31', 'digits before text that ends no sequence stay');
  for (const st of ['\x07', '\x1b\\']) assert.equal(sanitize(`x\x1b]52;c;${'aGk='.repeat(500)}${st}y\x1b]0;a title${st}z\x1b]8;;http://e${st}link\x1b]8;;${st}!`), 'xyzlink!', 'OSC 52, a title and a hyperlink, ended');
});
