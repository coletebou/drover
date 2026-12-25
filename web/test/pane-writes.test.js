// Which ops type into a pane or press its keys, found by running them, not listed by hand: a stand-in `tmux` first on
// PATH records every send-keys, load-buffer and paste-buffer (and runs none of them) and passes any other command to
// a private tmux server, where one pane shows a permission dialog and one an idle prompt, each with a Claude session
// in it. Every op that wrote to a pane must be marked mutating, so the MCP server's generated tools and drover_op give
// it the server's actor, and every MCP tool that sends one of them must carry that actor and never one a call names:
// an op that defaults to the owner passes the delegate's holds. Nothing here reaches the user's tmux or sessions.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasTmux, startPrivateTmux } from './private-tmux.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'drover-pane-writes-'));
for (const k of Object.keys(process.env)) if (k.startsWith('DROVER_ASK_') || k === 'DROVER_DELEGATES' || k === 'DROVER_MCP_ACTOR') delete process.env[k];
Object.assign(process.env, {
  HOME: tmp, DROVER_CACHE: path.join(tmp, 'cache'), DROVER_STATE: path.join(tmp, 'state'), DROVER_DOTFILES: path.join(tmp, 'dotfiles'),
  DROVER_EVENTS: path.join(tmp, 'dotfiles', 'claude', 'drover-events.jsonl'), DROVER_PLUGINS: '', DROVER_HOST: 'probe-host', DROVER_OWNER: 'owner',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), CODEX_HOME: path.join(tmp, 'codex'), HERMES_HOME: path.join(tmp, 'hermes'),
  DROVER_FLEET_CATALOG: path.join(tmp, 'no-catalog.json'),
});
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await mkdir(path.join(tmp, 'claude', 'sessions'), { recursive: true });

// Ops this test does not run, each for what it would do here besides reading: none of them types into a pane.
const NOT_RUN = {
  'tmux.kill': 'ends the window the other ops act on',
  'terminals.open': 'starts a web terminal server on a port',
  'terminals.close': 'stops a web terminal server',
  'headless.stop': 'signals a headless agent\'s process',
  'skills.workshop.undo': 'runs the skill workshop on the account\'s skills',
  'skills.workshop.applyDraft': 'runs the skill workshop on the account\'s skills',
  'skills.workshop.discardDraft': 'runs the skill workshop on the account\'s skills',
  'reflections.edit': 'rewrites a reflections store',
};

