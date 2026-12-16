// Focus handoff (ui/focus.js): what the web UI tells the daemon when the owner opens a session, which `focus`
// events become an offer, and the "Open in app" link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { focusArgs, focusOffer, appUrl, focusUnsupported, targetSessionId, sourceLabel, SOURCE } from '../ui/focus.js';

test('opening a session sends focus.set args with source web; the UI\'s "local" is the daemon\'s own name', () => {
  assert.deepEqual(focusArgs({ kind: 'session', id: 's1', host: 'local', name: 'Fix parser' }, 'devbox'), { id: 's1', host: 'devbox', source: 'web', name: 'Fix parser' });
  assert.deepEqual(focusArgs({ kind: 'session', id: 's1', host: 'box-a' }, 'devbox'), { id: 's1', host: 'box-a', source: 'web' });
  assert.equal(focusArgs({ kind: 'session', id: 's1' }, null).host, 'local');
  assert.equal(SOURCE, 'web');
});
test('a window with an agent counts as its session; the manager and plain windows do not', () => {
  assert.equal(targetSessionId({ kind: 'window', sessionId: 'abc' }), 'abc');
  assert.equal(targetSessionId({ kind: 'session', id: 'manager' }), null);
  assert.equal(targetSessionId({ kind: 'window', tmux: 'x:1' }), null);
  assert.equal(focusArgs({ kind: 'window' }, 'devbox'), null);
  assert.equal(focusArgs(null), null);
});
test('a focus event from another surface becomes "Opened in <source>: <name>"', () => {
  const o = focusOffer({ id: 's9', host: 'box-a', source: 'tui', name: 'Build', at: 'x' }, { frontHost: 'devbox' });
  assert.equal(o.text, 'Opened in the terminal: Build');
  assert.deepEqual(o.target, { kind: 'session', id: 's9', host: 'box-a', name: 'Build' });
  const own = focusOffer({ id: 's9', host: 'devbox', source: 'mac' }, { frontHost: 'devbox' });
  assert.equal(own.target.host, 'local', 'the front daemon\'s own name is "local" in the UI');
  assert.equal(own.text, 'Opened in the Mac app: s9');
  assert.equal(focusOffer({ id: 's9', source: 'something-new' }).text, 'Opened in something-new: s9');
});
test('our own events, malformed ones, and the session already open are ignored', () => {
  assert.equal(focusOffer({ id: 's9', source: 'web' }), null);
  assert.equal(focusOffer({}), null); assert.equal(focusOffer(null), null); assert.equal(focusOffer({ id: 5 }), null);
  assert.equal(focusOffer({ id: 's9', host: 'devbox', source: 'tui' }, { current: { kind: 'session', id: 's9', host: 'local' }, frontHost: 'devbox' }), null);
  assert.ok(focusOffer({ id: 's9', host: 'box-a', source: 'tui' }, { current: { kind: 'session', id: 's9', host: 'local' }, frontHost: 'devbox' }), 'same id on another host is another session');
  assert.equal(sourceLabel(undefined), 'another app');
});
test('Open in app', () => {
  assert.equal(appUrl('s1', 'box-a'), 'drover://session/s1?host=box-a');
  assert.equal(appUrl('s1', 'local', 'devbox'), 'drover://session/s1?host=devbox');
  assert.equal(appUrl('s1', 'local', null), 'drover://session/s1');
  assert.equal(appUrl('a b/c', 'box a'), 'drover://session/a%20b%2Fc?host=box%20a');
  assert.equal(appUrl('', 'x'), null);
});
test('an older daemon without focus.set is recognised', () => {
  assert.equal(focusUnsupported(new Error('unknown op: focus.set')), true);
  assert.equal(focusUnsupported(new Error('timeout')), false);
  assert.equal(focusUnsupported(null), false);
});
