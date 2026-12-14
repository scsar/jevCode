# JevCode Local AI & Unattended Verification — 시스템 설계서 v0.3

- 작성일: 2026-12-14
- v0.3 변경: 독립 검수 평가, 구성별 모델 채택, 작업 복구 및 강제 차단 검증 보강
- 상태: 설계 초안 (구현 및 실측 전)
- 대상: JevCode / TypeSafe Jev / Behind the Curtain
- 범위: 기존 메인 PC 기반 로컬 추론, 검수 자동화, 무인 검증 및 원격 제어
- 범위 제외: NAS GPU 증설, 다중 GPU 분산 추론, 모델 파인튜닝, 무인 메인 브랜치 자동 병합

## 1. 배경 및 목적

JevCode는 AI 코딩 에이전트의 지능을 높이는 도구가 아니라, 에이전트의 실행을 통제하고 관측 가능한 증거를 기반으로 결과의 신뢰성을 확보하는 개발 오케스트레이션 시스템이다. Behind the Curtain은 게임 출시 자체보다 JevCode의 실제 개발 환경에서의 검증을 우선하여 시작된 테스트베드다.

현재 Claude가 계획을 수립하고 Codex가 구현하며 JevCode가 실행 및 검증 증거를 수집한다. TypeSafe Jev는 외부 API를 통해 판단을 수행하고, 사용자가 직접 결과를 검수한다. 이 과정은 신뢰성 확보에 필요하지만 사용자 시간, 검수 피로도 및 클라우드 모델 사용량을 소모한다.

본 설계는 기존 실행·판단·검증 구조를 유지하면서 로컬 LLM을 독립적인 검수 및 판단 계층으로 추가한다. 사용자 부재 중 반복 검증을 수행하고, 사용자는 복귀 후 요약된 결과와 예외 사항을 검수한다. 핵심은 사람의 승인 권한을 제거하는 것이 아니라 승인에 필요한 노동을 줄이는 것이다.

### 1.1 목표

- Claude/Codex 기반 계획·구현 흐름 유지
- 코드 변경 및 실행 증거의 로컬 검수, 테스트 확장, 반복 검증
- TypeSafe Jev의 로컬 추론 제공자 지원 및 기존 API와 비교
- 출근 중 클라우드 호출 없이 제한된 작업 수행
- 실행 이력과 사람의 판단을 재현 가능한 평가 데이터로 축적
- 향후 다른 프로젝트에서도 재사용 가능한 프로젝트 독립적 설계

### 1.2 비목표

- Claude/Codex를 로컬 모델로 완전히 대체하지 않는다.
- 테스트 통과나 LLM의 판단만으로 원본 코드의 자동 승인을 보장하지 않는다.
- NAS GPU 구매나 추가 서버 임대를 전제로 하지 않는다.
- 기존 JevCode의 개발 로드맵 또는 Shadow Mode를 강제로 변경하지 않는다.

## 2. 현재 환경 및 설계 전제

| 항목 | 현재 구성 |
|---|---|
| CPU | AMD Ryzen 7 9800X3D |
| GPU | RTX 5070 Ti, VRAM 16GB |
| RAM | DDR5 64GB, 6400 CL32 |
| OS | Windows 11 환경 가정 |
| 개발 대상 | Behind the Curtain (Unity 및 규칙 코어) |
| 계획 / 구현 | Claude / Codex |
| 판단 | TypeSafe Jev 외부 API, 규칙 기반 판단 |
| 추가 하드웨어 | 없음 |

16GB VRAM은 모델 가중치 외에 KV Cache, 런타임 버퍼, 디스플레이 사용량을 포함한다. 9~20B급 모델을 우선 검증하고 더 큰 모델은 CPU/RAM 분산을 실험하되 처리량과 정확도로 채택 여부를 결정한다. NAS는 기존 저장소 계획과 독립적이며 본 설계의 실행 필수 조건이 아니다.

## 3. 목표 아키텍처

```mermaid
flowchart TD
    U[사용자 / 원격 대시보드] --> Q[인증된 작업 큐]
    Q <--> W[Local Worker / Scheduler]
    W --> J[JevCode Runtime]
    C[Claude: 계획] --> J
    X[Codex: 구현] --> J
    J --> V[독립 Verification Runner]
    J --> S[Snapshot / Evidence Store]
    V --> S
    S --> R[Local Review Agent]
    S --> D[TypeSafe Jev / Decision Provider]
    R --> G[Inference API]
    D --> G
    G --> L[5070 Ti: Ollama 또는 llama.cpp]
    R --> P[Policy Gate]
    D --> P
    V --> P
    P --> W
    P --> H[사용자 최종 리뷰]
    H --> J
```

