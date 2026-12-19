// How Drover opens an OpenClaw agent store (<state>/agents/<agent>/agent/openclaw-agent.sqlite) to read it: the search
// indexer (search/openclaw-source.js) and the transcript export (transcript-export.js) both come through here.
//
// A read must leave the state dir as it found it. A plain read-only open of a WAL database is not read-only on disk:
// with no sidecars it creates -wal and -shm, and with them it rewrites the -shm wal-index (read marks), so the
// file's mtime moves. Something that archives or compares the tree byte for byte while the gateway is stopped (an
// OpenClaw upgrade, a backup) then sees a file that changed under it. Two guards, each for a different case:
//
//   cold store     no -wal, -shm or -journal beside it: no connection is open, so nothing lives outside the main
//                  file and nothing is writing it. It is opened with `mode=ro&immutable=1`, which reads the one
//                  file and creates nothing. (Never done when any sidecar exists: an immutable open ignores a
//                  WAL, and a live gateway's newest events are in it.)
//
//   maintenance    DROVER_OPENCLAW_LOCK=<path> names a file or directory whose flock the tool that changes the
//   lock           state dir holds exclusively for its whole transaction. Every read holds it shared (flock(1),
//                  never waited for) from open to close, and a read that cannot get it fails with
//                  OpenclawStoreBusy: the pass skips that store and tries again next time. Readers never wait on
//                  each other; the tool waits for a read in flight. A lock path that does not exist is a lock
//                  nobody has taken. Where flock(1) is missing the read fails the same way rather than proceed
//                  without the guard it was asked for.
import { spawn } from 'node:child_process';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { envvar } from './envvars.js';

/** flock's --conflict-exit-code: told apart from the other ways flock(1) can exit non-zero. */
const CONFLICT = 75;

/** A store that must not be opened now: its state dir is under maintenance (code LOCKED) or the guard cannot run (UNAVAILABLE). */
export class OpenclawStoreBusy extends Error {
  constructor(code, message) { super(message); this.name = 'OpenclawStoreBusy'; this.code = code; }
}

const present = (p) => { try { lstatSync(p); return true; } catch { return false; } };

/** True when no connection can have the store open: none of the files a live one leaves beside it exists. */
export function isColdStore(file) {
  return !['-wal', '-shm', '-journal'].some((suffix) => present(`${file}${suffix}`));
}

/** The shared maintenance lock: { release } once held, null when none is configured or nobody ever created it. */
async function acquireShared(env) {
  const lockPath = String(envvar('OPENCLAW_LOCK', env) ?? '').trim();
  if (!lockPath) return null;
  let fd;
  try { fd = openSync(lockPath, 'r'); }
  catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw new OpenclawStoreBusy('UNAVAILABLE', `OpenClaw maintenance lock not readable: ${e.code ?? e.message}`);
  }
  try {
    // flock locks the open file description, so it outlives this helper process and ends when the descriptor closes.
    const status = await new Promise((accept) => {
      const child = spawn('flock', ['--shared', '--nonblock', '--conflict-exit-code', String(CONFLICT), '3'],
        { stdio: ['ignore', 'ignore', 'ignore', fd], env: { ...process.env, ...env } });
      child.once('error', () => accept(null));
      child.once('close', (code) => accept(code));
    });
    if (status === CONFLICT) throw new OpenclawStoreBusy('LOCKED', 'OpenClaw state is locked for maintenance');
    if (status !== 0) throw new OpenclawStoreBusy('UNAVAILABLE', 'OpenClaw maintenance lock could not be taken (flock failed)');
  } catch (e) { closeSync(fd); throw e; }
  let held = true;
  return { release() { if (held) { held = false; closeSync(fd); } } };
}

let sqlite = null;
/**
 * The store opened read-only, under the guards above. Its close() also releases the maintenance lock, so callers keep
 * their `try { ... } finally { db.close(); }` shape.
 */
export async function openStoreReadOnly(file, { env = process.env } = {}) {
  const lock = await acquireShared(env);
  try {
    sqlite ??= await import('node:sqlite');
    const target = isColdStore(file) ? `${pathToFileURL(file).href}?mode=ro&immutable=1` : file;
    const db = new sqlite.DatabaseSync(target, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 2000'); } catch { /* old sqlite */ }
    if (lock) {
      const close = db.close.bind(db);
      db.close = () => { try { close(); } finally { lock.release(); } };
    }
    return db;
  } catch (e) { lock?.release(); throw e; }
}
