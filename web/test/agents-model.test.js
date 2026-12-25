// The one agent model (ui/agents.js): the state every surface shows, who decided it, when a pane has to be read at
// all, and what sending a text does, whatever the channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveState, screenNeeded, sendPlan, channelsFor, slashCommand, literalSlash, rollup, countStates, laneOf, stateOf, stateGlyph, STATE_GLYPH, STATES, sortAgents, groupAgents, projectOf, attention, summaryLine, matchesAgent, reportedState } from '../ui/agents.js';
import { stripsFor } from '../ui/lanes.js';

const T = Date.parse('2026-12-20T05:00:00Z');
const st = (ev) => { const r = resolveState(ev); return [r.state, r.source]; };

test('state: structured evidence decides, in trust order', () => {
  assert.deepEqual(st({ live: false, status: 'busy' }), ['ended', 'engine']);
  assert.deepEqual(st({ status: 'busy', own: true }), ['blocked', 'engine'], 'a prompt the engine holds');
  assert.deepEqual(st({ status: 'idle', approval: true }), ['blocked', 'engine']);
  assert.deepEqual(st({ status: 'busy', pendingAsk: true }), ['blocked', 'transcript'], 'a question in the transcript nobody answered');
  assert.deepEqual(st({ status: 'waiting', waitsFor: 'permission prompt' }), ['blocked', 'engine'], 'the engine says what it waits for');
  assert.equal(resolveState({ status: 'waiting', waitsFor: 'permission prompt', screen: 'dialog' }).verified, true);
  assert.equal(resolveState({ status: 'waiting', waitsFor: 'permission prompt', screen: 'busy' }).state, 'blocked', 'its own record outranks a screen the reader did not recognise');
  assert.deepEqual(st({ status: 'waiting' }), ['idle', 'engine'], 'a bare "waiting" with nothing it waits for is not a block');
  assert.deepEqual(st({ status: 'busy' }), ['working', 'engine']);
  assert.deepEqual(st({ status: 'active' }), ['working', 'engine'], 'a Codex thread');
  assert.deepEqual(st({ status: 'inactive' }), ['idle', 'engine'], 'a word that only contains "active" is not working');
  assert.deepEqual(st({ status: 'idle' }), ['idle', 'engine']);
  assert.deepEqual(st({ status: 'ready' }), ['idle', 'engine']);
  assert.deepEqual(st({ status: 'unknown' }), ['unknown', 'engine'], 'nothing says');
  assert.deepEqual(st({}), ['unknown', 'engine']);
});

test('state: the screen is the fallback, and the check on a block', () => {
  assert.deepEqual(st({ status: 'idle', screen: 'dialog' }), ['blocked', 'screen'], 'a dialog only the screen knows of');
  assert.deepEqual(st({ status: 'idle', screen: 'idle', held: true }), ['blocked', 'screen']);
  assert.deepEqual(st({ status: 'idle', screen: 'busy' }), ['working', 'screen']);
  assert.deepEqual(st({ status: 'unknown', screen: 'idle' }), ['idle', 'screen'], 'no engine status: the screen decides');
  assert.deepEqual(st({ status: 'unknown', screen: 'unknown' }), ['unknown', 'screen']);
  // Both saw it: the structured source is credited and the screen verified it.
  const both = resolveState({ status: 'busy', statusAt: T, report: { state: 'blocked', at: T + 5000 }, screen: 'dialog' });
  assert.deepEqual([both.state, both.source, both.verified], ['blocked', 'report', true]);
  assert.equal(resolveState({ status: 'busy', pendingAsk: true, screen: 'dialog' }).verified, true);
  // A question in the transcript stands when the screen reader does not recognise the dialog (a UI change in the agent).
  assert.deepEqual(st({ status: 'busy', pendingAsk: true, screen: 'unknown' }), ['blocked', 'transcript']);
});

