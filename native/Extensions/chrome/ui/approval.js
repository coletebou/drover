import { h, render } from './dom.js';
import { normalizeApproval, canQuickApprove, approvalOutcome } from '../lib/approval.js';

/** A short approval gets buttons inline. Review reads the complete request before showing its choices. */
export function approvalControls(item, { getClient, isCurrent, onSettled }) {
  const original = item.approval;
  const el = h('div', { class: 'approval', role: 'group', 'aria-label': 'Grok approval' });
  const state = h('p', { class: 'approval-status', role: 'status' });
  const choices = h('div', { class: 'keys approval-choices' });
  const content = h('div', {});
  let inFlight = false;
  let settled = false;
  const enabled = () => !settled && !inFlight && isCurrent();
  const disable = (disabled) => {
    for (const button of choices.querySelectorAll('button')) button.disabled = disabled;
  };

  function show(approval, review = false) {
    render(content,
      h('p', { class: 'approval-bot' }, `${approval.bot || item.name || 'Grok'}, a Grok bot`),
      h('p', { class: 'approval-text' }, approval.question),
      approval.details ? h('p', { class: 'approval-text' }, approval.details) : null);
    render(choices, review || canQuickApprove(approval)
      ? approval.options.map(({ n, label }) => h('button', { type: 'button', onclick: () => answer(approval.id, n) }, label))
      : h('button', { type: 'button', onclick: load }, 'Review'));
  }

  async function load() {
    if (!enabled()) return;
    inFlight = true;
    disable(true);
    state.textContent = 'Loading approval';
    try {
      const { client } = await getClient();
      if (!isCurrent()) return;
      const full = normalizeApproval(await client.readApproval(original.id));
      if (!isCurrent()) return;
      if (full?.status !== 'pending') { finish('This approval is no longer pending.'); return; }
      show(full, true);
      state.textContent = '';
      choices.querySelector('button')?.focus();
    } catch (err) {
      state.textContent = err.message || 'Could not load the approval.';
    } finally {
      inFlight = false;
      if (!settled) disable(false);
    }
  }

  async function answer(id, n) {
    if (!enabled()) return;
    inFlight = true;
    disable(true);
    state.textContent = 'Recording decision';
    try {
      const { client } = await getClient();
      if (!isCurrent()) return;
      const result = await client.answerApproval(id, n, globalThis.__droverSafari ? 'safari' : 'chrome');
      if (isCurrent()) finish(approvalOutcome(result));
    } catch (err) {
      if (!isCurrent()) return;
      if ([404, 409].includes(err.status)) finish(err.message);
      else state.textContent = err.message || 'Could not record the decision.';
    } finally {
      inFlight = false;
      if (!settled) disable(false);
    }
  }

  function finish(message) {
    settled = true;
    render(choices);
    state.textContent = message;
    onSettled();
  }

  show(original);
  return render(el, content, choices, state,
    item.moreApprovals ? h('p', { class: 'muted' }, `${item.moreApprovals} more waiting`) : null);
}
