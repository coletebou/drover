// The outbound boundary of the Grok bot gateway (core/bots/policy.js, core/bots/tools.js): every string a tool returns
// is cleaned, wherever it comes from. The fleet has many machines, so a home path is shortened whichever machine and
// account it belongs to; the labels a record carries (a feature's repo, a reflection's repo and tags) and the text of a
// failed call are strings that leave too. Fakes only: no daemon, no gateway, no truth file.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// None of this machine's settings or files: a made-up home, and state paths that do not exist.
for (const k of Object.keys(process.env)) if (/^(DROVER|APXW)_/.test(k)) delete process.env[k];
process.env.HOME = '/home/dev';
process.env.DROVER_STATE = '/nonexistent/drover-boundary/state';
process.env.DROVER_CACHE = '/nonexistent/drover-boundary/cache';
process.env.DROVER_EVENTS = '/nonexistent/drover-boundary/events.jsonl';
const policy = await import('../core/bots/policy.js');
const grok = await import('../core/bots/grok.js');
const { botTools } = await import('../core/bots/tools.js');
const { tenantBot } = await import('../core/bots/access.js');
grok._deps.readEvents = async () => [];

const FAKE_KEY = ['sk', 'not-a-real-key-000000'].join('-');
/** A tool of the owner's own bot, over a fake op dispatcher ({ op: args => result }). */
function legacy(ops, calls = []) {
  const dispatch = async (op, args) => { calls.push({ op, args }); if (!ops[op]) throw new Error(`unexpected op ${op}`); return ops[op](args); };
  const list = botTools({ grantId: 'g', clientName: 'test', bot: 'alpha', scopes: ['drover.read', 'drover.write'] }, { dispatch, host: 'box-a' });
  return (name, args = {}) => list.find((t) => t.name === name).run(null, args);
}
const leaks = (v) => JSON.stringify(v).match(/\/(?:home|Users)\/[\w.-]+|sk-not-a-real[\w-]*/g) ?? [];

describe('what leaves for a bot: home paths of every machine', () => {
  test('clean() and cleanId() shorten a home path of any machine and account, not only the gateway\'s own', () => {
    for (const f of [policy.clean, policy.cleanId]) {
      assert.equal(f('see /home/dev/code/x'), 'see ~/code/x', 'this machine');
      assert.equal(f('see /home/robin/code/x'), 'see ~/code/x', 'another Linux account');
      assert.equal(f('see /Users/robin.b/code/x'), 'see ~/code/x', 'a Mac');
      assert.equal(f('cwd=/home/robin'), 'cwd=~');
      assert.equal(f('("/Users/robin", x), then /home/robin.'), '("~", x), then ~.', 'only the path goes, not what follows it');
      assert.equal(f('/home/dev-two/x'), '~/x', 'an account whose name starts with this one\'s');
      assert.equal(f('file:///home/robin/x and box-b:/home/robin/y'), 'file://~/x and box-b:~/y');
      assert.equal(f('{"out":"a\\n/home/robin/x"} cc -I/home/robin/inc \x1b[1;32m/Users/robin'), '{"out":"a\\n~/x"} cc -I~/inc \x1b[1;32m~', 'glued to an escape or a flag');
      assert.equal(f('/mnt/c/Users/robin/x and /var/home/robin/y'), '~/x and ~/y');
    }
  });

  test('text that only looks like a home path stays', () => {
    for (const s of ['https://example.com/home/page', 'src/home/index.js', './home/x', '~/home/x', '/homes/x', '/home/', '/srv/app']) assert.equal(policy.clean(s), s);
  });

  test('a long run of path-like text is read in linear time', () => {
    const t0 = Date.now();
    policy.clean(`/home/${'.'.repeat(200_000)}`); policy.clean('/home'.repeat(40_000));
    assert.ok(Date.now() - t0 < 5000);
  });

  test('a session or hit in a home folder itself has project ~, never the account name', () => {
    assert.equal(policy.sanitizeSession({ id: 's', cwd: '/Users/robin' }).project, '~');
    assert.equal(policy.sanitizeSearchHits([{ kind: 'claude', cwd: '/home/robin/' }])[0].project, '~');
    assert.equal(policy.projectOf('/home/robin/code/webapp'), 'webapp');
  });

  test('drover_fleet and drover_search: what another machine reports carries none of its home paths', async () => {
    const run = legacy({
      'fleet.summary': () => ({ hosts: [{ host: 'box-b', sessions: [{ id: 's1', live: true, engine: 'claude', status: 'busy', name: 'fix /Users/robin/code/webapp', cwd: '/Users/robin', headline: 'editing /Users/robin/notes.md' }] }] }),
      'search.fleet': () => ({ results: [{ kind: 'claude', host: 'box-b', title: 'ls /home/robin', snippet: 'wrote /home/robin/code/webapp/a.js', cwd: '/home/robin/code/webapp', sessionId: 's1' }] }),
    });
    const fleet = await run('drover_fleet'), found = await run('drover_search', { query: 'x' });
    assert.deepEqual([leaks(fleet), leaks(found)], [[], []]);
    assert.equal(found.results[0].snippet, 'wrote ~/code/webapp/a.js');
  });
});