아키텍처는 논리적 확장 제안이며 현재 코드의 클래스 구조를 그대로 재현한 것이 아니다. 기존 Runtime, Snapshot, Verification, Decision, Review 기능을 우선 재사용하고 새 시스템이 기존 기능을 중복 구현하지 않도록 한다.

| 계층 | 책임 | 권한 |
|---|---|---|
| Claude | 계획 및 고난도 설계 | 계획 생성 |
| Codex | 핵심 구현 | 기존 JevCode 실행 정책 |
| Local Review | Diff·로그·요구사항 비교, 추가 테스트 제안 | 초기 읽기 전용 |
| TypeSafe Jev | 실행 증거에 대한 구조화된 판단 | 초기 Shadow 전용 |
| Verification Runner | 독립 테스트·벤치마크 실행 및 증거 수집 | 등록된 명령만 |
| Policy Gate | 다음 실행 허용 여부, 예산, 위험도 | 결정론적 정책 |
| Worker | 큐, 스케줄, 취소, 복구 | 제한된 실행 |
| 사용자 | 최종 승인, 정책 변경, 예외 판단 | 최종 권한 |

### 3.1 추론 서비스 독립성

JevCode 내부에서 모델을 직접 로딩하지 않고 Inference Provider 인터페이스를 통해 호출한다. 초기에는 동일 PC의 loopback API를 사용한다. 추론 서버는 프로젝트의 실행 권한이나 저장소 접근 권한을 갖지 않는다.

```text
JevCode -> Provider interface -> HTTP inference API -> Local model
                           └-> Existing cloud provider (명시적 허용 시)
```

추론 API의 주소를 설정으로 관리하여 향후 별도 장비에서 연산만 처리하도록 이전할 수 있다. 현재는 원격 추론 노드, GPU 추가 구매, 로드밸런서를 구현하지 않는다. OpenAI 호환 API를 활용할 수 있으나 구조화 출력, 오류, 타임아웃, 토큰 사용량의 호환성은 제공자별 계약 테스트로 확인한다.

## 4. TypeSafe Jev 로컬화

기존 판단 스키마와 증거 입력 계약을 유지한다. 로컬 제공자는 기존 Cloud Jev를 즉시 교체하지 않고 비교 가능한 Shadow Provider로 추가한다.

```text
DecisionProvider
  RulesProvider
  CloudJevProvider (기존)
  LocalJevProvider
    InferenceClient (Ollama / llama.cpp)
```

### 4.1 판단 계약 (제안)

```json
{
  "schema_version": "1",
  "run_id": "run-123",
  "verdict": "needs_review",
  "findings": [
    {"severity": "high", "code": "REQUIREMENT_GAP", "evidence_ids": ["diff-01"], "summary": "요구사항 대비 구현 누락 의심"}
  ],
  "recommended_action": "human_review",
  "missing_evidence": [],
  "model_id": "local-model",
  "prompt_version": "review-v1"
}
```

`verdict` 후보는 pass/fail/needs_review/insufficient_evidence로 제한한다. 실제 구현 시 기존 TypeSafe Jev 스키마와 호환되도록 매핑한다. 모델이 주장하는 확신도는 승인 기준으로 사용하지 않는다. 스키마 불일치, 증거 ID 오류, 타임아웃, 컨텍스트 초과는 판단 실패 또는 보류로 기록하며 자동 성공 처리하지 않는다. 스키마 재시도는 최대 1회로 시작한다.

## 5. Local Review Agent

P1은 기존 DecisionProvider에 Local Jev Shadow를 연결해 구조화된 판단을 생성한다. P2의 Local Review는 이 판단과 저장된 증거로 근거 참조 보고서를 구성한다. 근거가 부족하면 누락을 표시한다. 별도 모델 호출은 개발용 사례에서 결함 탐지 또는 실검수 시간의 개선이 관찰되고 추가 지연과 비용이 허용 범위에 들어올 때 검토한다. 최종 평가는 동결 세트에서 수행한다.

### 5.1 입력 증거 패키지

- 원본 작업 계획 및 요구사항 ID, 허용 변경 범위
- 기준 commit SHA, 후보 commit/diff, 변경 파일 목록
- 빌드·테스트 명령, 종료 코드, 실패 요약 및 로그 참조
- 관련 소스코드, 기존 테스트 및 알려진 제약
- 이전 시도와 실패 원인, 실행 환경 정보

