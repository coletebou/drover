// OpenClaw transcripts in the search index (kind openclaw, core/search/openclaw-source.js): only allowlisted state dirs
// are opened (a tenant beside the owner's never is), windows are read incrementally from SQLite (zstd events too), a
// store that cannot be listed keeps what was indexed, a hit opens with sessions.transcript, and neither a tenant
// search nor a Grok bot's search reaches them. Also: Grok bot status reports in the truth file, marked untrusted.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, rename, symlink, realpath } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { Store } = await import('../core/search/store.js');
const { Indexer } = await import('../core/search/indexer.js');
const { search } = await import('../core/search/query.js');
const oc = await import('../core/search/openclaw-source.js');
const { walEvent } = await import('../core/search/extract.js');
const { resumeHint } = await import('../core/search/format.js');

let dir, tenants, owner, stranger, managerDir, store;
const T0 = Date.parse('2026-11-20T10:00:00Z');
const ts = (n) => new Date(T0 + n * 1000).toISOString();

/** An OpenClaw state dir with one agent store holding the given windows: { [sid]: { key, name, events: [obj | {zstd: obj}] } }. */
async function makeStateDir(root, windows, agent = 'main') {
  const file = path.join(root, 'agents', agent, 'agent', 'openclaw-agent.sqlite');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(path.join(root, 'openclaw.json'), '{}');
  const db = new DatabaseSync(file);
  db.exec(`create table if not exists session_nodes (session_key text primary key, created_via text, label text);
    create table if not exists session_windows (session_id text primary key, session_key text, created_at integer, display_name text);
    create table if not exists transcript_events (session_id text, seq integer, event_json text, created_at integer, event_zstd blob, event_utf8_bytes integer, primary key (session_id, seq));`);
  appendEvents(db, windows);
  db.close();
  return file;
}
function appendEvents(db, windows) {
  const win = db.prepare('insert or ignore into session_windows (session_id, session_key, created_at, display_name) values (?, ?, ?, ?)');
  const ev = db.prepare('insert into transcript_events (session_id, seq, event_json, created_at, event_zstd, event_utf8_bytes) values (?, ?, ?, ?, ?, ?)');
  const last = db.prepare('select coalesce(max(seq), 0) as n from transcript_events where session_id = ?');
  for (const [sid, w] of Object.entries(windows)) {
    win.run(sid, w.key, T0, w.name ?? null);
    let seq = last.get(sid).n;
    for (const e of w.events) {
      const zstd = Boolean(e.zstd), j = JSON.stringify(e.zstd ?? e);
      seq++;
      ev.run(sid, seq, zstd ? null : j, T0 + seq * 1000, zstd ? zlib.zstdCompressSync(Buffer.from(j)) : null, zstd ? Buffer.byteLength(j) : null);
    }
  }
}
const user = (text, n = 1) => ({ type: 'message', timestamp: ts(n), message: { role: 'user', content: text } });
const said = (text, n = 2) => ({ type: 'message', timestamp: ts(n), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const call = (name, args, n = 3) => ({ type: 'message', timestamp: ts(n), message: { role: 'assistant', content: [{ type: 'toolCall', id: `c${n}`, name, arguments: args }] } });
const result = (text, n = 4) => ({ type: 'message', timestamp: ts(n), message: { role: 'toolResult', toolCallId: `c${n - 1}`, content: [{ type: 'text', text }] } });

const ownerFile = () => path.join(owner, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
const indexerFor = (env) => new Indexer({ store, embedder: null, env, roots: { claude: null, codex: null, wal: null, openclaw: async () => oc.openclawDirs(env, { managerDir }) } });
const chunkTexts = () => store.db.prepare("SELECT text FROM chunks WHERE kind = 'openclaw' ORDER BY id").all().map((r) => r.text);

before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'drover-openclaw-')));
  tenants = path.join(dir, 'tenants');
  owner = path.join(tenants, 'owner', 'openclaw');
  stranger = path.join(tenants, 'stranger', 'openclaw');
  managerDir = path.join(dir, 'manager-state');
  await makeStateDir(owner, {
    'w-dm': { key: 'agent:main:imessage:direct:1', name: 'Owner DM', events: [
      { type: 'session', id: 'w-dm' },
      user('lets get the albatross storefront making money this month', 1),
      said('On it: checkout first, then the ad drafts.', 2),
      call('exec', { command: 'curl -s https://example.test/health' }, 3),
      result('tool output that is never indexed: pelican', 4),
      said('NO_REPLY', 5),
      { zstd: said('compressed reply about the cormorant ledger', 6) },
      { type: 'compaction', timestamp: ts(7), summary: '## Goal\nRaise revenue for the albatross storefront.' },
      { type: 'custom', customType: 'model-snapshot' },
    ] },
  });
  await makeStateDir(stranger, { 'w-private': { key: 'agent:main:imessage:direct:2', events: [user('stranger secret about the narwhal', 1)] } });
  await makeStateDir(managerDir, { 'w-mgr': { key: 'agent:main:openai-user:drover:owner', events: [user('manager asked about the puffin queue', 1)] } });
  // What an agent with a shell in the owner's dir could plant to reach the stranger: a symlinked store, a symlinked
  // agent dir, a symlinked agent/ dir, and a real store whose -wal is a symlink.
  const strangerStore = path.join(stranger, 'agents', 'main', 'agent', 'openclaw-agent.sqlite');
  await mkdir(path.join(owner, 'agents', 'planted', 'agent'), { recursive: true });
  await symlink(strangerStore, path.join(owner, 'agents', 'planted', 'agent', 'openclaw-agent.sqlite'));
  await symlink(path.join(stranger, 'agents', 'main'), path.join(owner, 'agents', 'linked'));
  await mkdir(path.join(owner, 'agents', 'inner'), { recursive: true });
  await symlink(path.join(stranger, 'agents', 'main', 'agent'), path.join(owner, 'agents', 'inner', 'agent'));
  await makeStateDir(owner, { 'w-side': { key: 'k', events: [user('sidecar words', 1)] } }, 'sidecar');
  await symlink(strangerStore, path.join(owner, 'agents', 'sidecar', 'agent', 'openclaw-agent.sqlite-wal'));
  store = new Store(path.join(dir, 'index.sqlite'));
});
after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

