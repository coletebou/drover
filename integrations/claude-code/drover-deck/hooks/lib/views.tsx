// What the mod draws: the pane (board and detail), the band above the prompt
// and the meter beside it. Each function takes plain values and the surface's
// element table and returns a tree; none reads or writes anything itself.
//
// Colour is for state alone, as in Drover's own UI: amber waits on you, blue
// works, green is fine, red failed. Theme keys carry it, so it follows the
// person's theme; the wordmark alone is Drover's amber.

import type { Elements, RenderElement, RenderSurface } from 'claude-code'

import type {
  Approval,
  Echo,
  Extras,
  Flash,
  Fleet,
  Link,
  Live,
  Need,
  Peek,
  Roster,
  Self,
  Session,
  SessionRequest,
  Tab,
  Target,
  View,
} from '../../types'
import type { Deck } from './deck'
import type { Io } from './io'
import {
  ago,
  agoAt,
  attachLine,
  bandRows,
  byAttention,
  clip,
  engineLabel,
  headline,
  jumpArgv,
  needCount,
  placeOf,
  signature,
  spark,
  statusLabel,
  targetOfNeed,
  titleOf,
  targetOfSession,
} from './model'

type Kit = Pick<
  Elements['terminal'],
  'Box' | 'Text' | 'Button' | 'Input' | 'Link' | 'Markdown'
>

const AMBER = '#df8b25'
const RULE = '─'

const MARK = { wait: '◆', work: '●', idle: '○', stall: '◇', feature: '◈', bad: '✕' } as const

const KIND: Readonly<Record<string, string>> = {
  decision: 'needs a decision',
  question: 'asks you',
  'owner-ask': 'asked you',
  'unsent-input': 'unsent input',
  unfinished: 'unfinished',
  feature: 'decision',
}

/** An element key: letters, digits, `_` and `-`, whatever the id held. */
const keyFor = (prefix: string, id: string): string =>
  `${prefix}-${id.replace(/[^A-Za-z0-9_-]/g, '_')}`.slice(0, 120)

const dots = (parts: readonly (string | undefined | false)[]): string =>
  parts.filter(part => typeof part === 'string' && part !== '').join(' · ')

export type PaneModel = {
  io: Io
  deck: Deck
  kit: Kit
  surface: RenderSurface
  columns: number
  placement: string
  link: Link
  fleet: Fleet | null
  extras: Extras | null
  roster: Roster | null
  view: View
  peek: Peek | null
  echoes: Echo[]
  live: Live | null
  flash: Flash | null
  pulse: readonly number[]
  self: Self
}

const others = (fleet: Fleet, self: Self): Need[] =>
  fleet.waiting.filter(need => need.id !== self.id)

function header(m: PaneModel): RenderElement {
  const { Box, Text } = m.kit
  const { fleet, link } = m
  const count = fleet === null ? 0 : (fleet.attention?.count ?? fleet.totals.waiting)
  const isWaiting = fleet !== null && count > 0
  const up = fleet?.hosts.filter(host => host.up).length ?? 0
  const status =
    fleet === null
      ? link.status === 'starting'
        ? 'connecting'
        : link.status
      : dots([
          `${up}/${fleet.hosts.length} hosts`,
          `manager ${fleet.manager.up ? 'up' : 'down'}`,
          link.status === 'live' ? link.where : `${link.status}, last read ${ago(fleet.generatedAt, link.at) || 'earlier'}`,
        ])

  return (
    <Box flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between">
        <Box flexDirection="row" gap={2}>
          <Text bold color={AMBER}>
            ▌DROVER
          </Text>
          {fleet !== null && (
            <Text bold={isWaiting} dimColor={!isWaiting} {...(isWaiting ? { color: 'warning' } : {})}>
              {`${MARK.wait} ${count}`}
            </Text>
          )}
          {fleet !== null && <Text color="suggestion">{`${MARK.work} ${fleet.totals.working}`}</Text>}
          {fleet !== null && <Text dimColor>{`${MARK.idle} ${fleet.totals.idle}`}</Text>}
        </Box>
        <Text color="suggestion" dimColor>
          {spark(m.pulse)}
        </Text>
      </Box>
      <Text dimColor wrap="truncate-end">
        {status}
      </Text>
    </Box>
  )
}

function flashRow(m: PaneModel, flash: Flash): RenderElement {
  const { Text } = m.kit
  const color = flash.tone === 'ok' ? 'success' : flash.tone === 'warn' ? 'warning' : 'error'

  return (
    <Text color={color} wrap="wrap" maxLines={3}>
      {flash.text}
    </Text>
  )
}

function rule(m: PaneModel): RenderElement {
  const { Text } = m.kit

  return (
    <Text dimColor wrap="truncate-end">
      {RULE.repeat(Math.max(8, Math.min(m.columns, 200)))}
    </Text>
  )
}

