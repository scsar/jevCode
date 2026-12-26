import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.join(process.env.JEVCODE_HOME || path.join(process.env.LOCALAPPDATA, 'JevCode'), 'a0');
export const FILES = {
  plans: path.join(ROOT, 'plans'),
  runs: path.join(ROOT, 'runs.jsonl'),
  reviews: path.join(ROOT, 'reviews.jsonl'),
  bypasses: path.join(ROOT, 'bypasses.jsonl'),
  decisions: path.join(ROOT, 'decisions.jsonl'),
  commits: path.join(ROOT, 'commits.jsonl'),
  reverts: path.join(ROOT, 'reverts.jsonl'),
};

export function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const rows = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error();
      rows.push(row);
    } catch {
      throw new Error(`${path.basename(file)} ${i + 1}행의 기록을 읽을 수 없습니다.`);
    }
  }
  return rows;
}

function readPlanRecord(dir, name) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (record && typeof record === 'object' && !Array.isArray(record)) return record;
    return { verdict: 'unknown', unreadable: true, error: `${name}: invalid record` };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { verdict: 'unknown', unreadable: true, error: `${name}: ${e instanceof SyntaxError ? 'invalid JSON' : 'read failed'}` };
  }
}

// Publish only fully flushed records. A failed replacement leaves the last marker intact.
export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx', flush: true });
  fs.renameSync(tmp, file);
}

export function readAttempt(file, repo) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error('실행 상태 기록을 읽을 수 없습니다: ' + file);
  }
  const id = (s) => typeof s === 'string' && /^[\w-]+$/.test(s);
  const sha = (s) => typeof s === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(s);
  if (value?.repo !== repo || !id(value.runId) || !(value.planId === null || id(value.planId))
      || !Number.isSafeInteger(value.pid) || value.pid <= 0 || !sha(value.startTree)
      || !(value.startHead === null || sha(value.startHead))
      || !['running', 'completed', 'recovered'].includes(value.status)) {
    throw new Error('실행 상태 기록이 올바르지 않습니다: ' + file);
  }
  return value;
}

// Start time (epoch ms) per PID. A PID missing from the result has an unknown start time.
function processStartTimes(pids) {
  const script = `$ids = ${pids.join(',')}; Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } | `
    + 'ForEach-Object { "$($_.ProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }';
  try {
    // Absolute path: a bare name is looked up in the worktree first, where an agent may have put one.
    const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const out = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      // A PSModulePath inherited from PowerShell 7 can keep 5.1 from loading its own CIM module.
      env: { ...process.env, PSModulePath: undefined },
    });
    return new Map([...out.matchAll(/^(\d+) (\d+)\r?$/gm)].map((m) => [Number(m[1]), Number(m[2])]));
  } catch {
    return new Map();
  }
}

// The JobLauncher keeps updating these files even when the parent CLI is gone.
export function attemptProcesses(attempt, dir) {
  // Latest time each PID was recorded. A process that started after it only reuses the number.
  // Date.parse accepts loose text such as "5", so only the ISO form we write counts; NaN means live.
  const pids = new Map([[attempt.pid, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(attempt.startedAt) ? Date.parse(attempt.startedAt) : NaN]]);
  const files = fs.readdirSync(dir).filter((name) => name === 'launcher.json' || name.endsWith('.launcher.json'));
  const unknown = [];
  if (!files.includes('launcher.json')) unknown.push('launcher.json');
  for (const file of files) {
    const state = readPlanRecord(dir, file);
    if (!state || state.unreadable) { unknown.push(file); continue; }
    if (state.final === true && state.activeProcesses === 0) continue;
    unknown.push(file);
    // Read after the content, so a concurrent rewrite can only make this later.
    const seenAt = fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.mtimeMs ?? NaN;
    for (const pid of [state.launcherPid, state.mainPid, ...(Array.isArray(state.seenPids) ? state.seenPids : [])]) {
      if (Number.isSafeInteger(pid) && pid > 0) pids.set(pid, Math.max(pids.get(pid) ?? seenAt, seenAt));
    }
  }
  const running = [];
  for (const pid of pids.keys()) {
    try { process.kill(pid, 0); running.push(pid); }
    catch (e) { if (e.code !== 'ESRCH') running.push(pid); }
  }
  const started = running.length ? processStartTimes(running) : new Map();
  return { live: running.filter((pid) => !(started.get(pid) > pids.get(pid))), unknown };
}

