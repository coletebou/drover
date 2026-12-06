// Balance the daemon's reference count when the target or connection changes during a follow request.
export function followSession() {
  let wanted = null;
  let active = null;
  let starting = null;
  const same = (a, b) => a?.client === b?.client && a?.id === b?.id;

  function stop() {
    if (!active) return;
    const { client, id } = active;
    active = null;
    void client.follow(id, false); // fetch with keepalive starts synchronously, including on pagehide
  }

  async function reconcile() {
    if (starting || same(wanted, active)) return;
    stop();
    if (!wanted) return;
    const current = wanted;
    starting = current;
    const ok = await current.client.follow(current.id, true);
    starting = null;
    if (ok) active = current;
    if (!same(wanted, current)) reconcile();
  }

  return {
    get active() { return Boolean(active && same(active, wanted)); },
    update(client, id) {
      wanted = client && id ? { client, id } : null;
      reconcile();
    },
    close() {
      wanted = null;
      stop();
    },
  };
}
