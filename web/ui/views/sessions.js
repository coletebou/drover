// Agents › List: sessions on the selected host: live Claude and Codex, headless agents, then recent transcripts.
// One table, filters, the drawer for details. The survey (survey-item rows in the truth file) folds in below as a
// panel the Survey button shows (#/agents/list/survey, where the old #/survey lands). The selected agent
// (ctx.selected(), shared with Lanes, Windows, Wall and Space) is marked when it is a session on this host. A row's
// state is the agent's one state (agents.js), from the board's strip when it has one: the word Lanes shows for it.
import { h, clear, engine, statusNote, ago, chip, seg, matchQ, empty, loading, shortPath, toMs, plural, stateMark } from '../dom.js';
import { agentState } from '../agent-view.js';
import survey from './survey.js';

const SURVEY_KEY = 'drover.list.survey';

function nameOf(s) { if (s.name) return s.name; if (s.preview) return String(s.preview).slice(0, 80); if (s.slug) return s.slug.replace(/^-/, '').split('-').filter(Boolean).slice(-2).join('/'); return String(s.id).slice(0, 8); }
function updatedOf(s) { return s.statusUpdatedAt ?? s.updatedAt ?? s.mtime ?? s.startedAt ?? s.createdAt ?? null; }

export default {
  id: 'sessions', label: 'List', key: 's', topics: ['snapshot'],
  mount(root, ctx, params) {
    const surveyWanted = params[0] === 'survey';
    let sessions = []; let q = ''; let alive = true; let selectedId = surveyWanted ? null : params[0] ?? null; let seq = 0;
    // The shared selection, when it is a session on this host (and no session was asked for by the address).
    if (!selectedId) { const st = ctx.board().find((x) => x.key === ctx.selected()); if (st && (st.host ?? 'local') === ctx.host()) selectedId = st.sessionId ?? st.id; }
    const filt = { scope: 'live', engine: '' };
    const meta = h('span', { class: 'muted small' });
    const surveyBtn = h('button', { class: 'btn sm quiet', type: 'button', 'aria-pressed': 'false', title: 'The imported state survey of every agent (survey-item events), below the list', onclick: () => showSurvey(surveyBtn.getAttribute('aria-pressed') !== 'true', true) }, 'Survey');
    const head = h('div', { class: 'view-head' }, h('h1', null, 'Sessions'), meta, h('span', { class: 'spacer' }), surveyBtn, h('button', { class: 'btn sm', type: 'button', onclick: () => load() }, 'Refresh'));
    const bar = h('div', { class: 'toolbar' });
    const notice = h('div', { class: 'notice', hidden: true });
    const wrap = h('div');
    const surveyEl = h('section', { class: 'survey-panel', hidden: true, 'aria-label': 'Survey' });
    root.append(head, bar, notice, wrap, surveyEl);
    let surveyCtrl = null;
    function showSurvey(on, scroll = false) {
      surveyBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      localStorage.setItem(SURVEY_KEY, on ? '1' : '0');
      surveyEl.hidden = !on;
      if (on && !surveyCtrl) { surveyCtrl = survey.mount(surveyEl, ctx, []) ?? {}; if (q) surveyCtrl.search?.(q); }
      if (!on && surveyCtrl) { surveyCtrl.destroy?.(); surveyCtrl = null; clear(surveyEl); }
      if (on && scroll) requestAnimationFrame(() => surveyEl.scrollIntoView({ block: 'start' }));
    }
    showSurvey(surveyWanted || localStorage.getItem(SURVEY_KEY) === '1', surveyWanted);

    function drawBar() {
      clear(bar);
      bar.append(seg([['live', 'Live'], ['all', 'All, incl. recent transcripts']], filt.scope, (v) => {
        if (v === filt.scope) return;
        filt.scope = v; seq++; render();
        if (v === 'all') load();
      }));
      bar.append(h('span', { class: 'chips' }, ...['claude', 'codex', 'hermes', 'antigravity', 'headless', 'openclaw', 'grok'].map((e) => chip(e, filt.engine === e, () => { filt.engine = filt.engine === e ? '' : e; render(); }))));
    }
    function visible() {
      return sessions
        .filter((s) => (filt.scope === 'all' || s.live) && (!filt.engine || (s.kind === 'headless' ? 'headless' : s.engine) === filt.engine) && matchQ(s, q))
        .sort((a, b) => (Number(Boolean(b.live)) - Number(Boolean(a.live))) || (Number(b.status === 'busy') - Number(a.status === 'busy')) || (toMs(updatedOf(b)) - toMs(updatedOf(a))));
    }
    function render() {
      if (!alive) return;
      drawBar();
      const vis = visible();
      meta.textContent = `${vis.length} of ${plural(sessions.length, 'session')} on ${ctx.host() === 'local' ? 'this machine' : ctx.host()}`;
      ctx.setCount('sessions', sessions.filter((s) => s.live).length || null);
      clear(wrap);
      if (!vis.length) { wrap.append(empty(sessions.length ? 'Nothing matches' : 'No sessions on this host', sessions.length ? 'Loosen the filters or the search.' : 'Start one from Launch.')); return; }
      const tb = h('tbody');
      for (const s of vis) {
        const eng = s.kind === 'headless' ? 'headless' : s.engine;
        const open = () => { selectedId = s.id; render(); ctx.open({ kind: 'session', id: s.id, host: ctx.host(), engine: eng, name: s.name, tmux: s.tmux }); };
        const strip = s.live ? ctx.stripFor({ kind: 'session', id: s.id, host: ctx.host() }) : null;
        const last = strip?.tail?.filter(Boolean).at(-1);
        tb.append(h('tr', { tabindex: 0, 'data-id': s.id, 'aria-selected': s.id === selectedId || (selectedId && s.sessionId === selectedId) ? 'true' : 'false', 'data-peek': [nameOf(s), last ?? (s.cwd ? shortPath(s.cwd, 80) : null)].filter(Boolean).join(': '), onclick: open, onkeydown: (e) => { if (e.key === 'Enter') open(); } },
          h('td', null, engine(eng)),
          h('td', null, h('span', { title: s.id }, nameOf(s)), s.model ? h('span', { class: 'muted small' }, '  ', s.model) : null),
          h('td', null, stateMark(agentState(s, { strip }), { note: s.live ? statusNote(s) : h('span', { class: 'faint' }, s.status === 'transcript' || s.status === 'rollout' ? ' (on disk)' : s.status ? ` (${s.status})` : ''), why: strip?.stateWhy ?? null, source: strip?.stateSource ?? null, pulse: true })),
          h('td', { class: 'opt path', title: s.cwd ?? '' }, shortPath(s.cwd)),
          h('td', { class: 'opt target' }, s.tmux ?? ''),
          h('td', { class: 'num opt' }, updatedOf(s) ? ago(updatedOf(s)) : '')));
      }
      wrap.append(h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Name'), h('th', null, 'State'), h('th', { class: 'opt' }, 'Directory'), h('th', { class: 'opt' }, 'tmux'), h('th', { class: 'num opt' }, 'Updated'))), tb));
    }
    async function load(quiet = false) {
      const mine = ++seq;
      if (!quiet && !sessions.length) { clear(wrap); wrap.append(loading('Listing sessions')); }
      try {
        await ctx.swr('sessions.list', { includeRecent: filt.scope === 'all' }, (r) => {
          if (!alive || mine !== seq) return;
          sessions = r?.sessions ?? [];
          notice.hidden = !r?.codexError; notice.textContent = r?.codexError ? `Codex threads unavailable: ${r.codexError}` : '';
          render();
        });
      } catch (e) { if (alive && mine === seq && !quiet && !sessions.length) { clear(wrap); wrap.append(h('div', { class: 'empty' }, h('b', null, 'Could not list sessions'), e.message, ' ', h('button', { class: 'btn sm', type: 'button', onclick: () => load() }, 'Try again'))); } }
    }
    load();
    // A session named in the address opens; one carried in as the shared selection is only marked.
    if (selectedId && params[0] && !surveyWanted) ctx.open({ kind: 'session', id: selectedId, host: ctx.host() });
    const timer = setInterval(() => load(true), 30_000);
    return {
      destroy() { alive = false; clearInterval(timer); surveyCtrl?.destroy?.(); },
      search(v) { q = v; render(); surveyCtrl?.search?.(v); },
      params(p) {
        if (p[0] === 'survey') { showSurvey(true, true); return; }
        if (p[0] && p[0] !== selectedId) { selectedId = p[0]; render(); ctx.open({ kind: 'session', id: selectedId, host: ctx.host() }); }
      },
      sse(type, data) {
        try { surveyCtrl?.sse?.(type, data); } catch (e) { console.error('survey sse failed', e); }
        if (type !== 'snapshot' || ctx.host() !== 'local' || !data?.sessions) return;
        const byId = new Map(data.sessions.map((s) => [s.id, s]));
        let changed = false;
        for (const s of sessions) {
          const n = byId.get(s.id); if (!n) continue;
          if (n.status === s.status && n.statusStale === s.statusStale && n.statusReconciled?.from === s.statusReconciled?.from && n.statusReconciled?.why === s.statusReconciled?.why) continue;
          Object.assign(s, { status: n.status, statusUpdatedAt: n.statusUpdatedAt ?? s.statusUpdatedAt, statusStale: n.statusStale, statusReconciled: n.statusReconciled });
          changed = true;
        }
        if (changed) render();
      },
      key(e) {
        const rows = [...wrap.querySelectorAll('tr[tabindex]')]; if (!rows.length) return;
        const idx = rows.findIndex((r) => r.getAttribute('aria-selected') === 'true');
        if (e.key === 'j' || e.key === 'k') {
          e.preventDefault();
          const n = rows[Math.max(0, Math.min(rows.length - 1, idx + (e.key === 'j' ? 1 : -1)))];
          selectedId = n.dataset.id;
          rows[idx]?.setAttribute('aria-selected', 'false'); n.setAttribute('aria-selected', 'true');
          n.focus({ preventScroll: true }); n.scrollIntoView({ block: 'nearest' });
        }
        if (e.key === 'Enter' && idx >= 0 && e.target.tagName !== 'TR') { e.preventDefault(); rows[idx].click(); }
      },
    };
  },
};