describe('real tmux: every op that types into a pane or presses its keys is found by running it', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let server, api, META, isMutating, mcp, writers;
  const log = path.join(tmp, 'pane-writes.log');
  const SESSION = 'drover-pw-test';
  const panes = {};

  before(async () => {
    server = await startPrivateTmux({ prefix: 'droverpw-', session: SESSION, sessionArgs: ['-x', '120', '-y', '40'] });
    // The stand-in: writes are recorded and dropped, everything else goes to the private server.
    const bin = path.join(tmp, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, 'tmux'), `#!/bin/sh\nfor a in "$@"; do case "$a" in send-keys|paste-buffer) printf '%s\\n' "$*" >> "$PANE_WRITE_LOG"; exit 0;; load-buffer) cat >/dev/null; printf '%s\\n' "$*" >> "$PANE_WRITE_LOG"; exit 0;; esac; done\nexec ${JSON.stringify(server.bin)} "$@"\n`);
    await chmod(path.join(bin, 'tmux'), 0o755);
    await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
    await chmod(path.join(bin, 'claude'), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.PANE_WRITE_LOG = log;
    await writeFile(log, '');
    const { bashDialog, conversation } = await import('./dialog-screens.js');
    const rule = '─'.repeat(100);
    const screens = {
      dialog: { screen: bashDialog('npm run deploy'), sid: 'c0c0c0c0-0000-4000-8000-00000000000c', marker: 'esc to cancel' },
      idle: { screen: [conversation('Bash(npm test)'), rule, '❯ ', rule, '  ? for shortcuts', ''].join('\n'), sid: 'd0d0d0d0-0000-4000-8000-00000000000d', marker: '? for shortcuts' },
    };
    api = await import('../core/api.js');
    ({ META, isMutating } = await import('../core/ops-meta.js'));
    mcp = await import('../mcp/server.js');
    const { capture } = await import('../core/tmux.js');
    const rows = [];
    for (const [name, s] of Object.entries(screens)) {
      const script = path.join(server.dir, `${name}.cjs`);
      await writeFile(script, `process.stdout.write(${JSON.stringify(s.screen)}); process.stdin.setRawMode?.(true); process.stdin.on('data', () => {}); setInterval(() => {}, 1000);`);
      assert.equal(server.tmux(['new-window', '-d', '-t', SESSION, '-n', name, process.execPath, script]).status, 0);
      const [winId, paneId] = server.tmux(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{window_id} #{pane_id}']).stdout.trim().split(' ');
      for (let i = 0; i < 100 && !(await capture(`${SESSION}:${name}`, { lines: 60 })).includes(s.marker); i++) await new Promise((r) => setTimeout(r, 50));
      panes[name] = { sid: s.sid, window: `${SESSION}:${winId}` };
      rows.push({ pid: process.pid + rows.length, sessionId: s.sid, cwd: tmp, name, status: name === 'dialog' ? 'waiting' : 'idle', kind: 'interactive', startedAt: Date.now() - 60_000, tmux: `${SESSION}:${winId}.${paneId}` });
    }
    for (const r of rows) await writeFile(path.join(tmp, 'claude', 'sessions', `${r.pid}.json`), JSON.stringify({ ...r, pid: process.pid }));
  });
  after(async () => {
    (await import('../core/codex.js')).stopReadClient?.();
    await server?.stop();
    await rm(tmp, { recursive: true, force: true });
  });

  /** An argument of each kind a schema asks for, aimed at pane: the values an agent would send to answer or type. */
  function argsFor(op, pane, idForm) {
    const props = META[op]?.s?.properties ?? {};
    const out = {};
    const byName = { id: idForm === 'session' ? pane.sid : pane.window, target: pane.window, targets: [pane.window], key: '1', keys: ['1'], text: 'probe text', force: true, enter: true, wait: false, timeoutSec: 1, actor: 'probe-agent', source: 'probe' };
    for (const [k, p] of Object.entries(props)) {
      if (k === 'host') continue;
      if (k in byName) out[k] = byName[k];
      else if (META[op].s.required?.includes(k)) out[k] = p.type === 'number' ? 1 : p.type === 'boolean' ? true : p.type === 'array' ? [] : p.type === 'object' ? {} : 'x';
    }
    return out;
  }
  const written = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);

  test('the ops that wrote to a pane are found, and each is marked mutating', async () => {
    const candidates = api.OPS.filter((op) => { const p = META[op]?.s?.properties ?? {}; return ('id' in p || 'target' in p || 'targets' in p) && !(op in NOT_RUN); });
    writers = new Set();
    for (const op of candidates) {
      for (const pane of Object.values(panes)) {
        for (const idForm of ['session', 'window']) {
          const before = written().length;
          const call = api.dispatch(op, argsFor(op, pane, idForm)).catch((e) => e);
          await Promise.race([call, new Promise((r) => setTimeout(r, 10_000).unref())]);
          if (written().length > before) writers.add(op);
        }
      }
    }
    // The discovery itself must work: these are known to type or press keys (if one is missing, the panes or the
    // stand-in broke, not the ops).
    for (const op of ['tmux.send', 'tmux.keys', 'tmux.answer', 'sessions.answer', 'agents.send', 'agents.answer', 'agents.keys', 'agents.interrupt']) assert.ok(writers.has(op), `${op} was seen writing (${[...writers].join(', ')})`);
    for (const op of writers) assert.equal(isMutating(op), true, `${op} types into a pane: it must be marked mutating, so MCP gives it the server's actor`);
  });

  test('every MCP tool that sends one of them carries the server\'s actor, never one the call names', async () => {
    assert.ok(writers?.size, 'needs the ops found above');
    const calls = [];
    const s = mcp.createServer({ dispatch: async (op, args) => { calls.push({ op, args }); return { ok: true }; }, log: () => {} });
    const call = (name, args) => s.handleMessage({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } });
    const pane = panes.dialog;
    const sent = new Map();   // op -> the tools that sent it
    for (const tool of mcp.allTools()) {
      if (tool.name === 'drover_op') continue;
      const props = tool.inputSchema?.properties ?? {};
      const args = {};
      const byName = { id: pane.sid, agent: pane.sid, target: pane.window, key: '1', keys: ['1'], text: 'probe text', message: 'probe text', force: true };
      for (const [k, p] of Object.entries(props)) {
        if (k in byName) args[k] = byName[k];
        else if (tool.inputSchema.required?.includes(k)) args[k] = p.enum?.[0] ?? (p.type === 'number' || p.type === 'integer' ? 1 : p.type === 'boolean' ? true : p.type === 'array' ? [] : p.type === 'object' ? {} : 'x');
      }
      const from = calls.length;
      await call(tool.name, args).catch(() => null);
      for (const c of calls.slice(from)) if (writers.has(c.op)) { if (!sent.has(c.op)) sent.set(c.op, []); sent.get(c.op).push(tool.name); assert.equal(c.args?.actor, 'mcp', `${tool.name} sends ${c.op} as ${c.args?.actor}`); }
    }
    // And by name through drover_op, naming the owner: run as the server.
    for (const op of writers) {
      const from = calls.length;
      await call('drover_op', { op, args: { ...argsFor(op, pane, 'session'), actor: 'owner' } });
      const mine = calls.slice(from).filter((c) => c.op === op);
      assert.ok(mine.length, `drover_op ran ${op}`);
      for (const c of mine) assert.equal(c.args.actor, 'mcp', `drover_op ${op}`);
    }
    // Every op that types is reached by some tool of its own (or drover_op alone, by design: say which).
    for (const op of ['tmux.send', 'tmux.keys', 'tmux.answer', 'sessions.answer', 'agents.send', 'agents.answer', 'agents.keys']) assert.ok(sent.has(op), `${op} has a tool (${[...sent.keys()].join(', ')})`);
  });
});
