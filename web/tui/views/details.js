// The details panel (herder's tui-design.md §2.1, OpenCode's sidebar): what is known about one session, in sections
// that fold (a click on a heading, or Enter on it): the session (host, folder, branch, engine, model, tmux window, pid),
// its activity (the state as a glyph and a word, where Drover learned it: hook, registry, screen; since when; the tool
// in flight; background jobs), the request it waits on, and the command that resumes it. Drawn on the right from 120
// columns, as an overlay under (ctrl+x d), and as the session's info tab. Pure; tests in test/tui-frame.test.js.
import { stateOf, glyphOf, STATE_WORDS, elapsed, activityText } from '../../ui/activity-model.js';
import { stateStyle } from '../style.js';
import { identityOf } from '../cohesion.js';
import { tilde } from '../ui.js';
import { truncate, oneLine, wrap, strWidth } from '../width.js';

const msOf = (v) => (v == null ? NaN : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v));
const winOf = (t) => { const m = String(t ?? '').match(/^(.+?):(@\d+)/); return m ? `${m[1]}:${m[2]}` : (t || null); };

/** The command that resumes a session in a terminal, or null. */
export function resumeCommand({ engine, sessionId, threadId, cwd }) {
  const id = threadId ?? sessionId;
  const cmd = engine === 'codex' && id ? `codex resume ${id}` : engine === 'hermes' && id ? `hermes --tui --resume ${id}` : engine === 'antigravity' && id ? `agy --conversation=${id}` : id && (engine === 'claude' || !engine) ? `claude --resume ${id}` : null;
  return cmd ? `${cwd ? `cd ${tilde(cwd)} && ` : ''}${cmd}` : null;
}

/** The facts the panel shows, from a strip, a sessions.get row and a tmux window (any may be missing). */
export function detailsOf({ strip = null, session = null, window = null, frontHost = null } = {}) {
  const s = session ?? {}; const st = strip ?? {}; const w = window ?? {};
  // The strip's activity is the live one (the stream patches it); a sessions.get row is as old as the session view.
  const row = { ...st, ...s, activity: st.activity ?? s.activity ?? null, host: st.host ?? s.host ?? 'local' };
  const id = identityOf(row, { frontHost });
  const engine = s.engine ?? st.engine ?? w.agent?.engine ?? null;
  const sessionId = s.sessionId ?? st.sessionId ?? (st.kind === 'window' ? null : st.id) ?? null;
  const cwd = s.cwd ?? st.cwd ?? w.cwd ?? null;
  return {
    title: id.title || oneLine(st.name ?? s.name ?? ''), host: id.host || frontHost || 'local', folder: cwd ? tilde(cwd) : null,
    branch: s.gitBranch ?? s.branch ?? st.branch ?? null, engine, model: s.model ?? st.model ?? row.activity?.model ?? null,
    tmux: winOf(s.tmux ?? st.tmux ?? w.target), pane: (String(s.tmux ?? st.tmux ?? '').match(/%\d+$/) ?? [null])[0], pid: s.pid ?? w.panePid ?? null,
    sessionId, state: stateOf(row), activity: row.activity, resume: resumeCommand({ engine, sessionId, threadId: s.threadId, cwd }),
    status: s.status ?? st.status ?? w.agent?.status ?? null, statusStale: s.statusStale ?? st.statusStale ?? false, statusReconciled: s.statusReconciled ?? st.statusReconciled ?? null, version: s.version ?? null, row,
  };
}

