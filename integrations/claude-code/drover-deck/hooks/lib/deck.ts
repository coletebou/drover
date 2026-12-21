// What the mod does: read the fleet from the daemon into `$.state`, and act
// on it (open a row, reply, answer a dialog, jump to a window, launch).
//
// One deck per load of the module. Its own variables (the endpoint it found,
// its backoff, when the session was last active) start over at a reload; what
// the drawings read lives in `$.state` and stays.

import type { PluginOptions, RenderSurface } from 'claude-code'

import type { Approval, Core, Echo, Extras, Flash, Fleet, Link, Need, Roster, SessionRequest, Tab, Target } from '../../types'
import { callOp, findEndpoint, request } from './daemon'
import type { Answer, Endpoint, Failure } from './daemon'
import type { Io } from './io'
import {
  alertWhere,
  bandNeeds,
  bandRows,
  approvalIn,
  attachLine,
  clean,
  clip,
  featureQuery,
  featuresOf,
  fleetOf,
  jumpArgv,
  keyOf,
  mention,
  oneLine,
  rosterOf,
  seconds,
  sendOutcome,
  signature,
  stallsOf,
} from './model'
import { PANE } from './state'

export type Options = {
  url: string
  tokenFile: string
  pollMs: number
  band: 'waiting' | 'always' | 'off'
  hasMeter: boolean
  toasts: 'needs-you' | 'all' | 'off'
  isAutoOpen: boolean
  featurePrefix: string
}

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback

/** The manifest's `userConfig` values, each held to what the mod can use. */
export function readOptions(options: PluginOptions): Options {
  const string = (value: unknown, fallback: string): string =>
    typeof value === 'string' ? value : fallback

  return {
    url: string(options.url, ''),
    tokenFile: string(options.tokenFile, ''),
    pollMs: seconds(options.pollSeconds, 20, 5, 600) * 1000,
    band: pick(options.band, ['waiting', 'always', 'off'] as const, 'waiting'),
    hasMeter: options.meter !== false,
    toasts: pick(options.toasts, ['needs-you', 'all', 'off'] as const, 'needs-you'),
    isAutoOpen: options.autoOpen === true,
    featurePrefix: string(options.featurePrefix, 'needs-owner:'),
  }
}

// A session nobody has touched for this long stops asking the daemon, so a
// hundred parked sessions cost it nothing. The next activity asks at once.
const IDLE_MS = 10 * 60_000
const EXTRAS_MS = 60_000
const ROSTER_MS = 30_000
const ENDPOINT_MS = 5 * 60_000
const FLASH_MS = 20_000
// After a send the pane follows the session: the first look comes once the message could have been taken up, each
// look holds the daemon's wait for up to WAIT_S, and a daemon that cannot wait is read every POLL_MS instead.
const FOLLOW_FIRST_MS = 1500
const FOLLOW_GAP_MS = 500
const FOLLOW_POLL_MS = 5000
const FOLLOW_WAIT_S = 8
// Not working and silent this long after a send: it may not have taken the message.
const FOLLOW_QUIET_MS = 20_000
// Following ends after this long with nothing said and nothing working; reload (or another send) starts it again.
const FOLLOW_IDLE_MS = 10 * 60_000
const FOLLOW_FAILURES = 6
const LOUD: readonly string[] = ['needs-you', 'error', 'held']

const linkOf = (failure: Failure, at: number): Link => ({
  status:
    failure.kind === 'unauthorized'
      ? 'unauthorized'
      : failure.kind === 'missing'
        ? 'missing'
        : 'offline',
  at,
  detail: failure.message,
})

/** One object of the daemon's answer, or an empty one where it sent something else. */
const part = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const hostArg = (host: string): { host?: string } =>
  host === '' || host === 'local' ? {} : { host }

/** Writes some of the core's fields, from the value as it stands then. */
const patch = (io: Io, change: (core: Core) => Partial<Core>): Promise<Core> =>
  io.setCore(core => ({ ...core, ...change(core) }))

export type Deck = ReturnType<typeof createDeck>

/** What a send came to: the daemon's answer, and the words and tone that say so. */
export type Sent = { ok: boolean; text: string; tone: Flash['tone']; answer: Answer }

