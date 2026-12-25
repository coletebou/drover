// Notification policy, shared by the daemon (core/settings.js, core/notify.js)
// and the browser (ui/notifier.js). Pure: no DOM, no fs, no clock reads except
// through the `now` arguments, so node --test covers it directly.
//
// Settings live server-side as `settings` events in the truth file (each event
// carries a validated patch; the fold is DEFAULT_SETTINGS deep-merged with every
// patch in order). The browser keeps a cached copy and asks the daemon to change
// it through settings.set.

/** Alert categories, in priority order (first wins when a group needs one sound). */
export const CATEGORIES = [
  { id: 'needs-you', label: 'Needs you', hint: 'a dialog is on screen, the Notification hook fired, or the agent is waiting for input' },
  { id: 'error', label: 'Error or crash', hint: 'a session died, a headless agent exited non-zero, or a host stopped answering' },
  { id: 'resource', label: 'Resources', hint: 'a machine is short of memory, disk or CPU, swapping hard, or one agent session is using too much (host vitals)' },
  { id: 'held', label: 'Held peer message', hint: 'a session is holding a message from another session and wants you to accept it' },
  { id: 'manager', label: 'OpenClaw manager', hint: 'the fleet manager replied or wrote to the truth file' },
  { id: 'mr', label: 'Merge requests', hint: 'a comment, review, push, mergeable change or merge on a watched MR' },
  { id: 'finished', label: 'Finished', hint: 'a session went from busy to idle; the alert carries its last line' },
  { id: 'launch', label: 'Launch done', hint: 'an agent or review was started (by you, an agent or the manager)' },
];
export const CATEGORY_IDS = CATEGORIES.map((c) => c.id);
export const PRIORITY = Object.fromEntries(CATEGORY_IDS.map((id, i) => [id, i]));

/** Synthesized sounds (ui/sounds.js renders them with WebAudio; no audio files). */
export const SOUNDS = [
  { id: 'none', label: 'No sound' },
  { id: 'chime', label: 'Chime' },
  { id: 'ping', label: 'Ping' },
  { id: 'pluck', label: 'Pluck' },
  { id: 'bell', label: 'Bell' },
  { id: 'knock', label: 'Knock' },
  { id: 'blip', label: 'Blip' },
  { id: 'rise', label: 'Rise' },
  { id: 'fall', label: 'Fall' },
  { id: 'alarm', label: 'Alarm' },
  { id: 'marimba', label: 'Marimba' },
];
export const SOUND_IDS = SOUNDS.map((s) => s.id);

export const MUTE_SCOPES = ['host', 'session', 'tmux', 'category'];

const cat = (desktop, sound, volume, { sticky = false, speak = false, enabled = true } = {}) => ({ enabled, desktop, sound, volume, speak, sticky });

export const DEFAULT_SETTINGS = Object.freeze({
  version: 1,
  master: true,                       // all alerts on/off
  toasts: true,                       // in-page toasts while the tab is in front
  categories: {
    'needs-you': cat(true, 'chime', 0.8, { sticky: true }),
    error: cat(true, 'alarm', 0.6, { sticky: true }),
    resource: cat(true, 'fall', 0.6, { sticky: true }),
    held: cat(true, 'knock', 0.7, { sticky: true }),
    manager: cat(true, 'rise', 0.6),
    mr: cat(true, 'bell', 0.5),
    finished: cat(true, 'pluck', 0.5),
    launch: cat(false, 'blip', 0.4),
  },
  mutes: [],                          // [{ id, scope, target, host?, until?, label?, by? }]
  quietHours: { enabled: false, start: '22:00', end: '07:00', allow: [] },   // allow: categories that still sound
  away: { onlyWhenAway: false, idleSeconds: 60, useIdleDetection: true },
  coalesce: { windowMs: 2500, maxPerMinute: 8 },
  speech: { voiceURI: '', rate: 1, pitch: 1, localOnly: true, readReplies: false },   // readReplies: show the Read last reply buttons (off: never)
  badge: { title: true, favicon: true, app: true },
  mr: { scope: 'mine', authors: [] }, // scope mine|all; authors: Repos author ids that are "mine"
  dictation: { allowCloud: false, lang: 'en-US', autoSend: false },
  peers: { enabled: false, list: [] }, // [{ name, url }]; tokens never leave the browser
});

