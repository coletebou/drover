// The pane's id and the initial of the mod's two values in `$.state`
// (../../types/index.d.ts declares them). The atoms themselves are made in
// register.tsx: `claude plugin validate` reads a state reference only where
// the hooks module spells it.

import type { Core, Lists } from '../../types'

export const PANE = 'drover-deck'

export const CORE: Core = {
  link: { status: 'starting', at: 0 },
  fleet: null,
  view: { tab: 'needs', target: null, filter: '', isUnfolded: false, draft: 0 },
  peek: null,
  echoes: [],
  live: null,
  flash: null,
  self: { id: '', isInTmux: false, cwd: '' },
  pulse: [],
  quiet: '',
  isPaneUp: false,
}

export const LISTS: Lists = { extras: null, roster: null }
