// The key tables are the one source: every action a table names has a handler, every handler is in a table, and the
// help sheet is generated from the tables (what the help says is what the keys do).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEYMAP, lookup, helpSections, barHints, actionsOf, TABLE_TITLES } from '../tui/keymap.js';
import { GLOBAL_ACTIONS, SIDEBAR_ACTIONS, PREFIX_ACTIONS, App } from '../tui/app.js';
import { CHAT_ACTIONS } from '../tui/views/session.js';
import { RequestPanel, cardOf } from '../tui/request.js';

const same = (a, b) => assert.deepEqual([...new Set(a)].sort(), [...new Set(b)].sort());

test('every action of the global, prefix, sidebar and chat tables has a handler, and every handler is bound to a key', () => {
  same(actionsOf('global'), Object.keys(GLOBAL_ACTIONS));
  same(actionsOf('prefix'), Object.keys(PREFIX_ACTIONS));
  same(actionsOf('sidebar'), Object.keys(SIDEBAR_ACTIONS));
  same(actionsOf('chat'), Object.keys(CHAT_ACTIONS));
});

test('the request table is what the panel does: each of its keys does something on an approval or a question', () => {
  const approval = new RequestPanel().set(cardOf({ id: 's', activity: { state: 'needs-you', request: { id: 'r', kind: 'approval', tool: 'Bash', summary: 'ls', detail: 'ls -la' } } }));
  const question = new RequestPanel().set(cardOf({ id: 's', activity: { state: 'needs-you', request: { id: 'q', kind: 'question', questions: [{ question: 'Q?', options: [{ label: 'a' }, { label: 'b' }] }] } } }));
  for (const e of KEYMAP.request) {
    const ids = e.keys.length ? e.keys : ['1'];
    for (const id of ids) {
      const on = e.action === 'pick' ? question : approval;
      assert.ok(on.key({ id, name: id }), `${e.action}: ${id}`);
    }
  }
});

test('lookup: ranges, the leader-only keys, the terminal passes every key but ctrl+]', () => {
  assert.equal(lookup('global', { id: '3' }).action, 'workspace');
  assert.equal(lookup('global', { id: '8' }), null, 'the range is 1-7: no eighth view');
  assert.equal(lookup('global', { id: 'b' }), null, 'b alone is not the sidebar (it pages in the chat)');
  assert.equal(lookup('global', { id: 'b' }, { leader: true }).action, 'sidebar');
  assert.equal(lookup('term', { id: 'C-]' }).action, 'leave');
  assert.equal(lookup('term', { id: 'q' }).action, 'pass');
  assert.equal(lookup('term', { id: 'C-c' }).action, 'pass', 'C-c belongs to the pane in the terminal');
  assert.equal(lookup('chat', { id: '[' }).action, 'item');
  assert.equal(lookup('term', { id: 'escape' }).action, 'pass', 'Esc belongs to the pane in the terminal (herdr: only the prefix leaves)');
  assert.equal(lookup('prefix', { id: 'j' }).action, 'nextAgent');
  assert.equal(lookup('prefix', { id: '4' }).action, 'agentN');
  assert.equal(lookup('prefix', { id: 'C-x' }).action, 'sendPrefix');
  assert.equal(lookup('sidebar', { id: 'enter' }).action, 'enter', 'Enter jumps (or opens); l opens the mirror');
  assert.equal(lookup('sidebar', { id: 'l' }).action, 'open');
});

test('the help is the tables: every entry with words is listed under its table, and the App\'s help starts with them', () => {
  const sections = helpSections();
  for (const [table, list] of Object.entries(KEYMAP)) {
    const sec = sections.find(([t]) => t === TABLE_TITLES[table]);
    assert.ok(sec, `a section for ${table}`);
    for (const e of list.filter((x) => x.label)) assert.ok(sec[1].some(([keys, words]) => words === e.label && keys === (e.show || e.keys.join(' '))), `${table}: ${e.action}`);
  }
  const term = { active: true, size: () => ({ cols: 120, rows: 40 }), write() {}, stop() {} };
  const app = new App({ client: { call: async () => ({}), stream: () => ({ close() {} }), close() {} }, term, env: { TERM: 'xterm-256color' }, stateDir: '/nonexistent-drover-test' });
  const appHelp = app.helpSections();
  assert.deepEqual(appHelp.slice(0, sections.length), sections, 'generated, not written twice');
  assert.ok(barHints('prompt').some(([k, w]) => k === 'Enter' && w === 'send'));
});