// ---------------------------------------------------------------- merge + validate
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

/** Deep merge: objects merge, arrays and scalars replace. Never mutates inputs. */
export function mergeSettings(base, patch) {
  if (!isObj(patch)) return clone(base);
  const out = clone(base) ?? {};
  for (const [k, v] of Object.entries(patch)) {
    if (isObj(v) && isObj(out[k])) out[k] = mergeSettings(out[k], v);
    else out[k] = clone(v);
  }
  return out;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const NAME = /^[A-Za-z0-9_.:@%/ -]{1,120}$/;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** Validators for leaves that are not plain "same type as the default". */
const LEAF = {
  'categories.*.sound': (v) => { if (!SOUND_IDS.includes(v)) throw new Error(`unknown sound ${JSON.stringify(v)}`); return v; },
  'categories.*.volume': (v) => clamp(num(v), 0, 1),
  'quietHours.start': (v) => { if (!HHMM.test(v)) throw new Error('quietHours.start must be HH:MM'); return v; },
  'quietHours.end': (v) => { if (!HHMM.test(v)) throw new Error('quietHours.end must be HH:MM'); return v; },
  'quietHours.allow': (v) => { arrOf(v, 'quietHours.allow'); for (const c of v) if (!CATEGORY_IDS.includes(c)) throw new Error(`unknown category ${c}`); return [...new Set(v)]; },
  'away.idleSeconds': (v) => clamp(Math.round(num(v)), 60, 3600),
  'coalesce.windowMs': (v) => clamp(Math.round(num(v)), 0, 60_000),
  'coalesce.maxPerMinute': (v) => clamp(Math.round(num(v)), 1, 120),
  'speech.rate': (v) => clamp(num(v), 0.5, 2),
  'speech.pitch': (v) => clamp(num(v), 0, 2),
  'speech.voiceURI': (v) => short(v, 300),
  'mr.scope': (v) => { if (!['mine', 'all'].includes(v)) throw new Error('mr.scope must be mine or all'); return v; },
  'mr.authors': (v) => { arrOf(v, 'mr.authors'); return [...new Set(v.map((x) => short(x, 120)))].slice(0, 50); },
  'dictation.lang': (v) => { if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(v)) throw new Error('dictation.lang must be a BCP 47 tag like en-US'); return v; },
  mutes: (v) => { arrOf(v, 'mutes'); return v.slice(0, 500).map(validateMute); },
  'peers.list': (v) => { arrOf(v, 'peers.list'); return v.slice(0, 20).map(validatePeer); },
};
function num(v) { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('expected a number'); return n; }
function short(v, max) { if (typeof v !== 'string') throw new Error('expected a string'); if (v.length > max) throw new Error('string too long'); return v; }
function arrOf(v, name) { if (!Array.isArray(v)) throw new Error(`${name} must be an array`); }

