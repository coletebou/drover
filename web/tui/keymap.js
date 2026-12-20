// The keys of the frame and the session view, as tables (herder's tui-design.md §4): the dispatcher looks a key up here
// and runs the action by name, the mode bar shows the entries marked `bar` for the mode in front, and the help sheet
// is generated from the same tables, so what the help says is what the keys do (test/tui-keymap.test.js holds the
// two together). The workspace views (Lanes, the Wall, tables, Prompts) keep their own keys; the help lists them too.
//
// Modes: PROMPT (keys go to the composer), NAVIGATE (bare letters are commands), REQUEST (the request panel takes y,
// n, digits, arrows and Enter), TERM (every key goes to the agent's pane), LEADER (ctrl+x, then one key: what that key
// does in NAVIGATE, from any mode; 2 s).
//
// An entry: { keys: [id...], match?: RegExp (a range, e.g. digits), show: the words for its keys, action, label,
// bar?: shown in the mode bar, leaderOnly?: only after ctrl+x }.

export const LEADER_KEY = 'C-x';
export const LEADER_MS = 2000;

export const KEYMAP = Object.freeze({
  global: [
    { keys: [], match: /^[1-7]$/, show: '1-7', action: 'workspace', label: 'a view: Manager, Agents, Prompts, Work, Fleet, Find, Settings', bar: true },
    { keys: ['/', 'g'], show: '/ g', action: 'goto', label: 'go to a session, a host or a view (fuzzy)', bar: true },
    { keys: [':', 'C-p'], show: ': C-p', action: 'palette', label: 'commands: stop, term, new, manager, prompts, work, fleet, find, settings, refresh, quit…' },
    { keys: ['?', 'f1'], show: '?', action: 'help', label: 'this help', bar: true },
    { keys: ['tab', 'S-tab'], show: 'tab', action: 'focus', label: 'focus the next region: sidebar → main → details' },
    { keys: ['v'], show: 'v', action: 'group', label: 'group the sidebar by host or by project' },
    { keys: ['n'], show: 'n', action: 'new', label: 'start a new agent (launch.start)' },
    { keys: ['b'], show: 'C-x b', action: 'sidebar', label: 'collapse the sidebar to a strip of glyphs, and back', leaderOnly: true },
    { keys: ['d'], show: 'C-x d', action: 'details', label: 'the details panel (an overlay under 120 columns)', leaderOnly: true },
    { keys: ['C-o'], show: 'C-o', action: 'jumpFocus', label: 'open the session another surface (web, Mac, Deck) just opened, when the bar offers it' },
    { keys: ['C-l'], show: 'C-l', action: 'redraw', label: 'redraw the screen' },
    { keys: ['C-z'], show: 'C-z', action: 'suspend', label: 'suspend (fg comes back)' },
    { keys: ['q'], show: 'q', action: 'quit', label: 'quit (hide, in a popup); C-c twice on an empty prompt too', bar: true },
  ],
  sidebar: [
    { keys: ['j', 'down'], show: 'j k', action: 'down', label: 'move the cursor (it selects the agent everywhere, opens nothing)', bar: true },
    { keys: ['k', 'up'], show: '', action: 'up', label: '' },
    { keys: ['enter', 'l', 'right'], show: 'Enter l', action: 'open', label: 'open the session (or fold a group)', bar: true },
    { keys: ['h', 'left'], show: 'h', action: 'back', label: 'up to its group, then fold it' },
    { keys: ['space'], show: 'Space', action: 'fold', label: 'fold or unfold the group' },
    { keys: ['escape'], show: 'Esc', action: 'toMain', label: 'back to the main pane', bar: true },
    { keys: ['home'], show: 'Home End', action: 'first', label: 'first / last row' },
    { keys: ['end', 'G'], show: '', action: 'last', label: '' },
  ],
  chat: [
    { keys: ['i', 'enter'], show: 'i', action: 'prompt', label: 'write: back to the prompt (PROMPT)', bar: true },
    { keys: ['j', 'down'], show: 'j k', action: 'lineDown', label: 'scroll a line', bar: true },
    { keys: ['k', 'up'], show: '', action: 'lineUp', label: '' },
    { keys: ['[', ']'], show: '[ ]', action: 'item', label: 'the previous / next message or tool call (the item cursor)', bar: true },
    { keys: ['e'], show: 'e', action: 'expand', label: 'expand the item under the cursor (a tool call: 10 lines, then all); Enter on it too', bar: true },
    { keys: ['c'], show: 'c', action: 'copy', label: 'copy the item under the cursor (OSC 52)' },
    { keys: ['end', 'G'], show: 'End G', action: 'follow', label: 'the bottom, and follow it' },
    { keys: ['home'], show: 'Home', action: 'top', label: 'the top (older turns load at the top)' },
    { keys: ['pgup', 'b', 'C-u'], show: 'PgUp PgDn', action: 'pageUp', label: 'a page' },
    { keys: ['pgdn', 'space', 'C-d'], show: '', action: 'pageDown', label: '' },
    { keys: ['t'], show: 't', action: 'term', label: 'the terminal tab (the live pane)', bar: true },
    { keys: ['I'], show: 'I', action: 'info', label: 'the info tab (when there is no details panel)' },
    { keys: ['J'], show: 'J', action: 'jump', label: 'jump to the agent\'s real tmux window (this TUI inside tmux, same host)' },
    { keys: ['x'], show: 'x', action: 'stop', label: 'stop the running turn (sessions.interrupt)' },
    { keys: ['a'], show: 'a', action: 'request', label: 'back to the request the session waits on (REQUEST)' },
    { keys: ['R', 'C-r'], show: 'R', action: 'reload', label: 'read the transcript again' },
    { keys: ['escape', 'h', 'left'], show: 'Esc h', action: 'back', label: 'to the sidebar (no sidebar: back to the view you came from)', bar: true },
  ],
  prompt: [
    { keys: ['enter'], show: 'Enter', action: 'send', label: 'send (sessions.message: the daemon picks the transport and says which)', bar: true },
    { keys: ['S-enter', 'M-enter', 'C-j'], show: 'S-Enter C-j', action: 'newline', label: 'a new line', bar: true },
    { keys: ['up', 'down'], show: '↑ ↓', action: 'history', label: 'on the first / last line: your earlier messages' },
    { keys: ['tab'], show: 'Tab', action: 'complete', label: 'complete a / command (the agent\'s, sent as typed)' },
    { keys: ['escape'], show: 'Esc', action: 'navigate', label: 'NAVIGATE (⌫ on an empty prompt too)', bar: true },
    { keys: ['C-c'], show: 'C-c', action: 'interrupt', label: 'clear the prompt; empty while working: stop the turn; idle and empty: twice to quit', bar: true },
    { keys: ['C-f'], show: 'C-f', action: 'force', label: 'after a refusal: send it anyway (force)' },
    { keys: ['pgup', 'pgdn'], show: 'PgUp PgDn', action: 'scroll', label: 'scroll the conversation' },
  ],
  request: [
    { keys: ['y'], show: 'y', action: 'allow', label: 'allow', bar: true },
    { keys: ['n'], show: 'n', action: 'deny', label: 'deny', bar: true },
    { keys: ['left', 'right', 'h', 'l'], show: '←/→', action: 'choose', label: 'choose a button (or an option: ↑ ↓)', bar: true },
    { keys: ['enter'], show: 'Enter', action: 'confirm', label: 'press it ("type an answer": the prompt answers the question)', bar: true },
    { keys: [], match: /^[1-9]$/, show: '1-9', action: 'pick', label: 'pick an option (a multi-select question ticks it)', bar: true },
    { keys: ['f'], show: 'f', action: 'full', label: 'the whole command or diff, and back' },
    { keys: ['escape'], show: 'Esc', action: 'navigate', label: 'NAVIGATE: it stays pending (a brings it back)', bar: true },
  ],
  term: [
    { keys: ['C-]'], show: 'C-]', action: 'leave', label: 'leave the terminal (NAVIGATE)', bar: true },
    { keys: ['J'], show: 'J', action: 'jump', label: 'only as C-x J here: jump to the real tmux window (local tmux)', leaderOnly: true },
    { keys: [], match: /./, show: 'any key', action: 'pass', label: 'goes to the agent\'s pane (named keys with tmux.keys, a paste with tmux.send)', bar: true },
  ],
});