/** The sections: [{ id, title, rows: [[key, value, style?]] }]. */
export function detailSections(d, { now = Date.now(), shownState = null } = {}) {
  const a = d.activity ?? {};
  const state = shownState ?? d.state;
  const since = msOf(a.since);
  const sec = [];
  sec.push({ id: 'session', title: 'Session', rows: [['host', d.host], ['folder', d.folder], ['branch', d.branch], ['engine', d.engine], ['model', d.model], ['tmux', d.tmux ? `${d.tmux}${d.pane ? ` ${d.pane}` : ''}` : null], ['pid', d.pid], ['id', d.sessionId], ['version', d.version]] });
  const act = [['state', `${STATE_WORDS[state] ?? state}${d.statusStale ? ' (stale)' : ''}`, stateStyle(state)], ['source', a.source ?? (d.activity ? null : 'lanes (older daemon)')], ['since', Number.isFinite(since) ? `${elapsed(now - since)} ago` : null]];
  // The engine's own status where it is explained: not current (stale), or corrected by the daemon (reconciled).
  if (d.status) act.push(['status', d.statusStale ? `${d.status} (stale: nothing moved for a long while and the screen could not confirm it)` : d.status, d.statusStale ? 'wait' : null]);
  if (d.statusReconciled) act.push(['reconciled', `${d.statusReconciled.from ?? 'busy'} → idle: ${d.statusReconciled.why ?? ''}`]);
  if (a.tool) act.push(['tool', `${a.tool.name}${a.tool.summary ? ` ${a.tool.summary}` : ''}`]);
  if (a.turn?.prompt) act.push(['turn', a.turn.prompt]);
  if (a.background) act.push(['background', `${a.background} ${a.background === 1 ? 'job' : 'jobs'}`]);
  if (a.error) act.push(['error', a.error.text ?? a.error.kind, 'err']);
  if (a.hooks) act.push(['hooks', 'reports through Drover\'s hook']);
  const doing = activityText(d.row, now, { width: 200 });
  if (doing && !a.tool) act.push(['now', doing]);
  sec.push({ id: 'activity', title: 'Activity', rows: act });
  const r = a.request;
  if (r) sec.push({ id: 'request', title: r.kind === 'question' ? 'Question' : 'Request', rows: [['asks', r.title ?? r.tool], ['what', r.summary ?? r.questions?.[0]?.question], ['via', r.via], ['answer', r.answer]] });
  if (d.resume) sec.push({ id: 'resume', title: 'Resume', rows: [['', d.resume, 'code']] });
  return sec.map((x) => ({ ...x, rows: x.rows.filter(([, v]) => v !== null && v !== undefined && v !== '') }));
}

/**
 * Rows for the panel at a width: a title, then each section (folded ones show their heading only). -> { rows, hits:
 * [{ y, section }] } (a click on a heading folds it).
 */
export function detailsRows(d, width, { folded = new Set(), now = Date.now(), ascii = false, shownState = null, empty = null } = {}) {
  const W = Math.max(12, width);
  const rows = []; const hits = [];
  if (!d) {
    rows.push([[' details', 'bold']], []);
    for (const l of wrap(empty ?? 'Nothing picked: j/k in the sidebar (Tab gets there), or a click on an agent.', W - 2)) rows.push([[` ${l}`, 'dim']]);
    return { rows, hits };
  }
  const state = shownState ?? d.state;
  rows.push([[' ', null], [glyphOf(state, { ascii }), stateStyle(state)], [' ', null], [truncate(d.title, W - 4), 'bold']]);
  rows.push([[` ${truncate([d.folder?.split('/').pop(), d.host].filter(Boolean).join(' · '), W - 2)}`, 'dim']]);
  for (const s of detailSections(d, { now, shownState })) {
    rows.push([]);
    const f = folded.has(s.id);
    hits.push({ y: rows.length, section: s.id });
    rows.push([[` ${f ? (ascii ? '>' : '▶') : (ascii ? 'v' : '▼')} `, 'dim'], [s.title, 'head']]);
    if (f) continue;
    const kw = Math.min(11, Math.max(4, ...s.rows.map(([k]) => strWidth(k))) + 1);
    for (const [k, v, st] of s.rows) {
      const text = oneLine(String(v));
      if (!k) { for (const l of wrap(text, W - 3)) rows.push([['   ', null], [l, st ?? null]]); continue; }
      const parts = wrap(text, Math.max(6, W - kw - 3));
      parts.forEach((p, i) => rows.push([['   ', null], [i ? ' '.repeat(kw) : k.padEnd(kw), 'dim'], [p, st ?? null]]));
    }
  }
  return { rows, hits };
}
