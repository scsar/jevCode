# A0: 가치 검증용 최소 래퍼

설계 v0.6의 래퍼입니다(v0.5 12.A0의 최소 래퍼에서 시작). Codex를 A-gate에서 검증한 격리 조건으로 실행하고, 실행마다 기록을 한 줄씩 남깁니다. 검증이 실패하면 한 번 되돌리고 다시 실행하고, 끝나면 다른 모델의 AI 리뷰가 리뷰 포인트마다 근거를 남깁니다. 사람은 최종 수락·커밋과 `[Play]` 항목만 봅니다. Jev shadow는 `JEVCODE_SHADOW`로 켤 때만 돕니다. Node 24만 있으면 되고, 외부 의존성은 없습니다. Windows 전용입니다.

| 파일 | 역할 |
|---|---|
| `jevcode.mjs` | CLI: 실행, 기록, 조회, review, 검증 실패 재시도, shadow 판단 |
| `records.mjs` | 실행·리뷰·커밋·되돌리기 기록 일괄 조회와 기록 저장, 원격 스냅샷의 계획 검토 조회 |
| `state.mjs` | 실행 기록과 Git 조회 결과에서 리뷰 상태, 다음 조치, 실행 차단 여부 계산 |
| `changes.mjs` | 자동 실행과 리뷰 화면이 공유하는 커밋·되돌리기 검사와 처리 |
| `lock.mjs` | 작업 트리별 잠금과 저장소 식별 |
| `gate.mjs` | Codex CLI 버전별 A-gate 1계층 자동 실행과 결과 캐시 |
| `review.mjs` | AI 리뷰어: 다른 모델이 리뷰 포인트마다 통과·실패·확인 불가와 근거를 남김 |
| `decisions.mjs` | 판단 제공자(`rules`, `jev`), 질문 세트, 상태 생성, 평가 |

## 설치 (한 번)

`C:\Github\jevcode\bin`(`jevcode.cmd`가 있는 폴더)을 사용자 PATH에 추가합니다. 추가 후 새로 여는 터미널부터 PowerShell, cmd, Git Bash 어디서든 `jevcode`를 쓸 수 있습니다.

```powershell
$bin = 'C:\Github\jevcode\bin'
$user = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($user -split ';') -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', "$($user.TrimEnd(';'));$bin", 'User') }
```

PowerShell 프로필 방식은 Windows 보안의 "제어된 폴더 액세스"가 켜져 있으면 `Documents` 쓰기가 막혀 동작하지 않습니다.

`bin`에는 `jevcode.ps1`과 `jevcode.cmd`가 함께 있습니다. PowerShell은 `.ps1`을 먼저 쓰고, 여러 줄짜리 작업 문구를 그대로 넘깁니다. **cmd.exe에서 `jevcode.cmd`를 쓰면 여러 줄 문구가 첫 줄바꿈에서 잘립니다.** cmd에서는 한 줄로 쓰거나 `--prompt-file`을 쓰세요. run을 시작할 때 받은 작업 문구의 길이와 끝부분이 출력되니, 잘렸는지 확인할 수 있습니다.

## 실행 한 번에 하는 일

1. 저장소 잠금을 잡고 시작 snapshot을 만듭니다. snapshot은 임시 index로 만들어서 사용자의 index와 파일을 건드리지 않습니다.
2. `JobLauncher` 아래에서 `codex exec`를 hermetic 옵션과 `jevcode-run` 권한 프로필로 실행하고, 진행 상황을 표시합니다.
3. 종료 snapshot과 비교해 변경분(delta)을 계산하고, Git 메타데이터가 바뀌었는지 확인합니다.
4. 설정된 검증 명령을 같은 샌드박스와 Job 아래에서 실행합니다.
5. 기록 한 줄을 `%LOCALAPPDATA%\JevCode\a0\runs.jsonl`에 추가합니다.
6. **검증 실패 재시도.** 실행이 완료됐는데 검증이 실패했고 run이 파일을 바꿨으면, 변경을 run 전 상태로 되돌리고(덮어쓰기 전 `restore-backup`에 보관) 실패한 검증 출력을 작업 본문 뒤에 붙여 같은 실행기로 **한 번** 다시 실행합니다. 끊긴 run은 자동 거절(`verification_failed`, `source: auto`)로, 새 run에는 `retryOf`가 붙습니다. `--no-retry`로 끕니다.
7. **AI 리뷰.** 다른 모델이 diff, 검증 출력, 리뷰 포인트를 대조해 `runs/<id>/ai-review.json`에 남깁니다(아래 "AI 리뷰어"). 판정은 하지 않습니다.
8. **Shadow 판단 (opt-in).** `JEVCODE_SHADOW`에 적은 제공자에게만 묻고 `decisions.jsonl`에 기록합니다. 제한된 실행 상태(`runs/<id>/state.txt`)는 항상 저장합니다.

## 리뷰 화면 (권장)

```powershell
jevcode ui
```

브라우저에 로컬 리뷰 화면이 열립니다. 서버를 계속 띄워 두고, 실행이 끝날 때마다 "새로고침" 후 리뷰하면 됩니다.

같은 `JEVCODE_HOME`을 쓰는 CLI와 리뷰 화면은 작업 트리별로 잠금을 공유합니다. 실행, 계획 검사·비판·승인, 리뷰 저장, 커밋, 되돌리기는 같은 작업 트리에서 동시에 진행할 수 없습니다. 조회와 다른 작업 트리의 작업은 가능합니다. 저장소가 사용 중이면 화면에 안내가 뜨고 API는 HTTP 409를 반환합니다. 실행이 끝나면 다시 시도하세요. 직접 실행하는 Git 명령과 편집기는 이 잠금의 적용을 받지 않습니다.

수락과 커밋, 거절과 되돌리기는 각각 한 요청에서 잠금을 유지합니다. 리뷰 저장 후 Git 작업이 실패하면 리뷰는 남습니다. 실패 원인을 해결하고 다시 시도하세요.