입력은 기본 8K~16K 컨텍스트에서 시작하고 필요 시 32K를 실험한다. 파일 및 요구사항 단위로 분할하되 전역 의존성이 필요한 검토는 종합 단계에서 처리한다. 누락된 입력이나 잘린 로그는 명시하며, 없는 증거를 추론으로 대체하지 않는다. 증거 원본은 별도 보관하고 LLM에는 필요한 부분만 전달한다.

### 5.2 검수 결과

요구사항 충족 여부, 의심되는 결함과 근거 위치, 테스트 사각지대, 추가 검증 제안, 변경 위험도 및 사람의 확인이 필요한 사항을 출력한다. 동일한 증거 패키지에 대해 모델별 판단을 재실행할 수 있어야 한다. 검수 결과는 코드 변경과 별개이며 승인 상태를 변경하지 않는다.

## 6. 무인 실행 파이프라인

### 6.1 운영 모드

| 모드 | 허용 범위 | 클라우드 호출 |
|---|---|---|
| Interactive | 기존 Claude/Codex 개발 및 사용자 검수 | 사용자 선택 |
| Local Review | 저장된 증거의 읽기 전용 검수 | 금지 기본값 |
| Unattended Test | P3에서 등록된 기존 테스트 반복 실행, P5에서 신규 테스트 생성 | 금지 기본값 |
| Unattended Optimize | 허용 경로 내 제한적 개선 후보 생성 | 금지 기본값 |

초기 MVP(P1~P2)는 저장된 증거를 재생한다. P2에는 새 빌드나 테스트 실행 권한이 없다. P3부터 Verification Runner가 등록된 기존 명령을 격리 환경에서 실행한다. P5에서 신규 테스트 생성과 자동 최적화를 별도 작업 권한으로 활성화한다. LLM이 필요 없는 반복 테스트는 스크립트만 실행한다. 로컬 전용 작업에서 추론 오류나 타임아웃이 발생하면 보류하고 클라우드로 전환하지 않는다. Cloud Jev 비교는 별도로 허용된 평가에서 수행한다.

### 6.2 작업 상태

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Claimed
    Claimed --> Running
    Running --> Verifying
    Verifying --> Reviewing: 모델 사용 작업
    Verifying --> Reported: 스크립트 전용 결과 기록
    Reviewing --> AwaitingApproval
    Reviewing --> Queued: 같은 Job의 후속 Attempt
    Running --> Failed
    Verifying --> Failed
    Reviewing --> Failed
    Claimed --> Interrupted: lease 만료 또는 worker 장애
    Running --> Interrupted: lease 만료 또는 worker 장애
    Verifying --> Interrupted: lease 만료 또는 worker 장애
    Reviewing --> Interrupted: lease 만료 또는 worker 장애
    Interrupted --> Queued: 종료·정리 확인 및 예산 내 재시도
    Interrupted --> Held: 예산 소진 또는 반복 실패
    Failed --> Held: 예산 소진 또는 반복 실패
    Held --> Queued: 사용자 재개 및 실행 조건 확인
    Held --> Cancelled: 사용자 취소 및 정리 확인
    AwaitingApproval --> Approved: 사용자 승인
    AwaitingApproval --> Rejected: 사용자 거절
    Queued --> Cancelled
    Claimed --> Cancelling: 취소 요청
    Running --> Cancelling: 취소 요청
    Verifying --> Cancelling: 취소 요청
    Reviewing --> Cancelling: 취소 요청
    Cancelling --> Cancelled: 실행 종료 및 정리 확인
    Cancelling --> Interrupted: worker 장애 또는 정리 실패·타임아웃
    Interrupted --> Cancelled: 취소 요청과 정리 확인
    AwaitingApproval --> Cancelled
    Approved --> Cancelled: 반영 시작 전 승인 철회
    Approved --> Applying: 사용자 반영 및 승인 조건 검사
    Approved --> ApplyBlocked: 후보 또는 기준 불일치
    Applying --> Applied: 반영 결과 확인
    Applying --> ApplyBlocked: 충돌 또는 결과 불확실
    ApplyBlocked --> Applied: 반영 기록 대조로 확인
    ApplyBlocked --> Queued: 미반영 확인 후 사용자 재검증 요청
    ApplyBlocked --> Cancelled: 미반영·정리 확인 후 사용자 취소
