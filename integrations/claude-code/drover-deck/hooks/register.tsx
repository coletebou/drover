// drover-deck: the Drover fleet inside Claude Code.
//
//   /fleet            a pane of what needs you, what is working, every host
//   /tell <who> <msg> a message to a session, a Grok bot or the manager
//   /peek <who>       the last thing a session said, into this conversation
//   the band          one row above the prompt while an agent waits on you
//   the meter         waiting and working counts beside the prompt
//
// It is a client of the Drover daemon's HTTP API on this machine and keeps
// nothing of its own: lib/daemon.ts finds and calls the daemon, lib/deck.ts
// reads the fleet into `$.state` and acts on it, lib/views.tsx draws.
//
// Each hook that does work builds an `Io` from its own `$` (lib/io.ts says
// why); the object is the same in each, spelled out where the `$` is.

import { atom, read, update } from 'claude-code'
import type { CommandRunResult, Register } from 'claude-code'

import type { Target } from '../types'
import { createDeck, readOptions } from './lib/deck'
import type { Deck } from './lib/deck'
import type { Io } from './lib/io'
import { ago, clean, engineLabel, headline, oneLine, resolve, targetOfNeed, targetOfSession } from './lib/model'
import { CORE, LISTS, PANE } from './lib/state'
import { bandTree, boardText, meterTree, paneTree } from './lib/views'

// A shape tag changes when a value's fields do: a reload then reads what
// older code stored as absent, and starts from the initial.
const coreState = atom({ plugin: 'drover-deck', key: 'core' } as const, CORE, { shape: 'core-3' })
const listsState = atom({ plugin: 'drover-deck', key: 'lists' } as const, LISTS, { shape: 'lists-2' })

const TITLE = 'Drover'
// What the pane asks for: columns where it docks, rows where it sits inline.
const COLUMNS = 56
const ROWS = 26
const TABS = { needs: 'needs', working: 'working', fleet: 'fleet', all: 'fleet', hosts: 'fleet' } as const

const USAGE = [
  '/fleet [needs|working|all]     open the fleet pane',
  '/fleet close                   close it',
  '/fleet tell <who> <message>    message a session (also /tell)',
  '/fleet peek <who>              read its last reply (also /peek)',
  '/fleet launch [@host] <prompt> start a Claude agent in tmux',
  '<who> is a session name, an id prefix, name@host, grok:<bot> or manager.',
].join('\n')

const shown = (text: string): CommandRunResult => ({ text, isTextDisplayOnly: true })

// A timer or an event that only refreshes must never surface a rejection:
// the next period tries again.
const quietly = (work: Promise<unknown>): void => {
  work.catch(() => undefined)
}

const MANAGER: Target = {
  key: 'manager|manager',
  id: 'manager',
  name: 'the fleet manager',
  host: 'local',
  engine: 'openclaw',
  source: 'manager',
}

type Found = { target: Target } | { text: string }

/** The session a person named, or the words that say why there is none. */
async function find(io: Io, deck: Deck, who: string): Promise<Found> {
  const wanted = who.trim()

  if (wanted === '') return { text: 'Name a session: a name, an id prefix, name@host, grok:<bot> or manager.' }
  if (wanted.toLowerCase() === 'manager') return { target: MANAGER }
  if (/^grok:[\w.*-]+$/i.test(wanted)) {
    return {
      target: { key: `local|${wanted}`, id: wanted, name: wanted, host: 'local', engine: 'grok', source: 'session' },
    }
  }
  let roster = await deck.loadRoster(io)

  if (roster === null || (roster.rows.length === 0 && roster.error !== undefined)) {
    return { text: `Drover did not answer: ${roster?.error ?? 'no daemon'}` }
  }
  let found = resolve(roster.rows, wanted)

  // The mod holds the board for half a minute and the daemon holds its own copies under it, and an agent started
  // since is in none of them: before saying nobody has that name, read the board once more, fresh all the way down.
  if (found.kind === 'none') {
    roster = (await deck.loadRoster(io, true)) ?? roster
    found = resolve(roster.rows, wanted)
  }

  if (found.kind === 'one') return { target: targetOfSession(found.row) }
  if (found.kind === 'none') return { text: `No Drover session matches "${wanted}".` }

  return {
    text: [
      `"${wanted}" matches several sessions. Say which, as name@host or an id prefix:`,
      ...found.rows.map(row => `  ${row.name}@${row.host}  ${row.engine}, ${row.status}, id ${row.id.slice(0, 8)}`),
    ].join('\n'),
  }
}

