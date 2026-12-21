// agents.* (core/agents.js): one agent, one send. A private tmux server (its own TMUX_TMPDIR, no TMUX variable), a
// fake Claude registry whose sessions run in its panes, and a fake inbox socket per session; nothing here reaches
// the user's tmux, sessions or hosts.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, readFile, utimes } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasTmux, startPrivateTmux } from './private-tmux.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-agents-'));
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), '');
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
const bin = path.join(tmp, 'bin');
await mkdir(bin);
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
await chmod(path.join(bin, 'claude'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const api = await import('../core/api.js');
const { dispatch, targetSpellings, _sessionLookup } = api;
const tmuxMod = await import('../core/tmux.js');
const claude = await import('../core/claude.js');
const reports = await import('../core/agent-reports.js');
const { capture, screenHash } = tmuxMod;

const IDLE = '\n All 12 tests pass.\n\n────────────────────────────────\n❯ \n────────────────────────────────\n  ? for shortcuts\n';
const BUSY = '\n Running the suite\n\n✻ Working… (12s · esc to interrupt)\n';
const PERMISSION = '\n Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for npm commands\n   3. No, and tell Claude what to do differently (esc)\n\n Esc to cancel\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('real tmux: agents.* reach an agent by one rule set, whatever names it and whatever channel carries it', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let server, tdir, tmuxCmd, n = 0;
  const SESSION = 'drover-agents-test';
  const servers = [];
  before(async () => {
    server = await startPrivateTmux({ prefix: 'droverag-', session: SESSION, sessionArgs: ['-x', '120', '-y', '40'] });
    ({ dir: tdir, tmux: tmuxCmd } = server);
  });
  after(async () => { for (const s of servers) s.close(); await server?.stop(); });

  /**
   * An agent in its own window: a pane that draws `screen` and logs every byte typed into it; with `sid`, a Claude
   * registry entry for a session running there (the pane's own process is its pid, so it is alive), an inbox socket
   * that records what is delivered (inbox: false leaves the socket path dangling, null lists none), and a transcript.
   */
  const agent = async ({ screen = IDLE, sid = null, status = 'idle', inbox = true, lines = null, marker } = {}) => {
    const name = `a${++n}`;
    const log = path.join(tdir, `${name}.keys`), script = path.join(tdir, `${name}.cjs`);
    await writeFile(log, '');
    await writeFile(script, `const fs = require('node:fs'); process.stdout.write(${JSON.stringify(screen)}); process.stdin.setRawMode?.(true); process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(log)}, b)); setInterval(() => {}, 1000);`);
    assert.equal(tmuxCmd(['new-window', '-d', '-t', SESSION, '-n', name, process.execPath, script]).status, 0);
    const [winId, paneId, panePid, index] = tmuxCmd(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{window_id} #{pane_id} #{pane_pid} #{window_index}']).stdout.trim().split(' ');
    const want = marker ?? screen.trim().split('\n').at(-1).trim();
    let drawn = false;
    for (let i = 0; i < 200 && !(drawn = (await capture(`${SESSION}:${name}`, { lines: 60 })).includes(want)); i++) await sleep(50);
    // A test that went on before its screen was drawn would read another screen than it means to (a busy box).
    assert.ok(drawn, `${name}'s screen was not drawn within 10 s`);
    const got = [];
    let sock = null;
    if (sid && inbox !== null) {
      sock = path.join(tdir, `${name}.sock`);
      if (inbox) {
        const srv = createServer((c) => { let buf = ''; c.on('data', (d) => { buf += d; }); c.on('end', () => { for (const l of buf.split('\n').filter(Boolean)) got.push(JSON.parse(l)); }); });
        await new Promise((r) => srv.listen(sock, r));
        servers.push(srv);
      }
    }
    const cwd = path.join(tdir, name);
    if (sid) {
      await mkdir(cwd, { recursive: true });
      await writeFile(path.join(tmp, 'claude', 'sessions', `${panePid}.json`), JSON.stringify({ pid: Number(panePid), sessionId: sid, cwd, name, status, statusUpdatedAt: Date.now() - 60_000, startedAt: new Date(Date.now() - 3600_000).toISOString(), tmux: `${SESSION}:${winId}.${paneId}`, ...(sock ? { messagingSocketPath: sock } : {}) }));
      if (lines) { const file = claude.transcriptPath(cwd, sid); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n'); }
    }
    return {
      name, sid, window: `${SESSION}:${winId}`, target: `${SESSION}:${index}`, pane: paneId, cwd,
      typed: async () => { await sleep(350); return readFileSync(log, 'utf8'); },
      inbox: async () => { await sleep(150); return got.filter((f) => f.type === 'user').map((f) => (typeof f.message.content === 'string' ? f.message.content : JSON.stringify(f.message.content))); },
    };
  };
  const uuid = (k) => `${String(k).repeat(8)}-${String(k).repeat(4)}-4${String(k).repeat(3)}-8${String(k).repeat(3)}-${String(k).repeat(12)}`;

  test('a plain message goes through the inbox, whether the agent is named by id, by name or by its tmux window', async () => {
    const a = await agent({ sid: uuid(1) });
    const byId = await dispatch('agents.send', { id: a.sid, text: 'status?' });
    assert.deepEqual([byId.ok, byId.via, byId.agent.state, byId.agent.engine], [true, 'inbox', 'idle', 'claude'], JSON.stringify(byId));
    const byWindow = await dispatch('agents.send', { id: a.target, text: 'and the window?' });
    assert.deepEqual([byWindow.ok, byWindow.via, byWindow.agent.id], [true, 'inbox', a.sid], 'a window that holds a known session is that session');
    const byPane = await dispatch('agents.send', { id: a.pane, text: 'and the pane?' });
    assert.equal(byPane.via, 'inbox');
    const byName = await dispatch('agents.send', { id: a.name, text: 'and the name?' });
    assert.equal(byName.via, 'inbox');
    const got = await a.inbox();
    assert.equal(got.length, 4);
    assert.match(got[0], /status\?/);
    assert.equal(await a.typed(), '', 'nothing was typed into its terminal');
  });

  test('a slash command is typed into the terminal, where commands run; // sends the words; via inbox is honoured', async () => {
    const a = await agent({ sid: uuid(2) });
    const cmd = await dispatch('agents.send', { id: a.sid, text: '/compact' });
    assert.deepEqual([cmd.ok, cmd.via, cmd.command], [true, 'pane', '/compact'], JSON.stringify(cmd));
    assert.match(await a.typed(), /\/compact\r$/);
    assert.deepEqual(await a.inbox(), []);
    const words = await dispatch('agents.send', { id: a.sid, text: '//compact is the command I mean' });
    assert.deepEqual([words.via, words.command], ['inbox', undefined]);
    const asText = await dispatch('agents.send', { id: a.sid, text: '/model opus', via: 'inbox' });
    assert.equal(asText.via, 'inbox'); assert.match(asText.note, /plain words/);
    const got = await a.inbox();
    assert.match(got[0], /\/compact is the command I mean/); assert.doesNotMatch(got[0], /\/\/compact/);
    assert.match(got[1], /\/model opus/);
  });

  test('a dialog on screen: a message waits in the inbox, with what it asks; what would be typed over it is refused unless forced', async () => {
    const a = await agent({ sid: uuid(3), screen: PERMISSION, status: 'busy' });
    // Rule 1: a plain message is delivered through the inbox and the result says the agent is blocked, as a refusal would.
    // queue: true (what the inbox needed before) and naming the inbox change nothing.
    for (const extra of [{}, { via: 'inbox' }, { queue: true }]) {
      const r = await dispatch('agents.send', { id: a.sid, text: 'after you answer: run the suite', ...extra });
      const label = JSON.stringify(extra);
      assert.deepEqual([r.ok, r.refused, r.via, r.queued, r.blocked, r.agent.state], [true, undefined, 'inbox', true, true, 'blocked'], `${label} ${JSON.stringify(r)}`);
      assert.equal(r.ask.text, 'Do you want to proceed?', label);
      assert.deepEqual([r.answer, r.keys.includes('1'), typeof r.hash, r.dialog.question], ['keys', true, 'string', 'Do you want to proceed?'], label);
      assert.match(r.hint, /agents\.answer/, label);
    }
    assert.equal((await a.inbox()).length, 3);
    assert.equal(await a.typed(), '', 'nothing typed over the dialog');
    // Rule 4: the terminal named by the caller is refused, and the refusal names the inbox as the way that waits.
    const pane = await dispatch('agents.send', { id: a.sid, text: 'yes do it', via: 'pane' });
    assert.deepEqual([pane.ok, pane.refused, pane.blocked, pane.via, pane.ask.text], [false, true, true, 'pane', 'Do you want to proceed?'], JSON.stringify(pane));
    assert.match(pane.hint, /force: true/); assert.match(pane.hint, /via: "inbox"/);
    // Rule 2: a slash command only runs typed, so it is refused, and the inbox is not offered for it.
    const cmd = await dispatch('agents.send', { id: a.sid, text: '/compact' });
    assert.deepEqual([cmd.ok, cmd.refused, cmd.blocked, cmd.command, cmd.queued], [false, true, true, '/compact', undefined], JSON.stringify(cmd));
    assert.doesNotMatch(cmd.hint, /inbox/);
    assert.equal(await a.typed(), ''); assert.equal((await a.inbox()).length, 3, 'nothing more delivered');
    // force types: into the terminal, where the dialog is.
    const forced = await dispatch('agents.send', { id: a.sid, text: '3', via: 'pane', force: true, enter: false });
    assert.deepEqual([forced.ok, forced.via, forced.queued], [true, 'pane', undefined]);
    assert.equal(await a.typed(), '3');
  });

  test('a dialog on screen: an agent with no inbox is refused unless forced, and a failed inbox never falls back to typing over it', async () => {
    // Rule 3: a terminal only (no session behind it).
    const w = await agent({ screen: PERMISSION });
    const r = await dispatch('agents.send', { id: w.target, text: 'yes do it' });
    assert.deepEqual([r.ok, r.refused, r.blocked, r.via], [false, true, true, 'pane'], JSON.stringify(r));
    assert.doesNotMatch(r.hint, /inbox/, 'it has no inbox to offer');
    assert.equal((await dispatch('agents.send', { id: w.target, text: 'later', queue: true })).refused, true, 'queue has no inbox to use');
    assert.equal(await w.typed(), '');
    const forced = await dispatch('agents.send', { id: w.target, text: '1', force: true, enter: false });
    assert.deepEqual([forced.ok, forced.via], [true, 'pane']);
    assert.equal(await w.typed(), '1');
    // An inbox that cannot be written to: the message is not typed over the dialog instead.
    const dead = await agent({ sid: uuid(3).replace(/^3/, '0'), screen: PERMISSION, status: 'busy', inbox: false });
    await assert.rejects(dispatch('agents.send', { id: dead.sid, text: 'after you answer' }), /ENOENT|ECONNREFUSED/);
    assert.equal(await dead.typed(), '');
  });

  test('agents.answer presses one key on the agent\'s own pane, only on the screen that was read', async () => {
    const a = await agent({ sid: uuid(4), screen: PERMISSION, status: 'busy' });
    const row = await dispatch('agents.get', { id: a.sid });
    assert.deepEqual([row.state, row.stateSource, row.ask.options.length, row.channels], ['blocked', 'screen', 3, ['inbox', 'pane']]);
    assert.equal(row.hash, screenHash(await capture(a.window, { lines: tmuxMod.SCREEN_LINES })), 'read at the depth the answer reads');
    const stale = await dispatch('agents.answer', { id: a.sid, key: '1', expect: '0000000000000000' });
    assert.equal(stale.refused, true);
    const ok = await dispatch('agents.answer', { id: a.name, key: '2', expect: row.hash });
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(await a.typed(), '2');
  });

  test('a hold on a dialog is found under every spelling of its window: by index, by id, with its pane, by pane alone', async () => {
    const a = await agent({ sid: uuid('f'), screen: PERMISSION, status: 'busy' });
    const both = [a.target, a.window].sort();
    for (const spelled of [a.target, a.window, `${a.window}.${a.pane}`, a.pane]) {
      const forms = await targetSpellings(spelled);
      assert.deepEqual(forms.filter((f) => both.includes(f)).sort(), both, `${spelled} -> ${forms.join(', ')}`);
    }
    assert.deepEqual(await targetSpellings('nowhere:99'), ['nowhere:99'], 'a target tmux does not know keeps its own spelling');
  });

  test('an agent only known as a tmux window is reached through its terminal; keys go there too', async () => {
    const a = await agent({});
    const r = await dispatch('agents.send', { id: a.target, text: 'ls' });
    assert.deepEqual([r.ok, r.via, r.agent.engine], [true, 'pane', 'shell'], JSON.stringify(r));
    assert.match(await a.typed(), /ls\r$/);
    const k = await dispatch('agents.keys', { id: a.target, keys: ['Escape'] });
    assert.equal(k.ok ?? true, true);
    assert.match(await a.typed(), /\x1b$/);
    await assert.rejects(dispatch('agents.send', { id: 'no-such-agent-anywhere', text: 'x' }), /agent not found/);
    await assert.rejects(dispatch('agents.send', { id: `${SESSION}:999`, text: 'x' }), /agent not found/);
  });

  test('an inbox that cannot be written to falls back to the terminal when the agent sits at its prompt, and says so', async () => {
    const a = await agent({ sid: uuid(5), inbox: false });   // a socket path with nothing listening
    const r = await dispatch('agents.send', { id: a.sid, text: 'are you there' });
    assert.deepEqual([r.ok, r.via, r.fallback.from], [true, 'pane', 'inbox'], JSON.stringify(r));
    assert.match(r.fallback.why, /ENOENT|ECONNREFUSED/);
    assert.match(await a.typed(), /are you there\r$/);
    // Asked for by name, the inbox failing is an error: nothing is typed behind the caller's back.
    await assert.rejects(dispatch('agents.send', { id: a.sid, text: 'inbox only', via: 'inbox' }), /ENOENT|ECONNREFUSED/);
    // A session listed with no socket has no inbox at all: its channel is its terminal.
    const b = await agent({ sid: uuid(6), inbox: null });
    const row = await dispatch('agents.get', { id: b.sid });
    assert.deepEqual(row.channels, ['pane']);
    assert.equal((await dispatch('agents.send', { id: b.sid, text: 'typed' })).via, 'pane');
  });

  test('a sparse screen with history behind it: the hash a row gives is the one the answer checks', async () => {
    // Fifty short lines of history, then blank rows, then the dialog: the last 20 lines that say something differ
    // between a 40-line and a 60-line read, which is how a correct answer used to be refused as "the screen changed".
    const history = Array.from({ length: 50 }, (_, i) => `old line ${i}`).join('\n');
    const a = await agent({ sid: uuid('9').replace(/9/g, '7').replace(/^7/, '6'), screen: `${history}\n${'\n'.repeat(30)}${PERMISSION}`, status: 'busy', marker: 'Esc to cancel' });
    const row = await dispatch('agents.get', { id: a.sid });
    assert.equal(row.state, 'blocked');
    const viaCapture = await dispatch('tmux.capture', { target: a.window, lines: 200 });
    assert.equal(viaCapture.hash, row.hash, 'tmux.capture gives the same hash whatever depth it was asked for');
    const ok = await dispatch('agents.answer', { id: a.sid, key: '1', expect: row.hash });
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(await a.typed(), '1');
  });

  test('text typed in its terminal and not sent: a command is not typed on top of it; the inbox is untouched', async () => {
    const a = await agent({ sid: uuid('8').replace(/8/g, '5').replace(/^5/, '4'), screen: IDLE.replace('❯ ', '❯ half a thought I have not sent') });
    const row = await dispatch('agents.get', { id: a.sid });
    assert.equal(row.input?.text, 'half a thought I have not sent', JSON.stringify(row.input));
    const cmd = await dispatch('agents.send', { id: a.sid, text: '/compact' });
    assert.deepEqual([cmd.ok, cmd.refused, cmd.blocked, cmd.typed], [false, true, undefined, 'half a thought I have not sent'], JSON.stringify(cmd));
    assert.equal(await a.typed(), '');
    assert.equal((await dispatch('agents.send', { id: a.sid, text: 'a message' })).via, 'inbox');
    assert.equal((await dispatch('agents.send', { id: a.sid, text: '/compact', force: true })).via, 'pane');
    assert.match(await a.typed(), /\/compact\r$/);
  });

  test('interrupt stops a running turn only: not an agent at its prompt, not one on a dialog', async () => {
    const tool = { type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_i', name: 'Bash', input: { command: 'npm test' } }] } };
    const busy = await agent({ sid: uuid('3').replace(/3/g, '2').replace(/^2/, '1'), status: 'busy', screen: BUSY, lines: [tool] });
    const r = await dispatch('agents.interrupt', { id: busy.sid });
    assert.deepEqual([r.ok, r.interrupted, r.agent.state], [true, true, 'working']);
    assert.match(await busy.typed(), /\x1b$/);
    const rest = await agent({ sid: uuid('2').replace(/2/g, '3').replace(/^3/, '2') });
    const no = await dispatch('agents.interrupt', { id: rest.sid });
    assert.deepEqual([no.ok, no.refused], [false, true]); assert.match(no.reason, /not working/);
    assert.equal(await rest.typed(), '', 'nothing pressed at its prompt');
    const dlg = await agent({ sid: uuid('1').replace(/1/g, '9').replace(/^9/, '8'), status: 'busy', screen: PERMISSION });
    const held = await dispatch('agents.interrupt', { id: dlg.sid });
    assert.deepEqual([held.refused, held.ask.text], [true, 'Do you want to proceed?']);
    assert.equal(await dlg.typed(), '');
    assert.equal((await dispatch('agents.interrupt', { id: rest.sid, force: true })).ok, true);
  });

  test('the delegate hold covers raw keys, a forced paste and a forced interrupt: an agent\'s are refused on the dialog it holds; the owner\'s are not', async () => {
    const items = await import('../core/delegate-items.js');
    const dlg = await agent({ sid: uuid('c').replace(/^c/, 'a'), status: 'busy', screen: PERMISSION });   // ids unique in this file: two rows with one session id are either session
    const at = new Date().toISOString(), until = new Date(Date.now() + 600_000).toISOString();
    const hold = (over = {}) => ({ id: 'dn_keys1', target: dlg.window, host: null, state: 'open', createdAt: at, holdUntil: until, ...over });
    try {
      items._reset([hold()]);
      // Every route that can press a key into the pane, by every spelling of it: the hold is filed under the window id.
      for (const [op, args] of [['agents.keys', { id: dlg.sid, keys: ['1'] }], ['agents.keys', { id: dlg.pane, keys: ['Enter'] }], ['agents.interrupt', { id: dlg.sid, force: true }],
        ['tmux.keys', { target: dlg.target, keys: ['1'] }], ['tmux.send', { target: `${dlg.window}.${dlg.pane}`, text: 'yes', force: true }]]) {
        const r = await dispatch(op, { ...args, actor: 'mcp' });
        assert.equal(r.ok, false, `${op} ${JSON.stringify(args)}: ${JSON.stringify(r)}`);
        assert.match(r.reason ?? '', /with the owner's delegate/, op);
        if (op === 'agents.interrupt') assert.equal(r.interrupted, false, 'a refused interrupt did not interrupt');
      }
      assert.equal(await dlg.typed(), '', 'nothing reached the dialog');
      // Sent on to the owner: held for that screen only; the CLI is an agent here too.
      items._reset([hold({ state: 'escalated', closedAt: at, hash: screenHash(await capture(dlg.window, { lines: 60 })) })]);
      assert.match((await dispatch('tmux.keys', { target: dlg.window, keys: ['1'], actor: 'cli' })).reason, /only the owner answers it/);
      items._reset([hold({ state: 'escalated', closedAt: at, hash: '0000000000000000' })]);
      assert.equal((await dispatch('tmux.keys', { target: dlg.window, keys: ['2'], actor: 'cli' })).ok, true, 'another screen than the one sent on is fair game');
      // The owner (no actor, or one of the owner's clients) is never held.
      items._reset([hold()]);
      assert.equal((await dispatch('agents.keys', { id: dlg.sid, keys: ['3'] })).ok, true);
      assert.equal((await dispatch('tmux.keys', { target: dlg.window, keys: ['Escape'], actor: 'web' })).ok, true);
      assert.equal(await dlg.typed(), '23\x1b');
      // A pane with no dialog holds nothing: an agent's Escape stops a running turn there.
      const busy = await agent({ sid: uuid('d').replace(/^d/, 'a'), status: 'busy', screen: BUSY });
      items._reset([hold({ target: busy.window })]);
      const stop = await dispatch('agents.keys', { id: busy.sid, keys: ['Escape'], actor: 'mcp' });
      assert.equal(stop.ok, true, JSON.stringify(stop));
      assert.match(await busy.typed(), /\x1b$/);
    } finally { items._reset(); }
  });

  test('a hold filed under the session in the pane is found whatever route a key takes; a notice holds nothing; a pane that cannot be read is held', async () => {
    const items = await import('../core/delegate-items.js');
    const dlg = await agent({ sid: uuid('e').replace(/^e/, 'a'), status: 'busy', screen: PERMISSION });
    const at = new Date().toISOString(), until = new Date(Date.now() + 600_000).toISOString();
    // A prompt the session reported is filed under the session and names no pane (core/notify.js).
    const bySession = { id: 'dn_sess1', kind: 'dialog', target: null, sessionId: dlg.sid, host: null, state: 'open', createdAt: at, holdUntil: until };
    try {
      items._reset([bySession]);
      const hash = screenHash(await capture(dlg.window, { lines: tmuxMod.SCREEN_LINES }));
      for (const [op, args] of [['tmux.answer', { target: dlg.target, key: '1', expect: hash }], ['sessions.answer', { id: dlg.sid, key: '1', expect: hash }],
        ['agents.answer', { id: dlg.sid, key: '1', expect: hash }], ['tmux.keys', { target: dlg.pane, keys: ['1'] }], ['tmux.send', { target: dlg.window, text: '', force: true }]]) {
        const r = await dispatch(op, { ...args, actor: 'mcp' });
        assert.equal(r.ok, false, `${op}: ${JSON.stringify(r)}`);
        assert.match(r.reason ?? '', /with the owner's delegate/, op);
      }
      assert.equal(await dlg.typed(), '', 'nothing reached the dialog');
      // A notice about the session (an agent's report) holds nothing.
      items._reset([{ ...bySession, kind: 'agent' }]);
      assert.equal((await dispatch('tmux.keys', { target: dlg.target, keys: ['2'], actor: 'mcp' })).ok ?? true, true);
      assert.equal(await dlg.typed(), '2');
      // Filed under the window with its pane, by id or by index, the hold is found by a key aimed at the window
      // either way: a window target types into its active pane.
      for (const [filed, aimed] of [[`${dlg.window}.${dlg.pane}`, dlg.target], [`${dlg.target}.${dlg.pane}`, dlg.window]]) {
        items._reset([{ ...bySession, sessionId: null, target: filed }]);
        assert.match((await dispatch('tmux.keys', { target: aimed, keys: ['3'], actor: 'mcp' })).reason ?? '', /with the owner's delegate/, `${filed} <- ${aimed}`);
      }
      // A pane that cannot be read may show the held dialog: held as if it did.
      items._reset([{ ...bySession, sessionId: null, target: `${SESSION}:998` }]);
      const gone = await dispatch('tmux.keys', { target: `${SESSION}:998`, keys: ['1'], actor: 'mcp' });
      assert.match(gone.reason ?? '', /with the owner's delegate/, JSON.stringify(gone));
      assert.equal(await dlg.typed(), '2', 'and nothing more reached the dialog');
    } finally { items._reset(); }
  });

  /**
   * A headless Claude session as core/launch.js holds one: the real HeadlessClaude (stream-json both ways) over a stand-in
   * claude that writes every line it is sent to a file. lookup: what the session lookup gives for its id (as
   * core/api.js sessionById does for a headless id), with `extra` over it.
   */
  const headlessClaude = async ({ status = 'busy', extra = {} } = {}) => {
    const launch = await import('../core/launch.js');
    const name = `h${++n}`;
    const log = path.join(tdir, `${name}.stdin`), script = path.join(tdir, `${name}.cjs`);
    await writeFile(log, '');
    await writeFile(script, `const fs = require('node:fs'); process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(log)}, b)); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1000);`);
    const handle = new claude.HeadlessClaude({ cwd: tdir, profile: { command: [process.execPath, script] } });
    const id = `hl-${name}-0000`;
    launch.headless.set(id, { id, engine: 'claude', name, cwd: tdir, profile: 'test', model: null, status, startedAt: new Date().toISOString(), events: [], subscribers: new Set(), sessionId: handle.sessionId, handle, failovers: 0 });
    return {
      id, sessionId: handle.sessionId,
      lookup: (want) => (want === id ? { engine: 'claude', headless: true, ...launch.headlessGet(id), ...extra } : null),
      sent: async () => { await sleep(300); return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); },
      close: () => { handle.stop(); launch.headless.delete(id); },
    };
  };

  test('interrupt goes through the engine where it has one: a headless Claude session gets a stream-json control request', async () => {
    const busy = await headlessClaude();
    const idle = await headlessClaude({ status: 'idle' });
    _sessionLookup.override = async (want) => busy.lookup(want) ?? idle.lookup(want);
    try {
      const r = await dispatch('agents.interrupt', { id: busy.id });
      assert.deepEqual([r.ok, r.interrupted, r.via, r.how, r.agent.state, r.agent.engine], [true, true, 'engine', 'control_request', 'working', 'claude'], JSON.stringify(r));
      const sent = await busy.sent();
      assert.equal(sent.length, 1, JSON.stringify(sent));
      assert.deepEqual([sent[0].type, sent[0].request], ['control_request', { subtype: 'interrupt' }]);
      assert.match(sent[0].request_id, /^drover-/);
      // Not working: refused as a terminal's would be, and nothing reaches the engine.
      const no = await dispatch('agents.interrupt', { id: idle.id });
      assert.deepEqual([no.ok, no.refused, no.interrupted, no.agent.state], [false, true, false, 'idle'], JSON.stringify(no));
      assert.match(no.reason, /not working/);
      assert.deepEqual(await idle.sent(), []);
      // Forced, it goes; headless.interrupt is the same call by headless id.
      assert.deepEqual([(await dispatch('agents.interrupt', { id: idle.id, force: true })).via, (await dispatch('headless.interrupt', { id: idle.id })).how], ['engine', 'control_request']);
      assert.equal((await idle.sent()).filter((m) => m.type === 'control_request').length, 2);
    } finally { _sessionLookup.override = null; busy.close(); idle.close(); }
  });

  test('an engine call that fails before anything reached the engine falls back to Escape in the pane, and says so; one that reached it does not', async () => {
    const { agentOps } = await import('../core/agents.js');
    const a = await agent({ sid: uuid('f').replace(/^f/, 'a'), status: 'busy', screen: BUSY });
    let next;
    // The real ops and lookup of a Claude session in tmux, with its engine's interrupt stood in for.
    const ops = agentOps({
      local: api.local, dispatch, sessionById: async (id) => { const s = await claude.findSession(id); return s ? { engine: 'claude', ...s } : null; },
      engineInterrupt: () => ({ how: 'stand-in', run: async () => next() }), waitLimits: () => ({ timeoutSec: 1 }),
    }).local;
    next = () => { throw Object.assign(new Error('no gateway runs it'), { unsent: true }); };
    const fell = await ops['agents.interrupt']({ id: a.sid });
    assert.deepEqual([fell.ok, fell.interrupted, fell.via, fell.fallback], [true, true, 'pane', { from: 'engine', how: 'stand-in', why: 'no gateway runs it' }], JSON.stringify(fell));
    assert.match(await a.typed(), /^\x1b$/, 'Escape, once');
    next = () => { throw new Error('turn/interrupt timed out'); };
    await assert.rejects(ops['agents.interrupt']({ id: a.sid }), /timed out/, 'it may have got there: no second stop through the pane');
    next = () => ({ ok: true, how: 'stand-in' });
    const took = await ops['agents.interrupt']({ id: a.sid });
    assert.deepEqual([took.ok, took.interrupted, took.via, took.how], [true, true, 'engine', 'stand-in']);
    assert.equal(await a.typed(), '\x1b', 'nothing more was pressed in its pane');
  });

  test('a Claude Code session forced off the dialog its hook holds: the request is denied with interrupt, no key is pressed', async () => {
    const requests = await import('../core/requests.js');
    const a = await agent({ sid: uuid('b').replace(/^b/, 'a'), status: 'busy', screen: PERMISSION });
    requests.markHeld();
    try {
      const asked = requests.ingest('claude', { session_id: a.sid, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: a.cwd }, { wait: true });
      const no = await dispatch('agents.interrupt', { id: a.sid });
      assert.deepEqual([no.refused, no.interrupted, no.agent.state], [true, false, 'blocked'], 'blocked: answer it, unless forced');
      assert.deepEqual([no.request?.id, no.request?.kind, no.hash], [asked.request.id, 'approval', asked.request.id], 'the refusal carries the request, so a client draws its card');
      const r = await dispatch('agents.interrupt', { id: a.sid, force: true });
      assert.deepEqual([r.ok, r.interrupted, r.via, r.how, r.request], [true, true, 'engine', 'hook', asked.request.id], JSON.stringify(r));
      const said = JSON.parse(await asked.output).hookSpecificOutput.decision;
      assert.deepEqual([said.behavior, said.interrupt], ['deny', true]);
      assert.equal(await a.typed(), '', 'the hook answered it: nothing was typed into the dialog');
    } finally { requests._reset(); }
  });

  test('forced off a dialog no hook holds any more: its own key denies it, reported as the pane; a dialog on screen that is not the request is refused, never Escaped', async () => {
    const requests = await import('../core/requests.js');
    const { bashDialog } = await import('./dialog-screens.js');
    const a = await agent({ sid: uuid('7').replace(/^7/, 'b'), status: 'busy', screen: bashDialog('npm test'), marker: 'Do you want to proceed?' });
    requests.markHeld();
    try {
      // A request about another command, no hook waiting on it: the dialog on screen is not that one.
      requests.ingest('claude', { session_id: a.sid, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf dist' }, cwd: a.cwd });
      const no = await dispatch('agents.interrupt', { id: a.sid, force: true });
      assert.deepEqual([no.ok, no.refused, no.interrupted, no.via, no.fallback], [false, true, false, 'engine', undefined], JSON.stringify(no));
      assert.match(no.reason, /not this request/);
      assert.equal(await a.typed(), '', 'no Escape: it would deny the dialog on screen');
      requests.settle(a.sid, 'test');
      // The request its dialog shows, no hook waiting: denied with that dialog's own key, in the pane.
      const asked = requests.ingest('claude', { session_id: a.sid, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: a.cwd });
      const r = await dispatch('agents.interrupt', { id: a.sid, force: true });
      assert.deepEqual([r.ok, r.interrupted, r.via, r.how, r.request], [true, true, 'pane', 'keys', asked.request.id], JSON.stringify(r));
      assert.equal(await a.typed(), '\x1b', 'Escape, the deny key of that dialog, once');
    } finally { requests._reset(); }
  });

  test('the delegate hold covers a forced interrupt through the engine too: by the session the agent waits in, here and at the hub', async () => {
    const items = await import('../core/delegate-items.js');
    const h = await headlessClaude({ status: 'waiting', extra: { waitingFor: 'approve Bash(npm test)' } });
    const at = new Date().toISOString(), until = new Date(Date.now() + 600_000).toISOString();
    _sessionLookup.override = async (want) => h.lookup(want);
    try {
      items._reset([{ id: 'dn_hl1', kind: 'dialog', target: null, sessionId: h.sessionId, host: null, state: 'open', createdAt: at, holdUntil: until }]);
      const r = await dispatch('agents.interrupt', { id: h.id, force: true, actor: 'mcp' });
      assert.deepEqual([r.ok, r.refused, r.interrupted, r.via, r.agent.state], [false, true, false, 'engine', 'blocked'], JSON.stringify(r));
      assert.match(r.reason, /with the owner's delegate/);
      assert.deepEqual(await h.sent(), [], 'nothing reached the engine');
      // The hub asks where it would land: on no pane, by the session.
      const f = await dispatch('delegates.holdFacts', { op: 'agents.interrupt', args: { id: h.id, force: true } });
      assert.deepEqual([f.kind, f.targets, f.sessionIds], ['request', [], [h.sessionId]]);
      // The owner is never held.
      assert.equal((await dispatch('agents.interrupt', { id: h.id, force: true })).via, 'engine');
      assert.equal((await h.sent()).length, 1);
    } finally { items._reset(); _sessionLookup.override = null; h.close(); }
  });

  test('a working agent with no pane is not held by a hold its session had on an earlier prompt: the manager interrupts it, here and at the hub', async () => {
    const items = await import('../core/delegate-items.js');
    const h = await headlessClaude();
    const at = new Date().toISOString(), until = new Date(Date.now() + 600_000).toISOString();
    _sessionLookup.override = async (want) => h.lookup(want);
    try {
      items._reset([{ id: 'dn_hl2', kind: 'dialog', target: null, sessionId: h.sessionId, host: null, state: 'open', createdAt: at, holdUntil: until }]);
      // The hub asks where it would land: a turn, no prompt; nothing a hold covers.
      const f = await dispatch('delegates.holdFacts', { op: 'agents.interrupt', args: { id: h.id, actor: 'manager' } });
      assert.equal(f.kind, 'none', JSON.stringify(f));
      const r = await dispatch('agents.interrupt', { id: h.id, actor: 'manager' });
      assert.deepEqual([r.ok, r.interrupted, r.via, r.agent.state], [true, true, 'engine', 'working'], JSON.stringify(r));
      assert.equal((await h.sent()).length, 1);
    } finally { items._reset(); _sessionLookup.override = null; h.close(); }
  });

  test('the same key is one message', async () => {
    const a = await agent({ sid: uuid(7) });
    const first = await dispatch('agents.send', { id: a.sid, text: 'once', key: 'job-41-step-2' });
    const again = await dispatch('agents.send', { id: a.sid, text: 'once', key: 'job-41-step-2' });
    assert.deepEqual([first.ok, first.duplicate, again.ok, again.duplicate], [true, undefined, true, true]);
    assert.equal((await a.inbox()).length, 1);
  });

  test('state comes from what is structured: the registry, the transcript, a report; the screen verifies', async () => {
    const ask = { type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'I need one decision.' }, { type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which region?', options: [{ label: 'us-east-1' }, { label: 'eu-west-1' }] }] } }] } };
    // A question in the transcript: blocked, with its words, though its screen only shows a running turn.
    const q = await agent({ sid: uuid(8), status: 'busy', screen: BUSY, lines: [ask] });
    const row = await dispatch('agents.get', { id: q.sid });
    assert.deepEqual([row.state, row.stateSource, row.ask.text, row.ask.options.map((o) => o.label)], ['blocked', 'transcript', 'Which region?', ['us-east-1', 'eu-west-1']]);
    // Working by its registry; a report of a block that its screen does not show was answered.
    const tool = { type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'npm test', description: 'Run the suite' } }] } };
    const w = await agent({ sid: uuid(9), status: 'busy', screen: BUSY, lines: [tool] });
    assert.deepEqual(await dispatch('agents.get', { id: w.sid }).then((r) => [r.state, r.stateSource, r.activity]), ['working', 'engine', 'Bash: Run the suite']);
    await dispatch('agents.report', { session: w.sid, state: 'blocked', event: 'permission', message: 'Bash' });
    assert.deepEqual(await dispatch('agents.get', { id: w.sid, read: false }).then((r) => [r.state, r.stateSource, r.ask.text]), ['blocked', 'report', 'permission prompt: Bash: Run the suite'], 'not read: the report stands, with the tool call that is open');
    assert.deepEqual(await dispatch('agents.get', { id: w.sid }).then((r) => [r.state, r.stateSource]), ['working', 'engine'], 'read: no dialog there');
    // A reported block its screen shows too is verified.
    const p = await agent({ sid: uuid(0), status: 'busy', screen: PERMISSION });
    await dispatch('agents.report', { session: p.sid, state: 'blocked', event: 'permission', message: 'Bash' });
    const both = await dispatch('agents.get', { id: p.sid });
    assert.deepEqual([both.state, both.stateSource, both.verified], ['blocked', 'report', true]);
    const why = await dispatch('agents.explain', { id: p.sid });
    assert.deepEqual([why.decided.by, why.evidence.report.event, why.evidence.screen.state, why.reach.aMessage.channel, why.reach.aMessage.queued, why.reach.aCommand.refused, why.boardReadsItsScreen.why], ['report', 'permission', 'dialog', 'inbox', true, true, 'verify'], 'a message waits in its inbox; a command is refused');
    assert.equal((await dispatch('agents.release', { session: p.sid })).removed, 1);
    assert.equal((await dispatch('agents.get', { id: p.sid })).stateSource, 'screen');
  });

  test('a Claude Code session that says what it waits for is blocked by its own record, before any hook or screen', async () => {
    const tool = { type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'rm -rf build', description: 'Remove the build folder' } }] } };
    const a = await agent({ sid: uuid('e'), status: 'waiting', screen: PERMISSION, lines: [tool] });
    // The registry as Claude Code 2.1.353 writes it while a permission dialog is up.
    const file = path.join(tmp, 'claude', 'sessions', `${JSON.parse(tmuxCmd(['display-message', '-p', '-t', a.window, '{"pid":#{pane_pid}}']).stdout).pid}.json`);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), status: 'waiting', waitingFor: 'permission prompt' }));
    const unread = await dispatch('agents.get', { id: a.sid, read: false });
    assert.deepEqual([unread.state, unread.stateSource, unread.stateWhy, unread.ask.text], ['blocked', 'engine', 'it says it waits for: permission prompt', 'permission prompt: Bash: Remove the build folder']);
    const read = await dispatch('agents.get', { id: a.sid });
    assert.deepEqual([read.state, read.stateSource, read.verified, read.ask.text, read.keys.includes('1')], ['blocked', 'engine', true, 'Do you want to proceed?', true], 'its screen gives the dialog and the keys');
    assert.deepEqual((await dispatch('tmux.windows', { name: a.name }))[0].scrapeWhy, 'verify');
  });

  test('agents.wait returns at once on a block, with what it asks; and when the agent has answered', async () => {
    const p = await agent({ sid: uuid('a'), status: 'busy', screen: PERMISSION });
    const t0 = Date.now();
    const r = await dispatch('agents.wait', { id: p.sid, timeoutSec: 30 });
    assert.deepEqual([r.done, r.state, r.ask.text, r.keys.includes('Enter')], [true, 'blocked', 'Do you want to proceed?', true]);
    assert.ok(Date.now() - t0 < 5000, 'no waiting out the timeout on a dialog');
    const reply = { type: 'assistant', timestamp: new Date(Date.now() - 1000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Done: all 12 tests pass.' }] } };
    const a = await agent({ sid: uuid('b'), lines: [reply] });
    const since = Date.now() - 60_000;
    const done = await dispatch('agents.wait', { id: a.sid, since, timeoutSec: 30 });
    assert.equal(done.done, true); assert.ok(['idle', 'done'].includes(done.state), done.state);
    assert.equal(done.reply.text, 'Done: all 12 tests pass.');
    // Nothing new since "now": it waits, then says it has not answered.
    const not = await dispatch('agents.wait', { id: a.sid, timeoutSec: 1 });
    assert.deepEqual([not.done, typeof not.note], [false, 'string']);
    const read = await dispatch('agents.read', { id: a.sid });
    assert.deepEqual([read.source, read.reply.text], ['chat', 'Done: all 12 tests pass.']);
    const screen = await dispatch('agents.read', { id: a.sid, source: 'screen' });
    assert.equal(screen.source, 'screen'); assert.match(screen.text, /All 12 tests pass/);
    const where = await dispatch('agents.attach', { id: a.sid });
    assert.deepEqual([where.session, where.window, where.pane], [SESSION, a.window, a.pane]);
  });

  test('the board reads a pane only when it has to, and remembers one that has not changed', async () => {
    const tool = { type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: 'npm test' } }] } };
    const busy = await agent({ sid: uuid('c'), status: 'busy', screen: BUSY, lines: [tool] });
    const rest = await agent({ sid: uuid('d') });
    const win = async (a) => (await dispatch('tmux.windows', { name: a.name })).find((w) => w.name === a.name);
    // Working, nothing reports on it: its pane is read, as before.
    assert.deepEqual(await win(busy).then((w) => [w.scrape, w.scrapeWhy, w.screen.state]), ['read', 'unreported', 'busy']);
    // It reports and its transcript was just written: not read, and its window says so.
    await dispatch('agents.report', { session: busy.sid, state: 'working', event: 'prompt' });
    const skipped = await win(busy);
    assert.deepEqual([skipped.scrape, skipped.screen.inferred, skipped.report.state], ['skip', true, 'working']);
    // Its transcript went quiet: a turn that stops writing may sit on a dialog, so it is read again.
    const file = claude.transcriptPath(busy.cwd, busy.sid);
    const old = new Date(Date.now() - 60_000);
    await utimes(file, old, old);
    assert.deepEqual(await win(busy).then((w) => [w.scrape, w.scrapeWhy]), ['read', 'quiet']);
    // At rest: read once the window's activity second is over, then remembered until it changes.
    await sleep(3200);
    const first = await win(rest);
    const second = await win(rest);
    assert.deepEqual([first.scrapeWhy, second.scrape, second.screen.state], ['at-rest', 'memo', 'idle']);
    assert.equal(tmuxCmd(['send-keys', '-t', rest.window, 'x']).status, 0);   // nothing echoes: the pane is unchanged
    // classify "all" reads every agent pane, whatever reports.
    assert.equal((await dispatch('tmux.windows', { name: busy.name, classify: 'all' }))[0].scrape, 'read');
    assert.equal(existsSync(path.join(reports.reportsDir(), `${busy.sid}.json`)), true);
    assert.equal(JSON.parse(await readFile(path.join(reports.reportsDir(), `${busy.sid}.json`), 'utf8')).state, 'working');
  });

  test('agents.list: every agent in one list with one state word, filtered where it is asked', async () => {
    const all = await dispatch('agents.list', { fresh: true });
    assert.ok(all.agents.length >= 10, `agents: ${all.agents.length}`);
    assert.equal(all.agents.every((a) => typeof a.state === 'string' && Array.isArray(a.channels)), true);
    assert.equal(all.counts.total, all.matched);
    assert.match(all.summary, /need|working|idle/);
    const blocked = await dispatch('agents.list', { state: 'blocked' });
    assert.ok(blocked.agents.length >= 2);
    assert.equal(blocked.agents.every((a) => a.state === 'blocked' && a.ask), true);
    const one = await dispatch('agents.list', { q: 'a1 ' });
    assert.equal(one.agents.some((a) => a.name === 'a1'), true);
    await assert.rejects(dispatch('agents.list', { state: 'sleeping' }), /state must be one of/);
  });
});

