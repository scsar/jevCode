// Plan check (design v0.7, step 2): rules only, no model. A plan is a task file; before it is
// approved its acceptance checks must fail on the current code, or they cannot tell done from not done.
import { protectedHits } from './taskfile.mjs';

// Words of a check command that look like repo files, e.g. `node checks/x.mjs` -> checks/x.mjs.
// shortcut: whitespace split only (no shell parsing: quoted paths with spaces, `--opt=path`, `a&&b`
// and bare folder names are missed); results only drive warnings, upgrade if they start to matter.
function pathWords(command) {
  const words = command.split(/\s+/).map((w) => w.replace(/^['"`]+|['"`;,)]+$/g, '').replace(/^(?:\.[\\/])+/, ''));
  return [...new Set(words.filter((w) => /[\\/]|\.\w+$/.test(w) && !w.startsWith('-')))];
}

// Tracked files a check uses decide acceptance, so they should sit under a protected path.
export function checkFiles(command, isTracked) {
  return pathWords(command).filter((w) => isTracked(w));
}

// A path with a folder and an extension that git does not know: a typo or a file not committed yet.
// Such a check fails now for the wrong reason (file not found), which would look like a good check.
export function missingFiles(command, isTracked) {
  return pathWords(command).filter((w) => /[\\/]/.test(w) && /\.\w+$/.test(w) && !isTracked(w));
}

// errors block approval; warnings are shown and kept.
export function judgePlan({ task, checks, protectedPaths, reviewPoints, bad = [], untracked = [], results = [], treeChanged = [], isTracked = () => false }) {
  const errors = [];
  const warnings = [];
  if (!task.trim()) errors.push('작업 본문이 비어 있습니다.');
  if (bad.length) errors.push(`보호 경로는 저장소 안의 상대 경로여야 합니다: ${bad.join(', ')}`);
  if (untracked.length) errors.push(`보호 경로가 git에 추적되지 않습니다: ${untracked.join(', ')}`);
  for (const r of results) {
    if (r.status === 'passed') errors.push(`합격 검사가 지금 이미 통과합니다 (구현 전후를 구별하지 못함): ${r.command}`);
    else if (r.status !== 'failed') errors.push(`합격 검사 결과를 알 수 없습니다 (${r.status}): ${r.command}`);
  }
  if (treeChanged.length) errors.push(`합격 검사가 작업 트리를 바꿨습니다 (되돌림): ${treeChanged.join(', ')}`);
  if (!checks.length) warnings.push('합격 검사가 없습니다: 이 계획은 자동 수락 대상이 아닙니다.');
  for (const command of checks) {
    const loose = checkFiles(command, isTracked).filter((f) => !protectedHits([f], protectedPaths).length);
    if (loose.length) warnings.push(`합격 검사가 쓰는 파일이 보호 경로 밖에 있습니다 (실행기가 고칠 수 있음): ${loose.join(', ')}`);
    const missing = missingFiles(command, isTracked);
    if (missing.length) warnings.push(`합격 검사가 git에 없는 파일을 가리킵니다 (오타이거나 커밋 전이면 엉뚱한 이유로 실패함): ${missing.join(', ')}`);
  }
  const play = reviewPoints.filter((p) => /^\s*\[Play\]/i.test(p)).length;
  if (play) warnings.push(`[Play] 항목 ${play}개: 사람이 확인해야 합니다 (자동 진행 체크 시 병합 전 확인으로 미룸).`);
  return { ok: !errors.length, errors, warnings };
}