const split = (args: string): [string, string] => {
  const trimmed = args.trim()
  const at = trimmed.search(/\s/)

  return at === -1 ? [trimmed, ''] : [trimmed.slice(0, at), trimmed.slice(at + 1).trim()]
}

async function tell(io: Io, deck: Deck, args: string): Promise<CommandRunResult> {
  const [who, message] = split(args)

  if (who === '' || message === '') return shown('Usage: /tell <who> <message>')
  const found = await find(io, deck, who)

  if ('text' in found) return shown(found.text)
  const sent = await deck.send(io, found.target, message, { withHost: true })

  return shown(sent.text)
}

async function peek(io: Io, deck: Deck, args: string): Promise<CommandRunResult> {
  const found = await find(io, deck, args)

  if ('text' in found) return shown(found.text)
  const { target } = found
  const roster = target.source === 'manager' ? await deck.loadRoster(io) : null
  const host = target.source === 'manager' ? (roster?.managerHost ?? 'local') : target.host
  // A Grok bot's reply read here is read by the owner: its unread count goes down (read receipts).
  const answer = await deck.op(
    io,
    'sessions.lastReply',
    { id: target.id, ...(host === 'local' ? {} : { host }), ...(target.id.startsWith('grok:') ? { seenBy: 'owner' } : {}) },
    25_000,
  )

  if (!answer.ok) return shown(`${target.name} could not be read: ${answer.failure.message}`)
  const reply = (answer.result ?? {}) as { text?: unknown; line?: unknown; ts?: unknown }
  const text = clean(reply.text ?? reply.line, 4000).trim()
  const when = ago(oneLine(reply.ts, 40), await io.now())
  const title = [`Drover session ${target.name}`, engineLabel(target.engine), host === 'local' ? 'this machine' : host]
    .concat(when === '' ? [] : [when === 'now' ? 'spoke just now' : `last spoke ${when} ago`])
    .join(' · ')

  // The model reads this row: it is what the person asked to bring in.
  return { text: `${title}\n\n${text === '' ? '(It has said nothing yet.)' : text}` }
}

async function launch(io: Io, deck: Deck, args: string): Promise<CommandRunResult> {
  const [first, rest] = split(args)
  const isHosted = first.startsWith('@')
  const host = isHosted ? first.slice(1) : ''
  const prompt = isHosted ? rest : args.trim()

  if (prompt === '' || (isHosted && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(host))) {
    return shown('Usage: /fleet launch [@host] <prompt>   (@auto lets Drover place it)')
  }

  return shown(await deck.launch(io, host, prompt))
}

async function fleet(io: Io, deck: Deck, args: string): Promise<CommandRunResult> {
  const [verb, rest] = split(args)
  const word = verb.toLowerCase()

  if (word === 'tell') return tell(io, deck, rest)
  if (word === 'peek') return peek(io, deck, rest)
  if (word === 'launch') return launch(io, deck, rest)
  if (word === 'help') return shown(USAGE)
  if (word === 'close') {
    await io.close()
    await deck.syncPane(io)

    return shown('Fleet pane closed.')
  }
  if (word !== '' && !(word in TABS)) return shown(`Unknown: ${verb}\n${USAGE}`)
  await deck.refresh(io)
  const opened = await io.open(true)

  await deck.syncPane(io)
  // The pane opens on the tab named, else at home: what needs you.
  if (opened.isPlaced) await deck.setTab(io, word in TABS ? TABS[word as keyof typeof TABS] : 'needs')
  const core = await io.core()

  if (core.fleet === null) return shown(`Drover: ${core.link.detail ?? core.link.status}`)

  // Where no surface draws a pane, the board is said in words.
  return shown(opened.isPlaced ? `Drover: ${headline(core.fleet)}` : boardText(core.fleet, core.self))
}

