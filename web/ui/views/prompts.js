// Prompts › Mine and Prompts › All: prompts from Claude Code, Codex and OpenClaw across the fleet, verbatim
// (secrets redacted at collection), newest first (docs/specs/2026-11-21-cohesion-overhaul.md, "Prompts: the spool").
// prompts.list on the front daemon fans out to every host; the search box is its `q` (every word must match, asked of
// the daemons, debounced), the filters its host, engine, label and `who` — the same six chips everywhere (Mine,
// Manager, Agents, Programs, Not mine, All; prompts-model.js FILTERS). Mine is what a person actually typed (into a
// session, tmux, Drover, or the fleet manager); Manager narrows to the fleet manager; Agents is peer/agent turns
// between agents; Programs is a headless launch or sdk run; Not mine is everything mine isn't; All drops the filter.
// Scrolling to the end pages with `before`. A click shows the whole prompt beside the list as plain text (never
// Markdown), with copy, open its session (when it is on the board), launch with it (Fleet › Launch, prefilled), and a
// Mine/Not mine toggle (prompts.mark — fixes a false positive or negative, stored fleet-wide, `marked` once a person
// decided it). New turns and writes refresh the top, at most every few seconds. The status line is prompts.status
// (records, newest, each sink's last sync or error); Sync now is prompts.sync. Pure half: prompts-model.js.
import { h, clear, engine, fmtTime, fmtAgo, empty, loading, debounce, copyBtn, btn, seg, kv, shortPath, plural } from '../dom.js';
import { listArgs, markArgs, mergePrompts, promptHost, stripForPrompt, statusLine, firstLine, coverageNote, FILTERS, FILTER_LABEL, PAGE } from '../prompts-model.js';
import { promptIdentity } from '../identity.js';
import { ageWords } from '../freshness.js';

const LIVE_MS = 4000;
const LIST_TIMEOUT_MS = 20_000;   // prompts.list asks every host with its own short deadline; the page never waits longer than this
const unknownOp = (e) => /unknown op/i.test(e?.message ?? '');
const VIA_LABEL = { typed: 'typed', queued: 'queued', drover: 'via Drover', manager: 'to the manager', headless: 'launch', sdk: 'a program', peer: 'from an agent', agent: 'from an agent' };
const SCOPE_DESC = {
  mine: 'what you typed — into a session, tmux, Drover, or the fleet manager',
  manager: 'what you sent the fleet manager',
  agents: 'turns agents sent each other',
  programs: 'prompts a program sent (a headless launch, claude -p, codex exec)',
  'not-mine': "everything that isn't yours",
  all: 'everything, filters off',
};