describe('what leaves for a bot: labels and errors', () => {
  test('drover_reflections: repo and tags are cleaned like the title and body', async () => {
    const item = { id: 'r1', kind: 'note', status: 'open', repo: '/home/dev/code/webapp', title: 't', body: 'b', tags: ['ci', `key ${FAKE_KEY}`, 'in /home/dev/code'] };
    const run = legacy({ 'reflections.show': () => item, 'reflections.list': () => ({ items: [item, { id: 'r2', repo: 'webapp', title: 'plain' }] }), 'reflections.search': () => ({ items: [item] }) });
    const shown = await run('drover_reflections', { action: 'show', id: 'r1' });
    const listed = await run('drover_reflections', { action: 'list', repo: 'webapp' });
    const searched = await run('drover_reflections', { action: 'search', query: 'x' });
    assert.deepEqual(leaks([shown, listed, searched]), []);
    assert.deepEqual([shown.repo, shown.tags], ['~/code/webapp', ['ci', 'key [redacted]', 'in ~/code']]);
    assert.deepEqual([listed.items[1].repo, listed.items[1].tags], ['webapp', []]);
  });

  test('drover_features: a repo recorded as a checkout path is shortened, found by its name as before, and its feature is not moved', async () => {
    const calls = [], stored = { fid: 'f1', state: 'in-progress', title: 't', repo: '/home/robin/code/webapp', links: [] };
    const run = legacy({ 'events.state': () => ({ features: [stored] }), 'features.upsert': (a) => ({ fid: a.fid, id: 'e1' }) }, calls);
    const { features } = await run('drover_features', { repo: 'webapp' });
    assert.deepEqual(leaks(features), []);
    assert.equal(features[0].repo, '~/code/webapp');
    await assert.rejects(run('drover_feature_upsert', { fid: 'f1', repo: features[0].repo, state: 'shipped' }), /belongs to ~\/code\/webapp/);
    assert.ok(!calls.some((c) => c.op === 'features.upsert'), 'never rewritten as a repo named ~/...');
  });

  test('a failed call: the error text is cleaned, whatever tool and op it comes from', async () => {
    const fail = () => { throw new Error(`reflections CLI missing: /home/dev/bin/reflections (token=${FAKE_KEY}) on /Users/robin/x`); };
    const run = legacy({ 'reflections.show': fail, 'search.fleet': fail, 'fleet.summary': fail, 'events.append': fail, 'events.state': () => ({ features: [{ fid: 'f1', repo: '/home/dev/code/billing' }] }) });
    for (const [name, args] of [['drover_reflections', { action: 'show', id: 'r1' }], ['drover_search', { query: 'x' }], ['drover_fleet', {}], ['drover_note', { text: 'x' }], ['drover_feature_upsert', { fid: 'f1', repo: 'webapp' }]]) {
      await assert.rejects(run(name, args), (e) => { assert.deepEqual(leaks(e.message), [], name); assert.match(e.message, /CLI missing: ~\/bin|belongs to ~\/code\/billing/); return true; });
    }
    await assert.rejects(run('drover_search', { query: '' }), /^Error: query must be 1 to 300 characters$/, 'a tool\'s own refusals read as before');
  });
});

describe('a native tenant: identities whole, the rest cleaned', () => {
  const bot = tenantBot('a'), mine = '/home/robin/code/webapp', other = '/home/robin/code/billing';
  const grant = { grantId: 'g', bot, scopes: ['drover.read'], resourceAccess: { version: 1, tenant: 'a', bot, requester: 'user:a', projects: [mine], hosts: ['box-a'] } };
  const events = [{ type: 'feature', fid: 'f1', repo: mine, host: 'box-a', title: `in ${mine}/src`, state: 'in-progress' }, { type: 'feature', fid: 'f2', repo: other, host: 'box-a', title: 'theirs' }];
  test('an approved checkout path is returned exactly (it is what the tools take); the same path inside text is shortened', async () => {
    const list = botTools(grant, { host: 'box-a', readEvents: async () => events, dispatch: async () => ({ items: [{ id: 'r1', repo: mine, checkout: mine, host: 'box-a', title: 'ok', tags: ['see /home/robin/x'] }] }) });
    const run = (name, args = {}) => list.find((t) => t.name === name).run(null, args);
    const { features } = await run('drover_features', { repo: mine });
    assert.deepEqual(features.map((f) => [f.fid, f.repo, f.title]), [['f1', mine, 'in ~/code/webapp/src']]);
    const { items } = await run('drover_reflections', { action: 'list', repo: mine });
    assert.deepEqual([items[0].repo, items[0].tags], [mine, ['see ~/x']]);
  });
});
