// Service worker: listeners are registered synchronously at top level.
import { pollOnce, scheduleAlarm, applyStreamedSummary, checkNotifications, ALARM } from './bg/poll.js';
import { ensureStream, resetStream } from './bg/stream.js';
import { registerNotificationHandlers, resetNotificationCursor } from './bg/notifications.js';
import { registerMenus } from './bg/menus.js';
import { registerOmnibox } from './bg/omnibox.js';
import { LOCAL, SESSION, loadSettings, isConfigured, connectionChanged } from './lib/settings.js';

registerNotificationHandlers();
registerMenus();
registerOmnibox();

// The worker's stream (summary, alerts) while it is awake; the alarm wakes it, polls, and restarts the stream.
const streamHandlers = { onSummary: applyStreamedSummary, onAlerts: checkNotifications };
const tick = async () => { try { await scheduleAlarm(); await pollOnce(); ensureStream(streamHandlers); } catch { /* ignore */ } };

chrome.runtime.onInstalled.addListener(async (details) => {
  await tick();
  if (details?.reason === 'install') {
    try {
      if (!isConfigured(await loadSettings(chrome.storage.local))) chrome.runtime.openOptionsPage();
    } catch { /* ignore */ }
  }
});

chrome.runtime.onStartup.addListener(() => { tick(); });

// A sleeping MV3 worker takes its stream with it. This file runs again every time the worker wakes (for the alarm,
// a message, a notification click), so reconnect here instead of waiting for the next alarm.
ensureStream(streamHandlers);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === ALARM) { pollOnce().catch(() => {}); ensureStream(streamHandlers); }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (msg?.type === 'drover:refresh') {
    ensureStream(streamHandlers);
    pollOnce().then((summary) => sendResponse({ ok: true, summary }), () => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'drover:settings-changed') {
    tick().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  const change = changes[LOCAL.SETTINGS];
  if (area !== 'local' || !change || !connectionChanged(change.oldValue, change.newValue)) return;
  resetStream();
  // Start removing server-scoped state before the new poll can return.
  const cleared = Promise.all([
    resetNotificationCursor(),
    chrome.storage.session.remove([SESSION.PANEL_TARGET, SESSION.DRAFT, SESSION.PANEL_CACHE]),
  ]);
  const fresh = pollOnce({ fresh: true });
  Promise.all([cleared, fresh]).then(() => ensureStream(streamHandlers)).catch(() => {});
});
