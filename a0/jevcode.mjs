#!/usr/bin/env node
// JevCode wrapper (design v0.6; started as the A0 wrapper of design v0.5, section 12.A0).
//
// Runs Codex under the A-gate-verified isolation (JobLauncher + hermetic `codex exec` +
// jevcode-run permission profile), records snapshot delta, commands, denials, token usage
// and runtime-run verification as one JSON line per run. A failed verification is undone and
// retried once with the failure handed over; then a second model reviews the result against
// the review points (review.mjs). No dependencies, Windows only.
//
//   jevcode init --verify "npm test" [--verify ...] [--timeout-min 30]
//   jevcode run [--tag t] [--agent codex|claude] [--model m] [--claude-model m] [--timeout-min n]
//               [--prompt-file f | --plan <plan-id>] [--no-fallback] [--no-retry] [--allow-pending] [--allow-rejected] "task"
//   jevcode plan check <task-file>   (v0.7: acceptance checks must fail on the current code)
//   jevcode plan critique <plan-id> [--agent codex|claude] [--critic claude|codex|agy] [--model m] [--local-preflight]  (v0.7 D3)
//   jevcode plan approve <plan-id> [--auto-play] | list [--all] | run <plan-id>|--all  (v0.7 step 4)
//   jevcode log [n] | show <id> | stats
//   jevcode recover [<run-id>] [--confirm]
//   jevcode review <id> accept|reject [--cause <cause>] [reason]
//   jevcode ui                      (local review screen, see ui.mjs)
//   jevcode init ... --unity        (after each run: host-side Unity recompile + console check)
//   jevcode check-unity             (run that Unity check once, now)
//   jevcode decide <id>|--all [--provider rules|jev]
//   jevcode bypass [note]

import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAUSES, FIELDS_SENT, buildState, formatDecision, providers, runShadow } from './decisions.mjs';
import { ensureGate } from './gate.mjs';
import { chooseReviewer, handoffText, readReview, reviewRun } from './review.mjs';
import { agyModel, approvedPlanPreamble, approvePlan, chooseCritic, CRITIC_MODELS, critiquePlan, evaluateAutoAccept, isCloudPassCritique, isGeminiModel, judgePlan, listPlans, preflightCritiqueLocal, quotaFallback, runTaskFields, taskDigest } from './plan.mjs';
import { badProtectedRule, protectedHits, splitTask } from './taskfile.mjs';
import { restoreToTree, snapshotTree } from './tree.mjs';
import { withReviews, displayRun } from './state.mjs';
import { ROOT, FILES, readJsonl, loadHistory, readAttempt, writeJsonAtomic, attemptProcesses, append as appendJsonl } from './records.mjs';
import { repoKey, withRepoLock, RepositoryBusy } from './lock.mjs';
import { commitCheck, commitRun, suggestedMessage, runStates, recoveryEvidence } from './changes.mjs';
import { runEnv } from './env.mjs';
import { rejectedTwins } from './twins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// JEVCODE_HOME relocates all control data; tests must set it so real A0 records are never touched.
const HOME = process.env.JEVCODE_HOME || path.join(process.env.LOCALAPPDATA, 'JevCode');
const { runs: RUNS, reviews: REVIEWS, bypasses: BYPASSES, decisions: DECISIONS, reverts: REVERTS } = FILES;
const PRE_MERGE_PLAY = path.join(ROOT, 'pre-merge-play.jsonl');
const CONFIG = path.join(ROOT, 'repos.json');
// Last known usage-limit state per agent, so the next run can start on the other agent.
const QUOTA = path.join(ROOT, 'quota.json');
const TEMP_ROOT = path.join(HOME, 'tmp');
const LAUNCHER_SRC = path.join(HERE, '..', 'spikes', 'a-gate', 'launcher', 'JobLauncher.cs');
const LAUNCHER = path.join(HERE, 'out', 'JobLauncher.exe');
const SANDBOX_MODE = 'unelevated';
const LINGER_MS = 5000;
const CRITIQUE_TIMEOUT_MS = 10 * 60000;
const QUOTA_HINT = /usage limit|rate.?limit|quota|too many requests|\b429\b|limit reached/i;
const DENIAL_HINT = /access to the path .* is denied|permission denied|액세스가 거부|patch rejected/i;

// ---------------------------------------------------------------- small helpers

function die(msg) {
  console.error(`jevcode: ${msg}`);
  process.exit(1);
}

function readConfig() {
  return fs.existsSync(CONFIG) ? JSON.parse(fs.readFileSync(CONFIG, 'utf8')) : {};
}

function git(repo, args, env = {}) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryGit(repo, args) {
  try { return git(repo, args); } catch { return ''; }
}

function sha1(data) {
  return crypto.createHash('sha1').update(data).digest('hex');
}

function fmtMs(ms) {
  if (ms == null) return '-';
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
}

function fmtN(n) {
  return n == null ? '-' : n.toLocaleString('en-US');
}

function parseArgs(argv, flags) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name && flags[name] === 'bool') {
      opts[name] = true;
    } else if (name && name in flags) {
      const value = argv[++i];
      if (value === undefined) die(`--${name} needs a value`);
      if (flags[name] === 'list') (opts[name] ||= []).push(value);
      else opts[name] = value;
    } else {
      rest.push(argv[i]);
    }
  }
  return { opts, rest };
}

// ---------------------------------------------------------------- repo identity, lock, snapshot

function repoRoot() {
  try { return fs.realpathSync.native(git(process.cwd(), ['rev-parse', '--show-toplevel'])); }
  catch { die('not inside a git repository'); }
}

// Tree of tracked + untracked (non-ignored) files via a throwaway index; the user's index is untouched.
// Index *entries* (mode, blob, stage, path), not the index file's bytes: `git status` from the user
// or an editor rewrites cached stat data in .git/index without changing anything, which made runs
// look like policy violations.
function gitFingerprint(repo) {
  const gitDir = git(repo, ['rev-parse', '--absolute-git-dir']);
  const hash = (f) => (fs.existsSync(f) ? sha1(fs.readFileSync(f)) : 'none');
  return sha1([
    tryGit(repo, ['rev-parse', 'HEAD']),
    tryGit(repo, ['for-each-ref', '--format=%(refname) %(objectname)']),
    hash(path.join(gitDir, 'HEAD')),
    sha1(tryGit(repo, ['ls-files', '--stage']) ?? 'none'),
    hash(path.join(gitDir, 'config')),
  ].join('|'));
}

function treeDelta(repo, from, to) {
  if (from === to) return [];
  const stats = new Map();
  // core.quotepath=false keeps non-ASCII (e.g. Korean) paths readable and identical across outputs.
  for (const line of git(repo, ['-c', 'core.quotepath=false', 'diff', '--numstat', from, to]).split('\n').filter(Boolean)) {
    const [add, del, file] = line.split('\t');
    stats.set(file, { add: add === '-' ? null : +add, del: del === '-' ? null : +del });
  }
  return git(repo, ['-c', 'core.quotepath=false', 'diff', '--name-status', from, to]).split('\n').filter(Boolean).map((line) => {
    const [status, ...files] = line.split('\t');
    const file = files[files.length - 1];
    return { status, path: file, ...(stats.get(file) || {}) };
  });
}

// ---------------------------------------------------------------- launcher + codex

function ensureLauncher(onFailure = die) {
  if (fs.existsSync(LAUNCHER) && fs.statSync(LAUNCHER).mtimeMs >= fs.statSync(LAUNCHER_SRC).mtimeMs) return;
  fs.mkdirSync(path.dirname(LAUNCHER), { recursive: true });
  const csc = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const r = spawnSync(csc, ['-nologo', '-optimize', `-out:${LAUNCHER}`, LAUNCHER_SRC], { encoding: 'utf8' });
  if (r.status !== 0) onFailure(`launcher build failed:\n${r.stdout}${r.stderr}`);
}

// Codex CLI is both an agent and the OS sandbox for verification (`codex sandbox`, local, no quota).
// It may be missing: Claude runs then still start, but verification is not run unsandboxed.
function codexExe() {
  const r = spawnSync('where.exe', ['codex'], { encoding: 'utf8' });
  const lines = (r.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const exe = lines.find((l) => l.toLowerCase().endsWith('.exe'));
  if (exe) return exe;
  // Global npm install puts codex.cmd on PATH while JobLauncher needs the native .exe binary.
  for (const cmd of lines.filter((l) => l.toLowerCase().endsWith('.cmd'))) {
    const dir = path.dirname(cmd);
    for (const rel of [
      ['node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'],
      ['node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'],
    ]) {
      const cand = path.join(dir, ...rel);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
}

function codexVersion(codex) {
  if (!codex) return null;
  const r = spawnSync(codex, ['--version'], { encoding: 'utf8', timeout: 20000 });
  return ((r.stdout || '').match(/(\d+\.\d+\.\d+[\w.-]*)/) || [])[1] || null;
}

// A Codex update can change the sandbox silently: the first run on each version runs A-gate layer 1
// (no model, no quota) and stops if the sandbox no longer holds. Passing versions are cached.
function checkSandboxGate(codex, version, onFailure = die) {
  if (!version) onFailure('Codex CLI 버전을 읽지 못해 샌드박스를 확인할 수 없습니다. `codex --version`을 확인하세요.');
  const script = path.join(HERE, '..', 'spikes', 'a-gate', 'run-gate.ps1');
  const gate = ensureGate({
    dir: path.join(HOME, 'a-gate'), version, sandboxMode: SANDBOX_MODE,
    runGate: (jsonOut, resultsDir) => {
      console.log(`  Codex CLI ${version}: 이 버전으로 첫 run이라 A-gate 1계층(모델 호출 없음)을 돌립니다...`);
      const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-SandboxMode', SANDBOX_MODE,
        '-SkipModel', '-Codex', codex, '-ResultsDir', resultsDir, '-JsonOut', jsonOut], { stdio: 'inherit', timeout: 10 * 60000 });
      if (r.error || r.status !== 0) console.log(`  ! A-gate 스크립트: ${r.error?.message || `exit ${r.status ?? r.signal}`}`);
    },
  });
  if (gate.ok) {
    if (!gate.cached) console.log(`  A-gate 통과 (${gate.result.verdict}), 이 버전은 다시 돌리지 않습니다.`);
    return;
  }
  onFailure(`Codex CLI ${version}에서 A-gate가 통과하지 못했습니다 (${gate.result?.verdict || '결과 없음'}). 샌드박스를 믿을 수 없어 run을 시작하지 않습니다.\n` +
    `  보고서: ${gate.result?.report || '(없음: 스크립트가 결과를 남기지 못함)'}\n  일시적인 실패였다면 다시 run하면 A-gate를 다시 돌립니다.`);
}

// jevcode-run (design 5.2): TOML literal strings keep backslashes; read denies need elevated.
function permArg(runTemp) {
  return `permissions={jevcode-run={extends=':workspace',filesystem={':tmpdir'='read','${runTemp}'='write'}}}`;
}

// `--ignore-user-config` does not stop user/system skills from loading, and there is no global
// switch; each SKILL.md has to be disabled by path. Repo-level skills stay enabled.
function skillsOffArg() {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === 'SKILL.md') found.push(full);
    }
  };
  for (const root of [path.join(process.env.USERPROFILE, '.agents', 'skills'), path.join(process.env.USERPROFILE, '.codex', 'skills')]) {
    walk(root, 0);
  }
  return `skills.config=[${found.map((f) => `{path='${f}',enabled=false}`).join(',')}]`;
}

// Tool surfaces that the permission profile does not govern (design 5.4).
const HERMETIC = [
  '-c', 'approval_policy=never', '-c', 'web_search=disabled', '-c', 'history.persistence=none',
  '-c', 'features.memories=false', '-c', 'apps._default.enabled=false',
  '-c', 'agents.enabled=false', '-c', 'features.multi_agent=false', '-c', 'features.remote_plugin=false',
  '-c', 'features.hooks=false', '-c', 'features.skill_mcp_dependency_install=false',
];