test('state: a timed report counts while it is not older than the engine status; a block whose dialog is gone was answered', () => {
  assert.deepEqual(st({ status: 'idle', statusAt: T, report: { state: 'working', at: T + 3000 } }), ['working', 'report'], 'the hook fired before the registry was written');
  assert.deepEqual(st({ status: 'idle', statusAt: T, report: { state: 'working', at: T - 60_000 } }), ['idle', 'engine'], 'the turn it reported has ended since');
  assert.deepEqual(st({ status: 'busy', statusAt: T, report: { state: 'blocked', at: T + 9000 } }), ['blocked', 'report'], 'not read yet: the report stands');
  assert.deepEqual(st({ status: 'busy', statusAt: T, report: { state: 'blocked', at: T + 9000 }, screen: 'busy' }), ['working', 'engine'], 'read, and no dialog: it was answered');
  assert.deepEqual(st({ status: 'idle', statusAt: T + 60_000, report: { state: 'blocked', at: T } }), ['idle', 'engine'], 'an old block from a turn long over');
  assert.deepEqual(st({ status: 'busy', statusAt: T, report: { state: 'working', at: T + 1000 }, screen: 'idle' }), ['working', 'engine'], 'the engine still says busy');
  assert.deepEqual(st({ report: { state: 'working', at: T } }), ['working', 'report'], 'no engine status at all (an agent that only reports)');
  assert.deepEqual(st({ report: { state: 'idle', at: T } }), ['idle', 'report']);
});

test('state: a window option with no time is a hint the engine status outranks', () => {
  assert.equal(reportedState('waiting-on-input'), 'blocked');
  assert.equal(reportedState('Done'), 'idle');
  assert.equal(reportedState('nonsense'), null);
  assert.deepEqual(st({ status: 'idle', report: { state: 'working' } }), ['idle', 'engine'], 'a stale hint: the engine knows it is idle');
  assert.deepEqual(st({ status: 'busy', report: { state: 'waiting-on-input' } }), ['blocked', 'report'], 'a hinted block during a running turn, not read yet');
  assert.deepEqual(st({ status: 'busy', report: { state: 'waiting-on-input' }, screen: 'busy' }), ['working', 'engine'], 'read: the permission was granted, the hint is stale');
  assert.deepEqual(st({ status: 'idle', report: { state: 'waiting-on-input' } }), ['idle', 'engine'], 'an idle-prompt notice is not a dialog');
  assert.deepEqual(st({ status: 'unknown', report: { state: 'working' } }), ['working', 'report'], 'nothing else knows: the hint decides');
  assert.deepEqual(st({ status: 'idle', report: { state: 'error' } }), ['error', 'report'], 'a session at rest whose last turn failed');
  assert.deepEqual(st({ status: 'unknown', report: { state: 'error' }, screen: 'idle' }), ['idle', 'screen'], 'a window nothing else is known of: the option may be left over, its screen says');
});

test('state: done is finished and not looked at since; a failed turn stays until looked at', () => {
  assert.deepEqual(st({ status: 'idle', finishedAt: T, seenAt: T - 1000 }), ['done', 'engine']);
  assert.deepEqual(st({ status: 'idle', finishedAt: T, seenAt: T + 1000 }), ['idle', 'engine']);
  assert.deepEqual(st({ status: 'idle', finishedAt: 0, seenAt: 0 }), ['idle', 'engine'], 'a session that never finished a turn is not done');
  assert.deepEqual(st({ status: 'busy', finishedAt: T, seenAt: 0 }), ['working', 'engine'], 'working again');
  assert.deepEqual(st({ status: 'idle', statusAt: T, report: { state: 'error', at: T + 1000 }, seenAt: T }), ['error', 'report']);
  assert.deepEqual(st({ status: 'idle', statusAt: T, report: { state: 'error', at: T + 1000 }, seenAt: T + 5000 }), ['idle', 'engine'], 'seen since');
  assert.deepEqual(st({ status: 'busy', statusAt: T + 9000, report: { state: 'error', at: T } }), ['working', 'engine'], 'a new turn');
});

