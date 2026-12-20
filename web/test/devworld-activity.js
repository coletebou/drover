// The dev world's "one session" layer (docs/specs/2026-12-20-one-session.md): what a daemon with hooks and live
// activity answers, played for the dev world's pretend sessions so clients can be built and tried against it before
// (and beside) the daemon that reports it. test/devworld.js runs it as a small proxy in front of the world's daemon:
//
//   - every session row (sessions.list, sessions.get), board strip (native.board and `board` events) and window
//     agent (tmux.windows) of a scripted agent carries `activity`: working with its tool in flight, needs-you with an
//     approval request (a multi-line command as its detail) or a question request (three options with descriptions),
//     idle with a background job, an error, and a window with no engine;
//   - sessions.answer { request, decision | answers } answers that request by id: it presses the matching key in the
//     agent's pane (the fake agent then writes the tool's result and its reply to the transcript, as Claude does when
//     the hook answers) and the request goes; a request that is not waiting any more is refused;
//   - sessions.interrupt stops a working agent (idle, "interrupted" in its transcript);
//   - sessions.message says how it went (`via`): typed for "/..." text and for the window agent, inbox (with
//     queuedBehindTurn while it works) otherwise, and refuses a send to a session that waits on a request
//     (refused: "request", with the request) unless force;
//   - SSE topic `activity`: { host, id, activity } whenever one changes; GET /api/ops lists sessions.interrupt.
//
// Everything else goes to the daemon untouched. An agent this layer does not script is the daemon's alone. Pure
// state (ActivityWorld) and the proxy (startActivityProxy) are separate: test/ui-devworld.test.js drives the first
// with fakes. Synthetic text only.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';

const iso = (ms) => new Date(ms).toISOString();
const rqId = (...parts) => `rq_${createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 10)}`;

/** The approval the dialog agent asks for: what its pane shows, with the whole command as the detail. */
export const APPROVAL = {
  kind: 'approval', tool: 'Bash', title: 'Bash command', summary: 'npm test',
  detail: ['npm test -- --test-reporter=spec \\', '  --test-name-pattern="parser|lexer" \\', '  test/parser.test.js test/lexer.test.js', '', '# Run the unit tests (the pane shows it as "npm test")'].join('\n'),
  choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }],
};
/** The question agent's AskUserQuestion: its three options as the pane numbers them (the fourth, "Type something", is free text). */
export const QUESTION = {
  kind: 'question', tool: 'AskUserQuestion', title: 'Question', summary: 'Should the review cover the test fixtures too?',
  questions: [{ question: 'Should the review cover the test fixtures too?', header: 'Fixtures', multiSelect: false, options: [
    { label: 'Yes, all of them (Recommended)', description: 'Review every fixture file under test/fixtures' },
    { label: 'Only the new ones', description: 'The three fixtures this branch adds' },
    { label: 'No, skip fixtures', description: 'Review the source and the tests only' },
  ] }],
};
/** What the working agent runs, in turn (the fake agent's busy loop: a call every 6 s). */
const BUSY_TOOLS = [{ name: 'Read', summary: 'src/parser.js' }, { name: 'Grep', summary: '"tokenize" in src' }, { name: 'Bash', summary: 'npm run build' }];

/**
 * The scripted agents' live state. Agents: { id, name, host, script: 'dialog'|'question'|'busy'|'idle'|'error'|'window',
 * kind: 'session'|'window', tmux? }. Inputs: observe(id, { dialog, busy }) from the pane and the registry (the poller in
 * devworld.js). Effects are injected: press(agent, key) types a key into its pane, type(agent, text) types a line,
 * note(agent, record) appends a transcript record. Emits 'activity' ({ host, id, activity }) when one changes.
 */
