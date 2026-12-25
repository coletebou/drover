// core/docker.js: images that share a tag. A rebuild moves the tag to a new image, but only the containers compose
// recreates run it; the others keep the old image under the same name. What a container runs is its image id, so the
// stale-image check has to judge every container by that. docker and git are canned here; nothing real is called.
import './isolate-cache.js';
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';

const d = await import('../core/docker.js');
const { isWarning } = await import('../ui/stacks-text.js');
const real = { ...d._deps };
const restore = () => { Object.assign(d._deps, real); d._reset(); };

const DOCKER = process.execPath;   // any executable file: _deps.run is replaced, so it never starts
const WD = '/home/dev/code/webapp', HEAD = '1'.repeat(40), HEAD_AT = '2026-10-20T12:00:00Z';
const OLD = `sha256:${'a'.repeat(64)}`, NEW = `sha256:${'b'.repeat(64)}`, OLDER = `sha256:${'c'.repeat(64)}`, UNDATED = `sha256:${'d'.repeat(64)}`;
const BUILT = { [OLDER]: '2026-10-15T09:00:00Z', [OLD]: '2026-10-18T09:00:00Z', [NEW]: '2026-10-20T13:00:00Z', [UNDATED]: '' };   // NEW is after the HEAD commit
const bind = (dir) => ({ Type: 'bind', Source: `${WD}/${dir}`, Destination: `/app/${dir}`, RW: true });
const SRC = [bind('src')];

let seq = 0;
/** One running compose container of webapp as docker inspect prints it (INSPECT_FORMAT). */
const container = (service, imageId, { image = 'webapp-app', number = 1, mounts = [], status = 'running' } = {}) => ({
  id: (++seq).toString(16).padStart(12, '0').padEnd(64, 'c'), name: `/webapp-${service}-${number}`, created: '2026-10-20T13:05:00Z', image, imageId,
  labels: { 'com.docker.compose.project': 'webapp', 'com.docker.compose.service': service, 'com.docker.compose.oneoff': 'False', 'com.docker.compose.container-number': String(number), 'com.docker.compose.project.working_dir': WD },
  status, exitCode: 0, error: '', startedAt: '2026-10-20T13:05:01Z', finishedAt: '0001-01-01T00:00:00Z', oomKilled: false, health: null, restartCount: 0, restartPolicy: 'no', ports: {}, mounts,
});

/** The webapp stack's code line, from a docker holding these containers and a checkout whose HEAD is HEAD_AT. */
async function codeOf(raws) {
  restore();
  const ok = (stdout) => ({ code: 0, signal: null, stdout, stderr: '', truncated: false, timedOut: false });
  Object.assign(d._deps, {
    env: () => ({ HOME: '/home/dev', DROVER_DOCKER: DOCKER, PATH: '' }), host: () => 'box-a',
    exists: (p) => p === WD || p.startsWith(`${WD}/`),
    stat: (p) => (p === DOCKER ? statSync(DOCKER) : p.startsWith(`${WD}/`) ? { isDirectory: () => true, isFile: () => false } : null),
    run: async (file, argv) => {
      if (file === 'git') {
        const a = argv.slice(argv.indexOf('-C') + 2);
        if (a[0] === 'rev-parse') return ok(`${WD}\n${WD}/.git\n${WD}/.git\n`);
        if (a[0] === 'status') return ok(`# branch.oid ${HEAD}\0# branch.head topic\0`);
        if (a[0] === 'log') return ok(`${HEAD}\0${Date.parse(HEAD_AT) / 1000}\0feat: search\n`);
        return { ...ok(''), code: 128 };
      }
      assert.equal(file, DOCKER);
      if (argv[0] === 'ps') return ok(`${raws.map((r) => r.id).join('\n')}\n`);
      if (argv[0] === 'container') return ok(`${raws.map((r) => JSON.stringify(r)).join('\n')}\n`);
      if (argv[0] === 'image') return ok(`${argv.slice(4).map((id) => JSON.stringify({ id, created: BUILT[id], tags: [], labels: { 'com.docker.compose.project': 'webapp' } })).join('\n')}\n`);
      if (argv[0] === 'version') return ok('29.8.1\n');
      throw new Error(`unexpected docker ${argv.join(' ')}`);
    },
  });
  const r = await d.stacks({});
  return r.stacks.find((s) => s.project === 'webapp').code;
}
const staleOf = (code) => code.images.staleNotMounted.map((x) => [x.image, x.created, x.services]);