function section(m: PaneModel, title: string, count: number): RenderElement {
  const { Box, Text } = m.kit

  return (
    <Box flexDirection="row" gap={1} marginTop={1}>
      <Text bold dimColor>
        {title.toUpperCase()}
      </Text>
      <Text dimColor>{count}</Text>
    </Box>
  )
}

const TABS: readonly { id: Tab; label: string; hotkey: string }[] = [
  { id: 'needs', label: 'Needs you', hotkey: '1' },
  { id: 'working', label: 'Working', hotkey: '2' },
  { id: 'fleet', label: 'Fleet', hotkey: '3' },
]

function tabs(m: PaneModel, fleet: Fleet): RenderElement {
  const { Box, Button, Text } = m.kit
  const counts: Record<Tab, number> = {
    needs: needCount(fleet, m.self) + (fleet.attention === undefined ? (m.extras?.stalls.length ?? 0) : 0) + (m.extras?.featureTotal ?? 0),
    working: fleet.totals.working,
    fleet: fleet.totals.waiting + fleet.totals.working + fleet.totals.idle,
  }

  return (
    <Box flexDirection="row" gap={2} flexWrap="wrap">
      {TABS.map(tab => {
        const isActive = m.view.tab === tab.id

        return (
          <Button
            key={`tab-${tab.id}`}
            plain
            hotkey={tab.hotkey}
            onPress={() => m.deck.setTab(m.io, tab.id)}
          >
            <Text bold={isActive} dimColor={!isActive} {...(isActive ? { color: AMBER } : {})}>
              {tab.label}
            </Text>{' '}
            <Text dimColor>{counts[tab.id]}</Text>
          </Button>
        )
      })}
    </Box>
  )
}

function needRow(m: PaneModel, need: Need, now: number): RenderElement {
  const { Box, Button, Text } = m.kit
  const mark = need.source === 'waiting' ? MARK.wait : need.source === 'stall' ? MARK.stall : MARK.feature
  const meta = dots([
    need.source === 'feature' ? need.repo : engineLabel(need.engine),
    need.source === 'feature' ? undefined : placeOf(need),
    KIND[need.kind] ?? need.kind,
    ago(need.since, now),
  ])

  return (
    <Box flexDirection="column">
      <Button key={keyFor('row', need.key)} plain onPress={() => m.deck.open(m.io, targetOfNeed(need), need)}>
        <Text color="warning" dimColor={need.source !== 'waiting'}>
          {mark}
        </Text>{' '}
        <Text bold>{clip(titleOf(need), Math.max(12, m.columns - 4))}</Text>
      </Button>
      <Box flexDirection="column" paddingLeft={2}>
        <Text dimColor wrap="truncate-end">
          {meta}
        </Text>
        {need.headline !== '' && need.source !== 'feature' && (
          <Text wrap="wrap" maxLines={2}>
            {need.headline}
          </Text>
        )}
      </Box>
    </Box>
  )
}

function fold(m: PaneModel, hidden: number): RenderElement | false {
  const { Button } = m.kit

  if (hidden <= 0 && !m.view.isUnfolded) return false

  return (
    <Button
      key="fold"
      plain
      hotkey="m"
      label={m.view.isUnfolded ? 'show fewer' : `show ${hidden} more`}
      onPress={() => m.deck.toggleFold(m.io)}
    />
  )
}

function needsTab(m: PaneModel, fleet: Fleet): RenderElement {
  const { Box, Text } = m.kit
  const waiting = byAttention(others(fleet, m.self), fleet)
  const stalls = byAttention(m.extras?.stalls ?? [], fleet)
  const features = m.extras?.features ?? []
  const total = m.extras?.featureTotal ?? 0
  const room = m.view.isUnfolded ? 40 : 5
  const hidden = Math.max(0, stalls.length - room) + Math.max(0, features.length - room)
  const isClear = waiting.length === 0 && stalls.length === 0 && features.length === 0

  return (
    <Box flexDirection="column">
      {isClear && (
        <Box marginTop={1}>
          <Text color="success">{m.extras === null ? 'No session is waiting on you.' : 'Nothing needs you.'}</Text>
        </Box>
      )}
      {waiting.length > 0 && section(m, 'Waiting on you', waiting.length)}
      {waiting.map(need => needRow(m, need, fleet.at))}
      {stalls.length > 0 && section(m, 'Stalled', stalls.length)}
      {stalls.slice(0, room).map(need => needRow(m, need, fleet.at))}
      {features.length > 0 && section(m, 'Decisions', total)}
      {features.slice(0, room).map(need => needRow(m, need, fleet.at))}
      {fold(m, hidden)}
      {m.extras === null && <Text dimColor>Reading stalls and decisions…</Text>}
      {m.extras?.error !== undefined && (
        <Text dimColor wrap="truncate-end">
          {`Partly read: ${m.extras.error}`}
        </Text>
      )}
    </Box>
  )
}

