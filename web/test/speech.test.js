// Spoken alerts (ui/speech.js) against a fake speechSynthesis: which voice is
// picked, that only local voices are used unless the owner allows network ones,
// that a new alert replaces one still being spoken, and the 300 character cap.
// The module reads its globals once at load, so each case installs its fakes
// and then loads a fresh copy of the module.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

let n = 0;
const savedSynth = Object.getOwnPropertyDescriptor(globalThis, 'speechSynthesis');
const savedUtterance = Object.getOwnPropertyDescriptor(globalThis, 'SpeechSynthesisUtterance');

function restore(name, saved) {
  if (saved) Object.defineProperty(globalThis, name, saved);
  else delete globalThis[name];
}

afterEach(() => {
  restore('speechSynthesis', savedSynth);
  restore('SpeechSynthesisUtterance', savedUtterance);
});

const voice = (voiceURI, lang, { localService = true, isDefault = false } = {}) => ({ voiceURI, name: voiceURI, lang, localService, default: isDefault });

/**
 * A speechSynthesis stand-in. `late` voices appear only after the page listens for voiceschanged;
 * with `never` the event does not fire at all. `calls` keeps the order of cancel and speak.
 */
function fakeSynth({ voices = [], late = null, never = false, speaking = false, pending = false } = {}) {
  const synth = {
    spoken: [],
    cancelled: 0,
    calls: [],
    speaking,
    pending,
    list: voices,
    getVoices() { return this.list; },
    addEventListener(type, fn) { if (type === 'voiceschanged' && !never) { if (late) this.list = late; fn(); } },
    cancel() { this.cancelled += 1; this.calls.push('cancel'); },
    speak(u) { this.spoken.push(u); this.calls.push('speak'); },
  };
  return synth;
}

class FakeUtterance {
  constructor(text) { this.text = text; }
}

async function load(synth, { utterance = FakeUtterance } = {}) {
  if (synth === undefined) delete globalThis.speechSynthesis;
  else Object.defineProperty(globalThis, 'speechSynthesis', { value: synth, configurable: true, writable: true });
  if (utterance === null) delete globalThis.SpeechSynthesisUtterance;
  else Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { value: utterance, configurable: true, writable: true });
  n += 1;
  return import(`../ui/speech.js?case=${n}`);
}

describe('speech: support', () => {
  test('a browser with no speech synthesis is unsupported, lists no voices and speaks nothing', async () => {
    const speech = await load(undefined, { utterance: null });
    assert.equal(speech.supported(), false);
    assert.deepEqual(await speech.voices(), []);
    assert.equal(await speech.speak('build finished'), false);
  });

  test('speechSynthesis without the utterance class is unsupported', async () => {
    const synth = fakeSynth({ voices: [voice('a', 'en-US')] });
    const speech = await load(synth, { utterance: null });
    assert.equal(speech.supported(), false);
    assert.equal(await speech.speak('build finished'), false);
    assert.equal(synth.spoken.length, 0);
  });

  test('the utterance class without speechSynthesis is unsupported', async () => {
    const speech = await load(undefined);
    assert.equal(speech.supported(), false);
    assert.equal(await speech.speak('build finished'), false);
  });
});

describe('speech: voices', () => {
  test('only voices rendered on this machine are listed by default', async () => {
    const speech = await load(fakeSynth({ voices: [voice('local', 'en-US'), voice('cloud', 'en-US', { localService: false })] }));
    assert.deepEqual((await speech.voices()).map((v) => v.voiceURI), ['local']);
    assert.deepEqual((await speech.voices({ localOnly: false })).map((v) => v.voiceURI), ['local', 'cloud']);
  });

  test('voices that load after the page are waited for', async () => {
    const speech = await load(fakeSynth({ voices: [], late: [voice('late', 'en-GB')] }));
    assert.deepEqual((await speech.voices()).map((v) => v.voiceURI), ['late']);
  });

  test('voices that never load are given up on after 1.2 seconds, not at once and not forever', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const speech = await load(fakeSynth({ voices: [], never: true }));
    // setImmediate is not mocked: one turn of it lets every pending promise step run.
    const settle = () => new Promise((res) => setImmediate(res));
    let settled = null;
    speech.voices().then((list) => { settled = list; });
    await settle();
    t.mock.timers.tick(1199);
    await settle();
    assert.equal(settled, null);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(settled, []);
  });
});