export class ActivityWorld extends EventEmitter {
  constructor({ now = () => Date.now(), press = async () => {}, type = async () => {}, note = () => {}, startedAt, front = null } = {}) {
    super();
    this.front = front;   // the daemon's own host name: rows of it say "local" or carry no host
    this.now = now; this.press = press; this.type = type; this.note = note;
    this.startedAt = startedAt ?? now();
    this.agents = new Map();   // `${host}|${id}` -> agent
  }
  add(a) {
    const agent = { kind: 'session', ...a, dialog: a.script === 'dialog' || a.script === 'question', busy: false, run: 1, answeredAt: 0, interruptedAt: 0, typedAt: 0, last: null };
    this.agents.set(`${a.host}|${a.id}`, agent);
    if (a.tmux) this.agents.set(`${a.host}|${a.tmux}`, agent);
    return agent;
  }
  /** The agent a request names: by its id or window target, on the host named (the front host when none is, or "local"). */
  find(host, id) { return id ? this.agents.get(`${!host || host === 'local' ? this.front : host}|${id}`) ?? null : null; }
  list() { return [...new Set(this.agents.values())]; }
  /** What the pane and the registry show now: a dialog drawn (a new one is a new request), the registry busy. */
  observe(id, { host, dialog, busy } = {}) {
    const a = this.list().find((x) => x.id === id && (!host || x.host === host)); if (!a) return;
    if (dialog !== undefined) {
      if (dialog && !a.dialog && this.now() - a.answeredAt > 1500) a.run++;
      if (dialog && this.now() - a.answeredAt < 1500) return;   // the answered dialog, not redrawn yet
      a.dialog = Boolean(dialog);
    }
    if (busy !== undefined) a.busy = Boolean(busy);
    this.refresh();
  }
  /** The request an agent waits on now, or null. */
  requestOf(a) {
    if (!a.dialog || (a.script !== 'dialog' && a.script !== 'question')) return null;
    const base = a.script === 'dialog' ? APPROVAL : QUESTION;
    const id = rqId(a.host, a.id, a.run);
    return { id, ...structuredClone(base), askedAt: iso(a.shownAt ?? this.now()), via: 'hook', answer: 'hook', hash: id, keys: a.script === 'dialog' ? ['1', '2', '3', 'Enter', 'Escape'] : ['1', '2', '3', '4', 'Enter', 'Escape'] };
  }
  /** The state an agent is in, and since when (kept across ticks: `since` moves only when the state does). */
  activityOf(a) {
    const now = this.now();
    const hooks = a.kind !== 'window';
    let state, extra = {};
    const req = this.requestOf(a);
    const interrupted = now - a.interruptedAt < 45_000;
    if (req) { state = 'needs-you'; extra.request = req; }
    else if (a.script === 'error') { state = 'error'; extra.error = { kind: 'limit', text: 'usage limit reached: resets at 14:00' }; }
    else if (a.script === 'window') state = now - a.typedAt < 3000 ? 'working' : 'idle';
    else if (now - a.answeredAt < 2500 || (a.busy && !interrupted) || (a.script === 'busy' && !interrupted)) {
      state = 'working';
      if (a.script === 'busy') {
        const step = Math.floor((now - this.startedAt) / 6000);
        extra.tool = { ...BUSY_TOOLS[step % 3], startedAt: iso(this.startedAt + step * 6000) };
        extra.turn = { startedAt: iso(this.startedAt), prompt: 'Make the demo parser keep line numbers in its errors, then run the tests.' };
      } else if (now - a.answeredAt < 2500) extra.tool = a.script === 'dialog' ? { name: 'Bash', summary: 'npm test', startedAt: iso(a.answeredAt) } : null;
      else extra.tool = { name: 'Bash', summary: 'echo the message', startedAt: iso(now) };
      if (!extra.tool) delete extra.tool;
    } else { state = 'idle'; if (a.script === 'idle' && !interrupted) extra.background = 1; }
    const sig = JSON.stringify([state, extra.request?.id ?? null, extra.tool?.name ?? null, extra.tool?.summary ?? null, extra.background ?? 0]);
    if (!a.last || a.last.sig !== sig) {
      if (a.last?.state !== state || !a.since) a.since = now;
      if (req && !a.shownAt) a.shownAt = now;
      if (!req) a.shownAt = null;
      a.last = { sig, state };
    }
    return { state, since: iso(a.since), source: hooks ? 'hook' : 'screen', ...extra, ...(hooks ? { hooks: true } : {}) };
  }
  /** Recompute every agent; emit the ones that changed. */
  refresh() {
    for (const a of this.list()) {
      const before = a.last?.sig;
      const act = this.activityOf(a);
      if (a.last.sig !== before) this.emit('activity', { host: a.host, id: a.id, activity: act });
    }
  }