- **처리 대기(기본):** 각 작업 트리에서 다음 실행을 막는 기록입니다. 배지와 상세 안내에서 리뷰, 커밋, 되돌리기, 보호 파일 직접 복구, 상태 확인 중 필요한 조치를 볼 수 있습니다.
- **리뷰 대기:** 아직 수락·거절 판정이 없는 실행입니다. **전체**에는 처리한 실행도 표시합니다. **계획 검토**는 별도 탭입니다.
- **상세:** 작업, 실행기의 주장, 검증 출력(stdout+stderr), 변경 파일과 실제 diff, 실행한 명령, 거부 기록, shadow 판단
- **AI 리뷰:** 리뷰 포인트마다 AI 리뷰어의 결과(통과·실패·확인 불가)와 근거, 맨 위에 요약. 대기열에는 AI 실패 개수가 표시됩니다. 사람은 AI 실패·확인 불가 항목과 `[Play]` 항목만 직접 확인하면 됩니다.
- **리뷰 입력:** 수락/거절, 원인(선택), 메모. 저장하면 현재 필터의 다음 실행으로 넘어갑니다.
- **수락하고 커밋:** 수락과 동시에 커밋합니다. 안전 조건은 다음과 같습니다.
  - 이 실행이 바꾼 파일만 커밋하고, 작업 폴더의 다른 변경은 건드리지 않습니다.
  - 파일 내용이 실행 종료 시점과 같을 때만 커밋합니다. 리뷰한 내용이 그대로 커밋됩니다.
  - 실행 전부터 커밋되지 않은 변경이 있던 파일, 병합·리베이스 중인 저장소는 거부합니다.
  - 커밋 메시지는 실행기의 `Commit:` 제안으로 미리 채워지고, 끝에 `Jevcode-Run: <id>`가 붙습니다.
  - push는 하지 않습니다.
- **Unity `.meta` 자동 포함:** 수락하고 커밋할 때, 이 run이 추가한 파일과 새로 만든 폴더의 `.meta`(Unity가 만든 것, 아직 추적되지 않은 것)를 함께 커밋합니다.
- **거절하고 되돌리기:** 이 run이 바꾼 것만 run 전 상태로 되돌립니다.
  - 수정한 파일은 복원하되 **파일의 원래 줄바꿈(LF/CRLF)을 유지**합니다. 그래야 되돌린 뒤 "수정됨"이 남지 않습니다.
  - 삭제한 파일은 다시 만들고, 추가한 파일은 지우면서 그 `.meta`와 비게 된 새 폴더까지 정리합니다.
  - run 이후에 고친 파일은 건드리지 않습니다. index도 건드리지 않고, 아무것도 커밋하지 않습니다.
- **정리 안 된 run이 있으면 같은 작업 트리의 다음 run이 멈춥니다.** 미리뷰 실행은 변경 파일이 없어도 리뷰가 필요합니다. 수락·거절 후에는 해당 경로에 변경이 남으면 커밋·되돌리기가 필요합니다. 터미널에서 직접 정리해도 풀립니다. 커밋하거나 되돌린 실행은 나중에 수락·거절 판정을 바꿔도 다음 run을 막지 않습니다. 검증 명령이 바꾼 보호 파일은 자동 복구 기록이 없고 변경이 남아 있으면 직접 복구해야 합니다.
- **상태 확인 필요:** Git 조회 실패, 변경 경로 기록 누락, 자동 복구 기록이 없는 미리뷰 실행, SHA가 없는 커밋 기록, 커밋과 되돌리기가 함께 남은 기록, 알 수 없는 리뷰 판정이 원인일 수 있습니다. 자동 복구 기록이 없는 실행은 수락·거절하면 남은 변경에 따라 다음 조치가 정해집니다. 작업 폴더와 Git 이력을 확인한 후 새로고침하세요. `jevcode run --allow-pending`은 미처리 상태를 감수하고 진행합니다. JSONL을 읽을 수 없는 경우에는 이 옵션을 써도 실행하지 않습니다.
- **상태 조회:** `jevcode log`의 마지막 열과 `jevcode show`의 `next`에서 다음 조치를 확인합니다. 목록·상세 API의 `state`에는 `reviewStatus`, `workspaceStatus`, `nextAction`, `blocksRun`, `reason`이 담깁니다. 조회 시 기존 기록과 작업 트리에서 계산하므로 별도 저장이나 이전 작업이 필요 없습니다.
- **거절된 run과 글자까지 같은 명령은 시작 전에 멈춥니다.** 예전 명령을 잘못 다시 붙여 넣는 실수를 막습니다(공백 차이는 무시). 거절 원인이 한도·시간 초과·샌드박스·환경(`quota_or_rate_limit`, `timeout_or_cancel`, `sandbox_denial`, `environment_or_tooling`)이면 같은 명령을 다시 돌리는 게 정상이라 멈추지 않습니다. 일부러 같은 명령을 다시 돌리려면 `jevcode run --allow-rejected`. 에이전트에게는 아무것도 전달하지 않습니다.
- **리뷰 화면에도 같은 표시가 뜹니다.** `--allow-rejected`로 돌렸거나 기능 추가 전의 run이라도, 앞서 같은 명령으로 거절된 run이 있으면 리뷰 요점 맨 위에 ⚠로 보여 줍니다. "작업" 칸은 잘린 기록 대신 `prompt.txt` 전문을 보여 줍니다. 마지막 메시지의 "의존한 기존 코드" 섹션(이번에 바꾸지 않았지만 결과를 좌우하는 코드)도 리뷰 요점에 뽑아 보여 줍니다. diff만으로는 원인을 알 수 없던 run을 기록만으로 설명할 수 있게 하려는 것입니다(설계 10.2 "실패 원인 재구성").
- **직접 사용 기록:** 버튼 하나로 `bypass`
- **계획 검토 탭:** `plans/<id>/`의 `check.json`, `critique-local.json`, `critique.json`을 계획마다 보여 줍니다(로컬 사전 검토, 클라우드 최종 검토, 읽을 수 없는 기록은 오류로). 로컬 결과가 더 새롭거나 로컬이 막았으면 클라우드 칸에 "건너뜀"을 보여 주고, 클라우드 결과가 더 새로우면 그 결과를 보여 줍니다. 비판이 도는 동안에는 `critique-progress.json`으로 단계(로컬·클라우드), 경과 시간, 중단·시간 초과·오류를 보여 주고 2초마다 갱신합니다. 읽기 전용입니다.

