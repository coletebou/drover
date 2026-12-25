// Chrome glue for desktop notifications.
import { SESSION } from '../lib/settings.js';
import { planNotifications, notificationOptions, overflowOptions, encodeNotificationId, decodeNotificationId, rememberDialog, dialogPress } from '../lib/notify.js';
import { pressKey } from '../lib/answer.js';
import { sessionUrl } from '../lib/links.js';
import { getClient } from '../ext/client.js';
import { openPanelWindow } from '../ext/panel.js';

const OVERFLOW_ID = 'drover|overflow';
let generation = 0;
let running = null; // the check under way, settled either way
let waiting = null; // the one check after it, shared by every caller until it starts

// The containing Apple app owns notifications for its shared connection.
export const notificationsEnabled = (settings) => settings.notify.enabled && !settings.seededFromNative;

/**
 * One check at a time: the alarm's poll and the stream's alerts event can overlap, and two checks from the same
 * cursor would both raise its alerts and overwrite each other's cursor and seen list. Checks asked for while one
 * runs share the next one: it starts after all of them asked, so it sees what each would have, and a slow daemon
 * never builds a backlog that the alarm's poll (and the popup's refresh behind it) would have to sit out.
 */
export async function pollNotifications(client, settings) {
  if (!notificationsEnabled(settings)) return null;
  if (waiting) {
    Object.assign(waiting, { client, settings });
    return waiting.poll;
  }
  if (!running) return startPoll(client, settings);
  const next = { client, settings };
  waiting = next;
  next.poll = running.then(() => {
    if (waiting !== next) return null; // the connection changed
    waiting = null;
    return startPoll(next.client, next.settings);
  });
  return next.poll;
}

function startPoll(client, settings) {
  const poll = pollNow(client, settings, generation);
  const done = poll.catch(() => {}).then(() => { if (running === done) running = null; });
  running = done;
  return poll;
}

async function pollNow(client, settings, mine) {
  const got = await chrome.storage.session.get([SESSION.NOTIF_CURSOR, SESSION.NOTIF_SEEN]);
  const cursor = typeof got[SESSION.NOTIF_CURSOR] === 'string' ? got[SESSION.NOTIF_CURSOR] : null;
  const seen = Array.isArray(got[SESSION.NOTIF_SEEN]) ? got[SESSION.NOTIF_SEEN] : [];
  const response = await client.op('native.notifications', cursor ? { since: cursor, limit: 50 } : { limit: 50 });
  if (mine !== generation) return null;
  const plan = planNotifications({ cursor, seen, response, settings: settings.notify });
  const writes = { [SESSION.NOTIF_SEEN]: plan.seen };
  if (plan.cursor != null) writes[SESSION.NOTIF_CURSOR] = plan.cursor;
  await chrome.storage.session.set(writes);
  if (mine !== generation || !chrome.notifications?.create) return plan;
  const iconUrl = chrome.runtime.getURL('icons/icon-128.png');
  const dialogs = {};
  const alerts = [];
  for (const item of plan.show) {
    const nid = encodeNotificationId({ host: item.host, sessionId: item.sessionId, id: item.id });
    // Bound to the daemon that raised it, so a press after a server change is refused, not sent to the new one.
    const d = rememberDialog(item, client.origin);
    if (d) dialogs[nid] = d;
    alerts.push([nid, notificationOptions(item, { iconUrl })]);
  }
  if (Object.keys(dialogs).length) await rememberDialogs(dialogs, mine);
  if (plan.overflow > 0) alerts.push([OVERFLOW_ID, overflowOptions(plan.overflow, { iconUrl })]);
  if (mine !== generation || !alerts.length) return plan;
  try {
    await Promise.all(alerts.map(([id, options]) => chrome.notifications.create(id, options)));
    if (mine === generation) await chrome.storage.session.remove(SESSION.NOTIF_ERROR);
  } catch (err) {
    if (mine === generation && globalThis.__droverSafari) {
      await chrome.storage.session.set({ [SESSION.NOTIF_ERROR]: err.message });
    }
  }
  return plan;
}

/** What each dialog alert's buttons answer, kept across service worker restarts (capped, newest kept). */
async function rememberDialogs(add, mine) {
  const got = (await chrome.storage.session.get(SESSION.NOTIF_DIALOGS))[SESSION.NOTIF_DIALOGS] ?? {};
  if (mine !== generation) return;
  const all = Object.entries({ ...got, ...add }).sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0)).slice(-50);
  await chrome.storage.session.set({ [SESSION.NOTIF_DIALOGS]: Object.fromEntries(all) });
}

async function dialogFor(nid) {
  const got = (await chrome.storage.session.get(SESSION.NOTIF_DIALOGS))[SESSION.NOTIF_DIALOGS] ?? {};
  return got[nid] ?? null;
}

function toast(message) {
  try {
    Promise.resolve(chrome.notifications.create(`drover|answer|${Date.now()}`, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon-128.png'), title: 'Drover', message: String(message).slice(0, 300) })).catch(() => {});
  } catch { /* ignore */ }
}

export function resetNotificationCursor() {
  generation++;
  running = waiting = null; // the new connection does not wait for the old one's request
  return chrome.storage.session.remove([SESSION.NOTIF_CURSOR, SESSION.NOTIF_SEEN, SESSION.NOTIF_DIALOGS, SESSION.NOTIF_ERROR]);
}

async function openInWeb(target) {
  const { client } = await getClient();
  await chrome.tabs.create({ url: sessionUrl(client.origin, { host: target.host, id: target.sessionId }) });
}

/**
 * A notification button: a dialog alert's Approve (Enter) or Deny (Esc), only on the server that raised it and
 * only on the screen it was raised for; other alerts' Reply (the side panel) and Open (the web UI). Returns what
 * happened, for the dev harness (tools/headless.mjs drives it from a page).
 */
export async function handleButton(nid, index) {
  let result = null;
  try {
    const t = decodeNotificationId(nid);
    if (!t || !t.sessionId) return null;
    const dialog = await dialogFor(nid);
    if (dialog) {
      const { client, settings } = await getClient();
      const press = dialogPress(dialog, index, client.origin);
      if (press.refused) { toast(press.refused); result = { ok: false, message: press.refused }; }
      else {
        result = await pressKey(client, dialog, press.key, { actor: settings.actor });
        if (!result.ok) { toast(result.message); await openPanelWindow({ host: t.host, id: t.sessionId }); }
      }
    } else if (index === 0) await openPanelWindow({ host: t.host, id: t.sessionId });
    else if (index === 1) await openInWeb(t);
  } catch (e) { toast(e?.message ?? 'That did not work.'); result = { ok: false, message: e?.message ?? 'That did not work.' }; }
  try { chrome.notifications.clear(nid); } catch { /* ignore */ }
  return result;
}

export function registerNotificationHandlers() {
  if (!chrome.notifications) return;
  chrome.notifications.onButtonClicked?.addListener((nid, index) => { handleButton(nid, index); });
  chrome.notifications.onClicked?.addListener(async (nid) => {
    try {
      if (nid === OVERFLOW_ID) {
        try { await chrome.action.openPopup?.(); } catch { /* needs a focused window */ }
      } else {
        const t = decodeNotificationId(nid);
        if (t?.sessionId) await openInWeb(t);
      }
    } catch { /* ignore */ }
    try { chrome.notifications.clear(nid); } catch { /* ignore */ }
  });
}