/** The entry a key event matches in a table, or null. leader: the key came after ctrl+x (leaderOnly entries count). */
export function lookup(table, ev, { leader = false } = {}) {
  const id = ev?.id ?? '';
  for (const e of KEYMAP[table] ?? []) {
    if (e.leaderOnly && !leader) continue;
    if (e.keys.includes(id) || (e.match && e.match.test(id) && (id.length === 1 || table === 'term'))) return e;
  }
  return null;
}

/** The help sheet's sections for the tables: [[title, [[keys, words]]]]. */
export const TABLE_TITLES = { global: 'Anywhere (NAVIGATE, or ctrl+x then the key from any mode)', sidebar: 'Sidebar', chat: 'Session: chat (NAVIGATE)', prompt: 'Session: the prompt (PROMPT)', request: 'Session: a request (REQUEST)', term: 'Session: the terminal (TERM)' };
export function helpSections() {
  const out = [];
  for (const [t, list] of Object.entries(KEYMAP)) out.push([TABLE_TITLES[t], list.filter((e) => e.label).map((e) => [e.show || e.keys.join(' '), e.label])]);
  out.push(['Leader', [['C-x <key>', 'what <key> does in NAVIGATE, from any mode (2 s), so there is one keymap'], ['C-x b, C-x d', 'only under the leader: the sidebar, the details panel']]]);
  return out;
}

/** The mode bar's [key, words] pairs for a table: its `bar` entries. */
export const barHints = (table) => (KEYMAP[table] ?? []).filter((e) => e.bar && e.label).map((e) => [e.show || e.keys[0], shortWords(e)]);
const SHORT = { workspace: 'views', goto: 'go to', help: 'help', quit: 'quit', down: 'move', open: 'open', toMain: 'main', prompt: 'write', lineDown: 'scroll', item: 'items', expand: 'expand', term: 'terminal', back: 'sidebar', send: 'send', newline: 'newline', navigate: 'navigate', interrupt: 'stop/clear', allow: 'allow', deny: 'deny', choose: 'choose', confirm: 'confirm', pick: 'pick', pass: 'to the pane', leave: 'leave' };
function shortWords(e) { return SHORT[e.action] ?? e.label.split(/[:(,]/)[0].trim(); }

/** Every action a table names (the test checks each has a handler). */
export const actionsOf = (table) => [...new Set((KEYMAP[table] ?? []).map((e) => e.action))];