서버는 `127.0.0.1`에서만 열리고, 실행마다 새 토큰이 붙은 주소로만 접근할 수 있습니다.

## CLI 실행 중단 확인

JevCode는 실행기를 시작하기 전에 작업 트리별 상태를 `a0/recovery/<repoKey>.json`에 저장합니다. 재시도, 대체 실행, 자동 커밋, 계획 실행 기록까지 처리한 뒤 완료로 표시합니다. 중단 상태가 남으면 같은 작업 트리의 `run`, `plan run`, `plan check`가 차단됩니다. `--allow-pending`으로도 해제할 수 없습니다.

1. 해당 작업 트리에서 `jevcode recover` 또는 `jevcode recover RUN_ID`를 실행해 실행 자료, 프로세스, Git 상태를 확인합니다. 시작 HEAD 이후 현재 HEAD까지 최근 커밋 최대 100개에서 실행 ID와 정확히 일치하는 `Jevcode-Run` 트레일러를 찾습니다. 일치하는 커밋은 확인용 단서입니다.
2. 실행기, 검증, AI 리뷰, Unity 작업이 끝났는지 확인하고 남은 변경과 커밋을 검토합니다. 추적한 프로세스가 살아 있으면 해제가 차단됩니다. 같은 PID라도 기록 시각(런처 기록은 파일 수정 시각, CLI는 실행 시작 시각)보다 늦게 시작한 프로세스는 번호만 재사용한 것으로 보고 제외합니다. 시작 시각을 확인할 수 없으면 살아 있는 것으로 봅니다. 런처 기록이 없으면 남은 프로세스가 있는지 직접 확인해야 합니다.
3. `jevcode recover RUN_ID --confirm`을 실행해 중단 상태를 해제합니다. 이 명령은 프로세스를 종료하거나 Git과 기존 기록을 수정하지 않습니다. 중단된 승인 계획에 `run.json`이 없으면 사용한 계획으로 기록합니다. 다시 실행하려면 새 계획을 검사하고 승인하세요. 한도 초과 후 복구까지 정상적으로 끝나 재실행을 기다리는 계획은 승인이 유지됩니다.

이 기능은 도입 이후의 CLI 실행 세션을 추적합니다. 별도의 UI 커밋은 추적 범위 밖입니다. 전원 장애로 상태 기록 자체가 유실된 경우에는 중단을 감지하지 못할 수 있습니다.

## Unity 컴파일 확인 (`--unity`)

```powershell
jevcode init --verify "dotnet test tests/Core.Tests --no-restore -m:1" --unity
jevcode check-unity     # 지금 한 번만 확인
```

켜 두면 샌드박스 검증이 끝난 뒤 jevcode가 **샌드박스 밖에서** 정해진 Unity CLI 명령만 실행합니다: `recompile` → 완료 대기 → `console_status`의 컴파일 실패 여부로 판정 → 이번 컴파일에서 새로 나온 에러를 기록. 결과는 검증 목록에 `unity: recompile + console errors (host)`로 들어가고, 리뷰 화면과 판단 제공자가 받는 상태에도 반영됩니다.

- 필요한 것: Unity CLI, 프로젝트에 `com.unity.pipeline` 패키지, **run이 끝날 때 Unity 에디터가 열려 있을 것.** 에디터 창에 포커스가 없어도 동작합니다.
- 에디터가 꺼져 있으면 실패가 아니라 `unknown`(확인 불가)으로 기록합니다.
- `eval` 같은 명령은 쓰지 않습니다. Codex는 샌드박스 안에 있어서 이 확인을 부르거나 바꿀 수 없습니다.
- Unity가 이 확인 중에 새로 만든 `.meta`는 "수락하고 커밋"이 run의 파일과 함께 커밋합니다.

## 로컬 서버 경고

run을 시작할 때 `127.0.0.1:8080`(MCP for Unity)에서 서버가 돌고 있으면 경고를 띄우고 기록에 남깁니다. run을 막지는 않습니다. **샌드박스는 이 PC 안의 로컬 서버 접속을 막지 않기 때문에**, 샌드박스 안의 명령도 그 서버에 접속할 수 있습니다(2026-09-22 확인). jevcode run 중에는 꺼 두세요.

## 사용법 (CLI)

```powershell
jevcode init --verify "npm test" --timeout-min 30   # 저장소마다 한 번. 검증이 없으면 --verify 생략
jevcode run --tag feature "점프 쿨다운 추가"          # 태그: scaffold / feature / fix / refactor / switch-cold / switch-brief
jevcode run --tag feature --prompt-file docs/runs/T17.md   # 긴 명령은 파일로 (아래 "명령 파일")
jevcode log                                          # 최근 실행
jevcode show <id>                                    # 상세 + shadow 판단 (id 앞부분만 입력해도 됨)
jevcode review <id> accept|reject [--cause <원인>] [메모]
jevcode bypass "긴 대화형 디버깅이라 직접 씀"          # 래퍼 없이 실행기를 직접 썼을 때
jevcode stats                                        # 실행·검증·토큰 집계
jevcode decide --all --provider jev                  # 저장된 상태로 Jev 소급 질의
```

실행 중 Ctrl+C를 누르면 Job 전체가 종료되고, 결과는 `cancelled`로 기록됩니다.

