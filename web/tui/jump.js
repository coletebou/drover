// `a` in the agent frame: put the owner's own tmux client on an agent's terminal. Same machine and the TUI runs inside
// tmux: switch-client to its window, then select-pane. In the manager popup (a nested client of the owner's server)
// the client to move is the one the popup floats over, and the popup closes after. Another machine: a new tmux window
// running `ssh -t <host> tmux attach-session -t <window>`. Not inside tmux: the command to run, as a toast and on the
// clipboard. jumpPlan and popupClient are pure; tests in test/tui-herd.test.js.

const SAFE_HOST = /^[A-Za-z0-9_.@-]{1,120}$/;
const SAFE_TARGET = /^[A-Za-z0-9_.:@%$+-]{1,160}$/;
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * The steps of a jump: { steps: [tmux argv, ...], command (what to run by hand), hide (close the popup after), error? }.
 *   where   { window: 'work:@12', pane: '%40' | null, name }
 *   remote  the host to ssh to when the agent is on another machine, else null
 *   inTmux  the TUI runs inside tmux (TMUX is set)
 *   popup   { client, session } of the owner's client the manager popup floats over, or null outside a popup
 */
export function jumpPlan({ where, remote = null, inTmux = false, popup = null }) {
  const win = where?.window;
  if (!win || !SAFE_TARGET.test(win)) return { steps: [], command: null, hide: false, error: 'no tmux window to jump to' };
  const pane = where.pane && SAFE_TARGET.test(where.pane) ? where.pane : null;
  if (remote) {
    if (!SAFE_HOST.test(remote)) return { steps: [], command: null, hide: false, error: `not a host name: ${remote}` };
    const command = `ssh -t ${remote} tmux attach-session -t ${q(win)}`;
    if (!inTmux) return { steps: [], command, hide: false };
    const name = `${remote}:${String(where.name ?? win).replace(/[^A-Za-z0-9_.:@-]/g, '').slice(0, 30) || win}`;
    // In the popup a new window would land in the manager's own session: it goes in the session the owner looks at.
    return { steps: [['new-window', ...(popup?.session ? ['-t', `${popup.session}:`] : []), '-n', name, command]], command, hide: Boolean(popup) };
  }
  const command = `tmux attach-session -t ${q(win)}`;
  if (!inTmux) return { steps: [], command, hide: false };
  const steps = [['switch-client', ...(popup?.client ? ['-c', popup.client] : []), '-t', win]];
  if (pane) steps.push(['select-pane', '-t', pane.startsWith('%') ? pane : `${win}.${pane}`]);
  return { steps, command, hide: Boolean(popup) };
}

/**
 * The owner's client under the popup, from `list-clients -F '#{client_name}\t#{session_name}\t#{client_activity}'`:
 * not one attached to a manager session (that is the popup's own), the one on the session the popup was opened from
 * when there is one, else the most recently active. { client, session } or null.
 */
export function popupClient(listOut, { fromSession = null, isManager = (n) => n === 'drover-manager' || String(n).startsWith('drover-manager-') } = {}) {
  const rows = String(listOut ?? '').split('\n').map((l) => l.split('\t')).filter((r) => r[0] && r[1] && !isManager(r[1])).map(([client, session, act]) => ({ client, session, act: Number(act) || 0 }));
  if (!rows.length) return null;
  const pick = (fromSession && rows.filter((r) => r.session === fromSession).sort((a, b) => b.act - a.act)[0]) || rows.sort((a, b) => b.act - a.act)[0];
  return { client: pick.client, session: pick.session };
}