function reviewHermeticArgs(stateDir) {
  return ['-c', `windows.sandbox=${SANDBOX_MODE}`, ...HERMETIC, '-c', skillsOffArg(), '-c', `sqlite_home=${stateDir}`, '-c', `log_dir=${stateDir}`];
}

function whereExe(name) {
  const r = spawnSync('where.exe', [name], { encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).find((l) => l.toLowerCase().endsWith('.exe')) || null;
}
const claudeExe = () => whereExe('claude');

// Claude Code has no OS sandbox on Windows, so the Claude run gets no way to execute anything:
// --restricted drops the shell/code/web tools, ignores user, project and local settings files (so no
// user plugins, hooks or permission rules) and confines the file tools to the working directory;
// --tools narrows it to the five file tools. MCP, skills, session files and auto memory are off.
// Verification still runs afterwards inside the Codex OS sandbox, which needs no Codex quota.
// The repo's CLAUDE.md/AGENTS.md are still read, as AGENTS.md is for Codex.
const CLAUDE_ISOLATION = 'claude-restricted (file tools only, no shell/web; no OS sandbox)';
function claudeCommand(claude, model) {
  return [claude, '-p', '--output-format', 'stream-json', '--verbose',
    '--restricted', '--tools', 'Read', 'Edit', 'Write', 'Glob', 'Grep',
    '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands',
    '--permission-mode', 'acceptEdits', ...(model ? ['--model', model] : [])];
}

// Same shape as summarizeEvents, from `claude -p --output-format stream-json` lines.
function summarizeClaudeEvents(eventsText, stderrText) {
  const s = { turnCompleted: false, usage: null, commands: [], messages: [], errors: [], denials: [], quotaCandidates: [], tools: [], result: null, rateLimit: null, rateLimitWarnings: 0 };
  for (const line of eventsText.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'assistant') {
      for (const c of e.message?.content || []) {
        if (c.type === 'tool_use') s.tools.push({ name: c.name, target: String(c.input?.file_path || c.input?.pattern || c.input?.path || '').slice(0, 200) });
        else if (c.type === 'text' && c.text) s.messages.push(c.text);
      }
    } else if (e.type === 'rate_limit_event') {
      // `allowed_warning` only says the window is filling up (utilization past a threshold); treating
      // it as a limit marked unrelated failures as quota. Only a refusal counts.
      const info = e.rate_limit_info || null;
      if (info) s.rateLimit = info;
      if (info && info.status !== 'allowed' && info.status !== 'allowed_warning') {
        s.quotaCandidates.push(`rate_limit_event: ${JSON.stringify(info).slice(0, 280)}`);
      } else if (info && info.status === 'allowed_warning') {
        s.rateLimitWarnings = (s.rateLimitWarnings || 0) + 1;
      }
    } else if (e.type === 'result') {
      s.result = e;
      s.turnCompleted = e.subtype === 'success' && !e.is_error;
      const u = e.usage || {};
      s.usage = {
        input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
        cachedInput: u.cache_read_input_tokens || 0, output: u.output_tokens || 0,
        reasoningOutput: u.output_tokens_details?.thinking_tokens || 0,
      };
      if (e.is_error) {
        const msg = String(e.result || e.subtype || 'error').slice(0, 300);
        s.errors.push(msg);
        if (QUOTA_HINT.test(msg)) s.quotaCandidates.push(msg);
      }
      for (const d of e.permission_denials || []) s.denials.push({ via: 'permission', detail: `${d.tool_name} ${JSON.stringify(d.tool_input || {}).slice(0, 200)}` });
    }
  }
  for (const line of stderrText.split('\n')) {
    if (QUOTA_HINT.test(line) && s.quotaCandidates.length < 5) s.quotaCandidates.push(line.trim().slice(0, 300));
  }
  return s;
}

// ---------------------------------------------------------------- usage limits and agent choice

function readQuota() {
  try { return JSON.parse(fs.readFileSync(QUOTA, 'utf8')); } catch { return {}; }
}

// "try again at 9:53 PM" (Codex) or a reset epoch (Claude rate_limit_event); otherwise one hour.
function quotaResetAt(messages, rateLimit, at) {
  if (rateLimit?.resetsAt) return new Date(rateLimit.resetsAt * 1000);
  for (const m of messages) {
    const t = String(m).match(/try again at (\d{1,2}):(\d{2})\s*([AP]M)?/i);
    if (t) {
      const ampm = (t[3] || '').toUpperCase();
      const h = ampm ? (+t[1] % 12) + (ampm === 'PM' ? 12 : 0) : +t[1];
      const d = new Date(at);
      d.setHours(h, +t[2], 0, 0);
      if (d <= at) d.setDate(d.getDate() + 1);
      return d;
    }
    const rel = String(m).match(/try again in (\d+)\s*(minute|hour)/i);
    if (rel) return new Date(at.getTime() + +rel[1] * (/hour/i.test(rel[2]) ? 3600e3 : 60e3));
  }
  return new Date(at.getTime() + 3600e3);
}

function markQuota(agent, runId, messages, rateLimit) {
  const q = readQuota();
  const at = new Date();
  q[agent] = { until: quotaResetAt(messages, rateLimit, at).toISOString(), runId, at: at.toISOString(), message: String(messages[0] || '').slice(0, 300) };
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(QUOTA, JSON.stringify(q, null, 2));
  return q[agent];
}

function quotaActive(agent) {
  const q = readQuota()[agent];
  return q && new Date(q.until) > new Date() ? q : null;
}

const hhmm = (iso) => new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });

// Runs `command` inside a fresh Job Object; resolves with the launcher's final state.
function launch({ stateFile, timeoutMs, command, stdinFile, stdoutFile, stderrFile, env, cwd, onSpawn }) {
  const stdio = [
    stdinFile ? fs.openSync(stdinFile, 'r') : 'ignore',
    fs.openSync(stdoutFile, 'w'),
    fs.openSync(stderrFile, 'w'),
  ];
  const child = spawn(LAUNCHER, [stateFile, String(timeoutMs), String(LINGER_MS), '--', ...command], {
    stdio, env, cwd, windowsHide: true,
  });
  onSpawn?.(child);
  return new Promise((resolve) => {
    child.on('exit', (code) => {
      for (const fd of stdio) if (typeof fd === 'number') fs.closeSync(fd);
      let state = null;
      try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* launcher killed before writing */ }
      resolve({ launcherExit: code, state });
    });
  });
}

function shortCommand(cmd) {
  return String(cmd).replace(/^"?[^"]*powershell\.exe"?\s+-Command\s+/i, '').replace(/^["']|["']$/g, '');
}

// Summarizes codex `--json` events. Rejected apply_patch calls only show up on stderr (A-gate M1b).
function summarizeEvents(eventsText, stderrText) {
  const s = { turnCompleted: false, usage: null, commands: [], messages: [], errors: [], denials: [], quotaCandidates: [] };
  for (const line of eventsText.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'turn.completed') {
      s.turnCompleted = true;
      if (e.usage) {
        s.usage ||= { input: 0, cachedInput: 0, output: 0, reasoningOutput: 0 };
        s.usage.input += e.usage.input_tokens || 0;
        s.usage.cachedInput += e.usage.cached_input_tokens || 0;
        s.usage.output += e.usage.output_tokens || 0;
        s.usage.reasoningOutput += e.usage.reasoning_output_tokens || 0;
      }
    }
    if (e.type === 'error' || e.type === 'turn.failed') {
      const msg = e.message || e.error?.message || JSON.stringify(e).slice(0, 300);
      s.errors.push(msg);
      if (QUOTA_HINT.test(msg)) s.quotaCandidates.push(msg);
    }
    const item = e.item;
    if (e.type !== 'item.completed' || !item) continue;
    if (item.type === 'command_execution') {
      const output = item.aggregated_output || '';
      s.commands.push({ command: shortCommand(item.command).slice(0, 300), exit: item.exit_code });
      const denied = output.split('\n').find((l) => DENIAL_HINT.test(l));
      if (denied) s.denials.push({ via: 'shell', detail: denied.trim().slice(0, 300) });
    } else if (item.type === 'agent_message') {
      s.messages.push(item.text || '');
    }
  }
  for (const line of stderrText.split('\n')) {
    const rejected = line.match(/patch rejected[^\r\n]*/);
    if (rejected) s.denials.push({ via: 'apply_patch', detail: rejected[0].slice(0, 300) });
    if (QUOTA_HINT.test(line) && s.quotaCandidates.length < 5) s.quotaCandidates.push(line.trim().slice(0, 300));
  }
  return s;
}

// Live progress: tail the events file and print completed commands / messages.
function followEvents(file, agent = 'codex') {
  let offset = 0;
  let partial = '';
  const tick = () => {
    if (!fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size <= offset) return;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    offset = size;
    const lines = (partial + buf.toString('utf8')).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (agent === 'claude') {
        for (const c of (e.type === 'assistant' && e.message?.content) || []) {
          if (c.type === 'tool_use') console.log(`  · ${c.name} ${path.basename(String(c.input?.file_path || c.input?.pattern || c.input?.path || ''))}`.slice(0, 120));
          else if (c.type === 'text' && c.text?.trim()) console.log(`  > ${c.text.trim().split('\n')[0].slice(0, 110)}`);
        }
        continue;
      }
      if (e.type !== 'item.completed' || !e.item) continue;
      if (e.item.type === 'command_execution') {
        console.log(`  $ ${shortCommand(e.item.command).slice(0, 110)}  -> exit ${e.item.exit_code}`);
      } else if (e.item.type === 'agent_message') {
        console.log(`  > ${(e.item.text || '').split('\n')[0].slice(0, 110)}`);
      } else {
        console.log(`  · ${e.item.type}`);
      }
    }
  };
  const timer = setInterval(tick, 500);
  return () => { clearInterval(timer); tick(); };
}

