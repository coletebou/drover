// Pure functions: the daemon's JSON in, the mod's own shapes out, and the
// small formatters the views share. Nothing here calls the engine.

import type { Answer } from './daemon'
import type {
  AgentState,
  Approval,
  Attention,
  Choice,
  Fleet,
  HostRow,
  Need,
  Roster,
  Session,
  SessionRequest,
  Target,
  Worker,
} from '../../types'

type Json = Record<string, unknown>

const rec = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : {}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

// Escape sequences and control characters never reach a drawing: a headline
// is another agent's output, and a terminal would obey what it holds.
const ESCAPES = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** Text safe to draw: escapes and control characters out, cut at `max`. */
export function clean(value: unknown, max = 4000): string {
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number'
        ? String(value)
        : ''

  return clip(text.replace(ESCAPES, '').replace(CONTROLS, ' '), max)
}

/** `clean`, on one line. */
export function oneLine(value: unknown, max = 240): string {
  return clip(clean(value, max * 4).replace(/\s+/g, ' ').trim(), max)
}

/** Cuts `text` to `max` characters, the last an ellipsis when it was cut. */
export function clip(text: string, max: number): string {
  if (max <= 0) return ''

  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

const text = (value: unknown, max = 240): string | undefined => {
  const line = oneLine(value, max)

  return line === '' ? undefined : line
}

export const keyOf = (host: string, id: string): string => `${host}|${id}`

/** The keys `sessions.answer` takes, in the daemon's own spelling. */
export const ANSWER_KEYS: readonly string[] = [
  'Enter',
  'Escape',
  'Up',
  'Down',
  'Tab',
  'Space',
  'y',
  'n',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
]

function choices(value: unknown): Choice[] {
  return list(value)
    .map(rec)
    .filter(option => num(option.n) > 0)
    .map(option => ({
      n: num(option.n),
      label: oneLine(option.label, 400),
      ...(option.selected === true ? { selected: true } : {}),
    }))
}

function approvalOf(value: unknown): Approval | undefined {
  const request = rec(value)
  const id = oneLine(request.id, 80)

  if (id === '') return undefined
  const details = clean(request.details, 20000).trim()

  return {
    id,
    bot: oneLine(request.botName ?? request.bot, 80),
    kind: oneLine(request.kind, 40) || 'other',
    question: clean(request.question, 4000).trim(),
    options: choices(request.options),
    complete: request.complete === true,
    ...(details === '' ? {} : { details }),
    ...(text(request.status, 40) === undefined
      ? {}
      : { status: oneLine(request.status, 40) }),
    ...(text(request.expiresAt, 40) === undefined
      ? {}
      : { expiresAt: oneLine(request.expiresAt, 40) }),
  }
}

/**
 * A request a session's hook holds (a board strip's or a summary item's request), or undefined. The summary's is one
 * line (id, kind, tool, summary); the strip's is whole.
 */
export function requestOf(value: unknown): SessionRequest | undefined {
  const r = rec(value)
  const id = oneLine(r.id, 120)
  const kind = r.kind === 'approval' || r.kind === 'question' ? r.kind : undefined

  if (id === '' || kind === undefined) return undefined
  const tool = text(r.tool, 80)
  const title = text(r.title, 120)
  const detail = clean(r.detail, 4000).trim()
  const questions = list(r.questions).map(rec).map(q => {
    const header = text(q.header, 60)

    return {
      question: oneLine(q.question, 600),
      ...(header === undefined ? {} : { header }),
      multiSelect: q.multiSelect === true,
      options: list(q.options).map(rec).map(o => {
        const description = text(o.description, 300)

        return { label: oneLine(o.label, 200), ...(description === undefined ? {} : { description }) }
      }).filter(o => o.label !== '').slice(0, 9),
    }
  }).filter(q => q.question !== '').slice(0, 8)

  return {
    id,
    kind,
    ...(tool === undefined ? {} : { tool }),
    ...(title === undefined ? {} : { title }),
    summary: oneLine(r.summary, 600) || questions[0]?.question || '',
    ...(detail === '' ? {} : { detail }),
    questions: kind === 'question' ? questions : [],
  }
}

function answerOf(value: unknown): Need['answer'] {
  return value === 'keys' || value === 'reply' || value === 'approval'
    ? value
    : undefined
}

/** A waiting item of `native.summary`, or a waiting strip of `native.board`. */
function needOf(value: unknown): Need | undefined {
  const item = rec(value)
  const id = oneLine(item.id, 200)

  if (id === '') return undefined
  const host = oneLine(item.host, 120) || 'local'
  const dialog = rec(item.dialog)
  const ask = rec(item.ask)
  const options = choices(dialog.options)
  const keys = list(item.keys)
    .map(key => String(key))
    .filter(key => ANSWER_KEYS.includes(key))
  const approval = approvalOf(item.approval)
  const answer = answerOf(item.answer)
  const question = text(dialog.question, 2000)
  const since = text(item.since, 40)
  const tmux = text(item.tmux, 120)
  const hash = text(item.hash, 200)
  const more = num(item.moreApprovals)
  const request = requestOf(item.request)

  return {
    key: keyOf(host, id),
    id,
    name: oneLine(item.name, 120) || id,
    host,
    engine: oneLine(item.engine, 40) || 'claude',
    ...identityOf(item),
    source: 'waiting',
    kind: oneLine(item.kind === 'session' ? ask.kind : item.kind, 40) || 'decision',
    headline: oneLine(item.headline ?? ask.text, 600),
    ...(since === undefined ? {} : { since }),
    ...(tmux === undefined ? {} : { tmux }),
    ...(answer === undefined ? {} : { answer }),
    ...(question === undefined ? {} : { question }),
    ...(options.length === 0 ? {} : { options }),
    ...(keys.length === 0 ? {} : { keys }),
    ...(hash === undefined ? {} : { hash }),
    ...(item.reported === true ? { reported: true } : {}),
    ...(approval === undefined ? {} : { approval }),
    ...(more > 0 ? { moreApprovals: more } : {}),
    ...(request === undefined ? {} : { request }),
  }
}

function workerOf(value: unknown): Worker | undefined {
  const item = rec(value)
  const id = oneLine(item.id, 200)

  if (id === '') return undefined
  const host = oneLine(item.host, 120) || 'local'

  return {
    key: keyOf(host, id),
    id,
    name: oneLine(item.name, 120) || id,
    host,
    engine: oneLine(item.engine, 40) || 'claude',
    headline: oneLine(item.headline, 300),
    ...identityOf(item),
    ...(item.statusStale === true ? { statusStale: true } : {}),
  }
}

function hostOf(value: unknown): HostRow | undefined {
  const item = rec(value)
  const name = oneLine(item.name ?? item.host, 120)

  if (name === '') return undefined

  return {
    name,
    up: item.up !== false,
    waiting: num(item.waiting),
    working: num(item.working),
    idle: num(item.idle),
    ...(item.stale === true ? { stale: true } : {}),
  }
}

/** The session's `identity` (contract 7): its current title, folder and tmux window, when the daemon sent them. */
function identityOf(item: Json): { title?: string; folder?: string; window?: string } {
  const identity = rec(item.identity)
  const title = text(identity.title, 120)
  const folder = text(identity.folder, 120)
  const window = text(identity.window, 80)

  return {
    ...(title === undefined ? {} : { title }),
    ...(folder === undefined ? {} : { folder }),
    ...(window === undefined ? {} : { window }),
  }
}

/**
 * Where an alert's session runs, `host · window` ("box-a · work:3"), for a toast to name it. The alert feed is
 * path-free, so the window comes from the roster (`native.board`) when it holds the session; else the host alone.
 */
export function alertWhere(item: Json, roster: Roster | null): string {
  const host = oneLine(item.host, 80)

  if (host === '') return ''
  const id = oneLine(item.sessionId, 200)
  const row = id === '' ? undefined : roster?.rows.find(each => each.key === keyOf(host, id))
  const window = row?.window ?? row?.tmux

  return window === undefined ? host : `${host} · ${oneLine(window, 80)}`
}

/** What a row is called on screen: the session's title when the daemon sent one, else its name. */
export const titleOf = (row: { name: string; title?: string }): string => row.title ?? row.name

/** `folder · host`, the second line every surface shows under a title. */
export const placeOf = (row: { host: string; folder?: string }): string =>
  [row.folder, row.host].filter(part => part !== undefined && part !== '').join(' · ')

/** `attention` of `native.summary`, or undefined for a daemon that does not send it. */
function attentionOf(value: unknown): Attention | undefined {
  const block = rec(value)

  if (typeof block.count !== 'number' || !Number.isFinite(block.count)) return undefined
  const items = list(block.items).map(item => rec(item))
  const order = items.map(item => keyOf(oneLine(item.host, 120) || 'local', oneLine(item.id, 200)))
  const since = text(block.oldestSince, 40)
  const waiting = num(block.waiting)
  // The daemon lists the waiting items first, so what follows them is the stalled work.
  const stalls = items.slice(waiting).map(stallItemOf).filter(defined)

  return {
    count: Math.max(0, Math.round(block.count)),
    waiting,
    stalled: num(block.stalled),
    ...(since === undefined ? {} : { oldestSince: since }),
    order,
    ...(order.length >= 50 ? { isCut: true } : {}),
    ...(stalls.length === 0 ? {} : { stalls }),
  }
}

/** A stalled item of `attention.items`: kind, id, name, host, engine, since and its asking line, path-free. */
function stallItemOf(item: Record<string, unknown>): Need | undefined {
  const id = oneLine(item.id, 200)

  if (id === '') return undefined
  const host = oneLine(item.host, 120) || 'local'
  const since = text(item.since, 40)

  return {
    key: keyOf(host, id),
    id,
    name: oneLine(item.name, 120) || id,
    host,
    engine: oneLine(item.engine, 40) || 'claude',
    ...identityOf(item),
    source: 'stall',
    kind: oneLine(item.kind, 40) || 'stalled',
    headline: oneLine(item.headline, 600),
    answer: 'reply',
    ...(since === undefined ? {} : { since }),
  }
}

const defined = <T>(value: T | undefined): value is T => value !== undefined

/** `native.summary`'s result as the mod keeps it. */
export function fleetOf(result: unknown, at: number): Fleet {
  const summary = rec(result)
  const totals = rec(summary.totals)
  const manager = rec(summary.manager)
  const hosts = list(summary.hosts).map(hostOf).filter(defined)
  const owner = text(summary.owner, 80)
  const attention = attentionOf(summary.attention)

  return {
    at,
    generatedAt: oneLine(summary.generatedAt, 40),
    ...(owner === undefined ? {} : { owner }),
    totals: {
      waiting: num(totals.waiting),
      working: num(totals.working),
      idle: num(totals.idle),
      hosts: num(totals.hosts) || hosts.length,
    },
    hosts,
    manager: {
      up: manager.up === true,
      lastNoteAt: text(manager.lastNoteAt, 40) ?? null,
    },
    ...(attention === undefined ? {} : { attention }),
    waiting: list(summary.waiting).map(needOf).filter(defined).slice(0, 40),
    working: list(summary.working).map(workerOf).filter(defined).slice(0, 60),
  }
}

const LANES: readonly string[] = ['wait', 'work', 'idle']

const STATES: readonly AgentState[] = ['blocked', 'error', 'done', 'working', 'idle', 'unknown', 'ended']

/** The state word as a row says it (the daemon's own labels). */
export const STATE_LABEL: Readonly<Record<AgentState, string>> = {
  blocked: 'needs you',
  error: 'failed',
  done: 'done',
  working: 'working',
  idle: 'idle',
  unknown: 'unknown',
  ended: 'ended',
}


/** `native.board`'s result: every session, cut to what a row shows. */
export function rosterOf(result: unknown, at: number): Roster {
  const board = rec(result)
  const manager = rec(board.manager)
  const rows: Session[] = []

  for (const value of list(board.strips)) {
    const strip = rec(value)
    const id = oneLine(strip.id, 200)

    if (id === '') continue
    const host = oneLine(strip.host, 120) || 'local'
    const lane = LANES.includes(String(strip.lane)) ? String(strip.lane) : 'idle'
    const since = text(strip.since, 40)
    const tmux = text(strip.tmux, 120)
    const cwd = text(strip.cwd, 200)
    const unread = num(strip.unread)
    const reconciled = text(rec(strip.statusReconciled).why, 200)
    const stateWhy = text(strip.stateWhy, 200)
    const request = requestOf(strip.request)
    const state = STATES.includes(strip.state as AgentState) ? (strip.state as AgentState) : undefined

    rows.push({
      key: keyOf(host, id),
      id,
      name: oneLine(strip.name, 120) || id,
      host,
      engine: oneLine(strip.engine, 40) || 'claude',
      ...identityOf(strip),
      lane: lane as Session['lane'],
      status: oneLine(strip.status, 40) || 'unknown',
      ...(state === undefined ? {} : { state }),
      ...(stateWhy === undefined ? {} : { stateWhy }),
      ...(since === undefined ? {} : { since }),
      ...(tmux === undefined ? {} : { tmux }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(unread > 0 ? { unread } : {}),
      ...(strip.statusStale === true ? { statusStale: true } : {}),
      ...(reconciled === undefined ? {} : { reconciled }),
      ...(request === undefined ? {} : { request }),
    })
  }
  const managerHost = text(manager.host, 120)
  const managerStatus = text(manager.status, 40)

  return {
    at,
    rows: rows.slice(0, 400),
    total: rows.length,
    ...(managerHost === undefined ? {} : { managerHost }),
    ...(managerStatus === undefined ? {} : { managerStatus }),
  }
}

const newestFirst = (a: Need, b: Need): number =>
  (b.since ?? '').localeCompare(a.since ?? '')

/**
 * Stalls, work that waits without showing as waiting: the `stalled` list of `native.summary({ stalled: true })`
 * (path-free, so a row's tmux window comes from the roster when it is held), or the per-host `stalls` of
 * `fleet.summary` from a daemon older than that.
 */
export function stallsOf(result: unknown, known: readonly Need[], roster?: Roster | null): Need[] {
  const seen = new Set(known.map(need => need.key))
  const stalls: Need[] = []
  const flat = rec(result).stalled

  if (Array.isArray(flat)) {
    const windows = new Map((roster?.rows ?? []).map(row => [row.key, row.tmux]))

    for (const entry of flat) {
      const stall = rec(entry)
      const id = oneLine(stall.id, 200)
      const host = oneLine(stall.host, 120) || 'local'
      const key = keyOf(host, id)

      if (id === '' || seen.has(key)) continue
      seen.add(key)
      const since = text(stall.since, 40)
      const tmux = windows.get(key)

      stalls.push({
        key,
        id,
        name: oneLine(stall.name, 120) || id,
        host,
        engine: oneLine(stall.engine, 40) || 'claude',
        ...identityOf(stall),
        source: 'stall',
        kind: oneLine(stall.kind, 40) || 'stalled',
        headline: oneLine(stall.headline, 600),
        answer: 'reply',
        ...(since === undefined ? {} : { since }),
        ...(tmux === undefined ? {} : { tmux }),
      })
    }

    return stalls.sort(newestFirst).slice(0, 40)
  }

  for (const value of list(rec(result).hosts)) {
    const row = rec(value)
    const rowHost = oneLine(row.host ?? row.name, 120) || 'local'

    for (const entry of list(row.stalls)) {
      const stall = rec(entry)
      const id = oneLine(stall.sessionId ?? stall.id, 200)
      const host = oneLine(stall.host, 120) || rowHost
      const key = keyOf(host, id)

      if (id === '' || seen.has(key)) continue
      seen.add(key)
      const since = text(stall.since, 40)
      const tmux = text(stall.tmux, 120)

      stalls.push({
        key,
        id,
        name: oneLine(stall.name, 120) || id,
        host,
        engine: oneLine(stall.engine, 40) || 'claude',
        ...identityOf(stall),
        source: 'stall',
        kind: oneLine(stall.kind, 40) || 'stalled',
        headline: oneLine(stall.text, 600),
        answer: 'reply',
        ...(since === undefined ? {} : { since }),
        ...(tmux === undefined ? {} : { tmux }),
      })
    }
  }

  return stalls.sort(newestFirst).slice(0, 40)
}

/**
 * The `events.state` arguments that ask the daemon for just the decision features: in progress, titled with the
 * prefix, the newest 30, notes cut. A daemon from before those filters ignores them and sends every feature, which
 * `featuresOf` then narrows itself.
 */
export const featureQuery = (prefix: string): Record<string, unknown> => ({
  keys: ['features'],
  state: 'in-progress',
  titlePrefix: prefix.trim(),
  compact: true,
  limit: 30,
})

/** In-progress features whose title starts with `prefix`, newest first. */
export function featuresOf(
  result: unknown,
  prefix: string,
): { features: Need[]; total: number } {
  const wanted = prefix.trim().toLowerCase()

  if (wanted === '') return { features: [], total: 0 }
  const features: Need[] = []

  for (const value of list(rec(result).features)) {
    const feature = rec(value)
    const title = oneLine(feature.title, 400)
    const fid = oneLine(feature.fid, 120)

    if (fid === '' || feature.state !== 'in-progress') continue
    if (!title.toLowerCase().startsWith(wanted)) continue
    const notes = clean(feature.notes, 600).trim()
    const repo = text(feature.repo, 120)
    const since = text(feature.updated ?? feature.created, 40)
    const links = list(feature.links)
      .map(link => oneLine(link, 300))
      .filter(link => link !== '')
      .slice(0, 5)

    features.push({
      key: keyOf('feature', fid),
      id: fid,
      name: title.slice(wanted.length).trim() || title,
      host: '',
      engine: 'feature',
      source: 'feature',
      kind: 'feature',
      headline: oneLine(notes, 300),
      ...(since === undefined ? {} : { since }),
      ...(repo === undefined ? {} : { repo }),
      ...(notes === '' ? {} : { notes }),
      ...(links.length === 0 ? {} : { links }),
    })
  }
  features.sort(newestFirst)
  // A daemon that filtered says how many matched before its limit; one that did not sent them all.
  const matched = rec(result).featuresMatched
  const total =
    typeof matched === 'number' && Number.isInteger(matched) && matched >= features.length ? matched : features.length

  // The pane redraws from this value: it holds the newest, and counts the rest.
  return { features: features.slice(0, 30), total }
}

/** One approval request read whole (`GET /api/approvals?id=`). */
export function approvalIn(body: unknown): Approval | undefined {
  const outer = rec(body)
  const [first] = list(rec(outer.result).items ?? outer.items)

  return first === undefined ? undefined : approvalOf({ ...rec(first), complete: true })
}

// How each engine is named in a row: the daemon's own id, except where that reads as something else.
const ENGINES: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  cursor: 'cursor',
  hermes: 'hermes',
  grok: 'grok bot',
  openclaw: 'manager',
  shell: 'shell',
}

/** The engine as a row names it. */
export const engineLabel = (engine: string): string => ENGINES[engine] ?? (oneLine(engine, 24) || 'agent')

/**
 * A session's state as a row shows it: the daemon's state word (an older daemon's rows read their registry status),
 * and a busy one Drover could not confirm reads as maybe stale.
 */
export const statusLabel = (row: { status: string; state?: AgentState; statusStale?: boolean }): string => {
  const word = row.state === undefined ? row.status : STATE_LABEL[row.state]

  return row.statusStale === true ? `${word}, maybe stale` : word
}

/** What a send refused because a dialog is on the agent's screen says: what it asks, with its options. */
export function refusalWords(result: Record<string, unknown>): string {
  const dialog = rec(result.dialog)
  const ask = rec(result.ask)
  const question = oneLine(dialog.question, 300) || oneLine(ask.text, 300)
  const options = choices(list(dialog.options).length > 0 ? dialog.options : ask.options)
    .map(choice => `${choice.n} ${choice.label}`)
    .join(' · ')

  return `it is waiting on you${question === '' ? '' : `. It asks: ${question}`}${options === '' ? '' : ` (${options})`}`
}

/** What a send came to, in words and a tone: delivered, delivered with a caveat, waiting, or not sent and why. */
export function sendOutcome(
  target: Target,
  answer: Answer,
  { withHost = false }: { withHost?: boolean } = {},
): { ok: boolean; text: string; tone: 'ok' | 'warn' | 'error' } {
  if (!answer.ok) {
    const { failure } = answer

    // agents.send refused it because a dialog is on its screen: say what it asks. Nothing went.
    if (failure.kind === 'refused' && failure.refusal?.blocked === true) {
      return { ok: false, tone: 'warn', text: `Not sent to ${target.name}: ${refusalWords(failure.refusal)}.` }
    }
    const [first] = failure.elsewhere ?? []
    // An older daemon says it only in words: "... resend with host "box-b"".
    const said = /resend with host "([A-Za-z0-9_.@-]{1,120})"/.exec(failure.message)?.[1]
    const route = first?.route ?? said

    if (route !== undefined) {
      const name = oneLine(first?.name, 120) || target.name
      const hosts = (failure.elsewhere ?? []).map(where => oneLine(where.host, 80)).filter(host => host !== '')
      const seen = hosts.length > 0 ? hosts.join(', ') : oneLine(route, 80)

      return {
        ok: false,
        tone: 'warn',
        text: `Not sent to ${target.name}: it is not on ${target.host === 'local' ? 'this machine' : target.host}; Drover last saw ${name} live on ${seen}. Resend with /tell ${name}@${oneLine(route, 80)}.`,
      }
    }

    return { ok: false, tone: 'error', text: `Not sent to ${target.name}: ${failure.message}` }
  }
  const result = rec(answer.result)

  // A host ssh cannot reach takes the message into this daemon's mailbox: it waits there, it is not delivered.
  if (result.ok === false) {
    const why = oneLine(result.why ?? result.error, 300)

    return result.queued === true
      ? { ok: false, tone: 'warn', text: `Queued for ${target.name}, not delivered yet${why === '' ? '.' : `: ${why}`}` }
      : { ok: false, tone: 'error', text: `Not sent to ${target.name}${why === '' ? '.' : `: ${why}`}` }
  }
  const routed = oneLine(result.routedTo, 80)
  const where =
    routed !== '' ? ` on ${routed}` : withHost && target.host !== 'local' && target.host !== '' ? ` on ${target.host}` : ''
  const command = oneLine(result.command, 60)

  // agents.send typed a slash command into its terminal: the inbox would have taken it as words.
  if (command !== '' && result.via === 'pane') return { ok: true, tone: 'ok', text: `Ran ${command} in ${target.name}'s terminal${where}.` }
  // Delivered to a blocked agent: it waits in the inbox until its question is answered, so say what it asks.
  if (result.blocked === true && result.via === 'inbox') {
    return { ok: true, tone: 'warn', text: `Sent to ${target.name}${where}, queued until its question is answered: ${refusalWords(result)}.` }
  }
  const to = rec(result.resolvedTo)
  const newer = oneLine(to.name, 120) || oneLine(to.id, 12)
  const note =
    result.queuedBehindTurn === true
      ? ', queued behind its running turn'
      : result.queued === true
        ? ', queued: read at its next step'
        : result.fallback !== undefined && result.fallback !== null
          ? ', typed into its terminal (its inbox did not take it)'
      : newer !== ''
        ? `, delivered to its newest generation ${newer}`
        : Object.keys(to).length > 0
          ? ', delivered to its newest generation'
          : ''
  const warning = oneLine(result.warning, 300)

  return warning === ''
    ? { ok: true, tone: 'ok', text: `Sent to ${target.name}${where}${note}.` }
    : { ok: true, tone: 'warn', text: `Sent to ${target.name}${where}${note}. ${warning}` }
}

/** How long ago `iso` was at `now`, in one or two characters and a unit. */
export function ago(iso: string | undefined | null, now: number): string {
  if (iso === undefined || iso === null || iso === '') return ''
  const then = Date.parse(iso)

  if (Number.isNaN(then)) return ''
  const seconds = Math.max(0, Math.round((now - then) / 1000))

  if (seconds < 45) return 'now'
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`

  return `${Math.round(seconds / 86400)}d`
}

const BARS = '▁▂▃▄▅▆▇█'

/** A sparkline of `values`, one bar each, scaled to their own range. */
export function spark(values: readonly number[]): string {
  if (values.length < 2) return ''
  const low = Math.min(...values)
  const high = Math.max(...values)
  const span = high - low

  return values
    .map(value => {
      const step = span === 0 ? 0 : Math.round(((value - low) / span) * 7)

      return BARS[Math.min(7, Math.max(0, step))] ?? '▁'
    })
    .join('')
}

/**
 * What the band's row can stand for: the sessions waiting on the owner other than this one or, when none waits, the
 * work that stalled (an ask left unanswered, input never sent, a launch that ended unfinished), oldest first. The
 * stalls are the daemon's own `attention` items, so the band names what the meter counts.
 */
export function bandRows(fleet: Fleet, self: { id: string }): Need[] {
  const waiting = fleet.waiting.filter(need => need.id !== self.id)

  if (waiting.length > 0) return waiting

  return (fleet.attention?.stalls ?? []).filter(need => need.id !== self.id)
}

/**
 * The sessions the band's row stands for as it is drawn now (views.tsx bandTree): none while it is off, the pane is
 * up (it shows them), or the person hid this same set. The toast stays quiet about what the band already says.
 */
export function bandNeeds(b: {
  mode: 'waiting' | 'always' | 'off'
  fleet: Fleet | null
  self: { id: string }
  isPaneUp: boolean
  quiet: string
}): Need[] {
  if (b.mode === 'off' || b.fleet === null || b.isPaneUp) return []
  const rows = bandRows(b.fleet, b.self)

  return signature(rows) === b.quiet ? [] : rows
}

/** The band's rows as one string: it changes when who waits or stalls changes. */
export function signature(needs: readonly Need[]): string {
  return needs
    .map(need => `${need.key}#${need.hash ?? need.approval?.id ?? need.since ?? ''}`)
    .sort()
    .join(',')
}

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`

/**
 * How many sessions need the owner. The daemon's `attention.count` when it sends one (less this session itself when
 * it is among them), never a number made here; else the waiting rows other than this session.
 */
export function needCount(fleet: Fleet, self: { id: string }): number {
  const { attention } = fleet

  if (attention === undefined) return fleet.waiting.filter(need => need.id !== self.id).length
  const isSelf = fleet.waiting.some(need => need.id === self.id) || attention.order.some(key => key.endsWith(`|${self.id}`))

  return Math.max(0, attention.count - (isSelf ? 1 : 0))
}

/** `rows` in the daemon's own order for `attention` (waiting first, then stalled, oldest first); others keep theirs, after. */
export function byAttention(rows: readonly Need[], fleet: Fleet | null): Need[] {
  const order = fleet?.attention?.order

  if (order === undefined || order.length === 0) return [...rows]
  const place = new Map(order.map((key, index) => [key, index]))

  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => (place.get(a.row.key) ?? 1e6) - (place.get(b.row.key) ?? 1e6) || a.index - b.index)
    .map(entry => entry.row)
}

/** How long ago the epoch time `at` was: "just now", "3m ago". */
export function agoAt(at: number, now: number): string {
  const words = ago(new Date(at).toISOString(), now)

  return words === 'now' || words === '' ? 'just now' : `${words} ago`
}

/** The fleet in one line, for a command's answer and the widget. */
export function headline(fleet: Fleet): string {
  const { waiting, working, idle, hosts } = fleet.totals
  const count = fleet.attention?.count ?? waiting
  const needs = count === 0 ? 'nothing needs you' : plural(count, 'needs you', 'need you')

  return `${needs} · ${working} working · ${idle} idle · ${plural(hosts, 'host', 'hosts')}`
}

export const targetOfNeed = (need: Need): Target => ({
  key: need.key,
  id: need.id,
  name: need.name,
  host: need.host,
  engine: need.engine,
  source: need.source,
  ...(need.title === undefined ? {} : { title: need.title }),
  ...(need.tmux === undefined ? {} : { tmux: need.tmux }),
})

export const targetOfSession = (row: Session | Worker): Target => ({
  key: row.key,
  id: row.id,
  name: row.name,
  host: row.host,
  engine: row.engine,
  source: 'session',
  ...(row.title === undefined ? {} : { title: row.title }),
  ...('tmux' in row && row.tmux !== undefined ? { tmux: row.tmux } : {}),
  ...('cwd' in row && row.cwd !== undefined ? { cwd: row.cwd } : {}),
})

export type Resolved =
  | { kind: 'one'; row: Session }
  | { kind: 'many'; rows: Session[] }
  | { kind: 'none' }

/**
 * The session a person named: an exact id or name first, then an id prefix,
 * then a name that starts with or holds the words. `name@host` narrows it.
 */
export function resolve(rows: readonly Session[], query: string): Resolved {
  const [wanted = '', host] = query.trim().toLowerCase().split('@')

  if (wanted === '') return { kind: 'none' }
  const pool = rows.filter(
    row => host === undefined || host === '' || row.host.toLowerCase() === host,
  )
  const tiers: ((row: Session) => boolean)[] = [
    row => row.id.toLowerCase() === wanted || row.name.toLowerCase() === wanted,
    row => wanted.length >= 6 && row.id.toLowerCase().startsWith(wanted),
    row => row.name.toLowerCase().startsWith(wanted),
    row => row.name.toLowerCase().includes(wanted),
  ]

  for (const tier of tiers) {
    const found = pool.filter(tier)

    if (found.length === 1 && found[0] !== undefined) {
      return { kind: 'one', row: found[0] }
    }
    if (found.length > 1) return { kind: 'many', rows: found.slice(0, 8) }
  }

  return { kind: 'none' }
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/
const TMUX = /^[A-Za-z0-9_.@%+:-]{1,80}$/

/**
 * The command that shows a session's tmux window, by argv: a window on this
 * machine is switched to, one on another host is attached in a new window.
 * Undefined where the names are not plain enough to hand to a remote shell.
 */
export function jumpArgv(target: Target): string[] | undefined {
  if (target.tmux === undefined || !TMUX.test(target.tmux)) return undefined
  if (target.host === 'local') return ['tmux', 'switch-client', '-t', target.tmux]
  if (!HOST.test(target.host)) return undefined

  return [
    'tmux',
    'new-window',
    '-n',
    clip(`${target.name}@${target.host}`.replace(/[^A-Za-z0-9_.@-]/g, '-'), 40),
    'ssh',
    '-t',
    target.host,
    'tmux',
    'attach',
    '-t',
    target.tmux,
  ]
}

/** The same thing as a line to paste into a shell. */
export function attachLine(target: Target): string | undefined {
  if (target.tmux === undefined || !TMUX.test(target.tmux)) return undefined
  if (target.host === 'local') return `tmux switch-client -t '${target.tmux}'`
  if (!HOST.test(target.host)) return undefined

  return `ssh -t ${target.host} tmux attach -t '${target.tmux}'`
}

/** Words that name a target to the model, for the prompt box. */
export function mention(target: Target): string {
  if (target.source === 'feature') return `Drover feature ${target.id} ("${target.name}"): `
  if (target.source === 'manager') return 'Ask the Drover fleet manager (session id "manager"): '
  const where = target.host === 'local' ? 'this machine' : `host ${target.host}`

  return `Drover session "${target.name}" (${target.engine}, id ${target.id}, on ${where}): `
}

/** A whole number of seconds from a config value, held to a sane range. */
export function seconds(value: unknown, fallback: number, low: number, high: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)

  return Number.isFinite(parsed) ? Math.min(high, Math.max(low, Math.round(parsed))) : fallback
}
