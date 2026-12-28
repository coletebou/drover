// Chrome glue: one poll tick (summary, badge, menus, notifications) and the alarm.
import { SESSION, loadSettings, isConfigured } from '../lib/settings.js';
import { normalizeSummary } from '../lib/summary.js';
import { badgeFor } from '../lib/badge.js';
import { getClient, errorInfo, needsOptions } from '../ext/client.js';
import { refreshMenus } from './menus.js';
import { pollNotifications, notificationsEnabled } from './notifications.js';

export const ALARM = 'drover-poll';

async function applyBadge(entry, configured) {
  const b = badgeFor({ configured, data: entry.data, error: entry.error });
  try {
    await chrome.action.setBadgeText({ text: b.text });
    await chrome.action.setBadgeBackgroundColor({ color: b.color });
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: b.textColor });
    await chrome.action.setTitle({ title: b.title });
  } catch { /* badge is best effort */ }
}

let generation = 0;
let writing = Promise.resolve();
let inFlight = null;

function publish(mine, configured, update) {
  const write = writing.then(async () => {
    if (mine !== generation) return null;
    const prev = (await chrome.storage.session.get(SESSION.SUMMARY))[SESSION.SUMMARY];
    if (mine !== generation) return null;
    const entry = update(prev);
    if (!entry || entry === prev) return prev ?? null;
    await chrome.storage.session.set({ [SESSION.SUMMARY]: entry });
    await applyBadge(entry, configured);
    try { await refreshMenus(entry.data); } catch { /* a menu failure never breaks polling */ }
    return entry;
  });
  writing = write.catch(() => {});
  return write;
}

const summaryEntry = (data, error = null) => ({ at: Date.now(), data, error });

async function run(mine) {
  const settings = await loadSettings(chrome.storage.local);
  const configured = isConfigured(settings);
  try {
    const { client } = await getClient(settings);
    const raw = await client.op('native.summary');
    const entry = await storeSummary(mine, raw);
    if (mine === generation) {
      // Settings read again: they may have changed during the request, and a waiting check takes the last caller's.
      try { await checkNotifications(); } catch { /* older daemon or transient network error */ }
    }
    return entry;
  } catch (err) {
    return publish(mine, configured, (prev) =>
      summaryEntry(configured && !needsOptions(err) ? prev?.data ?? null : null, errorInfo(err)));
  }
}

function storeSummary(mine, raw) {
  const data = normalizeSummary(raw);
  return publish(mine, true, (prev) => {
    const current = prev?.data?.generatedAt;
    if (current && data.generatedAt && Date.parse(current) > Date.parse(data.generatedAt)) return prev;
    return summaryEntry(data);
  });
}

/** A summary from the worker's current stream. */
export async function applyStreamedSummary(raw) {
  const mine = generation;
  const settings = await loadSettings(chrome.storage.local);
  if (!isConfigured(settings) || !raw || typeof raw !== 'object') return null;
  return storeSummary(mine, raw);
}

/** The alert feed now (an alerts event arrived on the worker's stream), as a poll tick would check it. */
export async function checkNotifications() {
  const mine = generation;
  const settings = await loadSettings(chrome.storage.local);
  if (!isConfigured(settings) || !notificationsEnabled(settings)) return null;
  const { client } = await getClient(settings);
  return mine === generation ? pollNotifications(client, settings) : null;
}

/** Start the new connection with an empty view, even if an old poll is still awaiting the network. */
export function pollOnce({ fresh = false } = {}) {
  if (inFlight && !fresh) return inFlight;
  const mine = fresh ? ++generation : generation;
  const cleared = fresh ? publish(mine, false, () => summaryEntry(null)) : Promise.resolve();
  const p = cleared.then(() => mine === generation ? run(mine) : null)
    .finally(() => { if (inFlight === p) inFlight = null; });
  inFlight = p;
  return p;
}

export async function scheduleAlarm() {
  const settings = await loadSettings(chrome.storage.local);
  await chrome.alarms.create(ALARM, { periodInMinutes: settings.pollMinutes, delayInMinutes: settings.pollMinutes });
}