describe('speech: speak', () => {
  test('speaks with the chosen voice, its language, and the given rate and pitch', async () => {
    const synth = fakeSynth({ voices: [voice('first', 'en-US'), voice('chosen', 'en-AU')] });
    const speech = await load(synth);
    assert.equal(await speech.speak('tests pass', { voiceURI: 'chosen', rate: 1.4, pitch: 0.8 }), true);
    assert.equal(synth.spoken.length, 1);
    const u = synth.spoken[0];
    assert.equal(u.text, 'tests pass');
    assert.equal(u.voice.voiceURI, 'chosen');
    assert.equal(u.lang, 'en-AU');
    assert.equal(u.rate, 1.4);
    assert.equal(u.pitch, 0.8);
  });

  test('with no chosen voice the default English voice wins, then any English voice, then the first voice', async () => {
    const a = fakeSynth({ voices: [voice('de', 'de-DE', { isDefault: true }), voice('en-plain', 'en-GB'), voice('en-default', 'en-US', { isDefault: true })] });
    await (await load(a)).speak('one');
    assert.equal(a.spoken[0].voice.voiceURI, 'en-default');

    const b = fakeSynth({ voices: [voice('de', 'de-DE', { isDefault: true }), voice('en-plain', 'en-GB')] });
    await (await load(b)).speak('two');
    assert.equal(b.spoken[0].voice.voiceURI, 'en-plain');

    const c = fakeSynth({ voices: [voice('fr', 'fr-FR'), voice('de', 'de-DE')] });
    await (await load(c)).speak('three');
    assert.equal(c.spoken[0].voice.voiceURI, 'fr');
  });

  test('a saved voice that no longer exists falls back instead of going silent', async () => {
    const synth = fakeSynth({ voices: [voice('en', 'en-US')] });
    assert.equal(await (await load(synth)).speak('still here', { voiceURI: 'removed-voice' }), true);
    assert.equal(synth.spoken[0].voice.voiceURI, 'en');
  });

  test('local only: a machine with only network voices speaks nothing, and says so', async () => {
    const synth = fakeSynth({ voices: [voice('cloud', 'en-US', { localService: false })], speaking: true });
    const speech = await load(synth);
    assert.equal(await speech.speak('private alert text'), false);
    assert.equal(synth.spoken.length, 0);
    assert.equal(synth.cancelled, 0);
    assert.equal(await speech.speak('private alert text', { localOnly: false }), true);
    assert.equal(synth.spoken[0].voice.voiceURI, 'cloud');
  });

  test('a new alert replaces one still being spoken or queued', async () => {
    const speakingNow = fakeSynth({ voices: [voice('en', 'en-US')], speaking: true });
    await (await load(speakingNow)).speak('newer');
    assert.equal(speakingNow.cancelled, 1);
    assert.equal(speakingNow.spoken.length, 1);
    // Cancel first: a cancel after speak would silence the new alert too.
    assert.deepEqual(speakingNow.calls, ['cancel', 'speak']);

    const queued = fakeSynth({ voices: [voice('en', 'en-US')], pending: true });
    await (await load(queued)).speak('newer');
    assert.equal(queued.cancelled, 1);

    const idle = fakeSynth({ voices: [voice('en', 'en-US')] });
    await (await load(idle)).speak('only one');
    assert.equal(idle.cancelled, 0);
  });

  test('a long line is cut at 300 characters and empty text is not spoken', async () => {
    const synth = fakeSynth({ voices: [voice('en', 'en-US')] });
    const speech = await load(synth);
    await speech.speak('x'.repeat(450));
    assert.equal(synth.spoken[0].text.length, 300);
    assert.equal(await speech.speak(''), false);
    assert.equal(synth.spoken.length, 1);
  });
});
