// Spoken summaries through speechSynthesis. With localOnly (the default) only
// voices the OS renders on this machine (localService) are used, so no alert
// text is sent to a cloud voice.
const synth = globalThis.speechSynthesis ?? null;

// The utterance being spoken. Chrome can drop the end and error events of an utterance that nothing refers to, which
// would leave a "Stop reading" control showing for a reply that has finished, so it is held until it ends or fails.
let held = null;
/** The utterance being spoken now, or null (exported so a test can see that it is held). */
export function inFlight() { return held; }

export function supported() { return Boolean(synth && globalThis.SpeechSynthesisUtterance); }

/** Voices, waiting briefly for Chrome to load them. */
export async function voices({ localOnly = true } = {}) {
  if (!supported()) return [];
  let list = synth.getVoices();
  if (!list.length) {
    await new Promise((res) => { const t = setTimeout(res, 1200); synth.addEventListener?.('voiceschanged', () => { clearTimeout(t); res(); }, { once: true }); });
    list = synth.getVoices();
  }
  return list.filter((v) => !localOnly || v.localService);
}

function pick(list, voiceURI) {
  return list.find((v) => v.voiceURI === voiceURI) ?? list.find((v) => v.default && /^en/i.test(v.lang)) ?? list.find((v) => /^en/i.test(v.lang)) ?? list[0] ?? null;
}

/** Whether a voice this call may use exists (the same rule speak() applies), for a control to enable or explain itself. */
export async function available({ localOnly = true } = {}) { return (await voices({ localOnly })).length > 0; }

/** Cancel whatever is being spoken, an alert or a reply. */
export function stop() { if (supported()) synth.cancel(); }

/**
 * Speak a line. Returns false when no allowed voice exists. An alert is short: it is cut at 300 characters
 * (maxChars raises that for a reply, which the caller has already shortened). A new line replaces one still being
 * spoken, whichever it is: the older one's onEnd hears the cancel as the error the browser reports ('interrupted'
 * or 'canceled'); a normal end is 'end'.
 */
export async function speak(text, { voiceURI = '', rate = 1, pitch = 1, localOnly = true, maxChars = 300, onEnd } = {}) {
  if (!supported() || !text) return false;
  const list = await voices({ localOnly });
  const v = pick(list, voiceURI);
  if (!v) return false;
  if (synth.speaking || synth.pending) synth.cancel();   // alerts are news; never queue a backlog of them
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 300;
  const u = new SpeechSynthesisUtterance(String(text).slice(0, cap));
  u.voice = v; u.lang = v.lang; u.rate = rate; u.pitch = pitch;
  const done = (why) => { if (held === u) held = null; if (typeof onEnd === 'function') onEnd(why); };
  u.onend = () => done('end'); u.onerror = (e) => done(e?.error ?? 'error');
  held = u;
  synth.speak(u);
  return true;
}