```

자동화 단위는 Job과 Attempt로 분리한다. Job은 사용자 목표이며 Attempt는 해당 목표의 개별 실행이다. 각 Attempt는 고유 ID와 불변 기준 SHA를 가진다. 자동 후속 작업과 장애 재시도는 같은 Job에 속하며, 한 번의 실행마다 해당 Job의 누적 시도·시간 예산을 사용한다. 예산이나 반복 실패 한도에 도달하면 Held로 전환한다. 사용자가 재개할 때는 이전 실행 종료와 정리를 확인하고 해당 Job에 유효한 잔여 예산을 확인한다. 예산 조정은 사용자가 명시적으로 승인하고 기록한다. 기존 사용량은 유지한다.

작업 획득에는 원자적 claim, 만료 시각이 있는 lease, 중복 요청을 막는 idempotency key를 사용한다. Worker는 갱신에 실패해 마지막으로 확인한 lease가 만료되면 새 단계를 시작할 권한을 잃는다. 자체 감시를 통해 해당 프로세스 트리를 중지하고 종료·정리 결과를 로컬에 기록한다. 큐는 만료된 claim의 상태 갱신을 거부한다. 종료나 정리가 불명확하면 새 Attempt 발급을 보류한다. 취소 요청은 영속화하고 복구 시 우선 처리한다. 파일 잠금 등으로 정리에 실패하면 Interrupted에서 정리를 재확인하며, 취소 요청이 남아 있는 Job은 실행을 재개하지 않는다.

스크립트 전용 Job은 Verifying에서 종료 코드와 증거를 모아 규칙·고정 템플릿으로 Reported 상태를 기록한다. 이 작업 유형에는 모델 호출과 후보 반영 권한이 없다.

변경 반영이 있는 모든 단계에서 승인은 Attempt ID, 후보 SHA, 검증 기준 SHA, 증거 묶음 해시, 정책 버전에 연결한다. 반영을 시작할 때 승인 철회 여부와 연결된 값을 확인하고, 철회와 반영 시작은 동일 상태에서 원자적으로 경쟁한다. 대상 브랜치 갱신에는 승인된 기준 SHA 조건을 적용한다. 값이 달라지면 ApplyBlocked에서 재검증과 새 승인을 요구한다. 반영 도중 중단되면 실행 종료를 확인하고 대상 브랜치와 반영 기록을 대조한다. 반영이 확인되면 Applied로 정리한다. 미반영이 확인되면 사용자 요청으로 같은 Job의 남은 예산 내에서 새 Attempt로 재검증하거나 취소한다. 결과가 불명확하면 ApplyBlocked에 남긴다.

### 6.3 자동 최적화 정책 (후속 단계)

1. 고정된 기준 commit에서 기능 테스트 및 성능 baseline을 측정한다.
2. 독립 작업 공간에서 단일 개선 가설을 적용한다.
3. 보호된 기존 테스트와 동일 조건의 벤치마크를 실행한다.
4. 기능 회귀가 없고 측정 변동을 넘는 개선만 후보로 보존한다.
5. 실패는 롤백하고 시도 기록을 남긴다.
6. 예산 내 다음 후보를 탐색하고 최종 결과를 사용자에게 제출한다.

기존 검증 기준, 테스트 러너, 정책 파일은 최적화 에이전트가 수정할 수 없도록 한다. 신규 테스트 생성은 별도 작업 유형으로 분리하며 생성된 테스트는 기존 검증의 대체재로 사용하지 않는다. GPU 벤치마크 동안 LLM을 중단하고 VRAM을 해제하며 CPU 테스트와 추론 간 자원 경쟁도 통제한다. 고정 seed, 워밍업, 복수 측정 및 중앙값/변동폭으로 개선 여부를 판단한다.

### 6.4 초기 실행 예산 (조정 가능한 제안값)

| 정책 | 초기값 |
|---|---|
| 동시 GPU 추론 | 1 |
| Job 최대 Attempt | 3 |
| 개별 추론 타임아웃 | 5분 (대형 모델은 별도 설정) |
| Job 최대 실행 시간 | 60분 (장시간 테스트는 명시적 예외) |
| 일일 무인 작업 시간 | 9시간 |
| 동일 실패 반복 | 2회 이후 보류 |
| 클라우드 호출 | 기본 0회 |
| 원본 브랜치 반영 | 사용자 승인 필수 |

실측 이후 조정하며 모델의 제안이 예산이나 권한을 변경할 수 없도록 한다.

## 7. 원격 제어

Vercel/Next.js 대시보드와 Supabase 작업 큐 및 인증을 후보로 둔다. 무료 플랜은 개인 사용 조건과 할당량 내에서 이용하는 것을 목표로 하며, 실제 채택 전 최신 약관과 제한을 확인한다. 로컬 운영은 클라우드 대시보드 없이도 가능해야 한다.

```mermaid
flowchart LR
    B[브라우저] --> A[Dashboard / Auth]
    A --> Q[Remote Job Queue]
    W[Home PC Worker] -->|HTTPS Pull / Heartbeat| Q
    W --> J[JevCode]
    J --> L[Local inference API]
    W -->|요약 및 상태| Q
