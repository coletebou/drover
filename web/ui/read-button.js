// The "Read last reply" button: the DOM around read-reply.js. It keeps itself current (the setting, an allowed
// voice, whether this reply is the one being read, whether the session has said anything) and speaks only when
// pressed. The logic and its tests are in read-reply.js.
import { h } from './dom.js';
import { readState } from './read-reply.js';
import * as speech from './speech.js';

// Whether an allowed voice exists, per "Local voices only" value, looked up at most every 30 seconds (a missing
// voice makes the lookup wait for the browser to list them, so a button repainted often must not repeat it).
const seen = new Map();
const VOICE_TTL_MS = 30_000;
async function voiceAvailable(localOnly, { fresh = false } = {}) {
  const hit = seen.get(localOnly);
  if (!fresh && hit && Date.now() - hit.at < VOICE_TTL_MS) return hit.ok;
  const ok = await speech.available({ localOnly }).catch(() => false);
  seen.set(localOnly, { ok, at: Date.now() });
  return ok;
}

/**
 * A button that reads a reply aloud. ctx: the app context (reader, notifier, toast). key(): which reply this
 * button stands for ('drawer:<session>'), so it shows Stop only while its own reply is read. text(): the Markdown to
 * read, possibly async (it is asked for when the button is pressed). hasText(): whether there is anything to read.
 * Returns { el, sync, dispose }; el is hidden unless Settings turns Read last reply on and this browser can speak.
 * A caller that drops the button calls dispose(), which lets go of its reader and settings subscriptions whether or
 * not it was ever on the page; one seen leaving the page lets go by itself as a backstop.
 */
export function readButton({ ctx, key, text, hasText = () => true }) {
  const reader = ctx.reader;
  const b = h('button', { class: 'btn sm quiet read-reply', type: 'button', hidden: true }, 'Read last reply');
  let busy = false; let voice = null; let voiceFor = null; let attached = false; let disposed = false; let lastKey = null;
  const settings = () => ctx.notifier?.settings?.speech ?? {};
  const localOnly = () => settings().localOnly !== false;
  const look = () => ({ enabled: reader.enabled(), supported: speech.supported(), voice: voiceFor === localOnly() ? voice : null, active: reader.isReading(key()), hasText: hasText(), localOnly: localOnly() });
  function sync() {
    if (disposed) return;
    // The key follows the session behind the chat: when it changes, the reply this button was reading is no longer its own.
    const k = key();
    const was = lastKey; lastKey = k;
    if (was !== null && was !== k && reader.isReading(was)) reader.stop();
    const lo = localOnly();
    if (reader.enabled() && speech.supported() && voiceFor !== lo) {
      voiceFor = lo;
      voiceAvailable(lo).then((ok) => { if (voiceFor === lo) { voice = ok; sync(); } });
    }
    if (b.isConnected) attached = true;
    const st = readState(look());
    b.hidden = !st.show;
    // aria-disabled, not disabled: a disabled button shows no tooltip and cannot be focused, and this one has a reason to give.
    b.setAttribute('aria-disabled', st.disabled || busy ? 'true' : 'false');
    b.title = st.title;
    b.firstChild.textContent = st.label;
    b.classList.toggle('reading', st.reading);
  }
  b.addEventListener('click', async () => {
    if (busy) return;
    if (b.getAttribute('aria-disabled') === 'true') { if (b.title) ctx.toast(b.title, 'info', 7000); return; }
    busy = true; sync();
    try {
      const k = key();
      if (reader.isReading(k)) { await reader.toggle(k, ''); return; }
      if (voice === false) { voice = await voiceAvailable(localOnly(), { fresh: true }); if (!voice) return; }
      const r = await reader.toggle(k, await text());
      if (r === 'empty') ctx.toast('Nothing to read in the last reply: it was only code, a table or markup.', 'info', 5000);
      else if (r === 'no-voice') { voice = false; seen.set(localOnly(), { ok: false, at: Date.now() }); ctx.toast(readState({ enabled: true, supported: true, voice: false, localOnly: localOnly() }).title, 'error', 7000); }
    } catch (e) { ctx.toast(e?.message ?? String(e), 'error'); }
    finally { busy = false; sync(); }
  });
  // Follow the reader and the settings while this button is on the page; let go of both once it has left it.
  const offs = [];
  function dispose() { disposed = true; while (offs.length) offs.pop()(); }
  const live = () => { if (disposed) return false; if (b.isConnected) { attached = true; return true; } if (attached) dispose(); return false; };
  offs.push(reader.on(() => { if (live()) sync(); }));
  const off = ctx.notifier?.on((kind) => { if (kind === 'settings' && live()) { voiceFor = null; sync(); } });
  if (off) offs.push(off);
  sync();
  return { el: b, sync, dispose };
}
