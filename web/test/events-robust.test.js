import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, mkdir, open, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { append, readAll, fold, importLegacyFeatureLog, syncLegacyEvents } from '../core/events.js';

// A writer that died part way (a crash, a full disk) or a file saved without its final newline leaves the truth file
// ending mid-line. The next append must start a line of its own: glued to that end, neither line parses again.
const line = (id, ts) => JSON.stringify({ id, ts, host: 'box-a', actor: 't', type: 'note', about: 'x', text: id });
const A = line('a', '2026-01-01T00:00:01Z'), B = line('b', '2026-01-01T00:00:02Z');
const NEW = { type: 'note', about: 'x', text: 'new', ts: '2026-01-01T00:00:03Z' };
const texts = (evs) => evs.map((e) => e.text);
const dirs = [];
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
async function setup(body) {
  const dir = await mkdtemp(path.join(tmpdir(), 'drover-robust-'));
  dirs.push(dir);
  const file = path.join(dir, 'events.jsonl');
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

// Several processes append to one truth file (the daemon, the CLI, MCP servers). Each event has to reach the file in one
// write: an event over 512 KiB written in pieces lets another process's line land inside it, and both are lost.
const WRITER = `
  const [url, file, name, count, size] = process.argv.slice(1);
  const { append } = await import(url);
  process.stdout.write('ready');
  await new Promise((go) => process.stdin.once('data', go));
  for (let i = 0; i < Number(count); i++) await append({ id: name + '-' + i, type: 'note', about: 'x', text: 't'.repeat(Number(size)) }, { file });
  process.exit(0);
`;
test('large and small events appended by several processes at once are all kept, once each', { timeout: 60_000 }, async () => {
  const file = await setup('');
  const writers = [['big-a', 20, 700_000], ['big-b', 20, 700_000], ['small-a', 300, 100], ['small-b', 300, 100]];
  const url = new URL('../core/events.js', import.meta.url).href;
  const children = writers.map(([name, count, size]) => spawn(process.execPath, ['--input-type=module', '-e', WRITER, url, file, name, String(count), String(size)], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 50_000, killSignal: 'SIGKILL' })); // under the test's own timeout: a stuck writer must fail the test, not hold the run open
  const exits = children.map((c) => once(c, 'exit'));
  try {
    // Start together, once every process has loaded; one that dies before that fails the test instead of hanging it.
    await Promise.all(children.map((c, i) => Promise.race([once(c.stdout, 'data'), exits[i].then(([code]) => { throw new Error(`writer exited early (${code})`); })])));
    for (const c of children) c.stdin.write('go');
    assert.deepEqual((await Promise.all(exits)).map(([code]) => code), [0, 0, 0, 0]);
    const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
    const whole = lines.filter((l) => { try { JSON.parse(l); return true; } catch { return false; } });
    const want = writers.flatMap(([name, count]) => Array.from({ length: count }, (_, i) => `${name}-${i}`)).sort();
    const got = (await readAll(file)).map((e) => e.id).sort();
    const lost = want.filter((id) => !got.includes(id));
    assert.equal(lost.length, 0, `${lost.length} of ${want.length} events lost (${lost.filter((id) => id.startsWith('big')).length} of 40 large), ${lines.length - whole.length} broken lines`);
    assert.deepEqual(got, want);
    assert.deepEqual(whole.map((l) => JSON.parse(l).id).sort(), want); // once each in the file itself, not only after the reader's dedupe
    assert.equal(whole.length, lines.length);
  } finally {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
    await Promise.allSettled(exits);
  }
});

// A write that takes only part of the data, or none (never seen on a local disk, but allowed).
async function withWrite(file, write, run) {
  const fh = await open(file, 'a');
  const proto = Object.getPrototypeOf(fh), real = proto.write;
  await fh.close();
  proto.write = function (...args) { return write.call(this, real, ...args); };
  try { return await run(); } finally { proto.write = real; }
}

test('an append the system takes in short writes is finished', async () => {
  const file = await setup(`${A}\n`);
  let calls = 0;
  await withWrite(file, function (real, buf, off, len) { calls++; return real.call(this, buf, off, Math.min(len, 40)); }, () => append(NEW, { file }));
  assert.ok(calls > 1);
  assert.deepEqual(texts(await readAll(file)), ['a', 'new']);
});

test('an append whose writes stop taking bytes fails instead of trying forever', async () => {
  for (const taken of [0, 40]) {
    const file = await setup(`${A}\n`);
    let calls = 0;
    await withWrite(file, function (real, buf, off, len) {
      if (++calls > 100) throw new Error('still writing after 100 calls');
      return calls === 1 && taken ? real.call(this, buf, off, taken) : { bytesWritten: 0, buffer: buf };
    }, () => assert.rejects(append(NEW, { file }), new RegExp(`stopped after ${taken} of \\d+ bytes`)));
    await append(NEW, { file });
    assert.deepEqual(texts(await readAll(file)), ['a', 'new']);
  }
});

test('the legacy import takes the first event of a file with a byte-order mark, without the mark', async () => {
  const file = await setup(`${A}\n`);
  const legacy = path.join(path.dirname(file), 'legacy.jsonl'), markFile = path.join(path.dirname(file), 'marks.json');
  await writeFile(legacy, `\ufeff${B}\n${C}\n`);
  assert.deepEqual(await syncLegacyEvents({ file, legacy, markFile }), { imported: 2 });
  assert.equal(await readFile(file, 'utf8'), `${A}\n${B}\n${C}\n`);
});

test('the feature-log import skips a row that is not an object', async () => {
  const file = await setup();
  const legacy = path.join(path.dirname(file), 'feature-log.jsonl');
  await writeFile(legacy, `null\n42\n[]\n${JSON.stringify({ ts: '2026-01-01T00:00:01Z', id: 'f1', state: 'shipped' })}\n`);
  assert.deepEqual(await importLegacyFeatureLog({ legacy, file }), { imported: 1, skipped: 3 });
  assert.deepEqual(fold(await readAll(file)).features.map((f) => f.fid), ['f1']);
});

test('fold: a feature whose first event has a ts that is not a string gets no created time from it', () => {
  for (const ts of [5, null]) assert.equal(fold([{ type: 'feature', fid: 'f1', ts }]).features[0].created, undefined);
});
