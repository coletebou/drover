// The Drover daemon over its HTTP API (native/CONTRACT.md in the Drover
// repository): where it listens, the bearer token, and one call per op.
//
// The token is read from the daemon's own state directory, as the `drover`
// CLI reads it, and is sent only to a loopback or tailnet address. It is
// never logged, drawn, stored in `$.state` or put in an error's text.

import type { Io } from './io'

type Wire = Pick<Io, 'fetch' | 'file' | 'env'>

export type Endpoint = { base: string; token: string; where: string }

/** A host the daemon's board last saw a session live on, when it was not found where it was asked for. */
export type Elsewhere = { host: string; route: string; id: string; name: string }

export type Failure = {
  kind: 'offline' | 'unauthorized' | 'missing' | 'refused' | 'error'
  message: string
  /** Where the session lives instead (`sessions.message`'s error payload since Drover #98's wire). */
  elsewhere?: Elsewhere[]
  /** A refused op's own answer (`agents.send` refused for a dialog: `blocked`, what it asks, its keys and hash). */
  refusal?: Record<string, unknown>
}

export type Answer<T = unknown> =
  | { ok: true; result: T }
  | { ok: false; failure: Failure }

export type Config = { url: string; tokenFile: string }

// An op name as the daemon's POST /api/op/<op> route takes it. Anything else
// could steer the request to another route with the main token.
const OP = /^[a-zA-Z]+(?:\.[a-zA-Z]+)*$/
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\])$/

function isTailnet(host: string): boolean {
  const parts = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)

  return (
    parts !== null &&
    Number(parts[1]) >= 64 &&
    Number(parts[1]) <= 127 &&
    Number(parts[2]) <= 255 &&
    Number(parts[3]) <= 255
  )
}

/** True for the only addresses the token is ever sent to. */
export function isLocal(url: string): boolean {
  try {
    const { hostname, protocol } = new URL(url)

    return (
      (protocol === 'http:' || protocol === 'https:') &&
      (LOOPBACK.test(hostname) || isTailnet(hostname))
    )
  } catch {
    return false
  }
}

const fail = (kind: Failure['kind'], message: string): Answer<never> => ({
  ok: false,
  failure: { kind, message },
})

const expand = (path: string, home: string): string =>
  path === '~' ? home : path.startsWith('~/') ? `${home}${path.slice(1)}` : path

async function stateDir(io: Wire): Promise<string> {
  const named = await io.env('DROVER_STATE')
  const home = (await io.env('HOME')) ?? ''

  return named !== undefined && named !== ''
    ? expand(named, home)
    : `${home}/.local/state/drover`
}

/** Where the daemon listens and its token, or why neither could be read. */
export async function findEndpoint(io: Wire, config: Config): Promise<Answer<Endpoint>> {
  const home = (await io.env('HOME')) ?? ''
  const dir = await stateDir(io)
  let url = config.url.trim()

  if (url === '') {
    try {
      const parsed: unknown = JSON.parse(await io.file(`${dir}/daemon.json`))
      const held = (parsed as { url?: unknown } | null)?.url

      url = typeof held === 'string' ? held : ''
    } catch {
      return fail('missing', `No Drover daemon has run here (${dir}/daemon.json is missing). Start one with: drover serve`)
    }
  }
  if (url === '') return fail('missing', `${dir}/daemon.json names no URL.`)
  if (!isLocal(url)) {
    return fail('missing', 'The daemon URL is neither loopback nor a tailnet address, so the token stays here.')
  }
  const tokenPath =
    config.tokenFile.trim() === '' ? `${dir}/token` : expand(config.tokenFile.trim(), home)
  let token = ''

  try {
    token = (await io.file(tokenPath)).trim()
  } catch {
    return fail('missing', `The daemon's token file could not be read (${tokenPath}).`)
  }
  if (token === '') return fail('missing', `The daemon's token file is empty (${tokenPath}).`)
  const base = url.endsWith('/') ? url : `${url}/`

  return { ok: true, result: { base, token, where: new URL(base).host } }
}

type Request = {
  path: string
  method: 'GET' | 'POST'
  body?: unknown
  timeoutMs?: number
}

/** One request to the daemon, its JSON answer read as the contract spells it. */
export async function request(
  io: Wire,
  endpoint: Endpoint,
  { path, method, body, timeoutMs = 10_000 }: Request,
): Promise<Answer> {
  let status = 0
  let raw = ''

  try {
    const response = await io.fetch(`${endpoint.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      timeoutMs,
    })

    status = response.status
    raw = response.text
  } catch {
    return fail('offline', `The Drover daemon at ${endpoint.where} is not answering.`)
  }
  if (status === 401 || status === 403) {
    return fail('unauthorized', `The daemon at ${endpoint.where} refused the token (${status}).`)
  }
  let parsed: unknown

  try {
    parsed = JSON.parse(raw)
  } catch {
    return fail('error', `The daemon at ${endpoint.where} answered ${status} with no JSON.`)
  }
  const envelope = (parsed ?? {}) as {
    ok?: unknown
    result?: unknown
    error?: unknown
    refused?: unknown
    reason?: unknown
    elsewhere?: unknown
  }
  const inner = (envelope.result ?? {}) as { refused?: unknown; reason?: unknown }

  if (envelope.refused === true || inner.refused === true) {
    const reason = envelope.reason ?? inner.reason ?? envelope.error
    const message = typeof reason === 'string' ? reason : 'The daemon refused it.'

    // The refusal's own fields go with it: a send refused for a dialog says what the agent asks.
    return inner.refused === true
      ? { ok: false, failure: { kind: 'refused', message, refusal: envelope.result as Record<string, unknown> } }
      : fail('refused', message)
  }
  if (envelope.ok !== true) {
    const error = typeof envelope.error === 'string' ? envelope.error : `status ${status}`
    const elsewhere = elsewhereOf(envelope.elsewhere)

    return elsewhere.length === 0
      ? fail('error', error.slice(0, 400))
      : { ok: false, failure: { kind: 'error', message: error.slice(0, 400), elsewhere } }
  }

  return { ok: true, result: envelope.result }
}

const word = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '')

/** The structured `elsewhere` of an error payload: at most four hosts, each with a host to resend to. */
function elsewhereOf(value: unknown): Elsewhere[] {
  if (!Array.isArray(value)) return []
  const out: Elsewhere[] = []

  for (const entry of value.slice(0, 4)) {
    const item = (entry ?? {}) as Record<string, unknown>
    const host = word(item.host, 120)
    const route = word(item.route, 120) || host

    if (route === '') continue
    out.push({ host: host || route, route, id: word(item.id, 200), name: word(item.name, 120) })
  }

  return out
}

/** Runs one op: `POST /api/op/<op>` with the arguments as its JSON body. */
export function callOp(
  io: Wire,
  endpoint: Endpoint,
  op: string,
  args: Record<string, unknown> = {},
  timeoutMs?: number,
): Promise<Answer> {
  if (!OP.test(op)) return Promise.resolve(fail('error', 'That is not an op name.'))

  return request(io, endpoint, {
    path: `api/op/${op}`,
    method: 'POST',
    body: args,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}
