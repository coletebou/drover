// The request card (one session): what a session waits on, answered by the request's id (lib/request.js). An approval
// shows its title, its summary and its detail (folded past 15 lines), then Allow, Deny and "Deny with a note"; a
// question shows each option with its description and "Type something else". The outcome is said on the card.
import { h, render } from './dom.js';

/**
 * @param {ReturnType<import('../lib/request.js').requestPlan>} plan
 * @param {{ onAnswer: (choice: any, opts?: { message?: string }) => Promise<{ ok: boolean, message: string } | null> }} o
 */
export function requestCard(plan, { onAnswer }) {
  const el = h('div', { class: 'request', role: 'group', 'aria-label': plan.kind === 'question' ? 'Answer the question' : `Allow or deny ${plan.tool ?? 'the tool'}` });
  const state = h('p', { class: 'request-status', role: 'status', 'aria-live': 'polite' });
  const body = h('div', {});
  let busy = false; let done = false; let full = false; let note = null; let typing = false;
  const disable = (on) => { for (const b of el.querySelectorAll('button, input')) b.disabled = on; };

  async function answer(choice, opts = {}) {
    if (busy || done) return;
    busy = true; disable(true); state.className = 'request-status'; state.textContent = 'Sending';
    const out = await onAnswer(choice, opts);
    busy = false;
    if (!out) { disable(false); state.textContent = ''; return; }
    state.className = `request-status ${out.ok ? 'ok' : 'err'}`; state.textContent = out.message;
    done = true;   // answered, or answered elsewhere: the next board read says what is there now
  }

  function draw() {
    const head = h('div', { class: 'card-q' }, h('span', { class: 'glyph waiting', 'aria-hidden': 'true' }, '◉'),
      h('span', { class: 'request-label' }, plan.kind === 'question' ? 'Asks you' : 'Needs a decision'), h('b', {}, plan.title), plan.tool && plan.kind !== 'question' ? h('code', { class: 'request-tool' }, plan.tool) : null);
    if (plan.kind === 'approval') {
      const detail = plan.detail ? h('pre', { class: 'request-detail' }, plan.folded && !full ? plan.folded : plan.detail) : null;
      const more = plan.folded ? h('button', { type: 'button', class: 'link', onclick: () => { full = !full; draw(); } }, full ? 'Fold' : `Show all ${plan.detailLines} lines`) : null;
      const allow = plan.choices.find((c) => c.id === 'allow'); const deny = plan.choices.find((c) => c.id === 'deny');
      const noteIn = note !== null ? h('input', { type: 'text', class: 'request-note', placeholder: 'Why not, or what to do instead', 'aria-label': 'Note sent with Deny', value: note, oninput: (e) => { note = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); answer('deny', note?.trim() ? { message: note.trim() } : {}); } } }) : null;
      render(body, head,
        plan.summary ? h('pre', { class: 'request-summary' }, plan.summary) : null, detail, more,
        h('div', { class: 'keys' },
          allow ? h('button', { type: 'button', class: 'primary', onclick: () => answer('allow') }, allow.label) : null,
          deny ? h('button', { type: 'button', class: 'danger', onclick: () => answer('deny', note?.trim() ? { message: note.trim() } : {}) }, deny.label) : null,
          deny && note === null ? h('button', { type: 'button', class: 'link', onclick: () => { note = ''; draw(); el.querySelector('.request-note')?.focus(); } }, 'Deny with a note…') : null,
          plan.choices.filter((c) => c !== allow && c !== deny).map((c) => h('button', { type: 'button', onclick: () => answer(c.id) }, c.label))),
        noteIn);
    } else {
      const q = plan.questions[0];
      const many = plan.questions.length > 1 || q?.multiSelect;
      const words = typing ? h('input', { type: 'text', class: 'request-note', placeholder: 'Your answer', 'aria-label': 'Your answer', onkeydown: (e) => { if (e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); answer({ text: e.target.value.trim() }); } else if (e.key === 'Escape') { typing = false; draw(); } } }) : null;
      render(body, head,
        q ? h('p', { class: 'request-q' }, q.header ? h('span', { class: 'request-head' }, q.header) : null, q.question) : null,
        many ? h('p', { class: 'request-note-text' }, 'This asks more than one thing: answer it in the session.') : h('div', { class: 'request-opts' }, (q?.options ?? []).map((o) => h('button', { type: 'button', class: 'request-opt', title: o.description ?? o.label, onclick: () => answer({ n: o.n }) },
          h('span', { class: 'n', 'aria-hidden': 'true' }, String(o.n)), h('span', {}, o.label, o.description ? h('span', { class: 'desc' }, o.description) : null)))),
        !many ? (typing ? words : h('button', { type: 'button', class: 'link', onclick: () => { typing = true; draw(); el.querySelector('.request-note')?.focus(); } }, 'Type something else')) : null);
    }
    if (busy || done) disable(true);
  }
  draw();
  el.append(body, state);
  return el;
}
