// The board: every agent on every reachable host as a strip in one of three lanes (Waiting on you, Working,
// Idle), and the manager docked beside them (on top on narrow screens, a slim bar when hidden). Strips come from
// the daemon's compact board (native.board and `board` events) when it has one, else from the fleet summary;
// they are rendered by key, so an update rebuilds only the strips that changed. A waiting strip with a dialog
// answers it in place (its keys, sent only to the dialog it shows); a Grok bot's approval request is answered in
// place too (one button per option). Click a strip for the drawer; j/k move, Enter opens, m talks to the manager.
// This is Agents › Lanes: the selected strip is the one Agents › List, Windows, Wall and Space share (ctx.selected());
// one carried in from them is marked, never answered: the keys row acts only on a click on its own buttons.
import { h, clear, engine, ago, empty, loading, fmtTime, fmtAgo, plural } from '../dom.js';
import { mountManagerChat } from '../manager-chat.js';
import { answerModel, pressKey, pressedLabel, pressApproval, oneTap, approvalToast } from '../answer-model.js';
import { mdText } from '../markdown.js';
import { receiptText, approvalText } from '../chat-model.js';
import { splitText, attentionRows } from '../attention.js';
import { staleHosts, viewMeta } from '../freshness.js';
import { identityOf } from '../identity.js';
import { glyphOf, STATE_TOKEN, STATE_WORDS, activityText, requestModel, pressRequest, stateOf } from '../activity-model.js';
import { requestToast } from '../answer.js';

const LANES = [
  { id: 'wait', title: 'Waiting on you', hint: 'a dialog is open or the agent stopped and asked', none: 'Nothing needs you.' },
  { id: 'work', title: 'Working', hint: 'busy right now', none: 'No one is working.' },
  { id: 'idle', title: 'Idle', hint: 'finished, at the prompt', none: 'Nothing idle.' },
];
const DOCK_KEY = 'drover.dock';   // { wide: 'open'|'closed', narrow: ... }: the dock's state per layout, as the owner left it
const ms = (v) => (v == null ? 0 : typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(v) || 0);

/** What a strip shows, as one string: an unchanged signature keeps its element. */
function stripSig(s, shown) {
  const a = s.activity;
  return JSON.stringify([shown, s.lane, s.faded, s.stale, s.identity, s.name, s.engine, s.status, ms(s.since), s.host, s.tmux, s.windowName, s.ask?.label, s.ask?.text, s.finished?.ts, s.tail, s.hash, s.keys, s.dialog?.options?.map((o) => [o.n, o.label, o.selected]), s.unread, s.approval?.id, s.moreApprovals,
    a ? [a.state, a.source, a.tool?.name, a.tool?.summary, a.turn?.prompt, a.background, a.error?.text, a.request?.id, a.request?.summary] : null]);
}
/** The strip's border colour class per shown state (the glyph carries the state too: never colour alone). */
const COLOR = { 'needs-you': 'amber', working: 'steel', error: 'brick', done: 'lilac', idle: 'moss', ended: 'brick', unknown: 'moss' };
/** One line of what a working strip is doing (no elapsed: the strip's age counts that), from its activity. */
function workLine(s) {
  const a = s.activity; if (!a || stateOf(s) !== 'working') return null;
  if (a.tool) return `${a.tool.name}${a.tool.summary ? ` ${a.tool.summary}` : ''}`;
  return a.turn?.prompt ? `on: ${a.turn.prompt}` : null;
}
/** Whether a request can be answered from a strip in one tap: an approval whose summary is all there is, a short single question. */
export function oneTapRequest(m) {
  if (m?.mode !== 'request') return false;
  if (m.kind === 'approval') { const d = String(m.detail ?? '').trim(); return !d || d === String(m.summary ?? '').trim() || (!d.includes('\n') && d.length <= 120); }
  const q = m.questions[0];
  return m.questions.length === 1 && Boolean(q) && !q.multiSelect && q.options.length >= 1 && q.options.length <= 4 && q.options.every((o) => o.label.length <= 40);
}

