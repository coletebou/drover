// The side panel's Prompts section: recent prompts from prompts.list (every machine, newest first), a who select
// (Mine, the daemon's default, Manager, Agents, Programs, Not mine, All), a search box (every word must match,
// asked of the daemon, debounced), Copy and a mine/not-mine toggle (prompts.mark, fleet-wide) on each prompt, a
// click to read one whole, Open for a prompt whose session is on the board, and a link to Prompts › Mine in the
// web UI. Text goes in through textContent only (ui/dom.js). The pure half is lib/prompts.js.
//
// Honest about slow and partial reads (native/CONTRACT.md "Prompts list"): the rows that came back are drawn at once,
// a host that did not answer is named with a Retry, a failed read keeps the last good list (marked with its age), and
// the first load says "Loading…" with elapsed seconds, never an empty list.
import { h, render, clear } from './dom.js';
import { listArgs, markArgs, mergePrompts, normalizePrompts, promptRow, statusLine, stripForPrompt, isUnknownPromptsOp, promptsCoverage, PANEL_PAGE, WHO_SCOPES, WHO_LABEL } from '../lib/prompts.js';
import { promptsUrl } from '../lib/links.js';
import { READ_TIMEOUT_MS } from '../lib/api.js';
import { loadView } from '../lib/loadstate.js';
import { ageText } from '../lib/freshness.js';

const DEBOUNCE_MS = 300;
const COPIED_MS = 1500;

/**
 * @param {{ getClient: () => Promise<{client: object}>, openTab: (url: string) => void, board: () => object|null,
 *   openSession: (strip: object) => void, openOptions: () => void, needsOptions: (e: any) => boolean }} deps
 */
