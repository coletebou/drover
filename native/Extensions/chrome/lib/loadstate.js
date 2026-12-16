// What a panel shows while it loads, and the difference between "still loading" and "really empty". Pure.
//
// The rule (native/CONTRACT.md "Freshness"): a first load in flight is a loading state, never an empty state, and a
// failed or slow reload never replaces what is already on screen. After 3 s a load shows its elapsed seconds.
import { SLOW_LOAD_MS } from './freshness.js';

/**
 * @param {{ hasData: boolean, inFlight: boolean, loadedOnce: boolean, error?: any, startedAt?: number|null, now?: number }} s
 * @returns {{ phase: 'loading'|'slow'|'refreshing'|'error'|'empty'|'ready', elapsedS: number, label: string, showError: boolean }}
 *   `loading`/`slow`: the first read has not finished (slow adds the elapsed seconds); `refreshing`: showing data while a
 *   read is in flight; `error`: nothing to show and the read failed (offer Retry); `empty`: loaded, truly nothing;
 *   `ready`: data on screen (`showError` when the latest read failed and the data may be old).
 */
export function loadView({ hasData, inFlight, loadedOnce, error = null, startedAt = null, now = Date.now() }) {
  const elapsedMs = inFlight && startedAt != null ? Math.max(0, now - startedAt) : 0;
  const elapsedS = Math.floor(elapsedMs / 1000);
  if (hasData) {
    return { phase: inFlight ? 'refreshing' : 'ready', elapsedS, label: inFlight && elapsedMs >= SLOW_LOAD_MS ? `Updating… ${elapsedS} s` : '', showError: Boolean(error) };
  }
  // A failure stays on screen (with its Retry) while the retry runs: no flicker between "failed" and "loading".
  if (error) return { phase: 'error', elapsedS, label: inFlight ? 'Retrying…' : '', showError: true };
  if (!loadedOnce) {
    const slow = elapsedMs >= SLOW_LOAD_MS;
    return { phase: slow ? 'slow' : 'loading', elapsedS, label: slow ? `Loading… ${elapsedS} s` : 'Loading…', showError: false };
  }
  // Loaded, nothing there. A reload in flight does not turn that back into "loading".
  return { phase: 'empty', elapsedS: 0, label: '', showError: false };
}

/**
 * Run independent boot reads at once and report each as it settles. Every read is isolated: one that fails or
 * hangs does not hold the others back or fail the boot.
 * @template T
 * @param {Record<string, () => Promise<T>>} reads
 * @param {(name: string, outcome: {ok: true, value: T}|{ok: false, error: any}) => void} [onSettled]
 * @returns {Promise<Record<string, {ok: true, value: T}|{ok: false, error: any}>>}
 */
export async function bootInParallel(reads, onSettled = () => {}) {
  const entries = Object.entries(reads);
  const settled = await Promise.all(entries.map(async ([name, read]) => {
    let outcome;
    try { outcome = { ok: true, value: await read() }; } catch (error) { outcome = { ok: false, error }; }
    try { onSettled(name, outcome); } catch { /* a painter must not break the boot */ }
    return [name, outcome];
  }));
  return Object.fromEntries(settled);
}