/** One line of the board's recent-events feed. */
export function feedLine(e) {
  switch (e.type) {
    case 'message': return `${e.actor} → ${e.to?.name ?? e.to?.id}: ${e.text}`;
    case 'chat': return `${e.from}: ${e.error ? `did not answer: ${e.error}` : e.text}`;
    case 'notify': return [e.category, e.name ?? e.sessionName, e.title ?? e.message].filter(Boolean).join(': ');
    case 'op': return `${e.op}${e.target && e.target !== 'local' ? ` on ${e.target}` : ''}${e.ok === false ? ` failed${e.error ? `: ${e.error}` : ''}` : ''}`;
    case 'launch': return `${e.engine} ${e.mode} ${e.profile} ${e.result?.tmux ?? ''}`;
    case 'feature': return `${e.fid} ${e.state ?? ''} ${e.title ?? ''}`;
    case 'note': return `${e.about}: ${e.text}`;
    case 'status': return `${e.name ?? e.agent} ${e.state}${e.summary ? `: ${e.summary}` : ''}`;
    case 'receipt': return receiptText(e);
    case 'approval': return approvalText(e);
    case 'survey': return `${e.count} items from ${e.file?.split('/').pop()}`;
    case 'survey-item': return e.item?.title ?? e.item?.id ?? '';
    case 'pin': case 'unpin': return e.target;
    case 'handoff': return e.path;
    default: return JSON.stringify(e).slice(0, 120);
  }
}

