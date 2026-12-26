import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './records.mjs';

// Lock key: real path + file identity; never case-folded (design 6.1).
export function repoKey(repo) {
  const st = fs.statSync(repo, { bigint: true });
  return crypto.createHash('sha1').update(`${repo}|${st.dev}|${st.ino}`).digest('hex').slice(0, 16);
}

export class RepositoryBusy extends Error {}

function acquireLock(repo, runId, reviewOnly) {
  let key;
  try { key = repoKey(fs.realpathSync.native(repo)); }
  catch (e) {
    // A deleted worktree can still receive a review, but never a Git mutation.
    if (!reviewOnly || e.code !== 'ENOENT') throw e;
    key = 'review-' + crypto.createHash('sha1').update(repo).digest('hex');
  }
  const lock = path.join(ROOT, 'locks', key + '.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const claim = () => fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, runId, repo }), { flag: 'wx' });
  const busy = new RepositoryBusy('repository is locked: ' + repo);
  try {
    claim();
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // Serialize stale-owner checks so a second contender cannot unlink the new owner's lock.
    const guard = lock + '.reclaim';
    try { fs.writeFileSync(guard, String(process.pid), { flag: 'wx' }); }
    catch (err) { if (err.code === 'EEXIST') throw busy; throw err; }
    try {
      let holder;
      try { holder = JSON.parse(fs.readFileSync(lock, 'utf8')); }
      catch (err) { if (err.code === 'ENOENT' || err instanceof SyntaxError) throw busy; throw err; }
      if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0) throw busy;
      try { process.kill(holder.pid, 0); }
      catch (err) { if (err.code === 'ESRCH') holder = null; else throw busy; }
      if (holder) throw new RepositoryBusy(`repository is locked by run ${holder.runId} (pid ${holder.pid})`);
      fs.rmSync(lock);
      try { claim(); }
      catch (err) { if (err.code === 'EEXIST') throw busy; throw err; }
    } finally {
      fs.rmSync(guard, { force: true });
    }
  }
  return () => fs.rmSync(lock, { force: true });
}

export async function withRepoLock(repo, runId, action, { reviewOnly = false } = {}) {
  const release = acquireLock(repo, runId, reviewOnly);
  // CLI validation can terminate with process.exit before finally runs.
  process.once('exit', release);
  try {
    return await action();
  } finally {
    process.off('exit', release);
    release();
  }
}