/** The last part of a folder's path, which is what tells two sessions apart. */
const folder = (cwd: string | undefined): string | undefined =>
  cwd === undefined ? undefined : cwd.replace(/\/+$/, '').split('/').pop()

function workingTab(m: PaneModel, fleet: Fleet): RenderElement {
  const { Box, Button, Text } = m.kit
  const room = m.view.isUnfolded ? 60 : 12
  // The summary names who works; the roster knows where, and since when.
  const known = new Map((m.roster?.rows ?? []).map(row => [row.key, row]))

  return (
    <Box flexDirection="column">
      {fleet.working.length === 0 && (
        <Box marginTop={1}>
          <Text dimColor>No agent is working right now.</Text>
        </Box>
      )}
      {fleet.working.length > 0 && section(m, 'Working', fleet.totals.working)}
      {fleet.working.slice(0, room).map(worker => {
        const row = known.get(worker.key)

        return (
          <Box flexDirection="column">
            <Button
              key={keyFor('row', worker.key)}
              plain
              onPress={() => m.deck.open(m.io, targetOfSession(row ?? worker))}
            >
              <Text color="suggestion">{MARK.work}</Text>{' '}
              <Text bold>{clip(titleOf(worker), Math.max(12, m.columns - 4))}</Text>
              {worker.id === m.self.id ? <Text dimColor> (this session)</Text> : ''}
            </Button>
            <Box flexDirection="column" paddingLeft={2}>
              <Text dimColor wrap="truncate-end">
                {dots([
                  engineLabel(worker.engine),
                  placeOf(worker),
                  worker.statusStale === true && 'maybe stale',
                  row?.tmux === undefined ? undefined : `tmux ${row.tmux}`,
                  folder(row?.cwd),
                  ago(row?.since, fleet.at),
                ])}
              </Text>
            </Box>
          </Box>
        )
      })}
      {fold(m, fleet.working.length - room)}
    </Box>
  )
}

const LANE_ORDER: Readonly<Record<Session['lane'], number>> = { wait: 0, work: 1, idle: 2 }

function fleetTab(m: PaneModel, fleet: Fleet): RenderElement {
  const { Box, Button, Input, Text } = m.kit
  const wanted = m.view.filter.trim().toLowerCase()
  const rows = (m.roster?.rows ?? [])
    .filter(
      row =>
        wanted === '' ||
        `${row.name} ${row.title ?? ''} ${row.folder ?? ''} ${row.host} ${row.engine} ${engineLabel(row.engine)} ${statusLabel(row)}`.toLowerCase().includes(wanted),
    )
    .sort(
      (a, b) =>
        LANE_ORDER[a.lane] - LANE_ORDER[b.lane] || (b.since ?? '').localeCompare(a.since ?? ''),
    )
  const room = m.view.isUnfolded ? 200 : 14

  return (
    <Box flexDirection="column">
      {section(m, 'Hosts', fleet.hosts.length)}
      {fleet.hosts.map(host => (
        <Box flexDirection="row" gap={1}>
          <Text color={host.up ? 'success' : 'error'}>{host.up ? MARK.work : MARK.bad}</Text>
          <Text bold>{clip(host.name, 24)}</Text>
          <Text dimColor wrap="truncate-end">
            {dots([
              host.up ? undefined : 'unreachable',
              host.waiting > 0 && `${host.waiting} waiting`,
              `${host.working} working`,
              `${host.idle} idle`,
              host.stale === true && 'stale',
            ])}
          </Text>
        </Box>
      ))}
      {section(m, 'Sessions', rows.length)}
      <Input
        key="filter"
        placeholder="filter by name, host, engine or status"
        submitLabel="filter"
        onInput={text => {
          void m.deck.setFilter(m.io, text)
        }}
        onSubmit={text => {
          void m.deck.setFilter(m.io, text)
        }}
      />
      {m.roster === null && <Text dimColor>Reading every session…</Text>}
      {m.roster !== null && m.roster.total > m.roster.rows.length && (
        <Text dimColor wrap="wrap">
          {`Showing ${m.roster.rows.length} of ${m.roster.total} sessions: the daemon lists more than the pane holds. Filter to find the rest.`}
        </Text>
      )}
      {m.roster?.error !== undefined && (
        <Text color="error" wrap="wrap" maxLines={2}>
          {m.roster.error}
        </Text>
      )}
      {rows.slice(0, room).map(row => (
        <Button key={keyFor('row', row.key)} plain onPress={() => m.deck.open(m.io, targetOfSession(row))}>
          <Text
            {...(row.lane === 'wait' ? { color: 'warning' } : row.lane === 'work' ? { color: 'suggestion' } : { dimColor: true })}
          >
            {MARK[row.lane]}
          </Text>{' '}
          <Text bold={row.lane !== 'idle'}>{clip(titleOf(row), 28)}</Text>{' '}
          <Text dimColor>
            {dots([
              placeOf(row),
              engineLabel(row.engine),
              statusLabel(row),
              ago(row.since, fleet.at),
              row.id === m.self.id && 'this session',
            ])}
          </Text>
        </Button>
      ))}
      {fold(m, rows.length - room)}
    </Box>
  )
}

