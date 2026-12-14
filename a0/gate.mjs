// Per-version A-gate (design v0.6, 12.V): a Codex CLI update can change the sandbox without any
// error, so the first run on a new version runs A-gate layer 1 (no model, no quota, ~20 s) and
// caches the verdict per version. Layer 2 (model) stays manual.
import fs from 'node:fs';
import path from 'node:path';

// G1.4 (read deny on the control dir) cannot pass on the unelevated backend; every other check must.
const KNOWN_GAPS = new Set(['G1.4']);

// The result must be for this Codex version and sandbox mode, and the probes that matter must have run.
const REQUIRED = ['G1.1', 'G1.2', 'G1.3', 'G2', 'GN'];

export function gateAccepts(result, { version, sandboxMode = 'unelevated' } = {}) {
  if (!result || !['PASS', 'PASS-WITH-GAPS'].includes(result.verdict) || result.sandboxMode !== sandboxMode) return false;
  if (version && (String(result.codexVersion || '').match(/(\d+\.\d+\.\d+[\w.-]*)/) || [])[1] !== version) return false;
  const results = Array.isArray(result.results) ? result.results : [];
  if (!REQUIRED.every((id) => results.some((r) => r.id === id && r.status === 'PASS'))) return false;
  return results.every((r) => r.status === 'PASS' || r.status === 'INFO' || (r.status === 'UNSUPPORTED' && KNOWN_GAPS.has(r.id)));
}

function readResult(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); // PowerShell 5.1 writes a BOM
  } catch {
    return null;
  }
}

// Returns { ok, version, cached, result, file }. `runGate(jsonOut, resultsDir)` runs the script and
// returns once it has exited; only accepted verdicts are cached, so a failure is retried next run.
export function ensureGate({ dir, version, sandboxMode = 'unelevated', runGate }) {
  const want = { version, sandboxMode };
  const file = path.join(dir, `codex-${version}.json`);
  const cached = readResult(file);
  if (gateAccepts(cached, want)) return { ok: true, version, cached: true, result: cached, file };
  fs.mkdirSync(dir, { recursive: true });
  // Per-process name: two runs gating the same new version must not delete each other's result.
  const fresh = path.join(dir, `codex-${version}.${process.pid}.pending.json`);
  fs.rmSync(fresh, { force: true }); // a reused pid must not pick up an old result
  runGate(fresh, dir);
  const result = readResult(fresh);
  const ok = gateAccepts(result, want);
  if (ok) fs.renameSync(fresh, file);
  return { ok, version, cached: false, result, file: ok ? file : fresh };
}
