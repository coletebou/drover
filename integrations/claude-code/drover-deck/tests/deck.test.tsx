// What the mod promises, checked against the engine itself with a pretend
// daemon beneath it. Every session, host and token here is invented.

import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { isLocal } from '../hooks/lib/daemon'
import {
  ago,
  clean,
  engineLabel,
  featureQuery,
  featuresOf,
  fleetOf,
  jumpArgv,
  resolve,
  rosterOf,
  signature,
  sendOutcome,
  spark,
  stallsOf,
  statusLabel,
} from '../hooks/lib/model'

// Invented, and spelled so that no secret scanner takes it for a real one.
const TOKEN = 'invented-for-this-test'
const NOW = Date.parse('2026-01-01T00:10:00.000Z')
const STATE = '/home/u/.local/state/drover'

const WAITING = {
  id: 's-1',
  name: 'deploy-api',
  host: 'box-a',
  engine: 'claude',
  since: '2026-01-01T00:07:00.000Z',
  kind: 'decision',
  headline: 'Allow the deploy to staging?',
  answer: 'keys',
  dialog: {
    question: 'Allow the deploy to staging?',
    options: [
      { n: 1, label: 'Yes', selected: true },
      { n: 2, label: 'No' },
    ],
  },
  hash: 'h1',
  keys: ['1', '2', 'Escape'],
}

const SUMMARY = {
  generatedAt: '2026-01-01T00:10:00.000Z',
  owner: 'owner',
  totals: { waiting: 1, working: 1, idle: 2, hosts: 2 },
  hosts: [
    { name: 'local', up: true, waiting: 0, working: 1, idle: 1 },
    { name: 'box-a', up: true, waiting: 1, working: 0, idle: 1 },
  ],
  manager: { up: true, lastNoteAt: null },
  waiting: [WAITING],
  working: [{ id: 's-2', name: 'demo-build', host: 'local', engine: 'codex', headline: 'running the suite' }],
}

const BOARD = {
  manager: { up: true, host: 'box-m', status: 'ready' },
  strips: [
    { id: 's-1', name: 'deploy-api', host: 'box-a', engine: 'claude', lane: 'wait', status: 'waiting', tmux: 'work:3' },
    { id: 's-2', name: 'demo-build', host: 'local', engine: 'codex', lane: 'work', status: 'busy', tmux: 'work:1' },
    { id: 's-3', name: 'web-a', host: 'local', engine: 'claude', lane: 'idle', status: 'idle' },
    { id: 's-4', name: 'web-b', host: 'box-a', engine: 'claude', lane: 'idle', status: 'idle' },
  ],
}

const STALLS = {
  hosts: [
    {
      host: 'local',
      stalls: [
        { kind: 'owner-ask', host: 'local', id: 's-3', name: 'web-a', engine: 'claude', since: '2026-01-01T00:01:00.000Z', text: 'Say go and I merge it.' },
        // The same session that already waits: listed once, as waiting.
        { kind: 'owner-ask', host: 'box-a', id: 's-1', name: 'deploy-api', engine: 'claude', text: 'dup' },
      ],
    },
  ],
}

const FEATURES = {
  features: [
    { fid: 'feat-1', state: 'in-progress', title: 'needs-owner: pick A or B for the cache key', repo: 'demo', notes: 'A is simpler.', links: ['https://example.com/pr/1', 'box-a tmux work:3'], updated: '2026-01-01T00:05:00.000Z' },
    { fid: 'feat-2', state: 'in-progress', title: 'ordinary work', repo: 'demo', notes: '', links: [] },
    { fid: 'feat-3', state: 'shipped', title: 'needs-owner: old', repo: 'demo', notes: '', links: [] },
  ],
}

type Call = { path: string; method: string; body: Record<string, unknown>; auth: string }
type Routes = Record<string, (body: Record<string, unknown>) => unknown>

const ok = (result: unknown) => ({ ok: true, result })

/** The engine's bottom for everything the mod calls, with a daemon behind it. */
function world(on: On, given: { routes?: Routes; isPaneUp?: boolean | (() => boolean); isDown?: boolean | (() => boolean) } = {}) {
  const calls: Call[] = []
  const toasts: string[] = []
  const ran: (readonly string[])[] = []
  const filled: string[] = []
  const routes: Routes = {
    'op/native.summary': () => ok(SUMMARY),
    'op/native.notifications': () => ok({ cursor: 'c1', items: [] }),
    'op/native.board': () => ok(BOARD),
    'op/fleet.summary': () => ok(STALLS),
    'op/events.state': () => ok(FEATURES),
    'op/sessions.lastReply': () => ok({ text: 'All green. **Ready** to ship.', ts: '2026-01-01T00:08:00.000Z' }),
    'op/sessions.answer': () => ok({ ok: true }),
    'op/sessions.message': () => ok({ delivered: true }),
    // An older daemon by default: it has no agents.* ops, and says so as the real one does.
    'op/agents.send': () => ({ ok: false, error: 'unknown op agents.send' }),
    ...given.routes,
  }
  const clock = mock.clock(on, { now: NOW })

  mock.env(on, { HOME: '/home/u', TMUX: '/tmp/tmux-1/default,1,0' })
  on('fs.read', (_, e) => {
    if (e.path === `${STATE}/daemon.json`) return { value: JSON.stringify({ url: 'http://127.0.0.1:7337/', pid: 1 }) }
    if (e.path === `${STATE}/token`) return { value: `${TOKEN}\n` }
    throw new Error(`the mod read ${e.path}`)
  })
  on('http.fetch', (_, e) => {
    if (typeof given.isDown === 'function' ? given.isDown() : given.isDown === true) {
      throw new Error('connect ECONNREFUSED')
    }
    const url = new URL(e.url)
    const path = url.pathname.replace(/^\/api\//, '')
    const body = typeof e.init?.body === 'string' ? (JSON.parse(e.init.body) as Record<string, unknown>) : {}
    const route = routes[path]

    calls.push({ path: `${path}${url.search}`, method: e.init?.method ?? 'GET', body, auth: e.init?.headers?.authorization ?? '' })

    return {
      value:
        route === undefined
          ? { status: 404, ok: false, headers: {}, text: JSON.stringify({ ok: false, error: `unknown op ${path}` }) }
          : { status: 200, ok: true, headers: {}, text: JSON.stringify(route(body)) },
    }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'self-session' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({
    value:
      (typeof given.isPaneUp === 'function' ? given.isPaneUp() : given.isPaneUp) === false
        ? []
        : [{ id: 'drover-deck', title: 'Drover', isShown: true, isFocused: true, isPlaced: true }],
  }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    ran.push(e.argv)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('prompt.fill', (_, e) => {
    filled.push(e.text)

    return { isFilled: true, text: e.text, cursor: e.text.length }
  })

  return { calls, toasts, ran, filled, clock, ops: () => calls.map(call => call.path) }
}

const PANE = {
  plugin: 'drover-deck',
  component: 'Pane',
  requestId: 'drover-deck',
  props: {
    title: 'Drover',
    isFocused: true,
    bodyColumns: 56,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'drover-deck',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 6,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 6 },
    view: {},
  },
} as const

const METER = {
  plugin: 'drover-deck',
  component: 'BesidePrompt',
  props: { maxColumns: 12, floatRows: 0, floatColumns: 0, isWorking: false, view: {} },
} as const

const START = { cwd: '/work', surface: 'terminal', isInteractive: true } as const
// A command as the person typed it at the prompt of a wide terminal.
const TYPED = { origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const

test('the pane lists what needs you, on every surface', async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  const said = await $.command.run({ command: 'fleet', args: '', ...TYPED })

  expect(said.text).toBe('Drover: 1 needs you · 1 working · 2 idle · 2 hosts')
  expect(said.isTextDisplayOnly).toBe(true)

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await ui.find({ type: 'Text', text: /DROVER/ })).toBeDefined()
    // A waiting session, a stall and a decision feature, each under its own heading.
    expect(await ui.find({ type: 'Text', text: /^deploy-api$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^web-a$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /pick A or B for the cache key/ })).toBeDefined()
    // The session that waits is listed once, though the stalls name it too.
    expect(await ui.findAll({ type: 'Text', text: /^deploy-api$/ })).toHaveLength(1)
    expect(await ui.find({ type: 'Text', text: /ordinary work/ })).toBeUndefined()
    expect(JSON.stringify(await ui.drawn())).not.toContain(TOKEN)
    await ui.unmount()
  }
  // Every request carried the token, and only to the daemon's own address.
  expect(daemon.calls.every(call => call.auth === `Bearer ${TOKEN}`)).toBe(true)
})

test('a dialog is answered with one key, for the screen it showed', async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'needs', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-box-a_s-1' })
  expect(await ui.find({ type: 'Text', text: /Allow the deploy to staging\?/ })).toBeDefined()
  expect((await ui.find({ key: 'key-1' }))?.props.label).toBe('Yes')
  // Its last reply is read from the host that runs it.
  expect(daemon.calls.find(call => call.path === 'op/sessions.lastReply')?.body).toEqual({ id: 's-1', host: 'box-a' })

  await ui.press({ key: 'key-1' })
  expect(daemon.calls.find(call => call.path === 'op/sessions.answer')?.body).toEqual({
    id: 's-1',
    key: '1',
    actor: 'owner',
    host: 'box-a',
    expect: 'h1',
  })
  expect(await ui.find({ type: 'Text', text: /Answered deploy-api with 1\./ })).toBeDefined()
  await ui.unmount()
})