function footer(m: PaneModel): RenderElement {
  const { Box, Button } = m.kit

  return (
    <Box flexDirection="row" gap={2} marginTop={1} flexWrap="wrap">
      <Button key="refresh" plain hotkey="r" label="refresh" onPress={() => refreshAll(m)} />
      <Button
        key="manager"
        plain
        hotkey="g"
        label="manager"
        onPress={() =>
          m.deck.open(m.io, {
            key: 'manager|manager',
            id: 'manager',
            name: 'the fleet manager',
            host: m.roster?.managerHost ?? 'local',
            engine: 'openclaw',
            source: 'manager',
          })
        }
      />
      <Button key="close" plain hotkey="q" label="close" role="dismiss" onPress={() => m.deck.closePane(m.io)} />
    </Box>
  )
}

async function refreshAll(m: PaneModel): Promise<void> {
  await m.deck.refresh(m.io)
  await m.deck.loadExtras(m.io)
  if (m.view.tab === 'fleet') await m.deck.loadRoster(m.io, true)
}

const HOTKEY = /^[1-9yn]$/

function keyLabel(key: string, need: Need): string {
  const option = need.options?.find(choice => String(choice.n) === key)

  if (option !== undefined) return clip(option.label, 48)
  if (key === 'Enter') return 'Enter: take the highlighted one'
  if (key === 'Escape') return 'Esc: deny'
  if (key === 'y') return 'yes'
  if (key === 'n') return 'no'

  return key
}

function dialog(m: PaneModel, need: Need): RenderElement | false {
  const { Box, Button, Text } = m.kit
  const keys = need.keys ?? need.options?.map(choice => String(choice.n)) ?? []

  if (need.answer !== 'keys' && keys.length === 0) return false

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="warning">
        It is asking
      </Text>
      <Text wrap="wrap">{need.question ?? need.headline}</Text>
      {(need.options ?? []).map(choice => (
        <Text dimColor={choice.selected !== true} wrap="wrap">
          {`${choice.selected === true ? '›' : ' '} ${choice.n}. ${choice.label}`}
        </Text>
      ))}
      <Box flexDirection="row" gap={1} flexWrap="wrap" marginTop={1}>
        {keys.map(key => (
          <Button
            key={keyFor('key', key)}
            label={keyLabel(key, need)}
            {...(HOTKEY.test(key) ? { hotkey: key } : {})}
            onPress={() => m.deck.answer(m.io, need, key)}
          />
        ))}
      </Box>
    </Box>
  )
}

/** Lines of a request's detail shown in the pane; the rest is in the session. */
const DETAIL_LINES = 15

/**
 * A request a session's hook holds: an approval's summary and detail with Allow (y) and Deny (n), or a question with
 * one button per option and its description, answered by the request's id (never with keys beside it). A question
 * whose options did not come here (the summary's one line) falls back to the keys its row lists, which press this
 * request's own card on the daemon.
 */
function sessionRequest(m: PaneModel, who: { id: string; host: string; name: string }, need: Need | undefined, request: SessionRequest): RenderElement {
  const { Box, Button, Text } = m.kit
  const lines = request.detail?.split('\n') ?? []
  const question = request.questions[0]
  const isOne = request.questions.length === 1 && question !== undefined && !question.multiSelect && question.options.length > 0
  const fallback = request.kind === 'question' && !isOne && need !== undefined ? dialog(m, need) : false

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="warning">
        {request.kind === 'question' ? 'It asks you' : `It asks to ${(request.title ?? `use ${request.tool ?? 'a tool'}`).replace(/^./, c => c.toLowerCase())}`}
      </Text>
      <Text wrap="wrap">{request.kind === 'question' ? (question?.question ?? request.summary) : request.summary}</Text>
      {request.kind === 'approval' && lines.length > 0 && request.detail !== request.summary && (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor wrap="wrap">
            {lines.slice(0, DETAIL_LINES).join('\n')}
          </Text>
          {lines.length > DETAIL_LINES && <Text dimColor>{`… ${lines.length - DETAIL_LINES} more lines: jump to it to read them all`}</Text>}
        </Box>
      )}
      {request.kind === 'approval' ? (
        <Box flexDirection="row" gap={1} flexWrap="wrap" marginTop={1}>
          <Button key={keyFor('req', 'allow')} label="Allow" hotkey="y" onPress={() => m.deck.answerRequest(m.io, who, request, { decision: 'allow' })} />
          <Button key={keyFor('req', 'deny')} label="Deny" hotkey="n" onPress={() => m.deck.answerRequest(m.io, who, request, { decision: 'deny' })} />
        </Box>
      ) : isOne ? (
        <Box flexDirection="column" marginTop={1}>
          {question.options.map((option, i) => (
            <Button
              key={keyFor('req', String(i + 1))}
              label={`${i + 1}. ${clip(option.label, 60)}${option.description === undefined ? '' : ` (${clip(option.description, 60)})`}`}
              {...(i < 9 ? { hotkey: String(i + 1) } : {})}
              onPress={() => m.deck.answerRequest(m.io, who, request, { answers: { [question.question]: option.label } })}
            />
          ))}
        </Box>
      ) : fallback !== false ? (
        fallback
      ) : (
        <Text dimColor wrap="wrap">Answer it in the session: jump to it, or open it in Drover.</Text>
      )}
    </Box>
  )
}

