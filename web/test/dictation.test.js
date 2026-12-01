// Push-to-talk dictation (ui/dictation.js) against a fake SpeechRecognition:
// which engine a start would use, that audio never goes to a cloud recognizer
// unless the owner allowed it, how final and interim text are assembled, and
// what each recognizer error tells the owner. The module reads its globals once
// at load, so each case installs its fakes and then loads a fresh copy.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

let n = 0;
const saved = {
  SpeechRecognition: Object.getOwnPropertyDescriptor(globalThis, 'SpeechRecognition'),
  webkitSpeechRecognition: Object.getOwnPropertyDescriptor(globalThis, 'webkitSpeechRecognition'),
};

afterEach(() => {
  for (const [name, d] of Object.entries(saved)) {
    if (d) Object.defineProperty(globalThis, name, d);
    else delete globalThis[name];
  }
});

/**
 * A SpeechRecognition stand-in. `statics` become static methods (available, install, ...);
 * `own` are instance properties the engine switch may set (processLocally, mode).
 */
function fakeRecognizer({ statics = {}, own = {}, throwOnStop = false } = {}) {
  class Rec {
    static instances = [];
    constructor() { Object.assign(this, own); this.started = 0; this.stopped = 0; this.aborted = 0; Rec.instances.push(this); }
    start() { this.started += 1; }
    stop() { this.stopped += 1; if (throwOnStop) throw new Error('already stopped'); }
    abort() { this.aborted += 1; if (throwOnStop) throw new Error('already stopped'); }
  }
  Object.assign(Rec, statics);
  return Rec;
}

async function load(Rec, { as = 'SpeechRecognition' } = {}) {
  delete globalThis.SpeechRecognition;
  delete globalThis.webkitSpeechRecognition;
  if (Rec) Object.defineProperty(globalThis, as, { value: Rec, configurable: true, writable: true });
  n += 1;
  return import(`../ui/dictation.js?case=${n}`);
}

/** One recognition result event: [text, isFinal] pairs, starting at resultIndex. */
function resultEvent(pairs, resultIndex = 0) {
  const results = pairs.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal }));
  return { resultIndex, results };
}