test('a refused answer says why and changes nothing', async ($, on) => {
  world(on, {
    routes: { 'op/sessions.answer': () => ok({ ok: false, refused: true, reason: 'the screen changed' }) },
  })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-box-a_s-1' })
  await ui.press({ key: 'key-2' })
  expect(await ui.find({ type: 'Text', text: /was not answered: the screen changed/ })).toBeDefined()
  await ui.unmount()
})

test('a reply typed in the pane is delivered as the owner, and jump shows the window', async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_s-2' })
  await ui.input({ key: 'reply-0', text: 'rebase on the default branch' })
  expect(daemon.calls.find(call => call.path === 'op/sessions.message')?.body).toEqual({
    id: 's-2',
    text: 'rebase on the default branch',
    actor: 'owner',
  })
  // The field is drawn anew, and so empty, once the message is out.
  expect(await ui.find({ key: 'reply-1' })).toBeDefined()

  await ui.press({ key: 'jump' })
  expect(daemon.ran).toEqual([['tmux', 'switch-client', '-t', 'work:1']])
  await ui.press({ key: 'mention' })
  expect(daemon.filled).toEqual(['Drover session "demo-build" (codex, id s-2, on this machine): '])
  await ui.unmount()
})

test('a Grok bot approval is read whole before it can be answered, then answered by its id', async ($, on) => {
  const REQUEST = {
    id: 'ap_1',
    bot: 'grok:alpha',
    botName: 'Alpha',
    kind: 'purchase',
    question: 'Buy the domain for $12?',
    options: [
      { n: 1, label: 'Buy it' },
      { n: 2, label: 'Do not buy' },
    ],
    details: 'Registrar: Example Names. It renews at $12 a year.',
    status: 'pending',
  }
  let isGone = false
  const daemon = world(on, {
    routes: {
      'op/native.summary': () =>
        ok({
          ...SUMMARY,
          waiting: [
            {
              id: 'grok:alpha',
              name: 'Alpha',
              host: 'local',
              engine: 'grok',
              kind: 'decision',
              headline: 'Buy the domain for $12?',
              answer: 'approval',
              // As a widget-sized payload carries it: cut short, and so not complete.
              approval: { ...REQUEST, details: 'Registrar: Exa…', complete: false },
            },
          ],
        }),
      approvals: () => ok({ keepsBots: true, items: isGone ? [] : [REQUEST] }),
      'approvals/answer': body => ok({ id: body.id, status: 'decided', decision: { n: body.choice, label: 'Buy it' }, delivery: { ok: true } }),
    },
  })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_grok_alpha' })
  expect(daemon.ops()).toContain('approvals?id=ap_1')
  // Who asks, the question and the details whole, as plain text.
  expect(await ui.find({ type: 'Text', text: /^Alpha, a Grok bot, asks \(purchase\)$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /It renews at \$12 a year\./ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  // An approval is never one keystroke: its options carry no hotkey.
  expect((await ui.find({ key: 'approve-1' }))?.props.hotkey).toBeUndefined()
  // No message field: a request is answered by its id, never by typing.
  expect(await ui.find({ type: 'Input' })).toBeUndefined()

  await ui.press({ key: 'approve-1' })
  expect(daemon.calls.find(call => call.path === 'approvals/answer')).toMatchObject({
    method: 'POST',
    body: { id: 'ap_1', choice: 1, via: 'claude-code' },
  })
  expect(await ui.find({ type: 'Text', text: /^Answered Alpha: Buy it\.$/ })).toBeDefined()

  // A request that is gone (answered on another screen) offers nothing to press.
  isGone = true
  await ui.press({ key: 'row-local_grok_alpha' })
  expect(await ui.find({ key: 'approve-1' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /answered, withdrawn or expired/ })).toBeDefined()
  await ui.unmount()
})

test('the band shows while something waits, hides, and returns when who waits changes', async ($, on) => {
  let summary: unknown = SUMMARY
  const daemon = world(on, { isPaneUp: false, routes: { 'op/native.summary': () => ok(summary) } })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await band.find({ type: 'Text', text: /needs you/ }))?.text).toBe('◆ needs you')
  expect(await band.find({ type: 'Text', text: /deploy-api: Allow the deploy/ })).toBeDefined()
  await band.press({ key: 'hide' })
  expect(await band.find({ key: 'open' })).toBeUndefined()

  summary = { ...SUMMARY, waiting: [WAITING, { ...WAITING, id: 's-9', name: 'review-ui', hash: 'h9' }] }
  await daemon.clock.advance(20_000)
  expect((await band.find({ type: 'Text', text: /need you/ }))?.text).toBe('◆ 2 need you')
  await band.unmount()

  for (const surface of ['terminal', 'desktop'] as const) {
    const meter = await $.ui.mount({ ...METER, surface })

    expect((await meter.find({ type: 'Text', text: /◆/ }))?.text).toBe('◆2')
    expect((await meter.find({ type: 'Text', text: /●/ }))?.text).toBe('●1')
    await meter.unmount()
  }
})

test('a session that is this one never nags itself', async ($, on) => {
  const daemon = world(on, {
    isPaneUp: false,
    routes: { 'op/native.summary': () => ok({ ...SUMMARY, waiting: [{ ...WAITING, id: 'self-session' }] }) },
  })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect(await band.find({ key: 'open' })).toBeUndefined()
  await band.unmount()
})

test('/tell reaches the one session a name matches, on its own host', async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  const sent = await $.command.run({ command: 'tell', args: 'deploy ship it  now', ...TYPED })

  expect(sent.text).toBe('Sent to deploy-api on box-a.')
  expect(daemon.calls.find(call => call.path === 'op/sessions.message')?.body).toEqual({
    id: 's-1',
    text: 'ship it  now',
    actor: 'owner',
    host: 'box-a',
  })

  const unsure = await $.command.run({ command: 'tell', args: 'web hello', ...TYPED })

  expect(unsure.text).toMatch(/matches several sessions/)
  expect(unsure.text).toMatch(/web-a@local/)
  expect(daemon.calls.filter(call => call.path === 'op/sessions.message')).toHaveLength(1)

  // name@host says which.
  await $.command.run({ command: 'fleet', args: 'tell web-b@box-a hello', ...TYPED })
  expect(daemon.calls.filter(call => call.path === 'op/sessions.message')[1]?.body).toMatchObject({ id: 's-4', host: 'box-a' })

  // The manager is messaged on the host that runs it, and answers later.
  await $.command.run({ command: 'tell', args: 'manager what is stuck?', ...TYPED })
  expect(daemon.calls.filter(call => call.path === 'op/sessions.message')[2]?.body).toEqual({
    id: 'manager',
    text: 'what is stuck?',
    actor: 'owner',
    host: 'box-m',
    wait: false,
  })
})

test('an agent started since the board was read is still found by name', async ($, on) => {
  let board = BOARD
  const daemon = world(on, { routes: { 'op/native.board': () => ok(board) } })

  await $.session.start(START)
  // The board is read and held.
  await $.command.run({ command: 'peek', args: 'demo-build', ...TYPED })
  board = { ...BOARD, strips: [...BOARD.strips, { id: 's-9', name: 'fresh-agent', host: 'local', engine: 'claude', lane: 'work', status: 'busy' }] }
  await daemon.clock.advance(5000)
  const boardsRead = (): number => daemon.ops().filter(op => op === 'op/native.board').length
  const before = boardsRead()
  const sent = await $.command.run({ command: 'tell', args: 'fresh-agent hello', ...TYPED })

  expect(sent.text).toBe('Sent to fresh-agent.')
  expect(boardsRead()).toBe(before + 1)
  // A name nobody has costs one more read of a board that was held, and is then said plainly.
  await daemon.clock.advance(1000)
  expect((await $.command.run({ command: 'tell', args: 'nobody hello', ...TYPED })).text).toBe('No Drover session matches "nobody".')
  expect(boardsRead()).toBe(before + 2)
})

