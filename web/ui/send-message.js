// Session inbox outcomes shared by the drawer, palette, waiting window and notifications.
// sessions.message picks the transport itself (docs/specs/2026-12-20-one-session.md) and says which in `via`; a send
// to a session that waits on a request (an approval, a question) is refused with that request, never typed into it.
// A refusal throws an Error with `refused` (true, or "request") and `result` (the daemon's answer), so a caller keeps
// its draft. quiet: no toast for a delivery (the drawer shows it as a receipt on the sent turn); failures still toast,
// except a refusal in quiet mode and an error untoasted(e) claims (the drawer's fallback for a window target).
export async function sendMessage(ctx, { id, host, name = id, text, force, via }, { quiet = false, untoasted = null } = {}) {
  try {
    const r = await ctx.callQuiet('sessions.message', { id, text, ...(force ? { force: true } : {}), ...(via ? { via } : {}) }, { host });
    const recipient = r?.resolvedTo?.name ?? r?.resolvedTo?.id ?? name;
    if (r?.refused) {
      const e = new Error(r.reason ?? (r.request ? `${recipient} waits on a request: answer it first` : 'refused'));
      e.refused = r.refused; e.result = r; e.quiet = quiet;
      throw e;
    }
    if (r?.ok === false && !r.queued) throw new Error(r.error ?? r.why ?? 'delivery failed');
    if (quiet) return r;
    if (r?.ok === false) ctx.toast(`Queued for ${recipient}. ${r.why ?? 'It will be delivered when the host collects its mailbox.'}`, 'warning', 10_000);
    else if (r?.queuedBehindTurn) ctx.toast(`Queued for ${recipient} after the current turn`, 'info');
    else if (r?.queued) ctx.toast(`Queued for ${recipient}${r.via ? ` via ${r.via}` : ''}`, 'info');
    else ctx.toast(`Delivered to ${recipient}${r?.via ? ` via ${r.via}` : ''}`, 'ok');
    if (r?.warning) ctx.toast(r.warning, 'warning', 10_000);
    return r;
  } catch (e) {
    // A refusal the drawer shows itself (the request panel, or the reason with "Send anyway"): no toast on top.
    if ((e.refused && e.quiet) || untoasted?.(e)) throw e;
    const matches = Array.isArray(e.elsewhere) ? e.elsewhere.filter((s) => s?.id && (s.route ?? s.host)) : [];
    if (matches.length === 1) {
      const { id, name, engine, route, host } = matches[0];
      const label = host ?? route;
      ctx.toast(`${e.message}\nClick to open ${name ?? id} on ${label}, then resend your message.`, 'error', 10_000,
        { onClick: () => ctx.open({ kind: 'session', id, name, engine, host: route ?? host, focusComposer: true }) });
    } else {
      const hint = matches.length > 1 || /resend with/i.test(e.message) ? '\nOpen the session on the host shown and resend your message.' : '';
      ctx.toast(`${e.message}${hint}`, 'error');
    }
    throw e;
  }
}

/** "session not found" for a window target from a daemon that predates window ids in sessions.message. */
export const notFound = (e) => e?.status === 404 || /session not found|no such session|unknown session|not a live session/i.test(String(e?.message ?? ''));