// A bot thinks on a third-party model: its words are shown as plain text,
// whole, under its name, and never drawn as markup or acted on.
function approval(m: PaneModel, request: Approval, isWhole: boolean): RenderElement {
  const { Box, Button, Text } = m.kit

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="warning">{`${request.bot}, a Grok bot, asks (${request.kind})`}</Text>
      <Text wrap="wrap">{request.question}</Text>
      {request.details !== undefined && (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor>Details, as the bot wrote them</Text>
          <Text wrap="wrap">{request.details}</Text>
        </Box>
      )}
      {isWhole ? (
        <Box flexDirection="column" marginTop={1}>
          {request.options.map(choice => (
            <Button
              key={`approve-${choice.n}`}
              label={`${choice.n}. ${choice.label}`}
              onPress={() => m.deck.approve(m.io, request, choice.n)}
            />
          ))}
        </Box>
      ) : (
        <Text dimColor>Reading the whole request before it can be answered…</Text>
      )}
    </Box>
  )
}

function lastReply(m: PaneModel, target: Target, now: number): RenderElement | false {
  const { Box, Markdown, Text } = m.kit
  const { peek } = m

  if (target.source === 'feature' || peek === null || peek.key !== target.key) return false
  if (peek.approval !== undefined) return false
  const title = dots(['Last reply', peek.ts === undefined ? undefined : `${ago(peek.ts, now)} ago`.replace('now ago', 'just now')])

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold dimColor>
        {title.toUpperCase()}
      </Text>
      {peek.status === 'loading' && <Text dimColor>Reading…</Text>}
      {peek.status === 'error' && (
        <Text color="error" wrap="wrap">
          {peek.error ?? 'It could not be read.'}
        </Text>
      )}
      {peek.status === 'ready' && peek.text === undefined && <Text dimColor>It has said nothing yet.</Text>}
      {peek.status === 'ready' &&
        peek.text !== undefined &&
        (target.engine === 'grok' ? <Text wrap="wrap">{peek.text}</Text> : <Markdown text={peek.text} />)}
    </Box>
  )
}

/** What the owner sent to this row from the pane, each with what became of it. */
function sentRows(m: PaneModel, target: Target, now: number): RenderElement | false {
  const { Box, Text } = m.kit
  const echoes = m.echoes.filter(echo => echo.key === target.key)

  if (echoes.length === 0) return false

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold dimColor>
        YOU SENT
      </Text>
      {echoes.map(echo => {
        const when = ago(new Date(echo.at).toISOString(), now)
        const words =
          echo.status === 'sending'
            ? 'sending…'
            : echo.status === 'sent'
              ? 'sent'
              : echo.status === 'queued'
                ? 'queued, not delivered yet'
                : 'not delivered'
        const color = echo.status === 'sent' ? 'success' : echo.status === 'sending' ? undefined : echo.status === 'queued' ? 'warning' : 'error'
        const line = dots([words, echo.status === 'sending' ? undefined : when === '' ? undefined : when === 'now' ? 'just now' : `${when} ago`])

        return (
          <Box flexDirection="column">
            <Text wrap="wrap" maxLines={6}>
              {clip(echo.text, 600)}
            </Text>
            <Text wrap="wrap" maxLines={3} {...(color === undefined ? { dimColor: true } : { color })}>
              {echo.detail === undefined || echo.status === 'sent' && echo.detail === '' ? line : dots([line, echo.detail])}
            </Text>
          </Box>
        )
      })}
    </Box>
  )
}

/** Whether the session works on what was sent, while the pane follows it. */
function liveRow(m: PaneModel, target: Target): RenderElement | false {
  const { Text } = m.kit
  const { live } = m

  if (live === null || live.key !== target.key) return false
  if (live.state === 'working') return <Text color="suggestion">{`${MARK.work} Working on it…`}</Text>
  if (live.state === 'waiting') return <Text dimColor>Waiting for it to take that up…</Text>
  if (live.state === 'quiet') {
    return (
      <Text color="warning" wrap="wrap">
        It is not working and has said nothing new: it may not have taken the message.
      </Text>
    )
  }

  return live.note === undefined ? false : (
    <Text dimColor wrap="wrap">
      {live.note}
    </Text>
  )
}