describe('stale images are judged by the image each container runs', () => {
  beforeEach(restore);
  after(restore);

  test('services sharing a tag: the one still on the old image is stale, whichever service comes first', async () => {
    for (const [fresh, old] of [['api', 'worker'], ['worker', 'api']]) {
      const code = await codeOf([container(fresh, NEW), container(old, OLD)]);
      assert.deepEqual(staleOf(code), [['webapp-app', BUILT[OLD], [old]]], `${old} was not recreated after the rebuild, ${fresh} was`);
      assert.equal(code.images.built, 2); assert.equal(code.images.stale, 1); assert.equal(code.images.oldest, BUILT[OLD]);
    }
  });

  test('replicas of one service: an old one behind a recreated one is stale', async () => {
    for (const ids of [[NEW, OLD], [OLD, NEW]]) {
      const code = await codeOf(ids.map((id, i) => container('worker', id, { number: i + 1 })));
      assert.deepEqual(staleOf(code), [['webapp-app', BUILT[OLD], ['worker']]]);
    }
  });

  test('a service that mounts the source does not hide or excuse an old image under the same tag', async () => {
    const code = await codeOf([container('api', NEW, { mounts: SRC }), container('worker', OLD)]);
    assert.deepEqual(staleOf(code), [['webapp-app', BUILT[OLD], ['worker']]]);
    assert.equal(code.images.staleFromTree, 0);
  });

  test('one image shared by services and replicas is one built image, each service named once', async () => {
    const old = await codeOf([container('api', OLD), container('worker', OLD), container('worker', OLD, { number: 2 })]);
    assert.equal(old.images.built, 1);
    assert.deepEqual(staleOf(old), [['webapp-app', BUILT[OLD], ['api', 'worker']]]);
    const fresh = await codeOf([container('api', NEW), container('worker', NEW)]);
    assert.deepEqual([fresh.images.built, fresh.images.stale, staleOf(fresh)], [1, 0, []]);
  });

  test('replicas on two old images come in one order, however docker lists them', async () => {
    const want = [['webapp-app', BUILT[OLDER], ['worker']], ['webapp-app', BUILT[OLD], ['worker']], ['webapp-ml', BUILT[OLD], ['ranker']]];
    const all = [container('worker', OLD), container('worker', OLDER, { number: 2 }), container('ranker', OLD, { image: 'webapp-ml' })];
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) assert.deepEqual(staleOf(await codeOf(order.map((i) => all[i]))), want, order.join());
  });

  test('an exited leftover beside a running container of its service is not judged; an exited job on its own is', async () => {
    const left = await codeOf([container('worker', OLD, { status: 'exited' }), container('worker', NEW, { number: 2 })]);
    assert.deepEqual([left.images.built, left.images.stale, left.notes], [1, 0, []]);
    const job = await codeOf([container('migrate', OLD, { status: 'exited' }), container('api', NEW)]);
    assert.deepEqual(staleOf(job), [['webapp-app', BUILT[OLD], ['migrate']]]);
  });

  test('dead is a leftover like exited, and a restarting container is in use like a running one', async () => {
    for (const [gone, live] of [['dead', 'running'], ['exited', 'restarting'], ['dead', 'restarting']]) {
      const code = await codeOf([container('worker', OLD, { status: gone }), container('worker', NEW, { number: 2, status: live })]);
      assert.deepEqual([code.images.built, code.images.stale, code.notes], [1, 0, []], `${gone} beside ${live}`);
    }
    const looping = await codeOf([container('worker', OLD, { status: 'restarting' }), container('worker', NEW, { number: 2, status: 'exited' })]);
    assert.deepEqual(staleOf(looping), [['webapp-app', BUILT[OLD], ['worker']]], 'the one in use is judged');
  });

  test('mounting the source is a fact of a container, not of its service', async () => {
    const mixed = await codeOf([container('worker', NEW, { mounts: SRC }), container('worker', OLD, { number: 2 })]);
    assert.deepEqual([mixed.images.staleFromTree, staleOf(mixed)], [0, [['webapp-app', BUILT[OLD], ['worker']]]]);
    const shared = await codeOf([container('api', OLD, { mounts: SRC }), container('worker', OLD)]);
    assert.deepEqual(staleOf(shared), [['webapp-app', BUILT[OLD], ['worker']]], 'api runs the working tree, so only worker is named');
    const both = await codeOf([container('worker', NEW), container('worker', OLD, { number: 2, mounts: SRC })]);
    assert.deepEqual([both.images.staleFromTree, staleOf(both)], [1, []]);
    assert.match(both.notes.join('\n'), /^1 built image predates HEAD 1111111111; its services bind-mount the working tree/);
  });

  test('past the cap on bind directories, a mount of one already seen still counts', async () => {
    const many = Array.from({ length: 250 }, (_, i) => bind(`data${i}`));
    const code = await codeOf([container('api', OLD, { mounts: [...SRC, ...many] }), container('worker', OLD, { mounts: SRC })]);
    assert.deepEqual([code.images.staleFromTree, code.fromTree, staleOf(code)], [1, 2, []]);
  });
});

