// Holds on another host's panes (core/api.js remoteHold): the owner's delegate files its holds on the hub, under the
// host of the pane each is about, and a key the hub sends to that host is checked against them first, on what that
// host says the key would land on (delegates.holdFacts). The other host here is this process behind a fake ssh peer
// (test/fake-peer.js) that runs the real ops on a private tmux server, so its facts are read from a real pane. Nothing
// here reaches the user's tmux, sessions or hosts; every id and name is made up.
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasTmux, startPrivateTmux } from './private-tmux.js';
import { fakePeer } from './fake-peer.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-hold-remote-'));
for (const k of Object.keys(process.env)) if (k.startsWith('DROVER_ASK_') || k === 'DROVER_DELEGATES') delete process.env[k];
Object.assign(process.env, {
  HOME: tmp, DROVER_CACHE: path.join(tmp, 'cache'), DROVER_STATE: path.join(tmp, 'state'), DROVER_DOTFILES: path.join(tmp, 'dotfiles'),
  DROVER_EVENTS: path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl'), DROVER_PLUGINS: '', DROVER_HOST: 'hub', DROVER_OWNER: 'owner',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), CODEX_HOME: path.join(tmp, 'codex'), HERMES_HOME: path.join(tmp, 'hermes'),
  DROVER_FLEET_CATALOG: path.join(tmp, 'no-catalog.json'),
});
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'box-a\nold-box\n');
// Two more routes, each to a machine of its own: ssh aliases no fleet list places (callOn takes any ssh alias). And
// this machine's fleet alias, another name of the hub.
await mkdir(path.join(tmp, '.ssh'));
await writeFile(path.join(tmp, '.ssh', 'config'), 'Host box-a-public\n  HostName 192.0.2.10\nHost box-c-public\n  HostName 192.0.2.30\n');
await writeFile(path.join(tmp, '.df-profile'), 'export DF_MACHINE=hub-mac\n');
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });
// `claude agents --json` is part of the session list: a stand-in that lists nothing.
const bin = path.join(tmp, 'bin');
await mkdir(bin);
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
await chmod(path.join(bin, 'claude'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { dispatch, dispatchLocal } = await import('../core/api.js');
const { capture, screenHash, SCREEN_LINES } = await import('../core/tmux.js');
const remote = await import('../core/remote.js');
const requests = await import('../core/requests.js');
const items = await import('../core/delegate-items.js');
const codex = await import('../core/codex.js');
const { bashDialog, conversation } = await import('./dialog-screens.js');

after(async () => { codex.stopReadClient?.(); codex.sharedClient?.().stop?.(); remote.stopAll(); await rm(tmp, { recursive: true, force: true }); });

const SID = 'a1a1a1a1-0000-4000-8000-00000000000a';
const OTHER = 'b2b2b2b2-0000-4000-8000-00000000000b';
const at = () => new Date().toISOString();
/** An item the hub filed about a pane on box-a (as core/delegate-items.js keeps one). */
const held = (over) => ({ id: 'dn_r1', host: 'box-a', state: 'open', kind: 'dialog', createdAt: at(), holdUntil: new Date(Date.now() + 600_000).toISOString(), sessionId: null, ...over });

/**
 * box-a's rpc is this process's own ops (the private tmux is box-a's), old-box's predates holdFacts; `facts` replaces
 * what box-a says where a test needs a reply no pane gives. Every call is recorded as { host, op, args }.
 */
function peers({ facts } = {}) {
  const spawned = fakePeer(remote, ({ host, op, args }) => {
    if (op === 'delegates.holdFacts' && host === 'old-box') return `ERR:unknown op ${op}`;
    if (op === 'delegates.holdFacts' && facts) return facts(args, host);
    if (host === 'old-box') return { ok: true, pressed: op };
    return dispatchLocal(op, args);
  });
  return spawned.calls;
}
const pressed = (calls) => calls.filter((c) => c.op !== 'delegates.holdFacts').map((c) => c.op);
const asked = (calls) => calls.filter((c) => c.op === 'delegates.holdFacts').length;

describe('real tmux: a key the hub sends to another host waits on the hub\'s holds for that host', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let server, tdir, tmuxCmd;
  const SESSION = 'drover-hr-test';
  before(async () => {
    server = await startPrivateTmux({ prefix: 'droverhr-', session: SESSION, sessionArgs: ['-x', '120', '-y', '40'] });
    ({ dir: tdir, tmux: tmuxCmd } = server);
    requests.markHeld();   // this process holds box-a's requests, as its daemon does
  });
  after(() => server?.stop());
  afterEach(() => { remote.stopAll(); items._reset(); });

  /** A window that draws a screen and logs every key; a registry row for a session in it when sid is given. */
  const pane = async (name, screen, { sid = null, marker = 'esc to cancel' } = {}) => {
    const log = path.join(tdir, `${name}.keys`), script = path.join(tdir, `${name}.cjs`);
    await writeFile(log, '');
    await writeFile(script, `const fs = require('node:fs'); process.stdout.write(${JSON.stringify(screen)}); process.stdin.setRawMode?.(true); process.stdin.on('data', (b) => fs.appendFileSync(${JSON.stringify(log)}, b)); setInterval(() => {}, 1000);`);
    assert.equal(tmuxCmd(['new-window', '-d', '-t', SESSION, '-n', name, process.execPath, script]).status, 0);
    const [index, winId, paneId] = tmuxCmd(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{window_index} #{window_id} #{pane_id}']).stdout.trim().split(' ');
    for (let i = 0; i < 100 && !(await capture(`${SESSION}:${name}`, { lines: 60 })).includes(marker); i++) await new Promise((r) => setTimeout(r, 50));
    if (sid) await writeFile(path.join(tmp, 'claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: tdir, name, status: 'idle', tmux: `${SESSION}:${winId}.${paneId}` }));
    const text = await capture(`${SESSION}:${winId}`, { lines: SCREEN_LINES });
    return {
      window: `${SESSION}:${winId}`, byIndex: `${SESSION}:${index}`, paneId, text, hash: screenHash(text),
      keys: async () => { await new Promise((r) => setTimeout(r, 300)); return readFileSync(log, 'utf8'); },
    };
  };

  test('box-a says where a key would land and what its pane shows: every spelling, the session in it, the dialog', async () => {
    const p = await pane('facts', bashDialog('npm run deploy'), { sid: SID });
    for (const [op, args] of [['tmux.answer', { target: p.window, key: '1' }], ['tmux.keys', { target: p.byIndex, keys: ['Enter'] }], ['tmux.send', { target: p.window, text: 'go', force: true }],
      ['sessions.answer', { id: SID, key: '1' }], ['agents.keys', { id: SID, keys: ['Escape'] }], ['agents.interrupt', { id: SID, force: true }], ['agents.answer', { id: SID, key: '1' }], ['agents.send', { id: SID, text: 'go', force: true }]]) {
      const f = await dispatch('delegates.holdFacts', { op, args });
      assert.equal(f.kind, 'screen', op);
      for (const t of [p.window, p.byIndex, `${p.window}.${p.paneId}`, p.paneId]) assert.ok(f.targets.includes(t), `${op}: ${t} in ${f.targets}`);
      assert.deepEqual(f.sessionIds, [SID], op);
      assert.equal(f.screen.expect, p.hash, op);
      assert.equal(f.screen.dialog, items.sig(p.text), op);
    }
    // A paste that is not forced refuses a dialog there: it presses nothing a hold covers.
    assert.equal((await dispatch('delegates.holdFacts', { op: 'tmux.send', args: { target: p.window, text: 'go' } })).kind, 'none');
    assert.equal((await dispatch('delegates.holdFacts', { op: 'agents.send', args: { id: SID, text: 'go' } })).kind, 'none');
    // Nothing to act on here: the act fails here too.
    assert.equal((await dispatch('delegates.holdFacts', { op: 'agents.keys', args: { id: 'nobody-here', keys: ['Enter'] } })).kind, 'none');
    await assert.rejects(dispatch('delegates.holdFacts', { op: 'tmux.kill', args: { target: p.window } }), /presses nothing a hold covers/);
  });

  test('an answer by request id: the request\'s session and pane, since it was asked, and which held prompts are still asked', async () => {
    const p = await pane('byid', bashDialog('git push origin feat/x'), { sid: SID });
    const r = requests.ingest('claude', { session_id: SID, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'git push origin feat/x' }, cwd: tdir }).request;
    try {
      const f = await dispatch('delegates.holdFacts', { op: 'sessions.answer', args: { id: SID, request: r.id, decision: 'allow' }, ids: [r.id, 'rq_00000000', 'not-a-request'] });
      assert.equal(f.kind, 'request');
      assert.ok(f.targets.includes(p.window) && f.targets.includes(p.paneId), String(f.targets));
      assert.deepEqual(f.sessionIds, [SID]);
      assert.equal(f.since, requests.openRequest(SID, r.id).askedAt - 5000);
      assert.equal(f.unplaced, false);
      assert.deepEqual(f.asked, { [r.id]: true, rq_00000000: true }, 'open, and one this host does not know (it cannot be ruled out)');
      const card = await dispatch('delegates.holdFacts', { op: 'agents.answer', args: { id: SID, key: '1', expect: r.id } });
      assert.equal(card.kind, 'request', 'a key with a request id as expect is that request\'s card');
      requests.settle(SID, 'answered in the pane');
      assert.deepEqual((await dispatch('delegates.holdFacts', { op: 'sessions.answer', args: { id: SID, request: r.id, decision: 'allow' }, ids: [r.id] })).asked, { [r.id]: false });
      // Settled, and dropped from the session's short history by the prompts after it: still known settled.
      for (let i = 0; i < 7; i++) { requests.ingest('claude', { session_id: SID, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: `npm run step-${i}` }, cwd: tdir }); requests.settle(SID, 'answered in the pane'); }
      assert.ok(!requests.list()[SID].history.some((h) => h.id === r.id), 'out of the history');
      assert.deepEqual((await dispatch('delegates.holdFacts', { op: 'tmux.keys', args: { target: p.window, keys: ['1'] }, ids: [r.id] })).asked, { [r.id]: false });
    } finally { requests.settle(SID, 'test over'); }
  });

  test('an agent\'s key on a pane the delegate holds there is refused at the hub, and nothing is sent; the owner\'s and the delegate\'s go through', async () => {
    const p = await pane('open', bashDialog('npm run deploy'), { sid: SID });
    items._reset([held({ target: p.byIndex, hash: p.hash, screen: p.text })]);
    const calls = peers();
    for (const [op, args] of [['tmux.answer', { target: p.window, key: '1' }], ['tmux.keys', { target: p.paneId, keys: ['1'] }], ['tmux.send', { target: p.window, text: 'go', force: true }],
      ['sessions.answer', { id: SID, key: '1' }], ['agents.answer', { id: SID, key: '1' }], ['agents.keys', { id: SID, keys: ['Enter'] }], ['agents.interrupt', { id: SID, force: true }], ['agents.send', { id: SID, text: 'go', force: true }]]) {
      const r = await dispatch(op, { host: 'box-a', ...args, actor: 'manager' });
      assert.deepEqual([r.ok, r.refused, r.host], [false, true, 'box-a'], `${op}: ${JSON.stringify(r)}`);
      assert.match(r.reason, /with the owner's delegate \(dn_r1\)/, op);
    }
    assert.deepEqual(pressed(calls), [], 'only asked where each would land');
    assert.equal(await p.keys(), '', 'nothing typed');
    // An unforced paste refuses the dialog there by itself: not held, sent, and refused there.
    const paste = await dispatch('tmux.send', { host: 'box-a', target: p.window, text: 'go', actor: 'manager' });
    assert.equal(paste.ok, false); assert.equal(paste.host, undefined, 'box-a\'s own refusal');
    // The owner and the delegate itself are never held: nothing is asked of box-a first.
    calls.length = 0;
    const owner = await dispatch('tmux.answer', { host: 'box-a', target: p.window, key: '1', expect: p.hash });
    assert.equal(owner.ok, true, JSON.stringify(owner));
    assert.equal(asked(calls), 0);
    assert.equal(await p.keys(), '1');
    const aide = await dispatch('tmux.keys', { host: 'box-a', target: p.window, keys: ['3'], actor: 'delegate:aide' });
    assert.equal(aide.ok, true, JSON.stringify(aide));
  });

  test('sent on to the owner: that dialog is held there, drawn again or not; another dialog on that pane, or no dialog, is not', async () => {
    const p = await pane('sent', bashDialog('npm run deploy'), { sid: SID });
    const escalated = held({ state: 'escalated', closedAt: at(), target: p.window, hash: 'h-when-it-was-sent', screen: p.text });
    items._reset([escalated]);
    const calls = peers();
    const r = await dispatch('tmux.answer', { host: 'box-a', target: p.window, key: '1', actor: 'manager' });
    assert.equal(r.refused, true); assert.match(r.reason, /sent this dialog to the owner \(dn_r1\); only the owner answers it/, 'the same dialog, another hash (drawn again)');
    // The next prompt on that pane, about another command, is fair game.
    const q = await pane('next', bashDialog('npm test'), { sid: SID });
    items._reset([{ ...escalated, target: q.window }]);
    const next = await dispatch('tmux.answer', { host: 'box-a', target: q.window, key: '1', actor: 'manager' });
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(await q.keys(), '1');
    // No dialog on the pane: Escape to stop a turn is not held.
    const idle = await pane('idle', [conversation('Bash(npm test)'), '─'.repeat(100), '❯ ', '─'.repeat(100), '  ? for shortcuts', ''].join('\n'), { sid: OTHER, marker: '? for shortcuts' });
    items._reset([{ ...escalated, target: idle.window }]);
    const esc = await dispatch('tmux.keys', { host: 'box-a', target: idle.window, keys: ['Escape'], actor: 'manager' });
    assert.equal(esc.ok, true, JSON.stringify(esc));
    assert.ok(pressed(calls).includes('tmux.keys'));
  });

  test('held under the session (a prompt it reported names no pane) while box-a says that prompt is still asked', async () => {
    const p = await pane('reported', bashDialog('npm run deploy'), { sid: SID });
    let still = true;
    items._reset([held({ state: 'escalated', closedAt: at(), target: null, sessionId: SID, hash: 'rq_0000abcd' })]);
    const calls = peers({ facts: async (a) => ({ ...(await dispatchLocal('delegates.holdFacts', a)), asked: { rq_0000abcd: still } }) });
    const r = await dispatch('agents.answer', { host: 'box-a', id: SID, key: '1', actor: 'mcp' });
    assert.equal(r.refused, true, JSON.stringify(r)); assert.match(r.reason, /only the owner answers it/);
    assert.deepEqual(calls.find((c) => c.op === 'delegates.holdFacts').args.ids, ['rq_0000abcd'], 'the hub names the prompts it holds for box-a');
    still = false;
    const after = await dispatch('agents.answer', { host: 'box-a', id: SID, key: '1', actor: 'mcp' });
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.equal(await p.keys(), '1');
  });

  test('a hold is the machine\'s: filed under one name, it holds a key sent through another alias of that machine, and not a key to another machine', async () => {
    const p = await pane('alias', bashDialog('npm run deploy'), { sid: SID });
    items._reset([held({ target: p.byIndex, hash: p.hash, screen: p.text })]);   // filed under box-a
    // Each alias reaches a machine that names itself: box-a-public is box-a, box-c-public is box-c.
    const own = { 'box-a-public': ['box-a'], 'box-c-public': ['box-c'] };
    const calls = peers({ facts: async (a, host) => ({ ...(await dispatchLocal('delegates.holdFacts', a)), machine: own[host] ?? [host] }) });
    for (const [op, args] of [['tmux.answer', { target: p.window, key: '1' }], ['tmux.keys', { target: p.paneId, keys: ['1'] }], ['agents.answer', { id: SID, key: '1' }]]) {
      const r = await dispatch(op, { host: 'box-a-public', ...args, actor: 'manager' });
      assert.deepEqual([r.ok, r.refused, r.host], [false, true, 'box-a-public'], `${op}: ${JSON.stringify(r)}`);
      assert.match(r.reason, /with the owner's delegate \(dn_r1\)/, op);
    }
    assert.ok(calls.every((c) => c.host === 'box-a-public'), 'asked where each would land, on that alias');
    assert.deepEqual(pressed(calls), [], 'nothing sent');
    assert.equal(await p.keys(), '', 'nothing typed');
    // Another machine reached through an alias of its own: asked (the hold could have been its), and let through.
    calls.length = 0;
    const other = await dispatch('tmux.answer', { host: 'box-c-public', target: p.window, key: '1', actor: 'manager' });
    assert.equal(other.ok, true, JSON.stringify(other));
    assert.deepEqual(calls.map((c) => [c.host, c.op]), [['box-c-public', 'delegates.holdFacts'], ['box-c-public', 'tmux.answer']]);
    assert.equal(await p.keys(), '1');
    // The fleet catalog ties an alias to its machine on its own, whatever names the machine gives itself.
    await writeFile(process.env.DROVER_FLEET_CATALOG, JSON.stringify({ hosts: [{ name: 'box-a', ssh: 'box-a', aliases: ['box-a-public'] }] }));
    try {
      remote.stopAll();
      peers({ facts: async (a) => ({ ...(await dispatchLocal('delegates.holdFacts', a)), machine: ['ip-10-0-0-5'] }) });
      const r = await dispatch('tmux.keys', { host: 'box-a-public', target: p.window, keys: ['2'], actor: 'manager' });
      assert.equal(r.refused, true, JSON.stringify(r)); assert.match(r.reason, /dn_r1/);
      // A hold filed under the name the machine gives itself (a hook's event names its own host) holds a key sent by its fleet name.
      items._reset([held({ host: 'ip-10-0-0-5', target: p.byIndex, hash: p.hash, screen: p.text })]);
      const byName = await dispatch('tmux.keys', { host: 'box-a', target: p.window, keys: ['2'], actor: 'manager' });
      assert.equal(byName.refused, true, JSON.stringify(byName)); assert.match(byName.reason, /dn_r1/);
    } finally { await rm(process.env.DROVER_FLEET_CATALOG, { force: true }); }
    assert.equal(await p.keys(), '1', 'nothing more typed');
  });

  test('a hold on this machine holds nothing sent to another: no host is asked, and the key goes', async () => {
    const p = await pane('local', bashDialog('npm run deploy'), { sid: SID });
    const calls = peers();
    for (const host of [null, 'hub', 'HUB-MAC']) {
      items._reset([held({ host, target: 'work:@99' })]);
      assert.deepEqual(items.heldHosts(), [], `${host}: this machine's own`);
      assert.equal(items.holding(), true, `${host}: held here`);
    }
    const r = await dispatch('tmux.answer', { host: 'box-a-public', target: p.window, key: '1', actor: 'manager' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(asked(calls), 0, 'nothing asked first');
    assert.equal(await p.keys(), '1');
  });

  test('a host that cannot say where a key would land is refused only while the hub holds a dialog there', async () => {
    const p = await pane('old', bashDialog('npm run deploy'), { sid: SID });
    items._reset([held({ host: 'old-box', target: 'work:@3' })]);
    const calls = peers();
    const r = await dispatch('tmux.answer', { host: 'old-box', target: 'work:@3', key: '1', actor: 'manager' });
    assert.equal(r.refused, true); assert.match(r.reason, /old-box cannot say which pane this would act on \(its Drover predates delegates\.holdFacts/);
    assert.deepEqual(pressed(calls), []);
    // A hold on another host asks old-box nothing.
    items._reset([held({ host: 'box-a', target: p.window })]);
    const before = asked(calls);
    const ok = await dispatch('tmux.answer', { host: 'old-box', target: 'work:@3', key: '1', actor: 'manager' });
    assert.equal(ok.ok, true, JSON.stringify(ok)); assert.equal(ok.pressed, 'tmux.answer');
    assert.equal(asked(calls), before, 'nothing asked first');
    // A reply that is not facts is refused too.
    items._reset([held({ target: p.window })]);
    peers({ facts: () => ({ kind: 'maybe' }) });
    assert.match((await dispatch('tmux.keys', { host: 'box-a', target: p.window, keys: ['1'], actor: 'manager' })).reason, /did not say which pane/);
    assert.equal(await p.keys(), '');
  });
});

describe('the hub\'s holds, read by a process that does not own them', () => {
  test('a peer\'s rpc on the hub reads the file again whenever it changed: a hold filed after it started holds there, and one that ended does not', () => {
    const file = path.join(process.env.DROVER_STATE, 'delegate-items.json');
    mkdirSync(process.env.DROVER_STATE, { recursive: true });
    const write = (list) => writeFileSync(file, JSON.stringify({ items: Object.fromEntries(list.map((it) => [it.id, it])) }));
    try {
      write([]);
      items._reset([], { fromFile: true });
      assert.equal(items.holding(), false);
      write([held({ host: null, target: 'work:@40' })]);
      assert.equal(items.holding(), true, 'filed by the hub after this process first read the file');
      assert.match(items.answerBlock('work:@40', 'manager', 'h') ?? '', /with the owner's delegate/);
      write([held({ host: null, target: 'work:@40', state: 'answered', closedAt: at() })]);
      assert.equal(items.holding(), false, 'answered since');
      assert.equal(items.holding('box-a'), false);
      write([held({ target: 'work:@41' })]);
      assert.equal(items.holding(), false, 'a hold on box-a is not this host\'s');
      assert.equal(items.holding('box-a'), true); assert.equal(items.holding('BOX-A'), true, 'a host name in any case');
      assert.deepEqual(items.heldPrompts('box-a'), []);
    } finally { items._reset(); }
  });
});