describe('the OpenClaw state-dir allowlist', () => {
  test('explicit dirs only: label=dir, ~ expanded, duplicates once, the manager first unless turned off', () => {
    const env = { HOME: dir, DROVER_SEARCH_OPENCLAW: `mine=${owner} | ${owner} | ~/tenants/stranger/openclaw` };
    const got = oc.openclawDirs(env, { managerDir });
    assert.deepEqual(got.map((d) => [d.dir, d.label, d.from]), [[managerDir, 'manager', 'manager'], [owner, 'mine', 'env'], [stranger, 'stranger', 'env']]);
    assert.deepEqual(oc.openclawDirs({ ...env, DROVER_SEARCH_OPENCLAW_MANAGER: 'off' }, { managerDir }).map((d) => d.label), ['mine', 'stranger']);
    assert.deepEqual(oc.openclawDirs({ DROVER_SEARCH_OPENCLAW: 'off' }).length, 0);
    assert.deepEqual(oc.openclawDirs({}).length, 0);
  });

  test('a directory of tenants, a glob, a relative path, the root or a bad label is refused, never walked', () => {
    const got = oc.openclawDirs({ DROVER_SEARCH_OPENCLAW: `${tenants}|${tenants}/*/openclaw|tenants/owner/openclaw|/|bad label=${owner}` });
    assert.equal(got.length, 0);
    assert.deepEqual(got.rejected.map((r) => r.reason.split(' ')[0]), ['no', 'globs', 'not', 'the', 'label']);
  });

  test('no symlink below a named dir is followed: a planted store, agent dir, agent/ dir or -wal is not a store', () => {
    assert.deepEqual(oc.storesOf(owner).map((x) => x.agent), ['main']);
    assert.deepEqual(oc.storesOf(stranger).map((x) => x.agent), ['main']);
  });

  test('a state dir is named by its own name, or its parent when it is called openclaw', () => {
    assert.equal(oc.dirLabel('/srv/tenants/owner/openclaw'), 'owner');
    assert.equal(oc.dirLabel('/home/u/.openclaw'), 'u');
    assert.equal(oc.dirLabel('/home/u/.openclaw-manager'), 'openclaw-manager');
  });
});

