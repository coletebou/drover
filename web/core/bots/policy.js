// What a remote bot gets back from the gateway (server/botgate.js, core/bots/tools.js). Grok Bot agents think on
// xAI's models inside Cursor-hosted VMs, so everything returned leaves the owner's machines for a third party. There
// is no content filter: a bot sees what the owner's agents see. The text that goes out is cleaned on the way, in one of
// two ways: outbound() for what a tool returns, labels and the text of a failed call included (cleanLabel, cleanError),
// and clean() for what is stored, sent to a routine or put to the owner. Both redact secrets (core/native.js
// redactSecrets), shorten this machine's own home to ~ and cut long text. outbound() also shortens the home paths of
// other machines and accounts where they can be told from other text: a bare /home/<name> in prose stays, since web
// routes read the same, and a longer route (/home/settings/profile) is shortened like a path. clean() leaves them all.
import { redactSecrets } from '../native.js';

const HOME = (process.env.HOME ?? '/nonexistent').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const HOME_RE = new RegExp(`${HOME}(?=/|\\b)`, 'g');
// The gateway's own home as a whole name: /home/dev-two is another account's, left to ANY_HOME.
const OWN_HOME = new RegExp(`${HOME}(?![\\w.-])`, 'g');

// Any account's home on any machine. /home/<word> is also how web routes read, so what counts is:
const NAME = String.raw`[\p{L}\p{N}_.@+-]*[\p{L}\p{N}_]`;
// - under a mount no route has (/var on ostree systems, a WSL drive, the Mac's data volume): always;
const MOUNTED = String.raw`(?:\/var|\/mnt\/[a-z]|\/System\/Volumes\/Data)\/(?:home|Users)\/${NAME}`;
// - /Users/<name>, with or without more after it, a second capitalized word only right before a slash (/Users/Robin Smith/x);
const MAC = String.raw`\/Users\/${NAME}(?:\\? \p{Lu}[\p{L}\p{N}_.'-]*(?=\/[^\s\/]))?`;
// - /home/<name>/ and more;
const LINUX = String.raw`\/home\/${NAME}(?=\/[^\s\/"'\x60)])`;
// - /home/<name> alone only where the text says it is a folder: cwd=, box-b:, file://, cd, "cwd": (not ?next=).
const ALONE = String.raw`(?<=[\w.-]:|file:\/\/|(?<![?&][\w.-]{0,40})=|\b(?:cd|ls|pushd|cwd|HOME|PWD)["']?\s?[:=]?\s?["'\x60]?)\/home\/${NAME}`;
// Never inside a URL or a relative path (example.com/home/page/2) nor after an HTTP method; but an escaped line break in
// serialized text, a one-letter flag or a colour code right in front does not hide one.
const ANY_HOME = new RegExp(String.raw`(?:(?<![\p{L}\p{N}_.~-])|(?<=\\[nrt]|(?:^|\s)-[A-Za-z]|\x1b\[[\d;]{0,16}m))(?<!\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s{1,4})(?:${MOUNTED}|${MAC}|${LINUX}|${ALONE})`, 'gu');
// A value that is a path and nothing else (a cwd, a repo): its leading home, whoever's.
const LEADING_HOME = /^(?:\/var|\/mnt\/[a-z]|\/System\/Volumes\/Data)?\/(?:home|Users)\/[^\/]+(?=\/|$)/;

/** The project names a path or a session's project field stands for: its repo directory, worktrees folded in. */
export function projectOf(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  // Home paths first: an agent running in a home folder itself is in project ~, not one named after the account.
  const parts = value.trim().replace(OWN_HOME, '~').replace(LEADING_HOME, '~').replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  // <repo>/.claude/worktrees/<slug> belongs to <repo>.
  const wt = parts.lastIndexOf('.claude');
  if (wt > 0 && parts[wt + 1] === 'worktrees') return parts[wt - 1];
  return parts.at(-1);
}

/** Does a project (name, cwd or worktree path) belong to repo? `Webapp-feat-x` and `Webapp/.claude/worktrees/x` belong to webapp. */
export function projectMatches(repo, value) {
  const name = projectOf(value)?.toLowerCase();
  const p = String(repo ?? '').toLowerCase();
  return Boolean(name && p) && (name === p || name.startsWith(`${p}-`) || name.startsWith(`${p}.`));
}