function featureBody(m: PaneModel, need: Need): RenderElement {
  const { Box, Link, Text } = m.kit

  return (
    <Box flexDirection="column" marginTop={1}>
      {need.notes !== undefined && <Text wrap="wrap">{need.notes}</Text>}
      {(need.links ?? []).map(link =>
        /^https:\/\/\S+$/.test(link) ? (
          <Link href={link} label={clip(link, Math.max(20, m.columns - 2))} />
        ) : (
          <Text dimColor wrap="truncate-end">
            {link}
          </Text>
        ),
      )}
    </Box>
  )
}

/** Whether the reply shown came after the last message sent, so it reads below that message. */
function newerReply(m: PaneModel, target: Target): boolean {
  const last = m.echoes.filter(echo => echo.key === target.key).at(-1)
  const said = m.peek?.key === target.key && m.peek.ts !== undefined ? Date.parse(m.peek.ts) : Number.NaN

  return last !== undefined && !Number.isNaN(said) && said > last.at
}

function detail(m: PaneModel, target: Target, now: number): RenderElement {
  const { Box, Button, Input, Text } = m.kit
  const need =
    m.fleet?.waiting.find(one => one.key === target.key) ??
    m.extras?.stalls.find(one => one.key === target.key) ??
    // A stall opened from the band before the pane's own stall read lands.
    m.fleet?.attention?.stalls?.find(one => one.key === target.key) ??
    m.extras?.features.find(one => one.key === target.key)
  const session = m.roster?.rows.find(row => row.key === target.key)
  const whole: Target = {
    ...target,
    ...(session?.tmux === undefined ? {} : { tmux: session.tmux }),
    ...(session?.cwd === undefined ? {} : { cwd: session.cwd }),
  }
  const request = m.peek?.key === target.key ? (m.peek.approval ?? need?.approval) : need?.approval
  const isWhole = m.peek?.key === target.key && m.peek.status === 'ready' && m.peek.approval !== undefined
  // A request its hook holds: the board's copy is whole (its detail, its options); the summary's is one line.
  const asked =
    target.source === 'feature' || request !== undefined
      ? undefined
      : session?.request !== undefined && (need?.request === undefined || need.request.id === session.request.id)
        ? session.request
        : need?.request
  const canJump = m.self.isInTmux && jumpArgv(whole) !== undefined
  const canCopy = target.source === 'feature' || attachLine(whole) !== undefined
  const canReply = target.source !== 'feature' && request === undefined
  const mark =
    target.source === 'feature'
      ? MARK.feature
      : need?.source === 'waiting'
        ? MARK.wait
        : need?.source === 'stall'
          ? MARK.stall
          : session?.lane === 'idle'
            ? MARK.idle
            : MARK.work

  return (
    <Box flexDirection="column">
      <Box flexDirection="row" gap={2} flexWrap="wrap">
        <Button key="back" plain hotkey="b" label="‹ back" onPress={() => m.deck.back(m.io)} />
        {canJump && <Button key="jump" plain hotkey="j" label="jump to it" onPress={() => m.deck.jump(m.io, whole)} />}
        <Button key="mention" plain hotkey="p" label="to prompt" onPress={() => m.deck.toPrompt(m.io, whole)} />
        {canCopy && (
          <Button
            key="copy"
            plain
            hotkey="c"
            label={target.source === 'feature' ? 'copy id' : 'copy attach'}
            onPress={() => m.deck.copy(m.io, whole, m.surface)}
          />
        )}
        <Button key="reload" plain hotkey="r" label="reload" onPress={() => m.deck.open(m.io, target, need)} />
      </Box>
      <Box flexDirection="row" gap={1} marginTop={1}>
        <Text color={need === undefined ? 'suggestion' : 'warning'}>{mark}</Text>
        <Text bold wrap="wrap">
          {target.title ?? target.name}
        </Text>
      </Box>
      <Text dimColor wrap="wrap">
        {dots([
          target.source === 'feature' ? need?.repo : engineLabel(target.engine),
          target.source === 'feature' ? target.id : target.host,
          session === undefined ? undefined : statusLabel(session),
          need === undefined ? undefined : (KIND[need.kind] ?? need.kind),
          ago(need?.since ?? session?.since, now),
        ])}
      </Text>
      {session?.stateWhy !== undefined && session.reconciled === undefined && (
        <Text dimColor wrap="wrap" maxLines={2}>
          {`Why ${session.state === undefined ? 'so' : `"${statusLabel(session)}"`}: ${session.stateWhy}`}
        </Text>
      )}
      {session?.reconciled !== undefined && (
        <Text dimColor wrap="wrap" maxLines={2}>
          {`Drover reads it as idle: ${session.reconciled}`}
        </Text>
      )}
      {(whole.tmux !== undefined || whole.cwd !== undefined) && (
        <Text dimColor wrap="truncate-end">
          {dots([whole.tmux === undefined ? undefined : `tmux ${whole.tmux}`, whole.cwd])}
        </Text>
      )}
      {rule(m)}
      {asked !== undefined && sessionRequest(m, { id: target.id, host: target.host, name: target.name }, need, asked)}
      {need !== undefined && request === undefined && asked === undefined && target.source !== 'feature' && dialog(m, need)}
      {need !== undefined && request === undefined && asked === undefined && target.source !== 'feature' && need.answer !== 'keys' && (
        <Text wrap="wrap">{need.headline}</Text>
      )}
      {request !== undefined && approval(m, request, isWhole)}
      {need !== undefined && target.source === 'feature' && featureBody(m, need)}
      {newerReply(m, target) ? sentRows(m, target, now) : false}
      {lastReply(m, target, now)}
      {newerReply(m, target) ? false : sentRows(m, target, now)}
      {liveRow(m, target) !== false && (
        <Box flexDirection="column" marginTop={1}>
          {liveRow(m, target)}
        </Box>
      )}
      {canReply && (
        <Box flexDirection="column" marginTop={1}>
          <Input
            key={`reply-${m.view.draft}`}
            placeholder={`Message ${clip(target.name, 30)}, as if typed there`}
            submitLabel="send"
            onSubmit={text => {
              void m.deck.send(m.io, whole, text)
            }}
          />
        </Box>
      )}
    </Box>
  )
}

