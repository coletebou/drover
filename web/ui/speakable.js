// A session's reply as words a voice can read (the "Read last reply" button). Pure: text in, text out.
//
// A reply is Markdown written to be read, not heard. What a voice would spell out letter by letter or read for a
// minute is replaced by a short stand-in: a code block, a table, a link, a long path, a hash. What a speech engine
// might take for a command is removed: HTML and SSML tags, the embedded commands some operating system voices
// accept ("[[slnc 5000]]"), control characters. The text can come from a bot or from a session reading untrusted
// pages, so nothing in it is ever interpreted: it is only ever turned into more plain words.
//
// Length: alerts speak one line, cut at 300 characters (speech.js). A reply is cut at REPLY_CAP, 1500 characters,
// about 250 words and a minute and a half at a normal rate: long enough for a typical final message or the start
// of a long one, short enough that stopping is rarely needed. The cut falls at the end of a sentence when one is in
// reach, and the voice then says that the rest is on screen. What was omitted (a code block costs "Code block
// omitted.") is counted after it is replaced, so a big block does not use up the cap.

/** Most characters of a reply that are spoken before the cut. */
export const REPLY_CAP = 1500;
/** Said after a cut reply. */
export const TRUNCATION_NOTE = 'That is the start of the reply; the rest is on screen.';
/** The most the voice is ever given for one reply: the capped text, a space and the note. */
export const SPOKEN_MAX = REPLY_CAP + TRUNCATION_NOTE.length + 1;
/** Input beyond this is never looked at: a reply this long is cut long before it. */
const SCAN_MAX = 50_000;
/** Inline code longer than this is "code", not read. */
const INLINE_CODE_MAX = 30;

// Control characters except tab and newline, C1 controls, zero-width and bidirectional marks, the byte order mark.
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const REF_DEF = /^ {0,3}\[[^\]\n]+\]:\s+\S+.*$/;
const LONG_ID = /\b[A-Za-z0-9+=-]{28,}\b/g;

/** The file name at the end of a path-like token, or null when the token is not a long path. */
function pathBase(tok) {
  if (/^[\d/]+$/.test(tok)) return null;                                             // a date, a fraction
  if (/^[A-Za-z]:\\/.test(tok)) { const parts = tok.split('\\').filter(Boolean); return parts.length > 2 ? parts.at(-1) : null; }
  if (/^(~|\.{1,2})?(\/[^\s/]+){2,}\/?$/.test(tok) || /^[\w.@+-]+(\/[\w.@+-]+){2,}\/?$/.test(tok)) return tok.split('/').filter(Boolean).at(-1) ?? null;
  return null;
}

/** Does this line start a Markdown table (a header row with pipes followed by a separator row)? */
const startsTable = (line, next) => line.includes('|') && next !== undefined && next.includes('-') && TABLE_SEP.test(next) && next.includes('|');

// Every pattern that looks for a closing bracket is bounded, and none lets a label run through another opening
// bracket except as one short "[..]" inside it (a label like "arr[0]"), so text made of nothing but opening brackets
// costs a fixed amount per bracket, not a scan to the end of the line from each. A label is at most 200 characters,
// a link target 500 (past that a bracket is just a bracket).
const LABEL = String.raw`(?:[^\[\]\n]|\[[^\[\]\n]{0,50}\]){1,200}`;
const IMAGE = new RegExp(String.raw`!\[(${LABEL.replace('{1,200}', '{0,200}')})\]\([^)\n]{0,500}\)`, 'g');
const LINK = new RegExp(String.raw`\[(${LABEL})\]\([^)\n]{0,500}\)`, 'g');
const REFERENCE = new RegExp(String.raw`\[(${LABEL})\]\[[^\[\]\n]{0,100}\]`, 'g');
/** A whitespace-delimited token longer than this is never a path to shorten (and is not looked at for one). */
const TOKEN_MAX = 300;

/**
 * The last step of every block, after everything that rewrites text, so nothing earlier can rebuild what it
 * removes: an embedded speech command ("[[slnc 5000]]", also whole when emphasis marks or a code span had split
 * its brackets), then any double bracket left, then any angle bracket.
 */
