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

/**
 * A speechSynthesis that behaves like the browser's for what the reply reader needs: it remembers the utterance
 * being spoken, cancel() ends it with an error event (as Chrome does), and finish() ends it normally.
 */
function liveSynth({ voices = [] } = {}) {
  const synth = {
    list: voices, spoken: [], cancelled: 0, current: null,
    get speaking() { return this.current !== null; },
    pending: false,
    getVoices() { return this.list; },
    addEventListener() {},
    cancel() { this.cancelled += 1; const u = this.current; this.current = null; u?.onerror?.({ error: 'interrupted' }); },
    speak(u) { this.spoken.push(u); this.current = u; },
    finish() { const u = this.current; this.current = null; u?.onend?.({}); },
  };
  return synth;
}

describe('speech: replies (a longer text, with a way to stop and to know it ended)', () => {
  test('a caller can ask for more than an alert gets; the default stays 300', async () => {
    const synth = liveSynth({ voices: [voice('en', 'en-US')] });
    const speech = await load(synth);
    await speech.speak('x'.repeat(2000), { maxChars: 1700 });
    assert.equal(synth.spoken[0].text.length, 1700);
    synth.finish();
    await speech.speak('y'.repeat(2000));
    assert.equal(synth.spoken[1].text.length, 300);
    await speech.speak('z'.repeat(2000), { maxChars: 'many' });
    assert.equal(synth.spoken[2].text.length, 300, 'a bad cap falls back to the alert cap');
  });

  test('onEnd hears a normal end, and a cancel as the error the browser reports', async () => {
    const synth = liveSynth({ voices: [voice('en', 'en-US')] });
    const speech = await load(synth);
    const ends = [];
    await speech.speak('one', { onEnd: (why) => ends.push(why) });
    synth.finish();
    await speech.speak('two', { onEnd: (why) => ends.push(why) });
    speech.stop();
    assert.deepEqual(ends, ['end', 'interrupted']);
  });

  test('the utterance being spoken is held until it ends or fails, so the browser cannot drop its end event', async () => {
    const synth = liveSynth({ voices: [voice('en', 'en-US')] });
    const speech = await load(synth);
    assert.equal(speech.inFlight(), null);
    await speech.speak('one', { onEnd() {} });
    assert.equal(speech.inFlight(), synth.spoken[0]);
    synth.finish();
    assert.equal(speech.inFlight(), null, 'released at the normal end');
    await speech.speak('two');                                                       // an alert: no onEnd, still held
    assert.equal(speech.inFlight(), synth.spoken[1]);
    synth.cancel();
    assert.equal(speech.inFlight(), null, 'released at an error');
    await speech.speak('three');
    await speech.speak('four');
    assert.equal(speech.inFlight(), synth.spoken[3], 'a newer line is the one held; the older one ending late does not release it');
    synth.spoken[2].onend?.({});
    assert.equal(speech.inFlight(), synth.spoken[3]);
  });

  test('stop cancels what is speaking, and is harmless when nothing is or the browser cannot speak', async () => {
    const synth = liveSynth({ voices: [voice('en', 'en-US')] });
    const speech = await load(synth);
    await speech.speak('hello');
    speech.stop();
    assert.equal(synth.speaking, false);
    speech.stop();
    const none = await load(undefined, { utterance: null });
    assert.doesNotThrow(() => none.stop());
  });

  test('a reply replaces an alert being spoken, and an alert replaces a reply: one voice, the newest wins', async () => {
    const synth = liveSynth({ voices: [voice('en', 'en-US')] });
    const speech = await load(synth);
    const ends = [];
    await speech.speak('build agent finished');                                       // an alert
    await speech.speak('the reply', { maxChars: 1700, onEnd: (why) => ends.push(['reply', why]) });
    assert.equal(synth.spoken.length, 2);
    assert.equal(synth.cancelled, 1, 'the alert was cancelled for the reply');
    assert.equal(synth.current.text, 'the reply');
    await speech.speak('tests failed');                                                // a newer alert
    assert.equal(synth.cancelled, 2, 'the reply was cancelled for the alert');
    assert.deepEqual(ends, [['reply', 'interrupted']], 'the reply is told it was cut');
    assert.equal(synth.current.text, 'tests failed');
  });

  test('available says whether an allowed voice exists, by the same local-only rule as speaking', async () => {
    const speech = await load(liveSynth({ voices: [voice('cloud', 'en-US', { localService: false })] }));
    assert.equal(await speech.available(), false);
    assert.equal(await speech.available({ localOnly: false }), true);
    const local = await load(liveSynth({ voices: [voice('en', 'en-US')] }));
    assert.equal(await local.available(), true);
    const none = await load(undefined, { utterance: null });
    assert.equal(await none.available(), false);
  });
});
