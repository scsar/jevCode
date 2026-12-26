// `jevcode ui`: local review screen (design v0.6).
//
// Serves ui.html on 127.0.0.1 with a per-launch token, reads the same JSONL files as the CLI and
// appends reviews / bypasses in the same format. Each run's AI review (review.mjs) is shown next
// to its review points.

import { ROOT, FILES, append, readJsonl, loadHistory, listPlanReviews } from './records.mjs';
import { displayRun } from './state.mjs';
import { commitCheck, commitRun, revertCheck, revertRun, runStates } from './changes.mjs';
import { RepositoryBusy, withRepoLock } from './lock.mjs';
import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAUSES, QUESTIONS } from './decisions.mjs';
import { readReview } from './review.mjs';
import { rejectedTwins, taskText } from './twins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
function latestDecisions() {
  const byRun = new Map();
  for (const d of readJsonl(FILES.decisions)) {
    if (!byRun.has(d.runId)) byRun.set(d.runId, {});
    byRun.get(d.runId)[d.provider] = d;
  }
  return byRun;
}

// Verification output is split into .out/.err files; failures usually land on stderr.
function readTail(outFile, lines) {
  const text = [outFile, outFile.replace('.out.', '.err.')]
    .filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, 'utf8').trimEnd())
    .filter(Boolean)
    .join('\n');
  return text ? text.split(/\r?\n/).slice(-lines).join('\n') : null;
}

function listRuns() {
  const history = loadHistory();
  const states = runStates(history);
  const decisions = latestDecisions();
  return history.runs.reverse().map((r) => ({
    state: states.get(r.id),
    id: r.id,
    repo: path.basename(r.repo),
    tag: r.tag,
    task: String(r.task ?? '').split('\n')[0].slice(0, 140),
    startedAt: r.startedAt,
    executionOutcome: r.executionOutcome,
    verificationStatus: r.verificationStatus,
    policyStatus: r.policyStatus,
    files: r.delta?.length ?? 0,
    denials: r.denials?.length ?? 0,
    usage: r.usage,
    review: history.reviews.get(r.id) || null,
    commit: history.commits.get(r.id) || null,
    reverted: history.reverts.has(r.id),
    humanTasks: /사람이 할 일/.test(r.lastMessage || ''),
    shadow: decisions.get(r.id) || {},
    aiFails: (readReview(path.join(ROOT, 'runs', r.id))?.points || []).filter((p) => p.status === 'fail').length,
  }));
}

function runDetail(id) {
  const history = loadHistory();
  const row = history.runs.find((r) => r.id === id);
  if (!row) return null;
  const run = displayRun(row);
  const dir = path.join(ROOT, 'runs', id);
  const patchFile = path.join(dir, 'diff.patch');
  const patch = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : null;
  const review = history.reviews.get(id) || null;
  return {
    run,
    state: runStates(history, [row]).get(id),
    prompt: taskText(ROOT, run),
    // Earlier runs rejected for the agent's work with the very same task: shown so a re-pasted old
    // command is visible from the record itself.
    twins: rejectedTwins({ root: ROOT, runs: history.runs, reviews: history.reviews, repo: run.repo, task: run.baseTask ?? taskText(ROOT, run), beforeId: run.id }),
    review,
    aiReview: readReview(dir),
    decisions: readJsonl(FILES.decisions).filter((d) => d.runId === id),
    verificationTails: run.verification.map((_, i) => readTail(path.join(dir, `verify-${i}.out.txt`), 60)),
    patch: patch && patch.length > 400_000 ? `${patch.slice(0, 400_000)}\n[truncated in UI]` : patch,
    hasRawEvents: fs.existsSync(path.join(dir, 'events.jsonl')),
    dir,
  };
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      // Drop the rest instead of destroying the socket, so the error response still reaches the client.
      if (data === null) return;
      data += c;
      if (data.length > 100_000) { data = null; reject(new Error('body too large')); }
    });
    req.on('end', () => {
      if (data === null) return;
      try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); }
    });
  });
}