function trouble(m: PaneModel): RenderElement {
  const { Box, Button, Text } = m.kit
  const { link } = m
  const title =
    link.status === 'starting'
      ? 'Connecting to Drover…'
      : link.status === 'missing'
        ? 'Drover is not set up here'
        : link.status === 'unauthorized'
          ? 'The daemon refused the token'
          : 'The Drover daemon is not answering'

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold {...(link.status === 'starting' ? { dimColor: true } : { color: 'error' })}>
        {title}
      </Text>
      {link.detail !== undefined && <Text wrap="wrap">{link.detail}</Text>}
      {link.status !== 'starting' && (
        <Text dimColor wrap="wrap">
          The daemon runs with `drover serve`, and `drover status` says whether it is up.
        </Text>
      )}
      <Box flexDirection="row" gap={2} marginTop={1}>
        <Button key="retry" hotkey="r" label="Try again" onPress={() => m.deck.refresh(m.io)} />
        <Button key="close" plain hotkey="q" label="close" role="dismiss" onPress={() => m.deck.closePane(m.io)} />
      </Box>
    </Box>
  )
}

/** The pane: a glance as a widget, else the board or the row opened. */
export function paneTree(m: PaneModel): RenderElement {
  const { Box, Text } = m.kit
  const { fleet } = m

  if (m.placement === 'widget') {
    const [first] = fleet === null ? [] : others(fleet, m.self)

    return (
      <Box flexDirection="column">
        <Text bold color={AMBER}>
          ▌DROVER
        </Text>
        <Text wrap="wrap">{fleet === null ? m.link.status : headline(fleet)}</Text>
        {first !== undefined && (
          <Text color="warning" wrap="wrap" maxLines={2}>{`${MARK.wait} ${titleOf(first)}: ${first.headline}`}</Text>
        )}
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      {header(m)}
      {m.flash !== null && flashRow(m, m.flash)}
      {fleet === null && trouble(m)}
      {fleet !== null && m.view.target !== null && (
        <Box flexDirection="column" marginTop={1}>
          {detail(m, m.view.target, fleet.at)}
        </Box>
      )}
      {fleet !== null && m.view.target === null && (
        <Box flexDirection="column" marginTop={1}>
          {tabs(m, fleet)}
          {rule(m)}
          {m.view.tab === 'needs' && needsTab(m, fleet)}
          {m.view.tab === 'working' && workingTab(m, fleet)}
          {m.view.tab === 'fleet' && fleetTab(m, fleet)}
          {footer(m)}
        </Box>
      )}
    </Box>
  )
}

export type BandModel = {
  kit: Pick<Kit, 'Box' | 'Text' | 'Button'>
  columns: number
  mode: 'waiting' | 'always' | 'off'
  fleet: Fleet | null
  link: Link
  quiet: string
  self: Self
  isPaneUp: boolean
  hasSurvey: boolean
  /** The time of this drawing, for how old a fleet read while the daemon did not answer is. */
  now: number
  onOpen: (need: Need | undefined) => Promise<unknown>
  onHide: () => Promise<unknown>
}

/** The band's one row, or undefined for none. */
export function bandTree(b: BandModel): RenderElement | undefined {
  const { Box, Button, Text } = b.kit

  if (b.mode === 'off' || b.hasSurvey || b.fleet === null) return undefined
  // Who waits or, when nobody does, what stalled: the same sessions the meter's number counts.
  const rows = bandRows(b.fleet, b.self)
  const [first] = rows
  const isLive = b.link.status === 'live'
  // The daemon stopped answering: the last read stays, dimmed, with how old it is, and it is not offered for answering.
  const old = isLive ? '' : ` ${MARK.bad} offline, ${agoAt(b.fleet.at, b.now)}`

  if (first === undefined) {
    return b.mode === 'always' ? (
      <Box flexDirection="row" gap={1}>
        <Text bold color={AMBER}>
          ▌
        </Text>
        <Text dimColor wrap="truncate-end">
          {`${headline(b.fleet)}${old}`}
        </Text>
      </Box>
    ) : undefined
  }
  // Hidden until who is waiting changes, and never said twice beside the pane.
  if (b.isPaneUp || signature(rows) === b.quiet) return undefined
  const isStall = first.source === 'stall'
  const many = Math.max(rows.length, needCount(b.fleet, b.self))
  const count = isStall ? `${many} stalled` : many === 1 ? 'needs you' : `${many} need you`
  const lead = `${isStall ? MARK.stall : MARK.wait} ${count}`
  const room = Math.max(10, b.columns - lead.length - old.length - 22)
  // A stall says what kind it is: an ask left unanswered reads differently from input never sent.
  const what = isStall ? `${titleOf(first)} · ${KIND[first.kind] ?? first.kind}` : titleOf(first)
  const line = first.headline === '' ? what : `${what}: ${first.headline}`

  if (!isLive) {
    return (
      <Box flexDirection="row" gap={1}>
        <Text dimColor>{lead}</Text>
        <Text dimColor wrap="truncate-end">{clip(line, room)}</Text>
        <Text dimColor>{old.trim()}</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="row" gap={1}>
      <Text bold color="warning">
        {lead}
      </Text>
      <Text wrap="truncate-end">{clip(line, room)}</Text>
      <Button key="open" hotkey="o" label="Open" onPress={() => b.onOpen(first)} />
      <Button key="hide" hotkey="h" label="Hide" onPress={b.onHide} />
    </Box>
  )
}

/**
 * The cell beside the prompt: who needs you and who works, in a few columns. The first number is the daemon's own
 * `attention.count` when it sends one. While the daemon does not answer, the last read stays, dimmed, with how old it is
 * and an offline mark; it is hidden only when nothing was ever read.
 */
export function meterTree(
  kit: Pick<Kit, 'Box' | 'Text'>,
  fleet: Fleet | null,
  link: Link,
  self: Self,
  maxColumns: number,
  now: number = fleet?.at ?? 0,
): RenderElement | undefined {
  const { Box, Text } = kit

  if (fleet === null) return undefined
  const waiting = needCount(fleet, self)
  const wait = `${MARK.wait}${waiting}`
  const work = `${MARK.work}${fleet.totals.working}`
  const isLive = link.status === 'live'

  if (waiting === 0 && fleet.totals.working === 0) return undefined
  if (maxColumns < work.length) return undefined
  if (!isLive) {
    const full = `${waiting > 0 ? `${wait} ` : ''}${work} · ${agoAt(fleet.at, now)} ${MARK.bad}`
    const short = `${waiting > 0 ? `${wait} ` : ''}${work} ${MARK.bad}`

    return (
      <Box flexDirection="row" gap={1}>
        <Text dimColor>{maxColumns >= full.length ? full : maxColumns >= short.length ? short : work}</Text>
      </Box>
    )
  }
  const hasBoth = waiting > 0 && maxColumns >= wait.length + 1 + work.length

  return (
    <Box flexDirection="row" gap={1}>
      {waiting > 0 && (
        <Text bold color="warning">
          {wait}
        </Text>
      )}
      {(waiting === 0 || hasBoth) && (
        <Text color="suggestion" dimColor={waiting === 0}>
          {work}
        </Text>
      )}
    </Box>
  )
}

/** The fleet as plain text, for a session that draws no pane. */
export function boardText(fleet: Fleet, self: Self): string {
  const lines = [`Drover: ${headline(fleet)}`]
  const waiting = others(fleet, self)

  if (waiting.length > 0) lines.push('', 'Needs you')
  for (const need of waiting) {
    lines.push(`  ${MARK.wait} ${titleOf(need)} (${dots([engineLabel(need.engine), placeOf(need), ago(need.since, fleet.at)])}): ${clip(need.headline, 200)}`)
  }
  if (fleet.working.length > 0) lines.push('', 'Working')
  for (const worker of fleet.working.slice(0, 20)) {
    lines.push(`  ${MARK.work} ${titleOf(worker)} (${dots([engineLabel(worker.engine), placeOf(worker), worker.statusStale === true && 'maybe stale'])})`)
  }

  return lines.join('\n')
}
