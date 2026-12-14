// A task file (`jevcode run --prompt-file f`) may end with sections the agent never sees:
//   리뷰 포인트 — the reviewer's checklist, shown on the review screen and given to the AI reviewer;
//   합격 검사   — acceptance commands, run after the agent like the repo's verify commands (v0.7);
//   보호 경로   — files or folders/ the agent must not change; a change is rejected (v0.7 D5).
// The task body is everything before the first section heading. The shadow state is built from
// the body alone, so the providers see the same kind of input as before.

const SECTIONS = { '리뷰 포인트': 'reviewPoints', '합격 검사': 'checks', '보호 경로': 'protected' };
// 리뷰 포인트 keeps its old, loose form (any line starting with it, text after it is the first item).
// The new sections run commands and reject runs, so only a line holding the heading alone counts:
// a prose line such as "보호 경로 변경 금지" must not cut the task or become a rule.
const LOOSE = /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?(리뷰 포인트)(?:\*\*)?[ \t]*:?[ \t]*(.*)$/;
const STRICT = /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?(합격 검사|보호 경로)(?:\*\*)?[ \t]*:?[ \t]*(?:\*\*)?[ \t]*()$/;
const BULLET = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/;
const MAX_POINTS = 30;
const MAX_POINT_CHARS = 500;

// Commands and paths come from bullets only; a stray paragraph must never become a command to run.
function bullets(lines) {
  return lines.map((l) => BULLET.exec(l)?.[1].trim()).filter(Boolean).slice(0, MAX_POINTS).map((p) => p.slice(0, MAX_POINT_CHARS));
}

function items(lines) {
  const out = [];
  let continuing = false;
  for (const line of lines) {
    const bullet = BULLET.exec(line);
    if (bullet) { out.push(bullet[1].trim()); continuing = true; }
    else if (!line.trim()) continuing = false;
    // A wrapped bullet continues the previous item; any other paragraph is an item of its own.
    else if (continuing) out[out.length - 1] += ` ${line.trim()}`;
    else { out.push(line.trim()); continuing = true; }
  }
  return out.filter(Boolean).slice(0, MAX_POINTS).map((p) => p.slice(0, MAX_POINT_CHARS));
}

// Commands and paths are often written as `code` in Markdown; the value is what is inside.
const unquote = (s) => s.replace(/^`+([^`]*)`+$/, '$1').trim();

export function splitTask(text) {
  const lines = text.split(/\r?\n/);
  const found = { reviewPoints: [], checks: [], protected: [] };
  let body = null;
  let current = null;
  for (const [i, line] of lines.entries()) {
    const m = LOOSE.exec(line) || STRICT.exec(line);
    if (m) {
      if (body === null) body = lines.slice(0, i);
      current = found[SECTIONS[m[1]]];
      current.push(m[2]);
      continue;
    }
    if (current) current.push(line);
  }
  if (body === null) return { task: text, reviewPoints: [], checks: [], protected: [] };
  return {
    task: body.join('\n').replace(/\s+$/, '') + '\n',
    reviewPoints: items(found.reviewPoints),
    checks: bullets(found.checks).map(unquote).filter(Boolean),
    protected: bullets(found.protected).map(unquote).filter(Boolean),
  };
}

const normPath = (p) => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').toLowerCase();

// A rule must name something inside the repo: not empty, not absolute, no '..'.
export function badProtectedRule(rule) {
  const r = normPath(rule).replace(/\/+$/, '');
  return !r || r === '.' || /^[a-z]:|^\//.test(r) || r.split('/').includes('..');
}

// Repo-relative paths (git output, forward slashes) the agent changed that fall under a protected
// rule. Windows paths are case-insensitive. A rule names a file or a folder, with or without '/'.
export function protectedHits(changed, protectedPaths) {
  const rules = protectedPaths.map((r) => normPath(r).replace(/\/+$/, ''));
  return changed.filter((file) => {
    const f = normPath(file);
    return rules.some((r) => f === r || f.startsWith(`${r}/`));
  });
}
