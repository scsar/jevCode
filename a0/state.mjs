// Keep presentation defaults out of policy decisions: an absent delta is not an empty delta.
export function displayRun(run) {
  const rows = (xs) => Array.isArray(xs) ? xs.filter((x) => x && typeof x === 'object') : [];
  return {
    ...run,
    task: String(run.task ?? ''),
    executionOutcome: run.executionOutcome || 'unknown',
    verificationStatus: run.verificationStatus || 'unknown',
    policyStatus: run.policyStatus || 'unknown',
    acceptanceStatus: run.acceptanceStatus || 'needs_review',
    durations: run.durations || {},
    commands: rows(run.commands), verification: rows(run.verification), denials: rows(run.denials),
    delta: rows(run.delta).map((d) => ({ ...d, status: String(d.status ?? '?') })),
  };
}

export function withReviews({ runs, reviews }) {
  return runs.map((r) => {
    const review = reviews.get(r.id);
    return review ? { ...r, acceptanceStatus: review.decision, review } : r;
  });
}

// Only the automatic D5 revert restores protected files a check changed; a UI revert covers the run's delta only.
export function statePaths(run, history) {
  const { commits, reverts, autoReverted } = history;
  const closed = commits.has(run.id) || reverts.has(run.id);
  const verify = run.protectedChangedBy === 'verify' && !autoReverted.has(run.id);
  return {
    delta: closed ? [] : Array.isArray(run.delta) ? run.delta.map((d) => d?.path) : null,
    protectedFiles: verify ? run.protectedChanged : [],
  };
}

export function validPaths(paths) {
  return Array.isArray(paths) && paths.every((p) => typeof p === 'string' && !/[:\0]/.test(p)
    && p.split(/[\\/]/).every((part) => part && part !== '.' && part !== '..'));
}

// Pure projection of one run. Git observations come from the caller and are never saved.
export function runState(run, history, dirty) {
  const { id } = run;
  const review = history.reviews.get(id);
  const commit = history.commits.get(id);
  const revert = history.reverts.get(id);
  const reviewStatus = ['accepted', 'rejected'].includes(review?.decision) ? review.decision : 'pending';
  const result = (workspaceStatus, nextAction, reason) => ({
    reviewStatus, workspaceStatus, nextAction, blocksRun: nextAction !== 'none', reason,
  });
  const inspect = (reason) => result('unknown', 'inspect', reason);
  const { delta, protectedFiles } = statePaths(run, history);
  const unknown = (p) => !dirty?.has(p);
  const changed = (p) => dirty.get(p);
  // Protected files a verification command changed are outside the run's delta; a failed revert leaves them.
  if (run.protectedChangedBy === 'verify' && !history.autoReverted.has(id)) {
    if (!validPaths(protectedFiles) || !protectedFiles.length) return inspect('검증이 바꾼 보호 파일의 기록을 확인하세요.');
    if (protectedFiles.some((p) => dirty?.get(p))) {
      return result('modified', 'restore_protected', '보호 파일 직접 복구 (검증 명령이 바꿈). UI 되돌리기로 복구되지 않습니다.');
    }
    if (protectedFiles.some(unknown)) return inspect('보호 파일의 Git 상태를 확인할 수 없습니다.');
  }
  if ((run.autoRetry || run.autoFallback || run.quotaStop) && !revert) {
    return inspect('자동 복구 기록이 없습니다. 실행 기록과 작업 폴더를 확인하세요.');
  }
  if ((review && reviewStatus === 'pending') || (commit && revert)
    || (commit && reviewStatus !== 'accepted') || (revert && reviewStatus !== 'rejected')) {
    return inspect('리뷰와 커밋·되돌리기 기록이 일치하지 않습니다. Git 이력과 기록을 대조하세요.');
  }
  if (commit) {
    if (typeof commit.sha !== 'string' || !commit.sha.trim()) return inspect('커밋 기록에 SHA가 없습니다.');
    return result('committed', 'none', '커밋을 완료했습니다.');
  }
  if (revert) return result('reverted', 'none', '되돌리기를 완료했습니다.');
  if (!validPaths(delta)) return inspect('변경 파일 기록이 불완전합니다. 실행 기록을 확인하세요.');
  if (delta.some(unknown)) return inspect('Git 상태를 확인할 수 없습니다. 작업 폴더와 Git을 확인하세요.');
  const modified = delta.some(changed);
  if (!review) return result(modified ? 'modified' : 'clean', 'review', '리뷰가 필요합니다. 수락 또는 거절을 선택하세요.');
  if (!modified) return result('clean', 'none', '실행이 변경한 경로에 미처리 변경이 없습니다.');
  if (reviewStatus === 'accepted') return result('modified', 'commit', '커밋 (수락됨). 남은 변경을 확인하고 커밋하세요.');
  return result('modified', 'revert', '되돌리기 (거절됨). 남은 변경을 확인하고 되돌리세요.');
}
