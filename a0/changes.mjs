import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, FILES, append, loadHistory } from './records.mjs';
import { runState, statePaths, validPaths } from './state.mjs';

// NUL framing preserves literal names, including spaces.
function readDirtyBatch(repo, paths) {
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-C', repo, '-c', 'core.fsmonitor=false',
      'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...paths], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
    });
    const names = new Set();
    const key = (p) => process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p;
    for (const entry of out.split('\0')) {
      if (!entry) continue;
      if (entry.length < 4 || entry[2] !== ' ') return null;
      const file = entry.slice(3).replace(/\/$/, '');
      for (let p = file; p && p !== '.' && p !== '/'; p = path.posix.dirname(p)) names.add(key(p));
    }
    return new Set([...paths].filter((p) => names.has(key(p))));
  } catch {
    return null;
  }
}

function dirtyPaths(repo, paths) {
  const status = new Map();
  // A missing worktree must not fall through to a parent repository.
  if (!path.isAbsolute(repo) || /^[\\/]{2}/.test(repo) || !fs.existsSync(path.join(repo, '.git'))) return status;
  // Leave room for the command and quoted arguments within the Windows command-line limit.
  let batch = [];
  let length = 0;
  const flush = () => {
    const dirty = readDirtyBatch(repo, batch);
    if (dirty) for (const p of batch) status.set(p, dirty.has(p));
    batch = [];
    length = 0;
  };
  for (const p of paths) {
    const cost = p.length + 3;
    if (cost > 20000) continue;
    if (length + cost > 20000) flush();
    batch.push(p);
    length += cost;
  }
  if (batch.length) flush();
  return status;
}

export function runStates(history, runs = history.runs) {
  const byRepo = new Map();
  for (const run of runs) {
    const { delta, protectedFiles } = statePaths(run, history);
    for (const paths of [delta, protectedFiles]) {
      if (!validPaths(paths) || !paths.length) continue;
      if (!byRepo.has(run.repo)) byRepo.set(run.repo, new Set());
      for (const p of paths) byRepo.get(run.repo).add(p);
    }
  }
  const dirty = new Map();
  for (const [repo, paths] of byRepo) dirty.set(repo, dirtyPaths(repo, paths));
  return new Map(runs.map((run) => [run.id, runState(run, history, dirty.get(run.repo))]));
}

// ---------------------------------------------------------------- accept-and-commit
//
// A commit happens only after manual or automatic acceptance, and only for the files
// this run changed, and only if each file still has exactly the content the run left (so what gets
// committed is what was reviewed). Files that already had uncommitted edits before the run are
// refused, because committing them would sweep those unrelated edits in. Nothing is ever pushed.

function git(repo, args, input) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
  }).trim();
}

function tryGit(repo, args) {
  try { return git(repo, args); } catch { return null; }
}

