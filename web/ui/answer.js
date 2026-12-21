// The dialog answer card (drawer Chat and Screen tabs, the waiting window): the question, one button per option
// with the selected one marked, Enter and Esc, built from answer-model.js. A press goes to the dialog the card shows
// (agents.answer with its hash, the older answer ops on an older daemon); a refusal shows why and the card refreshes.
// A Grok bot's approval request gets the same card with one button per option, answered by the request's id.
// A request a session's hook holds (mode 'request') is a request card instead of keys: an approval shows its tool, its
// summary and its detail (folded past DETAIL_LINES lines), Allow and Deny (Deny may carry a note); a question shows
// its options (with their descriptions) and a box to answer in your own words. It is answered by the request's id
// (agents.answer { request, decision | answers }); no key buttons stand beside it, so there is one way to answer it.
// A refusal (the delegate holds it, it was answered in the pane, it is gone) is shown on the card, and it refreshes.
import { h } from './dom.js';
import { pressKey, pressedLabel, afterRefusal, announceAnswered, pressApproval, standsFor, approvalToast, pressRequest, requestToast } from './answer-model.js';

/** Lines of a request's detail shown before "Show all". */
export const DETAIL_LINES = 15;

/**
 * A card controller: el, set(model), and press(key). onDone(result, model) after a press that went through;
 * onRefresh() when the card needs a fresh read (a refusal that did not say what is on screen now).
 * call(op, args, { host }) is the quiet call; toast(msg, kind) reports; approve(id, n, { host }) answers an approval
 * request (ui/api.js approvalsAnswer).
 */
