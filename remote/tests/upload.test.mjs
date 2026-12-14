// Uploader change detection and daily cap, with a fake put on synthetic plan records in os.tmpdir() only.
// Run from the repo root: node --test "remote/tests/*.test.mjs"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `jevcode-upload-${name}-`));
process.env.JEVCODE_HOME = tmp('home');
const { buildSnapshot } = await import('../snapshot.mjs');
const { upload } = await import('../upload.mjs');

const DAY1 = new Date('2026-12-01T23:59:00.000Z');
const DAY2 = new Date('2026-12-02T00:01:00.000Z');
const OPTIONS = { access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json', token: 'tok' };

function writePlan(dir, id, verdict) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  const at = '2026-12-01T10:00:00.000Z';
  fs.writeFileSync(path.join(dir, id, 'check.json'), JSON.stringify({ file: 'C:/x/plan.md', at }), 'utf8');
  fs.writeFileSync(path.join(dir, id, 'critique.json'), JSON.stringify({ critic: 'claude', verdict, at, issues: [] }), 'utf8');
}

function setup() {
  const plansDir = tmp('plans');
  writePlan(plansDir, 'p1', 'pass');
  const statePath = path.join(tmp('state'), 'a0', 'remote-upload.json');
  const calls = [];
  const put = async (...args) => { calls.push(args); return {}; };
  const run = (extra) => upload({ plansDir, statePath, token: 'tok', put, now: DAY1, ...extra });
  const state = () => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  return { plansDir, statePath, calls, run, state };
}

test('first run uploads snapshot.json once with private overwrite options', async () => {
  const { calls, run, state } = setup();
  assert.deepEqual(await run(), { status: 'uploaded' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'snapshot.json');
  assert.deepEqual(calls[0][2], OPTIONS);
  assert.equal(state().count, 1);
  assert.equal(state().day, '2026-12-01');
});

test('same records are not uploaded again', async () => {
  const { calls, run, state } = setup();
  await run();
  const before = state();
  assert.deepEqual(await run(), { status: 'unchanged' });
  assert.equal(calls.length, 1);
  assert.deepEqual(state(), before);
});

test('a changed record uploads again', async () => {
  const { plansDir, calls, run, state } = setup();
  await run();
  writePlan(plansDir, 'p1', 'revise');
  assert.deepEqual(await run(), { status: 'uploaded' });
  assert.equal(calls.length, 2);
  assert.equal(state().count, 2);
});

test('daily cap blocks uploads until the next UTC day', async () => {
  const { statePath, calls, run, state } = setup();
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ hash: 'other', day: '2026-12-01', count: 50 }), 'utf8');
  assert.deepEqual(await run(), { status: 'capped' });
  assert.equal(calls.length, 0);
  assert.equal(state().count, 50);
  assert.deepEqual(await run({ now: DAY2 }), { status: 'uploaded' });
  assert.equal(calls.length, 1);
  assert.deepEqual({ day: state().day, count: state().count }, { day: '2026-12-02', count: 1 });
});

test('a failed put propagates and leaves the state file byte-identical', async () => {
  const { plansDir, statePath, run } = setup();
  await run();
  writePlan(plansDir, 'p1', 'revise');
  const before = fs.readFileSync(statePath);
  await assert.rejects(run({ put: async () => { throw new Error('boom'); } }), /boom/);
  assert.deepEqual(fs.readFileSync(statePath), before);
});

test('missing token throws before any put', async () => {
  const { calls, run } = setup();
  await assert.rejects(run({ token: '' }), /BLOB_READ_WRITE_TOKEN/);
  await assert.rejects(run({ token: undefined }), /BLOB_READ_WRITE_TOKEN/);
  assert.equal(calls.length, 0);
});

test('uploaded body is exactly the snapshot', async () => {
  const { plansDir, calls, run } = setup();
  await run();
  assert.equal(calls[0][1], JSON.stringify(buildSnapshot(plansDir)));
});