test('/fleet launch starts an agent here and says where it went', async ($, on) => {
  let answer: Record<string, unknown> = { ok: true, mode: 'tmux', target: 'work:9', name: 'claude-fix-the-flake' }
  const daemon = world(on, { routes: { 'op/launch.start': () => ok(answer) } })
  const launched = (): Record<string, unknown> | undefined => daemon.calls.findLast(call => call.path === 'op/launch.start')?.body

  await $.session.start(START)
  const here = await $.command.run({ command: 'fleet', args: 'launch fix the flake', ...TYPED })

  expect(here.text).toBe('Launched claude-fix-the-flake on this machine (tmux work:9).')
  expect(launched()).toEqual({ engine: 'claude', mode: 'tmux', prompt: 'fix the flake', actor: 'owner', cwd: '/work' })

  // The daemon's load gate may start it on another machine: the mod says which.
  answer = { ...answer, gate: { decision: 'wait', reason: 'memory is tight', movedTo: 'box-b' } }
  const moved = await $.command.run({ command: 'fleet', args: 'launch fix the flake', ...TYPED })

  expect(moved.text).toBe('Launched claude-fix-the-flake on box-b (tmux work:9). Drover moved it there: this machine is busy.')

  // @auto is placed by Drover, @host goes where it is told, and neither takes this machine's folder along.
  answer = { ok: true, mode: 'tmux', target: 'work:2', name: 'claude-fix-the-flake', placement: { host: 'box-c', class: 'claude-session' } }
  const placed = await $.command.run({ command: 'fleet', args: 'launch @auto fix the flake', ...TYPED })

  expect(placed.text).toBe('Launched claude-fix-the-flake on box-c (tmux work:2).')
  expect(launched()).toEqual({ engine: 'claude', mode: 'tmux', prompt: 'fix the flake', actor: 'owner', host: 'auto' })
  expect((await $.command.run({ command: 'fleet', args: 'launch @bad/host x', ...TYPED })).text).toMatch(/^Usage: \/fleet launch/)
  expect((await $.command.run({ command: 'fleet', args: 'launch', ...TYPED })).text).toMatch(/^Usage: \/fleet launch/)
})

test('/peek brings the last reply into the conversation', async ($, on) => {
  world(on)

  await $.session.start(START)
  const row = await $.command.run({ command: 'peek', args: 'demo-build', ...TYPED })

  expect(row.text).toBe(
    'Drover session demo-build · codex · this machine · last spoke 2m ago\n\nAll green. **Ready** to ship.',
  )
  // The model reads it: that is what the person asked for.
  expect(row.isTextDisplayOnly).toBeUndefined()
  expect((await $.command.run({ command: 'peek', args: 'nobody', ...TYPED })).text).toBe('No Drover session matches "nobody".')
})

test('new alerts are toasted once, and the ones from before the session never', async ($, on) => {
  // As the daemon answers: with no cursor, what it already holds; with one,
  // only what came after it.
  let fresh: unknown[] = []
  const daemon = world(on, {
    isPaneUp: false,
    routes: {
      'op/native.notifications': body =>
        body.since === undefined
          ? ok({ cursor: 'c1', items: [{ id: 'n0', category: 'needs-you', title: 'old news' }] })
          : ok({ cursor: 'c2', items: fresh }),
    },
  })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  expect(daemon.toasts).toEqual([])

  fresh = [
    { id: 'n1', category: 'needs-you', title: 'deploy-api needs you', body: 'Allow the deploy?' },
    { id: 'n2', category: 'finished', title: 'demo-build finished' },
    { id: 'n3', category: 'needs-you', title: 'this session', sessionId: 'self-session' },
  ]
  await daemon.clock.advance(20_000)
  expect(daemon.toasts).toEqual(['deploy-api needs you: Allow the deploy?'])
  // Each read starts where the one before it ended.
  expect(daemon.calls.filter(call => call.path === 'op/native.notifications').map(call => call.body.since)).toEqual([
    undefined,
    'c1',
    'c2',
  ])
})

test('a toast names the host and tmux window of the session behind the alert', async ($, on) => {
  let fresh: unknown[] = []
  const board = {
    ...BOARD,
    strips: [
      { ...BOARD.strips[0], identity: { title: 'deploy-api', host: 'box-a', window: 'work:3' }, tmux: 'work:@31' },
      ...BOARD.strips.slice(1),
    ],
  }
  const daemon = world(on, {
    isPaneUp: false,
    routes: {
      'op/native.board': () => ok(board),
      'op/native.notifications': body =>
        body.since === undefined ? ok({ cursor: 'c1', items: [] }) : ok({ cursor: 'c2', items: fresh }),
    },
  })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  fresh = [{ id: 'n1', category: 'error', host: 'box-a', sessionId: 's-1', title: 'deploy-api exited unexpectedly', body: 'exit 1' }]
  await daemon.clock.advance(20_000)
  // The window by its number from identity, not the tmux id a jump uses.
  expect(daemon.toasts).toEqual(['deploy-api exited unexpectedly (box-a · work:3): exit 1'])

  // A session the roster does not hold yet: its host alone. One without identity: its tmux target.
  fresh = [
    { id: 'n2', category: 'needs-you', host: 'box-z', sessionId: 'new-1', title: 'new-one needs you' },
    { id: 'n3', category: 'error', host: 'local', sessionId: 's-2', title: 'demo-build exited unexpectedly' },
  ]
  await daemon.clock.advance(20_000)
  expect(daemon.toasts.at(-1)).toBe('2 Drover alerts: new-one needs you (box-z); demo-build exited unexpectedly (local · work:1)')
})

test('no toast for a session the band already names; one once the band is hidden or the pane shows it', async ($, on) => {
  let fresh: unknown[] = []
  let isPaneUp = false
  const daemon = world(on, {
    isPaneUp: () => isPaneUp,
    routes: {
      'op/native.notifications': body =>
        body.since === undefined ? ok({ cursor: 'c1', items: [] }) : ok({ cursor: `c${Math.random()}`, items: fresh }),
    },
  })
  const ask = (id: string) => ({ id, category: 'needs-you', host: 'box-a', sessionId: 's-1', title: 'deploy-api needs you', body: 'Allow the deploy?' })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  fresh = [ask('n1'), { id: 'n2', category: 'error', host: 'box-a', sessionId: 's-1', title: 'deploy-api exited unexpectedly' }]
  await daemon.clock.advance(20_000)
  // The band says the ask, with an Open to click; the error is not on the band, so it is toasted.
  expect(daemon.toasts).toEqual(['deploy-api exited unexpectedly (box-a · work:3)'])

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  await band.press({ key: 'hide' })
  await band.unmount()
  fresh = [ask('n3')]
  await daemon.clock.advance(20_000)
  expect(daemon.toasts.at(-1)).toBe('deploy-api needs you (box-a · work:3): Allow the deploy?')

  isPaneUp = true
  fresh = [ask('n4')]
  await daemon.clock.advance(20_000)
  expect(daemon.toasts.filter(text => text.startsWith('deploy-api needs you'))).toHaveLength(2)
})

test("the band's Open opens the session its row names, also when more than one waits", async ($, on) => {
  const summary = { ...SUMMARY, waiting: [WAITING, { ...WAITING, id: 's-9', name: 'review-ui', hash: 'h9', headline: 'Pick a layout' }] }
  const daemon = world(on, { isPaneUp: false, routes: { 'op/native.summary': () => ok(summary) } })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect(await band.find({ type: 'Text', text: /deploy-api: Allow the deploy/ })).toBeDefined()
  await band.press({ key: 'open' })
  await band.unmount()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /Allow the deploy to staging\?/ })).toBeDefined()
  expect(daemon.calls.find(call => call.path === 'op/sessions.lastReply')?.body).toEqual({ id: 's-1', host: 'box-a' })
  await ui.unmount()
})