export function validateMute(m) {
  if (!isObj(m)) throw new Error('a mute must be an object');
  if (!MUTE_SCOPES.includes(m.scope)) throw new Error(`mute.scope must be one of ${MUTE_SCOPES.join(', ')}`);
  if (typeof m.target !== 'string' || !NAME.test(m.target)) throw new Error('mute.target must be a short name');
  if (m.scope === 'category' && !CATEGORY_IDS.includes(m.target)) throw new Error(`unknown category ${m.target}`);
  const out = { id: typeof m.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(m.id) ? m.id : `${m.scope}:${m.host ?? ''}:${m.target}`, scope: m.scope, target: m.target };
  if (m.host !== undefined && m.host !== null && m.host !== '') { if (typeof m.host !== 'string' || !NAME.test(m.host)) throw new Error('mute.host must be a host name'); out.host = m.host; }
  if (m.until !== undefined && m.until !== null) { const t = Date.parse(m.until); if (!Number.isFinite(t)) throw new Error('mute.until must be an ISO time'); out.until = new Date(t).toISOString(); }
  if (m.label !== undefined) out.label = short(String(m.label), 200);
  if (m.by !== undefined) out.by = short(String(m.by), 60);
  return out;
}
export function validatePeer(p) {
  if (!isObj(p)) throw new Error('a peer must be an object');
  if (typeof p.name !== 'string' || !/^[A-Za-z0-9_.-]{1,60}$/.test(p.name)) throw new Error('peer.name must be a short host-like name');
  let u; try { u = new URL(p.url); } catch { throw new Error('peer.url must be a URL'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('peer.url must be http or https');
  if ('token' in p) throw new Error('peer tokens stay in the browser; do not send them to the daemon');
  return { name: p.name, url: u.origin + '/' };
}

/**
 * Validate a settings patch against the defaults' shape. Unknown keys and wrong
 * types are errors (an LLM gets an actionable message); numbers are clamped.
 * Returns the cleaned patch.
 */
export function validatePatch(patch, defaults = DEFAULT_SETTINGS, path = '') {
  if (!isObj(patch)) throw new Error(`${path || 'patch'} must be an object`);
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    const p = path ? `${path}.${k}` : k;
    if (p === 'version') continue;
    const generic = p.replace(/^categories\.[^.]+/, 'categories.*');
    if (path === 'categories' && !CATEGORY_IDS.includes(k)) throw new Error(`unknown category ${JSON.stringify(k)}`);
    const def = path === 'categories' ? defaults[k] : defaults?.[k];
    if (def === undefined && !LEAF[p] && !LEAF[generic]) throw new Error(`unknown setting ${p}`);
    const leaf = LEAF[p] ?? LEAF[generic];
    try {
      if (leaf) out[k] = leaf(v);
      else if (isObj(def)) out[k] = validatePatch(v, def, p);
      else if (typeof def === 'boolean') { if (typeof v !== 'boolean') throw new Error('expected true or false'); out[k] = v; }
      else if (typeof def === 'number') out[k] = num(v);
      else if (typeof def === 'string') out[k] = short(v, 300);
      else throw new Error('not settable');
    } catch (e) { throw new Error(e.message.startsWith(p) ? e.message : `${p}: ${e.message}`); }
  }
  return out;
}

/** The effective settings from a list of patches (oldest first). Invalid patches are skipped. */
export function foldSettings(patches = []) {
  let s = clone(DEFAULT_SETTINGS);
  for (const p of patches) { try { s = mergeSettings(s, validatePatch(p)); } catch { /* an old or hand-written bad patch; ignore it */ } }
  return s;
}

// ---------------------------------------------------------------- decisions
export function activeMutes(settings, now = Date.now()) {
  return (settings?.mutes ?? []).filter((m) => !m.until || Date.parse(m.until) > now);
}

/** Session part of a tmux target: "work:@12.%3" -> "work". */
export function tmuxSessionOf(target) { const m = String(target ?? '').match(/^([^:]+):/); return m ? m[1] : null; }

/** Which mute (if any) silences this alert. */
export function muteFor(alert, settings, now = Date.now()) {
  for (const m of activeMutes(settings, now)) {
    if (m.host && m.scope !== 'host' && alert.host && m.host !== alert.host) continue;
    if (m.scope === 'category' && alert.category === m.target) return m;
    if (m.scope === 'host' && alert.host === m.target) return m;
    if (m.scope === 'session' && (alert.sessionId === m.target || (alert.name && alert.name === m.target))) return m;
    if (m.scope === 'tmux' && tmuxSessionOf(alert.target) === m.target) return m;
  }
  return null;
}

const minutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
/** Is `date` (a Date in the viewer's local time) inside quiet hours? Handles ranges across midnight. */
export function inQuietHours(settings, date = new Date()) {
  const q = settings?.quietHours;
  if (!q?.enabled || !HHMM.test(q.start ?? '') || !HHMM.test(q.end ?? '')) return false;
  const t = date.getHours() * 60 + date.getMinutes();
  const s = minutes(q.start), e = minutes(q.end);
  if (s === e) return true;                    // "22:00 to 22:00" means all day
  return s < e ? t >= s && t < e : t >= s || t < e;
}

/**
 * What to do with one alert on this device right now.
 * ctx: { now, date, away (bool), visible (bool) }.
 * Returns { show, toast, desktop, sound, volume, speak, sticky, reason }.
 * show=false means drop it entirely (master off, category off, muted).
 */
export function decide(alert, settings, { now = Date.now(), date = new Date(now), away = false, visible = true } = {}) {
  const s = settings ?? DEFAULT_SETTINGS;
  const c = s.categories?.[alert.category] ?? DEFAULT_SETTINGS.categories[alert.category] ?? cat(true, 'none', 0.5);
  const none = (reason) => ({ show: false, toast: false, desktop: false, sound: 'none', volume: 0, speak: false, sticky: false, reason });
  if (alert.test) {
    // A test from the Settings view always plays exactly what the category is set to.
    return { show: true, toast: true, desktop: c.desktop, sound: c.sound, volume: c.volume, speak: c.speak, sticky: c.sticky, reason: 'test' };
  }
  if (!s.master) return none('all alerts are off');
  if (!c.enabled) return none(`${alert.category} alerts are off`);
  const m = muteFor(alert, s, now);
  if (m) return none(`muted (${m.scope} ${m.target}${m.until ? ' until ' + m.until : ''})`);
  let desktop = c.desktop, sound = c.sound, speak = c.speak, reason = null;
  const quiet = inQuietHours(s, date) && !(s.quietHours.allow ?? []).includes(alert.category);
  if (quiet) { desktop = false; sound = 'none'; speak = false; reason = 'quiet hours'; }
  if (s.away?.onlyWhenAway && !away) { desktop = false; sound = 'none'; speak = false; reason = reason ?? 'you are here'; }
  return { show: true, toast: Boolean(s.toasts) && visible, desktop, sound, volume: c.volume, speak, sticky: c.sticky, reason };
}

/**
 * Coalesce a burst of alerts into notifications. Groups by category when a
 * category has more than one alert; a burst across several categories with more
 * than `maxSingles` alerts collapses into one summary. Returns
 * [{ category, alerts: [...], title, body, single }] in priority order.
 */
export function coalesce(alerts, { maxSingles = 3 } = {}) {
  const live = alerts.filter(Boolean);
  if (!live.length) return [];
  const by = new Map();
  for (const a of live) { const arr = by.get(a.category) ?? []; arr.push(a); by.set(a.category, arr); }
  const groups = [...by.entries()].sort((x, y) => (PRIORITY[x[0]] ?? 99) - (PRIORITY[y[0]] ?? 99)).map(([category, list]) => groupOf(category, list));
  if (groups.length > maxSingles) {
    const all = groups.flatMap((g) => g.alerts);
    const parts = groups.map((g) => `${g.alerts.length} ${labelOf(g.category).toLowerCase()}`);
    return [{ category: groups[0].category, alerts: all, single: false, title: `${all.length} agent alerts`, body: parts.join(', ') }];
  }
  return groups;
}
function labelOf(category) { return CATEGORIES.find((c) => c.id === category)?.label ?? category; }
function groupOf(category, list) {
  if (list.length === 1) return { category, alerts: list, single: true, title: list[0].title ?? labelOf(category), body: list[0].body ?? '' };
  const names = list.map((a) => a.name ?? a.sessionId?.slice(0, 8) ?? a.target ?? '?');
  const shown = names.slice(0, 4).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '');
  const verb = { 'needs-you': 'need you', finished: 'finished', error: 'failed', held: 'hold a peer message', mr: 'merge request updates', launch: 'launched', manager: 'manager messages' }[category] ?? category;
  const title = category === 'mr' || category === 'manager' ? `${list.length} ${verb}` : `${list.length} sessions ${verb}`;
  return { category, alerts: list, single: false, title, body: shown };
}

