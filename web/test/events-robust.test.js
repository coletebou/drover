import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { append, readAll, fold } from '../core/events.js';

// A writer that died part way (a crash, a full disk) or a file saved without its final newline leaves the truth file
// ending mid-line. The next append must start a line of its own: glued to that end, neither line parses again.
const line = (id, ts) => JSON.stringify({ id, ts, host: 'box-a', actor: 't', type: 'note', about: 'x', text: id });
const A = line('a', '2026-01-01T00:00:01Z'), B = line('b', '2026-01-01T00:00:02Z');
const NEW = { type: 'note', about: 'x', text: 'new', ts: '2026-01-01T00:00:03Z' };
const texts = (evs) => evs.map((e) => e.text);
async function setup(body) {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'drover-robust-')), 'events.jsonl');
  if (body !== undefined) await writeFile(file, body);
  return file;
}

test('an append after a torn last line is kept, and the torn bytes stay as they were', async () => {
  const torn = `${A}\n${B.slice(0, 30)}`;
  const file = await setup(torn);
  const stored = await append(NEW, { file });
  const all = await readAll(file);
  assert.deepEqual(texts(all), ['a', 'new']);
  assert.equal(fold(all).last, stored.id);
  assert.equal(await readFile(file, 'utf8'), `${torn}\n${JSON.stringify(stored)}\n`);
});

test('an append after a complete last line without its newline keeps both events', async () => {
  const file = await setup(`${A}\n${B}`);
  await append(NEW, { file });
  assert.deepEqual(texts(await readAll(file)), ['a', 'b', 'new']);
});

test('a reader that already read the unterminated line sees the append once, and the old line once', async () => {
  const file = await setup(`${A}\n${B}`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'b']);
  await append(NEW, { file });
  assert.deepEqual(texts(await readAll(file)), ['a', 'b', 'new']);
});

test('an append to a daily segment that ends mid-line is kept too', async () => {
  const file = await setup(`${A}\n`);
  const dir = file.slice(0, -'.jsonl'.length);
  await mkdir(dir);
  await writeFile(path.join(dir, '2026-01-01.jsonl'), B.slice(0, 30));
  await append(NEW, { file });
  assert.deepEqual(texts(await readAll(file)), ['a', 'new']);
});

test('appends at the same moment after a torn line are all kept', async () => {
  const file = await setup(B.slice(0, 30));
  await Promise.all(Array.from({ length: 20 }, (_, i) => append({ ...NEW, text: `n${i}` }, { file })));
  assert.deepEqual(texts(await readAll(file)).sort(), Array.from({ length: 20 }, (_, i) => `n${i}`).sort());
});

test('a missing, empty or properly ended file gets no extra newline', async () => {
  for (const body of [undefined, '', `${A}\n`, `${A}\r\n`]) {
    const file = await setup(body);
    const stored = await append(NEW, { file });
    assert.equal(await readFile(file, 'utf8'), `${body ?? ''}${JSON.stringify(stored)}\n`);
  }
});

// Reads: a line nobody can use is skipped, whatever it is, and costs nothing but itself. Every case is read in full
// (a path never seen before) and incrementally (the bad lines appended after a first read), which must agree.
const obj = (id, ts) => JSON.stringify({ id, type: 'note', about: 'x', text: id, ...(ts !== undefined && { ts }) });
const C = line('c', '2026-01-01T00:00:03Z'), D = line('d', '2026-01-01T00:00:04Z');
async function bothWays(first, rest) {
  const full = await readAll(await setup(first + rest));
  const file = await setup(first);
  await readAll(file);
  await appendFile(file, rest);
  const incremental = await readAll(file);
  assert.deepEqual(incremental, full);
  assert.deepEqual(await readAll(file), full); // a third read adds nothing
  return full;
}

