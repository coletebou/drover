// Read last reply (ui/read-reply.js): which reply is read, how the control looks in each state, and the reader
// that holds the one reply being spoken. The reader is driven against a fake speechSynthesis through the real
// ui/speech.js (a fresh copy per case, as speech.test.js does), so what is checked is what the voice is given.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { lastReplyText, readState, createReader } from '../ui/read-reply.js';
import { SPOKEN_MAX, TRUNCATION_NOTE } from '../ui/speakable.js';

let n = 0;
const savedSynth = Object.getOwnPropertyDescriptor(globalThis, 'speechSynthesis');
const savedUtterance = Object.getOwnPropertyDescriptor(globalThis, 'SpeechSynthesisUtterance');
afterEach(() => {
  for (const [name, saved] of [['speechSynthesis', savedSynth], ['SpeechSynthesisUtterance', savedUtterance]]) {
    if (saved) Object.defineProperty(globalThis, name, saved); else delete globalThis[name];
  }
});

const voice = (voiceURI, { localService = true } = {}) => ({ voiceURI, name: voiceURI, lang: 'en-US', localService, default: true });
class FakeUtterance { constructor(text) { this.text = text; } }
function liveSynth(voices) {
  return {
    list: voices, spoken: [], cancelled: 0, current: null, pending: false,
    get speaking() { return this.current !== null; },
    getVoices() { return this.list; },
    addEventListener() {},
    cancel() { this.cancelled += 1; const u = this.current; this.current = null; u?.onerror?.({ error: 'interrupted' }); },
    speak(u) { this.spoken.push(u); this.current = u; },
    finish() { const u = this.current; this.current = null; u?.onend?.({}); },
  };
}
async function rig({ voices = [voice('local')], speech = {}, supported = true } = {}) {
  const synth = liveSynth(voices);
  if (supported) {
    Object.defineProperty(globalThis, 'speechSynthesis', { value: synth, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true, writable: true });
  } else { delete globalThis.speechSynthesis; delete globalThis.SpeechSynthesisUtterance; }
  n += 1;
  const mod = await import(`../ui/speech.js?reader=${n}`);
  const settings = { speech: { voiceURI: '', rate: 1, pitch: 1, localOnly: true, readReplies: true, ...speech } };
  // The notifier's settings event, as app.js hands it over: watch(fn) registers fn and returns what lets go of it.
  const watchers = new Set();
  const watch = (fn) => { watchers.add(fn); return () => watchers.delete(fn); };
  const changed = () => { for (const f of [...watchers]) f(); };
  const reader = createReader({ speech: mod, settings: () => settings, watch });
  return { synth, mod, reader, settings, watchers, changed };
}

describe('read-reply: which reply', () => {
  test('the last assistant turn that said something, the one Copy last reply copies', () => {
    const turns = [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'first' },
      { role: 'user', text: 'more' },
      { role: 'assistant', text: 'second reply' },
      { role: 'assistant', text: '   ' },
      { role: 'assistant', tools: [{ name: 'Bash' }] },
      { role: 'tool_result', text: 'output' },
    ];
    assert.equal(lastReplyText(turns), 'second reply');
    assert.equal(lastReplyText([{ role: 'user', text: 'only me' }]), '');
    assert.equal(lastReplyText([]), '');
    assert.equal(lastReplyText(undefined), '');
  });
});

describe('read-reply: how the control looks', () => {
  const ok = { enabled: true, supported: true, voice: true, active: false, hasText: true, localOnly: true };

  test('hidden while the setting is off (the default) and in a browser that cannot speak', () => {
    assert.equal(readState({ ...ok, enabled: false }).show, false);
    assert.equal(readState({ ...ok, supported: false }).show, false);
    assert.equal(readState({ ...ok, enabled: false, active: true }).show, false, 'turning it off hides it even mid-read');
  });

  test('ready: names its action, and says the text stays on this device when voices are local only', () => {
    const s = readState(ok);
    assert.deepEqual({ show: s.show, disabled: s.disabled, label: s.label, reading: s.reading }, { show: true, disabled: false, label: 'Read last reply', reading: false });
    assert.match(s.title, /voice on this device/);
    assert.match(s.title, /Nothing is sent anywhere/);
  });

  test('when network voices are allowed the title says the text may leave the device', () => {
    const s = readState({ ...ok, localOnly: false });
    assert.match(s.title, /Local voices only is off/);
    assert.match(s.title, /network voice/);
  });

  test('reading: the same control turns into Stop, and stays usable', () => {
    const s = readState({ ...ok, active: true, hasText: false, voice: false });
    assert.deepEqual({ show: s.show, disabled: s.disabled, label: s.label, reading: s.reading }, { show: true, disabled: false, label: 'Stop reading', reading: true });
  });

  test('no allowed voice: shown but disabled, with the way out in its title', () => {
    const local = readState({ ...ok, voice: false });
    assert.equal(local.disabled, true);
    assert.match(local.title, /No on-device voice/);
    assert.match(local.title, /Local voices only/);
    const none = readState({ ...ok, voice: false, localOnly: false });
    assert.equal(none.disabled, true);
    assert.match(none.title, /lists no voices/);
  });

  test('nothing said yet: disabled with the reason; a voice not yet checked is not held against it', () => {
    const quiet = readState({ ...ok, hasText: false });
    assert.equal(quiet.disabled, true);
    assert.match(quiet.title, /not said anything/);
    assert.equal(readState({ ...ok, voice: null }).disabled, false);
  });
});