function promptsView({ id, label, scope }) {
  return {
    id, label, scope,
    mount(root, ctx, params) {
      let alive = true; let list = []; let done = false; let busy = false; let sel = null; let supported = true; let seq = 0; let goodAt = 0; let staleTimer = null;
      const F = { q: params[0] ?? '', host: '', engine: '', label: '', scope };
      const statusEl = h('span', { class: 'muted small prompts-status' });
      const syncBtn = btn('Sync now', () => sync(), { cls: 'sm', title: 'Scan transcripts now, then push every sink (prompts.sync)' });
      const descEl = h('span', { class: 'muted small' }, SCOPE_DESC[F.scope]);
      root.append(h('div', { class: 'view-head' }, h('h1', null, 'Prompts'), descEl, h('span', { class: 'spacer' }), statusEl, syncBtn));

      const scopeSeg = seg(FILTERS.map((f) => [f, FILTER_LABEL[f]]), F.scope, (v) => { F.scope = v; descEl.textContent = SCOPE_DESC[v]; reload(); });
      const qIn = h('input', { type: 'search', class: 'search-q', placeholder: 'Search every prompt on every machine (all words must match)', 'aria-label': 'Search prompts', value: F.q, autocomplete: 'off', spellcheck: 'false' });
      const sel_ = (name, opts) => h('select', { 'aria-label': name, onchange: (e) => { F[name] = e.target.value; reload(); } }, ...opts.map(([v, l]) => h('option', { value: v }, l)));
      const hostSel = sel_('host', [['', 'every host']]);
      const engSel = sel_('engine', [['', 'every engine'], ['claude', 'Claude Code'], ['codex', 'Codex'], ['openclaw', 'OpenClaw']]);
      const labelSel = sel_('label', [['', 'every label']]);
      qIn.addEventListener('input', debounce(() => { F.q = qIn.value; reload(); }, 300));
      qIn.addEventListener('keydown', (e) => { if (e.key === 'Escape') { qIn.blur(); } });
      root.append(h('div', { class: 'toolbar prompts-bar' }, scopeSeg, qIn, hostSel, engSel, labelSel));
      const notice = h('div', { class: 'notice', hidden: true });
      const listEl = h('div', { class: 'prompt-list', role: 'listbox', 'aria-label': 'Prompts' });
      const sentinel = h('div', { class: 'prompt-more muted small' });
      const detail = h('aside', { class: 'prompt-detail', 'aria-label': 'Prompt' });
      const split = h('div', { class: 'prompts-split' }, h('div', { class: 'prompt-col' }, listEl, sentinel), detail);
      root.append(notice, split);
      listEl.append(loading('Reading prompts'));
      drawDetail();

      function fillHosts() {
        const want = ['', ...ctx.hosts().map((x) => x.name)];
        if (hostSel.options.length === want.length) return;
        clear(hostSel); for (const v of want) hostSel.append(h('option', { value: v, selected: v === F.host ? true : null }, v === 'local' ? ctx.state.frontHost ?? v : v || 'every host'));
      }
      function fillLabels() {
        const seen = [...new Set(list.map((p) => p.label).filter(Boolean))].sort();
        const have = [...labelSel.options].map((o) => o.value);
        for (const l of seen) if (!have.includes(l)) labelSel.append(h('option', { value: l }, l));
      }

      // ------------------------------------------------------------ the list
      /** A small marker: a person's mark (any filter), else — only in All, where mine fades into the crowd — not mine. */
      function markEl(p) {
        if (p.marked) return h('span', { class: 'prompt-mark marked', title: 'marked by a person' }, '●');
        if (F.scope === 'all' && p.mine === false) return h('span', { class: 'prompt-mark not-mine', title: 'not yours' }, '○');
        return null;
      }
      function row(p) {
        const idn = promptIdentity(p, { frontHost: ctx.state.frontHost, strip: stripOf(p) });
        const el = h('div', { class: 'prompt-row', role: 'option', tabindex: 0, 'data-id': p.id, 'aria-selected': p.id === sel ? 'true' : 'false', 'data-peek': String(p.text ?? '').slice(0, 900), onclick: () => choose(p.id), onkeydown: (e) => { if (e.key === 'Enter') choose(p.id); } },
          h('div', { class: 'prompt-meta' }, markEl(p), h('time', { datetime: p.ts, title: new Date(p.ts).toLocaleString() }, fmtTime(p.ts)), engine(p.engine),
            // The session's own identity (identity.js): the title it shows on the board, then folder · host.
            h('span', { class: 'prompt-who trunc', title: idn.tooltip }, h('b', null, idn.primary), idn.secondary ? h('span', { class: 'muted' }, `  ${idn.secondary}`) : null),
            p.via && p.via !== 'typed' ? h('span', { class: `prompt-via via-${p.via}` }, VIA_LABEL[p.via] ?? p.via) : null),
          h('div', { class: 'prompt-text clamp2' }, p.text ?? ''));
        return el;
      }
      function paint() {
        if (!alive) return;
        clear(listEl);
        if (!supported) { listEl.append(empty('This daemon keeps no prompts yet', 'prompts.list comes with the prompts collector (drover prompts). Update the daemon, then the spool fills from every transcript on the machine.')); sentinel.textContent = ''; return; }
        if (!list.length) { listEl.append(empty(F.q || F.host || F.engine || F.label ? 'Nothing matches' : `No ${FILTER_LABEL[F.scope].toLowerCase()} prompts yet`, F.q ? 'Every word must appear in the prompt.' : 'They appear here as you type them into Claude Code, Codex or OpenClaw.')); sentinel.textContent = ''; return; }
        for (const p of list) listEl.append(row(p));
        sentinel.textContent = done ? `${plural(list.length, 'prompt')}, the oldest is ${fmtAgo(list.at(-1).ts, { short: false }).replace(/ ago$/, '')} old` : 'loading older prompts as you scroll';
      }
      async function fetchPage(before) {
        const r = await ctx.callQuiet('prompts.list', listArgs({ ...F, before }), { host: 'local', timeoutMs: LIST_TIMEOUT_MS });
        const page = r?.prompts ?? [];
        return { page, hasMore: typeof r?.more === 'boolean' ? r.more : page.length >= PAGE, down: (r?.perHost ?? []).filter((x) => x && x.ok === false), partial: Boolean(r?.partial), cache: ctx.cacheMeta?.('prompts.list', 'local') ?? null };
      }
      /**
       * What did not come with the rows (prompts-model.js coverageNote): hosts that did not answer in time, a failed
       * refresh while the last good list stays, or a cached answer being refreshed. Always with a Retry; never a spinner.
       */
      function paintCoverage(down, { error = null, cache = null, partial = false } = {}) {
        const note = coverageNote({ down, partial, error, cacheStale: Boolean(cache?.stale), cacheAgeMs: cache?.ageMs ?? cache?.age ?? 0, goodAgo: goodAt ? ageWords(Date.now() - goodAt) : null });
        notice.hidden = !note;
        clear(notice);
        if (note) notice.append(note, ' ', h('button', { class: 'btn sm', type: 'button', onclick: () => reload() }, 'Retry'));
        clearTimeout(staleTimer);
        // The daemon answered from its cache and is reading the hosts again: look once more shortly.
        if (note && cache?.stale && !error) staleTimer = setTimeout(() => { if (alive && !busy) refreshTop(); }, 3000);
      }
      // Re-observe after painting. A short page may leave the sentinel in view and never cross the threshold again.
      function watchMore() { io.unobserve(sentinel); if (!done && list.length) io.observe(sentinel); }
      async function reload() {
        const my = ++seq; busy = true;
        try {
          const { page, hasMore, down, cache, partial } = await fetchPage();
          if (!alive || my !== seq) return;
          supported = true; list = mergePrompts(page); done = !hasMore; goodAt = Date.now();
          paintCoverage(down, { cache, partial });
          if (sel && !list.some((p) => p.id === sel)) sel = null;
          fillLabels(); paint(); drawDetail(); watchMore();
        } catch (e) {
          if (!alive || my !== seq) return;
          if (unknownOp(e)) { supported = false; paint(); syncBtn.disabled = true; return; }
          // A refresh that fails keeps the last good list and says so; with nothing to show it is an error with a retry.
          if (list.length) { paintCoverage([], { error: e.message }); return; }
          clear(listEl); listEl.append(h('div', { class: 'empty' }, h('b', null, 'Could not read prompts'), e.message, ' ', h('button', { class: 'btn sm', type: 'button', onclick: () => { clear(listEl); listEl.append(loading('Reading prompts')); reload(); } }, 'Try again')));
        } finally { if (my === seq) busy = false; }
      }
      async function more() {
        if (busy || done || !list.length || !supported) return;
        busy = true; const my = seq;
        try {
          const { page, hasMore, down, cache } = await fetchPage(list.at(-1).id);
          if (!alive || my !== seq) return;
          paintCoverage(down, { cache });
          const before = list.length;
          const cursor = list.at(-1).id;
          list = mergePrompts(list, page); done = !hasMore || list.at(-1).id === cursor;
          for (const p of list.slice(before)) listEl.append(row(p));
          fillLabels();
          sentinel.textContent = done ? `${plural(list.length, 'prompt')}` : 'loading older prompts as you scroll';
          watchMore();
        } catch (e) { if (alive && my === seq) sentinel.textContent = `Could not read older prompts: ${e.message}`; }
        finally { if (my === seq) busy = false; }
      }
      /** New prompts at the top, the pages already read kept (a live refresh). */
      async function refreshTop() {
        if (busy || !supported) return;
        const my = seq;
        try {
          const { page, hasMore, down, cache, partial } = await fetchPage();
          if (!alive || my !== seq) return;
          goodAt = Date.now();
          paintCoverage(down, { cache, partial });
          const before = list[0]?.id;
          if (!list.length) done = !hasMore;
          list = mergePrompts(page, list);
          if (list[0]?.id !== before) { const y = root.scrollTop; paint(); root.scrollTop = y; watchMore(); }
        } catch (e) { if (alive && list.length) paintCoverage([], { error: e.message }); /* the next event tries again */ }
      }
      const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) more(); }, { root, rootMargin: '300px 0px' });

      // ------------------------------------------------------------ the detail panel
      function choose(pid) {
        sel = pid;
        for (const el of listEl.querySelectorAll('.prompt-row')) el.setAttribute('aria-selected', el.dataset.id === pid ? 'true' : 'false');
        split.classList.toggle('show-detail', Boolean(pid));
        drawDetail();
      }
      function stripOf(p) { return stripForPrompt(ctx.board(), p, ctx.state.frontHost); }
      function launchWith(p) { ctx.nav('fleet/launch', p.text ?? '', p.cwd || '~', promptHost(p, ctx.state.frontHost)); }
      function drawDetail() {
        clear(detail);
        const p = list.find((x) => x.id === sel);
        if (!p) { detail.append(h('div', { class: 'muted small prompt-hint' }, 'Pick a prompt to read it whole. Hover one for a preview; y copies the selected one, n launches an agent with it.')); return; }
        const s = stripOf(p);
        const pid = promptIdentity(p, { frontHost: ctx.state.frontHost, strip: s, window: true });
        const isMine = p.mine !== false;
        detail.append(
          h('div', { class: 'prompt-detail-head' },
            h('button', { class: 'btn sm quiet prompt-back', type: 'button', onclick: () => choose(null) }, '← List'),
            engine(p.engine), h('strong', { title: pid.tooltip }, pid.primary), pid.secondary ? h('span', { class: 'muted small' }, pid.secondary) : null, h('span', { class: 'spacer' }),
            copyBtn(p.text ?? '', 'Copy'),
            btn('Open session', () => { if (s) ctx.open({ kind: s.kind, id: s.id, host: s.host, engine: s.engine, name: s.name, tmux: s.tmux, sessionId: s.sessionId }); }, { cls: 'sm', disabled: !s, title: s ? `Open ${s.name} in the drawer` : 'That session is not on the board now' }),
            btn('Launch with this prompt', () => launchWith(p), { cls: 'sm', title: 'Fleet › Launch, with this prompt (and its folder) filled in' }),
            btn(isMine ? 'Mark not mine' : 'Mark mine', () => mark(p, !isMine), { cls: 'sm', title: 'prompts.mark — fixes a false positive or negative, stored fleet-wide' })),
          h('pre', { class: 'prompt-full', tabindex: 0, 'aria-label': 'The prompt, verbatim' }, p.text ?? ''),
          kv([['when', `${new Date(p.ts).toLocaleString()} (${fmtAgo(p.ts, { short: false })})`], ['host', p.host], ['engine', p.engine], ['folder', p.cwd ? h('code', null, shortPath(p.cwd, 80)) : null], ['label', p.label], ['came', VIA_LABEL[p.via] ?? p.via], ['mine', `${isMine ? 'yes' : 'no'}${p.marked ? ' (marked)' : ''}`], ['actor', p.actor], ['session', p.session ? h('code', null, p.session) : null], ['route', p.route ? (typeof p.route === 'string' ? p.route : JSON.stringify(p.route)) : null], ['id', h('code', null, p.id)]]));
      }
      /** prompts.mark, then reload (the toggled prompt may leave the current filter); the toast says exactly what happened. */
      async function mark(p, mine) {
        try {
          await ctx.call('prompts.mark', markArgs(p.id, mine), { host: 'local' });
          ctx.toast(mine ? 'marked mine' : 'marked not mine', 'ok');
          await reload();
        } catch { /* ctx.call already toasted the error */ }
      }

      // ------------------------------------------------------------ status and sync
      async function status() {
        try { const st = await ctx.callQuiet('prompts.status', {}, { host: 'local' }); if (alive) { statusEl.textContent = statusLine(st); statusEl.title = (st?.sinks ?? []).map((x) => `${x.name} (${x.type ?? 'sink'}): ${x.lastError ? `error: ${x.lastError}` : x.lastSync ? `synced ${new Date(x.lastSync).toLocaleString()}` : 'not synced yet'}`).join('\n') || 'No sinks: the local spool only'; } }
        catch (e) { if (alive) statusEl.textContent = unknownOp(e) ? '' : `status: ${e.message}`; }
      }
      async function sync() {
        syncBtn.disabled = true; syncBtn.firstChild.textContent = 'Syncing…';
        try {
          const r = await ctx.call('prompts.sync', {}, { host: 'local' });
          const bad = (r?.sinks ?? []).filter((x) => x.lastError || x.error);
          ctx.toast(`Scanned ${r?.scanned ?? 0}, added ${plural(r?.added ?? 0, 'prompt')}${bad.length ? `; ${bad.map((x) => `${x.name}: ${x.lastError ?? x.error}`).join(', ')}` : ''}`, bad.length ? 'error' : 'ok');
          await Promise.all([reload(), status()]);
        } catch { /* toasted */ }
        finally { if (alive) { syncBtn.disabled = false; syncBtn.firstChild.textContent = 'Sync now'; } }
      }

      fillHosts(); reload(); status();
      let liveAt = 0; let liveTimer = null;
      const statusTimer = setInterval(() => { if (!document.hidden) status(); }, 60_000);
      return {
        destroy() { alive = false; io.disconnect(); clearTimeout(liveTimer); clearTimeout(staleTimer); clearInterval(statusTimer); },
        search(v) { if (v === F.q) return; F.q = v; qIn.value = v; reload(); },
        params(p) { const q = p[0] ?? ''; if (q !== F.q) { F.q = q; qIn.value = q; reload(); } },
        probe() { fillHosts(); },
        sse(type, data) {
          if (type !== 'turn' && type !== 'mutation') return;
          if (type === 'turn' && data?.turn && data.turn.role !== 'user') return;   // only a new user turn adds a prompt
          // At most one refresh every few seconds, however many turns arrive.
          const wait = Math.max(0, liveAt + LIVE_MS - Date.now());
          if (liveTimer) return;
          liveTimer = setTimeout(() => { liveTimer = null; liveAt = Date.now(); refreshTop(); }, wait || 600);
        },
        key(e) {
          const rows = [...listEl.querySelectorAll('.prompt-row')]; if (!rows.length) return;
          const i = rows.findIndex((r) => r.dataset.id === sel);
          if (e.key === 'j' || e.key === 'k') { e.preventDefault(); const n = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + (e.key === 'j' ? 1 : -1)))]; choose(n.dataset.id); n.focus({ preventScroll: true }); n.scrollIntoView({ block: 'nearest' }); return; }
          const p = list.find((x) => x.id === sel); if (!p) return;
          if (e.key === 'y') { e.preventDefault(); navigator.clipboard?.writeText(p.text ?? '').then(() => ctx.toast(`Copied: ${firstLine(p.text, 60)}`, 'ok', 1800), () => ctx.toast('Could not copy', 'error')); }
          if (e.key === 'n') { e.preventDefault(); launchWith(p); }
        },
      };
    },
  };
}

export const promptsMine = promptsView({ id: 'prompts', label: 'Mine', scope: 'mine' });
export const promptsAll = promptsView({ id: 'prompts-all', label: 'All', scope: 'all' });
