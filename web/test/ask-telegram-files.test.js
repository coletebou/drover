// Telegram's side of a direct page (core/ask/channels/telegram.js send with files): the text by sendMessage, then
// each file by a multipart upload, a photo when Telegram shows it as one and a document otherwise. A fake Bot API
// behind _deps.fetch; the token, chat and files are made up.
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as telegram from '../core/ask/channels/telegram.js';

const env = { DROVER_ASK_TELEGRAM_TOKEN: '999:fake-token', DROVER_ASK_TELEGRAM_CHAT: '424242', DROVER_ASK_TELEGRAM_API: 'https://tg.example.test' };
let calls, failUpload;
beforeEach(() => {
  calls = []; failUpload = false;
  telegram._deps.readFile = async (p) => Buffer.from(`bytes of ${p}`);
  telegram._deps.fetch = async (url, init) => {
    const method = String(url).split('/').at(-1);
    const form = init.body instanceof FormData ? init.body : null;
    calls.push({ url: String(url), method, json: form ? null : JSON.parse(init.body), form });
    const ok = !(form && failUpload);
    return { ok, status: ok ? 200 : 413, json: async () => (ok ? { ok: true, result: { message_id: 100 + calls.length } } : { ok: false, error_code: 413, description: 'Request Entity Too Large' }) };
  };
});

describe('Telegram files', () => {
  test('the text first, then a PNG as a photo and a PDF as a document, each to the owner\'s chat', async () => {
    const r = await telegram.send({ text: 'Drover: chart', files: [
      { name: 'chart.png', path: '/s/1-chart.png', type: 'image/png' },
      { name: 'spec.pdf', path: '/s/2-spec.pdf', type: 'application/pdf' },
    ] }, { env });
    assert.deepEqual(calls.map((c) => c.method), ['sendMessage', 'sendPhoto', 'sendDocument']);
    assert.equal(calls[0].json.text, 'Drover: chart');
    const photo = calls[1].form, doc = calls[2].form;
    assert.equal(photo.get('chat_id'), '424242');
    assert.equal(photo.get('photo').name, 'chart.png');
    assert.equal(photo.get('photo').type, 'image/png');
    assert.equal(await photo.get('photo').text(), 'bytes of /s/1-chart.png');
    assert.equal(doc.get('document').name, 'spec.pdf');
    assert.deepEqual(r.messageIds, ['tg:999:101', 'tg:999:102', 'tg:999:103']);
    assert.deepEqual(r.fileErrors, []);
  });

  test('a HEIC or GIF goes as a document: Telegram would recompress or flatten it as a photo', async () => {
    await telegram.send({ text: 't', files: [{ name: 'a.heic', path: '/s/a.heic', type: 'image/heic' }, { name: 'b.gif', path: '/s/b.gif', type: 'image/gif' }] }, { env });
    assert.deepEqual(calls.map((c) => c.method), ['sendMessage', 'sendDocument', 'sendDocument']);
  });

  test('an upload that fails is reported after the text went, never thrown, and never names the token', async () => {
    failUpload = true;
    const r = await telegram.send({ text: 't', files: [{ name: 'big.png', path: '/s/big.png', type: 'image/png' }] }, { env });
    assert.equal(r.providerId, 'tg:999:101');
    assert.equal(r.fileErrors.length, 1);
    assert.match(r.fileErrors[0].error, /sendPhoto: Request Entity Too Large/);
    assert.doesNotMatch(r.fileErrors[0].error, /fake-token/);
  });

  test('a text with no files is one sendMessage and no fileErrors field', async () => {
    const r = await telegram.send({ text: 'plain' }, { env });
    assert.deepEqual(calls.map((c) => c.method), ['sendMessage']);
    assert.equal('fileErrors' in r, false);
  });
});