describe('read-reply: the reader', () => {
  test('it never speaks by itself: a new reader, a settings change and a subscriber speak nothing', async () => {
    const { synth, reader } = await rig();
    reader.on(() => {});
    assert.equal(synth.spoken.length, 0);
    assert.equal(reader.key, null);
  });

  test('the setting is off by default: a click does nothing and says why', async () => {
    const { synth, reader } = await rig({ speech: { readReplies: false } });
    assert.equal(await reader.toggle('drawer:a', 'A reply.'), 'off');
    assert.equal(synth.spoken.length, 0);
  });

  test('a click reads the reply with the alert voice settings, and a second click stops it', async () => {
    const { synth, reader } = await rig({ voices: [voice('first'), voice('chosen')], speech: { voiceURI: 'chosen', rate: 1.2, pitch: 0.9 } });
    const seen = [];
    reader.on((k) => seen.push(k));
    assert.equal(await reader.toggle('drawer:a', 'The build **passed**. See [logs](https://example.com/x).'), 'started');
    assert.equal(synth.spoken.length, 1);
    const u = synth.spoken[0];
    assert.equal(u.text, 'The build passed. See logs.');
    assert.deepEqual([u.voice.voiceURI, u.rate, u.pitch], ['chosen', 1.2, 0.9]);
    assert.equal(reader.key, 'drawer:a');
    assert.equal(reader.isReading('drawer:a'), true);
    assert.equal(await reader.toggle('drawer:a', 'ignored'), 'stopped');
    assert.equal(synth.speaking, false);
    assert.equal(reader.key, null);
    assert.deepEqual(seen, ['drawer:a', null]);
  });

  test('when the reply ends by itself the control comes back', async () => {
    const { synth, reader } = await rig();
    const seen = [];
    reader.on((k) => seen.push(k));
    await reader.toggle('drawer:a', 'Short one.');
    synth.finish();
    assert.equal(reader.key, null);
    assert.deepEqual(seen, ['drawer:a', null]);
  });

  test('local voices only: with only a network voice nothing is spoken and no text goes anywhere', async () => {
    const { synth, reader } = await rig({ voices: [voice('cloud', { localService: false })] });
    assert.equal(await reader.toggle('drawer:a', 'A private reply.'), 'no-voice');
    assert.equal(synth.spoken.length, 0);
    assert.equal(reader.key, null);
  });

  test('a network voice is used only once the owner has allowed it', async () => {
    const { synth, reader } = await rig({ voices: [voice('cloud', { localService: false })], speech: { localOnly: false } });
    assert.equal(await reader.toggle('drawer:a', 'Allowed.'), 'started');
    assert.equal(synth.spoken[0].voice.voiceURI, 'cloud');
  });

  test('a browser that cannot speak, and a reply with nothing to say, are answered without a voice', async () => {
    const none = await rig({ supported: false });
    assert.equal(await none.reader.toggle('drawer:a', 'text'), 'unsupported');
    const { synth, reader } = await rig();
    assert.equal(await reader.toggle('drawer:a', '   \n '), 'empty');
    assert.equal(await reader.toggle('drawer:a', '<speak><break time="9s"/></speak>'), 'empty');
    assert.equal(synth.spoken.length, 0);
  });

  test('a long reply is cut by the module, not by the voice, and says the rest is on screen', async () => {
    const { synth, reader } = await rig();
    await reader.toggle('drawer:a', 'Sentence number one is here. '.repeat(200));
    const said = synth.spoken[0].text;
    assert.ok(said.endsWith(TRUNCATION_NOTE));
    assert.ok(said.length <= SPOKEN_MAX);
  });

  test('text from a bot is read as text: markup and speech commands in it never reach the voice', async () => {
    const { synth, reader } = await rig();
    await reader.toggle('drawer:a', 'Hello <speak><prosody rate="x-fast">there</prosody></speak> [[slnc 9000]] [[rate 900]]friend `rm -rf /tmp/x/y`.');
    assert.equal(synth.spoken[0].text, 'Hello there friend rm -rf y.');
    assert.doesNotMatch(synth.spoken[0].text, /[<>]|\[\[/);
  });

  test('a reply replaces an alert being spoken', async () => {
    const { synth, mod, reader } = await rig();
    await mod.speak('build agent finished');
    assert.equal(await reader.toggle('drawer:a', 'The reply.'), 'started');
    assert.equal(synth.cancelled, 1);
    assert.equal(synth.current.text, 'The reply.');
  });

  test('an alert replaces a reply being read, and the control comes back', async () => {
    const { synth, mod, reader } = await rig();
    const seen = [];
    reader.on((k) => seen.push(k));
    await reader.toggle('drawer:a', 'A long reply that is being read.');
    await mod.speak('tests failed');
    assert.equal(synth.current.text, 'tests failed');
    assert.equal(reader.key, null);
    assert.deepEqual(seen, ['drawer:a', null]);
  });

  test('reading another reply replaces the first, and only the control that now reads shows Stop', async () => {
    const { synth, reader } = await rig();
    const seen = [];
    reader.on((k) => seen.push(k));
    await reader.toggle('drawer:a', 'First.');
    await reader.toggle('wall:b', 'Second.');
    assert.equal(synth.current.text, 'Second.');
    assert.equal(reader.isReading('drawer:a'), false);
    assert.equal(reader.isReading('wall:b'), true);
    assert.deepEqual(seen, ['drawer:a', 'wall:b'], 'the first one cut short does not clear the second');
  });

  test('stop with a prefix stops only the readers it names', async () => {
    const { synth, reader } = await rig();
    await reader.toggle('wall:b', 'Second.');
    reader.stop('drawer:');
    assert.equal(synth.speaking, true);
    reader.stop('wall:');
    assert.equal(synth.speaking, false);
    assert.equal(reader.key, null);
    reader.stop();
  });

  test('a stop that arrives while the voice is still being found wins: nothing is left speaking', async () => {
    let release; let stops = 0;
    const speech = {
      supported: () => true,
      speak: () => new Promise((res) => { release = () => res(true); }),
      stop: () => { stops += 1; },
    };
    const reader = createReader({ speech, settings: () => ({ speech: { readReplies: true } }) });
    const pending = reader.toggle('drawer:a', 'A reply.');
    assert.equal(reader.key, 'drawer:a', 'the control shows Stop at once');
    reader.stop();
    assert.equal(reader.key, null);
    release();
    assert.equal(await pending, 'stopped');
    assert.equal(stops, 2, 'the utterance that began after the stop was cancelled too');
  });

  test('turning the setting off while a reply is being read stops it', async () => {
    const { synth, reader, settings, changed } = await rig();
    let heard = 0; reader.on(() => { heard += 1; });
    await reader.toggle('drawer:a', 'A reply that goes on.');
    assert.equal(synth.speaking, true);
    changed();
    assert.equal(synth.speaking, true, 'a settings event that leaves the setting on changes nothing');
    assert.equal(reader.key, 'drawer:a');
    settings.speech.readReplies = false;
    changed();
    assert.equal(synth.speaking, false, 'the voice was told to stop');
    assert.equal(reader.key, null);
    assert.ok(heard >= 2, 'the controls were told, so none keeps showing Stop');
  });

  test('the setting going off does not touch an alert being spoken, and does nothing when nothing is read', async () => {
    const { synth, mod, reader, settings, changed } = await rig();
    await mod.speak('An alert.', {});
    settings.speech.readReplies = false;
    changed();
    assert.equal(synth.speaking, true, 'only a reply this reader started is stopped');
    assert.equal(synth.cancelled, 0);
    assert.equal(reader.key, null);
  });

  test('a reply still looking for its voice is stopped too when the setting goes off', async () => {
    let release; let stops = 0;
    const speech = { supported: () => true, speak: () => new Promise((res) => { release = () => res(true); }), stop: () => { stops += 1; } };
    const settings = { speech: { readReplies: true } };
    let on; const reader = createReader({ speech, settings: () => settings, watch: (fn) => { on = fn; return () => {}; } });
    const pending = reader.toggle('drawer:a', 'A reply.');
    settings.speech.readReplies = false;
    on();
    assert.equal(reader.key, null);
    release();
    assert.equal(await pending, 'stopped');
    assert.equal(stops, 2);
  });

  test('a reader built without a watch still works, and dispose lets go of the watch', async () => {
    const { reader, watchers } = await rig();
    assert.equal(watchers.size, 1);
    reader.dispose();
    assert.equal(watchers.size, 0);
    const bare = createReader({ speech: { supported: () => true, speak: async () => true, stop() {} }, settings: () => ({ speech: { readReplies: true } }) });
    assert.equal(await bare.toggle('a', 'Hello there.'), 'started');
    bare.dispose();
  });
});
