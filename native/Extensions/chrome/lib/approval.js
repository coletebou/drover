import { safeMessage } from './api.js';

/** The bot's words and choices are displayed verbatim as text. */
export function normalizeApproval(raw) {
  if (typeof raw?.id !== 'string' || !raw.id || typeof raw.question !== 'string' || !raw.question.trim()) return null;
  const options = raw.options;
  if (!Array.isArray(options) || options.length < 2 || options.length > 4
    || options.some((o) => !Number.isInteger(o?.n) || typeof o.label !== 'string' || !o.label.trim())
    || new Set(options.map((o) => o.n)).size !== options.length) return null;
  return {
    id: raw.id, bot: typeof raw.botName === 'string' ? raw.botName : typeof raw.bot === 'string' ? raw.bot : '',
    kind: raw.kind, status: raw.status,
    question: raw.question, options: options.map(({ n, label }) => ({ n, label })),
    details: typeof raw.details === 'string' ? raw.details : '',
    complete: raw.complete === true,
  };
}

export function canQuickApprove(approval) {
  return approval?.complete === true && !approval.details && approval.kind !== 'post';
}

export function approvalOutcome(result) {
  if (result?.status !== 'decided') return 'Could not confirm the decision.';
  if (result.outcome?.ok === true) return 'Decision recorded. Posted.';
  if (result.outcome?.ok === false) return safeMessage(result.outcome.error) || 'Decision recorded. The post failed.';
  if (result.outcome?.running || result.outcome?.unknown) return 'Decision recorded. Posting is unconfirmed.';
  if (result.delivery?.ok === false) return safeMessage(result.delivery.error) || 'Decision recorded. Delivery to the bot failed.';
  return result.delivery?.queued ? 'Decision recorded and queued for the bot.' : 'Decision recorded.';
}
