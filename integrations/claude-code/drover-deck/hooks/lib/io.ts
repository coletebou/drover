// What the shared code may ask of the engine.
//
// A hook's `$` is never handed to another function: every engine call is
// spelled `$.noun.event(...)` inside the hook, so `claude plugin validate`
// can read off the source everything the mod touches. And a hook's time
// budget stops only while one of its own `$` calls is in flight. So each hook
// that does work builds one `Io` from its own `$` (register.tsx), and
// everything in lib/ takes that.

import type {
  ProcessRunResult,
  PromptFilled,
  RenderSurface,
  UiCopyResult,
  UiOpenResult,
  UiPane,
} from 'claude-code'

import type { Core, Lists } from '../../types'

export type Fetched = { status: number; text: string }

export type FetchInit = {
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
  timeoutMs: number
}

export type Io = {
  /** `$.http.fetch`, redirects never followed. */
  fetch: (url: string, init: FetchInit) => Promise<Fetched>
  /** `$.fs.read`, as text. */
  file: (path: string) => Promise<string>
  /** `$.env.get`, of the three names the mod reads. */
  env: (name: 'HOME' | 'DROVER_STATE' | 'TMUX') => Promise<string | undefined>
  now: () => Promise<number>
  /** The mod's two values in `$.state`, read and written whole. */
  core: () => Promise<Core>
  setCore: (change: (value: Core) => Core) => Promise<Core>
  lists: () => Promise<Lists>
  setLists: (change: (value: Lists) => Lists) => Promise<Lists>
  /** `$.clock.after`; the function it returns stops the timer. */
  after: (ms: number, fn: () => void) => () => void
  panes: () => Promise<readonly UiPane[]>
  /** The terminal's focus as the engine publishes it, undefined where it does not. */
  focus: () => Promise<string | undefined>
  toast: (text: string) => void
  run: (argv: readonly string[]) => Promise<ProcessRunResult>
  fill: (text: string) => Promise<PromptFilled>
  copy: (text: string, surface: RenderSurface) => Promise<UiCopyResult>
  /** Opens the fleet pane; `isAsked` when the person's own act is behind it. */
  open: (isAsked: boolean) => Promise<UiOpenResult>
  close: () => Promise<void>
}