test('with nobody waiting, the band names the stalled work the meter counts; Hide holds until it changes, Open opens it', async ($, on) => {
  const stall = (id: string, name: string, kind: string, since: string, headline: string) => ({ id, name, host: 'local', engine: 'claude', kind, since, headline })
  let items = [
    // This session's own stall is counted by the daemon, never put on its own band.
    stall('self-session', 'me', 'owner-ask', '2026-01-01T00:00:00.000Z', 'Ship it?'),
    stall('s-3', 'web-a', 'owner-ask', '2026-01-01T00:01:00.000Z', 'Say go and I merge it.'),
    stall('s-4', 'web-b', 'unsent-input', '2026-01-01T00:04:00.000Z', 'fix the flaky test'),
  ]
  const summary = () => ({
    ...SUMMARY,
    totals: { ...SUMMARY.totals, waiting: 0 },
    waiting: [],
    attention: { count: items.length, waiting: 0, stalled: items.length, items },
  })
  const daemon = world(on, { isPaneUp: false, routes: { 'op/native.summary': () => ok(summary()) } })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const meter = await $.ui.mount({ ...METER, surface: 'terminal' })

  expect((await meter.find({ type: 'Text', text: /◆/ }))?.text).toBe('◆2')
  await meter.unmount()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await band.find({ type: 'Text', text: /stalled/ }))?.text).toBe('◇ 2 stalled')
  expect(await band.find({ type: 'Text', text: /^web-a · asked you: Say go and I merge it\.$/ })).toBeDefined()
  // The stalls came with the summary the deck polls anyway: no other read was made for the band.
  expect(daemon.calls.some(call => call.path === 'op/native.summary' && call.body.stalled === true)).toBe(false)
  await band.press({ key: 'hide' })
  expect(await band.find({ key: 'open' })).toBeUndefined()
  await daemon.clock.advance(20_000)
  expect(await band.find({ key: 'open' })).toBeUndefined()

  items = [...items, stall('s-5', 'web-c', 'unfinished', '2026-01-01T00:06:00.000Z', 'ended without "DONE"')]
  await daemon.clock.advance(20_000)
  expect((await band.find({ type: 'Text', text: /stalled/ }))?.text).toBe('◇ 3 stalled')
  await band.press({ key: 'open' })
  await band.unmount()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(daemon.calls.find(call => call.path === 'op/sessions.lastReply')?.body).toEqual({ id: 's-3' })
  expect(await ui.find({ type: 'Text', text: /web-a/ })).toBeDefined()
  await ui.unmount()
})

test('with the daemon down the pane says so and the rest stays quiet', async ($, on) => {
  const daemon = world(on, { isDown: true })

  await $.session.start(START)
  const said = await $.command.run({ command: 'fleet', args: '', ...TYPED })

  expect(said.text).toBe('Drover: The Drover daemon at 127.0.0.1:7337 is not answering.')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /The Drover daemon is not answering/ })).toBeDefined()
  expect(await ui.find({ key: 'retry' })).toBeDefined()
  await ui.unmount()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect(await band.find({ type: 'Text', text: /need/ })).toBeUndefined()
  await band.unmount()
  expect(daemon.toasts).toEqual([])
})

test('one missed read is not an outage, two are, and it recovers by itself', async ($, on) => {
  let isDown = false
  const daemon = world(on, { isDown: () => isDown })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const status = async () => (await ui.find({ type: 'Text', text: /hosts · manager/ }))?.text

  expect(await status()).toBe('2/2 hosts · manager up · 127.0.0.1:7337')
  isDown = true
  await daemon.clock.advance(20_000)
  expect(await status()).toBe('2/2 hosts · manager up · 127.0.0.1:7337')
  await daemon.clock.advance(20_000)
  // The fleet as last read stays on screen, marked as old.
  expect(await status()).toMatch(/^2\/2 hosts · manager up · offline, last read /)
  expect(await ui.find({ type: 'Text', text: /^deploy-api$/ })).toBeDefined()
  isDown = false
  await daemon.clock.advance(60_000)
  expect(await status()).toBe('2/2 hosts · manager up · 127.0.0.1:7337')
  await ui.unmount()
})

test('the token never leaves for an address that is not local', { options: { url: 'https://drover.example.com' } }, async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  const said = await $.command.run({ command: 'fleet', args: '', ...TYPED })

  expect(said.text).toMatch(/neither loopback nor a tailnet address/)
  expect(daemon.calls).toEqual([])
})

test('a headless run keeps the commands and never asks the daemon by itself', async ($, on) => {
  const daemon = world(on)

  await $.session.start({ cwd: '/work', surface: null, isInteractive: false })
  await daemon.clock.advance(120_000)
  expect(daemon.calls).toEqual([])
  expect((await $.command.run({ command: 'peek', args: 'demo-build', ...TYPED })).text).toMatch(/All green/)
})

test('what an earlier version stored is declined, not drawn', async ($, on) => {
  world(on, { isDown: true })
  on('state.get', () => ({ value: { value: { fleet: 'from an older version' }, version: 1 } }))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await ui.find({ type: 'Text', text: /Connecting to Drover/ })).toBeDefined()
  await ui.unmount()
})

test('the daemon’s words are made safe and names are matched carefully', () => {
  // Escape sequences and control characters never reach a drawing.
  expect(clean('\u001b[31mred\u001b[0m\u0007 alert')).toBe('red  alert')
  expect(ago('2026-01-01T00:07:00.000Z', NOW)).toBe('3m')
  expect(ago('2025-12-30T00:10:00.000Z', NOW)).toBe('2d')
  expect(ago(undefined, NOW)).toBe('')
  expect(spark([1, 1, 4, 8])).toBe('▁▁▄█')
  expect(spark([3])).toBe('')

  const fleet = fleetOf(SUMMARY, NOW)
  const { rows } = rosterOf(BOARD, NOW)

  expect(fleet.waiting[0]).toMatchObject({ key: 'box-a|s-1', answer: 'keys', keys: ['1', '2', 'Escape'], hash: 'h1' })
  expect(signature(fleet.waiting)).toBe('box-a|s-1#h1')
  expect(stallsOf(STALLS, fleet.waiting).map(stall => stall.key)).toEqual(['local|s-3'])
  expect(featuresOf(FEATURES, 'needs-owner:').features.map(feature => feature.name)).toEqual([
    'pick A or B for the cache key',
  ])
  expect(featuresOf(FEATURES, '').total).toBe(0)

  expect(resolve(rows, 'demo-build')).toMatchObject({ kind: 'one', row: { id: 's-2' } })
  expect(resolve(rows, 'web')).toMatchObject({ kind: 'many' })
  expect(resolve(rows, 'web@box-a')).toMatchObject({ kind: 'one', row: { id: 's-4' } })
  expect(resolve(rows, 'zzz')).toEqual({ kind: 'none' })

  const there = { key: 'box-a|s-1', id: 's-1', name: 'deploy-api', host: 'box-a', engine: 'claude', source: 'session', tmux: 'work:3' } as const

  expect(jumpArgv(there)).toEqual(['tmux', 'new-window', '-n', 'deploy-api@box-a', 'ssh', '-t', 'box-a', 'tmux', 'attach', '-t', 'work:3'])
  // A name that could mean something to a shell is never handed to one.
  expect(jumpArgv({ ...there, tmux: 'work:3; rm -rf ~' })).toBeUndefined()
  expect(jumpArgv({ ...there, host: 'box-a -oProxyCommand=x' })).toBeUndefined()

  expect(isLocal('http://127.0.0.1:7337/')).toBe(true)
  expect(isLocal('http://100.101.102.103:7337/')).toBe(true)
  expect(isLocal('http://100.example.com:7337/')).toBe(false)
  expect(isLocal('https://drover.example.com/')).toBe(false)
})

test('a name the held board lacks is read again fresh, all the way down, before nobody is said', async ($, on) => {
  const fresh = { ...BOARD, strips: [...BOARD.strips, { id: 's-9', name: 'fresh-agent', host: 'local', engine: 'claude', lane: 'work', status: 'busy' }] }
  // The daemon's own cached board lacks the new agent; only a forced read finds it.
  const daemon = world(on, { routes: { 'op/native.board': body => ok(body.fresh === true ? fresh : BOARD) } })

  await $.session.start(START)
  const sent = await $.command.run({ command: 'tell', args: 'fresh-agent hello', ...TYPED })

  expect(sent.text).toBe('Sent to fresh-agent.')
  expect(daemon.calls.filter(call => call.path === 'op/native.board').map(call => call.body)).toEqual([{}, { fresh: true }])
})

