// Session inbox outcomes shared by the drawer, palette, waiting window and notifications.
export async function sendMessage(ctx, { id, host, name = id, text }) {
  try {
    const r = await ctx.callQuiet('sessions.message', { id, text }, { host });
    const recipient = r?.resolvedTo?.name ?? r?.resolvedTo?.id ?? name;
    if (r?.ok === false && !r.queued) throw new Error(r.error ?? r.why ?? 'delivery failed');
    if (r?.ok === false) ctx.toast(`Queued for ${recipient}. ${r.why ?? 'It will be delivered when the host collects its mailbox.'}`, 'warning', 10_000);
    else if (r?.queuedBehindTurn) ctx.toast(`Queued for ${recipient} after the current turn`, 'info');
    else if (r?.queued) ctx.toast(`Queued for ${recipient}${r.via ? ` via ${r.via}` : ''}`, 'info');
    else ctx.toast(`${r?.resumed === true ? `Resumed ${recipient} in its pane and delivered` : `Delivered to ${recipient}`}${r?.via ? ` via ${r.via}` : ''}`, 'ok');
    if (r?.warning) ctx.toast(r.warning, 'warning', 10_000);
    return r;
  } catch (e) {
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
