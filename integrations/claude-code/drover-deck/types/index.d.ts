// The state contract of drover-deck: every value the mod keeps in `$.state`.
// The hooks module imports its value types from here, and `claude plugin
// validate` holds each `$.state` key the module names to this file.

/** One machine of the fleet, as `native.summary` counts it. */
export type HostRow = {
  name: string
  up: boolean
  waiting: number
  working: number
  idle: number
  stale?: boolean
}

/**
 * The daemon's own "needs you" number (`attention` of `native.summary`): sessions that wait plus work that stalled,
 * one per session. `order` holds the keys of its items, waiting first, then stalled, oldest first inside each.
 */
export type Attention = {
  count: number
  waiting: number
  stalled: number
  oldestSince?: string
  order: string[]
  /** Whether `order` may be cut (the daemon lists at most 50). */
  isCut?: boolean
  /**
   * The stalled items of `order` as rows (no window: the summary is path-free), so the band can name one without
   * the pane's stall read. Absent in state an older deck kept.
   */
  stalls?: Need[]
}

/** One choice of a dialog a session shows. */
export type Choice = { n: number; label: string; selected?: boolean }

/** A Grok bot's approval request, as the daemon hands it to a client. */
export type Approval = {
  id: string
  bot: string
  kind: string
  question: string
  options: Choice[]
  details?: string
  /** True when the daemon says the request is shown whole and unaltered. */
  complete: boolean
  status?: string
  expiresAt?: string
}

/** What a row is, which decides what the pane can do with it. */
export type NeedSource = 'waiting' | 'stall' | 'feature'

/**
 * A request a session's hook holds (an approval or a question), answered by its id with `agents.answer`, never with
 * keys. The board's strip carries it whole; the summary's item only its id, kind, tool and line.
 */
export type SessionRequest = {
  id: string
  kind: 'approval' | 'question'
  tool?: string
  title?: string
  /** One line: the command, the file, the URL, or the question. */
  summary: string
  /** The whole command or diff, redacted (board strips only). */
  detail?: string
  /** A question's questions, with their options (board strips only). */
  questions: { question: string; header?: string; multiSelect: boolean; options: { label: string; description?: string }[] }[]
}

/** Something that waits on the owner: a session, a stall or a feature. */
export type Need = {
  /** `<host>|<id>`, unique in the fleet. */
  key: string
  id: string
  name: string
  host: string
  engine: string
  source: NeedSource
  /** decision, question, owner-ask, unsent-input, unfinished or feature. */
  kind: string
  headline: string
  since?: string
  tmux?: string
  /** The session's title and folder, when the daemon sent its `identity`. */
  title?: string
  folder?: string
  /** How it is answered: one key on its dialog, a typed reply, an approval. */
  answer?: 'keys' | 'reply' | 'approval'
  question?: string
  options?: Choice[]
  keys?: string[]
  /** The screen hash an answer is meant for (`expect`). */
  hash?: string
  reported?: boolean
  approval?: Approval
  moreApprovals?: number
  /** The request its hook holds (answered by its id, not with keys): its line only, from the summary. */
  request?: SessionRequest
  /** Features only. */
  repo?: string
  notes?: string
  links?: string[]
}

/** A session that is working now. */
export type Worker = {
  key: string
  id: string
  name: string
  host: string
  engine: string
  headline: string
  title?: string
  folder?: string
  /** Its registry says busy, but nothing has moved for a long while and its screen could not confirm it. */
  statusStale?: boolean
}

/** The fleet as `native.summary` reports it, read at `at`. */
export type Fleet = {
  at: number
  generatedAt: string
  owner?: string
  totals: { waiting: number; working: number; idle: number; hosts: number }
  hosts: HostRow[]
  manager: { up: boolean; lastNoteAt?: string | null }
  /** Present only when the daemon sends it; the count shown is then this one, never one made here. */
  attention?: Attention
  waiting: Need[]
  working: Worker[]
}

/** What only an open pane asks for: stalls and decision features. */
export type Extras = {
  at: number
  stalls: Need[]
  features: Need[]
  featureTotal: number
  error?: string
}

/** One session of the whole roster (`native.board`), cut to what a row shows. */
/** The one state word every Drover surface shows for an agent (native/CONTRACT.md "Agents"). */
export type AgentState = 'blocked' | 'error' | 'done' | 'working' | 'idle' | 'unknown' | 'ended'