/**
 * Sliding-window rate limit for desktop notifications. `history` is the list
 * of ms timestamps already shown; returns { allowed, history } (pure).
 */
export function rateLimit(history, { now = Date.now(), maxPerMinute = 8 } = {}) {
  const recent = (history ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= maxPerMinute) return { allowed: false, history: recent };
  return { allowed: true, history: [...recent, now] };
}

/** A one-line spoken summary for a group (short; voices read every character). */
export function speechFor(group) {
  if (group.single) {
    const a = group.alerts[0];
    const who = a.name ?? 'an agent';
    const what = { 'needs-you': 'needs you', finished: 'finished', error: 'failed', held: 'is holding a peer message', mr: 'has a merge request update', launch: 'launched', manager: 'the manager says' }[a.category] ?? a.category;
    if (a.category === 'manager') return `Manager: ${String(a.body ?? '').slice(0, 160)}`;
    // Same words as the notification: who, what kind of ask, and what it is.
    if (a.ask) return `${who} ${a.ask.kind === 'finished' ? 'finished' : a.ask.label}${a.ask.text ? `: ${String(a.ask.text).replace(/^…/, '').slice(0, 160)}` : ''}`;
    return `${who} ${what}${a.category === 'finished' && a.body ? `: ${String(a.body).slice(0, 120)}` : ''}`;
  }
  return `${group.title}`;
}

