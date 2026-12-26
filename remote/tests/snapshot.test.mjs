// Snapshot converter, page renderer and API handler, on synthetic plan records in os.tmpdir() only.
// Run from the repo root: node --test "remote/tests/*.test.mjs"
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `jevcode-remote-${name}-`));
process.env.JEVCODE_HOME = tmp('home');
const { buildSnapshot } = await import('../snapshot.mjs');
const { snapshotHandler } = await import('../api/snapshot.js');

const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-02T10:00:00.000Z';
const LEAKS = ['LEAK_SUMMARY', 'LEAK_DETAIL', 'LEAK_PATH', 'LEAK_TITLE', 'LEAK_REPO', 'LEAK_ERROR', 'LEAK_MODEL', 'LEAK_AREA', 'LEAK_ID'];
const issue = (severity, area) => ({ severity, area, detail: 'LEAK_DETAIL', title: 'LEAK_TITLE' });
const local = (extra) => ({ verdict: 'revise', blocked: false, model: 'qwen3:8b', latencyMs: 1234.4, at: T1,
  summary: 'LEAK_SUMMARY', issues: [issue('blocking', 'checks'), issue('warning', 'LEAK_AREA')], ...extra });
const cloud = (extra) => ({ critic: 'claude', verdict: 'pass', latencyMs: 9000, at: T2, summary: 'LEAK_SUMMARY',
  issues: [issue('warning', 'scope')], ...extra });