export type Session = {
  key: string
  id: string
  name: string
  host: string
  engine: string
  lane: 'wait' | 'work' | 'idle'
  status: string
  /** The daemon's state word, what the row shows; an older daemon sends none and the row shows `status`. */
  state?: AgentState
  /** Why the daemon reads it so, when it said. */
  stateWhy?: string
  since?: string
  tmux?: string
  cwd?: string
  unread?: number
  title?: string
  folder?: string
  /** Its tmux window as people find it, by number ("apex:16"); `tmux` is the target a jump uses. */
  window?: string
  /** Its busy status may be stale (Drover could not confirm it on screen). */
  statusStale?: boolean
  /** Why Drover corrected a stale busy status to idle. */
  reconciled?: string
  /** The request its hook holds, whole (the board strip's request). */
  request?: SessionRequest
}

/** Every session on every host, read at `at`. */
export type Roster = {
  at: number
  rows: Session[]
  /** How many sessions the daemon listed; `rows` holds at most 400 of them. */
  total: number
  managerHost?: string
  managerStatus?: string
  error?: string
}

/** Whether the daemon answers, and why not when it does not. */
export type Link = {
  status: 'starting' | 'live' | 'offline' | 'unauthorized' | 'missing'
  at: number
  detail?: string
  where?: string
}

export type Tab = 'needs' | 'working' | 'fleet'

/** The thing the detail view shows. */
export type Target = {
  key: string
  id: string
  name: string
  /** The session's current title, when the daemon sent one: what the detail view heads with. */
  title?: string
  host: string
  engine: string
  source: NeedSource | 'session' | 'manager'
  tmux?: string
  cwd?: string
}

/** Where the pane is: its tab, the row opened, and what is unfolded. */
export type View = {
  tab: Tab
  target: Target | null
  filter: string
  isUnfolded: boolean
  /** Bumped after a send, so the reply field is drawn anew and empty. */
  draft: number
}

/** The last thing the opened session said. */
export type Peek = {
  key: string
  status: 'loading' | 'ready' | 'error'
  at: number
  text?: string
  ts?: string
  error?: string
  approval?: Approval
}

/**
 * A message the owner sent from the pane, kept under the session's last reply so the pane shows it was said:
 * sending until the daemon answers, then sent, queued in a mailbox (not delivered yet) or failed.
 */
export type Echo = {
  /** Which send this is, so its answer lands on it. */
  id: number
  /** The row it was sent to. */
  key: string
  text: string
  at: number
  status: 'sending' | 'sent' | 'queued' | 'failed'
  /** The daemon's words when they matter: a caveat, the mailbox, why it failed. */
  detail?: string
}

/**
 * What the pane knows of the opened session since a message went to it: waiting for it to take it up, working on
 * it, quiet (not working and silent: it may not have taken it), or idle again after a reply.
 */
export type Live = {
  key: string
  state: 'waiting' | 'working' | 'quiet' | 'idle'
  at: number
  /** Why, when the state alone does not say: it stopped watching, the daemon stopped answering. */
  note?: string
}

/** One line saying what the last action came to. */
export type Flash = { text: string; tone: 'ok' | 'warn' | 'error'; at: number }

/** Facts about this session, read once at its start. */
export type Self = { id: string; isInTmux: boolean; cwd: string }

/** What every drawing reads: small, and written at each refresh and press. */
export type Core = {
  link: Link
  fleet: Fleet | null
  view: View
  peek: Peek | null
  /** Messages sent from the pane to the row it shows (never another row's). */
  echoes: Echo[]
  /** Whether the row's session works on what was sent, while the pane follows it. */
  live: Live | null
  flash: Flash | null
  self: Self
  /** The working count at each of the last refreshes, oldest first. */
  pulse: number[]
  /** The waiting rows the band was hidden for, as their signature. */
  quiet: string
  isPaneUp: boolean
}

/** What only an open pane reads: larger, and written far less often. */
export type Lists = { extras: Extras | null; roster: Roster | null }

declare module 'claude-code' {
  interface PluginState {
    'drover-deck': {
      core: Shaped<Core>
      lists: Shaped<Lists>
    }
  }
}
