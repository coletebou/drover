// Chrome glue: the last native.summary the service worker fetched, shared via
// chrome.storage.session as { at, data: NormalizedSummary|null, error: {kind,message}|null }.
import { SESSION } from '../lib/settings.js';

/** @returns {Promise<{at:number, data:any, error:any}|null>} */
export async function readSummary() {
  const got = await chrome.storage.session.get(SESSION.SUMMARY);
  return got?.[SESSION.SUMMARY] ?? null;
}

/** Call cb(entry) whenever the service worker stores a new summary. Returns an unsubscribe function. */
export function onSummary(cb) {
  const fn = (changes, area) => { if (area === 'session' && changes[SESSION.SUMMARY]) cb(changes[SESSION.SUMMARY].newValue ?? null); };
  chrome.storage.onChanged.addListener(fn);
  return () => chrome.storage.onChanged.removeListener(fn);
}

/** Ask the service worker to poll now. Resolves with the fresh entry (or null if the worker did not answer). */
export async function requestRefresh() {
  try { const r = await chrome.runtime.sendMessage({ type: 'drover:refresh' }); return r?.summary ?? null; } catch { return null; }
}

/** Tell the service worker that settings changed (reschedule and poll). */
export async function notifySettingsChanged() {
  try { await chrome.runtime.sendMessage({ type: 'drover:settings-changed' }); } catch { /* worker asleep: the next alarm picks it up */ }
}