test('roll-up, counts, lanes and glyphs', () => {
  assert.equal(rollup(['idle', 'working', 'done']), 'done');
  assert.equal(rollup(['idle', 'blocked', 'error']), 'blocked');
  assert.equal(rollup([]), 'unknown');
  assert.deepEqual([laneOf('blocked'), laneOf('working'), laneOf('done'), laneOf('error'), laneOf('idle')], ['wait', 'work', 'idle', 'idle', 'idle']);
  assert.equal(stateOf({ lane: 'wait' }), 'blocked', 'a row from a daemon that sends no state');
  assert.equal(stateOf({ lane: 'wait', state: 'error' }), 'error');
  const c = countStates([{ state: 'blocked' }, { state: 'done' }, { lane: 'work' }, { state: 'idle' }, {}]);
  assert.deepEqual([c.blocked, c.done, c.working, c.idle, c.unknown, c.total], [1, 1, 1, 1, 1, 5]);
  for (const set of ['unicode', 'ascii']) assert.equal(new Set(STATES.map((s) => STATE_GLYPH[set][s])).size, STATES.length, `${set}: every state has its own shape`);
  assert.equal(stateGlyph('blocked', 'ascii'), '!');
  assert.equal(stateGlyph('nope'), '·');
  assert.equal(summaryLine([{ state: 'blocked' }, { state: 'working' }, { state: 'working' }, { state: 'idle' }]), '1 needs you · 2 working · 1 idle');
});

test('screenNeeded: a pane is read to verify a block, when nothing reports, or when the agent is at rest; not for a turn that reports and writes', () => {
  const pane = { pane: 'w:@1.%1', live: true };
  assert.equal(screenNeeded({ ...pane, status: 'busy', reporting: true, quietMs: 1000 }), null, 'working, reporting, writing: its screen says nothing new');
  assert.equal(screenNeeded({ ...pane, status: 'busy', reporting: true, quietMs: 45_000 }), 'quiet', 'a running turn that stopped writing may sit on a dialog');
  assert.equal(screenNeeded({ ...pane, status: 'busy', reporting: false, quietMs: 1000 }), 'unreported');
  assert.equal(screenNeeded({ ...pane, status: 'busy', reporting: true, quietMs: 1000, report: { state: 'blocked', at: T } }), 'verify');
  assert.equal(screenNeeded({ ...pane, status: 'busy', reporting: true, pendingAsk: true }), 'verify');
  assert.equal(screenNeeded({ ...pane, status: 'waiting', waitsFor: 'permission prompt', reporting: true }), 'verify', 'the engine says it waits: read the dialog it shows');
  assert.equal(screenNeeded({ ...pane, status: 'idle', reporting: true }), 'at-rest', 'held messages and typed text show only there');
  assert.equal(screenNeeded({ ...pane, status: 'unknown' }), 'unknown');
  assert.equal(screenNeeded({ status: 'busy' }), null, 'no pane');
  assert.equal(screenNeeded({ ...pane, status: 'busy', own: true }), null, 'the engine holds the prompt');
});

test('channels: inbox where the engine has one, pane where there is a terminal', () => {
  assert.deepEqual(channelsFor({ engine: 'claude', tmux: 'w:@1' }), ['inbox', 'pane']);
  assert.deepEqual(channelsFor({ engine: 'claude', tmux: 'w:@1', inbox: false }), ['pane'], 'a Claude session listed without its socket');
  assert.deepEqual(channelsFor({ engine: 'claude', kind: 'headless' }), ['inbox']);
  assert.deepEqual(channelsFor({ engine: 'antigravity', tmux: 'w:@2' }), ['pane'], 'its only way in is its terminal');
  assert.deepEqual(channelsFor({ engine: 'cursor', kind: 'window', tmux: 'w:@3' }), ['pane']);
  assert.deepEqual(channelsFor({ engine: 'codex', kind: 'window', tmux: 'w:@3' }), ['pane'], 'a Codex window no thread was matched to');
  assert.deepEqual(channelsFor({ engine: 'grok' }), ['inbox']);
  assert.deepEqual(channelsFor({ engine: 'shell' }), []);
});

test('slash commands: a command is one word after the slash; a path is not; // is a literal slash', () => {
  assert.equal(slashCommand('/compact'), '/compact');
  assert.equal(slashCommand('  /model opus'), '/model');
  assert.equal(slashCommand('/plugin:reload now'), '/plugin:reload');
  assert.equal(slashCommand('/Users/me/app/x.ts is broken'), null);
  assert.equal(slashCommand('/ what'), null);
  assert.equal(slashCommand('see /compact'), null);
  assert.equal(slashCommand('/2fast'), null);
  assert.equal(literalSlash('//compact is a command'), '/compact is a command');
  assert.equal(literalSlash('/compact'), null);
});