export async function start() {
  const token = crypto.randomBytes(18).toString('base64url');
  const html = fs.readFileSync(path.join(HERE, 'ui.html'), 'utf8');
  let origin = '';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    // Only this launch's page may talk to the server: exact Host (no DNS rebinding) + token.
    if (req.headers.host !== new URL(origin).host) return send(res, 403, { error: 'bad host' });
    if (url.pathname === '/') {
      if (url.searchParams.get('t') !== token) return send(res, 403, 'forbidden', 'text/plain');
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (req.headers['x-jevcode-token'] !== token) return send(res, 403, { error: 'bad token' });
    try {
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/api/meta') return send(res, 200, { causes: CAUSES, causeText: QUESTIONS.failure_cause.criteria });
      if (req.method === 'GET' && url.pathname === '/api/runs') return send(res, 200, listRuns());
      if (req.method === 'GET' && url.pathname === '/api/plan-reviews') return send(res, 200, listPlanReviews(FILES.plans, { includeProgress: true }));
      const findRun = (id) => readJsonl(FILES.runs).find((r) => r.id === id);
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'runs' && ['commit-check', 'revert-check'].includes(parts[3])) {
        const history = loadHistory();
        const run = history.runs.find((r) => r.id === parts[2]);
        const check = parts[3] === 'commit-check' ? commitCheck : revertCheck;
        return run ? send(res, 200, check(run, history)) : send(res, 404, { error: 'no run' });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'runs' && parts.length === 4) {
        const [, , id, action] = parts;
        const commit = action === 'commit' || action === 'accept-and-commit';
        const revert = action === 'revert' || action === 'reject-and-revert';
        if (!commit && !revert && action !== 'review') return send(res, 404, { error: 'not found' });
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'body' });
        const combined = action === 'accept-and-commit' || action === 'reject-and-revert';
        const decision = combined ? (commit ? 'accepted' : 'rejected') : body.decision;
        if (combined || action === 'review') {
          if (!['accepted', 'rejected'].includes(decision) || (body.decision !== undefined && body.decision !== decision)) {
            return send(res, 400, { error: 'decision' });
          }
          if (body.cause && !CAUSES.includes(body.cause)) return send(res, 400, { error: 'cause' });
        }
        const message = String(body.message || '').trim();
        if (commit && (!message || message.length > 500)) return send(res, 400, { error: '커밋 메시지가 비었거나 너무 깁니다.' });
        const initial = findRun(id);
        if (!initial) return send(res, 404, { error: 'no run' });
        return await withRepoLock(initial.repo, action + '-' + id, () => {
          const history = loadHistory();
          const run = history.runs.find((r) => r.id === id);
          if (!run || run.repo !== initial.repo) return send(res, 409, { error: '실행 기록이 변경되었습니다. 새로고침하세요.' });
          if (combined && (history.commits.has(id) || history.reverts.has(id))) return send(res, 409, { error: '이미 처리한 실행입니다. 새로고침하세요.' });
          if (combined || action === 'review') {
            const review = {
              id, decision, cause: body.cause || null,
              reason: String(body.note || '').slice(0, 2000) || null,
              // Which review points (from the task file) the person ticked as checked.
              ...(Array.isArray(body.checklist) ? { checklist: body.checklist.slice(0, 30).map(Boolean) } : {}),
              source: 'ui', at: new Date().toISOString(),
            };
            append(FILES.reviews, review);
            history.reviews.set(id, review);
            if (!combined) return send(res, 200, review);
          }
          return send(res, 200, commit ? commitRun(run, message, { history }) : revertRun(run, history));
        }, { reviewOnly: action === 'review' });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'runs' && parts[2]) {
        const detail = runDetail(parts[2]);
        return detail ? send(res, 200, detail) : send(res, 404, { error: 'no run' });
      }
      if (req.method === 'POST' && url.pathname === '/api/bypass') {
        const body = await readBody(req);
        append(FILES.bypasses, { at: new Date().toISOString(), cwd: null, note: String(body.note || '').slice(0, 500) || null, source: 'ui' });
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e.code === 'ENOENT' && req.method === 'POST') return send(res, 404, { error: '저장소 또는 파일을 찾을 수 없습니다.' });
      if (e instanceof RepositoryBusy) return send(res, 409, { error: '저장소가 사용 중입니다. 작업이 끝나면 다시 시도하세요.' });
      return send(res, 500, { error: String(e.message || e) });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const link = `${origin}/?t=${token}`;
  console.log(`jevcode ui: ${link}\n(Ctrl+C to stop)`);
  if (!process.env.JEVCODE_UI_NO_OPEN) exec(`start "" "${link}"`);
  return server;
}