// ---------------------------------------------------------------- what a stopped session is asking
// Claude Code's idle Notification ("Claude is waiting for your input") only says
// the session stopped, not why. classifyAsk looks at what is really there:
//   decision   a dialog or held peer message is on screen (pick an option)
//   question   an unanswered AskUserQuestion, or the last reply ends with a question
//   finished   the agent finished its answer; nothing is pending
// Only decision and question belong in "Waiting on you".
export const ASK_LABELS = { decision: 'needs a decision', question: 'asked you a question', finished: 'finished, no question pending' };

// Markdown's marks at the start of a line: a heading's hashes (a list item can hold one), then quotes, a star bullet, a rule.
const HEADING = /^([ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)#{1,6}[ \t]+(.*)$/gm;
const LINE_MARKS = /^[ \t]*(?:>[ \t]*)*(?:(?:[*_][ \t]*){3,}$|\*[ \t]+)?/gm;
const BLOCK = /\n\s*\n|\n(?=[ \t]*(?:[-+*]|\d{1,9}[.)]|#{1,6})[ \t])/;   // where a paragraph, a list item or a heading starts: no pair crosses it
const RUNS = /(`+)(?!`)(.{0,1000}?[^`])\1(?!`)|`+|\*+|_+/gs;   // a code span, a stray backtick, a run of stars or underscores
const LETTER = /[\p{L}\p{N}\p{M}]/u;
const DIGIT = /\d/;
const QUOTE = /["']/;
const CUT_OFF = /^(?:`|\p{L}[\p{L}\p{N}'’-]*(?: |$))/u;   // what follows a ** whose closing mark was cut off: a plain word or code
const OPENERS_MAX = 64;   // open marks a closing one looks back through: hostile text costs a fixed amount per mark

/** What the characters around a run of * or _ allow it to be: { opens, closes, inWord }. afterPair: the slash before it follows a pair that closed (the second mark of *a*\/*b*). */
function roleOf(mark, size, before, next, after, afterPair) {
  const inWord = (LETTER.test(before) || before === '`') && (LETTER.test(next) || next === '`');
  const strong = mark === '*' && size > 1;
  if (before === next && !LETTER.test(before) && !/[`()[\]{}]/.test(before)) return { opens: false, closes: false, inWord };   // " * ", "*", /**/
  const opens = next !== ' ' && !/[,;:)\]}]/.test(next)
    && !(mark === '*' && next === '/')                        // **/dist
    && before !== '=' && (before !== '/' || afterPair)        // --exclude=*x, src/**, src/__tests__
    && !(DIGIT.test(before) && inWord)                        // 2**20
    && (strong || (!LETTER.test(before) && next !== '.'));    // a*b, foo_bar, *.js
  const closes = !/[ ([{=/]/.test(before)                     // lib/**
    && !(/["',]/.test(before) && LETTER.test(next))           // "**kwargs", (a,**kw)
    && !(next === '/' && !/[\p{L}\p{N}\p{M})?.`]/u.test(before))   // "**/x", !**/x
    && !(inWord && (DIGIT.test(before) || DIGIT.test(next)))  // x**2
    && (strong || (!LETTER.test(next)                         // a*b, foo_bar
      && (mark === '*' ? LETTER.test(before) || !/^[./]\S/.test(after)   // "*.js".x
        : !/^(?:\.[\p{L}\p{N}]|\/[^*_`])/u.test(after))));    // __init__.py, __tests__/a
  return { opens, closes, inWord };
}

/**
 * One block's text without its inline marks. The rule: a mark left in the text is cosmetic, a character removed can turn
 * one path or number into another in a question the owner is about to approve. So a run of * or _ goes only when it is
 * clearly emphasis, paired with a run before it; everything else (globs, 2**20, foo_bar, __init__) stays as written, and
 * so does all code. One exception: the last ** goes without its pair before a plain word, for a reply cut off inside bold.
 * single false: marks go two by two only (**bold**, never *italic*), so the odd one of a run always stays.
 */
function unmark(s, single = true) {
  const out = []; const runs = []; const open = [];
  const last = { ' ': -1, '"': -1, "'": -1, name: -1 };   // where each was last seen outside code; name: a / or _ or .x, as in a file name
  let at = 0; let previous = null;
  for (const m of s.matchAll(RUNS)) {
    const start = m.index, end = start + m[0].length;
    const between = s.slice(at, start);
    for (const c of [' ', '"', "'"]) { const i = between.lastIndexOf(c); if (i >= 0) last[c] = at + i; }
    if (/[/_]|\.\p{L}/u.test(between)) last.name = at;
    out.push(between); at = end;
    if (m[0][0] === '`') { out.push(m[2] ?? ''); continue; }
    const mark = m[0][0], before = s[start - 1] ?? ' ', next = s[end] ?? ' ';
    const inName = m[0].length === 1 && (mark === '*' ? before === '_' || next === '_'   // *_bak, foo_*: neither mark is emphasis
      : (next === '*' && s[end + 1] !== '*') || (before === '*' && s[start - 2] !== '*'));
    const kept = inName ? 1 : single ? 0 : m[0].length % 2, size = m[0].length - kept;   // marks that stay whatever follows, and those a pair may take
    // After a mark that stays, only bold may open, and only on a word: tmp_*/**old** is bold, tmp_*/_old_ and foo_*/** are names.
    const afterPair = before === '/' && previous?.end === start - 1 && previous.size === 0
      && (!previous.kept || (m[0].length > 1 && LETTER.test(next)));
    const run = { mark, size, kept, before, next, end, slot: out.length, ...roleOf(mark, size, before, next, s.slice(end, end + 2), afterPair) };
    out.push(''); runs.push(run);
    if (run.closes) {
      for (let k = open.length - 1; k >= Math.max(0, open.length - OPENERS_MAX) && run.size; k--) {
        const size = pairSize(open[k], run, last);
        if (size < 0) open.splice(k, 1);
        else if (size) { open[k].size -= size; run.size -= size; open.length = open[k].size ? k + 1 : k; }
      }
    }
    if (run.size && run.opens) open.push(run);
    if (mark === '_' && (kept || (run.size && !run.opens))) last.name = start;
    previous = run;
  }
  const lastStrong = runs.findLast((run) => run.mark === '*' && run.size > 1);
  for (const run of runs) {
    const cutOff = run === lastStrong && run.opens && run.before === ' ' && CUT_OFF.test(s.slice(run.end, run.end + 40));
    out[run.slot] = run.mark.repeat(cutOff ? run.kept : run.kept + run.size);
  }
  return out.join('') + s.slice(at);
}
/** How many marks an opening and a closing run take from each other: 0 when they are not clearly one pair, -1 when the two stand around a name, so the opening one pairs with nothing later either. */
function pairSize(a, b, last) {
  if (a.mark !== b.mark) return 0;
  const size = a.size === b.size ? a.size : a.size === 3 || b.size === 3 ? Math.min(a.size, b.size) : 0;   // ***both***, **bold *it***
  const oneWord = last[' '] < a.end;
  if ((a.inWord || b.inWord) && !oneWord) return 0;                                     // x**n + y**n
  if (QUOTE.test(a.before) && last[a.before] >= a.end) return 0;                        // "**foo" "bar**"
  if (QUOTE.test(b.next) && last[b.next] >= a.end) return 0;                            // **Use "foo**"
  if (oneWord && size === 1 && a.size === 1 && last.name >= a.end) return -1;           // *foo_bar.js*, _foo_bar_
  if (oneWord && size === 1 && a.mark === '*' && QUOTE.test(a.before) && a.before === b.next) return -1;   // "*foo*"
  if (a.mark === '_' && size === 2 && (oneWord || last.name >= a.end)) return oneWord ? -1 : 0;   // __init__, __init__.py and src/__tests__
  return size;
}

/** The lines of one block (BLOCK) without their marks (single: unmark). A pair may run over a line end; the lines stay as many as they were. */
const plainLines = (block, single = true) => unmark(block
  .replace(HEADING, (_m, lead, title) => lead + title.replace(/(?<=[ \t])#+[ \t]*$/, '')).replace(LINE_MARKS, '')
  .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).join(' \n '), single).split('\n');   // a space on both sides: unmark sees a line end as one

/** About `max` chars from the end of a reply (where the question or the result is), cut on a word. Its marks go; foo_bar.js, #12 and a > b stay. */
export function excerpt(text, max = 200) {
  const t = String(text ?? '').replace(/```[\s\S]*?```/g, ' [code] ').split(BLOCK).flatMap((block) => plainLines(block)).join(' ').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const tail = t.slice(-max);
  const sp = tail.indexOf(' ');
  return '…' + (sp > 0 && sp < 40 ? tail.slice(sp + 1) : tail);
}

/** Does the reply end by asking something? (last meaningful line ends with "?") */
export function endsWithQuestion(text) {
  const lines = String(text ?? '').replace(/```[\s\S]*?```/g, '').split('\n').map((l) => l.replace(/[*_`>#\s]+$/g, '').replace(/^[#>*\-\s]+/, '').trim()).filter(Boolean);
  const last = lines.at(-1) ?? '';
  return /\?\s*\)?$/.test(last);
}

/**
 * A reply's meaningful lines, code blocks out: { bare, shown }. bare has every mark off, as endsWithQuestion reads it: it
 * only says what a line is. shown is what the owner reads, so its paths and numbers stay as written: only ** and __ pairs
 * and backticks go, because a lone * or _ in a question is a glob or a name as often as it is italics.
 */
const replyLines = (text) => String(text ?? '').replace(/```[\s\S]*?```/g, '').split(BLOCK).flatMap((block) => {
  const shown = plainLines(block, false);
  return block.split('\n').map((l, i) => ({ bare: l.replace(/[*_`>#\s]+$/g, '').replace(/^[#>*\-\s]+/, '').replace(/\*\*|__/g, '').trim(), shown: shown[i].replace(/^\s*(?:-\s+)*/, '').trim() }));
}).filter((l) => l.bare);
const unnumbered = (l) => l && { bare: l.bare.replace(/^\d+[.)]\s+/, ''), shown: l.shown.replace(/^\d+[.)]\s+/, '') };
const NOTHING = /^(?:none|nothing(?: yet| right now)?|no|n\/a|nope|not now|-+|—)[\s.!]*(?:[(—–-].*)?$/i;   // the whole rest says nothing is asked
const clipLine = (s, max = 300) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

/**
 * Whether the end of a reply hands the owner something to decide, and the line that asks it: { line, why } or null.
 * Two signals only, in the last 8 lines: the last line is a question (endsWithQuestion), or a line hands over
 * explicitly: it opens with "Decision(s) for you", "Question(s) for you", "Needs you" or "Waiting on you" (or the
 * owner's name in place of "you"), or asks for a go: "say go", "reply yes", "your call", "need your OK". A heading
 * followed by none ("Needs you: none") hands over nothing; "you said go" is a report, not an ask.
 */
export function ownerAsk(text, { owner } = {}) {
  const tail = replyLines(text).slice(-8);
  if (!tail.length) return null;
  const last = tail.at(-1);
  if (/\?\s*\)?$/.test(last.bare)) return { line: clipLine(last.shown), why: 'question' };
  const who = `you${owner && /^[\w .'-]{1,40}$/.test(owner) && !/^(the owner|owner|you)$/i.test(owner) ? `|${owner.replace(/[.'-]/g, '\\$&')}` : ''}`;
  const handoff = new RegExp(`^(?:(?:decisions?|questions?|asks?)\\s+for|needs?|waiting\\s+on|blocked\\s+on)\\s+(?:${who})\\b[\\s:.,—–-]*`, 'i');
  // A go is asked for in the imperative, at the start of a line or a clause ("Say go.", "If it looks right, reply yes"):
  // "the user could say yes to it" is prose about saying yes.
  const go = new RegExp(`(?:^|[.!?:;,(]\\s*|[—–-]\\s*)(?:just\\s+|please\\s+)?(?:say|reply(?:\\s+with)?|answer|type)\\s+["“'\`]*(?:go|yes|ok|okay|approve)\\b|^your\\s+call\\b|\\b(?:it'?s|that'?s)\\s+your\\s+call\\b|\\bneed(?:s)?\\s+your\\s+(?:go(?:-ahead)?|ok|okay|approval|decision|sign-?off|answer|input)\\b|\\bwaiting\\s+(?:on|for)\\s+your\\s+(?:go(?:-ahead)?|ok|okay|approval|decision|sign-?off|answer)\\b`, 'i');
  for (let i = tail.length - 1; i >= 0; i--) {
    const l = tail[i].bare;
    const h = l.match(handoff);
    if (h) {
      const rest = l.slice(h[0].length).trim();
      if (rest && NOTHING.test(rest)) continue;
      // A heading with the ask under it: the next line is what is asked.
      if (!rest) { const next = unnumbered(tail[i + 1]); if (next?.bare && !NOTHING.test(next.bare)) return { line: clipLine(next.shown), why: 'handoff' }; continue; }
      // A heading that introduces a list ("Decisions for you (in NEEDS.md):"): its first item goes with it.
      const next = unnumbered(tail[i + 1]);
      return { line: clipLine(/:\s*$/.test(l) && next?.bare && !NOTHING.test(next.bare) ? `${tail[i].shown} ${next.shown}` : tail[i].shown), why: 'handoff' };
    }
    if (go.test(l)) {
      // "Say go." on its own: the question it answers is the line before it.
      const prev = tail[i - 1];
      return { line: clipLine(l.length < 40 && prev && /\?\s*\)?$/.test(prev.bare) ? `${prev.shown} ${tail[i].shown}` : tail[i].shown), why: 'go' };
    }
  }
  return null;
}

/**
 * ctx: { screenState, dialog: {question, options}, held, heldFrom, text, pendingAsk: {question, options} }.
 * Returns { kind, label, text, options }.
 */
export function classifyAsk(ctx = {}) {
  if (ctx.held) return { kind: 'decision', label: ASK_LABELS.decision, text: `Held message from another session${ctx.heldFrom ? ` (${ctx.heldFrom})` : ''}: deliver or drop it`, options: ctx.dialog?.options ?? [] };
  if (ctx.screenState === 'dialog') return { kind: 'decision', label: ASK_LABELS.decision, text: ctx.dialog?.question ?? 'a dialog is open', options: ctx.dialog?.options ?? [] };
  if (ctx.pendingAsk?.question || ctx.pendingAsk?.options?.length) return { kind: 'question', label: ASK_LABELS.question, text: ctx.pendingAsk.question ?? excerpt(ctx.text), options: ctx.pendingAsk.options ?? [] };
  if (ctx.text && endsWithQuestion(ctx.text)) return { kind: 'question', label: ASK_LABELS.question, text: excerpt(ctx.text), options: [] };
  return { kind: 'finished', label: ASK_LABELS.finished, text: ctx.text ? excerpt(ctx.text) : '', options: [] };
}