test('what a send came to is said as it is: a caveat, a newer generation, a mailbox, another host', async ($, on) => {
  let answer: unknown = ok({ ok: true, warning: '/compact was delivered as plain user text: type it into the pane.' })
  const daemon = world(on, { routes: { 'op/sessions.message': () => answer } })
  const tell = async (args: string): Promise<string | undefined> => (await $.command.run({ command: 'tell', args, ...TYPED })).text

  await $.session.start(START)
  expect(await tell('demo-build /compact')).toBe('Sent to demo-build. /compact was delivered as plain user text: type it into the pane.')

  answer = ok({ ok: true, resolvedTo: { id: 's-22', name: 'demo-build-2', gen: 2, chain: 'c1' } })
  expect(await tell('demo-build hi')).toBe('Sent to demo-build, delivered to its newest generation demo-build-2.')

  answer = ok({ ok: true, queuedBehindTurn: true })
  expect(await tell('deploy hi')).toBe('Sent to deploy-api on box-a, queued behind its running turn.')

  // A host ssh cannot reach: the message waits in the mailbox, and is never called sent.
  answer = ok({ ok: false, queued: true, mailbox: 'm1', host: 'box-a', why: 'box-a is not reachable from here (ssh timed out)' })
  expect(await tell('deploy hi')).toBe('Queued for deploy-api, not delivered yet: box-a is not reachable from here (ssh timed out)')

  // Not on the host the board named: the structured hint says where, and how to resend.
  answer = {
    ok: false,
    error: 'session not found (asked box-a); the board last saw a live session "deploy-api" on box-b: resend with host "box-b"',
    elsewhere: [{ host: 'box-b', route: 'box-b', id: 's-1', name: 'deploy-api' }],
  }
  expect(await tell('deploy hi')).toBe('Not sent to deploy-api: it is not on box-a; Drover last saw deploy-api live on box-b. Resend with /tell deploy-api@box-b.')
  // A daemon that says it only in words gets the same hint.
  answer = { ok: false, error: 'session not found (asked box-a); the board last saw a live session "deploy-api" on box-c: resend with host "box-c"' }
  expect(await tell('deploy hi')).toBe('Not sent to deploy-api: it is not on box-a; Drover last saw deploy-api live on box-c. Resend with /tell deploy-api@box-c.')
  answer = { ok: false, error: 'delivery failed' }
  expect(await tell('deploy hi')).toBe('Not sent to deploy-api: delivery failed')

  // A /tell opens nothing, so nobody reads the reply it may bring.
  await daemon.clock.advance(25_000)
  expect(daemon.ops()).not.toContain('op/sessions.lastReply')
})

test('a reply sent from the pane reads the last reply again only while its row is open', async ($, on) => {
  const daemon = world(on)
  const lastReplies = (): number => daemon.ops().filter(op => op === 'op/sessions.lastReply').length

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_s-2' })
  const opened = lastReplies()

  await ui.input({ key: 'reply-0', text: 'one' })
  await daemon.clock.advance(5000)
  expect(lastReplies()).toBe(opened + 1)
  // Back to the board: the later read is not made.
  await ui.press({ key: 'back' })
  await daemon.clock.advance(20_000)
  expect(lastReplies()).toBe(opened + 1)
  await ui.unmount()
})

test('/peek on a Grok bot reads it as the owner, so its unread count goes down', async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  await $.command.run({ command: 'peek', args: 'grok:scout', ...TYPED })
  expect(daemon.calls.find(call => call.path === 'op/sessions.lastReply')?.body).toEqual({ id: 'grok:scout', seenBy: 'owner' })
  await $.command.run({ command: 'peek', args: 'demo-build', ...TYPED })
  expect(daemon.calls.filter(call => call.path === 'op/sessions.lastReply')[1]?.body).toEqual({ id: 's-2' })
})

test('the open pane asks for stalls and decisions in small answers', async ($, on) => {
  const STALLED = {
    ...SUMMARY,
    stalled: [
      { kind: 'owner-ask', id: 's-3', name: 'web-a', host: 'local', engine: 'claude', since: '2026-01-01T00:01:00.000Z', minutes: 9, headline: 'Say go and I merge it.' },
      { kind: 'owner-ask', id: 's-1', name: 'deploy-api', host: 'box-a', engine: 'claude', headline: 'dup' },
    ],
  }
  const daemon = world(on, {
    routes: {
      'op/native.summary': body => ok(body.stalled === true ? STALLED : SUMMARY),
      'op/events.state': () => ok({ features: FEATURES.features.slice(0, 1), featuresTotal: 3, featuresMatched: 7 }),
    },
  })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'needs', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(daemon.calls.find(call => call.path === 'op/native.summary' && call.body.stalled === true)).toBeDefined()
  expect(daemon.ops()).not.toContain('op/fleet.summary')
  expect(daemon.calls.find(call => call.path === 'op/events.state')?.body).toEqual({
    keys: ['features'],
    state: 'in-progress',
    titlePrefix: 'needs-owner:',
    compact: true,
    limit: 30,
  })
  expect(await ui.find({ type: 'Text', text: /^web-a$/ })).toBeDefined()
  expect(await ui.findAll({ type: 'Text', text: /^deploy-api$/ })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /pick A or B for the cache key/ })).toBeDefined()
  await ui.unmount()
})

test('engines are named plainly, and a busy status Drover could not confirm says so', async ($, on) => {
  const board = {
    ...BOARD,
    strips: [
      ...BOARD.strips,
      { id: 'w-1', name: 'agy-run', host: 'local', engine: 'antigravity', lane: 'work', status: 'busy', statusStale: true },
      { id: 'w-2', name: 'old-busy', host: 'local', engine: 'claude', lane: 'idle', status: 'idle', statusReconciled: { from: 'busy', why: 'no write for 180 min and the screen is idle' } },
    ],
  }
  world(on, {
    routes: {
      'op/native.board': () => ok(board),
      'op/native.summary': () => ok({ ...SUMMARY, working: [...SUMMARY.working, { id: 'w-1', name: 'agy-run', host: 'local', engine: 'antigravity', headline: 'x', statusStale: true }] }),
    },
  })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'all', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /local · antigravity · busy, maybe stale/ })).toBeDefined()
  await ui.press({ key: 'row-local_w-2' })
  expect(await ui.find({ type: 'Text', text: /Drover reads it as idle: no write for 180 min and the screen is idle/ })).toBeDefined()
  await ui.unmount()

  const { rows } = rosterOf(board, NOW)

  expect(rows.find(row => row.id === 'w-1')).toMatchObject({ statusStale: true })
  expect(fleetOf({ working: [{ id: 'w-1', host: 'local', engine: 'antigravity', statusStale: true }] }, NOW).working[0]).toMatchObject({ statusStale: true })
  expect(['claude', 'codex', 'antigravity', 'cursor', 'hermes', 'grok', 'openclaw', 'brand-new'].map(engineLabel)).toEqual([
    'claude',
    'codex',
    'antigravity',
    'cursor',
    'hermes',
    'grok bot',
    'manager',
    'brand-new',
  ])
  expect(statusLabel({ status: 'busy', statusStale: true })).toBe('busy, maybe stale')
  expect(statusLabel({ status: 'idle' })).toBe('idle')
})