  // ------------------------------------------------------------ the ops
  /** sessions.answer { id, request, decision | answers | text | choice }: the request's key into its pane. */
  async answer({ id, host, request, decision, answers, text, choice, message }) {
    const a = this.find(host, id);
    const r = a ? this.requestOf(a) : null;
    if (!r || r.id !== request) return { ok: false, refused: true, reason: 'that request is not waiting any more: it was answered elsewhere, or in the pane' };
    let key;
    if (r.kind === 'approval') {
      if (decision !== 'allow' && decision !== 'deny') return { ok: false, refused: true, reason: `not a decision: ${decision}` };
      key = decision === 'allow' ? '1' : 'Escape';
    } else {
      const q = r.questions[0];
      const said = answers && typeof answers === 'object' ? [answers[q.question]].flat()[0] : text ?? null;
      const n = choice != null ? Number(choice) : q.options.findIndex((o) => o.label === said) + 1;
      key = n >= 1 && n <= q.options.length ? String(n) : '4';   // anything else is "Type something"
    }
    a.dialog = false; a.answeredAt = this.now();
    await this.press(a, key);
    if (decision === 'deny' && message) this.note(a, { type: 'user', message: { role: 'user', content: `[Denied with a note] ${message}` } });
    this.refresh();
    return { ok: true, via: 'hook', request, ...(decision ? { decision } : {}), key };
  }
  /** sessions.interrupt { id }: ends a working agent's turn. */
  async interrupt({ id, host }) {
    const a = this.find(host, id);
    if (!a) return null;
    if (this.activityOf(a).state !== 'working') return { ok: false, reason: `${a.name} is not working` };
    a.interruptedAt = this.now(); a.answeredAt = 0;
    await this.press(a, 'Escape');
    this.note(a, { type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } });
    this.refresh();
    return { ok: true, via: 'keys' };
  }
  /**
   * sessions.message { id, text, force }: typed for "/..." text and the window agent, and then refused while a request
   * waits (unless force: never typed into it); else null, so the daemon delivers it (its inbox: a plain message to a
   * waiting session still queues, decorateSend names the request in waitingOn).
   */
  async message({ id, host, text, force }) {
    const a = this.find(host, id);
    if (!a) return null;
    const req = this.requestOf(a);
    const s = String(text ?? '');
    if (a.kind === 'window' || s.trimStart().startsWith('/')) {
      if (req && !force) return { ok: false, refused: 'request', request: req, reason: `${a.name} waits on ${req.kind === 'question' ? 'a question' : 'an approval'}: answer it first` };
      await this.type(a, s);
      if (a.kind === 'window') a.typedAt = this.now();
      else this.note(a, { type: 'user', message: { role: 'user', content: `<command-name>${s.trim().split(/\s+/)[0]}</command-name>\n<command-args>${s.trim().split(/\s+/).slice(1).join(' ')}</command-args>` } }), this.note(a, { type: 'user', message: { role: 'user', content: `<local-command-stdout>${s.trim().split(/\s+/)[0]} ran (dev world)</local-command-stdout>` } });
      this.refresh();
      return { ok: true, via: 'typed' };
    }
    return null;
  }
  /** What the daemon's own delivery result says once this layer adds how it went. */
  decorateSend({ id, host }, r) {
    const a = this.find(host, id);
    if (!a || !r || r.refused) return r;
    const req = this.requestOf(a);
    return { ...r, via: r.via ?? 'inbox', ...(this.activityOf(a).state === 'working' ? { queuedBehindTurn: true } : {}), ...(req ? { waitingOn: { id: req.id, kind: req.kind, tool: req.tool, summary: req.summary } } : {}) };
  }
  /** A row (session, strip or window agent) of `host`, with the activity of the agent it is, if scripted. */
  decorate(row, host, ids = [row?.sessionId, row?.id, row?.tmux, row?.target]) {
    if (!row || typeof row !== 'object') return row;
    const a = ids.map((i) => this.find(host, i)).find(Boolean);
    if (!a) return row;
    const act = this.activityOf(a);
    return { ...row, activity: act };
  }
  /** native.board's result (or a `board` event): every scripted strip with its activity and lane; the window agent added when missing. */
  decorateBoard(b, front) {
    if (!b || !Array.isArray(b.strips)) return b;
    const strips = b.strips.map((s) => {
      const d = this.decorate(s, s.host ?? front);
      if (d === s) return s;
      const st = d.activity.state;
      // As a daemon that reports activity builds a strip: out of needs-you, the last dialog read is not on it.
      if (st !== 'needs-you') for (const k of ['ask', 'dialog', 'hash', 'keys', 'answer', 'held', 'heldFrom']) delete d[k];
      if (st !== 'needs-you' && d.screen === 'dialog') d.screen = null;
      return { ...d, lane: st === 'needs-you' ? 'wait' : st === 'working' ? 'work' : 'idle', ...(d.activity.request ? { answer: 'request', kind: s.kind, headline: d.activity.request.kind === 'question' ? `asks: ${d.activity.request.summary}` : `asks to run ${d.activity.request.tool}: ${d.activity.request.summary}` } : {}) };
    });
    for (const a of this.list()) {
      const local = (h) => (!h || h === 'local' ? this.front : h);
      if (a.kind !== 'window' || strips.some((s) => local(s.host) === a.host && (s.tmux === a.tmux || s.id === a.tmux))) continue;
      const act = this.activityOf(a);
      const asNamed = b.strips.some((s) => s.host === 'local') && a.host === this.front ? 'local' : a.host;   // as this board names hosts
      strips.push({ key: `${asNamed}|${a.tmux}`, id: a.tmux, name: a.name, host: asNamed, engine: null, lane: act.state === 'working' ? 'work' : 'idle', status: act.state, kind: 'window', tmux: a.tmux, headline: 'a CLI with no engine Drover knows', tail: ['demo-cli> '], since: act.since, activity: act, identity: { title: a.name, host: a.host, window: a.tmux } });
    }
    return { ...b, strips };
  }
}

