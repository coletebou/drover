// "Read last reply": speak a session's last reply through the same local voice path as spoken alerts (speech.js).
// Off by default (Settings, Spoken summaries, speech.readReplies) and never automatic: a reply is read only when
// its button is pressed. The voice rules are the alerts' own: voice, rate, pitch and "Local voices only" come from
// the same speech settings, so a reply, which can hold private text, goes to a network voice only when the owner
// had already allowed network voices for alerts. This file is the logic (which reply, how the control looks, the
// one reply being spoken); read-button.js is the DOM around it. Tests in test/read-reply.test.js.
import { speakable, SPOKEN_MAX } from './speakable.js';

/** The last thing the assistant said in a list of turns (what "Copy last reply" copies), '' when it said nothing. */
export function lastReplyText(turns) {
  const t = (turns ?? []).findLast((x) => x?.role === 'assistant' && typeof x.text === 'string' && x.text.trim());
  return t?.text ?? '';
}

/**
 * How the control looks: { show, disabled, label, title, reading }.
 *   enabled   the setting (speech.readReplies)
 *   supported this browser can speak at all
 *   voice     an allowed voice exists: true, false, or null when not checked yet
 *   active    this control's reply is being read now
 *   hasText   the session has said something
 *   localOnly the "Local voices only" setting
 */
export function readState({ enabled, supported, voice = null, active = false, hasText = true, localOnly = true } = {}) {
  if (!enabled || !supported) return { show: false, disabled: true, label: 'Read last reply', title: '', reading: false };
  if (active) return { show: true, disabled: false, label: 'Stop reading', title: 'Stop reading the reply aloud', reading: true };
  const label = 'Read last reply';
  if (voice === false) {
    return { show: true, disabled: true, label, reading: false, title: localOnly
      ? 'No on-device voice is installed here. Install a system voice, or turn off Local voices only in Settings to let this browser use a network voice (the reply text then leaves this device).'
      : 'This browser lists no voices, so there is nothing to read with.' };
  }
  if (!hasText) return { show: true, disabled: true, label, reading: false, title: 'This session has not said anything yet.' };
  return { show: true, disabled: false, label, reading: false, title: localOnly
    ? 'Read the last reply aloud with a voice on this device. Nothing is sent anywhere.'
    : 'Read the last reply aloud. Local voices only is off, so the voice may be a network voice, which receives the reply text.' };
}

/**
 * The one reply being spoken. Controls are keyed ('drawer:<session>', 'wall:<tile>'); a control shows Stop while
 * its key is the reader's. One voice speaks at a time, newest wins: reading a reply replaces an alert or another
 * reply being spoken, and an alert (speech.speak, with no reader involved) replaces a reply, which tells the
 * reader through its utterance's end so the control comes back. speech is the ui/speech.js module (injected so
 * a test can hand it a fake browser); settings returns the notifier's settings. watch(fn), when given, registers
 * fn to be called whenever the settings change (and returns what lets go of it): a reply being read when
 * "Show Read last reply buttons" goes off is stopped then, since its Stop control disappears with the setting.
 */
export function createReader({ speech, settings, watch }) {
  let key = null;
  let token = 0;          // which reading is current: an end that is not from it is not ours to act on
  let stopped = 0;        // bumped by stop(): a reading still looking for its voice then must not start
  const subs = new Set();
  const emit = () => { for (const f of [...subs]) { try { f(key); } catch (e) { console.error(e); } } };
  const cfg = () => settings()?.speech ?? {};
  const unwatch = typeof watch === 'function' ? watch(() => { if (key !== null && cfg().readReplies !== true) api.stop(); }) : null;
  const api = {
    get key() { return key; },
    isReading: (k) => key === k,
    enabled: () => cfg().readReplies === true,
    on(fn) { subs.add(fn); return () => subs.delete(fn); },
    /**
     * Read `markdown` for control `k`, or stop if `k` is being read. Resolves: 'started', 'stopped', 'replaced' (a
     * newer reading took over before this one began), 'off' (the setting), 'unsupported', 'empty' (nothing
     * speakable in it) or 'no-voice' (no allowed voice).
     */
    async toggle(k, markdown) {
      if (key === k) { this.stop(); return 'stopped'; }
      const c = cfg();
      if (c.readReplies !== true) return 'off';
      if (!speech.supported()) return 'unsupported';
      const { text } = speakable(markdown);
      if (!text) return 'empty';
      const mine = ++token; const gen = stopped;
      key = k; emit();
      let ok = false;
      try {
        ok = await speech.speak(text, {
          voiceURI: c.voiceURI, rate: c.rate, pitch: c.pitch, localOnly: c.localOnly !== false, maxChars: SPOKEN_MAX,
          onEnd: () => { if (token === mine) { key = null; emit(); } },
        });
      } catch { ok = false; }
      if (stopped !== gen) { if (ok) speech.stop(); return 'stopped'; }
      if (token !== mine) return 'replaced';
      if (!ok) { key = null; emit(); return 'no-voice'; }
      return 'started';
    },
    /** Stop reading. With a prefix ('drawer:'), only when the reply being read belongs to it. */
    stop(prefix) {
      if (key === null || (prefix && !key.startsWith(prefix))) return;
      stopped += 1; token += 1; key = null;
      speech.stop();
      emit();
    },
    /** Let go of the settings watch (a reader that outlives the page never needs this; a test does). */
    dispose() { if (typeof unwatch === 'function') unwatch(); },
  };
  return api;
}