describe('dictation: support and on-device status', () => {
  test('a browser with no recognizer is unsupported and cannot start', async () => {
    const d = await load(null);
    assert.equal(d.supported(), false);
    assert.equal(await d.onDeviceStatus(), 'unavailable');
    assert.deepEqual(await d.plan(), { engine: null, status: 'unavailable', reason: 'This browser has no speech recognition.' });
    await assert.rejects(d.start(), /no speech recognition/);
    await assert.rejects(d.installOnDevice(), /no speech recognition/);
  });

  test('the prefixed recognizer counts as support, and the unprefixed one wins when both exist', async () => {
    const d = await load(fakeRecognizer(), { as: 'webkitSpeechRecognition' });
    assert.equal(d.supported(), true);

    const Standard = fakeRecognizer({ statics: { available: async () => 'available' } });
    const Prefixed = fakeRecognizer({ statics: { available: async () => 'available' } });
    Object.defineProperty(globalThis, 'webkitSpeechRecognition', { value: Prefixed, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'SpeechRecognition', { value: Standard, configurable: true, writable: true });
    n += 1;
    const both = await import(`../ui/dictation.js?case=${n}`);
    await both.start();
    assert.equal(Standard.instances.length, 1);
    assert.equal(Prefixed.instances.length, 0);
  });

  test('status comes from available() with processLocally, then the older availableOnDevice()', async () => {
    const calls = [];
    const modern = await load(fakeRecognizer({ statics: { available: async (q) => { calls.push(q); return 'downloadable'; } } }));
    assert.equal(await modern.onDeviceStatus('fr-FR'), 'downloadable');
    assert.deepEqual(calls, [{ langs: ['fr-FR'], processLocally: true }]);

    const older = await load(fakeRecognizer({ statics: { availableOnDevice: async (lang) => (lang === 'en-US' ? 'available' : 'unavailable') } }));
    assert.equal(await older.onDeviceStatus(), 'available');

    const both = await load(fakeRecognizer({ statics: { available: async () => 'downloading', availableOnDevice: async () => 'available' } }));
    assert.equal(await both.onDeviceStatus(), 'downloading');
  });

  test('a recognizer that cannot say, or throws, is unknown', async () => {
    assert.equal(await (await load(fakeRecognizer())).onDeviceStatus(), 'unknown');
    const throwing = await load(fakeRecognizer({ statics: { available: async () => { throw new Error('boom'); } } }));
    assert.equal(await throwing.onDeviceStatus(), 'unknown');
  });
});

describe('dictation: which engine a start would use', () => {
  const withStatus = (status) => fakeRecognizer({ statics: { available: async () => status } });

  test('on-device recognition is used whenever it is available, even with cloud allowed', async () => {
    const d = await load(withStatus('available'));
    assert.equal((await d.plan()).engine, 'on-device');
    assert.equal((await d.plan({ allowCloud: true })).engine, 'on-device');
  });

  test('cloud recognition is used only when the owner allowed it', async () => {
    const d = await load(withStatus('downloadable'));
    const refused = await d.plan();
    assert.equal(refused.engine, null);
    assert.match(refused.reason, /Install the on-device language pack/);
    const allowed = await d.plan({ allowCloud: true });
    assert.equal(allowed.engine, 'cloud');
    assert.match(allowed.reason, /sends the audio to Google/);
  });

  test('without consent no status but available ever yields an engine, and with consent each of them is cloud', async () => {
    for (const status of ['downloadable', 'downloading', 'unavailable', 'unknown', 'something-new']) {
      const d = await load(withStatus(status));
      assert.equal((await d.plan()).engine, null, status);
      assert.equal((await d.plan({ allowCloud: true })).engine, 'cloud', status);
    }
    const cannotSay = await load(fakeRecognizer());
    assert.equal((await cannotSay.plan()).engine, null);
    assert.equal((await cannotSay.plan({ allowCloud: true })).engine, 'cloud');
  });

  test('each reason dictation is off names what to do', async () => {
    assert.match((await (await load(withStatus('downloading'))).plan()).reason, /still downloading/);
    assert.match((await (await load(withStatus('unavailable'))).plan()).reason, /cloud recognition is off/);
    assert.match((await (await load(fakeRecognizer())).plan()).reason, /cloud recognition is off/);
  });

  test('start refuses with the same reason instead of opening the microphone', async () => {
    const Rec = withStatus('downloadable');
    const d = await load(Rec);
    await assert.rejects(d.start(), /Install the on-device language pack/);
    assert.equal(Rec.instances.length, 0);
  });
});

describe('dictation: installing the language pack', () => {
  test('uses install() with processLocally, then the older installOnDevice()', async () => {
    const calls = [];
    const modern = await load(fakeRecognizer({ statics: { install: async (q) => { calls.push(q); return true; } } }));
    assert.equal(await modern.installOnDevice('en-GB'), true);
    assert.deepEqual(calls, [{ langs: ['en-GB'], processLocally: true }]);

    const older = await load(fakeRecognizer({ statics: { installOnDevice: async () => 0 } }));
    assert.equal(await older.installOnDevice(), false);

    const both = await load(fakeRecognizer({ statics: { install: async () => true, installOnDevice: async () => false } }));
    assert.equal(await both.installOnDevice(), true);
  });

  test('a browser that cannot install packs says which Chrome is needed', async () => {
    await assert.rejects((await load(fakeRecognizer())).installOnDevice(), /Chrome 139 or later/);
  });
});

describe('dictation: a listening session', () => {
  const available = (own = {}, extra = {}) => fakeRecognizer({ statics: { available: async () => 'available' }, own, ...extra });

  test('an on-device session is pinned to local processing and listens continuously with interim results', async () => {
    const Rec = available({ processLocally: false });
    const session = await (await load(Rec)).start({ lang: 'en-GB' });
    const rec = Rec.instances[0];
    assert.equal(session.engine, 'on-device');
    assert.equal(rec.processLocally, true);
    assert.equal(rec.lang, 'en-GB');
    assert.equal(rec.continuous, true);
    assert.equal(rec.interimResults, true);
    assert.equal(rec.maxAlternatives, 1);
    assert.equal(rec.started, 1);
  });

  test('an older Chrome is pinned with mode ondevice-only', async () => {
    const Rec = available({ mode: 'ondevice-preferred' });
    await (await load(Rec)).start();
    assert.equal(Rec.instances[0].mode, 'ondevice-only');
    assert.equal('processLocally' in Rec.instances[0], false);
  });

  test('a cloud session does not claim local processing', async () => {
    const Rec = fakeRecognizer({ statics: { available: async () => 'unavailable' }, own: { processLocally: false } });
    const session = await (await load(Rec)).start({ allowCloud: true });
    assert.equal(session.engine, 'cloud');
    assert.equal(Rec.instances[0].processLocally, false);

    const Older = fakeRecognizer({ statics: { available: async () => 'unavailable' }, own: { mode: 'cloud-only' } });
    await (await load(Older)).start({ allowCloud: true });
    assert.equal(Older.instances[0].mode, 'cloud-only');
  });

  test('final phrases are joined with single spaces and interim text is reported apart', async () => {
    const Rec = available();
    const seen = [];
    await (await load(Rec)).start({ onText: (finalText, interim) => seen.push([finalText, interim]) });
    const rec = Rec.instances[0];
    rec.onresult(resultEvent([[' restart the build ', true], [' and tell', false]]));
    rec.onresult(resultEvent([[' restart the build ', true], ['and tell me when it is green', true], [' thanks ', false]], 1));
    assert.deepEqual(seen, [
      ['restart the build', 'and tell'],
      ['restart the build and tell me when it is green', 'thanks'],
    ]);
  });

  test('state follows the recognizer and the end hands back the final text', async () => {
    const Rec = available();
    const states = [];
    let ended = null;
    await (await load(Rec)).start({ onState: (s) => states.push(s), onEnd: (t) => { ended = t; states.push('ended'); } });
    const rec = Rec.instances[0];
    rec.onstart();
    rec.onresult(resultEvent([['ship it', true]]));
    rec.onend();
    assert.deepEqual(states, ['listening', 'idle', 'ended']);
    assert.equal(ended, 'ship it');
  });

  test('a session started with no callbacks survives every recognizer event', async () => {
    const Rec = available();
    await (await load(Rec)).start();
    const rec = Rec.instances[0];
    rec.onstart();
    rec.onresult(resultEvent([['hello', true], ['wor', false]]));
    rec.onerror({ error: 'network' });
    rec.onend();
  });

  test('errors are worded for the owner, and a silence or a deliberate abort is not an error', async () => {
    const Rec = available();
    const errors = [];
    await (await load(Rec)).start({ lang: 'cy-GB', onError: (m) => errors.push(m) });
    const rec = Rec.instances[0];
    for (const error of ['aborted', 'no-speech', 'not-allowed', 'language-not-supported', 'network']) rec.onerror({ error });
    assert.deepEqual(errors, [
      "Microphone access was refused. Allow the microphone for this page in the browser's site settings, then try again.",
      'No recognizer for cy-GB',
      'Cloud recognition could not reach its service. Check the network connection and try again.',
    ]);
  });

  test('each other recognizer error says what happened and what to do, and an unknown one still names its code', async () => {
    const d = await load(available());
    assert.match(d.errorMessage('audio-capture'), /No microphone was found/);
    assert.match(d.errorMessage('service-not-allowed'), /blocked speech recognition/);
    assert.equal(d.errorMessage('something-new'), 'Speech recognition: something-new');
    assert.equal(d.errorMessage('language-not-supported', 'fr-CA'), 'No recognizer for fr-CA');
  });

  test('a silence is reported to onNoSpeech, never as an error, so the composer can say nothing was heard', async () => {
    const Rec = available();
    const errors = []; let quiet = 0;
    await (await load(Rec)).start({ onError: (m) => errors.push(m), onNoSpeech: () => { quiet += 1; } });
    const rec = Rec.instances[0];
    rec.onerror({ error: 'no-speech' });
    rec.onerror({ error: 'aborted' });
    assert.equal(quiet, 1, 'only the silence, not the deliberate abort');
    assert.deepEqual(errors, []);
  });

  test('stop and abort reach the recognizer and survive one that already stopped', async () => {
    const Rec = available({}, { throwOnStop: true });
    const session = await (await load(Rec)).start();
    session.stop();
    session.abort();
    assert.equal(Rec.instances[0].stopped, 1);
    assert.equal(Rec.instances[0].aborted, 1);
  });
});

describe('dictation: what the composer says about it', () => {
  const available = () => fakeRecognizer({ statics: { available: async () => 'available' } });
  const plan = (engine, reason = 'why') => ({ engine, status: 'x', reason });

  test('the hold shortcut is named for the keyboard: Option on a Mac, Alt anywhere else', async () => {
    const d = await load(available());
    assert.equal(d.holdShortcut({ platform: 'MacIntel' }), 'Option+Space');
    assert.equal(d.holdShortcut({ userAgentData: { platform: 'macOS' }, platform: '' }), 'Option+Space');
    assert.equal(d.holdShortcut({ userAgentData: { platform: 'Windows' }, platform: 'Win32' }), 'Alt+Space');
    assert.equal(d.holdShortcut({ platform: 'Linux x86_64' }), 'Alt+Space');
    assert.equal(d.holdShortcut({}), 'Alt+Space');
    assert.equal(d.holdShortcut(undefined), 'Alt+Space', 'no navigator at all (a test or a worker)');
  });

  test('while listening it names the engine, says where the audio goes, and how to stop', async () => {
    const d = await load(available());
    const dev = d.composerState({ listening: true, engine: 'on-device', shortcut: 'Option+Space' });
    assert.equal(dev.level, 'live');
    assert.match(dev.text, /^Listening, on-device\./);
    assert.match(dev.text, /Click Dictate to stop/);
    const held = d.composerState({ listening: true, engine: 'on-device', hold: true, shortcut: 'Alt+Space' });
    assert.match(held.text, /Release Alt\+Space to stop/);
    const cloud = d.composerState({ listening: true, engine: 'cloud' });
    assert.match(cloud.text, /^Listening, cloud\./);
    assert.match(cloud.text, /audio is sent to Google/);
  });

  test('when dictation cannot start it says so with the reason, and points at Settings', async () => {
    const d = await load(available());
    const off = d.composerState({ plan: plan(null, 'Install the on-device language pack in Settings, or allow cloud recognition there.') });
    assert.equal(off.level, 'warn');
    assert.equal(off.text, 'Dictation is off. Install the on-device language pack in Settings, or allow cloud recognition there.');
    assert.equal(off.settings, true, 'the composer adds a link to Settings');
  });

  test('a ready recognizer says nothing; a notice (nothing heard) is shown until the next start', async () => {
    const d = await load(available());
    assert.deepEqual(d.composerState({ plan: plan('on-device') }), { text: '', level: '', settings: false });
    assert.deepEqual(d.composerState({}), { text: '', level: '', settings: false });
    const n = d.composerState({ plan: plan('on-device'), notice: 'No speech was heard.' });
    assert.equal(n.text, 'No speech was heard.');
    assert.equal(n.level, 'info');
    assert.equal(d.composerState({ plan: plan('on-device'), notice: 'x', listening: true, engine: 'on-device' }).level, 'live', 'listening wins over an old notice');
  });

  test('the Dictate button title names the shortcut and, when dictation is off, why', async () => {
    const d = await load(available());
    assert.equal(d.micTitle({ shortcut: 'Option+Space' }), 'Dictate into the message. Hold Option+Space to talk, release to stop.');
    assert.match(d.micTitle({ plan: plan('on-device'), shortcut: 'Option+Space' }), /^Dictate into the message\..*Audio stays on this device\./);
    assert.match(d.micTitle({ plan: plan('cloud'), shortcut: 'Alt+Space' }), /Cloud recognition: the audio is sent to Google\./);
    const off = d.micTitle({ plan: plan(null, 'Install the pack.'), shortcut: 'Alt+Space' });
    assert.match(off, /^Dictation is off\. Install the pack\./);
  });

  test('each on-device status has plain words for Settings, and an unknown one is not made up', async () => {
    const d = await load(available());
    assert.equal(d.statusWords('available'), 'the on-device language pack is installed');
    assert.equal(d.statusWords('downloadable'), 'the on-device language pack is not installed yet');
    assert.equal(d.statusWords('downloading'), 'the on-device language pack is downloading');
    assert.equal(d.statusWords('unavailable'), 'this browser has no on-device recognizer for this language');
    assert.equal(d.statusWords('unknown'), 'this browser cannot say whether the on-device language pack is installed');
    assert.equal(d.statusWords('something-new'), 'this browser cannot say whether the on-device language pack is installed');
  });
});