function readPlanProgress(dir) {
  const mark = readPlanRecord(dir, 'critique-progress.json');
  if (!mark || !['local', 'cloud', 'finished', 'failed'].includes(mark.stage)
    || !Number.isFinite(new Date(mark.startedAt).getTime()) || typeof mark.startedAt !== 'number'
    || !Number.isFinite(mark.stageAt) || !Number.isFinite(mark.deadline)
    || !Number.isInteger(mark.pid) || mark.pid < 1) return null;
  const { stage, startedAt, stageAt, deadline } = mark;
  const state = { stage, startedAt, stageAt, status: stage === 'failed' ? 'error' : 'running' };
  if (stage === 'local' && typeof mark.model === 'string') state.model = mark.model;
  if (stage === 'finished') return { ...state, status: 'finished' };
  if (stage === 'failed') return { ...state, error: typeof mark.error === 'string' ? mark.error : null };
  if (Date.now() >= deadline) return { ...state, status: 'timeout' };
  // shortcut: a reused PID after a hard crash shows 'running' until the deadline; store the process start time if that matters.
  try { process.kill(mark.pid, 0); }
  catch (e) { if (e.code !== 'EPERM') return { ...state, status: 'interrupted' }; }
  return state;
}

export function listPlanReviews(plansDir = FILES.plans, { includeProgress = false } = {}) {
  if (!fs.existsSync(plansDir)) return [];
  const plans = [];
  for (const entry of fs.readdirSync(plansDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(plansDir, entry.name);
    const check = readPlanRecord(dir, 'check.json');
    if (!check) continue;
    let cloud = readPlanRecord(dir, 'critique.json');
    const localFile = readPlanRecord(dir, 'critique-local.json');
    let local = (localFile?.unreadable ? null : localFile) || cloud?.localPreflight || localFile || null;
    // A new local result supersedes the cloud record from an earlier critique of the same plan.
    if (local?.at && cloud?.at && local.at > cloud.at) cloud = null;
    let progress = includeProgress ? readPlanProgress(dir) : null;
    // A critique from an older CLI may already have finished after this marker was written.
    if (progress && [local?.at, cloud?.at].some((at) => Date.parse(at) > progress.stageAt && progress.status !== 'running')) progress = null;
    if (progress) {
      if (!(Date.parse(local?.at) >= progress.startedAt)) local = null;
      if (!(Date.parse(cloud?.at) >= progress.startedAt)) cloud = null;
      if ((progress.stage === 'cloud' && cloud) || (progress.stage === 'local' && local?.blocked)) progress = { ...progress, status: 'finished' };
    }
    plans.push({ id: entry.name, title: typeof check.file === 'string' ? path.basename(check.file) || entry.name : entry.name,
      repo: typeof check.repo === 'string' ? path.basename(check.repo) : '',
      at: cloud?.at || local?.at || (progress && new Date(progress.startedAt).toISOString()) || check.at || null,
      checkError: check.error || null, local, cloud, ...(includeProgress ? { progress } : {}) });
  }
  return plans.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || b.id.localeCompare(a.id));
}

export function append(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

// Read each log once per snapshot. The latest review replaces earlier decisions.
export function loadHistory() {
  const runs = readJsonl(FILES.runs);
  const reviews = readJsonl(FILES.reviews);
  const commits = readJsonl(FILES.commits);
  const reverts = readJsonl(FILES.reverts);
  const ids = new Set();
  for (const run of runs) {
    if (typeof run.id !== 'string' || !/^[\w.-]+$/.test(run.id) || ['.', '..'].includes(run.id)
      || ids.has(run.id) || typeof run.repo !== 'string' || !run.repo) {
      throw new Error('runs.jsonl의 실행 ID 또는 저장소 경로를 확인하세요.');
    }
    ids.add(run.id);
  }
  const index = (rows, key) => new Map(rows.map((row) => {
    if (typeof row[key] !== 'string' || !row[key]) throw new Error('실행 ID가 없는 기록을 확인하세요.');
    return [row[key], row];
  }));
  return {
    runs, reviews: index(reviews, 'id'), commits: index(commits, 'runId'), reverts: index(reverts, 'runId'),
    autoReverted: new Set(reverts.filter((r) => r.source === 'auto').map((r) => r.runId)),
  };
}
