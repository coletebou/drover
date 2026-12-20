// The request card (the drawer, in place of the composer; the waiting window): one card for everything a session waits
// on. A request the daemon holds (activity.request, activity-model.js requestModel mode 'request'): an approval with
// its title, summary and detail (folded past 15 lines), Allow and Deny (Deny takes an optional note); a question with
// its options as buttons (with their descriptions) and "Type something else". It is answered by the request's id
// (sessions.answer { request, decision | answers }); a refusal (answered elsewhere, in the pane) drops the card.
// A screen dialog (mode 'keys', an older daemon or a dialog no hook holds): the question, one button per option with
// the selected one marked, Enter and Esc, built from answer-model.js; a press goes to the dialog the card shows
// (sessions.answer with its hash, tmux.answer on an older daemon). A Grok bot's approval request gets the same card
// with one button per option, answered by the request's id.
import { h } from './dom.js';
import { pressKey, pressedLabel, afterRefusal, announceAnswered, pressApproval, standsFor, approvalToast } from './answer-model.js';
import { pressRequest } from './activity-model.js';

/** Lines of a request's detail shown before "Show all". */
export const DETAIL_LINES = 15;

/** What answering a request did, for a toast: [text, kind]. */
export function requestToast(m, choice, r) {
  const how = r?.via === 'hook' ? ' (through the hook)' : r?.via === 'keys' ? ' (keys into the pane)' : r?.via === 'gateway' ? ' (through its gateway)' : '';
  if (m?.kind === 'approval') return [`${choice === 'deny' || choice?.decision === 'deny' ? 'Denied' : 'Allowed'} ${m.tool ?? 'the tool'}${how}`, 'ok'];
  const picked = choice?.text ?? (choice?.answers ? Object.values(choice.answers).flat().join(', ') : m?.questions?.[0]?.options?.find((o) => o.n === Number(choice?.n ?? choice))?.label);
  return [`Answered${picked ? `: ${picked}` : ''}${how}`, 'ok'];
}

/**
 * A card controller: el, set(model), and press(key). onDone(result, model) after a press that went through;
 * onRefresh() when the card needs a fresh read (a refusal that did not say what is on screen now).
 * call(op, args, { host }) is the quiet call; toast(msg, kind) reports; approve(id, n, { host }) answers an approval
 * request (ui/api.js approvalsAnswer).
 */