export function createDeck(options: Options) {
  let endpoint: Endpoint | undefined
  let endpointAt = 0
  let failures = 0
  // `focus.set` is newer than the first daemons: one that does not know it is not asked again.
  let hasFocusOp = true
  let nextAt = 0
  let refreshing: Promise<void> | undefined
  let activeAt = 0
  let refreshedAt = 0
  let extrasAt = 0
  let rosterAt = 0
  let cursor: string | undefined
  // `sessions.waitReply` is newer than the first daemons: one that does not know it is read with lastReply instead.
  let hasWaitOp = true
  // `agents.send` (one send for every agent) is newer still: a daemon without it is sent to with sessions.message.
  let hasAgentsOp = true
  // The session's own Io: a timer that outlives the hook that asked for it runs on this one, not on the drawing's.
  let adopted: Io | undefined
  let echoed = 0
  // The one session the pane follows now: its row, and the timer of its next look.
  let watch: { key: string; cancel?: () => void } | undefined

  /** Stops following. The timer is cancelled, and a look already out lands nowhere. */
  function unfollow(): void {
    watch?.cancel?.()
    watch = undefined
  }

  async function connect(io: Io): Promise<Answer<Endpoint>> {
    const now = await io.now()

    if (endpoint !== undefined && now - endpointAt < ENDPOINT_MS) {
      return { ok: true, result: endpoint }
    }
    const found = await findEndpoint(io, options)

    if (found.ok) {
      endpoint = found.result
      endpointAt = now
    }

    return found
  }

  // A daemon that restarts may come back on another port or with a new
  // token, so a failed call forgets what it found and the next one reads again.
  function judge<T>(answer: Answer<T>): Answer<T> {
    if (!answer.ok && (answer.failure.kind === 'offline' || answer.failure.kind === 'unauthorized')) {
      endpoint = undefined
    }

    return answer
  }

  async function op(
    io: Io,
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Answer> {
    const found = await connect(io)

    return found.ok ? judge(await callOp(io, found.result, name, args, timeoutMs)) : found
  }

  /** `GET` or `POST` on a route that is not an op (the approvals). */
  async function route(io: Io, path: string, body?: unknown): Promise<Answer> {
    const found = await connect(io)

    return found.ok
      ? judge(
          await request(io, found.result, {
            path,
            method: body === undefined ? 'GET' : 'POST',
            timeoutMs: 30_000,
            ...(body === undefined ? {} : { body }),
          }),
        )
      : found
  }

  async function say(io: Io, text: string, tone: Flash['tone'] = 'ok'): Promise<void> {
    const at = await io.now()

    await patch(io, () => ({ flash: { text: clip(oneLine(text, 400), 400), tone, at } }))
  }

  /** Whether the pane is drawn now, by the engine's own record. */
  async function syncPane(io: Io): Promise<boolean> {
    const isUp = (await io.panes()).some(pane => pane.id === PANE && pane.isPlaced)

    if ((await io.core()).isPaneUp !== isUp) await patch(io, () => ({ isPaneUp: isUp }))
    // A pane that is gone is watched no more.
    if (!isUp) unfollow()

    return isUp
  }

  async function loadRoster(io: Io, isForced = false): Promise<Roster | null> {
    const now = await io.now()
    const held = (await io.lists()).roster

    if (!isForced && held !== null && now - rosterAt < ROSTER_MS) return held
    // Forced: the daemon's own board and the fleet summary under it are read anew too, or an agent started seconds
    // ago is missing from both of the copies the daemon holds.
    const answer = await op(io, 'native.board', isForced ? { fresh: true } : {}, 20_000)

    if (!answer.ok) {
      if (held !== null) return held
      const failed: Roster = { at: now, rows: [], total: 0, error: answer.failure.message }

      await io.setLists(lists => ({ ...lists, roster: lists.roster ?? failed }))

      return failed
    }
    rosterAt = now
    const next = rosterOf(answer.result, now)

    await io.setLists(lists => ({ ...lists, roster: next }))

    return next
  }

  async function loadExtras(io: Io, isForced = false): Promise<void> {
    const now = await io.now()

    if (!isForced && now - extrasAt < EXTRAS_MS) return
    extrasAt = now
    const wantsFeatures = options.featurePrefix.trim() !== ''
    // The stalls come path-free and small from native.summary; the decision features filtered by the daemon.
    const [summarized, featured] = await Promise.all([
      op(io, 'native.summary', { stalled: true }, 25_000),
      wantsFeatures ? op(io, 'events.state', featureQuery(options.featurePrefix), 25_000) : undefined,
    ])
    // A daemon from before the stalled list answers without it: read the stalls off fleet.summary as before.
    const stalled =
      summarized.ok && !Array.isArray(part(summarized.result).stalled)
        ? await op(io, 'fleet.summary', {}, 25_000)
        : summarized
    const waiting = (await io.core()).fleet?.waiting ?? []
    const roster = (await io.lists()).roster
    const failure = !stalled.ok ? stalled.failure : featured?.ok === false ? featured.failure : undefined

    await io.setLists(lists => {
      const held = lists.extras
      const { features, total } =
        featured?.ok === true
          ? featuresOf(featured.result, options.featurePrefix)
          : { features: held?.features ?? [], total: held?.featureTotal ?? 0 }
      const next: Extras = {
        at: now,
        stalls: stalled.ok ? stallsOf(stalled.result, waiting, roster) : (held?.stalls ?? []),
        features,
        featureTotal: total,
        ...(failure === undefined ? {} : { error: failure.message }),
      }

      return { ...lists, extras: next }
    })
  }

  async function announce(io: Io, selfId: string): Promise<void> {
    if (options.toasts === 'off') return
    const answer = await op(
      io,
      'native.notifications',
      cursor === undefined ? { limit: 1 } : { since: cursor, limit: 20 },
      8000,
    )

    if (!answer.ok) return
    const result = (answer.result ?? {}) as { cursor?: unknown; items?: unknown }
    const isFirst = cursor === undefined

    if (typeof result.cursor === 'string') cursor = result.cursor
    // The first read only finds where the feed stands: alerts from before
    // this session are not news to it.
    if (isFirst || !Array.isArray(result.items)) return
    const shown: Record<string, unknown>[] = []
    // The band above the prompt already names these, with an Open a click reaches; a toast cannot be clicked.
    const core = await io.core()
    const onBand = new Set(
      bandNeeds({ mode: options.band, fleet: core.fleet, self: core.self, isPaneUp: core.isPaneUp, quiet: core.quiet }).map(
        need => need.key,
      ),
    )

    for (const value of result.items) {
      const item = (value ?? {}) as Record<string, unknown>
      const category = typeof item.category === 'string' ? item.category : ''

      if (item.test === true || (selfId !== '' && item.sessionId === selfId)) continue
      if (options.toasts === 'needs-you' && !LOUD.includes(category)) continue
      if (category === 'needs-you' && onBand.has(keyOf(oneLine(item.host, 120) || 'local', oneLine(item.sessionId, 200)))) continue
      if (oneLine(item.title, 120) !== '') shown.push(item)
    }
    // The roster names each session's window; read only when there is something to say.
    const roster = shown.some(item => oneLine(item.host, 80) !== '') ? await loadRoster(io) : null
    const titles = shown.map(item => {
      const where = alertWhere(item, roster)
      const title = `${oneLine(item.title, 120)}${where === '' ? '' : ` (${where})`}`
      const body = oneLine(item.body, 100)

      return body === '' ? title : `${title}: ${body}`
    })
    const [first] = titles

    if (first === undefined) return
    io.toast(
      titles.length === 1
        ? clip(first, 200)
        : clip(`${titles.length} Drover alerts: ${titles.map(title => clip(title, 60)).join('; ')}`, 300),
    )
  }

  async function read(io: Io): Promise<void> {
    const now = await io.now()
    const answer = await op(io, 'native.summary', {}, 8000)

    refreshedAt = now
    if (!answer.ok) {
      failures += 1
      // The next period tries again, then each retry waits twice as long.
      nextAt = now + Math.min(5 * 60_000, options.pollMs * 2 ** Math.min(failures - 1, 5)) - 1000
      const failed = linkOf(answer.failure, now)
      const held = await io.core()

      // One missed read is not an outage: the fleet stays on screen as it was.
      if (failures < 2 && held.fleet !== null && failed.status === 'offline') return
      if (held.link.status !== failed.status || held.link.detail !== failed.detail) {
        await patch(io, () => ({ link: failed }))
      }

      return
    }
    failures = 0
    nextAt = 0
    const fleet: Fleet = fleetOf(answer.result, now)
    const where = endpoint?.where
    const core = await patch(io, held => ({
      fleet,
      link: { status: 'live', at: now, ...(where === undefined ? {} : { where }) },
      pulse: [...held.pulse, fleet.totals.working].slice(-24),
      flash: held.flash !== null && now - held.flash.at > FLASH_MS ? null : held.flash,
    }))

    await announce(io, core.self.id)
    if (await syncPane(io)) {
      await loadExtras(io)
      if (core.view.tab !== 'needs' || core.view.target !== null) await loadRoster(io)
    }
  }

  /**
   * Reads the fleet summary, and what an open pane shows beyond it. A call
   * made while one runs waits for that one: nobody reads the daemon twice.
   */
  function refresh(io: Io): Promise<void> {
    refreshing ??= read(io).finally(() => {
      refreshing = undefined
    })

    return refreshing
  }

  /** One period of the timer: asks only where somebody could be looking. */
  async function tick(io: Io): Promise<void> {
    const now = await io.now()

    if (now < nextAt) return
    if ((await io.focus()) === 'blurred') return
    const isUp = await syncPane(io)

    if (!isUp && now - activeAt > IDLE_MS) return
    await refresh(io)
  }

  /** The session did something: it is in use, so its numbers should be fresh. */
  async function touch(io: Io): Promise<void> {
    const now = await io.now()

    activeAt = now
    if (now - refreshedAt > options.pollMs && now >= nextAt) await refresh(io)
  }

  /** What the session said last (`sessions.lastReply`), from the host that runs it. */
  async function readLast(io: Io, target: Target): Promise<Answer> {
    let host = target.host

    if (target.source === 'manager') host = (await loadRoster(io))?.managerHost ?? 'local'

    return op(
      io,
      'sessions.lastReply',
      {
        id: target.id,
        ...hostArg(host),
        ...(target.id.startsWith('grok:') ? { seenBy: 'owner' } : {}),
      },
      25_000,
    )
  }

  async function loadPeek(io: Io, target: Target, need?: Need): Promise<void> {
    const at = await io.now()
    // An answer for a row the person has left is dropped, not drawn.
    const land = (peek: Core['peek']): Promise<Core> =>
      patch(io, core => (core.view.target?.key === target.key ? { peek } : {}))

    if (target.source === 'feature') {
      await land({ key: target.key, status: 'ready', at })

      return
    }
    if (need?.approval !== undefined) {
      const answer = await route(io, `api/approvals?id=${encodeURIComponent(need.approval.id)}`)
      const whole: Approval | undefined = answer.ok ? approvalIn({ result: answer.result }) : undefined

      await land(
        whole === undefined
          ? {
              key: target.key,
              status: 'error',
              at,
              error: answer.ok ? 'The request is gone: answered, withdrawn or expired.' : answer.failure.message,
            }
          : { key: target.key, status: 'ready', at, approval: whole },
      )

      return
    }
    const answer = await readLast(io, target)

    if (!answer.ok) {
      await land({ key: target.key, status: 'error', at, error: answer.failure.message })

      return
    }
    const reply = (answer.result ?? {}) as { text?: unknown; line?: unknown; ts?: unknown }
    const text = clean(reply.text ?? reply.line, 4000).trim()
    const ts = oneLine(reply.ts, 40)

    await land({
      key: target.key,
      status: 'ready',
      at,
      ...(text === '' ? {} : { text }),
      ...(ts === '' ? {} : { ts }),
    })
  }

  /**
   * Tells the daemon which session the owner opened, so the other surfaces can offer it (contract 6). Best effort: a
   * daemon that does not know the op, or does not answer, costs nothing and is not asked again until it answers.
   */
  async function announceFocus(io: Io, target: Target): Promise<void> {
    if (!hasFocusOp || target.source === 'feature' || target.source === 'manager') return
    const answer = await op(io, 'focus.set', {
      id: target.id,
      host: target.host,
      source: 'deck',
      name: target.title ?? target.name,
    })

    if (!answer.ok && answer.failure.kind !== 'offline' && answer.failure.kind !== 'unauthorized') hasFocusOp = false
  }

  /** Shows one row in the detail view and reads the last thing it said. */
  async function open(io: Io, target: Target, need?: Need): Promise<void> {
    const at = await io.now()

    const isSame = (await io.core()).view.target?.key === target.key

    void announceFocus(io, target).catch(() => undefined)
    // Another row is not followed, and its messages are not drawn under this one.
    if (!isSame) unfollow()
    // A new view starts clean: the note about the last action goes with it. The same row read again (reload)
    // keeps what was sent to it.
    await patch(io, core => ({
      view: { ...core.view, target },
      peek: { key: target.key, status: 'loading', at },
      echoes: isSame ? core.echoes : [],
      live: isSame ? core.live : null,
      flash: null,
    }))
    await loadPeek(io, target, need)
    // The roster holds the row's tmux window and folder, which a jump needs.
    if (target.source !== 'feature') await loadRoster(io)
  }

  const back = (io: Io): Promise<Core> => {
    unfollow()

    return patch(io, core => ({ view: { ...core.view, target: null }, peek: null, echoes: [], live: null }))
  }

  async function setTab(io: Io, tab: Tab): Promise<void> {
    unfollow()
    await patch(io, core => ({
      view: { ...core.view, tab, target: null, filter: '', isUnfolded: false },
      peek: null,
      echoes: [],
      live: null,
      flash: null,
    }))
    if (tab === 'needs') await loadExtras(io)
    else await loadRoster(io)
  }

  type Looked = { text: string; ts: string; working: boolean | undefined; isWaited: boolean }

  /**
   * One look at the session: `sessions.waitReply`, which holds for up to a few seconds and says at once whether it
   * works and what it said since `since`; a daemon that does not know the op is read with `sessions.lastReply`.
   */
  async function look(io: Io, target: Target, since: string): Promise<Answer<Looked>> {
    const reading = (value: unknown, working: boolean | undefined, isWaited: boolean): Looked => {
      const reply = part(value)

      return { text: clean(reply.text ?? reply.line, 4000).trim(), ts: oneLine(reply.ts, 40), working, isWaited }
    }

    if (hasWaitOp && target.source !== 'manager' && !target.id.startsWith('grok:')) {
      const waited = await op(
        io,
        'sessions.waitReply',
        { id: target.id, ...hostArg(target.host), since, timeoutSec: FOLLOW_WAIT_S },
        (FOLLOW_WAIT_S + 30) * 1000,
      )

      if (waited.ok) {
        const held = part(waited.result)

        return {
          ok: true,
          result: reading(held.reply, held.done === true ? false : typeof held.working === 'boolean' ? held.working : undefined, true),
        }
      }
      if (!/unknown op/i.test(waited.failure.message)) return waited
      hasWaitOp = false
    }
    const last = await readLast(io, target)

    return last.ok ? { ok: true, result: reading(last.result, undefined, false) } : last
  }

  /**
   * Follows the opened session after a message went to it, until the pane closes, shows another row, or nothing has
   * happened for ten minutes: each look shows a reply that landed, and whether the session works on it.
   */
  async function follow(io: Io, target: Target, sentAt: number): Promise<void> {
    unfollow()
    const self = adopted ?? io
    const held = (await io.core()).peek
    // A reply is new when it is newer than the one the pane showed (else than the send).
    let since =
      held?.key === target.key && held.ts !== undefined && !Number.isNaN(Date.parse(held.ts))
        ? held.ts
        : new Date(sentAt).toISOString()
    const baseline = Date.parse(since)
    const mine: { key: string; cancel?: () => void } = { key: target.key }
    let hasReplied = false
    let changedAt = sentAt
    let failures = 0

    unfollow()
    watch = mine
    const isMine = (): boolean => watch === mine
    const live = (state: 'waiting' | 'working' | 'quiet' | 'idle', at: number, note?: string): Promise<Core> =>
      patch(self, core =>
        core.view.target?.key === target.key
          ? { live: { key: target.key, state, at, ...(note === undefined ? {} : { note }) } }
          : {},
      )
    const later = (ms: number): void => {
      if (isMine()) mine.cancel = self.after(Math.max(ms, FOLLOW_GAP_MS), run)
    }
    const stop = (): void => {
      if (isMine()) watch = undefined
    }

    async function step(): Promise<void> {
      if (!isMine()) return
      const core = await self.core()

      // The pane closed, or shows another row: nothing to follow.
      if (core.view.target?.key !== target.key || !(await syncPane(self))) return stop()
      const looked = await look(self, target, since)

      if (!isMine()) return
      const now = await self.now()

      if (!looked.ok) {
        failures += 1
        if (failures >= FOLLOW_FAILURES) {
          stop()
          await live('quiet', now, 'The daemon stopped answering, so the pane stopped following. Reload reads it again.')

          return
        }

        return later(Math.min(30_000, FOLLOW_POLL_MS * 2 ** (failures - 1)))
      }
      failures = 0
      const { text, ts, working, isWaited } = looked.result
      const shown = (await self.core()).peek
      const isChanged = text !== '' && (shown?.key !== target.key || shown.text !== text || shown.ts !== (ts === '' ? undefined : ts))
      const repliedAt = Date.parse(ts)

      if (isChanged) {
        await patch(self, now0 =>
          now0.view.target?.key === target.key
            ? { peek: { key: target.key, status: 'ready', at: now, text, ...(ts === '' ? {} : { ts }) } }
            : {},
        )
        changedAt = now
      }
      if (!Number.isNaN(repliedAt)) {
        if (repliedAt > baseline) hasReplied = true
        if (repliedAt > Date.parse(since)) since = ts
      }
      if (working === true) changedAt = now
      const state = working === true ? 'working' : hasReplied ? 'idle' : working === false && now - sentAt >= FOLLOW_QUIET_MS ? 'quiet' : 'waiting'

      if (state !== 'working' && now - changedAt > FOLLOW_IDLE_MS) {
        stop()
        await live('idle', now, 'Stopped following after ten quiet minutes. Reload reads it again.')

        return
      }
      await live(state, now)
      later(isWaited ? FOLLOW_GAP_MS : FOLLOW_POLL_MS)
    }
    function run(): void {
      void step().catch(() => later(FOLLOW_POLL_MS * 2))
    }

    later(FOLLOW_FIRST_MS)
  }

  /**
   * Delivers a message to a session, a Grok bot or the manager, as if typed. The pane's flash says what it came to;
   * `withHost` names the target's host in those words (the /tell answer).
   */
  async function send(io: Io, target: Target, text: string, { withHost = false } = {}): Promise<Sent> {
    const message = text.trim()

    if (message === '') {
      return { ok: false, text: 'Nothing to send.', tone: 'error', answer: { ok: false, failure: { kind: 'error', message: 'Nothing to send.' } } }
    }
    const isManager = target.source === 'manager' || target.id === 'manager'
    let host = target.host
    // Said under the reply at once, while the daemon is still delivering it: only where the row is open to see it.
    const isOpen = (await io.core()).view.target?.key === target.key
    const sentAt = await io.now()
    const id = (echoed += 1)
    const echo = (change: Partial<Echo>): Promise<Core> =>
      patch(io, core => ({ echoes: core.echoes.map(held => (held.id === id ? { ...held, ...change } : held)) }))

    if (isOpen) {
      await patch(io, core => ({
        echoes: [
          ...core.echoes.filter(held => held.key === target.key && held.status !== 'failed'),
          { id, key: target.key, text: message, at: sentAt, status: 'sending' as const },
        ].slice(-5),
      }))
    }
    if (isManager) host = (await loadRoster(io))?.managerHost ?? 'local'
    // One send (agents.send): the daemon picks the agent's inbox or its terminal, and types a slash command. The
    // manager keeps sessions.message (it answers with wait:false), and so does a daemon that has no agents.* yet.
    let answer: Answer = { ok: false, failure: { kind: 'error', message: 'unknown op agents.send' } }

    if (!isManager && hasAgentsOp) {
      answer = await op(io, 'agents.send', { id: target.id, text: message, actor: 'owner', ...hostArg(host) }, 60_000)
      if (!answer.ok && /unknown op agents\./i.test(answer.failure.message)) hasAgentsOp = false
    }
    if (isManager || !hasAgentsOp) {
      answer = await op(
        io,
        'sessions.message',
        {
          id: target.id,
          text: message,
          actor: 'owner',
          ...hostArg(host),
          ...(isManager ? { wait: false } : {}),
        },
        60_000,
      )
    }

    const outcome = sendOutcome(target, answer, { withHost })
    const sent: Sent = { ...outcome, answer }
    // A dialog on its screen, whether it refused the message or the message waits behind it: show that dialog, with
    // its key buttons, where the pane can. The fleet read brings its waiting row (keys, options, the screen hash); the
    // row opens if it was not open.
    const showDialog = async (): Promise<void> => {
      await refresh(io)
      const core = await io.core()

      if ((await syncPane(io)) && core.view.target?.key !== target.key) {
        await open(io, target, core.fleet?.waiting.find(need => need.key === target.key))
        await say(io, outcome.text, outcome.tone)
      }
    }

    if (!outcome.ok) {
      // A message that waits in a mailbox is not lost, and not delivered: the pane says which. The words typed stay
      // in the field either way, to send again.
      await echo({ status: answer.ok ? 'queued' : 'failed', detail: outcome.text })
      await say(io, outcome.text, outcome.tone)
      if (!answer.ok && answer.failure.refusal?.blocked === true) await showDialog()

      return sent
    }
    const at = await io.now()
    const isQueued = answer.ok && part(answer.result).queuedBehindTurn === true

    await echo({
      status: 'sent',
      ...(outcome.tone !== 'ok' ? { detail: outcome.text } : isQueued ? { detail: 'queued behind its running turn' } : {}),
    })
    // A new draft number draws the reply field anew, and so empty.
    await patch(io, core => ({
      flash: { text: outcome.text, tone: outcome.tone, at },
      view: { ...core.view, draft: core.view.draft + 1 },
      ...(isOpen ? { live: { key: target.key, state: 'waiting' as const, at } } : {}),
    }))
    if (answer.ok && part(answer.result).blocked === true) await showDialog()
    // The answer comes later: follow the session while the pane shows this row (a /tell from the prompt opens
    // nothing, and a look nobody sees is wasted).
    if (isOpen) await follow(io, target, sentAt)

    return sent
  }

  /** Presses one key on the dialog a session shows, for the screen it showed. */
  async function answer(io: Io, need: Need, key: string): Promise<void> {
    const pressed = await op(
      io,
      'sessions.answer',
      {
        id: need.id,
        key,
        actor: 'owner',
        ...hostArg(need.host),
        ...(need.hash === undefined ? {} : { expect: need.hash }),
      },
      30_000,
    )

    await (pressed.ok
      ? say(io, `Answered ${need.name} with ${key}.`)
      : say(
          io,
          `${need.name} was not answered: ${pressed.failure.message}`,
          pressed.failure.kind === 'refused' ? 'warn' : 'error',
        ))
    await refresh(io)
  }

  /**
   * Answers a request a session's hook holds, by its id: a decision for an approval, an answer for a question
   * (`agents.answer`, `sessions.answer` on a daemon from before it). The dialog closes by itself; a refusal (answered
   * in the pane, gone, held by the owner's delegate) is said, and the board is read again.
   */
  async function answerRequest(
    io: Io,
    who: { id: string; host: string; name: string },
    request: SessionRequest,
    choice: { decision: 'allow' | 'deny'; message?: string } | { answers: Record<string, string> },
  ): Promise<void> {
    const args = { id: who.id, request: request.id, ...choice, actor: 'owner', ...hostArg(who.host) }
    let answered = await op(io, 'agents.answer', args, 30_000)

    if (!answered.ok && /unknown op agents\./i.test(answered.failure.message)) answered = await op(io, 'sessions.answer', args, 30_000)
    const said =
      'decision' in choice
        ? choice.decision === 'allow'
          ? `Allowed ${request.tool ?? 'it'} for ${who.name}.`
          : request.kind === 'question' ? `Dismissed ${who.name}'s question.` : `Denied ${request.tool ?? 'it'} for ${who.name}.`
        : `Answered ${who.name}: ${Object.values(choice.answers).join(', ')}.`

    await (answered.ok
      ? say(io, said)
      : say(
          io,
          `${who.name} was not answered: ${answered.failure.message}`,
          answered.failure.kind === 'refused' ? 'warn' : 'error',
        ))
    await refresh(io)
    await loadRoster(io, true)
  }

  /** Answers a Grok bot's approval request by its id. */
  async function approve(io: Io, approval: Approval, choice: number): Promise<void> {
    const answered = await route(io, 'api/approvals/answer', {
      id: approval.id,
      choice,
      via: 'claude-code',
    })

    await back(io)
    if (!answered.ok) {
      await say(io, `Not answered: ${answered.failure.message}`, 'error')
    } else {
      const result = (answered.result ?? {}) as {
        decision?: { label?: unknown }
        outcome?: { ok?: unknown; error?: unknown }
      }
      const outcome = result.outcome
      const note =
        outcome === undefined
          ? ''
          : outcome.ok === true
            ? ' It was posted.'
            : outcome.ok === false
              ? ` It was not posted: ${oneLine(outcome.error, 120)}`
              : ' It may have gone out: check the channel.'

      await say(
        io,
        `Answered ${approval.bot}: ${oneLine(result.decision?.label, 80)}.${note}`,
        outcome !== undefined && outcome.ok !== true ? 'warn' : 'ok',
      )
    }
    await refresh(io)
  }

  /** Shows the session's tmux window: here by a switch, elsewhere over ssh. */
  async function jump(io: Io, target: Target): Promise<void> {
    const argv = jumpArgv(target)

    if (argv === undefined || !(await io.core()).self.isInTmux) {
      await say(io, 'Jump needs this session in tmux and the other in a tmux window.', 'warn')

      return
    }
    void announceFocus(io, target).catch(() => undefined)
    try {
      const ran = await io.run(argv)

      await (ran.exitCode === 0
        ? say(io, `Jumped to ${target.name}.`)
        : say(io, `tmux said: ${oneLine(ran.stderr, 160) || `exit ${ran.exitCode}`}`, 'error'))
    } catch {
      await say(io, 'tmux could not be run.', 'error')
    }
  }

  async function toPrompt(io: Io, target: Target): Promise<void> {
    const filled = await io.fill(mention(target))

    await (filled.isFilled
      ? say(io, `Named ${target.name} in the prompt. Type your question there.`)
      : say(io, 'The prompt box did not take it.', 'warn'))
  }

  async function copy(io: Io, target: Target, surface: RenderSurface): Promise<void> {
    const line = target.source === 'feature' ? target.id : attachLine(target)

    if (line === undefined) {
      await say(io, 'There is no tmux window to attach to.', 'warn')

      return
    }
    const copied = await io.copy(line, surface)

    await (copied.isCopied ? say(io, `Copied: ${line}`) : say(io, 'The clipboard did not take it.', 'warn'))
  }

  /** Starts a Claude agent in a tmux window, on Drover's default profile. */
  async function launch(io: Io, host: string, prompt: string): Promise<string> {
    const { cwd } = (await io.core()).self
    const isHere = host === '' || host === 'local'
    const started = await op(
      io,
      'launch.start',
      {
        engine: 'claude',
        mode: 'tmux',
        prompt,
        actor: 'owner',
        ...(isHere ? (cwd === '' ? {} : { cwd }) : { host }),
      },
      150_000,
    )

    if (!started.ok) return `Not launched: ${started.failure.message}`
    const result = (started.result ?? {}) as { target?: unknown; name?: unknown; gate?: unknown; placement?: unknown }
    // The daemon says where the agent went when that is not where it was asked for: its load gate moves a launch
    // off a busy machine (`gate.movedTo`), and `@auto` is placed by Drover (`placement.host`).
    const moved = oneLine(part(result.gate).movedTo, 80)
    const placed = oneLine(part(result.placement).host, 80)
    const where = moved || placed || (isHere ? 'this machine' : host)
    const window = oneLine(result.target, 80)

    return `Launched ${oneLine(result.name, 80) || 'an agent'} on ${where}${window === '' ? '' : ` (tmux ${window})`}.${
      moved === '' ? '' : ' Drover moved it there: this machine is busy.'
    }`
  }

  return {
    options,
    op,
    say,
    refresh,
    tick,
    touch,
    syncPane,
    loadRoster,
    loadExtras: (io: Io) => loadExtras(io, true),
    open,
    back,
    setTab,
    setFilter: (io: Io, filter: string) =>
      patch(io, core => (core.view.filter === filter ? {} : { view: { ...core.view, filter } })),
    toggleFold: (io: Io) =>
      patch(io, core => ({ view: { ...core.view, isUnfolded: !core.view.isUnfolded } })),
    send,
    answer,
    answerRequest,
    approve,
    jump,
    toPrompt,
    copy,
    launch,
    adopt: (io: Io) => {
      adopted = io
    },
    unfollow,
    closePane: async (io: Io) => {
      unfollow()
      await io.close()
    },
    hideBand: (io: Io) => patch(io, core => ({ quiet: core.fleet === null ? '' : signature(bandRows(core.fleet, core.self)) })),
  }
}
