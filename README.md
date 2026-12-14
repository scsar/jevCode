# JevCode

기존 코딩 에이전트(Codex, Claude Code)를 격리된 프로필로 실행하고, 실행 기록과 검증 결과를 한곳에서 확인하며, 실행 결과에 대한 판단을 빠른 타입 판단 모델(TypeSafe Jev)에 묻는 개인용 로컬 CLI.

- 현재 설계: [docs/design/JevCode_System_Design_v0.6.md](docs/design/JevCode_System_Design_v0.6.md) + [v0.7 초안](docs/design/JevCode_v0.7_draft.md) (전체 목록: [docs/design/](docs/design/README.md))
- 변경 근거: [v0.6 changelog](docs/design/JevCode_v0.6_changelog.md), [v0.5 changelog](docs/design/JevCode_v0.5_changelog.md), [v0.4 changelog](docs/design/JevCode_v0.4_changelog.md), [v0.3 changelog](docs/design/JevCode_v0.3_changelog.md)

## 현재 단계

**v0.6 (2026-12-14~)** — A0 평가는 끝났다(효과 불명, 표본 부족). 이제 사람의 검수 노동을 줄인다: 검증이 실패하면 변경을 되돌리고 실패 내용을 붙여 한 번 다시 돌리고, 다른 모델(AI 리뷰어)이 리뷰 포인트마다 근거를 붙인다. 사람은 최종 수락·커밋과 Play 확인을 맡는다. Jev shadow는 `JEVCODE_SHADOW`로 켤 때만 돈다. 사용법은 [a0/](a0/README.md), 격리 검증은 [spikes/a-gate](spikes/a-gate/README.md).

**v0.7 (2026-12-14~, 브랜치 `AiReview`)** — 검증을 실행 앞으로 옮긴다: 작업 파일의 `## 합격 검사`·`## 보호 경로`, `jevcode plan check`(검사가 지금 실패해야 함), `plan critique`(실행기와 다른 클라우드 모델, 선택으로 로컬 Ollama 사전 거르기), `plan approve|list|run`(조건을 모두 만족하면 작업 브랜치에 자동 커밋). 리뷰 화면에 `계획 검토` 탭이 있다. 설계는 [v0.7 초안](docs/design/JevCode_v0.7_draft.md).

**원격 결과 대시보드(진행 중)** — [remote/](remote/)는 계획 검토 기록을 허용 목록 필드만 담은 스냅샷으로 바꾸고(요약·경로·모델 원문은 보내지 않음) Vercel Private Blob에서 읽어 보여 주는 읽기 전용 페이지다. 업로드 스크립트와 배포는 아직 없다.

실험 대상 저장소는 이 저장소 안이 아니라 매번 새로 만드는 일회용 디렉터리를 쓴다.