test('stalls, features and send outcomes read the daemon as it answers', () => {
  const fleet = fleetOf(SUMMARY, NOW)
  const roster = rosterOf(BOARD, NOW)
  // Path-free stalls take their window from the roster.
  const stalls = stallsOf({ stalled: [{ kind: 'owner-ask', id: 's-4', name: 'web-b', host: 'box-a', headline: 'go?' }] }, fleet.waiting, roster)

  expect(stalls).toEqual([{ key: 'box-a|s-4', id: 's-4', name: 'web-b', host: 'box-a', engine: 'claude', source: 'stall', kind: 'owner-ask', headline: 'go?', answer: 'reply' }])
  expect(stallsOf({ stalled: [{ id: 's-2', host: 'local', name: 'demo-build' }] }, [], roster)[0]?.tmux).toBe('work:1')
  // A daemon that filtered says how many matched; one that did not sent them all and is narrowed here.
  expect(featureQuery(' needs-owner: ')).toEqual({ keys: ['features'], state: 'in-progress', titlePrefix: 'needs-owner:', compact: true, limit: 30 })
  expect(featuresOf({ features: FEATURES.features.slice(0, 1), featuresMatched: 41 }, 'needs-owner:').total).toBe(41)
  expect(featuresOf(FEATURES, 'needs-owner:').total).toBe(1)

  const target = { key: 'box-a|s-1', id: 's-1', name: 'deploy-api', host: 'box-a', engine: 'claude', source: 'session' } as const

  expect(sendOutcome(target, { ok: true, result: { delivered: true } })).toEqual({ ok: true, tone: 'ok', text: 'Sent to deploy-api.' })
  expect(sendOutcome(target, { ok: true, result: { delivered: true } }, { withHost: true }).text).toBe('Sent to deploy-api on box-a.')
  expect(sendOutcome(target, { ok: true, result: { resolvedTo: { id: 's-77' } } }).text).toBe('Sent to deploy-api, delivered to its newest generation s-77.')
  expect(sendOutcome(target, { ok: true, result: { warning: 'careful' } }).tone).toBe('warn')
  expect(sendOutcome(target, { ok: true, result: { ok: false, queued: true, why: 'x' } })).toMatchObject({ ok: false, tone: 'warn' })
  expect(sendOutcome(target, { ok: false, failure: { kind: 'offline', message: 'down' } })).toEqual({ ok: false, tone: 'error', text: 'Not sent to deploy-api: down' })
  // Delivered to a blocked agent: it waits in the inbox, and the words say what it waits on.
  expect(
    sendOutcome(target, { ok: true, result: { ok: true, via: 'inbox', queued: true, blocked: true, ask: { text: 'Allow the deploy?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] } } }),
  ).toEqual({ ok: true, tone: 'warn', text: 'Sent to deploy-api, queued until its question is answered: it is waiting on you. It asks: Allow the deploy? (1 Yes · 2 No).' })
})

test('while the daemon does not answer, the band and meter keep the last counts, dimmed, with their age and an offline mark', async ($, on) => {
  let isDown = false
  const daemon = world(on, { isPaneUp: false, isDown: () => isDown })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  isDown = true
  for (let n = 0; n < 8; n++) await daemon.clock.advance(60_000)
  const wide = { ...METER, props: { ...METER.props, maxColumns: 40 } }
  const meter = await $.ui.mount({ ...wide, surface: 'terminal' })
  const cell = (await meter.find({ type: 'Text', text: /●/ }))?.text

  expect(cell).toMatch(/^◆1 ●1 · \d+m ago ✕$/)
  expect((await meter.find({ type: 'Text', text: /●/ }))?.props.dimColor).toBe(true)
  await meter.unmount()
  // A narrow cell drops the age before it drops the counts.
  const narrow = await $.ui.mount({ ...METER, props: { ...METER.props, maxColumns: 9 }, surface: 'terminal' })

  expect((await narrow.find({ type: 'Text', text: /●/ }))?.text).toBe('◆1 ●1 ✕')
  await narrow.unmount()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })

  expect((await band.find({ type: 'Text', text: /offline/ }))?.text).toMatch(/^✕ offline, \d+m ago$/)
  // Dimmed means not to be answered from here: no Open button while the daemon is away.
  expect(await band.find({ key: 'open' })).toBeUndefined()
  await band.unmount()
})

test('a daemon that never answered shows no meter at all', async ($, on) => {
  world(on, { isDown: true })

  await $.session.start(START)
  const meter = await $.ui.mount({ ...METER, surface: 'terminal' })

  expect(await meter.find({ type: 'Text', text: /●|◆/ })).toBeUndefined()
  await meter.unmount()
})

test("the daemon's own attention number leads the meter, the header and the needs tab order", async ($, on) => {
  const attention = {
    count: 4,
    waiting: 1,
    stalled: 3,
    oldestSince: '2026-01-01T00:00:00.000Z',
    items: [
      { id: 's-1', name: 'deploy-api', host: 'box-a', kind: 'decision', since: '2026-01-01T00:07:00.000Z' },
      { id: 's-3', name: 'web-a', host: 'local', kind: 'owner-ask', since: '2026-01-01T00:01:00.000Z' },
    ],
  }
  const daemon = world(on, {
    routes: { 'op/native.summary': () => ok({ ...SUMMARY, attention }) },
  })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const meter = await $.ui.mount({ ...METER, surface: 'terminal' })

  expect((await meter.find({ type: 'Text', text: /◆/ }))?.text).toBe('◆4')
  await meter.unmount()
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /^◆ 4$/ }))?.text).toBe('◆ 4')
  await ui.unmount()
  expect((await $.command.run({ command: 'fleet', args: '', ...TYPED })).text).toMatch(/^Drover: 4 need you/)
})

test('without attention the meter counts the waiting rows as it always did', async ($, on) => {
  const daemon = world(on)

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  const meter = await $.ui.mount({ ...METER, surface: 'terminal' })

  expect((await meter.find({ type: 'Text', text: /◆/ }))?.text).toBe('◆1')
  await meter.unmount()
})

test('rows are titled by the daemon\'s identity when it sends one', async ($, on) => {
  const identity = { title: 'Fix the parser', folder: 'demo-app', host: 'box-a', window: 'work:3' }
  const daemon = world(on, {
    routes: { 'op/native.summary': () => ok({ ...SUMMARY, waiting: [{ ...WAITING, identity }] }) },
  })

  await $.session.start(START)
  await daemon.clock.advance(20_000)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /^Fix the parser$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /demo-app · box-a/ })).toBeDefined()
  // Without one, the session's name, as before.
  expect(await ui.find({ type: 'Text', text: /^deploy-api$/ })).toBeUndefined()
  await ui.unmount()
})

test('a roster longer than the pane holds says so', async ($, on) => {
  const strips = Array.from({ length: 450 }, (_, n) => ({ id: `s-${n}`, name: `agent-${n}`, host: 'local', engine: 'claude', lane: 'idle', status: 'idle' }))
  const daemon = world(on, { routes: { 'op/native.board': () => ok({ ...BOARD, strips }) } })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'tab-fleet' })
  expect(await ui.find({ type: 'Text', text: /Showing 400 of 450 sessions/ })).toBeDefined()
  await ui.unmount()
  expect(daemon.ops()).toContain('op/native.board')
})

test('opening a row tells the daemon, as the deck, and an older daemon is asked once', async ($, on) => {
  const daemon = world(on, { routes: { 'op/focus.set': () => ok({ ok: true }) } })
  const focused = () => daemon.calls.filter(call => call.path === 'op/focus.set')

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-box-a_s-1' })
  expect(focused()).toHaveLength(1)
  expect(focused()[0]?.body).toEqual({ id: 's-1', host: 'box-a', source: 'deck', name: 'deploy-api' })
  await ui.unmount()
})

test('a daemon that does not know focus.set is asked once, and nothing else is affected', async ($, on) => {
  const daemon = world(on)
  const focused = () => daemon.calls.filter(call => call.path === 'op/focus.set')

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-box-a_s-1' })
  await ui.press({ key: 'back' })
  await ui.press({ key: 'row-box-a_s-1' })
  expect(focused()).toHaveLength(1)
  // The detail view still opened and read the reply.
  expect(await ui.find({ type: 'Markdown' })).toBeDefined()
  await ui.unmount()
})

// What the pane shows after the owner answers from it: the message, that the session works, and what it says next.
// The pretend daemon holds one session's state, and each look at it (sessions.waitReply) says where it stands.
function talker() {
  const state = {
    working: false,
    reply: { text: 'All green. **Ready** to ship.', ts: '2026-01-01T00:08:00.000Z' },
    looks: [] as Record<string, unknown>[],
  }
  const routes: Routes = {
    'op/sessions.lastReply': () => ok(state.reply),
    'op/sessions.waitReply': body => {
      state.looks.push(body)
      const since = Date.parse(String(body.since))
      const isFresh = Date.parse(state.reply.ts) > since

      return ok(
        isFresh && !state.working
          ? { done: true, waitedMs: 10, status: 'idle', reply: state.reply }
          : { done: false, waitedMs: 8000, status: state.working ? 'busy' : 'idle', working: state.working, reply: state.reply },
      )
    },
  }

  return { state, routes }
}

const markdownOf = async (ui: { find: (query: { type: string }) => Promise<{ props: Record<string, unknown> } | undefined> }) =>
  (await ui.find({ type: 'Markdown' }))?.props.text

test('a message sent from the pane is echoed at once, and the session is shown working on it', async ($, on) => {
  const { state, routes } = talker()
  const daemon = world(on, { routes })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_s-2' })
  expect(await ui.find({ type: 'Text', text: /^YOU SENT$/ })).toBeUndefined()
  state.working = true
  await ui.input({ key: 'reply-0', text: 'rebase on the default branch' })
  // The words typed are under the reply, marked sent, before anything came back; the field is empty again.
  expect(await ui.find({ type: 'Text', text: /^rebase on the default branch$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^sent · just now$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Waiting for it to take that up/ })).toBeDefined()
  expect(await ui.find({ key: 'reply-1' })).toBeDefined()
  expect(await markdownOf(ui)).toBe('All green. **Ready** to ship.')

  // Once it could have taken the message up, the pane asks the daemon how it stands, from the reply it showed.
  await daemon.clock.advance(1500)
  expect(state.looks).toEqual([
    { id: 's-2', since: '2026-01-01T00:08:00.000Z', timeoutSec: 8 },
  ])
  expect(await ui.find({ type: 'Text', text: /Working on it/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Waiting for it to take that up/ })).toBeUndefined()
  await ui.unmount()
})