### 회귀 테스트

```powershell
node --test "a0/tests/*.test.mjs"
```

임시 git 저장소와 임시 `JEVCODE_HOME`에서만 돌기 때문에 실제 A0 기록은 건드리지 않습니다. 스냅숏(추적 중인 파일이 `.gitignore`에 걸려도 유지), 자동 되돌리기와 리뷰 화면 되돌리기의 백업(`runs/<id>/restore-backup`, `revert-backup`), 리뷰 포인트 분리, AI 리뷰어의 fail-closed(형식 오류·근거 없음은 확인 불가), `[Play]` 제외, 리뷰어 선택, 재시도 인계 문구, 자동 거절이 중복 명령 차단에 걸리지 않음, shadow 기본 꺼짐을 고정합니다.

### 환경 변수

실행기와 검증 명령에는 **필요한 이름만** 넘깁니다(`a0/env.mjs`). Windows 시스템 변수(PATH, SystemRoot, USERPROFILE, APPDATA 등), 실행기 설정 위치(CODEX_HOME, CLAUDE_CONFIG_DIR), 프록시, `DOTNET_`·`NUGET_`·`MSBUILD`·`UNITY_`로 시작하는 도구 설정만 넘어가고, `TYPESAFE_API_KEY` 같은 자격증명은 넘기지 않습니다. 접두어로 넘기는 이름이라도 KEY·TOKEN·SECRET 등이 들어 있으면 뺍니다.

Codex와 Claude Code는 사용자 폴더의 파일로 로그인하므로 API 키가 필요 없습니다. API 키로 쓰는 경우처럼 일부러 넘길 이름이 있으면 `JEVCODE_ENV_PASS`에 쉼표로 적습니다(예: `$env:JEVCODE_ENV_PASS = "OPENAI_API_KEY"`). run 기록의 `envPassed`에 넘긴 이름(값은 아님)이 남습니다. `HTTP(S)_PROXY`/`ALL_PROXY` 값에 `@`(계정 정보)가 있으면 이 목록에 적었을 때만 넘깁니다.

### 명령 파일 (`--prompt-file`)

여러 줄 명령은 붙여 넣는 대신 파일로 넘기는 것을 권장합니다. cmd의 줄 잘림, 따옴표가 닫히지 않아 PowerShell이 입력을 기다리는 문제, 예전 명령을 잘못 붙여 넣는 실수를 피할 수 있습니다.

파일에 **`리뷰 포인트`로 시작하는 줄**(`## 리뷰 포인트`, `**리뷰 포인트**`, `리뷰 포인트: ...` 모두 가능)이 있으면, 그 줄부터 끝까지는 **리뷰어용 체크리스트**로 떼어 냅니다.

- 실행기에는 그 위의 작업 본문만 보냅니다(`prompt.txt`에도 본문만 남습니다. `plan run`은 검증된 승인 기록으로 만든 승인 안내문을 본문 앞에 붙이고, 중복 명령 비교는 `baseTask`의 본문으로 합니다). shadow 판단의 상태도 본문으로만 만들므로, 판단 제공자가 받는 입력의 종류는 그대로입니다.
- 체크리스트 항목은 `-`, `*`, `1.`, `1)` 글머리표마다 하나이고, 글머리표 없는 문단은 문단 하나가 한 항목입니다. 최대 30개입니다.
- 항목은 run 기록(`reviewPoints`)에 남고, 리뷰 화면의 판정 위에 체크박스로 나옵니다. 항목이 `[어디서]`로 시작하면(예: `[시뮬레이터]`, `[Play]`, `[리뷰 화면]`, `[근거 표]`, `[터미널]`) 그 태그가 배지로 나오고, 항목 안의 `` `명령` ``(공백이 있는 것)에는 복사 버튼이 붙습니다. 페이지에서 명령을 실행하지는 않습니다. 체크한 항목은 리뷰와 함께 `checklist`로 저장됩니다(참고용, A0 라벨이 아님).
- 작업 본문 안에서 줄을 `리뷰 포인트`로 시작하면 거기서 잘리므로, 본문에서는 그렇게 쓰지 않습니다.

```markdown
docs/ai-design.md의 '...'를 src/Core에 구현한다. ...
테스트: ...

## 리뷰 포인트
- 무대 구성 선택 규칙이 diff에서 바뀌지 않았는지
- 테스트 (d)가 무대 구성이 바뀌는 여러 교전을 실제로 돌리는지
```

#### 합격 검사와 보호 경로 (v0.7)

같은 방식으로 두 섹션을 더 쓸 수 있습니다. 순서는 자유이고, 본문은 처음 나오는 섹션 제목 앞까지입니다. 둘 다 실행기에는 보내지 않습니다. `리뷰 포인트`와 달리 **제목만 있는 줄**(`## 합격 검사`, `**보호 경로**`, `합격 검사:`)일 때만 섹션으로 보고, 항목은 **글머리표만** 받습니다. 본문의 "보호 경로 변경 금지" 같은 문장이 명령이나 규칙이 되지 않게 하기 위해서입니다.