function lastStep(t) {
  return t.replace(/\[\[[^\[\]\n]{0,200}\]\]/g, ' ').replace(/\[\[|\]\]/g, ' ').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Remove every closed HTML comment in one pass from left to right. A pattern scanning to the end from each `<!--` with no closer
 * is quadratic on hostile text; this never looks at a character twice. An unclosed comment is left for the later rules, as before.
 */
function withoutComments(t) {
  let out = '';
  let from = 0;
  for (;;) {
    const open = t.indexOf('<!--', from);
    if (open < 0) break;
    const close = t.indexOf('-->', open + 4);
    if (close < 0) break;
    out += `${t.slice(from, open)} `;
    from = close + 3;
  }
  return out + t.slice(from);
}

/** Turn one block of inline Markdown into plain words, counting what was replaced. */
function inline(text, omitted) {
  let t = text;
  t = withoutComments(t);
  // Bounded: with no closer, an unbounded scan from every opener is quadratic (a hostile reply froze the tab for a second). A
  // bracketed link longer than the bound is read by the later rules instead.
  t = t.replace(/<(https?:\/\/[^>\s]{1,500}|www\.[^>\s]{1,500})>/gi, () => { omitted.links += 1; return 'link'; });
  t = t.replace(IMAGE, (_m, alt) => alt.trim() || 'image');
  t = t.replace(LINK, '$1');
  t = t.replace(REFERENCE, '$1');
  t = t.replace(/\[\[[^\[\]\n]{0,200}\]\]/g, ' ').replace(/\[\[|\]\]/g, ' ');               // embedded speech commands, closed or not (lastStep repeats this)
  t = t.replace(/<\/?[A-Za-z][^<>\n]{0,200}>/g, ' ');                                  // HTML, SSML
  // No angle bracket reaches the voice, so nothing left can read as a tag: arrows and comparisons become words.
  t = t.replace(/=>|->/g, ' to ').replace(/</g, ' less than ').replace(/>/g, ' greater than ');
  t = t.replace(/(^|[\s(])(?:https?:\/\/|www\.)[^\s)<>\]]+/gi, (_m, pre) => { omitted.links += 1; return `${pre}link`; });
  t = t.replace(/(`{1,3})([^`\n]+?)\1/g, (_m, _f, code) => (code.length > INLINE_CODE_MAX ? 'code' : code.trim()));
  t = t.replace(/\*{1,3}|~~|(?<![A-Za-z0-9])_{1,3}|_{1,3}(?![A-Za-z0-9])/g, '');      // emphasis marks, not snake_case
  t = t.replace(/(?<=[A-Za-z0-9])_(?=[A-Za-z0-9])/g, ' ');
  // Paths by their file name, token by token (a token is the run between spaces, less the punctuation around it).
  t = t.split(/(\s+)/).map((part) => {
    if (part.length > TOKEN_MAX) return part;
    const m = part.match(/^([("'[{]*)(.*?)([)"'\]},.;:!?]*)$/s);
    if (!m) return part;
    const base = pathBase(m[2]);
    if (base === null) return part;
    omitted.paths += 1;
    return `${m[1]}${base}${m[3]}`;
  }).join('');
  t = t.replace(LONG_ID, 'an identifier');
  return lastStep(t);
}

/** The cut: at a sentence end when one is in reach, else at a word. */
function cut(text, cap) {
  const head = text.slice(0, cap);
  let end = -1;
  for (const m of head.matchAll(/[.!?](?=\s|$)/g)) end = m.index + 1;
  if (end >= cap * 0.5) return head.slice(0, end).trim();
  const space = head.lastIndexOf(' ');
  return (space > 0 ? head.slice(0, space) : head).trim();
}

/**
 * A reply as spoken text: { text, truncated, omitted: { code, table, links, paths } }. text is '' when there is
 * nothing to say. opts.cap overrides REPLY_CAP (tests, and a caller that wants a shorter read).
 */
export function speakable(markdown, { cap = REPLY_CAP } = {}) {
  const omitted = { code: 0, table: 0, links: 0, paths: 0 };
  if (typeof markdown !== 'string' || !markdown.trim()) return { text: '', truncated: false, omitted };
  const lines = markdown.slice(0, SCAN_MAX).replace(/\r\n?/g, '\n').replace(INVISIBLE, '').split('\n');
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push(para.join(' ')); para = []; } };
  const stand = (word) => { flush(); if (blocks.at(-1) !== word) blocks.push(word); };
  let fence = null;                                                                    // the open fence: { ch, len }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = line.match(FENCE);
    if (open) { fence = { ch: open[1][0], len: open[1].length }; omitted.code += 1; stand('Code block omitted.'); continue; }
    if (startsTable(line, lines[i + 1])) {
      omitted.table += 1; stand('Table omitted.');
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) i += 1;
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (RULE.test(line) || REF_DEF.test(line)) { flush(); continue; }
    const item = line.match(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    const head = line.match(/^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    const quote = line.match(/^\s*>[> ]*(.*)$/);
    if (item || head || quote) { flush(); blocks.push((item ?? head ?? quote)[1]); continue; }
    para.push(line.trim());
  }
  flush();
  const parts = [];
  for (const b of blocks) {
    const words = b === 'Code block omitted.' || b === 'Table omitted.' ? b : inline(b, omitted);
    if (!words) continue;
    parts.push(/[.!?:;,]["')\]]?$/.test(words) ? words : `${words}.`);
  }
  const all = lastStep(parts.join(' '));
  if (all.length <= cap) return { text: all, truncated: false, omitted };
  return { text: `${cut(all, cap)} ${TRUNCATION_NOTE}`, truncated: true, omitted };
}
