// The outbound boundary of the Grok bot gateway (core/bots/policy.js, core/bots/tools.js): every string a tool returns
// is cleaned, wherever it comes from. The fleet has many machines, so a home path is shortened whichever machine and
// account it belongs to, after the redactor saw it whole; the labels a record carries (a feature's repo, a reflection's repo and tags) and the text of a
// failed call are strings that leave too. What a bot asks the owner to approve keeps its paths (core/bots/approvals.js):
// two accounts' homes are two requests. Fakes only: no daemon, no gateway, no truth file.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
const approvals = await import('../core/bots/approvals.js');
const { redactSecrets } = await import('../core/redact.js');
grok._deps.readEvents = async () => [];

const FAKE_KEY = ['sk', 'not-a-real-key-000000'].join('-');
/** A tool of the owner's own bot, over a fake op dispatcher ({ op: args => result }). */
function legacy(ops, calls = []) {
  const dispatch = async (op, args) => { calls.push({ op, args }); if (!ops[op]) throw new Error(`unexpected op ${op}`); return ops[op](args); };
  const list = botTools({ grantId: 'g', clientName: 'test', bot: 'alpha', scopes: ['drover.read', 'drover.write'] }, { dispatch, host: 'box-a' });
  return (name, args = {}) => list.find((t) => t.name === name).run(null, args);
}
/** A string as the tools return prose (a hit's snippet), and as they return a label (a tag). */
const prose = (s) => policy.sanitizeSearchHits([{ kind: 'claude', snippet: s }])[0].snippet;
const label = (s) => policy.cleanLabels([s])[0];
/** The cleaning of what is stored, sent to a routine or put to the owner: this machine's home as ~, then the redactor. */
const ownHomeOnly = (s, opts) => redactSecrets(s.replace(/\/home\/dev(?=\/|\b)/g, '~'), opts);
const leaks = (v) => JSON.stringify(v).match(/\/(?:home|Users)\/[\w.-]+|sk-not-a-real[\w-]*/g) ?? [];