export const register: Register = (on, options) => {
  const deck = createDeck(readOptions(options))
  // The session's own Io, for work no hook waits on: the timer, and the
  // refresh a change of focus or of the session's state asks for.
  let background: Io | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'fleet',
      description: 'Open the Drover fleet pane: what needs you, what is working, every host',
      argumentHint: '[needs|working|all|close] | tell <who> <msg> | peek <who> | launch [@host] <prompt>',
    })
    await $.command.register({
      name: 'tell',
      description: 'Message a Drover session, a Grok bot or the fleet manager, as if typed there',
      argumentHint: '<who> <message>',
    })
    await $.command.register({
      name: 'peek',
      description: 'Bring the last reply of a Drover session into this conversation',
      argumentHint: '<who>',
    })
    // A headless run has nobody to show the fleet to: it keeps the commands
    // and never asks the daemon by itself.
    if (!e.isInteractive) return next(e)
    const io: Io = {
      fetch: (url, init) => $.http.fetch(url, { ...init, redirect: 'manual' }),
      file: path => $.fs.read(path),
      env: name =>
        name === 'HOME' ? $.env.get('HOME') : name === 'TMUX' ? $.env.get('TMUX') : $.env.get('DROVER_STATE'),
      now: () => $.clock.now(),
      core: () => read($, coreState),
      setCore: change => update($, coreState, change),
      lists: () => read($, listsState),
      setLists: change => update($, listsState, change),
      after: (ms, fn) => {
        const timer = $.clock.after(ms, fn)

        return () => timer.cancel()
      },
      panes: () => $.ui.panes(),
      focus: async () => (await $.state.get({ plugin: 'engine', key: 'focus' } as const)).value,
      toast: text => $.ui.toast(text, { timeoutMs: 8000 }),
      run: argv => $.process.run(argv, { timeoutMs: 8000 }),
      fill: text => $.prompt.fill({ text, mode: 'insert' }),
      copy: (text, surface) => $.ui.copy({ text, surface }),
      open: isAsked =>
        $.ui.open({
          id: PANE,
          title: TITLE,
          columns: COLUMNS,
          rows: ROWS,
          ...(isAsked ? { focus: true as const } : {}),
        }),
      close: () => $.ui.close({ id: PANE }),
    }
    const [id, tmux] = await Promise.all([$.session.id(), $.env.get('TMUX')])

    background = io
    deck.adopt(io)
    await update($, coreState, core => ({
      ...core,
      self: { id, isInTmux: tmux !== undefined && tmux !== '', cwd: e.cwd },
    }))
    quietly(deck.touch(io))
    $.clock.every(deck.options.pollMs, () => quietly(deck.tick(io)))
    if (deck.options.isAutoOpen) {
      quietly(io.open(false).then(() => deck.syncPane(io)).then(() => deck.loadExtras(io)))
    }

    return next(e)
  })

  // Any change of the session's state means it is in use.
  on('session.state', ($, e, next) => {
    if (background !== undefined) quietly(deck.touch(background))

    return next(e)
  })

  on('state.set', { plugin: 'engine', key: 'focus' }, ($, e, next) => {
    if (e.value === 'focused' && background !== undefined) quietly(deck.touch(background))

    return next(e)
  })

  on('command.run', { command: ['fleet', 'tell', 'peek'] }, ($, e) => {
    const io: Io = {
      fetch: (url, init) => $.http.fetch(url, { ...init, redirect: 'manual' }),
      file: path => $.fs.read(path),
      env: name =>
        name === 'HOME' ? $.env.get('HOME') : name === 'TMUX' ? $.env.get('TMUX') : $.env.get('DROVER_STATE'),
      now: () => $.clock.now(),
      core: () => read($, coreState),
      setCore: change => update($, coreState, change),
      lists: () => read($, listsState),
      setLists: change => update($, listsState, change),
      after: (ms, fn) => {
        const timer = $.clock.after(ms, fn)

        return () => timer.cancel()
      },
      panes: () => $.ui.panes(),
      focus: async () => (await $.state.get({ plugin: 'engine', key: 'focus' } as const)).value,
      toast: text => $.ui.toast(text, { timeoutMs: 8000 }),
      run: argv => $.process.run(argv, { timeoutMs: 8000 }),
      fill: text => $.prompt.fill({ text, mode: 'insert' }),
      copy: (text, surface) => $.ui.copy({ text, surface }),
      open: isAsked =>
        $.ui.open({
          id: PANE,
          title: TITLE,
          columns: COLUMNS,
          rows: ROWS,
          ...(isAsked ? { focus: true as const } : {}),
        }),
      close: () => $.ui.close({ id: PANE }),
    }

    if (e.command === 'tell') return tell(io, deck, e.args)
    if (e.command === 'peek') return peek(io, deck, e.args)

    return fleet(io, deck, e.args)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const io: Io = {
      fetch: (url, init) => $.http.fetch(url, { ...init, redirect: 'manual' }),
      file: path => $.fs.read(path),
      env: name =>
        name === 'HOME' ? $.env.get('HOME') : name === 'TMUX' ? $.env.get('TMUX') : $.env.get('DROVER_STATE'),
      now: () => $.clock.now(),
      core: () => read($, coreState),
      setCore: change => update($, coreState, change),
      lists: () => read($, listsState),
      setLists: change => update($, listsState, change),
      after: (ms, fn) => {
        const timer = $.clock.after(ms, fn)

        return () => timer.cancel()
      },
      panes: () => $.ui.panes(),
      focus: async () => (await $.state.get({ plugin: 'engine', key: 'focus' } as const)).value,
      toast: text => $.ui.toast(text, { timeoutMs: 8000 }),
      run: argv => $.process.run(argv, { timeoutMs: 8000 }),
      fill: text => $.prompt.fill({ text, mode: 'insert' }),
      copy: (text, surface) => $.ui.copy({ text, surface }),
      open: isAsked =>
        $.ui.open({
          id: PANE,
          title: TITLE,
          columns: COLUMNS,
          rows: ROWS,
          ...(isAsked ? { focus: true as const } : {}),
        }),
      close: () => $.ui.close({ id: PANE }),
    }
    // Read while drawing: each read subscribes the pane to that value.
    const [core, lists] = await Promise.all([read($, coreState), read($, listsState)])

    return paneTree({
      io,
      deck,
      kit: $.ui.resolve(e),
      surface: e.surface,
      columns: e.props.bodyColumns,
      placement: e.props.placement,
      ...core,
      ...lists,
    })
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (deck.options.band === 'off') return next(e)
    const io: Io = {
      fetch: (url, init) => $.http.fetch(url, { ...init, redirect: 'manual' }),
      file: path => $.fs.read(path),
      env: name =>
        name === 'HOME' ? $.env.get('HOME') : name === 'TMUX' ? $.env.get('TMUX') : $.env.get('DROVER_STATE'),
      now: () => $.clock.now(),
      core: () => read($, coreState),
      setCore: change => update($, coreState, change),
      lists: () => read($, listsState),
      setLists: change => update($, listsState, change),
      after: (ms, fn) => {
        const timer = $.clock.after(ms, fn)

        return () => timer.cancel()
      },
      panes: () => $.ui.panes(),
      focus: async () => (await $.state.get({ plugin: 'engine', key: 'focus' } as const)).value,
      toast: text => $.ui.toast(text, { timeoutMs: 8000 }),
      run: argv => $.process.run(argv, { timeoutMs: 8000 }),
      fill: text => $.prompt.fill({ text, mode: 'insert' }),
      copy: (text, surface) => $.ui.copy({ text, surface }),
      open: isAsked =>
        $.ui.open({
          id: PANE,
          title: TITLE,
          columns: COLUMNS,
          rows: ROWS,
          ...(isAsked ? { focus: true as const } : {}),
        }),
      close: () => $.ui.close({ id: PANE }),
    }
    const core = await read($, coreState)
    const row = bandTree({
      kit: $.ui.resolve(e),
      columns: e.props.bodyColumns,
      mode: deck.options.band,
      fleet: core.fleet,
      link: core.link,
      quiet: core.quiet,
      self: core.self,
      isPaneUp: core.isPaneUp,
      hasSurvey: e.props.hasSurvey,
      now: await io.now(),
      onOpen: async need => {
        await io.open(true)
        await deck.syncPane(io)
        await (need === undefined ? deck.setTab(io, 'needs') : deck.open(io, targetOfNeed(need), need))
      },
      onHide: () => deck.hideBand(io),
    })

    return row ?? next(e)
  })

  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (!deck.options.hasMeter) return next(e)
    const core = await read($, coreState)

    return meterTree($.ui.resolve(e), core.fleet, core.link, core.self, e.props.maxColumns, await $.clock.now()) ?? next(e)
  })
}