test('a message that was not delivered says so in the pane, keeps the words, and follows nothing', async ($, on) => {
  const { state, routes } = talker()
  let answer: unknown = { ok: false, error: 'delivery failed' }
  const daemon = world(on, { routes: { ...routes, 'op/sessions.message': () => answer } })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_s-2' })
  await ui.input({ key: 'reply-0', text: 'first try' })
  expect(await ui.find({ type: 'Text', text: /^first try$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^not delivered · just now · Not sent to demo-build: delivery failed$/ })).toBeDefined()
  // The field is not drawn anew: what was typed is still there to send again.
  expect(await ui.find({ key: 'reply-0' })).toBeDefined()
  expect(await ui.find({ key: 'reply-1' })).toBeUndefined()
  await daemon.clock.advance(60_000)
  expect(state.looks).toEqual([])

  // A mailbox is not a delivery either, and a second try replaces the failed one in the list.
  answer = ok({ ok: false, queued: true, mailbox: 'm1', host: 'box-a', why: 'box-a is not reachable from here' })
  await ui.input({ key: 'reply-0', text: 'second try' })
  expect(await ui.find({ type: 'Text', text: /^first try$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^queued, not delivered yet · just now · Queued for demo-build, not delivered yet: box-a is not reachable from here$/ })).toBeDefined()
  await daemon.clock.advance(60_000)
  expect(state.looks).toEqual([])
  await ui.unmount()
})

test('the pane shows the reply when it lands, and keeps following the later turns', async ($, on) => {
  const { state, routes } = talker()
  const daemon = world(on, { routes })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_s-2' })
  state.working = true
  await ui.input({ key: 'reply-0', text: 'rebase on the default branch' })
  await daemon.clock.advance(1500)
  expect(await markdownOf(ui)).toBe('All green. **Ready** to ship.')

  // It says something while it still works: shown, and still working.
  state.reply = { text: 'Rebasing now.', ts: '2026-01-01T00:10:30.000Z' }
  await daemon.clock.advance(8500)
  expect(await markdownOf(ui)).toBe('Rebasing now.')
  expect(await ui.find({ type: 'Text', text: /Working on it/ })).toBeDefined()

  // It finishes: the reply, no longer working, and the message reads above the reply that answered it.
  state.working = false
  state.reply = { text: 'Rebased and pushed.', ts: '2026-01-01T00:11:00.000Z' }
  await daemon.clock.advance(8500)
  expect(await markdownOf(ui)).toBe('Rebased and pushed.')
  expect(await ui.find({ type: 'Text', text: /Working on it/ })).toBeUndefined()
  const tree = JSON.stringify(await ui.drawn())

  expect(tree.indexOf('rebase on the default branch')).toBeLessThan(tree.indexOf('Rebased and pushed.'))

  // A turn nobody sent from here is followed too, as long as the pane stays on this row.
  state.reply = { text: 'Another turn, on its own.', ts: '2026-01-01T00:12:00.000Z' }
  await daemon.clock.advance(8500)
  expect(await markdownOf(ui)).toBe('Another turn, on its own.')
  // The look after a reply asks for what is newer than it.
  expect(state.looks.at(-1)?.since).toBe('2026-01-01T00:12:00.000Z')
  await ui.unmount()
})

test('a daemon that cannot wait is read for the reply every few seconds instead', async ($, on) => {
  let reply = { text: 'All green. **Ready** to ship.', ts: '2026-01-01T00:08:00.000Z' }
  const daemon = world(on, { routes: { 'op/sessions.lastReply': () => ok(reply) } })
  const lastReplies = (): number => daemon.ops().filter(op => op === 'op/sessions.lastReply').length

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-local_s-2' })
  const opened = lastReplies()

  await ui.input({ key: 'reply-0', text: 'go' })
  reply = { text: 'Done.', ts: '2026-01-01T00:10:30.000Z' }
  await daemon.clock.advance(1500)
  expect(lastReplies()).toBe(opened + 1)
  expect(await markdownOf(ui)).toBe('Done.')
  // The daemon was asked to wait once, and that is not asked again.
  expect(daemon.ops().filter(op => op === 'op/sessions.waitReply')).toHaveLength(1)
  await daemon.clock.advance(5000)
  expect(lastReplies()).toBe(opened + 2)
  expect(daemon.ops().filter(op => op === 'op/sessions.waitReply')).toHaveLength(1)
  await ui.unmount()
})

test('following ends when the pane goes back, shows another row, or closes', async ($, on) => {
  const { state, routes } = talker()
  let isUp = true
  const daemon = world(on, { routes, isPaneUp: () => isUp })
  // Each delivered message draws the reply field anew, under the next number.
  let draft = 0
  type Pane = {
    press: (target: { key: string }) => Promise<unknown>
    input: (target: { key: string; text: string }) => Promise<unknown>
  }
  const send = async (ui: Pane, key: string, text: string): Promise<void> => {
    await ui.press({ key })
    await ui.input({ key: `reply-${draft}`, text })
    draft += 1
  }

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // Back to the board: no look is made, and nothing waits on a timer.
  await send(ui, 'row-local_s-2', 'to demo-build')
  await ui.press({ key: 'back' })
  await daemon.clock.advance(60_000)
  expect(state.looks).toEqual([])

  // Another row: the first stops being followed, and its message is not drawn under the second.
  await send(ui, 'row-local_s-2', 'to demo-build')
  await daemon.clock.advance(1500)
  expect(state.looks.map(look => look.id)).toEqual(['s-2'])
  await ui.press({ key: 'back' })
  await ui.press({ key: 'tab-fleet' })
  await ui.press({ key: 'row-local_s-3' })
  expect(await ui.find({ type: 'Text', text: /^to demo-build$/ })).toBeUndefined()
  await daemon.clock.advance(60_000)
  expect(state.looks.map(look => look.id)).toEqual(['s-2'])

  // The pane closed under it (here by /fleet close): the next look finds nothing to show and ends.
  await ui.press({ key: 'back' })
  await ui.press({ key: 'tab-working' })
  await send(ui, 'row-local_s-2', 'to demo-build again')
  const before = state.looks.length

  isUp = false
  await $.command.run({ command: 'fleet', args: 'close', ...TYPED })
  await daemon.clock.advance(60_000)
  expect(state.looks).toHaveLength(before)

  // Closed by something else, with no command to say so: the next look finds the pane gone and ends the following.
  isUp = true
  await $.command.run({ command: 'fleet', args: 'working', ...TYPED })
  await ui.press({ key: 'row-local_s-2' })
  await ui.input({ key: `reply-${draft}`, text: 'and once more' })
  isUp = false
  await daemon.clock.advance(60_000)
  expect(state.looks).toHaveLength(before)
  await ui.unmount()
})

test('one send: agents.send delivers, and says what it came to', async ($, on) => {
  let answer: unknown = ok({ ok: true, via: 'inbox', agent: { id: 's-2', name: 'demo-build', host: 'local', engine: 'codex', state: 'working' } })
  const daemon = world(on, { routes: { 'op/agents.send': () => answer } })
  const tell = async (args: string): Promise<string | undefined> => (await $.command.run({ command: 'tell', args, ...TYPED })).text

  await $.session.start(START)
  expect(await tell('demo-build hi')).toBe('Sent to demo-build.')
  expect(daemon.calls.find(call => call.path === 'op/agents.send')?.body).toEqual({ id: 's-2', text: 'hi', actor: 'owner' })
  expect(daemon.ops()).not.toContain('op/sessions.message')

  answer = ok({ ok: true, via: 'inbox', queued: true })
  expect(await tell('demo-build hi')).toBe('Sent to demo-build, queued: read at its next step.')
  answer = ok({ ok: true, via: 'pane', command: '/compact' })
  expect(await tell('demo-build /compact')).toBe("Ran /compact in demo-build's terminal.")
  answer = ok({ ok: true, via: 'pane', fallback: { from: 'inbox', why: 'its inbox did not answer' } })
  expect(await tell('demo-build hi')).toBe('Sent to demo-build, typed into its terminal (its inbox did not take it).')
  answer = ok({ ok: true, via: 'inbox', routedTo: 'box-b' })
  expect(await tell('deploy hi')).toBe('Sent to deploy-api on box-b.')
  expect(daemon.calls.filter(call => call.path === 'op/agents.send').at(-1)?.body).toEqual({ id: 's-1', text: 'hi', actor: 'owner', host: 'box-a' })
  // The manager keeps its own send.
  await tell('manager how is it going')
  expect(daemon.calls.find(call => call.path === 'op/sessions.message')?.body).toMatchObject({ id: 'manager', wait: false })
})

