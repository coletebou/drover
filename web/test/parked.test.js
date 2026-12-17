// Parked Claude Code sessions (core/parked.js) and sessions.message resuming them (core/api.js): a pane at a shell
// prompt with `... --resume <id>` typed and not run gets one Enter, the new process's inbox is waited for, and the
// message goes in; anything else (a crashed session's empty prompt, the exit hint printed above it, a half-typed or
// suggested command, copy mode, two panes, resume: false) presses nothing. A private tmux server (its own TMUX_TMPDIR,
// no TMUX variable), a scratch Claude config dir, a fake `claude` that registers an inbox socket this test reads, and
// an empty truth file; nothing here reaches the user's tmux, sessions or hosts.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hasTmux, startPrivateTmux } from './private-tmux.js';

const tmp = await mkdtemp(path.join(tmpdir(), 'dpk-'));
process.env.DROVER_CACHE = path.join(tmp, 'cache');
process.env.DROVER_STATE = path.join(tmp, 'state');
process.env.DROVER_DOTFILES = path.join(tmp, 'dotfiles');
process.env.DROVER_EVENTS = path.join(tmp, 'events.jsonl');
process.env.DROVER_PLUGINS = '';
process.env.DROVER_HANDOFF_CHAINS = path.join(tmp, 'chains');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
process.env.CODEX_HOME = path.join(tmp, 'codex');
process.env.HERMES_HOME = path.join(tmp, 'hermes');
const REGISTRY = path.join(tmp, 'claude', 'sessions');
await mkdir(REGISTRY, { recursive: true });
// The board knows one other host (its cached rows are seeded by a test below; nothing is ever asked over ssh).
await mkdir(path.join(tmp, 'dotfiles', 'claude'), { recursive: true });
await writeFile(path.join(tmp, 'dotfiles', 'claude', 'fleet-hosts.txt'), 'box-b\n');
// `claude agents --json` is part of the session list, and a miss asks Codex for its threads: stand-ins for both.
const bin = path.join(tmp, 'bin');
await mkdir(bin, { recursive: true });
await writeFile(path.join(bin, 'claude'), '#!/bin/sh\necho "[]"\n');
await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n');
for (const b of ['claude', 'codex']) await chmod(path.join(bin, b), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const parked = await import('../core/parked.js');
const tmux = await import('../core/tmux.js');

const ID = (n) => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;

describe('typedResume: only a resume command typed at the prompt, cursor after it, counts', () => {
  const id = ID(1);
  const cmd = `cd /home/me/app && claude --dangerously-skip-permissions --resume ${id}`;
  const screen = (rows) => ({ plain: rows.join('\n'), raw: rows.join('\n'), cursorY: rows.length - 1 });

  test('a command typed at a two-line prompt', () => {
    const r = parked.typedResume(screen(['── parked Thu 05:09 · press Enter to resume ──', '@box app on master', `❯ ${cmd}`]));
    assert.deepEqual(r, { sessionId: id, line: `❯ ${cmd}` });
  });
  test('a command the shell wrapped over three rows, the id split between two', () => {
    const line = `❯ ${cmd}`;
    const rows = [line.slice(0, 30), line.slice(30, 60), line.slice(60)];
    assert.equal(parked.typedResume(screen(['@box app', ...rows])).sessionId, id);
  });
  test('--resume=<id> and a quoted id', () => {
    assert.equal(parked.typedResume(screen([`$ claude --resume='${id}'`])).sessionId, id);
    assert.equal(parked.typedResume(screen([`$ claude --resume=${id}`])).sessionId, id);
  });
  test('an id typed in capitals is matched in lower case', () => {
    assert.equal(parked.typedResume(screen([`$ claude --resume ${id.toUpperCase()}`])).sessionId, id);
  });
  test('Claude Code\'s exit hint above a fresh empty prompt is output, not a typed command', () => {
    assert.equal(parked.typedResume(screen(['Resume this session with:', `claude --resume ${id}`, '', '@box app on master', '❯'])), null);
  });
  test('the cursor below the command (it ran, and the shell has not drawn a prompt yet)', () => {
    assert.equal(parked.typedResume({ plain: `❯ ${cmd}\n\n`, raw: `❯ ${cmd}\n`, cursorY: 1 }), null);
  });
  test('the cursor on a row above the last one', () => {
    assert.equal(parked.typedResume({ plain: `❯ ${cmd}\nsomething below`, raw: '', cursorY: 0 }), null);
  });
  test('more typed after the id', () => {
    assert.equal(parked.typedResume(screen([`❯ ${cmd} && echo done`])), null);
  });
  test('a half-typed command whose rest is a faint autosuggestion: Enter would run only the typed half', () => {
    const typed = `❯ cd /home/me/app && claude --res`;
    const raw = `${typed}\x1b[38;5;8mume ${id}\x1b[0m`;
    assert.equal(parked.typedResume({ plain: `${typed}ume ${id}`, raw, cursorY: 0 }), null);
    assert.equal(parked.typedResume({ plain: `${typed}ume ${id}`, raw: `${typed}\x1b[90mume ${id}\x1b[39m`, cursorY: 0 }), null);
    assert.equal(parked.typedResume({ plain: `${typed}ume ${id}`, raw: `${typed}\x1b[2mume ${id}\x1b[22m`, cursorY: 0 }), null);
  });
  test('a coloured prompt and plainly typed text still count', () => {
    const raw = `\x1b[38;5;8m@box\x1b[0m \x1b[32m❯\x1b[0m ${cmd}`;
    assert.equal(parked.typedResume({ plain: `@box ❯ ${cmd}`, raw, cursorY: 0 }).sessionId, id);
  });
  test('no id, or not a session id', () => {
    assert.equal(parked.typedResume(screen(['❯ claude --resume'])), null);
    assert.equal(parked.typedResume(screen(['❯ claude --resume my-session'])), null);
    assert.equal(parked.typedResume(screen([''])), null);
  });
  test('isShell, atPrompt, endsFaint', () => {
    for (const c of ['zsh', '-zsh', 'bash', 'sh', 'fish', '/bin/zsh']) assert.equal(parked.isShell(c), true, c);
    for (const c of ['2.1.350', 'claude', 'node', 'vim', '', undefined]) assert.equal(parked.isShell(c), false, String(c));
    assert.equal(parked.atPrompt({ plain: 'a\n❯ \n\n', cursorY: 1 }), true);
    assert.equal(parked.atPrompt({ plain: 'a\nuser@box:~$ ', cursorY: 1 }), true);
    assert.equal(parked.atPrompt({ plain: 'a\n❯ x\n\n', cursorY: 2 }), false);
    assert.equal(parked.atPrompt({ plain: '❯ yu --resume x\nstarting...', cursorY: 1 }), false, 'a launcher\'s progress line is not a prompt');
    assert.equal(tmux.endsFaint('abc\x1b[90mdef\x1b[0m   '), true);
    assert.equal(tmux.endsFaint('\x1b[90mabc\x1b[0mdef'), false);
    assert.equal(tmux.endsFaint(''), false);
  });
});

describe('real tmux: sessions.message resumes a parked session', { skip: hasTmux ? false : 'tmux is not installed here' }, () => {
  let server, tmuxCmd, dispatch, codex;
  const SESSION = 'drover-park-test';
  const SOCKS = path.join(tmp, 's'), LOGS = path.join(tmp, 'logs');
  // A stand-in for `claude --resume <id>`: registers this pid with an inbox socket (as Claude Code 2.1.296+ does) and
  // logs each start and every user message it is sent. --dialog shows a question and never opens its inbox.
  const FAKE = path.join(tmp, 'fake-claude.cjs');
  const fakeSource = `
const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const a = process.argv.slice(2), id = a[a.indexOf('--resume') + 1];
const log = path.join(${JSON.stringify(LOGS)}, id + '.log');
fs.appendFileSync(log, 'start\\n');
if (a.includes('--dialog')) { process.stdout.write('\\x1b[2J\\x1b[H Trust this folder?\\n\\n ❯ 1. Yes, I trust this folder\\n   2. No, exit\\n\\n Enter to confirm · Esc to cancel\\n'); setInterval(() => {}, 1000); }
else {
  const delay = Number(process.env.FAKE_DELAY_MS || 300);
  setTimeout(() => {
    const sock = path.join(${JSON.stringify(SOCKS)}, process.pid + '.sock');
    net.createServer((c) => { let b = ''; c.setEncoding('utf8'); c.on('data', (d) => { b += d; }); c.on('end', () => { for (const l of b.split('\\n').filter(Boolean)) { const f = JSON.parse(l); if (f.type === 'user') fs.appendFileSync(log, 'msg ' + JSON.stringify(f.message.content) + '\\n'); } c.end(); }); })
      .listen(sock, () => {
        fs.writeFileSync(path.join(${JSON.stringify(REGISTRY)}, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: id, cwd: process.cwd(), name: 'fake', status: 'idle', kind: 'interactive', startedAt: Date.now(), messagingSocketPath: sock }));
        process.stdout.write('\\x1b[2J\\x1b[H fake claude ' + id + '\\n\\n────────\\n❯ \\n────────\\n  ? for shortcuts\\n');
      });
  }, delay);
  setInterval(() => {}, 1000);
}`;
  const starts = (id) => (existsSync(path.join(LOGS, `${id}.log`)) ? readFileSync(path.join(LOGS, `${id}.log`), 'utf8').split('\n').filter((l) => l === 'start').length : 0);
  const got = (id) => (existsSync(path.join(LOGS, `${id}.log`)) ? readFileSync(path.join(LOGS, `${id}.log`), 'utf8').split('\n').filter((l) => l.startsWith('msg ')).map((l) => JSON.parse(l.slice(4))) : []);
  const wait = async (pred, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await pred()) return true; await new Promise((r) => setTimeout(r, 50)); } return pred(); };
  const paneOf = (name) => tmuxCmd(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{pane_id}']).stdout.trim();
  const screen = (name) => tmuxCmd(['capture-pane', '-p', '-t', `${SESSION}:${name}`]).stdout;
  const cmdOf = (name) => tmuxCmd(['display-message', '-p', '-t', `${SESSION}:${name}`, '#{pane_current_command}']).stdout.trim();
  /** The transcript a session leaves on this host, so a pane typed with its id is one Claude Code can resume. */
  const transcript = async (id) => {
    const proj = path.join(tmp, 'claude', 'projects', tmp.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(proj, { recursive: true });
    await writeFile(path.join(proj, `${id}.jsonl`), JSON.stringify({ type: 'user', sessionId: id, cwd: tmp, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } }) + '\n');
  };
  /**
   * A window at an sh prompt; with `typed`, that text typed at the prompt (not run), as a parking tool leaves it, and
   * (known, the default) a transcript of the session it resumes.
   */
  const shellWindow = async (name, typed, { before = null, known = true } = {}) => {
    const sid = typed && /--resume (\S+)$/.exec(typed)?.[1];
    if (sid && known) await transcript(sid);
    assert.equal(tmuxCmd(['new-window', '-d', '-t', SESSION, '-n', name, '-c', tmp, 'env', 'PS1=❯ ', 'ENV=/dev/null', 'sh', '-i']).status, 0);
    assert.ok(await wait(() => /❯\s*$/.test(screen(name).trimEnd())), `the shell in ${name} drew its prompt`);
    if (before) { tmuxCmd(['send-keys', '-t', `${SESSION}:${name}`, '-l', before]); tmuxCmd(['send-keys', '-t', `${SESSION}:${name}`, 'Enter']); await wait(() => screen(name).trimEnd().endsWith('❯')); }
    if (typed) { tmuxCmd(['send-keys', '-t', `${SESSION}:${name}`, '-l', typed]); assert.ok(await wait(() => screen(name).replace(/\s+/g, '').endsWith(typed.replace(/\s+/g, ''))), 'the command is typed'); }
    return paneOf(name);
  };
  const resumeCmd = (id, extra = '') => `node ${FAKE} ${extra}--resume ${id}`;
  const messages = async () => (await readFile(process.env.DROVER_EVENTS, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'message');
  const send = (id, extra = {}) => dispatch('sessions.message', { id, text: 'status?', actor: 'park-test', ...extra });

  before(async () => {
    await mkdir(SOCKS, { recursive: true }); await mkdir(LOGS, { recursive: true });
    await writeFile(FAKE, fakeSource);
    server = await startPrivateTmux({ prefix: 'dpkt-', session: SESSION, sessionArgs: ['-x', '200', '-y', '30'] });
    tmuxCmd = server.tmux;
    ({ dispatch } = await import('../core/api.js'));
    codex = await import('../core/codex.js');
    Object.assign(parked._resume, { timeoutMs: 6000, everyMs: 50, enterTakesMs: 1500 });
  });
  beforeEach(async () => { await writeFile(process.env.DROVER_EVENTS, ''); });
  after(async () => {
    await server?.stop();
    codex?.stopReadClient(); codex?.sharedClient().stop();
    await rm(tmp, { recursive: true, force: true });
  });

  test('by its full id, with a transcript on disk (how a parked session is found): one Enter, the inbox, the message; the result and the event say resumed', async () => {
    const id = ID(2);
    // shellWindow writes the transcript the parked session left: the lookup finds it as a session not live (no socket).
    const pane = await shellWindow('parked-a', resumeCmd(id));
    const r = await send(id);
    assert.equal(r.ok, true);
    assert.equal(r.resumed, true);
    assert.equal(r.resume.pane, pane);
    assert.equal(r.resume.window, 'parked-a');
    assert.match(r.resume.command, new RegExp(`--resume ${id}$`));
    assert.equal(typeof r.resume.waitedMs, 'number');
    assert.equal(r.session.id, id);
    assert.ok(await wait(() => got(id).length === 1));
    assert.match(got(id)[0], /status\?/);
    assert.equal(starts(id), 1, 'one process started');
    assert.equal(cmdOf('parked-a'), 'node', 'the resume command runs in the pane');
    const [ev] = await messages();
    assert.equal(ev.resumed, true);
    assert.equal(ev.resume.pane, pane);
    assert.equal(ev.to.id, id);
    assert.equal(ev.delivery.ok, true);
    // Live now: the next message goes straight to its inbox, nothing pressed.
    const again = await send(id);
    assert.equal(again.resumed, undefined);
    assert.ok(await wait(() => got(id).length === 2));
    assert.equal(starts(id), 1);
  });

  test('by the name of the window it is parked in (not found by any other name), and by an id prefix', async () => {
    const id = ID(3);
    await shellWindow('parked-by-name', resumeCmd(id));
    const r = await send('parked-by-name');
    assert.equal(r.resumed, true);
    assert.equal(r.session.id, id);
    assert.ok(await wait(() => got(id).length === 1));
    const id4 = ID(4);
    await shellWindow('parked-prefix', resumeCmd(id4));
    const p = await send(id4.slice(0, 13));
    assert.equal(p.resumed, true);
    assert.equal(p.session.id, id4);
  });

  test('two messages at once: one Enter, both delivered', async () => {
    const id = ID(5);
    tmuxCmd(['set-environment', '-g', 'FAKE_DELAY_MS', '600']);
    await shellWindow('parked-twice', resumeCmd(id));
    const [a, b] = await Promise.all([send(id), send(id, { text: 'and again' })]);
    tmuxCmd(['set-environment', '-gu', 'FAKE_DELAY_MS']);
    assert.equal(a.ok && b.ok, true);
    assert.ok(await wait(() => got(id).length === 2));
    assert.equal(starts(id), 1, 'the second message waited for the first one\'s resume');
  });

  test('resume: false presses nothing and says where it is parked', async () => {
    const id = ID(6);
    const pane = await shellWindow('parked-no', resumeCmd(id));
    const before = screen('parked-no');
    await assert.rejects(send('parked-no', { resume: false }), (e) => {
      assert.match(e.message, new RegExp(`session ${id} is parked in pane %\\d+ .*resume is false, so it was not resumed`));
      assert.ok(e.message.includes(pane));
      return true;
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(screen('parked-no'), before, 'nothing typed');
    assert.equal(starts(id), 0);
    assert.equal((await messages()).length, 0, 'nothing recorded: nothing was attempted');
  });

  test('a crashed session (the exit hint printed above an empty prompt) is not resumed: the error it had, nothing pressed', async () => {
    const id = ID(7);
    await shellWindow('crashed', null, { before: `printf 'Resume this session with:\\nclaude --resume ${id}\\n'` });
    const before = screen('crashed');
    await assert.rejects(send(id), /session not found/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(screen('crashed'), before);
    assert.equal(starts(id), 0);
  });

  test('a pane in copy mode, or one whose window has synchronize-panes on, is never typed into', async () => {
    const id = ID(8);
    await shellWindow('parked-copy', resumeCmd(id));
    tmuxCmd(['copy-mode', '-t', `${SESSION}:parked-copy`]);
    await assert.rejects(send(id), /session not found/);
    tmuxCmd(['send-keys', '-t', `${SESSION}:parked-copy`, '-X', 'cancel']);
    tmuxCmd(['set-option', '-w', '-t', `${SESSION}:parked-copy`, 'synchronize-panes', 'on']);
    await assert.rejects(send(id), /session not found/);
    assert.equal(starts(id), 0);
    tmuxCmd(['set-option', '-w', '-t', `${SESSION}:parked-copy`, 'synchronize-panes', 'off']);
    assert.equal((await send(id)).resumed, true, 'resumed once the pane can take the key');
  });

  test('the same session typed in two panes: refused, nothing pressed', async () => {
    const id = ID(9);
    await shellWindow('dup-1', resumeCmd(id));
    await shellWindow('dup-2', resumeCmd(id));
    await assert.rejects(send(id), /is parked in more than one tmux pane .*none was resumed/);
    assert.equal(starts(id), 0);
  });

  test('a resume that shows a dialog before its inbox: stops, says so, records the attempt, never answers it', async () => {
    const id = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    await shellWindow('parked-dialog', resumeCmd(id, '--dialog '));
    const t0 = Date.now();
    await assert.rejects(send(id), (e) => {
      assert.match(e.message, /shows a dialog before taking messages/);
      assert.equal(e.resume.pressed, true);
      return true;
    });
    assert.ok(Date.now() - t0 < 5000, 'did not wait out the timeout');
    assert.equal(starts(id), 1);
    assert.match(screen('parked-dialog'), /Trust this folder\?/, 'the dialog is still up: nothing answered it');
    const [ev] = await messages();
    assert.equal(ev.delivery.ok, false);
    assert.equal(ev.delivery.resumed, true);
  });

  test('a resume command that exits at once: the pane is back at its prompt, and the error says to read it', async () => {
    const id = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
    await shellWindow('parked-fails', `node -e 'process.exit(3)' --resume ${id}`);
    await assert.rejects(send(id), /ran and the pane is back at a shell prompt/);
  });

  test('a half-typed command (more typed after the id) is not parked', async () => {
    const id = 'cccccccc-1111-4111-8111-cccccccccccc';
    await transcript(id);
    await shellWindow('half', `${resumeCmd(id)} --model x`);
    await assert.rejects(send(id), /session not found/);
    assert.equal(starts(id), 0);
  });

  test('a message sent after the first one pressed Enter (the pane runs the session now) waits for that resume', async () => {
    const id = 'dddddddd-1111-4111-8111-dddddddddddd';
    tmuxCmd(['set-environment', '-g', 'FAKE_DELAY_MS', '1500']);
    await shellWindow('parked-later', resumeCmd(id));
    const first = send(id);
    assert.ok(await wait(() => cmdOf('parked-later') === 'node'), 'the first message pressed Enter');
    const second = await send('parked-later', { text: 'second' });
    tmuxCmd(['set-environment', '-gu', 'FAKE_DELAY_MS']);
    assert.equal((await first).resumed, true);
    assert.equal(second.ok, true);
    assert.equal(second.resumed, true);
    assert.equal(second.resume.joined, true, 'it joined the resume in flight');
    assert.ok(await wait(() => got(id).length === 2));
    assert.equal(starts(id), 1);
  });

  test('a session id this host keeps no transcript of is not resumed (some other tool\'s --resume <uuid> is never run)', async () => {
    const id = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee';
    await shellWindow('other-tool', `node ${FAKE} --resume ${id}`, { known: false });
    await assert.rejects(send(id), /session not found/);
    await assert.rejects(send('other-tool'), /session not found/);
    assert.equal(starts(id), 0);
  });

  test('a name the board saw live on another host is not resumed from a local pane of that name', async () => {
    const api = await import('../core/api.js');
    const id = 'ffffffff-1111-4111-8111-ffffffffffff';
    await shellWindow('api-work', resumeCmd(id));
    await api.cache.get(api.cache.keyFor('fleet.host', {}, { host: 'box-b' }), async () => ({ host: 'box-b', ok: true, ts: new Date().toISOString(), sessions: [{ id: '12121212-aaaa-4bbb-8ccc-000000000001', engine: 'claude', name: 'api-work', live: true, status: 'idle' }] }), { fresh: true });
    await assert.rejects(api.local['sessions.message']({ id: 'api-work', text: 'hello' }), /session not found .*on box-b/);
    assert.equal(starts(id), 0, 'nothing pressed here');
  });

});