/**
 * A string without secrets: redacted, this machine's home as ~, cut to max characters. Another account's home stays, so
 * two of them stay apart: an approval request (approvals.js) is told from the next by its cleaned text.
 */
export function clean(value, max = 2000) {
  if (value === undefined || value === null) return value;
  const s = redactSecrets(String(value).replace(HOME_RE, '~'));
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * An id (a session id, a message ref) as a bot's own reads show ids: session and event UUIDs whole, so the bot can look
 * them up (clean() takes a UUID for a secret), while every other secret shape is still redacted; short.
 */
export function cleanId(value, max = 120) {
  if (value === undefined || value === null) return value;
  const s = redactSecrets(String(value).replace(HOME_RE, '~'), { hexSafe: true });
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * A string as a tool returns it: clean(), and every machine's home paths as ~. Those go after the redactor, which knows
 * an unprefixed token by the length of the run it stands in: a path shortened first would leave a short, visible one.
 * hexSafe: ids and word-like names stay, as cleanId() keeps them.
 */
export function outbound(value, max = 2000, { hexSafe = false } = {}) {
  if (value === undefined || value === null) return value;
  const s = redactSecrets(String(value).replace(OWN_HOME, '~'), { hexSafe }).replace(ANY_HOME, '~').replace(HOME_RE, '~');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** A label an agent chose for a record (a repo, which may be a checkout path; a tag), as a tool returns it. */
export function cleanLabel(value, max = 200) {
  const s = outbound(value, max, { hexSafe: true });
  // Without blanks it may be a path and nothing else; with them it is a sentence, whose words stay.
  return typeof s === 'string' && !/\s/.test(s) ? s.replace(LEADING_HOME, '~') : s;
}
/** The labels of a list field (tags), each cleaned; a missing one is an empty list. */
export const cleanLabels = (value) => [value ?? []].flat().filter((x) => typeof x === 'string').map((x) => cleanLabel(x));

/** What a failed call says to a bot: an adapter's error may name paths, a command's output or a key. Cleaned, a new error. */
export const cleanError = (e) => new Error(outbound(e instanceof Error ? e.message : String(e), 2000, { hexSafe: true }));

/** Search hits as a bot sees them: what it needs to read a hit and follow it up, cleaned. */
export function sanitizeSearchHits(hits = []) {
  return hits.map((h) => ({
    score: h.score ?? null, kind: h.kind ?? null, title: outbound(h.title, 200), project: projectOf(h.project ?? h.repo ?? h.cwd ?? null) ?? null,
    role: h.role ?? null, ts: h.ts ?? null, snippet: outbound(h.snippet, 600), host: h.host ?? null,
    ...(h.sessionId ? { sessionId: h.sessionId } : {}), ...(h.kind === 'reflection' && h.id ? { id: h.id, status: h.status ?? null } : {}),
  }));
}

/** Features from the folded truth file, cleaned. */
export function sanitizeFeatures(features = []) {
  return features.map((f) => ({
    fid: f.fid, state: f.state, title: outbound(f.title, 300), repo: cleanLabel(f.repo) ?? null, notes: outbound(f.notes, 2000), links: (f.links ?? []).map((l) => outbound(l, 300)), created: f.created ?? null, updated: f.updated ?? null,
    ...(f.untrusted ? { untrusted: true, untrustedBy: f.untrustedBy ?? [] } : {}),
  }));
}

/** One session as a bot sees it on the board: host, engine and status, its name and project, its last line. */
export function sanitizeSession(s, { host } = {}) {
  return {
    host: host ?? s.host ?? null, engine: s.engine ?? null, status: s.status ?? null, live: Boolean(s.live),
    id: s.id ?? null, name: outbound(s.name ?? null, 120), project: projectOf(s.cwd ?? s.project ?? null),
    ...(s.headline ? { headline: outbound(s.headline, 200) } : {}), ...(s.summary ? { summary: outbound(s.summary, 500) } : {}),
  };
}