describe('indexing OpenClaw windows', () => {
  const env = () => ({ HOME: '/nonexistent', DROVER_SEARCH_OPENCLAW: `mine=${owner}`, DROVER_SEARCH_OPENCLAW_MANAGER: 'off' });

  test('the allowlisted window is read: user and assistant text, a zstd event, a compaction summary, calls as commands; silence and tool output left out', async () => {
    const idx = indexerFor(env());
    const r = await idx.tick({ embed: false });
    assert.ok(r.added > 0, JSON.stringify({ r, oc: idx.status().openclaw, err: idx.state.lastError }));
    const rows = store.db.prepare("SELECT role, text, session_id, project, cwd, title FROM chunks WHERE kind = 'openclaw' ORDER BY id").all();
    assert.deepEqual(rows.map((x) => x.role), ['user', 'assistant', 'command', 'assistant', 'summary']);
    assert.match(rows[2].text, /^exec: /);
    assert.ok(rows.every((x) => x.session_id === 'openclaw:w-dm' && x.project === 'mine/main' && x.cwd === null && x.title === 'Owner DM'));
    const all = chunkTexts().join('\n');
    assert.match(all, /cormorant ledger/);
    assert.doesNotMatch(all, /pelican|NO_REPLY/);
  });

  test('a tenant that is not allowlisted is never opened: no source, no chunk', () => {
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM sources WHERE path LIKE ?').get(`%${path.sep}stranger${path.sep}%`).n, 0);
    assert.doesNotMatch(chunkTexts().join('\n'), /narwhal/);
  });

  test('an unchanged window is not read again; new events are read from where the last pass stopped', async () => {
    const before = chunkTexts().length;
    assert.equal((await indexerFor(env()).tick({ embed: false })).changed, 0);
    const db = new DatabaseSync(ownerFile());
    appendEvents(db, { 'w-dm': { key: 'agent:main:imessage:direct:1', events: [user('one more thing about the gannet invoices', 9)] } });
    db.close();
    const r = await indexerFor(env()).tick({ embed: false });
    assert.equal(r.changed, 1);
    assert.equal(chunkTexts().length, before + 1);
    assert.match(chunkTexts().at(-1), /gannet invoices/);
  });

  test('a store that cannot be listed keeps every window it had; it is not mistaken for deleted', async () => {
    const before = chunkTexts().length;
    const aside = ownerFile() + '.aside';
    await rename(ownerFile(), aside);
    await writeFile(ownerFile(), 'not a database');
    try {
      const idx = indexerFor(env());
      const r = await idx.tick({ embed: false });
      assert.equal(r.purged, 0);
      assert.equal(chunkTexts().length, before);
      assert.deepEqual(idx.status().openclaw.failed, [ownerFile()]);
    } finally { await rm(ownerFile()); await rename(aside, ownerFile()); }
  });

  test('a search finds the window with an id sessions.transcript opens; a checkout-scoped (tenant) search never does', async () => {
    const hits = (await search(store, null, { query: 'albatross storefront', mode: 'keyword', kinds: ['openclaw'] })).results;
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].kind, 'openclaw');
    assert.equal(hits[0].sessionId, 'openclaw:w-dm');
    assert.equal(resumeHint({ kind: 'openclaw', sessionId: 'openclaw:w-dm', host: 'box-a' }), 'drover transcript openclaw:w-dm --host box-a');
    const scoped = (await search(store, null, { query: 'albatross storefront', mode: 'keyword', repoIdentity: '/home/u/code/webapp' })).results;
    assert.equal(scoped.length, 0);
    // A kind this index does not know (one a newer peer added) matches nothing, never every kind.
    assert.equal((await search(store, null, { query: 'albatross storefront', mode: 'keyword', kinds: ['some-future-kind'] })).results.length, 0);
  });

  test('turning the kind off, or dropping a dir from the allowlist, forgets its windows', async () => {
    const r = await indexerFor({ ...env(), DROVER_SEARCH_OPENCLAW: 'off' }).tick({ embed: false });
    assert.ok(r.purged >= 1);
    assert.equal(chunkTexts().length, 0);
    await indexerFor(env()).tick({ embed: false });
    assert.ok(chunkTexts().length > 0);
    await indexerFor({ ...env(), DROVER_SEARCH_KINDS: 'claude,codex' }).tick({ embed: false });
    assert.equal(chunkTexts().length, 0);
  });

  test("the host's own manager is indexed by default, labelled manager", async () => {
    await indexerFor({ HOME: '/nonexistent' }).tick({ embed: false });
    const rows = store.db.prepare("SELECT project, text FROM chunks WHERE kind = 'openclaw'").all();
    assert.deepEqual(rows.map((x) => x.project), ['manager/main']);
    assert.match(rows[0].text, /puffin queue/);
  });
});