test('sendPlan: one rule for every channel', () => {
  const both = { engine: 'claude', channels: ['inbox', 'pane'] };
  const paneOnly = { engine: 'antigravity', channels: ['pane'] };
  const inboxOnly = { engine: 'claude', channels: ['inbox'] };
  assert.equal(sendPlan(both, 'status?').channel, 'inbox');
  assert.equal(sendPlan(paneOnly, 'status?').channel, 'pane');
  assert.equal(sendPlan(both, 'status?', { via: 'pane' }).channel, 'pane');
  // A slash command goes where commands run, on its own.
  const cmd = sendPlan(both, '/compact');
  assert.deepEqual([cmd.channel, cmd.command, cmd.refused], ['pane', '/compact', undefined]);
  assert.equal(sendPlan(inboxOnly, '/compact').refused, true, 'no terminal to type it into');
  assert.match(sendPlan(inboxOnly, '/compact').reason, /\/\//, 'and how to send it as words');
  const lit = sendPlan(both, '//compact later please');
  assert.deepEqual([lit.channel, lit.text, lit.command], ['inbox', '/compact later please', undefined]);
  assert.deepEqual([sendPlan(both, '/compact', { via: 'inbox' }).channel, sendPlan(both, '/compact', { via: 'inbox' }).command], ['inbox', '/compact'], 'asked for by name: sent as text');
  assert.equal(sendPlan({ engine: 'grok', channels: ['inbox'] }, '/status').channel, 'inbox', 'a bot has no terminal commands');
  // A dialog on screen (rule 1): a message to an agent with an inbox waits there, and the plan says it is blocked
  // (ask) and queued. Naming the inbox, and queue (what it took before), plan the same.
  const blockedBoth = { ...both, screen: 'dialog' };
  const waits = (p) => [p.channel, p.refused, p.queued, p.ask];
  for (const opts of [{}, { via: 'inbox' }, { queue: true }]) assert.deepEqual(waits(sendPlan(blockedBoth, 'yes', opts)), ['inbox', undefined, true, true], JSON.stringify(opts));
  assert.match(sendPlan(blockedBoth, 'yes').why, /once the dialog is answered/);
  assert.deepEqual(waits(sendPlan({ engine: 'hermes', channels: ['inbox'], reported: true, hash: 'h' }, 'x')), ['inbox', undefined, true, true], 'an approval its gateway holds: the message waits behind it');
  assert.deepEqual(waits(sendPlan({ ...both, held: true }, 'hi')), ['inbox', undefined, true, true], 'a held message on screen is a block too');
  // Rule 4: what the caller sends to the terminal is refused unless forced; the reason names the inbox as the way that waits.
  const toPane = sendPlan(blockedBoth, 'yes', { via: 'pane' });
  assert.deepEqual([toPane.channel, toPane.refused, toPane.ask, toPane.queued], ['pane', true, true, undefined]);
  assert.match(toPane.reason, /through its inbox/);
  assert.equal(sendPlan(blockedBoth, 'yes', { via: 'pane', queue: true }).refused, true, 'queue is the inbox; a paste needs force');
  assert.equal(sendPlan(blockedBoth, 'yes', { via: 'pane', force: true }).refused, undefined);
  assert.deepEqual([sendPlan(blockedBoth, 'yes', { force: true }).channel, sendPlan(blockedBoth, 'yes', { force: true }).refused], ['pane', undefined], 'force alone types: the dialog is in the terminal');
  assert.deepEqual(waits(sendPlan(blockedBoth, 'yes', { force: true, queue: true })), ['inbox', undefined, true, true], 'both: the inbox, which touches nothing on screen');
  assert.deepEqual(waits(sendPlan({ engine: 'claude', channels: ['inbox'], reported: true, hash: 'h' }, 'x', { force: true })), ['inbox', undefined, true, true], 'no terminal to type into');
  // Rule 3: no inbox, so the message could only be typed over the dialog.
  const paneBlocked = sendPlan({ ...paneOnly, held: true }, 'hi');
  assert.deepEqual([paneBlocked.channel, paneBlocked.refused, paneBlocked.ask], ['pane', true, true]);
  assert.doesNotMatch(paneBlocked.reason, /inbox/, 'no inbox to offer');
  assert.equal(sendPlan({ ...paneOnly, screen: 'dialog' }, 'hi', { queue: true }).refused, true, 'queue has no inbox to use');
  assert.deepEqual([sendPlan({ ...paneOnly, screen: 'dialog' }, 'hi', { force: true }).channel, sendPlan({ ...paneOnly, screen: 'dialog' }, 'hi', { force: true }).refused], ['pane', undefined]);
  // Rule 2: a slash command only runs typed, so it is refused (never queued as words), and force types it.
  const cmdBlocked = sendPlan(blockedBoth, '/compact');
  assert.deepEqual([cmdBlocked.channel, cmdBlocked.refused, cmdBlocked.ask, cmdBlocked.queued, cmdBlocked.command], ['pane', true, true, undefined, '/compact']);
  assert.equal(sendPlan(blockedBoth, '/compact', { queue: true }).refused, true, 'queue does not turn a command into words');
  assert.deepEqual([sendPlan(blockedBoth, '/compact', { force: true }).channel, sendPlan(blockedBoth, '/compact', { force: true }).refused], ['pane', undefined]);
  assert.deepEqual(waits(sendPlan(blockedBoth, '/compact', { via: 'inbox' })), ['inbox', undefined, true, true], 'sent as words on purpose: it waits like a message');
  // An ask answered with words (a question in its last reply, a Hermes clarify) is not a dialog: nothing waits.
  const reply = sendPlan({ ...both, answer: 'reply', reported: true, hash: 'h' }, 'the second one');
  assert.deepEqual([reply.channel, reply.refused, reply.queued, reply.ask], ['inbox', undefined, undefined, undefined]);
  // Text typed in its terminal and not sent: a paste would be sent together with it. The inbox touches nothing there.
  const typing = { ...both, typed: true };
  assert.equal(sendPlan(typing, 'status?').refused, undefined, 'a message goes through the inbox');
  assert.deepEqual([sendPlan(typing, '/compact').refused, sendPlan(typing, '/compact').typed], [true, true]);
  assert.deepEqual([sendPlan({ ...paneOnly, typed: true }, 'hi').refused, sendPlan({ ...paneOnly, typed: true }, 'hi').ask], [true, undefined], 'refused, and not as a dialog');
  // Rule 5 with a dialog too: the inbox still takes a message past typed text; the terminal still refuses.
  assert.deepEqual(waits(sendPlan({ ...blockedBoth, typed: true }, 'hi')), ['inbox', undefined, true, true]);
  assert.equal(sendPlan({ ...blockedBoth, typed: true }, 'hi', { via: 'pane' }).refused, true);
  assert.equal(sendPlan(typing, '/compact', { force: true }).refused, undefined);
  // Nothing to send to, and bad arguments, say so.
  assert.equal(sendPlan({ engine: 'shell', channels: [] }, 'x').refused, true);
  assert.equal(sendPlan(both, 'x', { via: 'carrier-pigeon' }).refused, true);
  assert.equal(sendPlan(inboxOnly, 'x', { via: 'pane' }).refused, true);
});

test('lists: board order, groups that roll up, attention, projects', () => {
  const rows = [
    { id: 'a', state: 'idle', since: 5, cwd: '/home/me/code/app', host: 'box-a', tmux: 'work:@1' },
    { id: 'b', state: 'blocked', since: 1, cwd: '/home/me/code/app/.claude/worktrees/fix-login', host: 'box-a', tmux: 'work:@2' },
    { id: 'c', state: 'working', since: 9, cwd: '/home/me/code/site', host: 'box-b', tmux: 'web:@1' },
    { id: 'd', state: 'done', since: 3, cwd: '/home/me/code/site', host: 'box-b' },
    { id: 'e', state: 'working', since: 2, cwd: null, host: 'box-b' },
  ];
  assert.deepEqual(sortAgents(rows).map((r) => r.id), ['b', 'd', 'c', 'e', 'a']);
  const g = groupAgents(rows);
  assert.deepEqual(g.map((x) => [x.label, x.state, x.agents.map((r) => r.id).join('')]), [['app', 'blocked', 'ba'], ['site', 'done', 'dc'], ['no project', 'working', 'e']]);
  assert.deepEqual(groupAgents(rows, 'host').map((x) => [x.label, x.state]), [['box-a', 'blocked'], ['box-b', 'done']]);
  assert.deepEqual(groupAgents(rows, 'session').map((x) => x.label), ['work', 'no terminal', 'web']);
  assert.deepEqual(attention(rows).map((r) => r.id), ['b', 'd']);
  assert.deepEqual(attention(rows, { working: true }).map((r) => r.id), ['b', 'd', 'c', 'e']);
  assert.equal(projectOf('/Volumes/Big/mac-worktrees/drover/feat-x'), 'drover', 'worktrees collected per repo: <base>-worktrees/<repo>/<branch>');
  assert.equal(projectOf('/Volumes/Big/app-worktrees/feat-x'), 'app');
  assert.equal(projectOf('/home/me/code/app/'), 'app');
  assert.equal(projectOf(''), null);
});

test('matchesAgent: an id, a prefix, a name, a window, a pane, name@host', () => {
  const row = { id: '791ac51d-a5a6-4ca8', sessionId: '791ac51d-a5a6-4ca8', name: 'reviewer', host: 'box-a', tmux: 'work:@12', pane: '%40', windowName: 'review' };
  for (const q of ['791ac51d-a5a6-4ca8', '791a', 'reviewer', 'work:@12', '%40', 'review', 'reviewer@box-a']) assert.equal(matchesAgent(row, q), true, q);
  for (const q of ['791', 'review-other', 'work:@1', 'reviewer@box-b', '']) assert.equal(matchesAgent(row, q), false, q);
  assert.equal(matchesAgent({ ...row, host: 'local' }, 'reviewer@mini', { host: 'mini' }), true, 'this machine by its own name');
});

test('strips are agents: state, source and channels ride on every board row', () => {
  const now = T + 60_000;
  const host = (sessions, windows = []) => ({ host: 'h', sessions, windows });
  const sess = (status, extra = {}) => ({ id: 'a', sessionId: 'a', engine: 'claude', live: true, status, tmux: 'w:@1.%7', socket: '/tmp/cc.sock', cwd: '/home/me/code/app', ...extra });
  const [busy] = stripsFor(host([sess('busy')]), {}, now);
  assert.deepEqual([busy.state, busy.stateSource, busy.lane, busy.channels, busy.pane, busy.project], ['working', 'engine', 'work', ['inbox', 'pane'], '%7', 'app']);
  // A question in the transcript blocks with its own words, no pane read.
  const [asked] = stripsFor(host([sess('busy', { pendingAsk: { question: 'Which region?', options: [{ n: 1, label: 'us-east-1' }, { n: 2, label: 'eu-west-1' }] } })]), {}, now);
  assert.deepEqual([asked.state, asked.stateSource, asked.lane, asked.ask.text, asked.ask.options.length], ['blocked', 'transcript', 'wait', 'Which region?', 2]);
  // The engine's own record: a Claude Code session that says it waits for a permission prompt, and the tool call that is open.
  const [eng] = stripsFor(host([sess('waiting', { waitingFor: 'permission prompt', activity: 'Bash: Remove the build folder' })]), {}, now);
  assert.deepEqual([eng.state, eng.stateSource, eng.lane, eng.ask.text], ['blocked', 'engine', 'wait', 'permission prompt: Bash: Remove the build folder']);
  // A hook report: blocked with the report's own reason until a screen says otherwise.
  const [rep] = stripsFor(host([sess('busy', { statusUpdatedAt: T, report: { state: 'blocked', at: T + 5000, event: 'permission', message: 'Bash: rm -rf target/' } })]), {}, now);
  assert.deepEqual([rep.state, rep.stateSource, rep.ask.text], ['blocked', 'report', 'permission prompt: Bash: rm -rf target/']);
  const [answered] = stripsFor(host([sess('busy', { statusUpdatedAt: T, report: { state: 'blocked', at: T + 5000 } })], [{ target: 'w:@1', screen: { state: 'busy' }, agent: { sessionId: 'a' } }]), {}, now);
  assert.deepEqual([answered.state, answered.lane, answered.ask], ['working', 'work', null]);
  // Done: finished (its last reply) and not seen since; seen makes it idle.
  const [done] = stripsFor(host([sess('idle', { reply: { ts: new Date(T).toISOString(), end: 'All 12 tests pass.' }, seenAt: T - 5000 })]), {}, now);
  assert.deepEqual([done.state, done.lane], ['done', 'idle']);
  assert.equal(stripsFor(host([sess('idle', { reply: { ts: new Date(T).toISOString(), end: 'x' }, seenAt: T + 5000 })]), {}, now)[0].state, 'idle');
  // A window option hint (@ai_state) and a window nobody matched to a session.
  const [hint] = stripsFor(host([sess('busy')], [{ target: 'w:@1', aiState: 'waiting-on-input', agent: { sessionId: 'a' } }]), {}, now);
  assert.deepEqual([hint.state, hint.stateSource], ['blocked', 'report']);
  const [win] = stripsFor(host([], [{ target: 'w:@9', name: 'codex', screen: { state: 'idle' }, agent: { engine: 'codex', status: 'unknown' }, agentPane: '%9', cwd: '/home/me/code/site' }]), {}, now);
  assert.deepEqual([win.state, win.stateSource, win.channels, win.kind, win.pane, win.project], ['idle', 'screen', ['pane'], 'window', '%9', 'site']);
  // An engine with no inbox, and a Claude session listed without its socket.
  assert.deepEqual(stripsFor(host([sess('idle', { engine: 'antigravity' })]), {}, now)[0].channels, ['pane']);
  assert.deepEqual(stripsFor(host([sess('idle', { socket: null })]), {}, now)[0].channels, ['pane']);
});

// ---------------------------------------------------------------- a request its hook holds (core/requests.js)
const REQ = { id: 'rq_0123abcd', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm test', dialog: { question: 'Run a command: npm test', options: [{ n: 1, label: 'Allow' }, { n: 2, label: 'Deny' }] }, keys: ['1', '2', 'Enter', 'Escape'], hash: 'rq_0123abcd', via: 'hook', answer: 'hook' };

test('a request its hook holds: blocked, from its own report, saying exactly what it asks; verified when the screen shows it', () => {
  assert.deepEqual(resolveState({ live: true, status: 'waiting', waitsFor: 'permission prompt', request: REQ }), { state: 'blocked', source: 'report', why: 'it asks to run a command: npm test' });
  assert.equal(resolveState({ live: true, status: 'waiting', request: REQ, screen: 'dialog' }).verified, true);
  const q = { ...REQ, kind: 'question', title: 'Fruit', questions: [{ question: 'Which fruit?', options: [{ label: 'Apple' }] }] };
  assert.equal(resolveState({ live: true, status: 'waiting', request: q }).why, 'it asks: Which fruit?');
  // It outranks the engine's own word for it and the screen: it is the most exact evidence there is.
  assert.equal(resolveState({ live: true, status: 'idle', request: REQ, screen: 'idle' }).state, 'blocked');
  assert.equal(resolveState({ live: false, request: REQ }).state, 'ended', 'an agent that ended waits on nothing');
});

test('a held request needs no pane read: its hook says what it asks', () => {
  assert.equal(screenNeeded({ pane: true, live: true, status: 'waiting', waitsFor: 'permission prompt', request: true }), null);
  assert.equal(screenNeeded({ pane: true, live: true, status: 'waiting', waitsFor: 'permission prompt' }), 'verify', 'without one, the block is verified on screen');
});

test('a board strip carries the request, with the request id as its hash and the request\'s own options', () => {
  const s = { id: 'a', sessionId: 'a', live: true, status: 'waiting', waitingFor: 'permission prompt', tmux: 'w:@1.%1', request: REQ, dialog: REQ.dialog, hash: REQ.id, keys: REQ.keys, prompt: { kind: 'approval', id: REQ.id, via: 'hook' } };
  const [strip] = stripsFor({ host: 'h', sessions: [s], windows: [] }, {}, T);
  assert.deepEqual([strip.state, strip.stateSource, strip.lane], ['blocked', 'report', 'wait']);
  assert.equal(strip.stateWhy, 'it asks to run a command: npm test');
  assert.equal(strip.request.id, REQ.id);
  assert.equal(strip.hash, REQ.id, 'a key pressed with this hash is answered for this request and no other');
  assert.deepEqual(strip.dialog.options.map((o) => o.label), ['Allow', 'Deny']);
  assert.deepEqual(strip.keys, REQ.keys);
  assert.match(strip.ask.text, /Run a command: npm test/);
});