- **`합격 검사`:** 항목마다 명령 하나(`` `백틱` ``으로 감싸도 됩니다). 저장소 설정의 `verify` 명령 뒤에 붙여 같은 샌드박스에서 같은 방식으로 돌리고, 결과도 같은 검증 목록에 남습니다. run 기록에 `checks`로 남습니다.
- **`보호 경로`:** 실행기가 바꾸면 안 되는 파일이나 폴더(폴더는 `/`가 있든 없든 안쪽 전체). 저장소 루트 기준 상대 경로이고, 절대 경로와 `..`는 거부합니다. 대소문자와 `\`/`/`는 구분하지 않습니다. glob은 지원하지 않습니다.
  - run 전에 git에 추적되어 있어야 합니다. 아니면 run을 시작하지 않습니다(합격 검사 파일을 먼저 커밋).
  - run이 보호 경로를 바꾸거나 지우거나 옮기면, 검증·재시도·AI 리뷰 없이 **자동으로 되돌리고 자동 거절**합니다(`cause: protected_changed`, `source: auto`, 기록에 `protectedChanged`). 합격 기준을 실행기가 고친 결과는 검증해도 의미가 없기 때문입니다(설계 v0.7 D5).
  - 검증 명령이 도는 동안 보호 경로가 바뀌어도(실행기가 심어 둔 스크립트 등) 같은 규칙으로 거절하고 되돌립니다(`protectedChangedBy: verify`).
  - 되돌리기가 실패해도 거절은 기록합니다. 그때 파일은 리뷰 화면에서 되돌립니다. 단, 검증 명령이 바꾼 보호 파일은 리뷰 화면으로 되돌릴 수 없어 출력된 `git restore` 안내대로 직접 복구해야 하고, 그 전까지 다음 run은 "보호 파일 직접 복구"로 막힙니다(run 전부터 미커밋 수정이 있던 보호 파일은 복구 뒤에도 커밋하거나 `--allow-pending`이 필요합니다).
  - run 도중 사람이 직접 고친 파일도 실행기 변경과 구별되지 않습니다. 보호 경로를 run 중에 손으로 고치면 거절되고 되돌려집니다(고친 내용은 `runs/<id>/restore-backup`에 남습니다).
  - `protected_changed`는 자동 거절 전용입니다. 판단 질문 세트(v1)의 원인 목록은 바꾸지 않았으므로 리뷰 화면의 원인 선택지에는 없습니다.

#### 계획 검사 (`jevcode plan check <작업 파일>`)

run 전에 작업 파일을 규칙으로 검사합니다. 모델을 부르지 않습니다(사용량 0).

- **오류 (exit 1):** 본문이 비었음, 보호 경로가 잘못됐거나 추적되지 않음, **합격 검사가 지금 코드에서 이미 통과함**(구현 전후를 구별하지 못해 아무것도 잡지 못함), 결과를 알 수 없음(시간 초과 등), 검사가 작업 트리를 바꿈(자동으로 되돌리고 `restore-backup`에 보관).
- **경고:** 합격 검사가 없음(자동 수락 대상 아님), 검사 명령이 쓰는 추적 파일이 보호 경로 밖에 있음(예: `node checks/x.mjs`인데 `checks/`가 보호 경로에 없음), 검사 명령이 git에 없는 파일을 가리킴(오타, 커밋 전), `[Play]` 항목 수. 파일 찾기는 공백으로만 나누는 단순한 방식이라 따옴표 속 공백 경로나 `--opt=경로`는 놓칩니다.
- **실패 이유는 사람이 봅니다:** 검사가 "기능이 없어서"가 아니라 오타나 도구 누락으로 실패해도 규칙으로는 구별하지 못합니다. 그래서 실패한 검사마다 출력 끝 2줄을 보여 주고, 전체 출력은 `check.json`과 `verify-<n>.out.txt`에 남깁니다.
- 합격 검사는 run의 검증과 같은 Codex 샌드박스에서 한 번씩 돕니다. 저장소 설정의 `verify`는 기존 회귀 검사라 지금 통과하는 게 정상이므로 여기서는 돌리지 않습니다. 검사 중에는 run과 같은 저장소 잠금을 잡습니다.
- 결과는 `%LOCALAPPDATA%\JevCode\a0\plans\<id>\`(`task.md` 사본, `check.json`, 검사 출력)에 남습니다. `plan critique`와 `plan approve`는 이 검사를 통과한 계획만 받습니다.

#### 계획 비판 (`jevcode plan critique <계획 ID> [--agent codex|claude] [--critic claude|codex|agy] [--model <모델>] [--local-preflight]`)

`jevcode plan check`를 통과한 계획을 실행기와 **다른 클라우드 모델**이 실행 전에 비판합니다(설계 v0.7 D3).

- **비판 모델 순서:** `--agent codex`(기본)이면 `claude`, `--agent claude`이면 `codex`를 먼저 씁니다. 반대 모델이 없거나 한도 상태면 `agy`(Antigravity CLI, Gemini; PATH의 `agy.exe`, 한도 추적 없음)로 넘어가고 그 사실을 출력합니다. 둘 다 없으면 같은 모델로 폴백하지 않고 멈춥니다. agy는 실행기가 되지 않지만 Claude 모델도 제공하므로, D3를 지키려고 늘 Gemini 모델(`gemini-*`)만 지정합니다: `--model`이 `gemini-*`면 그것, 아니면 `JEVCODE_AGY_MODEL`(역시 `gemini-*`일 때만), 아니면 `gemini-4-hydrogen-medium`. `--critic agy`에 Gemini가 아닌 `--model`을 주면 오류로 멈추고, 자동으로 agy로 넘어갈 때는 그 `--model`을 무시하고 출력에 알립니다. `critique.json`의 `model`에는 agy에 요청한 모델명이 남습니다. 실제로 처리한 모델은 별도로 확인하지 않습니다. 모델명이 없거나 `gemini-*` 형식이 아닌 agy 기록은 승인에 쓰이지 않습니다.
- **`--critic`:** 비판 모델을 지정하면 폴백하지 않고, 쓸 수 없으면 오류로 멈춥니다. 실행기와 같은 모델은 거부합니다(D3).
- **격리:** AI 리뷰어와 같은 읽기 전용 격리(Claude `--restricted --tools Read Glob Grep`, Codex `--sandbox read-only`)로 저장소와 검사 스크립트를 읽습니다. agy는 `--mode plan --no-server --sandbox --settings '{"permissions":{"allow":[]}}'`로 빈 임시 폴더에서 돌고 도구를 쓰지 못하므로(도구를 시도하면 출력 없이 끝나 미통과), 계획과 git에 추적되는 합격 검사 파일, 그다음 보호 경로 중 일반 파일의 내용을 합쳐 2만 자까지 프롬프트에 넣어 보냅니다. 넣지 못한 파일(없음, glob, 폴더, 바이너리, 분량 초과)은 목록으로 알리고, 합격 여부를 가르는 내용이 안 보이면 `blocking`으로 보고하게 합니다(로컬 사전 거르기도 같음). **이 내용은 Google(Antigravity)로 전송되며, 실행할 때도 그렇게 출력합니다.** agy는 계획 비판 전용이며 실행 후 AI 리뷰어로는 쓰지 않습니다(자동 수락은 claude/codex 리뷰만 인정).
- **판정(fail-closed):** `verdict: pass`이고 `blocking` 항목이 0개이며 요약이 있을 때만 통과(`exit 0`)합니다. 형식 오류, 프로세스 오류, 시간 초과, `blocking` 항목이 하나라도 있으면 미통과(`exit 1`)입니다.
- **로컬 사전 거르기(선택):** `--local-preflight` 또는 `JEVCODE_LOCAL_PREFLIGHT=1`(전제: `JEVCODE_LOCAL_MODEL`)을 켜면 클라우드 호출 전에 로컬(Ollama)이 먼저 훑습니다. 이때만 Ollama thinking을 끕니다(`think: false`). 로컬이 `revise`를 내면 클라우드 토큰을 쓰지 않고 즉시 중단(`critique-local.json`)하고, `pass`나 오류면 단독 통과시키지 않고 클라우드 비판 모델(반대 모델, 없으면 agy)로 최종 비판합니다(비교용으로 `critique.json`의 `localPreflight`에 함께 기록).
- 결과는 같은 `plans/<id>/critique.json`에 남습니다. 클라우드 토큰을 사용합니다. 재비판은 시작할 때 이전 `critique.json`과 `approval.json`을 지우므로, 도중에 멈추면(비판 모델 없음, 한도, 런처·게이트 실패) 다시 통과할 때까지 승인할 수 없습니다.

#### 계획 승인·대기열·자동 수락 (`jevcode plan approve|list|run`, v0.7)

`plan check`와 클라우드 `plan critique`를 모두 통과한 계획만 승인해 대기열에 올리고, 조건을 모두 만족한 run은 작업 브랜치에 자동 커밋합니다.

```powershell
jevcode plan approve <계획 ID> [--auto-play]   # 승인 기록(approval.json). --auto-play 시 [Play]는 병합 전 확인으로 미룸
jevcode plan list [--all]                      # 계획 상태(checked/critiqued/approved/ran) 조회
jevcode plan run <계획 ID>                     # 승인된 계획 1건 실행 (jevcode run --plan <계획 ID>와 동일)
jevcode plan run --all                         # 현재 저장소의 승인된 계획을 순서대로 실행(사람 대기열 발생 시 중단)
```

- **자동 수락 조건(모두 만족, 하나라도 어긋나면 `jevcode ui` 사람 대기열):** 승인된 계획, `completed`, `policy: clean`, `verification: passed`, 합격 검사 1개 이상, 보호 경로 미변경(D5), 변경 파일 있음, **`main`/`master`/detached HEAD가 아닌 작업 브랜치**(D1), `[Play]` 없음(또는 `--auto-play` 승인, D4), 클라우드 AI 리뷰 전원 `pass`(로컬 리뷰 단독 `pass`는 제외, v0.7 5.2), **실제 실행기가 계획 비판 모델과 다르고(D3, Codex→Claude 폴백 포함) AI 리뷰어도 실행기와 다른 모델**. `plan run`은 고른 실행기가 비판 모델과 같으면 시작하지 않고, Claude가 비판한 계획은 Codex 한도에 걸려도 Claude로 넘기지 않습니다.
- **남은 위험:** AI 리뷰어는 실행기가 만든 diff와 마지막 메시지를 읽습니다. 그 안에 심은 지시가 리뷰를 속일 수 있으므로, 자동 수락의 실제 방어선은 합격 검사와 보호 경로(D5)입니다. 합격 검사를 약하게 쓰면 자동 커밋도 약해집니다.
- `--auto-play`로 자동 커밋된 `[Play]` 항목은 `%LOCALAPPDATA%\JevCode\a0\pre-merge-play.jsonl`에 쌓여 병합 전 확인 목록으로 남습니다.

```markdown
src/Core/Damage.cs에 방어력 감쇠를 넣는다. ...