for (const bad of ['null', '42', '"x"', '[]', '[{"id":"q","ts":"2026-01-01T00:00:09Z"}]', 'true']) {
  test(`a line that is JSON but not an object is skipped: ${bad}`, async () => {
    const all = await bothWays(`${A}\n`, `${bad}\n${C}\n${bad}\n${B}\n`);
    assert.deepEqual(texts(all), ['a', 'b', 'c']);
    assert.equal(fold(all).count, 3);
    // Alone, first, and last without its newline.
    assert.deepEqual(await readAll(await setup(`${bad}\n`)), []);
    assert.deepEqual(texts(await readAll(await setup(`${bad}\n${A}\n${bad}`))), ['a']);
  });
}

test('the byte offset stays right past skipped lines: later appends are read once each', async () => {
  const file = await setup(`${A}\nnull\n`);
  assert.deepEqual(texts(await readAll(file)), ['a']);
  await appendFile(file, '42\n');
  assert.deepEqual(texts(await readAll(file)), ['a']);
  await appendFile(file, `${B}\n[]\n${C.slice(0, 20)}`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'b']);
  await appendFile(file, `${C.slice(20)}\n`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'b', 'c']);
});

test('a bad line in one daily segment leaves the others and the base readable', async () => {
  const file = await setup(`${A}\nnull\n`);
  const dir = file.slice(0, -'.jsonl'.length);
  await mkdir(dir);
  await writeFile(path.join(dir, '2026-01-01.jsonl'), `null\n${B}\n`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'b']);
  await writeFile(path.join(dir, '2026-01-02.jsonl'), `42\n${line('e', '2026-01-02T00:00:01Z')}\n`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'b', 'e']);
});

for (const [name, ts] of [['no', undefined], ['a null', null], ['a number for a', 1767225600000]]) {
  test(`an event with ${name} ts stays after the line before it and the others stay in order`, async () => {
    const X = obj('x', ts);
    assert.deepEqual(texts(await bothWays(`${D}\n`, `${B}\n${X}\n${A}\n${C}\n`)), ['a', 'b', 'x', 'c', 'd']);
    assert.deepEqual(texts(await bothWays(`${D}\n${B}\n`, `${X}\n${A}\n`)), ['a', 'b', 'x', 'd']);
    assert.deepEqual(texts(await bothWays(`${X}\n`, `${B}\n${A}\n`)), ['x', 'a', 'b']);
    const file = await setup(`${A}\n${X}\n`);
    assert.equal((await readAll(file))[1].ts, ts); // the event is given out as written
  });
}

test('an event with no ts that opens a daily segment stays in that day', async () => {
  const file = await setup(`${A}\n`);
  const dir = file.slice(0, -'.jsonl'.length);
  await mkdir(dir);
  await writeFile(path.join(dir, '2026-01-02.jsonl'), `${obj('x')}\n${line('e', '2026-01-02T00:00:01Z')}\n`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'x', 'e']);
  await writeFile(path.join(dir, '2026-01-03.jsonl'), `${obj('y')}\n`);
  await appendFile(path.join(dir, '2026-01-02.jsonl'), `${line('f', '2026-01-02T00:00:02Z')}\n`);
  assert.deepEqual(texts(await readAll(file)), ['a', 'x', 'e', 'f', 'y']);
});

test('fold: a feature event with no ts does not disturb the order of the features', () => {
  const f = (fid, ts) => ({ type: 'feature', fid, title: fid, ...(ts && { ts }) });
  const st = fold([f('f1', '2026-01-01T00:00:01Z'), f('f3', '2026-01-01T00:00:03Z'), f('none'), f('f2', '2026-01-01T00:00:02Z'), f('f4', '2026-01-01T00:00:04Z'), f('f3')]);
  assert.deepEqual(st.features.map((x) => x.fid), ['f4', 'f3', 'f2', 'f1', 'none']);
  assert.equal(st.features[1].updated, '2026-01-01T00:00:03Z');
});

test('a byte-order mark at the start of the file does not drop the first event', async () => {
  assert.deepEqual(texts(await bothWays(`\ufeff${A}\n`, `${B}\n`)), ['a', 'b']);
  assert.deepEqual(texts(await bothWays('', `\ufeff${A}\n${B}\n`)), ['a', 'b']);
  // Read before its newline arrived, then again from the start of the file.
  assert.deepEqual(texts(await bothWays(`\ufeff${A}`, `\n${B}\n`)), ['a', 'b']);
});