export function answerCard({ call, toast, onDone, onRefresh, approve } = {}) {
  const el = h('section', { class: 'answer-card', role: 'group', 'aria-label': 'Answer the dialog', hidden: true });
  let model = null; let busy = null; let reason = null;
  // Per request: the detail unfolded, the deny note and the own-words answer (null: closed), the options ticked.
  let view = { id: null, full: false, note: null, own: null, picks: {} };
  function draw() {
    el.replaceChildren();
    el.hidden = !model;
    if (!model) return;
    el.classList.toggle('held', Boolean(model.held));
    el.classList.toggle('approval', model.mode === 'approval');
    el.classList.toggle('request', model.mode === 'request');
    el.classList.toggle('stale', Boolean(model.stale));
    el.setAttribute('aria-label', model.mode === 'request' ? (model.kind === 'question' ? 'Answer the question' : `Allow or deny ${model.tool ?? 'the tool'}`) : 'Answer the dialog');
    if (model.mode === 'request') { drawRequest(); return; }
    if (model.mode === 'reply') {
      el.append(h('div', { class: 'ac-q' }, h('span', { class: 'dot wait', 'aria-hidden': 'true' }), h('b', null, 'Asked you'), h('span', { class: 'ac-text' }, model.question ?? '')), h('div', { class: 'ac-note' }, 'Answer in the message box below.'));
      return;
    }
    if (model.mode === 'approval') { drawApproval(); return; }
    el.append(h('div', { class: 'ac-q' }, h('span', { class: 'dot wait', 'aria-hidden': 'true' }), h('b', null, model.held ? 'Held message' : 'Needs a decision'), h('span', { class: 'ac-text' }, model.question ?? '')));
    const opts = model.buttons.filter((b) => b.kind === 'option');
    const rest = model.buttons.filter((b) => b.kind !== 'option');
    const button = (b, cls) => h('button', {
      class: `btn ${cls}${b.selected ? ' selected' : ''}`, type: 'button', disabled: busy || model.stale ? true : null, 'aria-pressed': b.kind === 'option' ? (b.selected ? 'true' : 'false') : null,
      title: b.kind === 'option' ? `Press ${b.key}${b.selected ? ' (highlighted now; Enter picks it too)' : ''}` : `Press ${b.key === 'Escape' ? 'Esc' : b.key}${b.hint && b.hint !== b.key ? ` (${b.hint})` : ''}`,
      onclick: (e) => { e.stopPropagation(); press(b.key); },
    }, b.selected ? h('span', { class: 'ac-sel', 'aria-hidden': 'true' }, '❯') : null, b.label, b.hint && b.kind !== 'option' ? h('span', { class: 'ac-hint' }, b.hint) : null, busy === b.key ? h('span', { class: 'ac-hint' }, 'sending') : null);
    if (opts.length) el.append(h('div', { class: 'ac-opts' }, opts.map((b) => button(b, 'ac-opt'))));
    el.append(h('div', { class: 'ac-keys' }, rest.map((b) => button(b, `sm${b.kind === 'confirm' ? ' primary' : ''}`))));
    if (reason || model.reason) el.append(h('div', { class: 'ac-reason', role: 'status' }, `Not sent: ${reason ?? model.reason}.`, model.stale ? h('span', { class: 'muted' }, ' Reading the screen again…') : h('span', { class: 'muted' }, ' This is the screen now.')));
  }
  /** A request its hook holds: an approval (Allow, Deny with an optional note) or a question (its options, your own words). */
  function drawRequest() {
    const m = model;
    if (view.id !== m.id) view = { id: m.id, full: false, note: null, own: null, picks: {} };
    const off = busy || m.stale ? true : null;
    const sending = (tag) => (busy === tag ? h('span', { class: 'ac-hint' }, 'sending') : null);
    el.append(h('div', { class: 'ac-q' }, h('span', { class: 'dot wait', 'aria-hidden': 'true' }),
      h('b', null, m.kind === 'question' ? 'Asks you' : 'Asks to'), h('span', { class: 'ac-text' }, m.title),
      m.tool && m.kind !== 'question' ? h('span', { class: 'chip ac-tool' }, m.tool) : null,
      m.from ? h('span', { class: 'muted small' }, ` (${m.from})`) : null));
    if (m.kind === 'approval') {
      if (m.summary) el.append(h('div', { class: 'ac-summary mono' }, m.summary));
      const detail = String(m.detail ?? '');
      if (detail && detail.trim() !== String(m.summary ?? '').trim()) {
        const lines = detail.split('\n');
        const fold = lines.length > DETAIL_LINES && !view.full;
        el.append(h('pre', { class: 'ac-detail' }, fold ? lines.slice(0, DETAIL_LINES).join('\n') : detail));
        if (lines.length > DETAIL_LINES) el.append(h('button', { class: 'btn sm quiet ac-more', type: 'button', onclick: (e) => { e.stopPropagation(); view.full = !view.full; draw(); } }, view.full ? 'Fold' : `Show all ${lines.length} lines`));
      }
      const row = h('div', { class: 'ac-keys' });
      if (m.choices.some((c) => c.id === 'allow')) row.append(h('button', { class: 'btn primary', type: 'button', disabled: off, title: `Allow ${m.tool ?? 'it'}, this once`, onclick: (e) => { e.stopPropagation(); answer('allow'); } }, 'Allow', sending('allow')));
      row.append(h('button', { class: 'btn danger', type: 'button', disabled: off, title: view.note?.trim() ? 'Deny it, and send the note' : 'Deny it', onclick: (e) => { e.stopPropagation(); answer('deny', { message: view.note ?? '' }); } }, 'Deny', sending('deny')));
      if (view.note === null) row.append(h('button', { class: 'btn sm quiet', type: 'button', disabled: off, title: 'Deny, and tell the agent why or what to do instead', onclick: (e) => { e.stopPropagation(); view.note = ''; draw(); el.querySelector('.ac-note-in')?.focus(); } }, 'Deny with a note…'));
      el.append(row);
      if (view.note !== null) el.append(h('div', { class: 'ac-note-row' }, textBox('ac-note-in', view.note, 'Why not, or what to do instead (sent with Deny)', 'Note sent with Deny',
        (v) => { view.note = v; }, () => answer('deny', { message: view.note ?? '' }), () => { view.note = null; draw(); })));
    } else {
      const many = m.questions.length > 1 || m.questions.some((q) => q.multiSelect);
      m.questions.forEach((q, qi) => {
        const box = h('div', { class: 'ac-question' });
        box.append(h('div', { class: 'ac-qline' }, q.header ? h('span', { class: 'chip ac-head' }, q.header) : null, h('span', { class: 'ac-text' }, q.question)));
        const picked = view.picks[qi] ?? [];
        box.append(h('div', { class: 'ac-opts' }, q.options.map((o) => {
          const on = picked.includes(o.label);
          return h('button', { class: `btn ac-opt${on ? ' selected' : ''}`, type: 'button', disabled: off, 'aria-pressed': many ? (on ? 'true' : 'false') : null,
            title: q.multiSelect ? 'Tick it (several may be ticked), then Submit' : many ? 'Pick it, then Submit' : `Answer ${o.label}`,
            onclick: (e) => { e.stopPropagation(); pick(qi, q, o); } },
          h('span', { class: 'ac-n', 'aria-hidden': 'true' }, String(o.n)), h('span', { class: 'ac-label' }, o.label, o.description ? h('span', { class: 'ac-desc' }, ` ${o.description}`) : null),
          sending(`${qi}:${o.n}`));
        })));
        el.append(box);
      });
      const row = h('div', { class: 'ac-keys' });
      if (many) {
        const ready = m.questions.every((q, qi) => (view.picks[qi] ?? []).length > 0);
        row.append(h('button', { class: 'btn primary', type: 'button', disabled: off || !ready ? true : null, title: ready ? 'Send these answers' : 'Pick an answer to every question first', onclick: (e) => { e.stopPropagation(); submitPicks(); } }, 'Submit', sending('submit')));
      }
      // Only the owner answers in their own words (this page is the owner's); one question at a time.
      if (!many && view.own === null) row.append(h('button', { class: 'btn sm quiet', type: 'button', disabled: off, title: 'Answer in your own words', onclick: (e) => { e.stopPropagation(); view.own = ''; draw(); el.querySelector('.ac-own-in')?.focus(); } }, 'Answer in your own words…'));
      row.append(h('button', { class: 'btn sm quiet', type: 'button', disabled: off, title: 'Dismiss the question (Esc in its terminal)', onclick: (e) => { e.stopPropagation(); answer('deny'); } }, 'Dismiss', sending('deny')));
      el.append(row);
      if (!many && view.own !== null) el.append(h('div', { class: 'ac-note-row' }, textBox('ac-own-in', view.own, 'Your answer, in your own words', 'Your own answer',
        (v) => { view.own = v; }, () => answer({ text: view.own ?? '' }, {}, 'own'), () => { view.own = null; draw(); }),
        h('button', { class: 'btn sm primary', type: 'button', disabled: off, onclick: (e) => { e.stopPropagation(); answer({ text: view.own ?? '' }, {}, 'own'); } }, 'Send', sending('own'))));
    }
    el.append(h('div', { class: 'ac-note' }, m.answer === 'keys'
      ? 'No hook waits on it any more: the answer is typed into its dialog, if that dialog is still on its screen.'
      : 'Its hook waits on this answer: the dialog closes by itself. Its terminal can still answer it; the first answer wins.'));
    if (reason || m.reason) el.append(h('div', { class: 'ac-reason', role: 'status' }, `Not answered: ${reason ?? m.reason}.`, h('span', { class: 'muted' }, ' Reading it again…')));
  }
  function textBox(cls, value, placeholder, label, onInput, onEnter, onEscape) {
    const input = h('input', { class: cls, type: 'text', value, placeholder, 'aria-label': label,
      oninput: (e) => onInput(e.target.value), onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); onEnter(); } else if (e.key === 'Escape') { e.preventDefault(); onEscape(); } } });
    input.value = value;
    return input;
  }
  function pick(qi, q, o) {
    const many = model.questions.length > 1 || model.questions.some((x) => x.multiSelect);
    if (!many) { answer({ n: o.n }, {}, `${qi}:${o.n}`); return; }
    const cur = view.picks[qi] ?? [];
    view.picks[qi] = q.multiSelect ? (cur.includes(o.label) ? cur.filter((x) => x !== o.label) : [...cur, o.label]) : [o.label];
    draw();
  }
  function submitPicks() {
    const answers = {};
    model.questions.forEach((q, qi) => { const p = view.picks[qi] ?? []; answers[q.question] = q.multiSelect ? p : p[0]; });
    return answer({ answers }, {}, 'submit');
  }
  /** Answer the request on the card by its id. A refusal stays on the card with its reason, and the card refreshes. */
  async function answer(choice, opts = {}, tag = typeof choice === 'string' ? choice : 'submit') {
    const m = model;
    if (!m || m.mode !== 'request' || busy || m.stale) return null;
    busy = tag; reason = null; draw();
    try {
      const r = await pressRequest(call, m, choice, opts);
      busy = null;
      if (!r || r.ok === false || r.refused) {
        reason = r?.reason ?? 'refused';
        toast?.(`Not answered: ${reason}`, 'error', 7000);
        draw();
        onRefresh?.(r, m);
        return r;
      }
      const [text, kind] = requestToast(m, choice, r);
      toast?.(text, kind);
      globalThis.document?.dispatchEvent(new CustomEvent('drover:answered', { detail: { host: m.host ?? 'local', id: m.agent ?? null, request: m.id } }));
      if (model === m) model = null;
      draw();
      onDone?.(r, m);
      return r;
    } catch (e) {
      busy = null; reason = e.message; draw();
      toast?.(`Answer: ${e.message}`, 'error');
      return null;
    }
  }

  /** A bot's approval request: its question and details (the bot's words), one button per option, when it expires. */
  function drawApproval() {
    const m = model;
    el.append(h('div', { class: 'ac-q' }, h('span', { class: 'dot wait', 'aria-hidden': 'true' }), h('b', null, m.kind === 'purchase' ? 'Asks to buy' : m.kind === 'post' ? 'Asks to post' : 'Asks for your approval'), h('span', { class: 'ac-text' }, m.question)));
    if (m.details) el.append(h('div', { class: 'ac-details' }, m.details));
    el.append(h('div', { class: 'ac-opts' }, m.buttons.map((b) => h('button', {
      class: 'btn ac-opt', type: 'button', disabled: busy || m.stale || !m.complete ? true : null, title: `Answer ${b.label}: ${m.bot ?? 'the bot'} is told at once`,
      onclick: (e) => { e.stopPropagation(); press(b.n); },
    }, b.label, busy === b.n ? h('span', { class: 'ac-hint' }, 'sending') : null))));
    const left = standsFor(m.expiresAt);
    el.append(h('div', { class: 'ac-note' }, `Asked by ${m.bot ?? 'a Grok bot'} (a Grok bot: these are its words, check them before you answer).${left ? ` Stands for ${left} more.` : ''}${m.more ? ` ${m.more} more after this one.` : ''}`));
    if (!m.complete) el.append(h('div', { class: 'ac-reason', role: 'status' }, 'This card does not show the whole request; answer it on the board of the machine that keeps the bot.'));
    if (reason) el.append(h('div', { class: 'ac-reason', role: 'status' }, `Not answered: ${reason}.`));
  }
  async function pressOption(n) {
    const m = model;
    busy = n; reason = null; draw();
    try {
      const r = await pressApproval(approve, m, n);
      busy = null;
      const [text, kind] = approvalToast(m.bot, r);
      toast?.(text, kind, 7000);
      globalThis.document?.dispatchEvent(new CustomEvent('drover:answered', { detail: { host: m.host, approval: m.id } }));
      if (model === m) model = null;
      draw();
      onDone?.(r, m);
      return r;
    } catch (e) {
      busy = null;
      // Already answered (another screen was quicker), withdrawn or expired: the card goes, the board catches up.
      reason = e.message;
      if (e.approval && model === m) model = { ...m, stale: true };
      draw();
      toast?.(`Not answered: ${e.message}`, 'error', 7000);
      if (e.approval) onRefresh?.();
      return null;
    }
  }
  async function press(key) {
    if (model?.mode === 'approval') { if (!busy && !model.stale && model.complete && approve) return pressOption(key); return; }
    if (!model || busy || model.mode !== 'keys' || model.stale) return;
    busy = key; reason = null; draw();
    const m = model;
    try {
      const r = await pressKey(call, m, key, { verify: m.source !== 'screen' });
      busy = null;
      if (r?.refused) {
        const next = afterRefusal(m, r);
        if (model === m) model = next;
        reason = r.reason ?? 'refused';
        toast?.(`Not sent: ${r.reason}`, 'error', 7000);
        draw();
        if (!next || next.stale) onRefresh?.();
        return r;
      }
      toast?.(`${pressedLabel(m, key)}${r?.dialog?.question ? `: ${r.dialog.question}` : ''}`, 'ok');
      announceAnswered(m, key);
      if (model === m) model = null;   // the dialog moved on; the next read shows whatever is next
      draw();
      onDone?.(r, m);
      return r;
    } catch (e) {
      busy = null; reason = e.message; draw();
      toast?.(`Answer: ${e.message}`, 'error');
      return null;
    }
  }
  return {
    el,
    get model() { return model; },
    /** A new reading. The same dialog read again keeps a refusal's reason on the card; another dialog clears it. */
    set(m) { if (busy) return; if (!m || m.question !== model?.question || m.id !== model?.id) reason = null; model = m ?? null; draw(); },
    press,
    answer,
  };
}