## 합격 검사
- `node checks/damage-check.mjs`

## 보호 경로
- checks/

## 리뷰 포인트
- [Play] 피격 연출이 그대로인지
```

## AI 리뷰어

검증 뒤 구현한 모델과 **다른 모델**이 결과를 대조합니다(설계 v0.6 10.0). 조언일 뿐이며 수락·거절·커밋·되돌리기를 하지 않습니다.

| 환경 변수 | 값 |
|---|---|
| `JEVCODE_REVIEWER` | `auto`(기본: Codex run → Claude, Claude run → Codex, 안 되면 같은 모델) / `claude` / `codex` / `local` / `off` |
| `JEVCODE_REVIEWER_MODEL` | 리뷰어 모델(없으면 각 CLI 기본값) |
| `JEVCODE_LOCAL_MODEL`, `JEVCODE_LOCAL_URL` | `local`일 때 Ollama 모델 이름과 주소(기본 `http://127.0.0.1:11434`) |

- **격리:** Claude는 `--restricted --tools Read Glob Grep`(쓰기·셸 없음), Codex는 `--sandbox read-only`. 10분 제한, JobLauncher 아래에서 돕니다.
- **입력:** 작업 본문, `[Play]`를 뺀 리뷰 포인트(남는 게 없으면 "작업 요구 충족" 한 항목), 검증 결과, 실행기의 마지막 메시지(검증되지 않은 주장으로 표시), diff(15만 자까지).
- **fail-closed:** 형식 오류, 근거 없는 답, 프로세스 오류, 시간 초과는 모두 "확인 불가"입니다. 오류는 리뷰 화면에 표시됩니다.
- **비용:** run마다 리뷰어 호출이 한 번 더 듭니다(실제 run 기준 Claude 입력 약 2만 토큰, 9초). 끄려면 `JEVCODE_REVIEWER=off`.
- **Ollama 경고:** 샌드박스는 localhost를 막지 않습니다. run 시작 때 `127.0.0.1:11434`가 열려 있으면 경고합니다. 실행기가 그 API로 모델을 지우거나 받을 수 있으니 run 중에는 꺼 두세요.