export function promptsSection(deps) {
  let list = [];
  let more = false;
  let loading = false;
  let loaded = false;
  let error = null;          // { message, options }
  let coverage = null;       // promptsCoverage(res): the hosts that did not answer the last read
  let listAt = 0;            // when `list` was last read successfully
  let loadStartedAt = null;
  let ticker = null;
  let unsupported = false;
  let status = null;
  let open = null;           // the id shown whole
  let copied = null;         // { id, at }
  let marking = null;        // the id of a prompts.mark call in flight
  let seq = 0;
  let connection = 0;
  let timer = null;
  let origin = null;

  const q = h('input', { type: 'search', id: 'prompts-q', class: 'pr-q', placeholder: 'Search every prompt', 'aria-label': 'Search prompts', autocomplete: 'off', spellcheck: 'false' });
  q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => reload(), DEBOUNCE_MS); });
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(timer); reload(); } });
  const who = h('select', { class: 'pr-who', 'aria-label': 'Which prompts' },
    ...WHO_SCOPES.map((s) => h('option', { value: s }, WHO_LABEL[s])));
  who.addEventListener('change', () => reload());
  const webBtn = h('button', { type: 'button', class: 'ghost', onclick: openWeb, title: 'Prompts › Mine in Drover' }, 'Open in Drover');
  const statusEl = h('p', { class: 'pr-status', role: 'status', 'aria-live': 'polite' });
  const retryBtn = h('button', { type: 'button', class: 'ghost pr-retry', hidden: true, onclick: () => { reload(); readStatus(); } }, 'Retry');
  const statusRow = h('div', { class: 'pr-statusrow' }, statusEl, retryBtn);
  const listEl = h('ul', { class: 'pr-list', 'aria-label': 'Prompts' });
  const moreBtn = h('button', { type: 'button', class: 'pr-more', onclick: () => loadMore(), hidden: true }, 'Older prompts');
  const root = h('section', { class: 'prompts', 'aria-label': 'Prompts', hidden: true },
    h('div', { class: 'pr-head' }, q, who, webBtn), statusRow, listEl, moreBtn);

  async function client() {
    const mine = connection;
    const { client: c } = await deps.getClient();
    if (mine === connection) origin = c.origin;
    return c;
  }

  async function openWeb() {
    try { await client(); } catch { /* origin stays as it was */ }
    if (!origin) return deps.openOptions();
    deps.openTab(promptsUrl(origin, q.value));
  }

  async function fetchPage(before) {
    const c = await client();
    return c.op('prompts.list', listArgs({ q: q.value, before, limit: PANEL_PAGE, who: who.value }), { timeoutMs: READ_TIMEOUT_MS });
  }

  /** The first page for the search box as it is now; an answer to an older search is dropped. */
  async function reload() {
    const my = ++seq;
    loading = true;
    loadStartedAt = Date.now();
    startTicker();
    draw();
    try {
      const res = await fetchPage();
      if (my !== seq) return;
      list = normalizePrompts(res);
      listAt = Date.now();
      more = Boolean(res?.more) && list.length > 0;
      // Rows first, then who is missing: a host that did not answer never hides the ones that did.
      coverage = promptsCoverage(res);
      error = null; unsupported = false;
      if (open && !list.some((p) => p.id === open)) open = null;
    } catch (e) {
      if (my !== seq) return;
      // The last good list stays on screen (it is only replaced by a read that worked); the error says why it is old.
      if (isUnknownPromptsOp(e)) { unsupported = true; list = []; more = false; error = null; }
      else error = { message: String(e?.message ?? 'Could not read prompts.'), options: deps.needsOptions(e) };
    } finally {
      // An older page this read overtook leaves its button to us.
      if (my === seq) { loading = false; loaded = true; moreBtn.disabled = false; stopTicker(); draw(); }
    }
  }

  async function loadMore() {
    if (!more || loading || !list.length) return;
    const my = seq;
    loading = true;
    moreBtn.disabled = true;
    try {
      const res = await fetchPage(list.at(-1).id);
      if (my !== seq) return;
      const before = list.length;
      list = mergePrompts(list, normalizePrompts(res));
      more = Boolean(res?.more) && list.length > before;
    } catch (e) {
      if (my !== seq) return;
      error = { message: `Could not read older prompts: ${e?.message ?? 'error'}`, options: false };
      more = false;
    } finally {
      if (my === seq) { loading = false; moreBtn.disabled = false; draw(); }
    }
  }

  async function readStatus() {
    const mine = connection;
    let next;
    try { next = await (await client()).op('prompts.status', {}); } catch { next = null; }
    if (mine === connection) { status = next; drawStatus(); }
  }

  async function copy(p, btn) {
    const ok = await writeClipboard(p.text);
    copied = ok ? { id: p.id, at: Date.now() } : null;
    btn.textContent = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { if (btn.isConnected) btn.textContent = 'Copy'; }, COPIED_MS);
  }

  /** prompts.mark (a write), fleet-wide, then re-read this page so the row (and the scope, if it filters on mine) updates. */
  async function mark(p, mine) {
    const source = connection;
    marking = p.id;
    draw();
    try {
      const c = await client();
      if (source !== connection) return;
      await c.op('prompts.mark', markArgs({ ids: [p.id], mine }));
      if (source === connection) await reload();
    } catch (e) {
      if (source === connection) error = { message: `Could not mark the prompt: ${e?.message ?? 'error'}`, options: deps.needsOptions(e) };
    } finally {
      if (source === connection) { marking = null; draw(); }
    }
  }

  /** While the first read is slow, count the seconds; stop as soon as it ends. */
  function startTicker() {
    if (ticker) return;
    ticker = setInterval(() => { if (!loading) return stopTicker(); if (!loaded || list.length === 0) draw(); else drawStatus(); }, 1000);
  }
  function stopTicker() { clearInterval(ticker); ticker = null; }

  function drawStatus() {
    const view = loadView({ hasData: list.length > 0, inFlight: loading, loadedOnce: loaded, error, startedAt: loadStartedAt });
    let text;
    if (!loaded && !error) text = view.label || 'Loading…';
    else if (unsupported) text = '';
    else {
      const base = status ? statusLine(status) : `${list.length} prompt${list.length === 1 ? '' : 's'} shown`;
      const notes = [];
      if (error && list.length) notes.push(`Could not refresh: showing the list from ${ageText(Date.now() - listAt)}`);
      if (coverage?.partial && !error) notes.push(coverage.text);
      if (view.label && list.length) notes.push(view.label);
      text = [base, ...notes].join('. ');
    }
    statusEl.textContent = text;
    statusEl.classList.toggle('warn', Boolean((coverage?.partial && !error) || (error && list.length)));
    // Retry whenever the picture is incomplete or failed; not while a read is already running.
    retryBtn.hidden = Boolean(loading) || unsupported || !((coverage?.partial && !error) || (error && list.length));
  }

  function row(p) {
    const r = promptRow(p);
    const strip = stripForPrompt(deps.board()?.strips ?? [], p);
    const whole = open === p.id;
    const copyBtn = h('button', { type: 'button', class: 'ghost pr-copy', title: 'Copy the prompt', 'aria-label': 'Copy the prompt' }, copied?.id === p.id && Date.now() - copied.at < COPIED_MS ? 'Copied' : 'Copy');
    copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copy(p, copyBtn); });
    const openBtn = strip ? h('button', { type: 'button', class: 'ghost pr-open', title: `Open ${strip.name ?? 'the session'} here` }, 'Open') : null;
    openBtn?.addEventListener('click', (e) => { e.stopPropagation(); deps.openSession(strip); });
    const markBtn = h('button', {
      type: 'button', class: 'ghost pr-mark', disabled: marking === p.id,
      title: r.mine ? 'Mark not mine (fleet-wide)' : 'Mark mine (fleet-wide)',
      'aria-label': r.mine ? 'Mark not mine' : 'Mark mine',
    }, marking === p.id ? '…' : (r.mine ? 'Mine ✓' : 'Mark mine'));
    markBtn.addEventListener('click', (e) => { e.stopPropagation(); mark(p, !r.mine); });
    const text = h(whole ? 'pre' : 'p', { class: whole ? 'pr-text whole' : 'pr-text' }, r.text);
    // The same two lines as the board: the session's title, then `folder · host` with the time (lib/identity.js).
    const li = h('li', { class: `pr-row${whole ? ' open' : ''}${r.mine ? ' mine' : ''}`, 'data-id': p.id, tabindex: '0', 'aria-expanded': whole ? 'true' : 'false', title: whole ? '' : 'Show the whole prompt' },
      r.title ? h('div', { class: 'pr-title' }, r.title) : null,
      h('div', { class: 'pr-meta' }, h('time', { datetime: r.when, title: new Date(r.when).toLocaleString() }, r.meta), r.fromSink ? h('span', { class: 'pr-sink', title: 'From a sink copy: this host did not answer' }, 'copy') : null, r.marked ? h('span', { class: 'pr-marked', title: 'A person marked this' }, '•') : null, h('span', { class: 'spacer' }), openBtn, markBtn, copyBtn),
      text);
    const toggle = () => {
      if (selectionInList()) return;
      const previous = listEl.querySelector('.pr-row.open');
      const expanding = open !== p.id;
      if (previous) expand(previous, false);
      open = expanding ? p.id : null;
      if (expanding) expand(li, true);
    };
    li.addEventListener('click', toggle);
    li.addEventListener('keydown', (e) => {
      if (e.target !== li || e.isComposing || (e.key !== 'Enter' && e.key !== ' ')) return;
      if (selectionInList()) return;
      e.preventDefault();
      toggle();
    });
    return li;
  }

  function selectionInList() {
    const selected = document.getSelection();
    return selected && !selected.isCollapsed
      && (listEl.contains(selected.anchorNode) || listEl.contains(selected.focusNode));
  }

  function expand(row, whole) {
    row.classList.toggle('open', whole);
    row.setAttribute('aria-expanded', String(whole));
    row.title = whole ? '' : 'Show the whole prompt';
    row.querySelector('.pr-text').classList.toggle('whole', whole);
  }

  function draw() {
    drawStatus();
    const focus = document.activeElement;
    const rowId = focus?.closest('.pr-row')?.dataset.id;
    const buttonClass = focus?.matches('button') ? [...focus.classList].find((name) => name.startsWith('pr-')) : null;
    clear(listEl);
    moreBtn.hidden = !more;
    if (unsupported) {
      render(listEl, h('li', { class: 'pr-empty' }, 'This daemon keeps no prompts yet. Update Drover: the prompt spool fills from every transcript on the machine.'));
      return;
    }
    if (error) {
      listEl.append(h('li', { class: 'notice error', role: 'alert' }, error.message,
        h('div', { class: 'notice-actions' },
          error.options ? h('button', { type: 'button', onclick: deps.openOptions }, 'Open options') : h('button', { type: 'button', onclick: () => { reload(); readStatus(); } }, 'Retry'))));
    }
    if (!list.length) {
      const view = loadView({ hasData: false, inFlight: loading, loadedOnce: loaded, error, startedAt: loadStartedAt });
      if (view.phase === 'empty') listEl.append(h('li', { class: 'pr-empty' }, q.value.trim() ? 'Nothing matches. Every word must appear in the prompt.' : 'No prompts yet. They appear as you type them into Claude Code or Codex.'));
      else if (view.phase === 'loading' || view.phase === 'slow') listEl.append(h('li', { class: 'pr-empty loading', role: 'status' }, h('div', { class: 'skeleton', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')), h('p', {}, view.label)));
      return;
    }
    for (const p of list) listEl.append(row(p));
    if (rowId) {
      const current = [...listEl.children].find((el) => el.dataset.id === rowId);
      const button = buttonClass && current?.querySelector(`.${buttonClass}`);
      (button && !button.disabled ? button : current ?? q).focus({ preventScroll: true });
    }
  }

  return {
    el: root,
    /** Show the section; the first time, read the first page and the status. */
    show() {
      root.hidden = false;
      if (!loaded && !loading) { reload(); readStatus(); }
    },
    hide() { root.hidden = true; },
    /** Read the first page again (Refresh, new settings), keeping the search. */
    refresh() { reload(); readStatus(); },
    reset() {
      connection++;
      seq++;
      clearTimeout(timer);
      list = [];
      more = loading = loaded = unsupported = false;
      status = error = open = copied = marking = origin = coverage = null;
      listAt = 0;
      stopTicker();
      moreBtn.disabled = false;
      draw();
      if (!root.hidden) { reload(); readStatus(); }
    },
    /** The board changed: Open buttons follow it. */
    boardChanged() { if (!root.hidden && list.length && !selectionInList()) draw(); },
    focus() { q.focus(); },
    get count() { return list.length; },
  };
}

/** navigator.clipboard, with the older copy command as the fallback (a page that lost focus). */
async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.className = 'offscreen';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}
