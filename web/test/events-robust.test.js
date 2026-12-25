import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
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