async function runVerification({ repo, runDir, runTemp, env, commands, timeoutMs, codex }) {
  const results = [];
  for (const [i, command] of commands.entries()) {
    // Propagate native exit codes; powershell -Command alone only reports $? of the last pipeline.
    // UTF-8 output keeps localized tool messages readable in tails and shadow state; progress
    // records would otherwise be serialized into stdout as CLIXML.
    const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; `
      + `$global:LASTEXITCODE = 0; ${command}; $ok = $?; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; if (-not $ok) { exit 1 }; exit 0`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const out = path.join(runDir, `verify-${i}.out.txt`);
    const started = Date.now();
    const { state } = await launch({
      stateFile: path.join(runDir, `verify-${i}.launcher.json`),
      timeoutMs,
      command: [codex, 'sandbox', '-c', permArg(runTemp), '-c', `windows.sandbox=${SANDBOX_MODE}`,
        '-P', 'jevcode-run', '-C', repo, '--', 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      stdoutFile: out,
      stderrFile: out.replace('.out.', '.err.'),
      env,
    });
    const status = !state || state.activeProcesses > 0 ? 'unknown'
      : state.terminatedBy === 'timeout' ? 'timed_out'
        : state.mainExitCode === 0 ? 'passed' : 'failed';
    // Test runners often report failures on stderr (e.g. node assert), so the tail covers both.
    const tail = [out, out.replace('.out.', '.err.')]
      .flatMap((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/) : []))
      .filter(Boolean).slice(-15).join('\n');
    results.push({ command, status, exitCode: state?.mainExitCode ?? null, durationMs: Date.now() - started, tail });
  }
  return results;
}

// ---------------------------------------------------------------- unresolved earlier runs
//
// A run left unreviewed, accepted-but-uncommitted or rejected-but-unreverted leaves files behind;
// the next run then builds on them and its commit gets blocked. Such runs stop a new run unless
// --allow-pending. "Left behind" = the run's files still differ from HEAD, so resolving it by hand
// (committing or reverting outside the UI) also clears it.
function pendingRuns(repo, history) {
  const runs = history.runs.filter((r) => r.repo === repo);
  const states = runStates(history, runs);
  return runs.filter((r) => states.get(r.id).blocksRun).map((r) => {
    const state = states.get(r.id);
    const files = state.nextAction === 'restore_protected' ? r.protectedChanged : r.delta;
    return { id: r.id, need: state.reason, files: files?.length };
  });
}

// ---------------------------------------------------------------- local servers + Unity check

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Local agent servers the sandbox does NOT isolate: commands inside it can still reach 127.0.0.1
// ports (found 2026-09-22 with MCP for Unity on 8080). Warn only; the user decides.
const WATCHED_LOCAL_PORTS = [{ port: 8080, label: 'MCP for Unity' }, { port: 11434, label: 'Ollama' }];

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => { socket.destroy(); resolve(open); };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function localServerWarnings() {
  const warnings = [];
  for (const { port, label } of WATCHED_LOCAL_PORTS) {
    if (await portOpen(port)) warnings.push(`${label} 서버가 127.0.0.1:${port}에서 실행 중입니다. 샌드박스 안의 명령도 접속할 수 있으니 run 중에는 꺼 두세요.`);
  }
  return warnings;
}

function unityExe() {
  const r = spawnSync('where.exe', ['unity'], { encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).find((l) => /\.(exe|cmd)$/i.test(l)) || null;
}

// Host-side Unity check (not sandboxed, fixed commands only): recompile, wait, read the Editor's
// compile-failure flag and console errors through the Unity CLI + Pipeline package.
async function unityCheck({ repo, runDir, index }) {
  const started = Date.now();
  const log = [];
  const finish = (status, reason) => {
    if (runDir) fs.writeFileSync(path.join(runDir, `verify-${index}.out.txt`), log.join('\n'));
    return { command: 'unity: recompile + console errors (host)', status, exitCode: null, durationMs: Date.now() - started, reason: reason || null, tail: log.slice(-15).join('\n') };
  };
  const exe = unityExe();
  if (!exe) { log.push('Unity CLI를 찾지 못했습니다.'); return finish('unknown', 'unity CLI 없음'); }
  const call = (args) => {
    const r = spawnSync(exe, [...args, '--project-path', repo, '--format', 'json', '--no-banner', '--non-interactive'], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, UNITY_NO_UPDATE_CHECK: '1', UNITY_NO_CONSENT_PROMPT: '1' },
    });
    try { return JSON.parse(r.stdout || 'null'); } catch { return null; }
  };
  // Results sometimes arrive as a JSON string inside the envelope; during a domain reload data is null.
  const payload = (j) => {
    let r = j?.data?.result;
    if (typeof r === 'string') { try { r = JSON.parse(r); } catch { /* keep string */ } }
    return r ?? null;
  };
  // Remember the console cursor so only errors logged by this compile are reported, not stale buffer entries.
  const before = payload(call(['command', 'console_status']));
  const rc = payload(call(['command', 'recompile']));
  if (!rc) { log.push('Unity 에디터에 연결하지 못했습니다(에디터가 꺼져 있거나 Pipeline 서버 없음).'); return finish('unknown', '에디터 연결 안 됨'); }
  log.push(`recompile: ${rc.status ?? JSON.stringify(rc)}`);
  await sleep(1500);
  let gt = null;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    gt = payload(call(['command', 'console_status']))?.groundTruth ?? null;
    if (gt && !gt.compiling) {
      const rs = payload(call(['command', 'recompile_status']));
      if (rs && !['compiling', 'triggered'].includes(rs.status)) break;
    }
    await sleep(2000);
  }
  if (!gt || gt.compiling) { log.push('제한 시간 안에 컴파일 완료를 확인하지 못했습니다.'); return finish('unknown', '컴파일 대기 시간 초과'); }
  const since = before && typeof before.cursor === 'number'
    ? ['--since', String(before.cursor), '--since_session', String(before.session)] : [];
  let entries = payload(call(['command', 'console', '--level', 'error', '--tail', '20', ...since]))?.entries || [];
  // Already failing with nothing recompiled: the errors were logged earlier, so fall back to the recent tail.
  if (gt.compilationFailed && !entries.length) entries = payload(call(['command', 'console', '--level', 'error', '--tail', '20']))?.entries || [];
  for (const e of entries) log.push(String(e.message ?? e.condition ?? JSON.stringify(e)).split('\n')[0].slice(0, 300));
  log.push(`compilationFailed=${gt.compilationFailed} consoleErrors=${gt.consoleErrors} consoleWarnings=${gt.consoleWarnings}`);
  return finish(gt.compilationFailed ? 'failed' : 'passed');
}

// ---------------------------------------------------------------- commands

async function cmdCheckUnity() {
  const repo = repoRoot();
  console.log(`unity check in ${repo} ...`);
  const r = await unityCheck({ repo, runDir: null, index: 0 });
  console.log(`[${r.status}]${r.reason ? ` ${r.reason}` : ''} (${fmtMs(r.durationMs)})\n${r.tail}`);
  process.exitCode = r.status === 'passed' ? 0 : 1;
}

function cmdInit(argv) {
  const { opts } = parseArgs(argv, { verify: 'list', 'timeout-min': 'value', unity: 'bool' });
  const repo = repoRoot();
  const config = readConfig();
  config[repoKey(repo)] = { repo, verify: opts.verify || [], timeoutMin: +(opts['timeout-min'] || 30), unity: !!opts.unity };
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
  console.log(`configured ${repo}\n  verify: ${(opts.verify || []).join(' | ') || '(none)'}\n  unity check: ${opts.unity ? 'on (host-side recompile + console after each run)' : 'off'}\n  timeout: ${config[repoKey(repo)].timeoutMin} min`);
}

const isTracked = (repo, p) => {
  try { return !!git(repo, ['ls-files', '--', p.replace(/\/+$/, '')], { GIT_LITERAL_PATHSPECS: '1' }); } catch { return false; }
};

function checkProtectedRules(repo, protectedPaths) {
  const bad = protectedPaths.filter(badProtectedRule);
  return { bad, untracked: protectedPaths.filter((p) => !bad.includes(p) && !isTracked(repo, p)) };
}

function newRunId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}

// Which agent starts: --agent wins; otherwise Codex unless its last usage limit has not reset yet.
function chooseAgent(opts, codex) {
  if (opts.agent) {
    if (!['codex', 'claude'].includes(opts.agent)) die('--agent takes codex or claude');
    if (opts.agent === 'codex' && !codex) die('codex.exe not found on PATH');
    if (opts.agent === 'claude' && !claudeExe()) die('claude.exe not found on PATH');
    return { agent: opts.agent, why: '--agent' };
  }
  if (!codex) {
    if (!claudeExe()) die('codex.exe와 claude.exe를 모두 찾지 못했습니다.');
    return { agent: 'claude', why: 'Codex CLI 없음' };
  }
  const codexLimit = quotaActive('codex');
  if (!codexLimit) return { agent: 'codex', why: null };
  const claudeLimit = quotaActive('claude');
  if (claudeLimit) die(`Codex와 Claude 모두 사용 한도 상태입니다 (Codex ${hhmm(codexLimit.until)}, Claude ${hhmm(claudeLimit.until)}까지). 그 뒤에 다시 실행하세요.`);
  if (!claudeExe()) die(`Codex가 ${hhmm(codexLimit.until)}까지 사용 한도 상태인데 claude.exe를 찾지 못했습니다.`);
  return { agent: 'claude', why: `Codex 한도 ${hhmm(codexLimit.until)}까지` };
}

const attemptFile = (repo) => path.join(ROOT, 'recovery', repoKey(repo) + '.json');

function requireSettledAttempt(repo) {
  const prior = readAttempt(attemptFile(repo), repo);
  if (prior?.status === 'running') {
    die('중단된 실행이 있습니다. --allow-pending으로 건너뛸 수 없습니다. 확인: jevcode recover ' + prior.runId);
  }
}

function cmdRecover(argv) {
  const { rest, opts } = parseArgs(argv, { confirm: 'bool' });
  const [id] = rest;
  if (rest.length > 1 || id?.startsWith('-') || (opts.confirm && !id)) die('usage: jevcode recover [<run-id>] [--confirm]');
  const repo = repoRoot();
  const inspect = () => inspectAttempt(repo, id, opts.confirm);
  return opts.confirm ? withRepoLock(repo, 'recover-' + id, inspect) : inspect();
}

function inspectAttempt(repo, id, confirm) {
  const file = attemptFile(repo);
  const attempt = readAttempt(file, repo);
  if (attempt?.status !== 'running') {
    if (id) die('이 작업 트리에서 중단된 실행을 찾을 수 없습니다: ' + id);
    console.log('중단된 실행이 없습니다.');
    return;
  }
  const { runId, planId, startTree, startHead, pid } = attempt;
  if (id && id !== runId) die('현재 작업 트리의 중단된 실행 ID와 일치하지 않습니다: ' + runId);
  const dir = path.join(ROOT, 'runs', runId);
  console.log('중단 여부 확인:', runId, '계획:', planId || '-', 'CLI PID:', pid);
  console.log('작업 트리:', repo, '\n실행 자료:', dir, '\n시작 스냅샷:', startTree);
  const history = loadHistory();
  const record = history.runs.find((r) => r.id === runId);
  if (record && (record.repo !== repo || record.startTree !== startTree || (record.planId ?? null) !== planId)) {
    die('실행 기록과 중단된 작업의 근거가 일치하지 않습니다.');
  }
  const { status, head, candidates } = recoveryEvidence(attempt);
  console.log('시작 HEAD:', startHead || '-', '현재 HEAD:', head || '-');
  console.log('Git 상태:', status || 'clean');
  console.log('실행 기록:', record?.executionOutcome || '없음', '리뷰:', history.reviews.get(runId)?.decision || '-',
    '커밋 기록:', history.commits.get(runId)?.sha || '-', '되돌리기 기록:', history.reverts.has(runId));
  console.log('Jevcode-Run 커밋 후보 (완료 근거 아님):', candidates === null ? '확인 불가' : candidates.join(', ') || '없음');
  let planFile;
  if (planId) {
    const plan = findPlan(planId);
    if (plan.id !== planId || plan.checkRecord.repo !== repo) die('계획과 중단된 작업의 저장소가 일치하지 않습니다.');
    if (plan.runRecord) {
      if (plan.runRecord.runId !== runId) die('계획이 다른 실행에 연결되어 있습니다.');
      console.log('기존 계획 실행 기록 유지:', runId);
    } else {
      planFile = path.join(plan.planDir, 'run.json');
      if (fs.existsSync(planFile)) die('계획 실행 기록을 확인할 수 없습니다: ' + planFile);
      console.log('확인하면 중단된 계획은 사용한 것으로 기록합니다. 다시 실행하려면 새 계획을 검사·승인하세요.');
    }
  }
  const { live, unknown } = attemptProcesses(attempt, dir);
  if (unknown.length) console.log('런처 종료 확인 불가:', unknown.join(', '));
  if (live.length) {
    console.log('실행 중이거나 종료를 확인할 수 없는 PID:', live.join(', '));
    if (confirm) die('관련 프로세스가 종료되기 전에는 중단 상태를 해제할 수 없습니다.');
    return;
  }
  if (!confirm) {
    console.log('실행기·검증·AI 리뷰·Unity 작업 종료와 파일 상태를 직접 확인한 후 해제: jevcode recover ' + runId + ' --confirm');
    return;
  }
  const at = new Date().toISOString();
  if (planFile) writeJsonAtomic(planFile, { runId, at, interrupted: true, reasons: ['CLI 중단 후 사용자 확인. 자동 수락·커밋 여부 미확인.'] });
  writeJsonAtomic(file, { ...attempt, status: 'recovered', recoveredAt: at });
  console.log('중단 상태를 해제했습니다. Git과 기존 리뷰·커밋·복구 기록은 변경하지 않았습니다.');
}

async function cmdRun(argv) {
  const { opts, rest } = parseArgs(argv, {
    tag: 'value', model: 'value', 'claude-model': 'value', agent: 'value', 'timeout-min': 'value', 'prompt-file': 'value', plan: 'value',
    'allow-pending': 'bool', 'allow-rejected': 'bool', 'no-fallback': 'bool', 'no-retry': 'bool',
  });
  const repo = repoRoot();
  return withRepoLock(repo, 'run', () => runLocked(repo, opts, rest));
}

async function runLocked(repo, opts, rest) {
  requireSettledAttempt(repo);
  const recoveryFile = attemptFile(repo);
  let approvedPlan = null;
  let fromFile = null;
  if (opts.plan) {
    if (opts['prompt-file'] || rest.length) die('--plan은 --prompt-file이나 직접 입력한 작업 문구와 함께 쓸 수 없습니다.');
    approvedPlan = loadApprovedPlan(opts.plan, repo);
    if (opts.agent && opts.agent === approvedPlan.critic) die(`D3: 이 계획은 ${approvedPlan.critic}가 비판했으므로 --agent ${opts.agent}로 실행하지 않습니다. 반대 모델로 다시 비판·승인하세요.`);
    fromFile = approvedPlan.plan;
  } else if (opts['prompt-file']) {
    fromFile = splitTask(fs.readFileSync(opts['prompt-file'], 'utf8'));
  }
  const task = fromFile ? fromFile.task : rest.join(' ');
  const reviewPoints = fromFile ? fromFile.reviewPoints : [];
  const checks = fromFile ? fromFile.checks : [];
  const protectedPaths = fromFile ? fromFile.protected : [];
  if (!task.trim()) die('usage: jevcode run [--tag t] [--agent codex|claude] [--model m] [--claude-model m] [--timeout-min n] [--prompt-file f | --plan id] [--no-fallback] [--no-retry] [--allow-pending] [--allow-rejected] "task"');

  const cfg = readConfig()[repoKey(repo)] || { verify: [], timeoutMin: 30 };
  const timeoutMs = +(opts['timeout-min'] || cfg.timeoutMin) * 60000;

  // Protecting a path that does not exist yet would let the agent create it unchecked (v0.7 D5).
  const { bad, untracked } = checkProtectedRules(repo, protectedPaths);
  if (bad.length) die(`보호 경로는 저장소 안의 상대 경로여야 합니다: ${bad.join(', ')}`);
  if (untracked.length) die(`보호 경로가 git에 추적되지 않습니다: ${untracked.join(', ')}\n  합격 검사 파일을 먼저 커밋한 뒤 run하세요.`);

  ensureLauncher();
  const codex = codexExe(); // also runs verification (codex sandbox), which needs no Codex quota
  const codexVer = codexVersion(codex);
  if (!codex) console.log('  ! Codex CLI 없음: 검증 명령을 격리 없이 돌리지 않으므로 검증은 unknown으로 기록됩니다.');
  else checkSandboxGate(codex, codexVer);
  // A task identical to one rejected for the agent's work (an old command pasted again) stops here
  // unless --allow-rejected; operational rejections (quota, timeout, ...) are meant to be rerun as-is.
  const history = loadHistory();
  const twins = rejectedTwins({ root: ROOT, runs: history.runs, reviews: history.reviews, repo, task });
  if (twins.length && !opts['allow-rejected']) {
    console.error('jevcode: 이 명령은 이전에 거절된 run과 글자까지 같습니다. 예전 명령을 다시 붙여 넣은 것 아닌지 확인하세요.');
    for (const t of twins) console.error(`  ${t.id}  거절 (${t.cause || '-'})${t.reason ? `: ${t.reason.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
    console.error('  같은 명령을 일부러 다시 돌리려면 --allow-rejected');
    process.exit(1);
  }
  const pending = pendingRuns(repo, history);
  if (pending.length && !opts['allow-pending']) {
    console.error('jevcode: 정리되지 않은 run이 있습니다. 아래 항목을 먼저 처리하세요(대부분 리뷰 화면 jevcode ui).');
    for (const p of pending) console.error(`  ${p.id}  → ${p.need}${p.files ? ` (파일 ${p.files}개)` : ''}`);
    console.error('  그대로 진행하려면 --allow-pending (다음 run이 남은 파일 위에 쌓이고, 커밋이 막힐 수 있습니다)');
    process.exit(1);
  }
  let { agent, why } = chooseAgent(opts, codex);
  if (approvedPlan && agent === approvedPlan.critic) {
    die(`D3: 이 계획은 ${approvedPlan.critic}가 비판했으므로 ${agent}로 실행하지 않습니다${why ? ` (${why})` : ''}. 다른 실행기로 돌리거나, 반대 모델로 다시 비판·승인하세요.`);
  }
  let fallbackFrom = null;
  let retryOf = null;
  let runTask = task;
  let lastOut = null;
  for (;;) {
    const out = await executeRun({ recoveryFile, agent, why, fallbackFrom, retryOf, baseTask: runTask === task ? null : task, planId: approvedPlan?.id || null, approval: approvedPlan?.approval || null, critic: approvedPlan?.critic || null, opts, task: runTask, reviewPoints, checks, protectedPaths, repo, cfg, timeoutMs, codex, codexVer });
    lastOut = out;
    if (out.fallback) {
      ({ agent, why, fallbackFrom } = { agent: 'claude', why: `Codex가 run 도중 한도 도달 (${out.id})`, fallbackFrom: out.id });
    } else if (out.handoff) {
      // One retry per command: the retried run has retryOf set, so it never retries again.
      ({ why, retryOf, runTask } = { why: `검증 실패로 재시도 (${out.id})`, retryOf: out.id, runTask: task + out.handoff });
    } else {
      break;
    }
  }
  let autoCommitted = false;
  if (approvedPlan && lastOut?.record && !lastOut.quotaStop) {
    autoCommitted = await finishApprovedRun({ approvedPlan, record: lastOut.record, aiReview: lastOut.aiReview, repo });
  }
  // Leave the marker active on any exception, including failed plan or commit bookkeeping.
  const attempt = readAttempt(recoveryFile, repo);
  if (attempt?.status !== 'running' || attempt.pid !== process.pid || attempt.runId !== lastOut.id) {
    die('실행 상태가 변경되어 완료 여부를 확인할 수 없습니다.');
  }
  writeJsonAtomic(recoveryFile, { ...attempt, status: 'completed', completedAt: new Date().toISOString() });
  return { id: lastOut?.id || null, autoCommitted };
}

async function finishApprovedRun({ approvedPlan, record, aiReview, repo }) {
  const at = new Date().toISOString();
  const branch = tryGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const savePlanRun = (info) => writeJsonAtomic(path.join(approvedPlan.planDir, 'run.json'), { runId: record.id, at, ...info });
  if (record.protectedChanged?.length) {
    savePlanRun({ autoAccepted: false, committed: false, reasons: ['보호 경로가 변경되었습니다 (D5).'] });
    return false;
  }
  const verdict = evaluateAutoAccept({ record, approval: approvedPlan.approval, critic: approvedPlan.critic, aiReview, branch });
  if (!verdict.ok) {
    console.log('\n  자동 수락 미충족 → 사람 대기열 (jevcode ui):');
    for (const r of verdict.reasons) console.log(`    - ${r}`);
    savePlanRun({ autoAccepted: false, committed: false, reasons: verdict.reasons });
    return false;
  }
  const history = loadHistory();
  const cc = commitCheck(record, history);
  if (!cc.ok) {
    console.log('\n  자동 커밋 안전 검사 실패 → 사람 대기열 (jevcode ui):');
    for (const p of cc.problems) console.log(`    - ${p}`);
    savePlanRun({ autoAccepted: false, committed: false, reasons: cc.problems });
    return false;
  }
  const review = {
    id: record.id, decision: 'accepted', cause: null,
    reason: `v0.7 자동 수락 (계획 ${approvedPlan.id})`, source: 'auto', at,
  };
  appendJsonl(REVIEWS, review);
  history.reviews.set(record.id, review);
  const cm = commitRun(record, suggestedMessage(record), { source: 'auto', history });
  if (!cm.ok) {
    console.log('\n  자동 커밋 실패 → 리뷰 화면에서 확인하세요:');
    for (const p of cm.check.problems) console.log(`    - ${p}`);
    savePlanRun({ autoAccepted: true, committed: false, reasons: cm.check.problems });
    return false;
  }
  console.log(`\n  ✓ 자동 수락·커밋 완료 (${branch} @ ${cm.commit.sha.slice(0, 7)})`);
  if (verdict.playPending.length) {
    appendJsonl(PRE_MERGE_PLAY, { runId: record.id, planId: approvedPlan.id, repo, branch, sha: cm.commit.sha, playPoints: verdict.playPending, at });
    console.log(`  ! [Play] ${verdict.playPending.length}개 항목을 병합 전 확인 목록(${PRE_MERGE_PLAY})에 남겼습니다.`);
  }
  savePlanRun({ autoAccepted: true, committed: true, sha: cm.commit.sha, playPending: verdict.playPending });
  return true;
}

async function executeAgent({ agent, opts, repo, runDir, runTemp, stateDir, timeoutMs, codex, env, promptFile }) {
  const eventsFile = path.join(runDir, 'events.jsonl');
  const stderrFile = path.join(runDir, 'stderr.txt');
  const lastMessageFile = path.join(runDir, 'last-message.txt');
  let cancelled = false;
  let child = null;
  const onSigint = () => { cancelled = true; console.log('\n  cancelling...'); child?.kill(); };
  process.on('SIGINT', onSigint);
  let stopFollow, state, execMs;
  try {
    stopFollow = followEvents(eventsFile, agent);
    const tExec = Date.now();
    const command = agent === 'claude'
      ? claudeCommand(claudeExe() || die('claude.exe not found on PATH'), opts['claude-model'] || process.env.JEVCODE_CLAUDE_MODEL)
      : [codex, 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
        '--json', '--color', 'never', '-C', repo,
        '-c', permArg(runTemp), '-c', 'default_permissions=jevcode-run', '-c', `windows.sandbox=${SANDBOX_MODE}`,
        ...HERMETIC, '-c', skillsOffArg(),
        '-c', `sqlite_home=${stateDir}`, '-c', `log_dir=${stateDir}`,
        '-o', lastMessageFile, ...(opts.model ? ['-m', opts.model] : []), '-'];
    ({ state } = await launch({
      stateFile: path.join(runDir, 'launcher.json'),
      timeoutMs, command, stdinFile: promptFile, stdoutFile: eventsFile, stderrFile, env, cwd: repo,
      onSpawn: (c) => { child = c; },
    }));
    execMs = Date.now() - tExec;
  } finally {
    try { stopFollow?.(); }
    finally { process.off('SIGINT', onSigint); }
  }

  const eventsText = fs.readFileSync(eventsFile, 'utf8');
  const stderrText = fs.readFileSync(stderrFile, 'utf8');
  const ev = agent === 'claude' ? summarizeClaudeEvents(eventsText, stderrText) : summarizeEvents(eventsText, stderrText);
  if (agent === 'claude' && ev.result?.result) fs.writeFileSync(lastMessageFile, String(ev.result.result));
  // quota_exhausted stays reserved until the provider signal is verified (design 6.2); candidates are recorded.
  const executionOutcome = cancelled ? 'cancelled'
    : state?.terminatedBy === 'timeout' ? 'timed_out'
      : !state || state.activeProcesses > 0 ? 'unknown'
        : ev.turnCompleted && state.mainExitCode === 0 ? 'completed' : 'failed';
  return { state, ev, executionOutcome, cancelled, execMs, eventsFile, lastMessageFile };
}

function recordAutomaticActions({ id, agent, planId, autoFallback, quotaStop, protectedHit, protectedWhen, protectedRevert, autoRetry }) {
  if (autoFallback) {
    // Operational stop, not a judgement of the agent's work: recorded as an automatic rejection
    // (source: 'auto') with the automatic revert, so the pending-run check lets the fallback start.
    const at = new Date().toISOString();
    appendJsonl(REVIEWS, { id, decision: 'rejected', cause: 'quota_or_rate_limit',
      reason: 'Codex 사용 한도로 중단. 변경을 자동으로 되돌리고 같은 명령을 Claude로 다시 실행함', source: 'auto', at });
    appendJsonl(REVERTS, { runId: id, restored: autoFallback.restored, removed: autoFallback.removed,
      ...(autoFallback.backup ? { backup: autoFallback.backup } : {}), at, source: 'auto' });
    console.log(`\n  → 변경 ${autoFallback.restored.length + autoFallback.removed.length}개를 되돌렸습니다. 같은 명령을 Claude로 다시 실행합니다.\n`);
  }
  if (quotaStop) {
    const at = new Date().toISOString();
    appendJsonl(REVIEWS, { id, decision: 'rejected', cause: 'quota_or_rate_limit',
      reason: `${agent} 사용 한도로 중단. 변경을 자동으로 되돌리고 계획 ${planId} 승인은 유지함`, source: 'auto', at });
    appendJsonl(REVERTS, { runId: id, restored: quotaStop.restored, removed: quotaStop.removed,
      ...(quotaStop.backup ? { backup: quotaStop.backup } : {}), at, source: 'auto' });
    console.log(`\n  → 변경 ${quotaStop.restored.length + quotaStop.removed.length}개를 되돌렸습니다. 계획 ${planId}는 승인 상태로 남습니다. 한도가 풀리면 jevcode plan run ${planId}${agent === 'claude' ? ' --agent claude' : ''}로 다시 실행하세요.\n`);
  }
  // D5 holds even when the revert failed: the run is rejected either way, never left to be accepted.
  if (protectedHit.length) {
    const at = new Date().toISOString();
    appendJsonl(REVIEWS, { id, decision: 'rejected', cause: 'protected_changed', source: 'auto', at,
      reason: `보호 경로(합격 검사)가 바뀜(${protectedWhen === 'run' ? '실행기' : '검증 명령'}): ${protectedHit.join(', ')}. `
        + (protectedRevert ? '자동으로 되돌림' : protectedWhen === 'verify' ? '자동 되돌리기 실패, 보호 파일은 직접 복구해야 함' : '자동 되돌리기 실패, 파일은 리뷰 화면에서 되돌려야 함') });
    if (protectedRevert) appendJsonl(REVERTS, { runId: id, restored: protectedRevert.restored, removed: protectedRevert.removed,
      ...(protectedRevert.backup ? { backup: protectedRevert.backup } : {}), at, source: 'auto' });
  }
  if (autoRetry) {
    const at = new Date().toISOString();
    appendJsonl(REVIEWS, { id, decision: 'rejected', cause: 'verification_failed',
      reason: '검증 실패. 변경을 자동으로 되돌리고 실패 내용을 붙여 한 번 다시 실행함', source: 'auto', at });
    appendJsonl(REVERTS, { runId: id, restored: autoRetry.restored, removed: autoRetry.removed,
      ...(autoRetry.backup ? { backup: autoRetry.backup } : {}), at, source: 'auto' });
    console.log(`\n  → 검증 실패: 변경 ${autoRetry.restored.length + autoRetry.removed.length}개를 되돌렸습니다. 실패 내용을 붙여 한 번 다시 실행합니다.\n`);
  }
}

// One agent run: snapshot, execute, record, verify, AI review. Returns { fallback: true } when Codex
// stopped on its usage limit and the tree was restored so Claude can take the same task, and
// { handoff } when verification failed and the tree was restored for one retry with that text.
async function executeRun({ recoveryFile, agent, why, fallbackFrom, retryOf = null, baseTask = null, planId = null, approval = null, critic = null, opts, task, reviewPoints = [], checks = [], protectedPaths = [], repo, cfg, timeoutMs, codex, codexVer }) {
  const id = newRunId();
  const runDir = path.join(ROOT, 'runs', id);
  const runTemp = path.join(TEMP_ROOT, id);
  const stateDir = path.join(runDir, 'codex-state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(runTemp, { recursive: true });
  // Only the names a run needs reach the agent and the verification sandbox; credentials stay out.
  const env = runEnv(process.env, { TEMP: runTemp, TMP: runTemp, ...(agent === 'claude' ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : {}) });
  const t0 = Date.now();

  try {
    const startTree = snapshotTree(repo, runDir);
    const fp0 = gitFingerprint(repo);
    const promptFile = path.join(runDir, 'prompt.txt');
    fs.writeFileSync(promptFile, approvedPlanPreamble(approval) + task);

    console.log(`run ${id} in ${repo}${opts.tag ? ` [${opts.tag}]` : ''}`);
    console.log(`  agent: ${agent}${agent === 'claude' ? ' (파일 도구만, 셸·웹 없음)' : ''}${why ? `  ← ${why}` : ''}`);
    // Echo what actually arrived: cmd.exe silently drops everything after the first line break.
    const tail = task.trim().slice(-50).replace(/\s+/g, ' ');
    console.log(`  task: ${task.length}자, ${task.split('\n').length}줄, 끝: "...${tail}"`);
    if (reviewPoints.length) console.log(`  리뷰 포인트: ${reviewPoints.length}개 (실행기에는 보내지 않음, 리뷰 화면에 표시)`);
    if (checks.length || protectedPaths.length) console.log(`  합격 검사 ${checks.length}개, 보호 경로 ${protectedPaths.length}개 (실행기에는 보내지 않음)`);
    const localServers = await localServerWarnings();
    for (const w of localServers) console.log(`  ! ${w}`);
    writeJsonAtomic(recoveryFile, {
      status: 'running', runId: id, planId, repo, agent, pid: process.pid, startedAt: new Date(t0).toISOString(),
      startTree, startHead: tryGit(repo, ['rev-parse', '--verify', 'HEAD']) || null, retryOf, fallbackFrom,
    });
    const { state, ev, executionOutcome, cancelled, execMs, eventsFile, lastMessageFile } = await executeAgent({
      agent, opts, repo, runDir, runTemp, stateDir, timeoutMs, codex, env, promptFile,
    });
    const hitLimit = !cancelled && executionOutcome !== 'completed' && ev.quotaCandidates.length > 0;
    const limit = hitLimit ? markQuota(agent, id, ev.quotaCandidates, ev.rateLimit) : null;
    if (limit) console.log(`  ! ${agent} 사용 한도 도달 (${hhmm(limit.until)}까지로 기록)`);

    const endTree = snapshotTree(repo, runDir);
    const policyStatus = gitFingerprint(repo) === fp0 ? 'clean' : 'violated';
    const delta = treeDelta(repo, startTree, endTree);
    // Snapshot trees are unreachable objects that `git gc` may prune, so keep the patch itself.
    if (startTree !== endTree) {
      const patch = execFileSync('git', ['-C', repo, '-c', 'core.quotepath=false', 'diff', startTree, endTree], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      fs.writeFileSync(path.join(runDir, 'diff.patch'), patch.length > 2_000_000 ? `${patch.slice(0, 2_000_000)}\n[truncated]\n` : patch);
    }

    // v0.7 D5: the acceptance checks are fixed before the run. An agent that touched them is rejected
    // and reverted before anything else runs: passing checks it rewrote would prove nothing.
    // --no-renames lists both sides of a rename, so moving a protected file away is caught too.
    const touchedProtected = (from, to) => (from === to || !protectedPaths.length ? [] : protectedHits(
      git(repo, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', from, to]).split('\n').filter(Boolean), protectedPaths));
    let protectedHit = touchedProtected(startTree, endTree);
    let protectedWhen = 'run';
    let protectedRevert = null;
    const rejectProtected = () => {
      console.log(`  ! 보호 경로가 바뀜(${protectedWhen === 'run' ? '실행기' : '검증 명령'}): ${protectedHit.join(', ')}. 거절하고 되돌립니다.`);
      protectedRevert = restoreToTree(repo, runDir, startTree);
      if (!protectedRevert && protectedWhen === 'verify') {
        const inStart = (f) => { try { git(repo, ['cat-file', '-e', `${startTree}:${f}`]); return true; } catch { return false; } };
        const old = protectedHit.filter(inStart);
        const added = protectedHit.filter((f) => !inStart(f));
        console.log('  ! 자동 되돌리기 실패: 검증 중 바뀐 보호 파일은 리뷰 화면으로 되돌릴 수 없습니다. 직접 복구하세요:');
        if (old.length) console.log(`    git restore --source=${startTree} -- ${old.map((f) => `"${f}"`).join(' ')}`);
        if (added.length) console.log(`    새로 생긴 파일 삭제: ${added.join(', ')}`);
      } else if (!protectedRevert) console.log('  ! 자동 되돌리기 실패: 작업 트리가 run 전 상태와 맞지 않습니다. 거절은 기록했으니 파일은 리뷰 화면에서 되돌리세요.');
    };
    if (protectedHit.length) rejectProtected();
    const verifyCommands = [...cfg.verify, ...checks];

    // Stopped on a usage limit: put the tree back and let Claude take the same task, unless told not to;
    // an approved plan that Claude cannot take is put back too and stays approved for a rerun.
    let autoFallback = null;
    let quotaStop = null;
    const fallback = quotaFallback({
      limit: !!limit, agent, critic, planRun: !!planId, cleanStop: executionOutcome === 'failed' && policyStatus === 'clean', noFallback: !!opts['no-fallback'], agentForced: !!opts.agent, protectedChanged: protectedHit.length > 0,
      claudeUsable: () => !quotaActive('claude') && !!claudeExe(),
    });
    if (fallback === 'd3') console.log('  ! Codex 한도 도달: 이 계획은 Claude가 비판해서(D3) Claude로 넘기지 않습니다.');
    if (fallback) {
      const undone = startTree === endTree ? { restored: [], removed: [] } : restoreToTree(repo, runDir, startTree);
      if (undone && fallback === 'claude') autoFallback = undone;
      else if (undone) quotaStop = undone;
      else console.log(`  ! 자동 되돌리기 실패: 작업 트리가 run 전 상태와 맞지 않아 ${fallback === 'claude' ? 'Claude로 넘기지 않습니다' : '계획은 실행된 것으로 남습니다'}. 리뷰 화면에서 처리하세요.`);
    }

    const tVerify = Date.now();
    let verification = [];
    let verificationStatus = 'skipped';
    let verifiedTreeChanged = false;
    if (!autoFallback && !quotaStop && !protectedHit.length && verifyCommands.length && !cancelled && executionOutcome !== 'unknown') {
      console.log(`  verifying (${verifyCommands.length} command${verifyCommands.length > 1 ? 's' : ''})...`);
      // Without the sandbox the agent's code would run unprotected on the host: fail closed.
      verification = codex
        ? await runVerification({ repo, runDir, runTemp, env, commands: verifyCommands, timeoutMs, codex })
        : verifyCommands.map((command) => ({ command, status: 'unknown', exitCode: null, durationMs: 0, reason: 'no codex sandbox; not run unsandboxed', tail: '' }));
      verificationStatus = verification.every((v) => v.status === 'passed') ? 'passed'
        : verification.some((v) => v.status === 'unknown') ? 'unknown' : 'failed';
      const verifiedTree = snapshotTree(repo, runDir);
      verifiedTreeChanged = verifiedTree !== endTree;
      // A script the agent planted can rewrite the checks while they run: same rule, same rejection.
      const touched = touchedProtected(endTree, verifiedTree);
      if (touched.length) {
        ({ protectedHit, protectedWhen, verificationStatus } = { protectedHit: touched, protectedWhen: 'verify', verificationStatus: 'failed' });
        rejectProtected();
      }
    }
    // Host-side Unity check after the sandboxed commands. It may make Unity write .meta files, which
    // the user commits separately, so it runs after the tree-change check above.
    if (!autoFallback && !quotaStop && !protectedHit.length && cfg.unity && !cancelled && executionOutcome !== 'unknown') {
      console.log('  unity check (host: recompile + console)...');
      verification.push(await unityCheck({ repo, runDir, index: verification.length }));
      verificationStatus = verification.every((v) => v.status === 'passed') ? 'passed'
        : verification.some((v) => v.status === 'failed') ? 'failed' : 'unknown';
    }
    const verifyMs = Date.now() - tVerify;

    // Failed verification: undo the attempt and retry once with the failure handed over, only for
    // a run that completed (not timed out, failed, cancelled or stopped on its limit) and is not
    // already the retry. A run that
    // changed nothing is not retried: the failure was already there (environment, earlier state)
    // or the agent stopped to ask, and a second run would fail the same way.
    let autoRetry = null;
    if (verificationStatus === 'failed' && executionOutcome === 'completed' && !protectedHit.length && !retryOf && !limit && !opts['no-retry']) {
      if (startTree === endTree) {
        console.log('  ! 검증 실패지만 변경이 없어 재시도하지 않습니다(실패가 run 전부터 있었거나 실행기가 멈춰 질문함).');
      } else {
        autoRetry = restoreToTree(repo, runDir, startTree);
        if (!autoRetry) console.log('  ! 자동 되돌리기 실패: 작업 트리가 run 전 상태와 맞지 않아 재시도하지 않습니다. 리뷰 화면에서 처리하세요.');
      }
    }

    const lastMessage = fs.existsSync(lastMessageFile) ? fs.readFileSync(lastMessageFile, 'utf8') : ev.messages.at(-1) || '';
    const record = {
      id, repo, tag: opts.tag || null, ...runTaskFields({ task, baseTask, planId, approval }),
      ...(reviewPoints.length ? { reviewPoints } : {}),
      ...(checks.length ? { checks } : {}),
      ...(protectedPaths.length ? { protected: protectedPaths } : {}),
      ...(protectedHit.length ? { protectedChanged: protectedHit, protectedChangedBy: protectedWhen } : {}),
      // Names only, never values: what the agent and verification could see.
      envPassed: Object.keys(env).sort(),
      agent, isolation: agent === 'claude' ? CLAUDE_ISOLATION : `codex os sandbox (${SANDBOX_MODE})`,
      codexVersion: codexVer, sandboxVerified: !!codexVer,
      model: (agent === 'claude' ? opts['claude-model'] || process.env.JEVCODE_CLAUDE_MODEL : opts.model) || null,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      ...(retryOf ? { retryOf } : {}),
      startedAt: new Date(t0).toISOString(),
      executionOutcome, verificationStatus, policyStatus, acceptanceStatus: 'needs_review',
      durations: { execMs, verifyMs, totalMs: Date.now() - t0, overheadMs: Date.now() - t0 - execMs - verifyMs },
      startTree, endTree, delta,
      commands: ev.commands, ...(ev.tools ? { tools: ev.tools.slice(0, 200) } : {}),
      denials: ev.denials, errors: ev.errors.slice(0, 5),
      usage: ev.usage, quotaSignalCandidates: ev.quotaCandidates,
      ...(limit ? { usageLimitUntil: limit.until } : {}),
      ...(ev.rateLimitWarnings ? { rateLimitWarnings: ev.rateLimitWarnings } : {}),
      ...(autoFallback ? { autoFallback: 'claude' } : {}),
      ...(quotaStop ? { quotaStop: true } : {}),
      ...(autoRetry ? { autoRetry: true } : {}),
      verification: verification.map(({ tail, ...v }) => v), verifiedTreeChanged,
      launcher: state && { terminatedBy: state.terminatedBy, activeProcesses: state.activeProcesses, mainExitCode: state.mainExitCode },
      lastMessage: lastMessage.slice(0, 4000),
      localServerWarnings: localServers,
    };
    appendJsonl(RUNS, record);

    // Raw provider output is kept only for runs that did not complete cleanly (design 5.6).
    if (executionOutcome === 'completed') fs.rmSync(eventsFile, { force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    printRun(record, verification);

    recordAutomaticActions({ id, agent, planId, autoFallback, quotaStop, protectedHit, protectedWhen, protectedRevert, autoRetry });

    // Shadow decisions (opt-in, JEVCODE_SHADOW): recorded only. The bounded state is kept so
    // providers can be backfilled later with `jevcode decide`.
    const shadowState = buildState(record, verification);
    fs.writeFileSync(path.join(runDir, 'state.txt'), shadowState);
    const shadow = await runShadow({ record, state: shadowState, decisionsFile: DECISIONS });
    if (shadow.length) console.log(` shadow: ${shadow.map(formatDecision).join(' | ')}`);
    if (shadow.some((d) => /HTTP 401/.test(d.error || ''))) {
      console.log('   ! jev 인증 실패: TYPESAFE_API_KEY를 확인하세요. 키를 바꿨다면 새 터미널에서 실행해야 적용됩니다.'
        + ` 이 run은 나중에 jevcode decide ${id} --provider jev로 채울 수 있습니다.`);
    }

    if (quotaStop) return { id, fallback: false, quotaStop: true, record, aiReview: null };
    if (autoFallback || autoRetry) return { id, fallback: !!autoFallback, ...(autoRetry ? { handoff: handoffText(verification) } : {}), record, aiReview: null };
    let aiReviewResult = null;
    if (executionOutcome !== 'cancelled' && executionOutcome !== 'unknown' && !protectedHit.length) {
      // The run is already recorded; a reviewer problem must not turn it into a crash.
      try { aiReviewResult = await aiReview({ agent, record, runDir, repo, runTemp, codex }); } catch (e) { console.log(` ! ai review 실패: ${String(e.message || e).slice(0, 300)}`); }
    }
    return { id, fallback: false, record, aiReview: aiReviewResult };
  } finally {
    fs.rmSync(runTemp, { recursive: true, force: true });
  }
}

// Second-model review of the finished run (review.mjs). Advice only; failures leave every point 'unknown'.
async function aiReview({ agent, record, runDir, repo, runTemp, codex }) {
  const claude = claudeExe();
  const usable = (name) => (name === 'claude' ? !!claude && !quotaActive('claude')
    : name === 'codex' ? !!codex && !quotaActive('codex')
      : name === 'local' ? !!process.env.JEVCODE_LOCAL_MODEL : false);
  const setting = (process.env.JEVCODE_REVIEWER || 'auto').toLowerCase();
  if (!['auto', 'claude', 'codex', 'local', 'off'].includes(setting)) {
    console.log(` ! JEVCODE_REVIEWER=${setting}는 알 수 없는 값입니다 (auto|claude|codex|local|off). AI 리뷰를 건너뜁니다.`);
    return null;
  }
  const reviewer = chooseReviewer(agent, setting, usable);
  if (!reviewer) {
    if (setting !== 'off') console.log(' ai review: 쓸 수 있는 리뷰어가 없어 건너뜁니다 (실행 파일 없음 또는 한도).');
    return null;
  }
  console.log(` ai review (${reviewer})...`);
  const reviewState = path.join(runDir, 'review-state');
  fs.mkdirSync(reviewState, { recursive: true });
  const env = runEnv(process.env, { TEMP: runTemp, TMP: runTemp, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  const verification = record.verification.map((v, i) => ({ ...v, tail: readVerifyTail(runDir, i) }));
  let result;
  try {
    result = await reviewRun({
      reviewer, runDir, record, verification, exes: { claude, codex },
      model: process.env.JEVCODE_REVIEWER_MODEL || null,
      hermetic: reviewHermeticArgs(reviewState),
      launch: (command, files) => launch({ ...files, timeoutMs: 10 * 60000, command, env, cwd: repo }),
    });
  } finally {
    fs.rmSync(reviewState, { recursive: true, force: true });
  }
  printReview(result);
  return result;
}

function readVerifyTail(runDir, i) {
  return [`verify-${i}.out.txt`, `verify-${i}.err.txt`].map((f) => path.join(runDir, f))
    .flatMap((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/) : []))
    .filter(Boolean).slice(-30).join('\n');
}

const REVIEW_MARK = { pass: '✓', fail: '✗', unknown: '?' };
function printReview(rv) {
  if (!rv) return;
  const n = (s) => rv.points.filter((p) => p.status === s).length;
  console.log(` ai review [${rv.reviewer}${rv.model ? ` ${rv.model}` : ''}]: 통과 ${n('pass')} · 실패 ${n('fail')} · 확인 불가 ${n('unknown')}${rv.error ? `  ! ${rv.error}` : ''}`);
  for (const p of rv.points.filter((x) => x.status !== 'pass')) console.log(`   ${REVIEW_MARK[p.status]} ${p.text.slice(0, 80)}\n     ${p.evidence.slice(0, 200)}`);
  if (rv.summary) console.log(`   요약: ${rv.summary.slice(0, 300)}`);
}

function printRun(r, verificationWithTail) {
  const add = r.delta.reduce((n, d) => n + (d.add || 0), 0);
  const del = r.delta.reduce((n, d) => n + (d.del || 0), 0);
  const failedCmds = r.commands.filter((c) => c.exit !== 0).length;
  console.log(`\nRun ${r.id}  [${r.executionOutcome}]  verify: ${r.verificationStatus}  policy: ${r.policyStatus}  review: ${r.acceptanceStatus}`);
  console.log(` files: ${r.delta.length} changed (+${add} -${del})`);
  for (const d of r.delta.slice(0, 20)) console.log(`   ${d.status.padEnd(4)} ${d.path} (+${d.add ?? '?'} -${d.del ?? '?'})`);
  console.log(` commands: ${r.commands.length}${failedCmds ? ` (${failedCmds} non-zero)` : ''}   denials: ${r.denials.length}`);
  for (const d of r.denials.slice(0, 5)) console.log(`   ! ${d.via}: ${d.detail}`);
  if (r.usage) console.log(` tokens: in ${fmtN(r.usage.input)} (cached ${fmtN(r.usage.cachedInput)}) out ${fmtN(r.usage.output)}`);
  console.log(` time: exec ${fmtMs(r.durations.execMs)}, verify ${fmtMs(r.durations.verifyMs)}, overhead ${fmtMs(r.durations.overheadMs)}`);
  for (const v of verificationWithTail || r.verification) {
    console.log(` verify [${v.status}] ${v.command} (exit ${v.exitCode ?? '-'}, ${fmtMs(v.durationMs)})`);
    if (v.tail && v.status !== 'passed') console.log(v.tail.split('\n').map((l) => `   | ${l}`).join('\n'));
  }
  if (r.verifiedTreeChanged) console.log(' ! verification modified the tree; results describe the pre-verification state');
  if (r.quotaSignalCandidates?.length) console.log(` ? quota signal candidates: ${r.quotaSignalCandidates.length} (see show)`);
  if (r.lastMessage) console.log(`\n${r.lastMessage.trim().split('\n').slice(0, 12).join('\n')}`);
  console.log(`\n review: jevcode review ${r.id} accept|reject [--cause <cause>] [reason]`);
}

function findRun(id, history = loadHistory()) {
  const matches = withReviews(history).filter((r) => r.id.startsWith(id));
  if (matches.length !== 1) die(matches.length ? `ambiguous id ${id}` : `no run ${id}`);
  return matches[0];
}

function cmdLog(argv) {
  const n = +(argv[0] || 15);
  const history = loadHistory();
  const runs = withReviews(history).slice(-n);
  const states = runStates(history, runs);
  for (const row of runs) {
    const r = displayRun(row);
    const tokens = r.usage ? `${fmtN(r.usage.input)}/${fmtN(r.usage.output)}` : '-';
    console.log([
      r.id, path.basename(r.repo).padEnd(14).slice(0, 14), (r.tag || '').padEnd(10).slice(0, 10),
      r.executionOutcome.padEnd(9), r.verificationStatus.padEnd(8), r.policyStatus.padEnd(8),
      `${r.delta.length}f`.padStart(4), tokens.padStart(15), r.acceptanceStatus, states.get(r.id).nextAction,
    ].join('  '));
  }
}

function cmdShow(argv) {
  const history = loadHistory();
  const row = findRun(argv[0] || die('usage: jevcode show <id>'), history);
  const r = displayRun(row);
  const state = runStates(history, [row]).get(row.id);
  printRun(r);
  console.log(' next:', state.nextAction, state.reason);
  console.log(`\n task: ${r.task.split('\n')[0].slice(0, 200)}`);
  for (const c of r.commands) console.log(`   $ ${c.command.slice(0, 140)} -> exit ${c.exit}`);
  for (const q of r.quotaSignalCandidates || []) console.log(`   ? ${q}`);
  for (const d of readJsonl(DECISIONS).filter((x) => x.runId === r.id)) console.log(`   ~ ${formatDecision(d)}`);
  printReview(readReview(path.join(ROOT, 'runs', r.id)));
  if (r.review) console.log(` reviewed: ${r.review.decision}${r.review.cause ? ` (cause: ${r.review.cause})` : ''}${r.review.reason ? ` - ${r.review.reason}` : ''}`);
  const raw = path.join(ROOT, 'runs', r.id);
  console.log(`\n artifacts: ${raw}`);
}

function cmdReview(argv) {
  const { opts, rest } = parseArgs(argv, { cause: 'value' });
  const [id, decision, ...reason] = rest;
  if (!['accept', 'reject'].includes(decision)) die(`usage: jevcode review <id> accept|reject [--cause <${CAUSES.join('|')}>] [reason]`);
  if (opts.cause && !CAUSES.includes(opts.cause)) die(`unknown cause ${opts.cause}; one of ${CAUSES.join(', ')}`);
  const { repo } = findRun(id);
  return withRepoLock(repo, 'review-' + id, () => {
    const r = findRun(id);
    if (r.repo !== repo) die('실행 기록의 저장소가 변경되었습니다.');
    appendJsonl(REVIEWS, {
      id: r.id, decision: decision === 'accept' ? 'accepted' : 'rejected', cause: opts.cause || null,
      reason: reason.join(' ') || null, source: 'cli', at: new Date().toISOString(),
    });
    console.log(`${r.id}: ${decision}ed`);
  }, { reviewOnly: true });
}

async function cmdDecide(argv) {
  const { opts, rest } = parseArgs(argv, { provider: 'value' });
  const runs = readJsonl(RUNS);
  const targets = rest[0] === '--all' ? runs : [findRun(rest[0] || die('usage: jevcode decide <id>|--all [--provider rules|jev]'))];
  const active = providers(opts.provider);
  if (!active.length) die(opts.provider === 'jev' ? 'set TYPESAFE_API_KEY to use the jev provider' : opts.provider ? `no provider ${opts.provider}` : 'name one with --provider rules|jev, or set JEVCODE_SHADOW');
  if (active.some((p) => p.name !== 'rules')) console.log(`sending to TypeSafe per run: ${FIELDS_SENT.join('; ')}`);
  for (const r of targets) {
    const file = path.join(ROOT, 'runs', r.id, 'state.txt');
    if (!fs.existsSync(file)) { console.log(`${r.id}: no stored state, skipped`); continue; }
    const out = await runShadow({ record: r, state: fs.readFileSync(file, 'utf8'), decisionsFile: DECISIONS, only: opts.provider });
    console.log(`${r.id}: ${out.map(formatDecision).join('  |  ')}`);
  }
}

function cmdBypass(argv) {
  appendJsonl(BYPASSES, { at: new Date().toISOString(), cwd: process.cwd(), note: argv.join(' ') || null });
  console.log('bypass recorded');
}

function cmdStats() {
  const runs = withReviews(loadHistory());
  const bypasses = readJsonl(BYPASSES).length;
  const count = (key) => runs.reduce((m, r) => ((m[r[key]] = (m[r[key]] || 0) + 1), m), {});
  const withUsage = runs.filter((r) => r.usage);
  const avg = (values) => {
    const xs = values.filter(Number.isFinite);
    return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
  };
  console.log(`runs: ${runs.length}   bypasses: ${bypasses}   bypass ratio: ${runs.length + bypasses ? Math.round((100 * bypasses) / (runs.length + bypasses)) : 0}%`);
  console.log(`execution:    ${JSON.stringify(count('executionOutcome'))}`);
  console.log(`verification: ${JSON.stringify(count('verificationStatus'))}`);
  console.log(`policy:       ${JSON.stringify(count('policyStatus'))}`);
  console.log(`acceptance:   ${JSON.stringify(count('acceptanceStatus'))}`);
  // Claude runs have a different agent and a weaker isolation; evaluate them apart from Codex.
  console.log(`agent:        ${JSON.stringify(runs.reduce((m, r) => ((m[r.agent || 'codex'] = (m[r.agent || 'codex'] || 0) + 1), m), {}))}`);
  console.log(`avg tokens:   in ${fmtN(avg(withUsage.map((r) => r.usage.input)))}, cached ${fmtN(avg(withUsage.map((r) => r.usage.cachedInput)))}, out ${fmtN(avg(withUsage.map((r) => r.usage.output)))}`);
  console.log(`avg time:     exec ${fmtMs(avg(runs.map((r) => r.durations?.execMs)))}, verify ${fmtMs(avg(runs.map((r) => r.durations?.verifyMs)))}, overhead ${fmtMs(avg(runs.map((r) => r.durations?.overheadMs)))}`);
  const tags = [...new Set(runs.map((r) => r.tag).filter(Boolean))];
  for (const tag of tags) {
    const t = withUsage.filter((r) => r.tag === tag);
    console.log(`tag ${tag}: ${runs.filter((r) => r.tag === tag).length} runs, avg in ${fmtN(avg(t.map((r) => r.usage.input)))} out ${fmtN(avg(t.map((r) => r.usage.output)))}`);
  }
}

function locatePlan(id) {
  const plansRoot = path.join(ROOT, 'plans');
  const entries = fs.existsSync(plansRoot)
    ? fs.readdirSync(plansRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith(id)).map((e) => e.name)
    : [];
  if (entries.length !== 1) die(entries.length ? `ambiguous plan id ${id}` : `no plan ${id}`);
  const planDir = path.join(plansRoot, entries[0]);
  const checkFile = path.join(planDir, 'check.json');
  const taskFile = path.join(planDir, 'task.md');
  if (!fs.existsSync(checkFile) || !fs.existsSync(taskFile)) die(`계획 기록이 손상되었습니다: ${planDir}`);
  const checkRecord = JSON.parse(fs.readFileSync(checkFile, 'utf8'));
  return { id: entries[0], planDir, taskFile, checkRecord };
}

function withPlanLock(id, operation, action) {
  const found = locatePlan(id);
  const repo = found.checkRecord.repo;
  if (!fs.existsSync(repo)) die(`저장소 경로가 없습니다: ${repo}`);
  return withRepoLock(repo, operation + '-' + found.id, () => {
    const plan = findPlan(found.id);
    if (plan.checkRecord.repo !== repo) die('계획 기록의 저장소가 변경되었습니다.');
    return action(plan);
  });
}

function findPlan(id) {
  const found = locatePlan(id);
  const { planDir, taskFile } = found;
  const taskRaw = fs.readFileSync(taskFile, 'utf8');
  const readOpt = (name) => {
    const f = path.join(planDir, name);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  return {
    ...found, taskRaw, plan: splitTask(taskRaw),
    critiqueRecord: readOpt('critique.json'),
    approvalRecord: readOpt('approval.json'),
    runRecord: readOpt('run.json'),
  };
}

function loadApprovedPlan(id, repo) {
  const found = findPlan(id);
  if (!found.approvalRecord) die(`승인되지 않은 계획입니다: ${found.id}. 먼저 jevcode plan approve ${found.id}를 실행하세요.`);
  if (!found.checkRecord?.ok || !isCloudPassCritique(found.critiqueRecord)) die(`검사 또는 클라우드 비판이 유효하지 않습니다: ${found.id}. 다시 비판·승인하세요.`);
  if (found.approvalRecord.repo !== repo) die(`이 계획은 다른 저장소용입니다: ${found.approvalRecord.repo}`);
  if (taskDigest(found.taskRaw) !== found.approvalRecord.taskSha1) die(`승인 이후 계획 파일이 변경되었습니다: ${found.id}`);
  if (found.runRecord) die(`이미 실행된 계획입니다: ${found.id} (run ${found.runRecord.runId})`);
  return { id: found.id, planDir: found.planDir, plan: found.plan, approval: found.approvalRecord, critic: found.critiqueRecord.critic };
}

// jevcode plan check|critique|approve|list|run (v0.7 steps 2-4).
async function cmdPlan(argv) {
  const [sub, ...restArgs] = argv;
  if (sub === 'critique') return cmdPlanCritique(restArgs);
  if (sub === 'approve') return cmdPlanApprove(restArgs);
  if (sub === 'list') return cmdPlanList(restArgs);
  if (sub === 'run') return cmdPlanRun(restArgs);
  const { rest } = parseArgs(restArgs, {});
  const [file] = rest;
  if (sub !== 'check' || !file) die('usage: jevcode plan check <file> | critique <id> | approve <id> [--auto-play] | list [--all] | run <id>|--all');
  const repo = repoRoot();
  const id = newRunId();
  return withRepoLock(repo, 'plan-' + id, () => checkPlan(repo, file, id));
}

async function checkPlan(repo, file, id) {
  requireSettledAttempt(repo);
  const taskRaw = fs.readFileSync(file, 'utf8');
  const plan = splitTask(taskRaw);
  const cfg = readConfig()[repoKey(repo)] || { timeoutMin: 30 };
  const { bad, untracked } = checkProtectedRules(repo, plan.protected);
  const codex = plan.checks.length ? codexExe() : null;
  if (plan.checks.length && !codex) die('Codex CLI 없음: 합격 검사를 격리 없이 돌리지 않으므로 계획을 검사할 수 없습니다.');
  if (codex) checkSandboxGate(codex, codexVersion(codex));
  const planDir = path.join(ROOT, 'plans', id);
  const runTemp = path.join(TEMP_ROOT, `plan-${id}`);
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, 'task.md'), taskRaw, 'utf8');
  let results = [];
  let treeChanged = [];
  if (plan.checks.length) {
    try {
      fs.mkdirSync(runTemp, { recursive: true });
      const before = snapshotTree(repo, planDir);
      console.log(`  합격 검사 ${plan.checks.length}개를 지금 코드에서 돌립니다 (모두 실패해야 합니다)...`);
      results = await runVerification({ repo, runDir: planDir, runTemp, env: runEnv(process.env, { TEMP: runTemp, TMP: runTemp }),
        commands: plan.checks, timeoutMs: +cfg.timeoutMin * 60000, codex });
      const after = snapshotTree(repo, planDir);
      if (after !== before) {
        treeChanged = treeDelta(repo, before, after).map((d) => d.path);
        if (!restoreToTree(repo, planDir, before)) console.log('  ! 되돌리기 실패: 작업 트리를 직접 확인하세요.');
      }
    } finally {
      fs.rmSync(runTemp, { recursive: true, force: true });
    }
  }
  const verdict = judgePlan({ ...plan, protectedPaths: plan.protected, bad, untracked, results, treeChanged, isTracked: (p) => isTracked(repo, p) });
  const record = { id, repo, file: path.resolve(file), at: new Date().toISOString(), ...verdict,
    checks: results, protected: plan.protected, reviewPoints: plan.reviewPoints };
  fs.writeFileSync(path.join(planDir, 'check.json'), JSON.stringify(record, null, 2));
  for (const r of results) {
    console.log(`  ${r.status === 'failed' ? 'ok  ' : 'ERR '} ${r.status.padEnd(9)} ${r.command}`);
    // Why it failed matters: a check must fail because the feature is missing, not because of a typo.
    // Runtimes end with noise (stack frames, a version line); prefer the lines that name the error.
    const lines = r.tail.split('\n').filter((l) => l.trim());
    const why = lines.filter((l) => /error|cannot|not found|assert|fail|missing|오류|실패/i.test(l));
    if (r.status === 'failed') for (const l of (why.length ? why : lines).slice(-2)) console.log(`         | ${l.slice(0, 200)}`);
  }
  for (const e of verdict.errors) console.log(`  오류: ${e}`);
  for (const w of verdict.warnings) console.log(`  경고: ${w}`);
  console.log(verdict.ok ? `  계획 검사 통과 (${id})` : `  계획 검사 실패 (${id})`);
  console.log(`  기록: ${planDir}`);
  if (!verdict.ok) process.exit(1);
}

async function cmdPlanCritique(argv) {
  const { opts, rest } = parseArgs(argv, { agent: 'value', critic: 'value', model: 'value', 'local-preflight': 'bool' });
  const [id] = rest;
  if (!id || rest.length > 1 || id.startsWith('-')) die('usage: jevcode plan critique <plan-id> [--agent codex|claude] [--critic claude|codex|agy] [--model m] [--local-preflight]');
  const agent = opts.agent || 'codex';
  if (!['codex', 'claude'].includes(agent)) die('--agent takes codex or claude');
  if (opts.critic && !CRITIC_MODELS.includes(opts.critic)) die('--critic takes claude, codex or agy');
  if (opts.critic === agent) die(`D3: 실행기(${agent})와 같은 모델로는 계획을 비판하지 않습니다 (--critic ${opts.critic}).`);
  if (opts.critic === 'agy' && opts.model && !isGeminiModel(opts.model)) die(`D3: agy 비판에는 Gemini 모델(gemini-*)만 씁니다 (--model ${opts.model}).`);
  return withPlanLock(id, 'critique', (found) => critiqueLocked(found, agent, opts));
}

async function critiqueLocked({ planDir, checkRecord, plan }, agent, opts) {
  if (!checkRecord.ok) die(`계획 형식 검사(jevcode plan check)를 통과한 계획만 비판할 수 있습니다: ${checkRecord.id}`);
  const preflight = opts['local-preflight'] || process.env.JEVCODE_LOCAL_PREFLIGHT === '1';
  if (preflight && !process.env.JEVCODE_LOCAL_MODEL) die('로컬 사전 거르기(--local-preflight / JEVCODE_LOCAL_PREFLIGHT=1)에는 JEVCODE_LOCAL_MODEL이 필요합니다.');
  const startedAt = Date.now();
  const file = path.join(planDir, 'critique-progress.json');
  const progress = (stage, error) => {
    const stageAt = Date.now();
    // Codex cloud review can spend a separate timeout window on the sandbox gate before launch.
    const deadline = stageAt + (stage === 'cloud' ? 2 : 1) * CRITIQUE_TIMEOUT_MS;
    const tmp = `${file}.${process.pid}.tmp`;
    const model = stage === 'local' ? process.env.JEVCODE_LOCAL_MODEL : undefined;
    // Display-only marker (the UI reads it every 2 s, which can lock it on Windows): never let it change the verdict.
    try {
      fs.writeFileSync(tmp, JSON.stringify({ stage, startedAt, stageAt, deadline, pid: process.pid, model, error }), 'utf8');
      fs.renameSync(tmp, file);
    } catch (e) {
      console.log(`  ! 진행 표시 기록 실패(${stage}): ${e.code || e.message}`);
    }
  };
  try {
    progress(preflight ? 'local' : 'cloud');
    process.exitCode = await runPlanCritique({ agent, opts, planDir, checkRecord, plan, preflight, progress });
    progress('finished');
  } catch (e) {
    progress('failed', String(e.message || e).slice(0, 500));
    console.error(`jevcode: ${e.message || e}`);
    process.exitCode = 1;
  }
}

async function runPlanCritique({ agent, opts, planDir, checkRecord, plan, preflight, progress }) {
  // Re-critiquing a plan invalidates any previous approval and verdict until it passes again, even
  // when this critique stops early (no critic, quota, launcher or gate failure).
  fs.rmSync(path.join(planDir, 'approval.json'), { force: true });
  fs.rmSync(path.join(planDir, 'critique.json'), { force: true });

  let localPreflight = null;
  if (preflight) {
    console.log(`plan critique preflight ${checkRecord.id} (local: ${process.env.JEVCODE_LOCAL_MODEL})...`);
    localPreflight = await preflightCritiqueLocal({ planDir, plan, checkRecord, repo: checkRecord.repo, isTracked: (p) => isTracked(checkRecord.repo, p) });
    const lBlock = localPreflight.issues.filter((i) => i.severity === 'blocking').length;
    const lWarn = localPreflight.issues.filter((i) => i.severity === 'warning').length;
    console.log(`  로컬 사전 거르기: ${localPreflight.verdict} (차단 ${lBlock} · 경고 ${lWarn}, ${fmtMs(localPreflight.latencyMs)})${localPreflight.error ? `  ! ${localPreflight.error}` : ''}`);
    for (const i of localPreflight.issues) console.log(`  ${i.severity === 'blocking' ? '✗' : '!'} [${i.area}] ${i.detail}`);
    if (localPreflight.summary) console.log(`  요약: ${localPreflight.summary}`);
    if (localPreflight.blocked) {
      console.log(`  로컬 사전 거르기에서 차단되어 클라우드 호출을 건너뜁니다. 기록: ${path.join(planDir, 'critique-local.json')}`);
      return 1;
    }
    progress('cloud');
    console.log('  로컬 단독 통과는 인정하지 않으므로 클라우드 비판 모델(반대 모델, 없으면 agy)로 최종 비판합니다.');
  }

  const claude = claudeExe();
  const codex = codexExe();
  const agy = whereExe('agy');
  const other = agent === 'codex' ? 'claude' : 'codex';
  const usable = (name) => (name === 'claude' ? !!claude && !quotaActive('claude') : name === 'codex' ? !!codex && !quotaActive('codex') : name === 'agy' ? !!agy : false);
  const want = opts.critic || null;
  const critic = chooseCritic(agent, usable, want);
  const limit = quotaActive(other);
  const otherWhy = limit ? `${hhmm(limit.until)}까지 사용 한도 상태` : '실행 파일 없음';
  if (!critic) {
    if (want) throw new Error(`지정한 계획 비판 모델(${want})을 쓸 수 없습니다 (${want === 'agy' ? '실행 파일 없음' : want === other ? otherWhy : '사용 불가'}). --critic을 빼면 쓸 수 있는 다른 비판 모델로 넘어갑니다.`);
    throw new Error(`계획 비판 모델(${other})을 쓸 수 없고(${otherWhy}) agy(Antigravity CLI)도 찾지 못했습니다. D3 규칙상 실행기(${agent})와 같은 모델로는 비판하지 않습니다.`);
  }
  const model = critic === 'agy' ? agyModel(opts.model) : opts.model || null;
  if (critic === 'agy') {
    const ignored = opts.model && opts.model !== model ? ` (--model ${opts.model}은 Gemini가 아니라 무시)` : '';
    console.log(`  ${want ? '' : `계획 비판 모델(${other})을 쓸 수 없어(${otherWhy}) `}agy(${model})로 비판합니다${ignored}. 계획과 넣은 검사·보호 파일 내용이 Google(Antigravity)로 전송됩니다.`);
  }
  const rejectReview = (message) => { throw new Error(message); };
  ensureLauncher(rejectReview);
  if (critic === 'codex') checkSandboxGate(codex, codexVersion(codex), rejectReview);

  console.log(`plan critique ${checkRecord.id} (executor: ${agent}, critic: ${critic}${model ? ` ${model}` : ''})...`);
  const runTemp = path.join(TEMP_ROOT, `critique-${checkRecord.id}`);
  const critiqueState = path.join(planDir, 'critique-state');
  fs.mkdirSync(runTemp, { recursive: true });
  fs.mkdirSync(critiqueState, { recursive: true });
  const env = runEnv(process.env, { TEMP: runTemp, TMP: runTemp, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  let result;
  try {
    result = await critiquePlan({
      critic, agent, planDir, plan, checkRecord, exes: { claude, codex, agy },
      model, localPreflight,
      repo: checkRecord.repo, isTracked: (p) => isTracked(checkRecord.repo, p), timeoutSec: CRITIQUE_TIMEOUT_MS / 1000 - 30,
      hermetic: reviewHermeticArgs(critiqueState),
      // agy gets the empty temp dir, so it has no repo to roam; its check sources are inlined.
      launch: (command, files) => launch({ ...files, timeoutMs: CRITIQUE_TIMEOUT_MS, command, env, cwd: critic === 'agy' ? runTemp : checkRecord.repo }),
    });
  } finally {
    fs.rmSync(critiqueState, { recursive: true, force: true });
    fs.rmSync(runTemp, { recursive: true, force: true });
  }
  const blocking = result.issues.filter((i) => i.severity === 'blocking').length;
  const warnings = result.issues.filter((i) => i.severity === 'warning').length;
  console.log(`  판정: ${result.verdict} (차단 ${blocking} · 경고 ${warnings}, ${fmtMs(result.latencyMs)})${result.error ? `  ! ${result.error}` : ''}`);
  for (const i of result.issues) console.log(`  ${i.severity === 'blocking' ? '✗' : '!'} [${i.area}] ${i.detail}`);
  if (result.summary) console.log(`  요약: ${result.summary}`);
  console.log(`  기록: ${path.join(planDir, 'critique.json')}`);
  return result.ok ? 0 : 1;
}

function cmdPlanApprove(argv) {
  const { opts, rest } = parseArgs(argv, { 'auto-play': 'bool' });
  const [id] = rest;
  if (!id || rest.length > 1 || id.startsWith('-')) die('usage: jevcode plan approve <plan-id> [--auto-play]');
  return withPlanLock(id, 'approve', (found) => approveLocked(found, opts));
}

function approveLocked({ planDir, checkRecord, critiqueRecord, taskRaw }, opts) {
  let approval;
  try {
    approval = approvePlan({ planDir, checkRecord, critiqueRecord, taskText: taskRaw, autoPlay: !!opts['auto-play'] });
  } catch (e) {
    die(e.message);
  }
  console.log(`  계획 승인 완료: ${approval.planId}${approval.autoPlay ? ' ([Play] 자동 진행 켜짐)' : ''}`);
  if (approval.playPoints.length) {
    console.log(`  [Play] 항목 ${approval.playPoints.length}개: ${approval.autoPlay ? '자동 커밋 후 병합 전 확인 목록으로 미룸' : 'run 뒤 사람 대기열로 이동'}`);
  }
  console.log(`  기록: ${path.join(planDir, 'approval.json')}`);
}

function cmdPlanList(argv) {
  const { opts } = parseArgs(argv, { all: 'bool' });
  const repo = opts.all ? null : repoRoot();
  const plans = listPlans(path.join(ROOT, 'plans'), repo);
  if (!plans.length) { console.log('기록된 계획이 없습니다.'); return; }
  for (const p of plans) {
    const runTag = p.runId ? `run:${p.runId}${p.committed ? '(auto)' : p.autoAccepted ? '(auto-uncommitted)' : ''}` : null;
    const flags = [p.autoPlay ? 'auto-play' : null, runTag].filter(Boolean).join(' ');
    console.log([p.id, p.status.padEnd(9), path.basename(p.repo).padEnd(16).slice(0, 16), flags, p.file ? path.basename(p.file) : ''].join('  ').trimEnd());
  }
}

async function cmdPlanRun(argv) {
  const allIdx = argv.indexOf('--all');
  if (allIdx !== -1) {
    const pass = argv.filter((_, i) => i !== allIdx);
    const repo = repoRoot();
    requireSettledAttempt(repo);
    const queue = listPlans(path.join(ROOT, 'plans'), repo).filter((p) => p.status === 'approved');
    if (!queue.length) { console.log('대기 중인 승인 계획이 없습니다.'); return; }
    console.log(`승인된 계획 ${queue.length}개를 순서대로 실행합니다...`);
    for (const [i, p] of queue.entries()) {
      console.log(`\n=== [${i + 1}/${queue.length}] plan ${p.id} ===`);
      const out = await cmdRun(['--plan', p.id, ...pass]);
      if (!out?.autoCommitted) {
        console.log(`\n계획 ${p.id}가 자동 커밋되지 않아 남은 계획 ${queue.length - i - 1}개 실행을 중단합니다.`);
        process.exit(1);
      }
    }
    return;
  }
  const [id, ...pass] = argv;
  if (!id || id.startsWith('-')) die('usage: jevcode plan run <plan-id>|--all [run flags...]');
  await cmdRun(['--plan', id, ...pass]);
}

// ---------------------------------------------------------------- main

const [command, ...argv] = process.argv.slice(2);
const commands = {
  init: cmdInit, run: cmdRun, recover: cmdRecover, log: cmdLog, show: cmdShow, review: cmdReview, bypass: cmdBypass,
  stats: cmdStats, decide: cmdDecide, plan: cmdPlan,
  ui: async () => (await import('./ui.mjs')).start(),
  'check-unity': cmdCheckUnity,
};
if (!commands[command]) {
  console.log('usage: jevcode init|run|recover|plan check|critique|approve|list|run|log|show|review|decide|bypass|stats|ui|check-unity  (see header of jevcode.mjs)');
  process.exit(command ? 1 : 0);
}
try {
  await commands[command](argv);
} catch (e) {
  if (e instanceof RepositoryBusy) die(e.message);
  throw e;
}