describe('what leaves for a bot: home paths of every machine', () => {
  test('a home path of any machine and account is shortened, not only the gateway\'s own', () => {
    for (const f of [prose, label]) {
      assert.equal(f('see /home/dev/code/x'), 'see ~/code/x', 'this machine');
      assert.equal(f('see /home/dev, in /home/dev.'), 'see ~, in ~.');
      assert.equal(f('see /home/robin/code/x'), 'see ~/code/x', 'another Linux account');
      assert.equal(f('see /Users/robin.b/code/x and /Users/robin.'), 'see ~/code/x and ~.', 'a Mac');
      assert.equal(f('see /Users/Robin Smith/x'), 'see ~/x', 'a folder name with a space');
      assert.equal(f('see /home/dev-two/x'), 'see ~/x', 'an account whose name starts with this one\'s');
      assert.equal(f('file:///home/robin/x and box-b:/home/robin/y'), 'file://~/x and box-b:~/y');
      assert.equal(f('{"out":"a\\n/home/robin/x"} cc -I/home/robin/inc \x1b[1;32m/Users/robin'), '{"out":"a\\n~/x"} cc -I~/inc \x1b[1;32m~', 'glued to an escape or a flag');
      assert.equal(f('/mnt/c/Users/robin/x and /var/home/robin'), '~/x and ~');
    }
  });

  test('a home folder with nothing after it is shortened where the text says it is a folder', () => {
    for (const [s, want] of [['cwd=/home/robin', 'cwd=~'], ['cd /home/robin && ls', 'cd ~ && ls'], ['{"cwd":"/home/robin"}', '{"cwd":"~"}'], ['robin@box-b:/home/robin$', 'robin@box-b:~$']]) assert.equal(prose(s), want);
  });

  test('a capitalized word after a Mac home is part of its name only right before a slash', () => {
    assert.equal(prose('open /Users/Robin Smith/x'), 'open ~/x');
    assert.equal(prose('see /Users/robin Then Fix/next'), 'see ~ Then Fix/next');
  });

  test('web routes and other text that only looks like a home path stay', () => {
    for (const s of ['https://example.com/home/page', 'https://example.com/home/page/2', 'http://localhost:3000/home/feed', 'src/home/index.js', './home/x', '~/home/x', '/homes/x', '/home/', '/srv/app',
      'GET /home/page 200', 'POST /home/settings/profile', 'GET /Users/42', 'router.push("/home/feed")', "to='/home/feed'", 'open /home/feed now', '/login?next=/home/feed']) assert.equal(prose(s), s);
  });

  test('no token the redactor hides shows because the path before it got shorter (5,000 fixed-seed strings)', () => {
    let seed = 20261225;
    const rnd = (n) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
    const pick = (xs) => xs[rnd(xs.length)];
    const LOWER = 'abcdefghijklmnopqrstuvwxyz', BASE62 = `0123456789${LOWER}${LOWER.toUpperCase()}`;
    const alphabets = ['0123456789abcdef', BASE62, `${BASE62}-_`];
    const shown = [[], []], left = [];
    for (let i = 0; i < 5000; i++) {
      const from = pick(alphabets), token = Array.from({ length: 12 + rnd(29) }, () => from[rnd(from.length)]).join('');
      const home = pick(['/home/robin', '/Users/robin', '/Users/robin.b', '/home/dev-two', '/var/home/robin', '/home/dev']);
      const s = `${pick(['', 'cat ', 'cwd=', 'box-b:', '-I', '"'])}${home}/${pick(['', 'keys/', 'code/webapp/', '.cache/'])}${token}${pick(['', ' ok', '/x'])}`;
      const outs = [prose(s), label(s)];
      [ownHomeOnly(s), ownHomeOnly(s, { hexSafe: true })].forEach((was, k) => { if (outs[k].includes(token) && !was.includes(token)) shown[k].push(s); });
      if (outs.some((o) => /robin|dev/.test(o))) left.push(s);
    }
    assert.deepEqual([shown[0].length, shown[1].length, left.length], [0, 0, 0], [...shown.flat(), ...left].slice(0, 3).join('\n'));
  });

  test('a long run of path-like text is read in linear time', () => {
    const t0 = Date.now();
    for (const s of [`/home/${'.'.repeat(200_000)}`, '/home'.repeat(40_000), `/Users/${'A '.repeat(100_000)}`, '/home/a/b '.repeat(20_000)]) prose(s);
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

  test('a label that is a sentence keeps its words; one that is a path loses the account name', () => {
    assert.deepEqual(policy.cleanLabels(['/home/page is broken', '/home/robin', '/home/robin/code/webapp']), ['/home/page is broken', '~', '~/code/webapp']);
  });

  test('a feature without a repo says so: null, not a missing field', () => {
    assert.equal(policy.sanitizeFeatures([{ fid: 'f1', repo: null }])[0].repo, null);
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

describe('what a bot asks the owner to approve, and what is sent to its routine: paths of other accounts whole', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'drover-boundary-'));
    Object.assign(approvals._deps, { file: () => path.join(dir, 'approvals.json'), append: async () => ({}), emit: async () => [], send: async () => ({}), host: () => 'box-a' });
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('requests that differ only in whose home they name are different requests, and the owner sees which', async () => {
    const a = await approvals.request('alpha', { question: 'Delete /home/alice/data on box-b?' });
    const b = await approvals.request('alpha', { question: 'Delete /home/bob/data on box-b?' });
    assert.deepEqual([a.created, b.created, a.item.id === b.item.id], [true, true, false]);
    assert.deepEqual([a.item.question, b.item.question], ['Delete /home/alice/data on box-b?', 'Delete /home/bob/data on box-b?']);
    const again = await approvals.request('alpha', { question: 'Delete /home/bob/data on box-b?' });
    assert.deepEqual([again.created, again.item.id], [false, b.item.id], 'the same request is still the same');
    const c = await approvals.request('alpha', { question: 'Go?', details: 'rm -r /Users/alice/x' }), d = await approvals.request('alpha', { question: 'Go?', details: 'rm -r /Users/bob/x' });
    assert.notEqual(c.item.id, d.item.id, 'in the details too');
  });

  test('options may differ only in whose home they name', () => {
    assert.deepEqual(approvals.normalizeOptions(['/home/alice', '/home/bob']).map((o) => o.label), ['/home/alice', '/home/bob']);
  });

  test('clean() and cleanId() shorten this machine\'s home only, before the redactor', () => {
    for (const s of ['Delete /home/alice/data on box-b?', 'in /home/dev/code and /home/dev-two/x', '/Users/bob', `/home/robin/keys/${['Zk3v9Qp1Lm', '8Rt2Xw7Yb4'].join('')}`, `key ${FAKE_KEY} at /home/dev`]) {
      assert.equal(policy.clean(s), ownHomeOnly(s));
      assert.equal(policy.cleanId(s), ownHomeOnly(s, { hexSafe: true }));
    }
  });
});
