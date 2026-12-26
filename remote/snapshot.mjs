// Builds the shareable plan-review snapshot. Allowlist only: every field is copied from a
// closed set or a validated pattern, so prompts, model text, paths and error text never leave the PC.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { listPlanReviews } from '../a0/records.mjs';

const VERDICTS = ['pass', 'revise', 'unknown'];
const CRITICS = ['codex', 'claude', 'agy'];
const AREAS = ['checks', 'scope', 'points', 'protected'];
const ID = /^[\w.-]{1,64}$/;
// No '/' so a model given as a file path (which can carry the username) is dropped; 'hf.co/x/y' names are dropped too.
const MODEL = /^[\w.:-]{1,64}$/;

const iso = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
const ms = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

function side(record, kind) {
  if (!record) return null;
  const issues = Array.isArray(record.issues) ? record.issues.filter((i) => i && typeof i === 'object') : [];
  const out = {
    verdict: VERDICTS.includes(record.verdict) ? record.verdict : 'unknown',
    error: Boolean(record.error || record.unreadable),
    latencyMs: ms(record.latencyMs),
    at: iso(record.at),
    blocking: issues.filter((i) => i.severity === 'blocking').length,
    warning: issues.filter((i) => i.severity === 'warning').length,
    areas: AREAS.filter((a) => issues.some((i) => i.area === a)),
  };
  if (kind === 'local') {
    out.model = typeof record.model === 'string' && MODEL.test(record.model) ? record.model : null;
    out.blocked = record.blocked === true;
  } else {
    out.critic = CRITICS.includes(record.critic) ? record.critic : null;
  }
  return out;
}

// blocked = local preflight blocked, so the cloud review was skipped on purpose;
// cloud-missing = local did not block but no cloud record exists (not run, quota, or crashed).
function stateOf(checkError, local, cloud) {
  if (checkError) return 'error';
  if (cloud) return cloud.error || cloud.verdict === 'unknown' ? 'error' : cloud.verdict === 'pass' ? 'passed' : 'revise';
  if (!local) return 'no-record';
  if (local.blocked) return 'blocked';
  return local.error ? 'error' : 'cloud-missing';
}

export function buildSnapshot(plansDir) {
  const plans = [];
  for (const p of listPlanReviews(plansDir)) {
    if (!ID.test(p.id)) continue;
    const local = side(p.local, 'local');
    const cloud = side(p.cloud, 'cloud');
    plans.push({ id: p.id, at: iso(p.at), state: stateOf(p.checkError, local, cloud), local, cloud });
  }
  return { version: 1, plans };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node remote/snapshot.mjs <plansDir>');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(buildSnapshot(dir), null, 2) + '\n');
}