describe('Grok bots in the truth file', () => {
  test("a bot's status report is indexed in its thread, and words a bot wrote are marked untrusted", () => {
    const s = walEvent({ id: 'e1', ts: 't', type: 'status', actor: 'grok:alpha', source: 'grok:alpha', untrusted: true, state: 'working', task: 'fleet check', summary: 'mini disk 5 GiB free' });
    assert.deepEqual(s, { id: 'e1', ts: 't', role: 'status', text: '[untrusted: grok:alpha] mini disk 5 GiB free\nfleet check', title: 'status from grok:alpha: working', sessionId: 'grok:alpha' });
    const c = walEvent({ id: 'e2', type: 'chat', from: 'grok:alpha', to: { id: 'grok:alpha' }, source: 'grok:alpha', untrusted: true, text: 'connected' });
    assert.equal(c.text, '[untrusted: grok:alpha] connected');
    // The owner's own chat stays as written, and a mark already there is not doubled.
    assert.equal(walEvent({ id: 'e3', type: 'chat', from: 'owner', text: 'hello' }).text, 'hello');
    assert.equal(walEvent({ id: 'e4', type: 'note', untrusted: true, source: 'grok:alpha', text: '[untrusted: grok:alpha] x' }).text, '[untrusted: grok:alpha] x');
  });

  test('events the index saw before it covered status reports are read again once, without duplicating the rest', async () => {
    const wal = path.join(dir, 'drover-events.jsonl');
    await writeFile(wal, [
      { id: 'n1', ts: ts(1), type: 'note', about: 'deploy', text: 'osprey rollout done' },
      { id: 's1', ts: ts(2), type: 'status', actor: 'grok:alpha', source: 'grok:alpha', untrusted: true, state: 'working', summary: 'kittiwake disk check' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const s2 = new Store(path.join(dir, 'wal-index.sqlite'));
    try {
      const idx = new Indexer({ store: s2, embedder: null, env: { HOME: '/nonexistent', DROVER_SEARCH_KINDS: 'wal' }, roots: { claude: null, codex: null, wal, openclaw: null } });
      await idx.tick({ embed: false });
      const texts = () => s2.db.prepare("SELECT role, text FROM chunks WHERE kind = 'wal' ORDER BY role").all();
      assert.deepEqual(texts().map((r) => r.role), ['note', 'status']);
      // As an index built before status reports were covered left it: the status event seen, its chunk never made.
      s2.db.prepare("DELETE FROM chunks WHERE role = 'status'").run();
      s2.setMeta('wal_xv', '1');
      await idx.tick({ embed: false });
      assert.deepEqual(texts().map((r) => r.role), ['note', 'status']);
      assert.match(texts()[1].text, /^\[untrusted: grok:alpha\] kittiwake/);
      await idx.tick({ embed: false });
      assert.equal(texts().length, 2);
    } finally { s2.close(); }
  });

  test("a Grok bot's own search never reaches OpenClaw conversations", async () => {
    const { botTools } = await import('../core/bots/tools.js');
    let asked = null;
    const tools = botTools({ grantId: 'g', clientId: 'c', clientName: 'Grok Bot', bot: 'alpha', scopes: ['drover.read'] }, { dispatch: async (op, args) => { asked = { op, args }; return { results: [] }; }, host: 'box-a' });
    const t = tools.find((x) => x.name === 'drover_search');
    assert.ok(!t.inputSchema.properties.kinds.items.enum.includes('openclaw'));
    await t.run(null, { query: 'albatross' });
    assert.equal(asked.op, 'search.fleet');
    assert.ok(!asked.args.kinds.includes('openclaw'));
    // Asking for it, or for a kind search does not know (which would search every kind), is refused at run time.
    for (const kinds of [['openclaw'], ['not-a-kind'], ['wal', 'openclaw']]) {
      asked = null;
      await assert.rejects(t.run(null, { query: 'albatross', kinds }), /kinds must be among/);
      assert.equal(asked, null);
    }
  });

  test('a hit of a kind a bot may not see is dropped even if a peer returns one', async () => {
    const { botTools } = await import('../core/bots/tools.js');
    const fake = { results: [{ kind: 'openclaw', sessionId: 'openclaw:w-dm', snippet: 'private' }, { kind: 'wal', sessionId: null, snippet: 'public note', role: 'note' }] };
    const tools = botTools({ grantId: 'g', clientId: 'c', clientName: 'Grok Bot', bot: 'alpha', scopes: ['drover.read'] }, { dispatch: async () => fake, host: 'box-a' });
    const r = await tools.find((x) => x.name === 'drover_search').run(null, { query: 'anything' });
    assert.deepEqual(r.results.map((h) => h.kind), ['wal']);
  });
});