## Jev shadow (opt-in)

v0.6부터 run 뒤에 자동으로 묻지 않습니다. 켜려면 `$env:JEVCODE_SHADOW = "rules,jev"`. 답은 리뷰 화면과 `show`에 바로 보입니다(블라인드 없음). 아래는 v0.5 A0 때의 설명입니다.

**목적:** 빠른 타입 판단 모델로 코딩 에이전트의 실행을 판정하는 **방법** 자체가 유효한지 검증합니다. 특정 API가 사라져도 결론이 남도록, 모든 제공자가 같은 질문과 같은 상태에 답하고 같은 기준으로 비교됩니다.

| 질문 | 형식 | 비교 대상 |
|---|---|---|
| `review_priority` | Score 0–2 (가볍게 / 보통 / 꼼꼼히) | 단계별 거절 비율 |
| `completion` | Noul (요구 충족 확률) | 수락·거절 기준 Brier 점수 |
| `failure_cause` | Choice (7개 원인) | `review --cause` 라벨과 일치율 |

- **`rules`:** JevCode가 이미 가진 사실을 고정 규칙으로 답하는 기준선입니다. 모델은 이 기준선을 넘어야 의미가 있습니다.
- **`jev`:** [TypeSafe Jev](https://docs.typesafe.ai). 환경 변수 `TYPESAFE_API_KEY`가 있을 때만 동작합니다.
- **전송 범위:** 작업 문구, 실행과 검증 결과, 변경 파일 경로와 줄 수(내용 없음), 실행한 명령, 거부 기록, 실행기의 마지막 메시지(검증되지 않은 주장으로 표시)입니다. 코드 내용과 대화 원문은 보내지 않습니다.

**키 발급 후:**

```powershell
$env:TYPESAFE_API_KEY = "<키>"               # 또는 사용자 환경 변수로 등록
jevcode decide --all --provider jev          # 키가 없던 기간의 실행을 소급 질의
```

키가 없는 동안에도 모든 실행의 상태가 저장되므로 데이터 손실은 없습니다.

**실패·거절 review에는 `--cause`를 붙여 주세요.** Jev의 원인 분류를 평가할 정답 라벨이 됩니다.

원인 값: `none`, `verification_failed`, `sandbox_denial`, `timeout_or_cancel`, `quota_or_rate_limit`, `misunderstood_task`, `environment_or_tooling`

## A0 기간에 할 일 (2026-09-22 ~ 10-05, 종료)

- **평소 작업에 쓰기:** 쓸 만한 작업이면 `jevcode run`, 직접 쓴 경우에는 `jevcode bypass`로 남깁니다.
- **실행마다 판정:** `review`로 수락이나 거절을 기록합니다. 실패나 거절이면 `--cause`와 함께 "`show`만으로 원인을 알 수 있었나"를 메모에 적습니다.
- **전환 실험 (작업 3~5개):** 실행기 X로 중간까지 진행한 뒤, 같은 시작점에서 `--tag switch-cold`와 `--tag switch-brief --prompt-file brief.txt`로 이어갑니다.

**A0는 2026-10-05에 끝났습니다**(효과 불명, 표본 부족, 설계 v0.5 10.2a). 아래 합격 기준은 기록으로 남깁니다.

| 지표 | 기준 |
|---|---|
| 우회 비율 | 50% 이하 |
| 실패 원인 재구성 | 실패·타임아웃·거절한 실행의 70% 이상을 `show`만으로 설명 가능 |
| 확인 시간 | 직접 실행 대비 "빠름" 또는 "같음" |
| 전환 실험 | H 착수만 결정 |
| Jev 방법 검증 | 설계 v0.5 10.2 |

## Codex 한도 → Claude 자동 전환

Codex 사용 한도가 걸리면 같은 명령을 Claude Code(`claude -p`)로 실행합니다.

- **시작 전:** 마지막으로 기록된 Codex 한도가 아직 풀리지 않았으면(`quota.json`) 처음부터 Claude로 시작합니다. 출력에 `agent: claude ← Codex 한도 21:53까지`처럼 표시됩니다.
- **작업 도중:** Codex가 한도 메시지와 함께 멈추면 반쯤 된 변경을 run 전 상태로 자동으로 되돌리고, 같은 명령을 Claude로 이어서 실행합니다. 끊긴 run은 **자동 거절**(`quota_or_rate_limit`, `source: auto`)과 자동 되돌리기로 기록되고, 새 run에는 `fallbackFrom`이 붙습니다. 되돌린 뒤 작업 트리가 run 전과 다르면 넘기지 않고 멈춥니다.
- **승인된 계획이 Claude로 넘어가지 못할 때**(D3, `--no-fallback`, `--agent` 지정, Claude도 한도·없음, Claude 실행기 한도): 실행기가 스스로 끝났고(시간 초과·남은 프로세스 없음) Git 상태(HEAD·ref·index·config)가 그대로일 때만 반쯤 된 변경을 되돌리고 자동 거절로 기록한 뒤, 검증과 `run.json` 기록을 건너뜁니다. 계획은 승인 상태로 남으므로 한도가 풀리면 같은 `jevcode plan run <계획 ID>`로 다시 실행합니다(Claude 실행기였으면 `--agent claude`, `plan run --all`은 여기서 멈춤). 그 조건이 아니거나 되돌리기에 실패하면 계획은 실행된 것으로 남고 리뷰 화면에서 처리합니다. 일반 `jevcode run`은 전처럼 변경을 남겨 리뷰 화면에서 처리합니다.
- **한도가 풀리는 시각:** Codex 메시지의 "try again at 9:53 PM"을 읽습니다. 못 읽으면 1시간 뒤로 둡니다. Claude는 `rate_limit_event`의 `resetsAt`을 씁니다. 둘 다 한도 상태면 시작하지 않습니다.
- **Claude run의 격리는 Codex보다 약합니다.** Windows에서는 Claude에 OS 샌드박스가 없습니다. 그래서 **실행 도구를 전혀 주지 않습니다.** `--restricted --tools Read Edit Write Glob Grep`(셸·웹 없음, 사용자·프로젝트 설정 무시, 파일 도구는 작업 폴더로 제한), `--strict-mcp-config`, `--no-session-persistence`, `--disable-slash-commands`, 자동 메모리 끔. 에이전트가 작업 중에 테스트를 돌릴 수 없고, 검증은 run이 끝난 뒤 jevcode가 Codex 샌드박스(한도와 무관)에서 한 번 합니다.
- **옵션:** `--agent codex|claude`로 강제(강제하면 자동 전환 안 함), `--no-fallback`으로 도중 전환 끄기, `--claude-model <모델>` 또는 환경 변수 `JEVCODE_CLAUDE_MODEL`(없으면 Claude Code 기본 모델).
- **Codex CLI 의존:** 검증의 격리(`codex sandbox`)는 Codex 모델을 부르지 않아 한도와 무관하지만 Codex CLI 프로그램이 있어야 합니다. run마다 Codex CLI 버전을 기록합니다. 처음 보는 버전이면 run 전에 A-gate 1계층(`spikes/a-gate/run-gate.ps1 -SkipModel`, 모델 호출 없음, 약 20초)을 자동으로 돌리고, 통과하면 `%LOCALAPPDATA%\JevCode\a-gate\codex-<버전>.json`에 남겨 그 버전으로는 다시 돌리지 않습니다. 통과하지 못하면(알려진 빈틈 G1.4 말고 하나라도 실패·불확실) run을 시작하지 않습니다. 2계층(모델)은 사용량이 들어 수동입니다. Codex CLI가 없으면 Claude로 진행하되 검증은 격리 없이 돌리지 않고 `unknown`으로 남깁니다.
- **Claude run에 맞는 일:** 작업 중에 테스트를 돌릴 수 없으므로, 여러 파일을 한 번에 고치는 큰 작업은 Codex 한도가 풀릴 때까지 기다리는 편이 낫습니다. 컴파일되지 않는 결과가 나와도 에이전트가 알아차리지 못하고, 검증은 run이 끝난 뒤 한 번만 하기 때문입니다. 한도가 아깝다면 `--agent codex`로 미루거나 `--no-fallback`으로 자동 전환을 끄세요.
- **한도 경고와 한도 도달은 다릅니다.** Claude는 사용률이 높아지면 경고(`allowed_warning`)를 보냅니다. 경고는 기록만 하고(`rateLimitWarnings`), 실제 거부(`rejected`)나 한도 메시지일 때만 한도로 기록합니다.
- **평가:** 실행기가 다르고 격리도 다르므로 Claude run은 Codex run과 **따로 봅니다.** `jevcode stats`에 실행기별 개수가 나오고, 리뷰 화면에 실행기와 자동 전환 여부가 표시됩니다.

## 격리 조건과 알려진 빈틈

- **격리:** `codex-win-unelevated` + `jevcode-run` 프로필(A-gate 2차 PASS-WITH-GAPS). Claude 전환 run은 OS 샌드박스 없이 실행 도구를 빼는 방식이라 더 약합니다(위 섹션).
- **hermetic 옵션:** web search, memories, apps, 하위 에이전트, 원격 플러그인, 훅을 끄고, 사용자·시스템 스킬은 `SKILL.md`마다 끕니다.
- **알려진 빈틈:**
  - 실행기가 제어 디렉터리를 읽을 수 있습니다(G1.4, elevated 전용).
  - `request_plugin_install`, MCP 리소스 조회, `image_gen` 도구가 남아 있습니다.
- **`quota_exhausted`는 아직 판정하지 않습니다.** 한도 관련으로 보이는 문구는 `quotaSignalCandidates`에 모아 둡니다.

## 확인한 동작 (2026-12-14, v0.6)

| 시나리오 | 결과 |
|---|---|
| 검증 실패 → 되돌림 → 재시도 → Claude 리뷰 | 첫 run 자동 거절·되돌림 기록, 둘째 run `retryOf`, AI 리뷰 2항목(실패 1·통과 1, `[Play]` 제외), 근거와 요약이 실제 상태와 맞음. 이때 실행기는 파일을 바꾸지 않았고, 이 결과를 보고 "바꾼 것이 없으면 재시도하지 않는다" 조건을 추가했다(추가 뒤 코드로는 실제 run을 다시 돌리지 않았다) |
| 회귀 테스트 | 16개 통과 (`node --test`) |

## 확인한 동작 (2026-09-21)

| 시나리오 | 결과 |
|---|---|
| 수정 작업 + 검증 | `completed`, 검증 passed, 기존 untracked 파일은 delta에 섞이지 않음 |
| 스킬 차단 | 모델이 보고한 스킬: NONE. 첫 턴 입력 토큰이 약 26k에서 8.8k로 감소 |
| 타임아웃 | `timed_out`, 관련 프로세스 0개 |
| shadow `rules` | 실행 직후 기록, `show`에 표시 |
| shadow `jev` (가짜 키) | 실제 엔드포인트가 401로 응답, 오류가 데이터로 기록되고 실행에는 영향 없음 |
| review `--cause` 검증 | 동작 |