```

웹은 작업 등록, 진행 상태, 취소 요청, 검수 요약, 승인 요청을 제공한다. 집 PC는 outbound HTTPS로 작업 큐를 조회하며 인바운드 포트 개방을 요구하지 않는다. 추론 API 및 로컬 제어 API를 인터넷에 직접 노출하지 않는다. 원격 명령은 project_id와 허용된 task_type, 검증된 옵션으로 제한하며 임의 shell 입력을 받지 않는다. 사용자 인증과 Worker 자격 증명을 분리하고 최소 권한으로 접근한다. 소스·원본 로그·비밀 값은 로컬에 남기고 외부에는 필터링된 요약만 동기화한다. 원격 승인과 반영도 §6.2의 승인 연결 및 철회 계약을 따른다.

## 8. 저장 및 재현성

| 엔티티 | 주요 필드 |
|---|---|
| ProjectProfile | project_id, repo_root, test_commands, protected_paths, policy_version |
| Job | job_id, project_id, task_type, base_sha, budget, status, idempotency_key |
| Attempt | attempt_id, job_id, worktree, model_id, start/end, exit_status |
| Evidence | evidence_id, attempt_id, kind, local_path, hash, metadata |
| Decision | decision_id, evidence_set, provider, model_digest, quantization, prompt_version, runtime_version, verdict |
| HumanReview | review_id, attempt_id, base_sha, candidate_sha, evidence_set_hash, policy_version, verdict, reason_codes, notes, reviewer, timestamp |
| ProviderEvaluation | evaluation_id, dataset_version, model_digest, quantization, prompt_version, runtime_version, inference_config_hash, p1_status, p2_status |
| Benchmark | baseline_sha, candidate_sha, environment, seed, samples, metric, delta |

기존 JevCode Run Store와 데이터 형식을 우선 재사용한다. 스키마 변경은 버전 관리하고 원본 로그 및 판단을 덮어쓰지 않는다. 사람이 검수한 결과는 잠정 기준 라벨이며, 애매한 사례는 별도 분류하고 재검수 가능하게 한다. 평가용 데이터와 프롬프트 튜닝용 데이터를 분리하여 과적합을 방지한다.

## 9. 보안 및 장애 대응

| 위험 | 통제 |
|---|---|
| 에이전트의 원본 코드 훼손 | 독립 worktree, 원본 쓰기 금지, 승인 게이트 |
| 테스트 조작 | 보호 경로 및 독립 검증 환경, 변경 해시 검사 |
| 프롬프트 인젝션 | 코드/로그를 비신뢰 데이터로 처리, 도구 권한 정책 강제 |
| 비밀 유출 | 자격 증명 분리, 로그 마스킹, 외부 동기화 최소화 |
| localhost 접근 | 샌드박스의 로컬 네트워크 접근을 별도로 검증 및 제한 |
| 무한 루프 | 시간·시도 예산, 반복 실패 탐지, kill 및 정리 |
| OOM/온도/디스크 부족 | 리소스 감시, 신규 작업 일시 중지, 실패 기록 |
| 재부팅/네트워크 단절 | 영속 작업 상태, lease 만료 처리, 중복 실행 방지 |
| GPU 테스트 오염 | 추론과 벤치마크 상호 배제 |
| 잘못된 자동 승인 | Shadow 운영, 근거 부족 시 보류, 사용자 최종 승인 |

Git worktree는 변경을 분리한다. 실행 권한은 별도의 프로세스·파일시스템·네트워크 통제로 강제한다. P2는 원본과 입력 증거를 읽기 전용으로 제공하고 빌드·테스트 실행 및 원본 쓰기 권한을 차단한다. 별도 보고서 저장 위치에만 쓰기를 허용한다. 전용 저장소에서 금지된 쓰기와 테스트 실행을 시도해 거부를 관찰하고, 정상적인 읽기와 보고서 저장도 확인한다.

P3은 전용 저장소와 테스트용 자격 증명으로 검증한다. P0에서 시나리오별 최소 반복 횟수, 예상 결과, 확인할 로그와 상태를 확정한다. Runner 권한으로 원본·보호 경로 쓰기, 자격 증명 읽기, 금지된 외부·localhost 접근을 각각 강제 시도한다. 로컬 전용 작업에는 클라우드 제공자 호출과 로컬 추론 오류 시 클라우드 대체 시도를 주입한다. 제공자 게이트의 거부 기록과 금지된 요청이 테스트용 외부 수신점에 도달하지 않았다는 기록을 확인한다. 정상적인 등록 테스트 실행과 증거 저장도 확인한다.

단계별 취소, lease 만료, worker 강제 종료, 재부팅, 파일 잠금, 네트워크 단절, 타임아웃을 정해진 횟수만큼 재현한다. 각 회차에서 이전 실행 종료, 정리 결과, 만료된 claim의 갱신 거부, 중복 Attempt 부재를 기록한다. 종료 확인이 불가능한 시나리오에서는 후속 실행이 보류되는지 확인한다. 필수 차단 또는 복구 시나리오가 실패하거나 증거가 없으면 해당 무인 실행 모드의 활성화를 보류한다.

## 10. 검증 계획 및 모델 선정

### 10.1 모델 후보

GPT-OSS 20B, Qwen 계열 9~14B 및 코딩 특화 30B급 양자화 모델을 우선 비교한다. 구체적인 모델 버전 및 양자화는 설치 시 확인하며, 현재 16GB GPU 내 적재 가능 여부와 실제 컨텍스트 사용량을 실측한다. 후보 모델의 정확도와 처리량은 아직 확인하지 않았다. Ollama로 빠르게 시작하고 필요하면 llama.cpp로 전환한다.

### 10.2 실험 설계

P0에서 사례별 라벨, 결함 ID와 등급, 요구사항 ID, 기준 evidence_id, 증거 묶음 ID를 기록한다. 개발용, 동결 평가용, 교체용의 배분과 동결 세트 사용 횟수 한도를 정하고 목록을 버전으로 고정한다. 같은 작업의 재시도와 파생 사례는 한 묶음으로 배정한다. 애매한 라벨은 별도로 집계한다. 동결 결과를 바탕으로 프롬프트나 기준을 조정했거나 사용 한도에 도달했으면 새 동결 세트를 사용한다. 여분이 부족하면 새 판정을 보류한다.

P2는 실제 검수자가 기준 라벨 작성에 참여하지 않았고 이전에 본 적 없는 사례를 사용한다. 독립 라벨을 확보하기 어려우면 별도로 준비한 결함 삽입 사례를 보완에 사용할 수 있다. 결함 삽입 사례는 기준 근거를 사전에 기록하고 자연 사례와 구분해 집계한다. 작업 유형·난이도·결함 등급으로 층화한 뒤 기존 방식과 로컬 보고서 방식에 사례 묶음을 배정한다. 각 사례는 한 방식에서 한 번만 검수한다. 검수 시 기준 라벨을 가리고 두 방식의 세션 순서를 균형 있게 배치한다.

- 사용자 검수 이력 중 정상/결함/판단 보류 사례를 포함한 평가 세트 확보 (초기 목표 100건, 부족 시 확보 가능한 수부터 시작).
- 동일 증거에 Rules, 기존 Cloud Jev, Local Jev를 적용. 사람 검수 결과를 비교 기준으로 사용.
- 모델 버전, 양자화, context, prompt, seed, 실행 엔진을 기록하고 반복 실행에서 일관성을 측정.
- 실제 GPU/RAM 사용량, 입력 처리와 생성 속도, 전체 작업 시간, 검수에 드는 사용자 시간을 기록.
- 자동화 도입 전후 클라우드 호출량과 토큰 사용량을 비교하되 작업 유형과 난이도를 통제.

| 지표 | 정의 |
|---|---|
| False Acceptance Rate | 실제 결함 사례 중 정상으로 판단한 비율 |
| False Rejection Rate | 실제 정상 사례 중 실패로 판단한 비율 |
| Abstention Rate | 전체 중 판단 보류 또는 증거 부족 비율 |
| Defect Recall | 기준 결함 중 §10.3 매칭 규칙으로 검출한 비율 |
| Finding Precision | 제출한 지적 중 §10.3 매칭 규칙으로 기준 결함과 연결된 비율 |
| Schema Compliance | 계약을 충족한 응답 비율 |
| Human Agreement | 기준 라벨과의 일치율 (보류 별도 보고) |
| Review Time | 사용자 실검수 시간 및 재지시 횟수 |
| Recovery Rate | 장애 이후 정책대로 정리·복구된 비율 |
| Cloud Usage | 호출 횟수 및 제공자가 보고하는 토큰 사용량 |

False Acceptance를 우선 최소화하되 무조건 보류하는 모델도 좋은 모델로 평가하지 않는다. 결함 종류별 오류율과 표본 수, 신뢰구간을 함께 확인한다. 테스트 100건에서 오류가 없다고 무결성을 보장하지 않는다. 초기에는 어떤 모델도 자동 승인 권한을 얻지 않는다.

### 10.3 단계별 통과 및 보류 기준

P0에서 등급별 최소 표본과 탐지율·정밀도 하한, 오통과율·보류율 상한, 전체 보류율 상한을 확정한다. P2는 실검수 시간의 최소 개선폭, 심각 결함 누락률과 오승인율의 비열등성 한계, 구간 추정 방법과 신뢰 수준을 사전 확정한다. 수용 가능한 품질 저하 폭은 사용자와 명시적으로 합의한다. 초기에 목표로 하는 100건은 전체 수집량이다. 필수 수치가 미확정이거나 표본이 부족해 기준 충족을 입증할 수 없으면 판정을 보류한다.

- **P1 제공자 계약:** 동일 증거로 Rules·Cloud·Local 판단을 비교한다. Cloud 비교는 명시적으로 허용된 평가 또는 동일 입력의 보관 결과를 사용한다. 잘못된 JSON, 존재하지 않는 증거 ID, 타임아웃, 컨텍스트 초과를 강제하고 성공 판정이 0건인지 확인한다.
- **P1 모델 채택:** 지적과 기준 결함은 같은 요구사항 ID, 하나 이상의 공통 evidence_id, 동일한 결함 설명을 충족할 때 일대일로 연결한다. 중복 지적이나 근거가 맞지 않는 지적도 정밀도 분모에 포함한다. 탐지율은 기준 결함 등급별로, 정밀도는 모델이 보고한 등급별로 산출한다. 오통과율 분모는 보류를 포함한 전체 결함 사례다. 보류율은 전체와 결함 등급별로 각각 보고한다. 탐지율·정밀도는 신뢰구간 하한으로, 오통과율·보류율은 상한으로 사전 기준 충족을 판단한다. 반복 실행과 같은 작업의 파생 사례는 독립 표본으로 늘려 세지 않는다.
- **P1·P2 구성 연결:** 모델 가중치 digest, 양자화, 프롬프트 버전, 런타임 버전과 결과에 영향을 주는 추론 설정을 채택 기록에 고정한다. 해당 구성이 P1을 통과해야 같은 구성으로 P2를 완료할 수 있다. 구성 항목이 바뀌거나 확인할 수 없으면 기존 채택을 승계하지 않고 변경 구성의 P1·P2를 재평가 대상으로 둔다. 가변 모델 태그는 표시용으로 사용한다.
- **P2 운영 가치:** §10.2의 독립 사례군에서 기준 라벨을 상대로 사람의 최종 판정을 비교한다. 누락률 분모는 기준 심각 결함 수이며 오승인율 분모는 결함이 있는 후보 사례 수다. 기존 방식 대비 두 오류율 차이의 단측 신뢰구간 상한이 사전 합의한 비열등성 한계 이내여야 한다. 두 방식 모두 오류 0건이어도 표본과 구간 기준을 적용한다. 근거 확인, 누락 보완, 최종 판정까지의 실검수 시간 중앙값, 표본 수, 재지시 횟수를 기록한다. 품질 기준, 근거 참조 기준, 실검수 시간 개선폭을 모두 충족하면 완료한다.

P1·P2 평가 미달 또는 보류는 해당 로컬 판단·보고서 기능을 사용하는 작업에 적용한다. P3 스크립트 전용 작업은 §12 실행 안전성 기준으로 판정한다.

## 11. 범용화 설계

Behind the Curtain의 제품 테스트, JevCode Runtime 테스트, Decision 평가 데이터를 분리한다. 특정 게임의 테스트 개수가 많아져도 범용성은 별도 입증이 필요하다. Core에 게임 전용 로직을 넣지 않고 ProjectProfile에서 빌드/테스트 명령, 로그 파서, 허용 경로 및 측정 지표를 정의한다. Unity/.NET을 첫 적용 대상으로 하고 이후 Node.js 또는 Python 등 서로 다른 기술 스택의 소규모 프로젝트로 검증한다.

## 12. 구현 로드맵 및 완료 기준

| 단계 | 작업 | 완료 기준 |
|---|---|---|
| P0 | 기존 흐름 및 데이터 계약 확인 | 실제 인터페이스·Run Store·정책의 재사용 지점, §10.2 평가 분할·라벨·사용 한도, §10.3 수치 및 구간 기준, §9 시나리오별 최소 반복 횟수 확정 |
| P1 | 로컬 추론 및 Local Jev Shadow | §10.3 제공자 계약 및 모델 채택 기준 통과, 추론 환경 실측 기록 |
| P2 | 읽기 전용 Local Review | 동일 구성의 P1 채택, §9 읽기 전용 강제 시도 검증, §10.3 품질·실검수 시간 기준 통과 |
| P3 | 로컬 큐 및 등록된 테스트의 무인 실행 | §9의 강제 호출·권한 차단과 §6.2의 취소·복구를 사전 합의 횟수만큼 재현하고 회차별 차단·정리 기록 및 중복 실행 0건 확인. 스크립트 전용 Job의 Reported 경로를 확인하면 독립 활성화 |
| P4 | 원격 대시보드 | 인증, 제한된 명령, 상태 동기화 검증. 후보·기준 SHA 변경 시 반영 차단 및 승인·반영 이력 확인 |
| P5 | 제한적 테스트 생성 및 최적화 | 보호 경로, 회귀 검증, 예산, 롤백 및 성능 측정 검증 |
| P6 | 범용성 검증 | 두 번째 기술 스택에서 Core 변경 없이 프로젝트 설정으로 운용 |

P1~P2가 초기 MVP다. P1·P2 기준이 미달하거나 보류되면 해당 로컬 판단 또는 보고서 기능은 Shadow 실험으로 유지한다. 이를 사용하는 무인 작업에는 해당 P1·P2 기준과 P3 실행 안전성 기준을 모두 적용한다. 스케줄링, 원격 제어, 자동 수정은 순차적으로 확장한다. 단계 완료 여부는 기능 존재가 아니라 실제 검증 결과로 판단한다. NAS GPU 증설은 본 로드맵에 포함하지 않는다. 추후 로컬 추론 처리량이나 메인 PC 자원 경합이 문제가 된 경우에만 별도 인프라 의사결정으로 검토한다.

## 13. 미결정 사항

- 기존 TypeSafe Jev의 실제 인터페이스 및 스키마 변경 필요 여부
- 로컬 모델별 검수 정확도, VRAM 및 컨텍스트 적정값
- 기존 Run Store와 사용자 검수 이력의 재사용 가능 범위
- Windows 실행 격리 방식, 프로젝트별 Unity 라이선스 및 무인 빌드 조건
- 대시보드 제공자 선정, 인증 및 무료 플랜 운영 조건
- 장시간 테스트에 대한 리소스 예산 및 자동화 중단 기준

v0.3은 구현 범위와 검증 기준을 구체화한 설계 제안이다. 평가 수치와 실제 연결 지점은 P0에서 확정한다. 저장소의 최신 코드 감사, 실제 모델 실행, 보안 검증, 전력 및 성능 실측을 수행하지 않았으며 기존 구현과의 구체적인 결합은 P0에서 확인한다.

참조 저장소: [JevCode](https://github.com/scsar/jevCode), [Behind the Curtain](https://github.com/scsar/behind-the-curtain).

## 14. 결론

JevCode의 핵심은 신뢰할 수 없는 AI 실행을 검증 가능한 시스템으로 감싸는 데 있다. Local LLM은 그 철학을 대체하지 않고, 반복 검수와 판단에 드는 시간 및 클라우드 사용량을 줄이는 수단이다. 현재 확보한 RTX 5070 Ti 시스템으로 먼저 검수 품질을 입증하고, 사람이 최종 승인하는 구조를 유지한 채 무인 검증을 확대한다. 추론 인프라와 개발 오케스트레이션을 분리함으로써 향후 하드웨어가 바뀌더라도 JevCode Core의 변경을 최소화한다.