test('a send refused for a dialog says what the agent asks, and the pane opens that dialog with its keys', async ($, on) => {
  const refusal = {
    ok: false,
    refused: true,
    blocked: true,
    via: 'inbox',
    reason: 'a dialog is on its screen: answer that first',
    agent: { id: 's-1', name: 'deploy-api', host: 'box-a', engine: 'claude', state: 'blocked' },
    ask: { kind: 'decision', text: 'Allow the deploy to staging?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] },
    answer: 'keys',
    keys: ['1', '2', 'Escape'],
    hash: 'h1',
    dialog: WAITING.dialog,
  }
  const daemon = world(on, { routes: { 'op/agents.send': () => ok(refusal) } })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const told = await $.command.run({ command: 'tell', args: 'deploy ship it', ...TYPED })

  expect(told.text).toBe('Not sent to deploy-api: it is waiting on you. It asks: Allow the deploy to staging? (1 Yes · 2 No).')
  expect(daemon.ops()).not.toContain('op/sessions.message')
  // Not a generic failure: the row it waits on is open, with one button per key, for the screen it showed.
  expect(await ui.find({ type: 'Text', text: /It is asking/ })).toBeDefined()
  await ui.press({ key: 'key-2' })
  expect(daemon.calls.find(call => call.path === 'op/sessions.answer')?.body).toEqual({ id: 's-1', key: '2', actor: 'owner', host: 'box-a', expect: 'h1' })
  await ui.unmount()
})

test('a message to a blocked agent waits in its inbox: the words say what it asks, and the pane opens that dialog with its keys', async ($, on) => {
  const waiting = {
    ok: true,
    via: 'inbox',
    queued: true,
    blocked: true,
    agent: { id: 's-1', name: 'deploy-api', host: 'box-a', engine: 'claude', state: 'blocked' },
    ask: { kind: 'decision', text: 'Allow the deploy to staging?', options: [{ n: 1, label: 'Yes' }, { n: 2, label: 'No' }] },
    answer: 'keys',
    keys: ['1', '2', 'Escape'],
    hash: 'h1',
    dialog: WAITING.dialog,
  }
  const daemon = world(on, { routes: { 'op/agents.send': () => ok(waiting) } })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: '', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const told = await $.command.run({ command: 'tell', args: 'deploy after that, ship it', ...TYPED })

  expect(told.text).toBe('Sent to deploy-api on box-a, queued until its question is answered: it is waiting on you. It asks: Allow the deploy to staging? (1 Yes · 2 No).')
  // Delivered, and the row it waits on is open, with one button per key, so the question that holds it up is answered.
  expect(await ui.find({ type: 'Text', text: /It is asking/ })).toBeDefined()
  await ui.press({ key: 'key-1' })
  expect(daemon.calls.find(call => call.path === 'op/sessions.answer')?.body).toEqual({ id: 's-1', key: '1', actor: 'owner', host: 'box-a', expect: 'h1' })
  await ui.unmount()
})

test('an older daemon without agents.* is sent to with sessions.message, and asked about agents.send once', async ($, on) => {
  const daemon = world(on)
  const tell = async (args: string): Promise<string | undefined> => (await $.command.run({ command: 'tell', args, ...TYPED })).text

  await $.session.start(START)
  expect(await tell('demo-build hi')).toBe('Sent to demo-build.')
  expect(await tell('demo-build again')).toBe('Sent to demo-build.')
  expect(daemon.ops().filter(op => op === 'op/agents.send')).toHaveLength(1)
  expect(daemon.calls.filter(call => call.path === 'op/sessions.message').map(call => call.body)).toEqual([
    { id: 's-2', text: 'hi', actor: 'owner' },
    { id: 's-2', text: 'again', actor: 'owner' },
  ])
})

test('a row says the state word the daemon sends, and why', async ($, on) => {
  const board = {
    ...BOARD,
    strips: [
      { ...BOARD.strips[1], state: 'working', stateWhy: 'its transcript is being written' },
      { ...BOARD.strips[2], state: 'done', stateWhy: 'its turn ended, unseen' },
      { ...BOARD.strips[3], state: 'from-a-newer-daemon' },
    ],
  }
  world(on, { routes: { 'op/native.board': () => ok(board) } })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'all', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Text', text: /local · claude · done/ })).toBeDefined()
  await ui.press({ key: 'row-local_s-3' })
  expect(await ui.find({ type: 'Text', text: /Why "done": its turn ended, unseen/ })).toBeDefined()
  await ui.unmount()

  const { rows } = rosterOf(board, NOW)

  expect(rows.map(row => row.state)).toEqual(['working', 'done', undefined])
  expect(rows.map(statusLabel)).toEqual(['working', 'done', 'idle'])
})

// A request a session's hook holds is answered by its id (agents.answer), not with the keys its row lists.
const REQUEST = { id: 'rq_0a1b2c3d', kind: 'approval', tool: 'Bash', title: 'Run a command', summary: 'npm run deploy -- --env staging' }
const DETAIL = Array.from({ length: 18 }, (_, i) => `step ${i + 1}`).join('\n')
const withRequest = (request: Record<string, unknown>) => ({
  ...BOARD,
  strips: BOARD.strips.map(one => (one.id === 's-1' ? { ...one, request, hash: request.id, keys: ['1', '2', 'Enter', 'Escape'] } : one)),
})

test('a request its hook holds shows its summary and detail, and Allow answers it by its id', async ($, on) => {
  const daemon = world(on, {
    routes: {
      'op/native.summary': () => ok({ ...SUMMARY, waiting: [{ ...WAITING, request: REQUEST, hash: REQUEST.id, keys: ['1', '2', 'Enter', 'Escape'] }] }),
      'op/native.board': () => ok(withRequest({ ...REQUEST, detail: DETAIL, choices: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }] })),
      'op/agents.answer': () => ok({ ok: true, via: 'hook' }),
    },
  })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'needs', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-box-a_s-1' })
  expect(await ui.find({ type: 'Text', text: /It asks to run a command/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /npm run deploy -- --env staging/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /3 more lines/ })).toBeDefined()
  // The request's own choices, never the keys its row lists for the same dialog.
  expect(await ui.find({ key: 'key-1' })).toBeUndefined()
  expect(await ui.find({ key: 'key-Enter' })).toBeUndefined()
  expect((await ui.find({ key: 'req-deny' }))?.props.label).toBe('Deny')

  await ui.press({ key: 'req-allow' })
  expect(daemon.calls.find(call => call.path === 'op/agents.answer')?.body).toEqual({
    id: 's-1',
    request: 'rq_0a1b2c3d',
    decision: 'allow',
    actor: 'owner',
    host: 'box-a',
  })
  expect(daemon.calls.some(call => call.path === 'op/sessions.answer')).toBe(false)
  expect(await ui.find({ type: 'Text', text: /Allowed Bash for deploy-api\./ })).toBeDefined()
  await ui.unmount()
})

test('a question its hook holds is answered with one of its options, and a refusal says why', async ($, on) => {
  const question = { id: 'rq_99aa88bb', kind: 'question', title: 'Fixtures', summary: 'Which fixtures?', questions: [{ question: 'Which fixtures?', header: 'Fixtures', multiSelect: false, options: [{ label: 'All', description: 'every fixture' }, { label: 'New only' }] }] }
  let answers = 0
  const daemon = world(on, {
    routes: {
      'op/native.summary': () => ok({ ...SUMMARY, waiting: [{ ...WAITING, kind: 'question', request: { id: 'rq_99aa88bb', kind: 'question', summary: 'Which fixtures?' } }] }),
      'op/native.board': () => ok(withRequest(question)),
      'op/agents.answer': () => (++answers === 1 ? ok({ ok: true, via: 'hook' }) : ok({ ok: false, refused: true, reason: 'that request was already settled (answered in the pane)' })),
    },
  })

  await $.session.start(START)
  await $.command.run({ command: 'fleet', args: 'needs', ...TYPED })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.press({ key: 'row-box-a_s-1' })
  expect(await ui.find({ type: 'Text', text: /It asks you/ })).toBeDefined()
  expect((await ui.find({ key: 'req-1' }))?.props.label).toBe('1. All (every fixture)')
  await ui.press({ key: 'req-2' })
  expect(daemon.calls.find(call => call.path === 'op/agents.answer')?.body).toEqual({
    id: 's-1',
    request: 'rq_99aa88bb',
    answers: { 'Which fixtures?': 'New only' },
    actor: 'owner',
    host: 'box-a',
  })
  expect(await ui.find({ type: 'Text', text: /Answered deploy-api: New only\./ })).toBeDefined()
  await ui.press({ key: 'req-1' })
  expect(await ui.find({ type: 'Text', text: /deploy-api was not answered: that request was already settled \(answered in the pane\)/ })).toBeDefined()
  await ui.unmount()
})