export function answerCard({ call, toast, onDone, onRefresh, approve, onType, onTerminal } = {}) {
  const el = h('section', { class: 'answer-card', role: 'group', 'aria-label': 'Answer the dialog', hidden: true });
  let model = null; let busy = null; let reason = null;
  // Per request: the detail unfolded, the deny note open, the options ticked on a multi-select or multi-question card.
  let view = { id: null, full: false, note: null, picks: {} };
  function draw() {
    el.replaceChildren();
    el.hidden = !model;
    if (!model) return;
    el.classList.toggle('held', Boolean(model.held));
    el.classList.toggle('approval', model.mode === 'approval');
    el.classList.toggle('request', model.mode === 'request');
    el.classList.toggle('stale', Boolean(model.stale));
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
  /** A request the daemon holds: an approval (Allow, Deny with an optional note) or a question (its options). */
  function drawRequest() {
    const m = model;
    if (view.id !== m.id) view = { id: m.id, full: false, note: null, picks: {} };
    el.setAttribute('aria-label', m.kind === 'question' ? 'Answer the question' : `Approve or deny ${m.tool ?? 'the tool'}`);
    const off = busy || m.stale ? true : null;
    el.append(h('div', { class: 'ac-q' }, h('span', { class: 'glyph state-attention', 'aria-hidden': 'true' }, '◉'),
      h('b', null, m.kind === 'question' ? 'Asks you' : 'Needs a decision'), h('span', { class: 'ac-title' }, m.title),
      m.tool && m.kind !== 'question' ? h('span', { class: 'chip ac-tool' }, m.tool) : null));
    if (m.kind === 'approval') {
      if (m.summary) el.append(h('div', { class: 'ac-summary mono' }, m.summary));
      const detail = String(m.detail ?? '');
      if (detail && detail.trim() !== String(m.summary ?? '').trim()) {
        const lines = detail.split('\n');
        const fold = lines.length > DETAIL_LINES && !view.full;
        el.append(h('pre', { class: 'ac-detail' }, fold ? lines.slice(0, DETAIL_LINES).join('\n') : detail));
        if (lines.length > DETAIL_LINES) el.append(h('button', { class: 'btn sm quiet ac-more', type: 'button', onclick: (e) => { e.stopPropagation(); view.full = !view.full; draw(); } }, view.full ? 'Fold' : `Show all ${lines.length} lines`));
      }
      const allow = m.choices.find((c) => c.id === 'allow'); const deny = m.choices.find((c) => c.id === 'deny');
      const row = h('div', { class: 'ac-keys' });
      if (allow) row.append(h('button', { class: 'btn primary', type: 'button', disabled: off, title: `Allow ${m.tool ?? 'it'} (y)`, onclick: (e) => { e.stopPropagation(); answer('allow'); } }, allow.label, busy === 'allow' ? h('span', { class: 'ac-hint' }, 'sending') : null));
      if (deny) row.append(h('button', { class: 'btn danger', type: 'button', disabled: off, title: 'Deny it (n)', onclick: (e) => { e.stopPropagation(); answer('deny', view.note?.trim() ? { message: view.note.trim() } : {}); } }, deny.label, busy === 'deny' ? h('span', { class: 'ac-hint' }, 'sending') : null));
      if (deny && view.note === null) row.append(h('button', { class: 'btn sm quiet', type: 'button', disabled: off, title: 'Deny, and tell the agent what to do instead', onclick: (e) => { e.stopPropagation(); view.note = ''; draw(); el.querySelector('.ac-note-in')?.focus(); } }, 'Deny with a note…'));
      for (const c of m.choices.filter((x) => x !== allow && x !== deny)) row.append(h('button', { class: 'btn', type: 'button', disabled: off, onclick: (e) => { e.stopPropagation(); answer(c.id); } }, c.label));
      el.append(row);
      if (deny && view.note !== null) {
        const input = h('input', { class: 'ac-note-in', type: 'text', value: view.note, placeholder: 'Why not, or what to do instead (sent with Deny)', 'aria-label': 'Note sent with Deny',
          oninput: (e) => { view.note = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); answer('deny', view.note?.trim() ? { message: view.note.trim() } : {}); } else if (e.key === 'Escape') { view.note = null; draw(); } } });
        input.value = view.note;
        el.append(h('div', { class: 'ac-note-row' }, input));
      }
    } else {
      const many = m.questions.length > 1;
      m.questions.forEach((q, qi) => {
        const box = h('div', { class: 'ac-question' });
        box.append(h('div', { class: 'ac-qline' }, q.header ? h('span', { class: 'chip ac-head' }, q.header) : null, h('span', { class: 'ac-text' }, q.question)));
        const picked = view.picks[qi] ?? [];
        box.append(h('div', { class: 'ac-opts' }, q.options.map((o) => {
          const on = picked.includes(o.label);
          return h('button', { class: `btn ac-opt${on ? ' selected' : ''}`, type: 'button', disabled: off, 'aria-pressed': many || q.multiSelect ? (on ? 'true' : 'false') : null,
            title: q.multiSelect ? 'Tick it (several may be ticked), then Submit' : many ? 'Pick it, then Submit' : `Answer ${o.label}${!many && m.questions[0].options.length <= 9 ? ` (${o.n})` : ''}`,
            onclick: (e) => { e.stopPropagation(); pick(qi, q, o); } },
          h('span', { class: 'ac-n', 'aria-hidden': 'true' }, String(o.n)), h('span', { class: 'ac-label' }, o.label, o.description ? h('span', { class: 'ac-desc' }, o.description) : null),
          busy === `${qi}:${o.n}` ? h('span', { class: 'ac-hint' }, 'sending') : null);
        })));
        el.append(box);
      });
      const row = h('div', { class: 'ac-keys' });
      if (many || m.questions.some((q) => q.multiSelect)) {
        const ready = m.questions.every((q, qi) => (view.picks[qi] ?? []).length > 0);
        row.append(h('button', { class: 'btn primary', type: 'button', disabled: off || !ready ? true : null, title: ready ? 'Send these answers' : 'Pick an answer to every question first', onclick: (e) => { e.stopPropagation(); submitPicks(); } }, 'Submit', busy === 'submit' ? h('span', { class: 'ac-hint' }, 'sending') : null));
      }
      if (onType && !many) row.append(h('button', { class: 'btn sm quiet', type: 'button', disabled: off, title: 'Answer in your own words, in the message box', onclick: (e) => { e.stopPropagation(); onType(m, m.questions[0]); } }, 'Type something else'));
      if (row.childElementCount ?? row.children?.length) el.append(row);
    }
    const how = m.via === 'screen' ? 'Read from the screen; the answer is typed into its dialog.' : m.via === 'gateway' ? 'Held by its gateway.' : 'Held by Drover\'s hook: answered here, the dialog closes by itself. The terminal can still answer it; the first answer wins.';
    el.append(h('div', { class: 'ac-note' }, how, onTerminal ? h('button', { class: 'btn sm quiet ac-term', type: 'button', onclick: (e) => { e.stopPropagation(); onTerminal(m); } }, 'Terminal') : null));
    if (reason) el.append(h('div', { class: 'ac-reason', role: 'status' }, `Not answered: ${reason}.`));
  }
  function pick(qi, q, o) {
    const many = model.questions.length > 1;
    if (!many && !q.multiSelect) { answer({ n: o.n }, {}, `${qi}:${o.n}`); return; }
    const cur = view.picks[qi] ?? [];
    view.picks[qi] = q.multiSelect ? (cur.includes(o.label) ? cur.filter((x) => x !== o.label) : [...cur, o.label]) : [o.label];
    draw();
  }
  function submitPicks() {
    const answers = {};
    model.questions.forEach((q, qi) => { const p = view.picks[qi] ?? []; answers[q.question] = q.multiSelect ? p : p[0]; });
    return answer({ answers }, {}, 'submit');
  }
  /** Answer the request on the card (also the drawer's "Type something else" box: answer({ text })). */
  async function answer(choice, opts = {}, tag = typeof choice === 'string' ? choice : 'submit') {
    const m = model;
    if (!m || m.mode !== 'request' || busy || m.stale) return null;
    busy = tag; reason = null; draw();
    try {
      const r = await pressRequest(call, m, choice, opts);
      busy = null;
      if (r?.ok === false || r?.refused) {
        // Answered already (elsewhere, or in the pane), or gone: the card goes, the next read shows what is there now.
        toast?.(`Not answered: ${r.reason ?? 'refused'}`, 'error', 7000);
        if (model === m) model = null;
        draw();
        onRefresh?.(r, m);
        return r;
      }
      const [text, kind] = requestToast(m, choice, r);
      toast?.(text, kind);
      globalThis.document?.dispatchEvent(new CustomEvent('drover:answered', { detail: { host: m.host ?? 'local', id: m.sessionId ?? null, request: m.id } }));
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
    if (model?.mode === 'request') return null;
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
