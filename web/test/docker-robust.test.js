// core/docker.js: images that share a tag. A rebuild moves the tag to a new image, but only the containers compose
// recreates run it; the others keep the old image under the same name. What a container runs is its image id, so the
// stale-image check has to judge every container by that. docker and git are canned here; nothing real is called.
import './isolate-cache.js';
import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';

const d = await import('../core/docker.js');
const real = { ...d._deps };
const restore = () => { Object.assign(d._deps, real); d._reset(); };

const DOCKER = process.execPath;   // any executable file: _deps.run is replaced, so it never starts
const WD = '/home/dev/code/webapp', HEAD = '1'.repeat(40), HEAD_AT = '2026-10-20T12:00:00Z';
const OLD = `sha256:${'a'.repeat(64)}`, NEW = `sha256:${'b'.repeat(64)}`;
const BUILT = { [OLD]: '2026-10-18T09:00:00Z', [NEW]: '2026-10-20T13:00:00Z' };   // before and after the HEAD commit

let seq = 0;
/** One running compose container of webapp as docker inspect prints it (INSPECT_FORMAT). */
const container = (service, imageId, { image = 'webapp-app', number = 1, mounts = [] } = {}) => ({
  id: (++seq).toString(16).padStart(12, '0').padEnd(64, 'c'), name: `/webapp-${service}-${number}`, created: '2026-10-20T13:05:00Z', image, imageId,
  labels: { 'com.docker.compose.project': 'webapp', 'com.docker.compose.service': service, 'com.docker.compose.oneoff': 'False', 'com.docker.compose.container-number': String(number), 'com.docker.compose.project.working_dir': WD },
  status: 'running', exitCode: 0, error: '', startedAt: '2026-10-20T13:05:01Z', finishedAt: '0001-01-01T00:00:00Z', oomKilled: false, health: null, restartCount: 0, restartPolicy: 'no', ports: {}, mounts,
});

/** The webapp stack's code line, from a docker holding these containers and a checkout whose HEAD is HEAD_AT. */
async function codeOf(raws) {
  restore();
  const ok = (stdout) => ({ code: 0, signal: null, stdout, stderr: '', truncated: false, timedOut: false });
  Object.assign(d._deps, {
    env: () => ({ HOME: '/home/dev', DROVER_DOCKER: DOCKER, PATH: '' }), host: () => 'box-a',
    exists: (p) => p === WD || p === `${WD}/src`,
    stat: (p) => (p === DOCKER ? statSync(DOCKER) : p === `${WD}/src` ? { isDirectory: () => true, isFile: () => false } : null),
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
      assert.match(code.notes.join('\n'), /1 built image predates HEAD 1111111111 without mounting the source \(webapp-app\): likely stale/);
    }
  });

  test('replicas of one service: an old one behind a recreated one is stale', async () => {
    for (const ids of [[NEW, OLD], [OLD, NEW]]) {
      const code = await codeOf(ids.map((id, i) => container('worker', id, { number: i + 1 })));
      assert.deepEqual(staleOf(code), [['webapp-app', BUILT[OLD], ['worker']]]);
    }
  });

  test('a service that mounts the source does not hide or excuse an old image under the same tag', async () => {
    const src = [{ Type: 'bind', Source: `${WD}/src`, Destination: '/app/src', RW: true }];
    const code = await codeOf([container('api', NEW, { mounts: src }), container('worker', OLD)]);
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
});
