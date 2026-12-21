// The request card (side panel): what a session waits on, answered by the request's id (lib/request.js). An approval
// shows its title, its summary and its detail (folded past 15 lines), then Allow, Deny and "Deny with a note"; a
// question shows each option with its description and "Answer in your own words". No key buttons stand beside it. The
// outcome is said on the card; a refusal (answered in the pane, gone, held) says why, and the board is read again.
import { h, render } from './dom.js';

/**
 * @param {ReturnType<import('../lib/request.js').requestPlan>} plan
 * @param {{ onAnswer: (choice: any, opts?: { message?: string }) => Promise<{ ok: boolean, refused?: boolean, message: string } | null> }} o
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
    let out;
    try { out = await onAnswer(choice, opts); } catch (e) { out = { ok: false, message: e?.message || 'Could not answer.' }; }
    busy = false;
    if (!out) { disable(false); state.textContent = ''; return; }
    state.className = `request-status ${out.ok ? 'ok' : 'err'}`; state.textContent = out.message;
    // Answered: done. Refused: the reason stays and the buttons come back (the next board read says what it waits on now).
    done = out.ok; disable(done);
  }

  function draw() {
    const head = h('div', { class: 'card-q' }, h('span', { class: 'dot waiting', 'aria-hidden': 'true' }),
      h('span', { class: 'request-label' }, plan.kind === 'question' ? 'Asks you' : 'Asks to'), h('b', {}, plan.title), plan.tool && plan.kind !== 'question' ? h('code', { class: 'request-tool' }, plan.tool) : null);
    if (plan.kind === 'approval') {
      const detail = plan.detail ? h('pre', { class: 'request-detail' }, plan.folded && !full ? plan.folded : plan.detail) : null;
      const more = plan.folded ? h('button', { type: 'button', class: 'link', onclick: () => { full = !full; draw(); } }, full ? 'Fold' : `Show all ${plan.detailLines} lines`) : null;
      const deny = () => answer('deny', note?.trim() ? { message: note.trim() } : {});
      const noteIn = note !== null ? h('input', { type: 'text', class: 'request-note', placeholder: 'Why not, or what to do instead', 'aria-label': 'Note sent with Deny', value: note, oninput: (e) => { note = e.target.value; }, onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); deny(); } } }) : null;
      render(body, head,
        plan.summary ? h('pre', { class: 'request-summary' }, plan.summary) : null, detail, more,
        h('div', { class: 'keys' },
          h('button', { type: 'button', class: 'primary', onclick: () => answer('allow') }, 'Allow'),
          h('button', { type: 'button', class: 'danger', onclick: deny }, 'Deny'),
          note === null ? h('button', { type: 'button', class: 'link', onclick: () => { note = ''; draw(); el.querySelector('.request-note')?.focus(); } }, 'Deny with a note…') : null),
        noteIn);
    } else {
      const q = plan.questions[0];
      const many = plan.questions.length > 1 || q?.multiSelect;
      const words = typing ? h('input', { type: 'text', class: 'request-note', placeholder: 'Your answer', 'aria-label': 'Your answer', onkeydown: (e) => { if (e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); answer({ text: e.target.value.trim() }); } else if (e.key === 'Escape') { typing = false; draw(); } } }) : null;
      render(body, head,
        q ? h('p', { class: 'request-q' }, q.header ? h('span', { class: 'request-head' }, q.header) : null, q.question) : h('p', { class: 'request-q' }, plan.summary),
        many || !q ? h('p', { class: 'request-note-text' }, 'This asks more than one thing: answer it in the session.') : h('div', { class: 'request-opts' }, q.options.map((o) => h('button', { type: 'button', class: 'request-opt', title: o.description ?? o.label, onclick: () => answer({ n: o.n }) },
          h('span', { class: 'n', 'aria-hidden': 'true' }, String(o.n)), h('span', {}, o.label, o.description ? h('span', { class: 'desc' }, ` ${o.description}`) : null)))),
        h('div', { class: 'keys' },
          !many && q ? (typing ? words : h('button', { type: 'button', class: 'link', onclick: () => { typing = true; draw(); el.querySelector('.request-note')?.focus(); } }, 'Answer in your own words…')) : null,
          h('button', { type: 'button', class: 'link', onclick: () => answer('deny') }, 'Dismiss')));
    }
    if (busy || done) disable(true);
  }
  draw();
  el.append(body, state);
  return el;
}