describe('the stale-image note names the services and the remedy that works', () => {
  beforeEach(restore);
  after(restore);
  const noteOf = async (raws) => { const { notes } = await codeOf(raws); assert.equal(notes.length, 1); assert.ok(isWarning(notes[0]), 'shown as a warning'); return notes[0]; };

  test('one stale image and nothing newer under its tag: rebuild and recreate', async () => {
    assert.equal(await noteOf([container('api', OLD)]), '1 built image predates HEAD 1111111111 without mounting the source (webapp-app: api): likely stale, rebuild and recreate to run HEAD');
  });
  test('the tag was rebuilt and one service was not recreated: recreate that one', async () => {
    assert.equal(await noteOf([container('api', NEW), container('worker', OLD)]), '1 built image predates HEAD 1111111111 without mounting the source (webapp-app: worker): likely stale, already rebuilt: recreate to run HEAD');
  });
  test('two old images under one tag: the tag once, with every service on either', async () => {
    const old = [container('worker', OLD), container('api', OLDER), container('worker', OLDER, { number: 2 })];
    assert.equal(await noteOf(old), '2 built images predate HEAD 1111111111 without mounting the source (webapp-app: api, worker): likely stale, rebuild and recreate to run HEAD');
    assert.equal(await noteOf([...old, container('cron', NEW)]), '2 built images predate HEAD 1111111111 without mounting the source (webapp-app: api, worker): likely stale, already rebuilt: recreate to run HEAD');
  });
  test('tags that need different things: each remedy with its tags', async () => {
    assert.equal(await noteOf([container('api', NEW), container('worker', OLD), container('ranker', OLD, { image: 'webapp-ml' })]),
      '2 built images predate HEAD 1111111111 without mounting the source (webapp-app: worker; webapp-ml: ranker): likely stale, rebuild and recreate to run HEAD (webapp-app is already rebuilt: recreate only)');
  });
  test('an image with no build date does not show the tag was rebuilt', async () => {
    assert.match(await noteOf([container('api', UNDATED), container('worker', OLD)]), /\(webapp-app: worker\): likely stale, rebuild and recreate to run HEAD$/);
  });
  test('a crashed replica on the new image shows the tag was rebuilt; one with no build date does not', async () => {
    const crashed = (id) => [container('worker', OLD), container('worker', id, { number: 2, status: 'exited' })];
    assert.match(await noteOf(crashed(NEW)), /^1 built image .*\(webapp-app: worker\): likely stale, already rebuilt: recreate to run HEAD$/);
    assert.match(await noteOf(crashed(UNDATED)), /likely stale, rebuild and recreate to run HEAD$/);
    assert.match(await noteOf(crashed(OLDER)), /^1 built image .*likely stale, rebuild and recreate to run HEAD$/);
  });
  test('long lists are cut', async () => {
    assert.match(await noteOf('abcdefg'.split('').map((s) => container(s, OLD))), / \(webapp-app: a, b, c, d, e, \.\.\.\): likely stale/);
    assert.match(await noteOf('abcdefg'.split('').map((s) => container(s, OLD, { image: `webapp-${s}` }))), /webapp-e: e; \.\.\.\): likely stale/);
  });
});
