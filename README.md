# JevCode

기존 코딩 에이전트(Codex, Claude Code)를 격리된 프로필로 실행하고, 실행 기록과 검증 결과를 한곳에서 확인하며, 실행 결과에 대한 판단을 빠른 타입 판단 모델(TypeSafe Jev)에 묻는 개인용 로컬 CLI.

- 현재 설계: [docs/design/JevCode_System_Design_v0.6.md](docs/design/JevCode_System_Design_v0.6.md)
- 변경 근거: [v0.6 changelog](docs/design/JevCode_v0.6_changelog.md), [v0.5 changelog](docs/design/JevCode_v0.5_changelog.md), [v0.4 changelog](docs/design/JevCode_v0.4_changelog.md), [v0.3 changelog](docs/design/JevCode_v0.3_changelog.md)

## 현재 단계

**v0.6 (2026-12-14~)** — A0 평가는 끝났다(효과 불명, 표본 부족). 이제 사람의 검수 노동을 줄인다: 검증이 실패하면 변경을 되돌리고 실패 내용을 붙여 한 번 다시 돌리고, 다른 모델(AI 리뷰어)이 리뷰 포인트마다 근거를 붙인다. 사람은 최종 수락·커밋과 Play 확인을 맡는다. Jev shadow는 `JEVCODE_SHADOW`로 켤 때만 돈다. 사용법은 [a0/](a0/README.md), 격리 검증은 [spikes/a-gate](spikes/a-gate/README.md).

실험 대상 저장소는 이 저장소 안이 아니라 매번 새로 만드는 일회용 디렉터리를 쓴다.
