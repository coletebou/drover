// Pages cut to a channel's limit, measured in the form the channel sends (pure: no channel, no settings, no send).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { pageText, directPageText, forChannel, clip, TEXT_LIMITS } from '../core/ask/model.js';

describe('a page cut to the SMS limit', () => {
  const max = TEXT_LIMITS.sms;
  const sent = (t) => forChannel(t, 'sms');   // the form the hub sends: "…" is three characters there
  test('fits as sent, after the marks take their GSM forms', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ title: `bot ${i}`, body: 'x'.repeat(290) }));
    assert.ok(sent(pageText(many)).length <= max, `${sent(pageText(many)).length}`);
    for (const body of ['x'.repeat(1500), '→ step … '.repeat(166), `${'… '.repeat(745)}✅`]) {
      const t = sent(directPageText({ title: 'T'.repeat(100), body }));
      assert.ok(t.length <= max, `${t.length}`); assert.match(t, /No reply needed/);
    }
  });
  test('a text that fits is not cut', () => {
    assert.ok(directPageText({ title: 'T', body: 'x'.repeat(1400) }).includes('x'.repeat(1400)));
  });
  test('a cut never leaves half an emoji', () => {
    assert.equal(clip('ab😀cd', 4), 'ab…');
    assert.equal(clip('ab😀cd', 5), 'ab😀…');
    for (const pad of ['', 'x']) assert.ok(directPageText({ title: 'T', body: pad + '😀'.repeat(900) }).isWellFormed());
  });
});