export default {
  id: 'board', label: 'Lanes', key: 'b',
  mount(root, ctx) {
    let alive = true; let q = ''; let selected = ctx.selected(); let firstPaint = true; const known = new Set();
    const nodes = { wait: new Map(), work: new Map(), idle: new Map() };
    const busy = new Set();   // strips with a key press on its way
    // A press that went through: the strip's dialog is the one answered until the board shows its screen moved on
    // (another hash, or no dialog), so its buttons stay off rather than offer the answered dialog again.
    const sent = new Map();   // strip key -> { hash, at }
    const SENT_MS = 6000;
    // The answered dialog is known by its hash, or by its words: the daemon can read the copy tmux keeps in the
    // scrollback as a dialog still on screen (with another hash), and that copy is not one to answer.
    const dialogWords = (s) => JSON.stringify([s.dialog?.question ?? s.ask?.text ?? null, (s.dialog?.options ?? []).map((o) => o.label)]);
    // An approval request answered from here is Sent while the board still shows that request (it goes on the next read).
    const sentFor = (s) => { const x = sent.get(s.key); return Boolean(x && Date.now() - x.at < SENT_MS && (x.request ? x.request === s.activity?.request?.id : x.approval ? x.approval === s.approval?.id : (x.hash && x.hash === s.hash) || x.words === dialogWords(s))); };
    const meta = h('span', { class: 'muted small', id: 'board-meta' }, 'loading');
    const attnBtn = h('button', { class: 'chip attn-chip', type: 'button', hidden: true, 'aria-expanded': 'false', title: 'Everything that needs you: waiting on a dialog or question, and stalled work', onclick: () => { attnEl.open = !attnEl.open; } });
    const attnEl = h('details', { class: 'attn card', hidden: true });
    let loadError = null; let loaded = false;
    const head = h('div', { class: 'view-head' }, h('h1', null, 'Lanes'), meta, attnBtn, h('span', { class: 'spacer' }), h('span', { class: 'muted small board-keys' }, 'j k move, enter open, m manager'));
    const lanesEl = h('div', { class: 'board' });
    const foot = h('div', { class: 'board-foot' });
    const dockEl = h('aside', { class: 'mgr-dock', 'aria-label': 'Manager' });
    const wrap = h('div', { class: 'board-wrap' }, h('div', { class: 'board-main' }, head, attnEl, lanesEl, foot), dockEl);
    root.append(wrap);
    const laneEls = {};
    for (const l of LANES) {
      const list = h('div', { class: 'lane-list' });
      const count = h('span', { class: 'count' });
      const none = h('div', { class: 'lane-empty' }, l.none);
      laneEls[l.id] = { list, count, none };
      lanesEl.append(h('section', { class: `lane lane-${l.id}`, 'aria-label': l.title }, h('div', { class: 'lane-head' }, h('h2', null, l.title), count, h('span', { class: 'hint' }, l.hint)), list));
    }
    lanesEl.append(loading('Reading the fleet'));

    // ------------------------------------------------------------ strips
    // The manager has its own place here (the dock), not a strip in a lane.
    function visible() { const all = ctx.strips().filter((s) => s.engine !== 'openclaw'); return q ? all.filter((s) => JSON.stringify(s).toLowerCase().includes(q.toLowerCase())) : all; }
    let lastMeta = null;
    function render(m) {
      if (!alive) return;
      if (m) lastMeta = m;
      const t0 = performance.now();
      const vis = visible();
      if (!vis.length && !ctx.state.board && !ctx.state.fleet && !ctx.state.snapshot) return;   // nothing read yet: keep "Reading the fleet"
      lanesEl.querySelector('.pending')?.remove();
      let built = 0;
      for (const l of LANES) {
        const items = vis.filter((s) => s.lane === l.id).sort((a, b) => ((a.faded ? 1 : 0) - (b.faded ? 1 : 0)) || ms(b.since) - ms(a.since));
        built += reconcile(l.id, items);
      }
      paintMeta(vis);
      paintAttention();
      ctx.setCount('board', (ctx.attention?.() ?? { count: 0, waiting: 0, stalled: 0, items: [] }).count || null);
      // A selection carried in from another Agents view: in sight on the first paint, nothing more.
      if (firstPaint && selected) requestAnimationFrame(() => lanesEl.querySelector(`.strip[aria-selected="true"]`)?.scrollIntoView({ block: 'nearest' }));
      firstPaint = false;
      ctx.perf?.('board.render', performance.now() - t0);
      ctx.perf?.('board.stripsBuilt', built);
    }
    function reconcile(lane, items) {
      const { list, count, none } = laneEls[lane]; const map = nodes[lane];
      count.textContent = items.length ? String(items.length) : '';
      const keep = new Set(); let prev = null; let built = 0;
      for (const s of items) {
        keep.add(s.key);
        const sig = stripSig(s, ctx.shownState?.(s) ?? stateOf(s)) + (busy.has(s.key) ? '|busy' : '') + (sentFor(s) ? '|sent' : '');
        let n = map.get(s.key);
        if (!n || n.sig !== sig) { const el = strip(s, !n && !firstPaint && !known.has(s.key)); built++; if (n) n.el.replaceWith(el); n = { el, sig }; map.set(s.key, n); }
        known.add(s.key);
        n.el.setAttribute('aria-selected', selected === s.key ? 'true' : 'false');
        const want = prev ? prev.nextSibling : list.firstChild;
        if (want !== n.el) list.insertBefore(n.el, want);
        prev = n.el;
      }
      for (const [k, n] of map) if (!keep.has(k)) { n.el.remove(); map.delete(k); }
      if (items.length) none.remove(); else if (!none.isConnected) list.append(none);
      return built;
    }
    function paintMeta(vis) {
      const b = ctx.state.board;
      const hosts = b ? b.hosts.map((x) => ({ name: x.ui ?? x.name, ok: x.up !== false, stale: x.stale })) : (ctx.state.fleet?.hosts ?? []).map((x) => ({ name: x.host, ok: x.ok, stale: x.fallback }));
      const old = staleHosts(b, ctx.boardAt?.() || null);
      const oldNames = new Set(old.map((x) => x.name));
      const down = hosts.filter((x) => !x.ok && !oldNames.has(x.name));
      // How old this is (freshness.js): "updated 12 s ago", or what the last failed refresh said while the last good rows stay.
      const at = ctx.boardAt?.() || null;
      const when = loadError ? viewMeta({ at, error: loadError }) : at ? viewMeta({ at }) : loaded ? '' : 'loading';
      meta.textContent = `${plural(vis.length, 'agent')} on ${plural(hosts.filter((x) => x.ok || oldNames.has(x.name)).length, 'host')}${old.length ? `; ${old.map((x) => x.text).join('; ')}` : ''}${down.length ? `, ${down.map((x) => x.name + (x.stale ? ' (last inventory)' : '')).join(', ')} unreachable` : ''}${when ? `, ${when}` : ''}`;
      meta.classList.toggle('stale', Boolean(loadError || old.length));
    }
    /** "Needs you": the server's count and its split, and the list of items (stalled work included), each opening its session. */
    let attnSig = '';
    function paintAttention() {
      const a = (ctx.attention?.() ?? { count: 0, waiting: 0, stalled: 0, items: [] });
      const rows = attentionRows(a);
      attnBtn.hidden = !a.count;
      attnBtn.textContent = a.count ? `${a.count} need you${a.stalled ? ` · ${splitText(a)}` : ''}` : '';
      const show = Boolean(rows.length) && (a.stalled > 0 || a.fromServer);
      attnEl.hidden = !show;
      if (!show) { attnSig = ''; return; }
      const sig = JSON.stringify([a.count, a.waiting, a.stalled, rows.map((r) => [r.id, r.host, r.kind, r.since, r.headline, r.identity])]);
      if (sig === attnSig) return;
      attnSig = sig;
      if (a.stalled > 0 && !attnEl.dataset.touched) attnEl.open = true;
      attnEl.ontoggle = () => { attnEl.dataset.touched = '1'; };
      clear(attnEl);
      attnEl.append(h('summary', null, h('b', null, `Needs you: ${a.count}`), h('span', { class: 'muted small' }, `  ${splitText(a)}${a.oldestSince ? `, oldest ${fmtAgo(a.oldestSince, { short: false })}` : ''}`)));
      for (const r of rows) {
        const idn = identityOf(r, { frontHost: ctx.frontHost?.(), window: true });
        attnEl.append(h('div', { class: `row attn-row${r.stalled ? ' stalled' : ''}`, role: 'button', tabindex: 0, title: idn.tooltip,
          onclick: () => openItem(r), onkeydown: (e) => { if (e.key === 'Enter') openItem(r); } },
        engine(r.engine), h('div', { class: 'main-col' }, h('div', { class: 'l1' }, h('b', { class: 'trunc' }, idn.primary), h('span', { class: `mark attn-kind${r.stalled ? ' stalled' : ''}` }, r.kindLabel)), h('div', { class: 'l2' }, [idn.secondary, r.headline].filter(Boolean).join('  ·  '))),
        r.since ? ago(r.since) : null));
      }
    }
    function openItem(r) {
      const s = ctx.strips().find((x) => (x.sessionId === r.id || x.id === r.id) && (x.host ?? 'local') === (r.host ?? 'local'));
      if (s) { open(s); return; }
      ctx.open({ kind: 'session', id: r.id, host: r.host ?? 'local', engine: r.engine, name: r.identity?.title ?? r.name });
    }
    function strip(s, isNew) {
      const state = ctx.shownState?.(s) ?? stateOf(s);
      const color = s.activity ? COLOR[state] ?? 'moss' : s.lane === 'wait' ? 'amber' : s.lane === 'work' ? 'steel' : s.status === 'dead' ? 'brick' : state === 'done' ? 'lilac' : 'moss';
      // A dialog answered from here shows its question; the pane's footer ("Esc to cancel") is the buttons now.
      const keys = s.lane === 'wait' ? keysRow(s) : null;
      // A request's headline is its summary ("asks to run Bash: npm test"); a working strip says what it runs now.
      const req = s.activity?.request ? activityText(s, Date.now(), { width: 200 }) : null;
      const work = workLine(s);
      // The live state says it waits on nothing: a dialog the last pane read saw (its ask, its lines) is over.
      const over = Boolean(s.activity) && state !== 'needs-you' && (Boolean(s.ask) || Boolean(s.dialog) || s.screen === 'dialog');
      const tail = req ? [req] : keys ? [s.ask?.text ?? s.dialog?.question].filter(Boolean) : over ? (s.aiGist ? [s.aiGist] : []) : (s.tail?.length ? s.tail : s.aiGist ? [s.aiGist] : s.tail);
      const idn = identityOf(s, { frontHost: ctx.frontHost?.(), window: true });
      const el = h('article', {
        class: `strip ${color}${s.faded ? ' faded' : ''}${s.stale ? ' stale' : ''}${isNew && s.lane === 'wait' ? ' new' : ''}${busy.has(s.key) ? ' sending' : ''}`, tabindex: 0, 'data-key': s.key,
        // Hover shows the strip's last line whole (the tail clips at three).
        'data-peek': `${idn.primary}: ${(s.ask?.text ?? s.aiGist ?? s.tail?.filter(Boolean).at(-1) ?? s.status ?? '').toString().split('\n').filter(Boolean).at(-1) ?? ''}`,
        onclick: () => open(s), onkeydown: (e) => { if (e.key === 'Enter' && e.target === el) open(s); },
      },
      h('div', { class: 'title' }, h('span', { class: `glyph state-${STATE_TOKEN[state] ?? 'muted'}${state === 'working' ? ' pulse' : ''}`, role: 'img', 'aria-label': STATE_WORDS[state] ?? state, title: `${STATE_WORDS[state] ?? state}${s.activity?.source ? ` (from ${s.activity.source})` : ''}` }, glyphOf(state)), s.engine ? engine(s.engine) : h('span', { class: 'engine shell', title: 'An agent window with no engine Drover knows' }, 'cli'), h('span', { class: 'name', title: idn.tooltip }, idn.primary),
        // A Grok bot's replies the owner has not read yet (read receipts): opening its chat reads them.
        s.unread ? h('span', { class: 'unread', title: `${plural(s.unread, 'reply', 'replies')} you have not read; open the chat to read them` }, `${s.unread} unread`) : null),
      h('span', { class: 'age', title: s.since ? new Date(ms(s.since)).toLocaleString() : '' }, s.since ? ago(s.since) : ''),
      h('div', { class: 'where' }, [idn.secondary, s.windowName && s.windowName !== s.name && s.windowName !== idn.primary ? s.windowName : null, s.stale ? 'last known' : null].filter(Boolean).join('  ')),
      s.ask && !req && !over ? h('div', { class: 'ask-label' }, s.ask.label) : req ? h('div', { class: 'ask-label' }, s.activity.request.kind === 'question' ? 'question' : 'approval') : state === 'done' ? h('div', { class: 'ask-label quiet state-info' }, 'done since you looked') : state === 'error' ? h('div', { class: 'ask-label state-error' }, activityText(s, Date.now(), { width: 160 })) : s.finished ? h('div', { class: 'ask-label quiet' }, 'finished') : null,
      work ? h('div', { class: 'work-line trunc', title: work }, work) : null,
      // An approval's question is read whole (its buttons answer all of it): never clipped like a pane's tail.
      tail?.length ? h('div', { class: s.answer === 'approval' ? 'tail whole' : 'tail' }, tail.join('\n')) : null,
      keys);
      return el;
    }
    /** A request the daemon holds, answered from the board: Allow / Deny or the options, by the request's id. */
    function requestRow(s, m) {
      if (sentFor(s)) return h('div', { class: 'strip-keys sent', role: 'status' }, h('span', { class: 'muted small' }, 'Answered; waiting for it to go on'));
      const row = h('div', { class: 'strip-keys request', role: 'group', 'aria-label': `Answer ${s.name}` });
      // A command with more to it than its summary, a long or multi-part question: answered where it is read whole.
      if (!oneTapRequest(m)) { row.append(h('button', { class: 'btn sm', type: 'button', title: 'Read it whole on its card, and answer there', onclick: (e) => { e.stopPropagation(); open(s); } }, 'Review and answer')); return row; }
      const opts = m.kind === 'approval' ? m.choices.map((c) => [c.id, c.label, c.id === 'allow' ? ' primary' : c.id === 'deny' ? ' danger' : '']) : m.questions[0].options.map((o) => [{ n: o.n }, o.label, '']);
      for (const [choice, label, cls] of opts) row.append(h('button', { class: `btn sm${cls}`, type: 'button', disabled: busy.has(s.key) ? true : null, title: m.kind === 'approval' ? `${label}: ${m.tool ?? 'the tool'} ${m.summary ?? ''}` : `Answer ${label}`, onclick: (e) => { e.stopPropagation(); answerRequest(s, m, choice); } }, h('span', { class: 'trunc' }, label)));
      return row;
    }
    async function answerRequest(s, m, choice) {
      if (busy.has(s.key)) return;
      busy.add(s.key); render();
      try {
        const r = await pressRequest((op, args, opts) => ctx.callQuiet(op, args, opts), m, choice);
        if (r?.ok === false || r?.refused) ctx.toast(`${s.name}: not answered, ${r.reason ?? 'refused'}`, 'error', 7000);
        else { const [text, kind] = requestToast(m, choice, r); ctx.toast(`${s.name}: ${text}`, kind); sent.set(s.key, { request: m.id, at: Date.now() }); setTimeout(() => render(), SENT_MS + 100); }
      } catch (e) { ctx.toast(`${s.name}: ${e.message}`, 'error'); }
      busy.delete(s.key); render();
      refreshSoon(600);
    }
    /** A waiting strip's dialog, answered from the board: its own keys, only on the dialog the strip shows. */
    function keysRow(s) {
      if (s.activity?.request) { const rm = requestModel(s); if (rm?.mode === 'request') return requestRow(s, rm); }
      const m = answerModel(s);
      if (m?.mode === 'approval') return approvalRow(s, m);
      if (!m || m.mode !== 'keys' || !m.hash) return null;
      if (sentFor(s)) return h('div', { class: 'strip-keys sent', role: 'status' }, h('span', { class: 'muted small' }, 'Sent; waiting for the screen to move on'));
      const row = h('div', { class: 'strip-keys', role: 'group', 'aria-label': `Answer ${s.name}` });
      for (const b of m.buttons) {
        if (b.kind === 'nav') continue;
        row.append(h('button', { class: `btn sm${b.selected ? ' selected' : ''}${b.kind === 'confirm' ? ' primary' : ''}`, type: 'button', disabled: busy.has(s.key) ? true : null, title: b.kind === 'option' ? `Press ${b.key}: ${b.label}` : `Press ${b.key === 'Escape' ? 'Esc' : b.key}${b.hint ? ` (${b.hint})` : ''}`,
          onclick: (e) => { e.stopPropagation(); press(s, m, b.key); } }, b.kind === 'option' ? h('span', { class: 'trunc' }, b.label) : b.label));
      }
      return row;
    }
    /** A bot's approval request, answered from the board: one button per option, sent with the request's id. */
    function approvalRow(s, m) {
      if (sentFor(s)) return h('div', { class: 'strip-keys sent', role: 'status' }, h('span', { class: 'muted small' }, 'Answered; telling the bot'));
      const row = h('div', { class: 'strip-keys approval', role: 'group', 'aria-label': `Answer ${s.name}'s approval request` });
      // Details the strip does not show: they are answered where they are read in full.
      if (!oneTap(m)) { row.append(h('button', { class: 'btn sm', type: 'button', title: 'The request has details: read them on its card, and answer there', onclick: (e) => { e.stopPropagation(); open(s); } }, 'Review and answer')); return row; }
      // Whole labels (they wrap): two options cut to the same words would be one button answering two ways.
      for (const b of m.buttons) row.append(h('button', { class: 'btn sm', type: 'button', disabled: busy.has(s.key) ? true : null, title: `Answer ${b.label}${m.more ? ` (${m.more} more wait after this one)` : ''}`, onclick: (e) => { e.stopPropagation(); answerApproval(s, m, b.n); } }, b.label));
      if (m.more) row.append(h('span', { class: 'muted small' }, `+${m.more} more`));
      return row;
    }
    async function answerApproval(s, m, n) {
      if (busy.has(s.key)) return;
      busy.add(s.key); render();
      try {
        const r = await pressApproval(ctx.answerApproval, m, n);
        const [text, kind] = approvalToast(s.name, r);
        ctx.toast(text, kind, 6000);
        sent.set(s.key, { approval: m.id, at: Date.now() }); setTimeout(() => render(), SENT_MS + 100);
      } catch (e) { ctx.toast(`${s.name}: not answered, ${e.message}`, 'error', 7000); }
      busy.delete(s.key); render();
      refreshSoon(600);
    }
    async function press(s, m, key) {
      if (busy.has(s.key)) return;
      busy.add(s.key); render();
      try {
        const r = await pressKey((op, args, opts) => ctx.callQuiet(op, args, opts), m, key, { verify: true });
        if (r?.refused) ctx.toast(`${s.name}: not sent, ${r.reason}`, 'error', 7000);
        else { ctx.toast(`${s.name}: ${pressedLabel(m, key)}`, 'ok'); sent.set(s.key, { hash: m.hash, words: dialogWords(s), at: Date.now() }); setTimeout(() => render(), SENT_MS + 100); }
      } catch (e) { ctx.toast(`${s.name}: ${e.message}`, 'error'); }
      busy.delete(s.key); render();
      refreshSoon(600);
    }
    function mark() { for (const map of Object.values(nodes)) for (const [k, n] of map) n.el.setAttribute('aria-selected', k === selected ? 'true' : 'false'); }
    const offSel = ctx.onSelect((k) => { selected = k; mark(); });
    function select(key) {
      selected = key; ctx.select(key);
      mark();
    }
    function open(s) {
      select(s.key);
      ctx.open({ kind: s.kind, id: s.id, host: s.host, engine: s.engine, name: s.name, tmux: s.tmux, sessionId: s.sessionId });
    }

    // ------------------------------------------------------------ data
    async function load(quiet = false) {
      try {
        if (ctx.state.boardOp !== false) {
          await ctx.swr('native.board', {}, (r, m) => { if (!alive) return; loadError = null; loaded = true; ctx.setBoard?.(r, m); render(m); }, { host: 'local' });
          return;
        }
        // A daemon without the compact board: the fleet summary, and the Notification-hook asks from the truth file.
        ctx.callQuiet('events.state', { keys: ['notifies'] }, { host: 'local' }).then((st) => { ctx.state.notifies = { ...(st?.notifies ?? {}), ...(ctx.state.notifies ?? {}) }; render(); }).catch(() => {});
        await ctx.swr('fleet.summary', {}, (r, m) => { if (!alive || !r?.hosts) return; loadError = null; loaded = true; ctx.setFleet?.(r); render(m); }, { host: 'local' });
      } catch (e) {
        // A refresh that fails keeps the last good lanes on screen and says so; only a first read with nothing to show is an error page.
        loadError = e.message;
        if (!alive) return;
        if (!ctx.strips().length) { if (!loaded) { lanesEl.querySelector('.pending')?.remove(); lanesEl.querySelector('.empty.load-failed')?.remove(); lanesEl.append(h('div', { class: 'empty load-failed' }, h('b', null, 'Could not read the fleet'), e.message, ' ', h('button', { class: 'btn sm', type: 'button', onclick: () => { lanesEl.querySelector('.load-failed')?.remove(); lanesEl.append(loading('Reading the fleet')); load(); } }, 'Try again'))); } }
        else paintMeta(visible());
      }
    }
    let soon = null;
    function refreshSoon(delay) { clearTimeout(soon); soon = setTimeout(() => load(true), delay); }
    // The foot: read the launches section of the fold on mount and after a launch, and the tail after any change.
    const launchesEl = h('section', { class: 'card' }, h('h3', null, 'Recent launches'));
    const eventsEl = h('section', { class: 'card' }, h('h3', null, 'Recent events'));
    foot.append(launchesEl, eventsEl);
    async function renderLaunches() {
      try {
        const st = await ctx.callQuiet('events.state', { keys: ['launches'] }, { host: 'local' });
        if (!alive) return;
        const L = (st.launches ?? []).slice(0, 8);
        launchesEl.replaceChildren(h('h3', null, 'Recent launches'), ...(L.length ? L.map((l) => h('div', { class: 'row', onclick: () => l.result?.tmux ? ctx.open({ kind: 'window', id: l.result.tmux, host: l.host === ctx.state.frontHost ? 'local' : l.host }) : l.result?.headlessId ? ctx.open({ kind: 'session', id: l.result.headlessId, engine: l.engine }) : null },
          engine(l.engine), h('div', { class: 'main-col' }, h('div', { class: 'l1' }, h('span', { class: 'trunc' }, l.prompt ? l.prompt.slice(0, 90) : `${l.profile} in ${l.cwd}`)), h('div', { class: 'l2' }, [l.mode, l.result?.tmux ?? l.result?.sessionId?.slice(0, 8), l.host].filter(Boolean).join('  '))), ago(l.ts))) : [h('div', { class: 'muted small' }, 'No launches recorded yet.')]));
      } catch { /* quiet */ }
    }
    async function renderEvents() {
      try {
        const E = await ctx.callQuiet('events.tail', { limit: 12 }, { host: 'local' });
        if (!alive) return;
        eventsEl.replaceChildren(h('h3', null, 'Recent events'), ...(E.length ? E.slice().reverse().map((e) => h('div', { class: 'tl' }, h('time', null, fmtTime(e.ts)), h('span', { class: 'type' }, e.type), h('span', { class: 'what trunc' }, summarize(e)))) : [h('div', { class: 'muted small' }, 'The truth file is empty.')]));
      } catch { /* quiet */ }
    }
    function renderFoot() { renderLaunches(); renderEvents(); }
    const summarize = feedLine;

    // ------------------------------------------------------------ the manager dock
    // Wide: a column beside the lanes; narrow: a card above them. Hidden, it is a slim bar (a rail when wide) that
    // brings it back. Where the owner left it is kept per layout.
    let dock = null; let dockPrefs = {}; try { dockPrefs = JSON.parse(localStorage.getItem(DOCK_KEY) || '{}'); } catch { dockPrefs = {}; }
    const layout = () => (wrap.clientWidth >= 1180 ? 'wide' : 'narrow');   // the same width style.css's container query reads
    const dockOpen = () => (dockPrefs[layout()] ?? (layout() === 'wide' ? 'open' : 'closed')) === 'open';
    function setDock(open) { dockPrefs[layout()] = open ? 'open' : 'closed'; localStorage.setItem(DOCK_KEY, JSON.stringify(dockPrefs)); mountDock(); }
    function mountDock() {
      dock?.destroy(); dock = null; clear(dockEl);
      const open = dockOpen();
      wrap.classList.toggle('dock-closed', !open);
      if (open) { dock = mountManagerChat(dockEl, ctx, { store: ctx.manager.store, variant: 'dock', onPopOut: () => ctx.manager.popOut(), onCollapse: () => setDock(false) }); return; }
      const store = ctx.manager.store;
      const last = [...store.turns()].reverse().find((t) => t.role === 'assistant' && t.text?.trim());
      const s = store.state();
      dockEl.append(h('button', { class: 'mgr-bar', type: 'button', title: 'Show the manager here (m)', onclick: () => setDock(true) },
        h('span', { class: `dot ${s === 'busy' ? 'busy pulse' : s === 'up' ? 'lilac' : s === 'down' ? 'dead' : ''}`, 'aria-hidden': 'true' }),
        h('span', { class: 'mgr-bar-name' }, 'Manager'),
        h('span', { class: 'mgr-bar-last trunc' }, last ? mdText(last.text).slice(0, 200) : 'Ask the manager about the fleet'),
        h('span', { class: 'mgr-bar-open' }, 'Show')));
    }
    const offStore = ctx.manager.store.on((what) => { if (!dock && alive && (what === 'turns' || what === 'status' || what === 'host')) mountDock(); });
    const offDock = ctx.manager.registerDock({
      visible: () => alive && Boolean(dock) && dockEl.isConnected,
      focus: () => { dockEl.scrollIntoView({ block: 'nearest' }); dock?.focus(); },
    });
    // A dialog answered elsewhere on this page (the drawer's card, the waiting window, a notification) is Sent here
    // too, until it moves on. (A mutation event cannot say whether the press was refused, so only presses that went
    // through are announced: answer-model.js announceAnswered.)
    const onAnswered = (e) => {
      const a = e.detail ?? {}; const host = a.host ?? 'local';
      if (a.request) {
        const st = ctx.strips().find((x) => x.host === host && x.activity?.request?.id === a.request);
        if (st && !sentFor(st)) { sent.set(st.key, { request: a.request, at: Date.now() }); render(); setTimeout(() => render(), SENT_MS + 100); }
        return;
      }
      if (a.approval) {
        const st = ctx.strips().find((x) => x.host === host && x.approval?.id === a.approval);
        if (st && !sentFor(st)) { sent.set(st.key, { approval: a.approval, at: Date.now() }); render(); setTimeout(() => render(), SENT_MS + 100); }
        return;
      }
      const st = ctx.strips().find((x) => x.host === host && x.lane === 'wait' && [a.id, a.target].some((v) => v && (x.id === v || x.sessionId === v || x.tmux === v)) && (!a.hash || a.hash === x.hash));
      if (st && !sentFor(st)) { sent.set(st.key, { hash: st.hash, words: dialogWords(st), at: Date.now() }); render(); setTimeout(() => render(), SENT_MS + 100); }
    };
    document.addEventListener('drover:answered', onAnswered);
    let lastLayout = null;
    const ro = new ResizeObserver(() => { const l = layout(); if (l !== lastLayout) { lastLayout = l; mountDock(); } });
    ro.observe(root);

    load(); renderFoot();
    render();
    const timer = setInterval(() => load(true), 60_000);
    const ageTimer = setInterval(() => { if (lastMeta !== null || ctx.boardAt?.()) paintMeta(visible()); }, 5000);   // the age keeps counting   // the stream carries the updates; this is the safety net
    let footTimer = null;
    return {
      destroy() { alive = false; clearInterval(timer); clearInterval(ageTimer); clearTimeout(soon); clearTimeout(footTimer); ro.disconnect(); offDock(); offStore(); offSel(); dock?.destroy(); document.removeEventListener('drover:answered', onAnswered); },
      search(v) { q = v; render(); },
      sse(type, data) {
        if (type === 'board' || (type === 'fleet' && data?.hosts && !ctx.state.board)) render({ age: 0 });
        if (type === 'activity') render();   // app.js applied it to the strip already: its lane, glyph and request
        if ((type === 'alerts' || type === 'notify') && !ctx.state.board) setTimeout(() => render({ age: 0 }), 0);
        if (type === 'mutation') { clearTimeout(footTimer); footTimer = setTimeout(() => { renderEvents(); if (data?.op === 'launch.start') renderLaunches(); }, 800); }

      },
      probe() { load(true); },
      key(e) {
        const all = [...root.querySelectorAll('.strip')]; if (!all.length) return;
        const idx = all.findIndex((x) => x.getAttribute('aria-selected') === 'true');
        if (e.key === 'j' || e.key === 'k') {
          e.preventDefault();
          const n = all[Math.max(0, Math.min(all.length - 1, idx + (e.key === 'j' ? 1 : -1)))];
          select(n.dataset.key); n.focus({ preventScroll: true }); n.scrollIntoView({ block: 'nearest' });
        }
        // Enter opens the selected strip's drawer (on a focused strip its own handler does).
        if (e.key === 'Enter' && idx >= 0 && !e.target.closest?.('.strip')) { e.preventDefault(); const s = ctx.strips().find((x) => x.key === all[idx].dataset.key); if (s) open(s); }
      },
    };
  },
};