// A matching trailer is a diagnostic clue only. It cannot prove that a run finished.
export function recoveryEvidence({ repo, runId, startHead }) {
  const status = git(repo, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1']);
  const head = tryGit(repo, ['rev-parse', '--verify', 'HEAD']);
  let candidates = null;
  if (head && startHead && tryGit(repo, ['merge-base', '--is-ancestor', startHead, head]) !== null) {
    const log = tryGit(repo, ['log', '--ancestry-path', '--max-count=100', '-z',
      '--format=%H%n%(trailers:key=Jevcode-Run)', startHead + '..' + head]);
    if (log !== null) candidates = log.split('\0').flatMap((entry) => {
      const [sha, ...trailers] = entry.split('\n');
      return trailers.includes('Jevcode-Run: ' + runId) ? [sha] : [];
    });
  }
  return { status, head, candidates };
}

// Blob id of `file` in `treeish`, or null when absent.
function blobIn(repo, treeish, file) {
  const out = tryGit(repo, ['ls-tree', '-r', treeish, '--', file]);
  const m = out && out.match(/^\d+ blob ([0-9a-f]+)\t/);
  return m ? m[1] : null;
}

// Blob id the working-tree file would get if added now (same clean filters as the snapshot).
function worktreeBlob(repo, file) {
  return fs.existsSync(path.join(repo, file)) ? tryGit(repo, ['hash-object', '--', file]) : null;
}

const isTracked = (repo, file) => tryGit(repo, ['ls-files', '--error-unmatch', '--', file]) !== null;
const isIgnored = (repo, file) => tryGit(repo, ['check-ignore', '-q', '--', file]) !== null;

// Unity writes a .meta next to every new file and folder after the run. They belong with the run's
// files: for each added file, its own .meta and the .meta of every newly created parent folder,
// when present on disk and not yet tracked.
function unityMetas(repo, addedFiles) {
  const metas = new Set();
  const consider = (p) => {
    const meta = `${p}.meta`;
    if (fs.existsSync(path.join(repo, meta)) && !isTracked(repo, meta) && !isIgnored(repo, meta)) metas.add(meta);
  };
  for (const file of addedFiles) {
    consider(file);
    for (let dir = path.posix.dirname(file); dir && dir !== '.'; dir = path.posix.dirname(dir)) {
      if (tryGit(repo, ['ls-tree', '-d', 'HEAD', '--', dir])) break; // folder already existed in HEAD
      consider(dir);
    }
  }
  return [...metas];
}

export function suggestedMessage(run) {
  const m = (run.lastMessage || '').match(/^[\s>*`-]*Commit:\s*`?([^`\r\n]+?)`?\s*$/im);
  if (m) return m[1].trim();
  const type = run.tag === 'fix' ? 'fix' : run.tag === 'refactor' ? 'refactor' : 'feat';
  return `${type}: ${String(run.task ?? '').split('\n')[0].slice(0, 60)}`;
}

export function commitCheck(run, history = loadHistory()) {
  const result = { ok: false, files: [], problems: [], committed: history.commits.get(run.id) || null, suggestedMessage: suggestedMessage(run) };
  if (result.committed) return { ...result, problems: ['이미 커밋한 실행입니다.'] };
  if (history.reverts.has(run.id)) return { ...result, problems: ['이미 되돌린 실행입니다.'] };
  if (!fs.existsSync(run.repo)) return { ...result, problems: ['저장소 경로가 없습니다.'] };
  if (run.startTree === run.endTree) return { ...result, problems: ['이 실행에는 변경이 없습니다.'] };
  for (const tree of [run.startTree, run.endTree]) {
    if (tryGit(run.repo, ['cat-file', '-e', tree]) === null) return { ...result, problems: ['스냅샷이 Git에서 정리되어 확인할 수 없습니다.'] };
  }
  const gitDir = git(run.repo, ['rev-parse', '--absolute-git-dir']);
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
    if (fs.existsSync(path.join(gitDir, marker))) result.problems.push(`진행 중인 Git 작업이 있습니다 (${marker}).`);
  }
  const paths = git(run.repo, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', run.startTree, run.endTree]).split('\n').filter(Boolean);
  for (const file of paths) {
    const want = blobIn(run.repo, run.endTree, file);
    const start = blobIn(run.repo, run.startTree, file);
    const head = blobIn(run.repo, 'HEAD', file);
    const issue = worktreeBlob(run.repo, file) !== want ? '리뷰 이후 파일이 바뀌었습니다'
      : head === want ? '이미 커밋된 상태입니다'
        : start !== head ? 'run 전부터 커밋 안 된 변경이 있던 파일입니다'
          : null;
    result.files.push({ path: file, status: want === null ? 'D' : start === null ? 'A' : 'M', issue });
  }
  const blocked = result.files.filter((f) => f.issue);
  if (blocked.length) result.problems.push(`${blocked.length}개 파일을 커밋할 수 없습니다. 터미널에서 직접 정리하세요.`);
  if (blocked.some((f) => f.issue.startsWith('run 전부터'))) {
    const earlier = pendingOwners(run, blocked.map((f) => f.path), history);
    if (earlier.length) result.problems.push(`원인: 이전 run ${earlier.join(', ')}의 변경이 커밋되거나 되돌려지지 않은 채 남아 있습니다. 그 run을 먼저 처리하세요.`);
  }
  result.metas = unityMetas(run.repo, result.files.filter((f) => f.status === 'A').map((f) => f.path));
  result.ok = result.problems.length === 0;
  return result;
}

// Earlier runs in the same repo that touched these files and were neither committed nor reverted.
function pendingOwners(run, files, history) {
  const set = new Set(files);
  return history.runs
    .filter((r) => r.repo === run.repo && r.startedAt < run.startedAt && !history.commits.has(r.id) && !history.reverts.has(r.id))
    .filter((r) => Array.isArray(r.delta) && r.delta.some((d) => set.has(d?.path)))
    .map((r) => r.id);
}

// ---------------------------------------------------------------- reject-and-revert
//
// Reverts exactly what the run changed: modified/deleted files go back to the run's start snapshot
// (worktree only, index untouched), files the run added are removed together with the .meta Unity
// made for them and any folder the run created that is now empty. A file edited after the run is
// never touched. Nothing is committed.

export function revertCheck(run, history = loadHistory()) {
  const result = { ok: false, files: [], problems: [], reverted: history.reverts.get(run.id) || null };
  if (result.reverted) return { ...result, problems: ['이미 되돌린 실행입니다.'] };
  if (history.commits.has(run.id)) return { ...result, problems: ['이미 커밋한 실행입니다. 되돌리려면 git revert를 쓰세요.'] };
  if (!fs.existsSync(run.repo)) return { ...result, problems: ['저장소 경로가 없습니다.'] };
  if (run.startTree === run.endTree) return { ...result, problems: ['이 실행에는 변경이 없습니다.'] };
  for (const tree of [run.startTree, run.endTree]) {
    if (tryGit(run.repo, ['cat-file', '-e', tree]) === null) return { ...result, problems: ['스냅샷이 Git에서 정리되어 확인할 수 없습니다.'] };
  }
  const paths = git(run.repo, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', run.startTree, run.endTree]).split('\n').filter(Boolean);
  for (const file of paths) {
    const want = blobIn(run.repo, run.endTree, file);
    const start = blobIn(run.repo, run.startTree, file);
    const now = worktreeBlob(run.repo, file);
    const action = start === null ? 'delete' : want === null ? 'recreate' : 'restore';
    const issue = now === start ? '이미 run 전 상태입니다' : now !== want ? '리뷰 이후 파일이 바뀌어 건드리지 않습니다' : null;
    result.files.push({ path: file, action, issue });
  }
  const blocked = result.files.filter((f) => f.issue && !f.issue.startsWith('이미'));
  if (blocked.length) result.problems.push(`${blocked.length}개 파일이 리뷰 이후 바뀌었습니다. 터미널에서 직접 정리하세요.`);
  result.metas = unityMetas(run.repo, result.files.filter((f) => f.action === 'delete' && !f.issue).map((f) => f.path));
  result.ok = result.problems.length === 0;
  return result;
}

export function revertRun(run, history = loadHistory()) {
  const check = revertCheck(run, history);
  if (!check.ok) return { ok: false, check };
  const review = history.reviews.get(run.id);
  if (review?.decision !== 'rejected') return { ok: false, check: { ...check, problems: ['거절한 실행만 되돌릴 수 있습니다.'] } };
  const todo = check.files.filter((f) => !f.issue);
  const restore = todo.filter((f) => f.action !== 'delete').map((f) => f.path);
  const removed = [];
  // Edits a person made during the run look like the run's own, so copy every file this revert
  // overwrites or deletes aside first.
  const backup = path.join(ROOT, 'runs', run.id, 'revert-backup');
  for (const p of [...todo.map((f) => f.path), ...check.metas]) {
    const src = path.join(run.repo, p);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(backup, p), { recursive: true });
  }
  try {
    // Modified files: write the start blob keeping the file's current line endings. Letting git
    // check it out would apply core.autocrlf and turn an LF file into CRLF, which then shows up as a
    // phantom modification. Files the run deleted have no current EOL, so git recreates them.
    for (const f of todo.filter((x) => x.action === 'restore')) {
      const full = path.join(run.repo, f.path);
      const blob = execFileSync('git', ['-C', run.repo, 'cat-file', 'blob', `${run.startTree}:${f.path}`], { maxBuffer: 256 * 1024 * 1024 });
      const current = fs.readFileSync(full);
      const binary = blob.includes(0);
      const crlf = !binary && current.includes('\r\n');
      fs.writeFileSync(full, crlf ? Buffer.from(blob.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1') : blob);
    }
    // Files the run deleted: no current file to copy line endings from, but the index remembers the
    // size the file had on disk. Match it against the LF and CRLF renderings of the blob.
    for (const f of todo.filter((x) => x.action === 'recreate')) {
      const full = path.join(run.repo, f.path);
      const blob = execFileSync('git', ['-C', run.repo, 'cat-file', 'blob', `${run.startTree}:${f.path}`], { maxBuffer: 256 * 1024 * 1024 });
      const crlfBlob = blob.includes(0) ? blob : Buffer.from(blob.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
      const size = Number((tryGit(run.repo, ['ls-files', '--debug', '--', f.path]) || '').match(/size:\s*(\d+)/)?.[1]);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (size === crlfBlob.length && size !== blob.length) fs.writeFileSync(full, crlfBlob);
      else if (size === blob.length) fs.writeFileSync(full, blob);
      else git(run.repo, ['restore', `--source=${run.startTree}`, '--worktree', '--', f.path]);
    }
    for (const f of todo.filter((x) => x.action === 'delete')) { fs.rmSync(path.join(run.repo, f.path), { force: true }); removed.push(f.path); }
    for (const meta of check.metas) {
      const target = meta.slice(0, -'.meta'.length);
      const full = path.join(run.repo, target);
      // A folder .meta goes only when the folder itself is gone or left empty.
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        if (fs.readdirSync(full).length) continue;
        fs.rmdirSync(full);
      }
      fs.rmSync(path.join(run.repo, meta), { force: true });
      removed.push(meta);
    }
    // Remove folders the run created that are now empty.
    for (const f of todo.filter((x) => x.action === 'delete')) {
      for (let dir = path.posix.dirname(f.path); dir && dir !== '.'; dir = path.posix.dirname(dir)) {
        const full = path.join(run.repo, dir);
        if (!fs.existsSync(full) || fs.readdirSync(full).length || isTracked(run.repo, dir)) break;
        fs.rmdirSync(full);
      }
    }
    // The index may still hold the stat (size) of the run's version. Git then reports the restored
    // file as modified without comparing content, even though it matches the index blob. Refresh the
    // entry only when the content hash is identical, so no content is ever staged.
    for (const p of restore) {
      const staged = (tryGit(run.repo, ['ls-files', '-s', '--', p]) || '').split(/\s+/)[1];
      const onDisk = tryGit(run.repo, ['hash-object', '--', p]);
      if (staged && staged === onDisk) tryGit(run.repo, ['update-index', '--', p]);
    }
  } catch (e) {
    return { ok: false, check: { ...check, problems: [`되돌리기 실패: ${String(e.stderr || e.message).trim().slice(0, 500)}`] } };
  }
  const record = { runId: run.id, restored: restore, removed, ...(fs.existsSync(backup) ? { backup } : {}), at: new Date().toISOString() };
  append(FILES.reverts, record);
  return { ok: true, revert: record };
}

export function commitRun(run, message, { source = 'ui', history = loadHistory() } = {}) {
  const check = commitCheck(run, history);
  if (!check.ok) return { ok: false, check };
  const review = history.reviews.get(run.id);
  if (review?.decision !== 'accepted') return { ok: false, check: { ...check, problems: ['수락한 실행만 커밋할 수 있습니다.'] } };
  const paths = [...check.files.map((f) => f.path), ...(check.metas || [])];
  try {
    git(run.repo, ['add', '-A', '--', ...paths]);
    git(run.repo, ['commit', '-q', '-F', '-', '--', ...paths], `${message.trim()}\n\nJevcode-Run: ${run.id}\n`);
  } catch (e) {
    return { ok: false, check: { ...check, problems: [`git commit 실패: ${String(e.stderr || e.message).trim().slice(0, 500)}`] } };
  }
  const record = { runId: run.id, sha: git(run.repo, ['rev-parse', 'HEAD']), message: message.trim(), files: paths, ...(source !== 'ui' ? { source } : {}), at: new Date().toISOString() };
  append(FILES.commits, record);
  return { ok: true, commit: record };
}