function makePlans() {
  const dir = tmp('plans');
  const plan = (id, files) => {
    fs.mkdirSync(path.join(dir, id));
    const check = { file: 'C:/LEAK_PATH/LEAK_TITLE.md', repo: 'C:/LEAK_PATH/LEAK_REPO', at: T1 };
    for (const [name, body] of Object.entries({ 'check.json': check, ...files })) {
      fs.writeFileSync(path.join(dir, id, name), typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    }
  };
  plan('passed', { 'critique.json': cloud() });
  plan('revise', { 'critique.json': cloud({ verdict: 'revise', critic: 'agy' }) });
  plan('blocked', { 'critique-local.json': local({ blocked: true, model: 'C:/Users/LEAK_PATH/LEAK_MODEL.gguf' }) });
  plan('cloud-missing', { 'critique-local.json': local() });
  plan('no-record', {});
  plan('check-error', { 'check.json': { file: 'C:/LEAK_PATH/x.md', at: T1, error: 'LEAK_ERROR C:/LEAK_PATH' } });
  plan('check-corrupt', { 'check.json': '{ not json LEAK_SUMMARY' });
  plan('cloud-corrupt', { 'critique.json': '{"summary":"LEAK_SUMMARY"' });
  plan('cloud-error', { 'critique.json': cloud({ verdict: 'unknown', error: 'LEAK_ERROR at C:/LEAK_PATH' }) });
  plan('local-corrupt', { 'critique-local.json': '[LEAK_DETAIL' });
  plan('local-error', { 'critique-local.json': local({ verdict: 'unknown', error: 'LEAK_ERROR', model: 'LEAK_MODEL <x>' }) });
  plan('recheck', { 'critique-local.json': local({ blocked: true, at: T1 }), 'critique.json': cloud({ at: T2 }) });
  plan('LEAK_ID space', { 'critique.json': cloud() });
  fs.mkdirSync(path.join(dir, 'no-check'));
  return dir;
}

const plansDir = makePlans();

test('every plan state comes out of the synthetic records', () => {
  const byId = Object.fromEntries(buildSnapshot(plansDir).plans.map((p) => [p.id, p]));
  const states = Object.fromEntries(Object.entries(byId).map(([id, p]) => [id, p.state]));
  assert.deepEqual(states, {
    passed: 'passed', revise: 'revise', blocked: 'blocked', 'cloud-missing': 'cloud-missing', 'no-record': 'no-record',
    'check-error': 'error', 'check-corrupt': 'error', 'cloud-corrupt': 'error', 'cloud-error': 'error',
    'local-corrupt': 'error', 'local-error': 'error', recheck: 'passed',
  });
  assert.deepEqual(byId['cloud-missing'].local, { verdict: 'revise', error: false, latencyMs: 1234, at: T1,
    blocking: 1, warning: 1, areas: ['checks'], model: 'qwen3:8b', blocked: false });
  assert.deepEqual(byId.passed.cloud, { verdict: 'pass', error: false, latencyMs: 9000, at: T2,
    blocking: 0, warning: 1, areas: ['scope'], critic: 'claude' });
  assert.equal(byId.revise.cloud.critic, 'agy');
  assert.equal(byId['local-error'].local.model, null);
  assert.equal(byId['cloud-error'].cloud.error, true);
});

test('snapshot carries no free text, paths or error messages', () => {
  const out = JSON.stringify(buildSnapshot(plansDir));
  for (const s of LEAKS) assert.ok(!out.includes(s), `snapshot leaks ${s}`);
  assert.ok(!out.includes(':/'), 'snapshot leaks a path');
});

test('snapshot is deterministic, also through the CLI', () => {
  const a = JSON.stringify(buildSnapshot(plansDir), null, 2) + '\n';
  assert.equal(JSON.stringify(buildSnapshot(plansDir), null, 2) + '\n', a);
  const cli = fileURLToPath(new URL('../snapshot.mjs', import.meta.url));
  assert.equal(execFileSync(process.execPath, [cli, plansDir], { encoding: 'utf8' }), a);
});

test('page renderer escapes values and labels every state distinctly', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const pick = (re) => { const m = re.exec(html); assert.ok(m, `missing ${re}`); return m[0]; };
  const src = pick(/const esc = [^\n]*\n/) + pick(/function renderSnapshot\([\s\S]*?\n\}\n/);
  const renderSnapshot = new Function(`${src}; return renderSnapshot;`)();

  const evil = '<script>alert(1)</script>';
  const out = renderSnapshot({ uploadedAt: T2, snapshot: { version: 1, plans: [{ id: evil, at: T1, state: 'passed',
    local: { verdict: 'pass', error: false, latencyMs: 10, at: T1, blocking: 0, warning: 0, areas: [], model: evil, blocked: false },
    cloud: null }] } });
  assert.ok(!out.includes('<script>'));
  assert.match(out, /&lt;script&gt;/);

  const labels = ['passed', 'revise', 'blocked', 'cloud-missing', 'error', 'no-record'].map((state) => {
    const m = /<span class="badge [^"]*">([^<]*)<\/span>/.exec(
      renderSnapshot({ uploadedAt: T2, snapshot: { plans: [{ id: 'p', state, local: null, cloud: null }] } }));
    return m[1];
  });
  assert.equal(new Set(labels).size, 6, labels.join(' / '));
  assert.equal(labels[2], '로컬 차단 · 클라우드 건너뜀');
  assert.equal(labels[3], '클라우드 기록 없음');
  assert.match(renderSnapshot({ uploadedAt: T2, snapshot: { plans: [] } }), /표시할 계획이 없습니다/);
});

test('api handler returns the snapshot, 404 when missing, 502 without the error text', async (t) => {
  const snapshot = { version: 1, plans: [] };
  const calls = [];
  const ok = snapshotHandler(async (...args) => {
    calls.push(args);
    return { statusCode: 200, stream: new Response(JSON.stringify(snapshot)).body, blob: { uploadedAt: new Date(T2) } };
  });
  const res = await ok();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { uploadedAt: T2, snapshot });
  assert.deepEqual(calls, [['snapshot.json', { access: 'private', useCache: false }]]);

  assert.equal((await snapshotHandler(async () => null)()).status, 404);

  t.mock.method(console, 'error', () => {});
  const bad = await snapshotHandler(async () => { throw new Error('LEAK_ERROR token=abc'); })();
  assert.equal(bad.status, 502);
  assert.ok(!(await bad.text()).includes('LEAK_ERROR'));
});