test('a host from before agents.*: a send goes the old way, and says it cannot tell whether the agent was blocked', async () => {
  const { legacy } = await import('../core/agents.js');
  const calls = [];
  const call = async (op, args) => { calls.push([op, args]); return op === 'tmux.send' ? { ok: false, refused: true, screen: 'dialog' } : { ok: true }; };
  // A session: its inbox, as before; the old host's sessions.message does not look at the screen.
  const inbox = await legacy('agents.send', { id: 'sess-1', text: 'after you answer', actor: 'owner' }, call, 'box-a');
  assert.deepEqual([inbox.ok, inbox.via, inbox.blocked], [true, 'inbox', undefined]);
  assert.match(inbox.legacy, /box-a runs Drover code from before agents\.\*/);
  assert.match(inbox.legacy, /does not say whether a dialog was on its screen/);
  // A terminal: the old tmux.send refuses on a dialog, as today.
  const pane = await legacy('agents.send', { id: 'work:3', text: 'yes', actor: 'owner' }, call, 'box-a');
  assert.deepEqual([pane.ok, pane.refused, pane.via], [false, true, 'pane']);
  assert.doesNotMatch(pane.legacy, /dialog/);
  assert.deepEqual(calls.map(([op]) => op), ['sessions.message', 'tmux.send']);
});
