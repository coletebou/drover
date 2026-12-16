// One identity per session (ui/identity.js): the same primary and secondary text on a strip, in the drawer, on the
// Wall and in a prompt row; a prompt row and the session it opens read alike; every fallback is today's text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityOf, promptIdentity, folderOf, hostShown } from '../ui/identity.js';

test('folder and host', () => {
  assert.equal(folderOf('~/code/app/'), 'app'); assert.equal(folderOf('/'), null); assert.equal(folderOf(null), null);
  assert.equal(hostShown('local', 'laptop'), 'laptop'); assert.equal(hostShown('local', null), null); assert.equal(hostShown('box-a', 'laptop'), 'box-a');
});

test('a strip with the daemon\'s identity: title, then folder · host (· window)', () => {
  const s = { name: 'old name', host: 'box-a', tmux: 'work:3', cwd: '/x/y', identity: { title: 'Tidy the release notes', folder: 'demo-app', host: 'box-a', window: 'work:3' } };
  const i = identityOf(s, { frontHost: 'laptop' });
  assert.equal(i.primary, 'Tidy the release notes');
  assert.equal(i.secondary, 'demo-app · box-a');
  assert.equal(identityOf(s, { window: true }).secondary, 'demo-app · box-a · work:3');
  assert.match(i.tooltip, /Tidy the release notes\ndemo-app · box-a\n\/x\/y/);
});

test('without identity (an older daemon, or a strip built in the browser) it falls back to name, cwd and host', () => {
  const s = { name: 'build', host: 'local', cwd: '~/code/app', tmux: 'work:2' };
  assert.deepEqual([identityOf(s, { frontHost: 'laptop' }).primary, identityOf(s, { frontHost: 'laptop' }).secondary], ['build', 'app · laptop']);
  assert.equal(identityOf(s, { window: true }).secondary, 'app · work:2', 'local with no front name shows no host');
  assert.equal(identityOf({ id: 'abcdef1234567890' }).primary, 'abcdef12');
  assert.equal(identityOf({}).primary, 'session');
  assert.equal(identityOf(null).primary, 'session');
});

test('a prompt row: sessionTitle ?? label, and secondary folder · host', () => {
  const p = { sessionTitle: 'Fix the parser', label: 'work', cwd: '~/code/parser', host: 'box-a', project: 'parser' };
  assert.equal(promptIdentity(p).primary, 'Fix the parser');
  assert.equal(promptIdentity(p).secondary, 'parser · box-a');
  assert.equal(promptIdentity({ ...p, sessionTitle: undefined }).primary, 'work');
  assert.equal(promptIdentity({ label: null, project: 'parser' }).primary, 'parser');
  assert.equal(promptIdentity({}).primary, 'prompt');
});

test('a prompt row and the session it opens read the same', () => {
  const strip = { name: 'Fix the parser', host: 'box-a', cwd: '~/code/parser', tmux: 'work:2', identity: { title: 'Fix the parser', folder: 'parser', host: 'box-a', window: 'work:2' } };
  const prompt = { sessionTitle: 'Fix the parser', label: 'work', cwd: '~/code/parser', host: 'box-a' };
  const a = identityOf(strip, { window: true }); const b = promptIdentity(prompt, { strip, window: true });
  assert.deepEqual([b.primary, b.secondary], [a.primary, a.secondary]);
  // the daemon could not name the session: the board strip does
  const c = promptIdentity({ label: 'work', cwd: '~/code/parser', host: 'box-a' }, { strip, window: true });
  assert.equal(c.primary, 'Fix the parser');
  // the identity the daemon sent on the prompt wins over the label
  assert.equal(promptIdentity({ identity: { title: 'T', folder: 'f', host: 'h' }, label: 'l' }).secondary, 'f · h');
});

test('a route that is not a string is not a host name', () => {
  assert.equal(promptIdentity({ label: 'l', route: { kind: 'ssh' }, host: 'box-a' }).host, 'box-a');
  assert.equal(promptIdentity({ label: 'l', route: 'box-b', host: 'box-a' }).host, 'box-b');
});