// ------------------------------------------------------------ the proxy
const readBody = (req) => new Promise((resolve, reject) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject); });
const parse = (buf) => { try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { return null; } };

/**
 * A proxy on `port` (loopback) in front of the daemon on `upstream`: the ops above from `world`, everything else
 * forwarded as it came (the token travels in the client's own Authorization header). front: the daemon's own host
 * name (rows of it may carry no host). Returns { server, close() }.
 */
export async function startActivityProxy({ port, upstream, world, front }) {
  world.front ??= front;
  const streams = new Set();   // { res, topics: Set | null }
  world.on('activity', (ev) => {
    const line = `event: activity\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const s of streams) if (!s.topics || s.topics.has('activity')) { try { s.res.write(line); } catch { streams.delete(s); } }
  });
  /** The request (method, url, headers) sent on to the daemon with body; resolves with its response, or { error }. */
  const forward = (req, body) => new Promise((resolve) => {
    const up = http.request({ host: '127.0.0.1', port: upstream, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${upstream}`, ...(body ? { 'content-length': body.length } : {}) } }, (r) => resolve(r));
    up.on('error', (e) => resolve({ error: e }));
    if (body) up.end(body); else up.end();
  });
  const hostOf = (args) => (args?.host && args.host !== 'local' ? args.host : front);
  const send = (res, code, obj) => { const s = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' }); res.end(s); };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const op = req.method === 'POST' && url.pathname.startsWith('/api/op/') ? url.pathname.slice(8) : null;
      const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : null;
      const args = op ? parse(body) ?? {} : null;
      const host = op ? hostOf(args) : null;
      // The ops this layer answers itself, for the agents it scripts (the token is checked by the daemon first).
      if (op && ['sessions.answer', 'sessions.interrupt', 'sessions.message'].includes(op) && world.find(host, args.id)) {
        const auth = await forward({ method: 'POST', url: '/api/op/host.identity', headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' } }, Buffer.from('{}'));
        if (auth.error || auth.statusCode === 401) { auth.resume?.(); send(res, 401, { ok: false, error: 'unauthorized' }); return; }
        auth.resume();
        const a = { ...args, host };
        let r = null;
        if (op === 'sessions.answer' && args.request) r = await world.answer(a);
        else if (op === 'sessions.interrupt') r = await world.interrupt(a);
        else if (op === 'sessions.message') r = await world.message(a);
        if (r) { send(res, 200, { ok: true, result: r }); return; }
      }
      const up = await forward(req, body);
      if (up.error) { send(res, 502, { ok: false, error: `dev world proxy: ${up.error.message}` }); return; }
      // The stream: the daemon's events as they come, whole, with this layer's activity events between them.
      if (url.pathname === '/api/stream') {
        res.writeHead(up.statusCode, up.headers);
        const topics = url.searchParams.get('topics') ? new Set(url.searchParams.get('topics').split(',')) : null;
        const me = { res, topics };
        if (up.statusCode === 200) streams.add(me);
        let buf = '';
        up.setEncoding('utf8');
        up.on('data', (chunk) => {
          buf += chunk;
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            let ev = buf.slice(0, i + 2); buf = buf.slice(i + 2);
            // A board event carries native.board's result: its scripted strips get their activity here too.
            const m = ev.match(/^event: board\ndata: (.*)\n\n$/s);
            if (m) { const b = parse(Buffer.from(m[1])); if (b) ev = `event: board\ndata: ${JSON.stringify(world.decorateBoard(b, front))}\n\n`; }
            // A daemon that reports activity itself: for the agents scripted here, this layer's word is the one that counts.
            const act = ev.match(/^event: activity\ndata: (.*)\n\n$/s);
            if (act) { const e = parse(Buffer.from(act[1])); if (e && world.find(e.host ?? front, e.id)) continue; }
            try { res.write(ev); } catch { /* closed */ }
          }
        });
        up.on('end', () => { streams.delete(me); res.end(); });
        req.on('close', () => { streams.delete(me); up.destroy(); });
        return;
      }
      const chunks = []; for await (const c of up) chunks.push(c);
      let out = Buffer.concat(chunks);
      const decorateOp = op && ['sessions.list', 'sessions.get', 'native.board', 'tmux.windows', 'sessions.message'].includes(op);
      if ((decorateOp || url.pathname === '/api/ops') && up.statusCode === 200) {
        const j = parse(out);
        if (j && url.pathname === '/api/ops' && Array.isArray(j.ops)) { for (const o of ['sessions.interrupt']) if (!j.ops.includes(o)) j.ops.push(o); out = Buffer.from(JSON.stringify(j)); }
        else if (j?.ok && j.result != null) {
          const r = j.result;
          if (op === 'sessions.list' && Array.isArray(r.sessions)) j.result = { ...r, sessions: r.sessions.map((s) => world.decorate(s, host)) };
          else if (op === 'sessions.get') j.result = world.decorate(r, host, [args.id, r.sessionId, r.id]);
          else if (op === 'native.board') j.result = world.decorateBoard(r, front);
          else if (op === 'tmux.windows' && Array.isArray(r)) j.result = r.map((w) => (w.agent ? { ...w, agent: world.decorate(w.agent, host, [w.agent.sessionId, w.target]) } : world.decorate(w, host, [w.target])));
          else if (op === 'sessions.message') j.result = world.decorateSend({ id: args.id, host }, r);
          out = Buffer.from(JSON.stringify(j));
        }
      }
      const headers = { ...up.headers, 'content-length': out.length }; delete headers['transfer-encoding'];
      res.writeHead(up.statusCode, headers);
      res.end(out);
    } catch (e) { try { send(res, 500, { ok: false, error: `dev world proxy: ${e.message}` }); } catch { /* sent */ } }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { server, close: () => new Promise((r) => { for (const s of streams) { try { s.res.end(); } catch { /* gone */ } } server.close(() => r()); server.closeAllConnections?.(); }) };
}
