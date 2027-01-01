# repack_val_agent

> **독립된 에이전트와 도구를 연결해 대상을 개선하고, 그 근거를 다음 개선으로 이어 갑니다.**

repack_val_agent는 코드베이스·스킬·MCP·플러그인 등의 **개선을 지휘하는 오케스트레이터 작업 공간**입니다. 사용자가 목표와 완료 기준을 정하면 메인 에이전트가 대상 워커와 도구의 역할을 나누고 실제 변경과 검사 근거를 확인합니다. 과업이 끝나면 개선된 결과물이 남고 의도·결정·실패·검증 기록도 다음 과업에서 다시 꺼내 쓸 수 있게 남습니다.

## 지휘와 실행을 나누는 개선 협업

대표 협업 모델에서는 오케스트레이터와 대상 워커를 분리합니다. 메인은 사용자와 목표·권한·완료 기준을 정리하고, 워커는 대상 프로젝트의 지침과 허용 범위 안에서 구현과 자체검사를 수행합니다. 메인은 반환된 파일과 실행 근거를 확인해 다음 작업과 최종 수용 여부를 판단합니다.

![사용자의 목표를 오케스트레이터가 계획과 작업으로 나누고, worker-agent-control을 통해 별도 워커에 전달합니다. 워커는 외부 프로젝트 또는 repack_target의 실제 대상 루트에서 개선하고 변경·검사 근거를 반환합니다.](assets/orchestration.svg)

여기서는 에이전트의 실행 맥락과 책임을 분리합니다. 그래서 같은 CLI를 쓰는 별도 세션끼리도 이렇게 협업할 수 있습니다. 구체적인 역할 배치·위임·독립 검증 조건은 [작업수행규칙](rules/workflow.md)과 각 과업의 계획에 둡니다.

워커 연결의 기반은 [worker-agent-control](skills/worker-agent-control/SKILL.md)입니다. 이 스킬은 [hermes-subagent-control-plane](https://github.com/tbvjvsladla/hermes-subagent-control-plane)에서 출발했으며 Claude Code, Codex, Antigravity CLI(`agy`) 워커를 호출합니다. 워커마다 작업 경로·실행 CLI·진입 지침을 구분하고 연결 확인과 본작업 결과를 따로 검증합니다. 계보와 적용 차이는 [적용 기록](skills/worker-agent-control/references/adaptation.md)에 있습니다.

### 어떤 이너 하네스로도 같은 규칙

이 저장소는 사람이 설계한 **아우터 하네스**(헌장·스킬·과업 문서 체계)를 배포합니다. Codex, Claude Code, Antigravity CLI(`agy`)는 이 저장소를 오케스트레이터 작업 공간으로 열 수 있는 **이너 하네스**입니다. 정본은 `rules/`, `skills/`, `AGENTS.md`에 둡니다. Codex와 Antigravity CLI는 `AGENTS.md`와 `.agents/skills/` 심볼릭 링크를 공유합니다. Claude Code는 `CLAUDE.md`로 `AGENTS.md`를 불러오며 `.claude/skills/` 심볼릭 링크를 읽습니다. 하네스를 전환할 때는 과업 문서로 진행 상태를 넘기고 실제 실행자를 기록합니다. [하네스규칙](rules/harness.md) · [Antigravity 검색 경로](https://antigravity.google/docs/customization-discovery/)

![Codex와 Antigravity CLI는 AGENTS.md와 .agents/skills 링크를 공유하고, Claude Code는 별도 어댑터를 통해 같은 아우터 하네스에 연결됩니다.](assets/harness-adapters.svg)

### 개선 대상은 두 곳에 둘 수 있습니다

| 위치 | 작업 방식 | 결과와 Git 경계 |
|---|---|---|
| **외부의 기존 프로젝트** | 원래 작업 공간에 둔 채 워커를 실제 대상 루트에 연결합니다. | 대상의 소스·개선 결과·Git 이력은 해당 프로젝트에서 관리합니다. |
| **`repack_target/` 내부 콘텐츠** | 스킬·MCP·플러그인·코드베이스 등을 준비하고 선택한 콘텐츠 루트에 워커를 연결합니다. | 실제 콘텐츠와 결과는 로컬에 보존하고, val_agent에서는 폴더 지침만 배포합니다. |

어느 쪽에 두든 최종 산출물은 개선된 대상 자체입니다. 대상의 위치가 달라져도 지휘와 실행의 책임은 그대로입니다. 대상 소스와 결과물은 val_agent의 Git 배포에 넣지 않습니다. 대상 자체의 커밋·배포는 해당 과업의 범위로 정합니다. 실제 대상 루트·허용 수정 범위·검증 방법은 과업 계획에 명시합니다.

## 개선 방향·수단·기반을 분리합니다

개선 목표는 과업마다 다릅니다. 어떤 과업에는 Rust 변환이, 다른 과업에는 결함 검토나 LLM 답변 평가가 필요합니다. repack_val_agent는 개선 방향을 다루는 도구, 선택 가능한 수단 도구, 작업의 기반 도구, 대상 전용 분석 도구를 구분해 조합합니다.

기반 도구는 과업이 바뀌어도 그대로 유지합니다. 실행·운영 제어 계열인 `worker-agent-control`과 `progress-monitor`, 문서 근거를 찾고 기록하는 `wiki-desk`가 여기에 속합니다. 대상의 코드와 지침의 관계는 기반 도구와 따로 둔 `codebase-analysis`가 분석합니다. `worker-agent-control`은 워커 한 번의 위임·실행·결과 인수를 다룹니다. 그 위임이 여러 항목과 단계로 길게 이어질 때는 `progress-monitor`가 검증 묶음의 gate·단계 위임·정체 감시로 흐름을 제어합니다([아래](#오래-걸리는-개선은-캠페인으로-나눠-이어-갑니다)). 수단 도구는 과업 성격에 맞춰 골라 쓰거나 교체·추가합니다. 도구 사이의 구체적인 연결은 메인 오케스트레이터가 맡습니다.

![harness2가 개선 후보와 비교·회고를 지원하고, 메인이 독립적인 수단 도구를 선택합니다. worker-agent-control·progress-monitor는 실행·운영 제어를, wiki-desk는 문서 근거를 다룹니다. codebase-analysis는 대상의 코드와 지침의 관계를 따로 분석합니다. 세 헌장이 작업·문서·하네스의 공통 규칙을 정합니다.](assets/skill-layers.svg)

| 구분 | 도구 | 책임 |
|---|---|---|
| **개선 방향** | [harness2](skills/harness2/SKILL.md) | 무엇을 바꿔 볼지 제안하고, 후보의 탐색·대조·조합·선택·회고를 근거와 연결합니다. |
| **선택 가능한 수단** | `code-review` · `rust-repack` · `pr-review-toolkit` · `anti-code-slop` · `deepeval-pack` · `skillevaluator` · `ts-repack` 등 | 이번 개선에 필요한 변환·검토·평가를 각자의 책임 범위에서 수행합니다. |
| **기반: 실행·운영 제어** | [worker-agent-control](skills/worker-agent-control/SKILL.md) | 대상 워커를 연결하고, 요청·실행·결과 인수를 다룹니다. |
| **기반: 실행·운영 제어** | [progress-monitor](skills/progress-monitor/SKILL.md) | 오래 걸리는 과업에서 검증 묶음의 gate와 영수증, 단계 위임, 정체 감시, 방향 조정을 다룹니다. |
| **기반: 문서 근거** | [wiki-desk](skills/wiki-desk/SKILL.md) | 프로젝트 문서의 원문 근거를 찾고, 새 기록을 포인터 위키에 입고합니다. |
| **대상 전용 분석** | [codebase-analysis](skills/codebase-analysis/SKILL.md) | `repack_target/` 프로젝트 또는 대상 워커 에이전트의 지침과 코드 관계를 추출·조회·검토합니다. |

### `codebase-analysis`: 대상 프로젝트·워커 전용 분석 스킬

`codebase-analysis`는 항상 활성화되는 기반 스킬이나 선택 수단 스킬과 용도가 다른 별도의 로컬 분석 스킬입니다.

- **항상 활성화 기반 스킬**(`worker-agent-control`·`progress-monitor`·`wiki-desk`)은 `repack_val_agent` 자체의 워커 제어·캠페인 진행·과업 문서 위키를 운영합니다.
- **선택 수단 스킬**(`code-review`·`rust-repack`·`pr-review-toolkit`·`anti-code-slop`·`deepeval-pack`·`skillevaluator`·`ts-repack`)은 꺼진 상태로 배포됩니다. 과업에 따라 켜고 끄며 코드 변환·결함 검토·평가에 씁니다.
- **`codebase-analysis`**는 `repack_target/` 프로젝트 또는 연결된 대상 워커 에이전트의 코드베이스만 분석합니다. 오케스트레이터 자체를 제어하거나 코드를 직접 수정하지 않습니다. 대상 저장소의 Markdown 지침과 Python·TypeScript·JavaScript·Rust 코드 사이의 관계(규칙 구현 위치, 호출자·영향 범위, 끊긴 참조, 미연결 섹션)를 추출하고 근거가 있는 제안을 검토합니다.
- 대상별 분석 범위(`scope.json`), 정본 그래프, 실행 기록, 제안·검토 이력은 로컬 [`codebase-analysis/`](codebase-analysis/README.md) 아래 대상 폴더에 보관하며 Git 추적·공개본에서는 제외합니다(`README.md`와 `.gitignore`만 배포).

### 수단 도구는 독립적으로 기동하고, 과업에서 조합합니다

수단 도구는 **어댑터 패턴**으로 조합합니다. 각 도구는 입력·수행 범위·산출물·실행 근거를 스스로 정의하며 독립적으로 동작합니다. 사용자가 필요한 도구의 사용 여부와 연계 방식을 정하면 메인은 이를 과업 계획의 역할·입출력·순서로 구체화합니다.

| 수단 도구 | 선택할 때 | 반환하는 책임 범위 |
|---|---|---|
| [code-review](skills/code-review/SKILL.md) | PR이나 로컬 변경의 신규 결함을 찾을 때 | 근거를 재검증해 엄선한 결함·규칙 위반 |
| [rust-repack](skills/rust-repack/SKILL.md) | 다른 언어의 로직 또는 기존 Rust를 개선할 때 | 외부 동작을 보존하는 Rust 변환·리팩토링과 자체검사([아래 장](#원본의-답과-견주며-옮깁니다-rust-repack과-ts-repack)) |
| [ts-repack](skills/ts-repack/SKILL.md) | 함수나 CLI·HTTP 앱을 TypeScript로 옮길 때 | 원본의 기록과 비교한 판정이 붙은 TypeScript 이식. 확인하지 못한 범위는 `INCOMPLETE`([아래 장](#원본의-답과-견주며-옮깁니다-rust-repack과-ts-repack)) |
| [pr-review-toolkit](skills/pr-review-toolkit/SKILL.md) | 테스트·주석·오류 처리·타입·품질 등 여러 관점을 검토할 때 | 선택한 관점의 검토 결과 |
| [anti-code-slop](skills/anti-code-slop/SKILL.md) | AI가 남긴 억제 주석·주석 처리 코드·예외 삼킴·변명 주석 등을 감사하거나, 허용 경로와 수정 유형을 정해 고칠 때 | 스크립트가 판정한 `COMPLETE`/`INCOMPLETE`, 수정 내역·정당한 보존·제안·강제되지 않은 제약 |
| [deepeval-pack](skills/deepeval-pack/SKILL.md) | 답변·검색 문맥·기대 답변을 평가할 때 | 설정한 Judge·메트릭에 따른 케이스별 점수·이유·오류 |
| [skillevaluator](skills/skillevaluator/SKILL.md) | 스킬의 형식·안전·품질을 점검하거나, 스킬 유무에 따른 에이전트 결과를 비교할 때 | 단계(Tier)별 점수·판정·발견 사항과 실행하지 않은 범위 |

### 선택 수단은 전역 비노출(Level 3)로 두고, 캠페인별로만 허용합니다

선택 가능한 수단 일곱 개(`code-review`, `rust-repack`, `pr-review-toolkit`, `anti-code-slop`, `deepeval-pack`, `skillevaluator`, `ts-repack`)는 전역 발견 링크를 두지 않는 Level 3 비노출로 배포합니다. 기반 도구 3종과 `harness2`, `codebase-analysis`의 5종만 `.agents/skills/<name>`·`.claude/skills/<name>` 상대 심볼릭 링크를 Git으로 추적해 항상 노출합니다. 선택 수단 7종은 어떤 세션에서도 전역 스킬 목록에 올라오지 않습니다.

| 파일 | 추적 | 내용 |
|---|---|---|
| `skill-activation.yaml` | 추적·배포 | 선택 수단 7종의 등록부와 MCP·준비 단계(`mcp`, `setup`). 전역 심볼릭 링크는 생성하지 않습니다. |
| `campaigns/<id>/activation.json` | Git 제외 | 각 캠페인이 허용한 선택 스킬 목록과 정본 `skills/<name>/SKILL.md` 매니페스트(`mode: "manifest"`). |
| `skill-activation.local.yaml` | Git 제외 | 캠페인 밖에서 사람이 수동으로 MCP 서버(`mcp_allow`)를 허용할 때 사용하는 로컬 설정. |

[scripts/skill_activation.py](scripts/skill_activation.py)와 3종 하네스의 `PreToolUse` 훅(`pm.py pre-tool-hook`)이 함께 선택 스킬(Level 3)과 MCP(Level 2)를 세션별로 격리합니다.

```bash
python3 -B scripts/skill_activation.py status          # 선택 스킬별 정본 경로·활성 캠페인 허용·MCP 상태
python3 -B scripts/skill_activation.py sync --apply    # 잔존 선택 스킬 전역 심볼릭 링크 제거 (생성 없음)
python3 -B scripts/skill_activation.py check           # 전역 선택 링크 0건, 다중 ACTIVE·activation.json 정합, 비허용 MCP 잔여 검사
```

**캠페인별 매니페스트와 동일 세션 즉시 활성화.** 캠페인([campaigns/](campaigns/README.md))을 열 때 [progress-monitor](skills/progress-monitor/SKILL.md)의 `pm.py`가 활성화 스크립트를 호출합니다.

1. **열 때 묻기(HITL):** `pm.py open`을 `--skills` 없이 실행하면 공유 등록부의 후보를 보여 주고 `skill-selection` 사람 확인 요청을 남긴 채 멈춥니다.
2. **전역 링크 없이 매니페스트 기록:** 사용자가 선택하면 `pm.py --instance <id> open --harness <h> --session <sid> --skills rust-repack,code-review`처럼 엽니다(아무것도 쓰지 않으면 `--skills none`). 전역 심볼릭 링크를 만들지 않고 `campaigns/<id>/activation.json`(`mode: "manifest"`)과 `campaigns/_sessions.json` 1:1 세션 바인딩만 기록합니다.
3. **세션 재시작 없는 즉시 활성화 & 다중 캠페인 병렬:** `campaigns/_sessions.json`이 즉시 갱신되므로 같은 세션의 다음 도구 호출부터 허용된 선택 스킬 정본(`skills/<name>/SKILL.md`)과 허용된 MCP 도구를 바로 쓸 수 있습니다. 전역 링크가 없으므로 대상 저장소가 서로 다른 캠페인은 각기 다른 선택 스킬 조합으로 동시에 실행됩니다.
4. **Level 2 MCP 런타임 거부:** MCP는 사용자·프로젝트 설정에 사람이 직접 등록합니다(`enable <skill> --apply` 또는 `campaign-open`이 명령을 출력). `PreToolUse` 훅이 현재 세션 캠페인에서 허용하지 않은 MCP 서버 호출을 런타임에서 거부합니다. `skill_activation.py check`는 열린 활성 캠페인 합집합과 `mcp_allow` 어디에도 없는 MCP 등록이 남아 있으면 실패합니다.
5. **일시정지·재개·닫기:** `pm.py pause`·`resume`·`close`는 해당 인스턴스의 `activation.json` 상태(`open`↔`paused`→`closed`)와 `ACTIVE`의 자기 줄·세션 바인딩만 전이하며 다른 병렬 캠페인에 영향을 주지 않습니다.

캠페인 밖에서 수동 MCP 허용이나 준비 안내가 필요할 때도 `python3 -B scripts/skill_activation.py enable|disable <skill> --apply`를 사용할 수 있으며, 이때도 전역 스킬 링크는 생성하지 않습니다.

외부 LLM을 호출하는 평가 스킬(`deepeval-pack`·`skillevaluator`)은 같은 방식으로 설정을 받습니다. 각 스킬의 `config.yaml`에는 `provider`와 `judge_profile` 두 knob만 둡니다. `judge_profile`은 프로젝트 루트 `envs/`의 프로필 파일(model과 생성 설정)을 가리킵니다. 키는 같은 폴더의 `envs/.env`에서 읽습니다. 스킬 내부 어댑터가 이 공용 프로필을 각 런타임 설정으로 변환합니다(어댑터 패턴).

```text
envs/opus_profile.yaml        model: claude-opus-5-5, settings: ...
envs/.env                     ANTHROPIC_API_KEY=...
skills/<skill>/config.yaml    provider: anthropic
                              judge_profile: opus_profile.yaml
```

- `deepeval-pack`은 프로필의 model과 settings를 DeepEval Judge에 그대로 넘기고, `metrics`(`{type, params}` 목록)로 평가 메트릭을 고릅니다. 계약: [설정·입력 계약](skills/deepeval-pack/references/config.md).
- `skillevaluator`는 [NVIDIA SkillEvaluator](https://github.com/NVIDIA/SkillEvaluator)의 스킬 정의를 출처와 라이선스를 보존해 도입한 것입니다. 어댑터가 CLI의 평가·Judge·Tier 3 에이전트 모델을 프로필의 model로 지정합니다. CLI가 생성 설정(temperature 등)을 받지 않으므로 해당 항목은 적용되지 않았다고 보고합니다.

`envs/`에서는 예시 파일([.env.example](envs/.env.example), [profile.example.yaml](envs/profile.example.yaml))만 추적하고 실제 키와 프로필은 Git·공개본에 넣지 않습니다. 자세한 규칙은 [하네스규칙의 권한](rules/harness.md#권한)에 있습니다.

예를 들어 동작 보존이 목표인 Rust 전환 과업에서는 `rust-repack`의 결과를 별도 검토에 넘길 수 있습니다. 검색·답변 품질 과업이라면 `deepeval-pack`을 평가 수단으로 선택할 수 있습니다. 구체적인 도구 조합과 켜고 끄는 선택은 과업 계획에 기록합니다. 스킬 내부에는 다른 스킬의 호출이나 고정된 후속 순서를 두지 않습니다. 한 도구가 완료를 알리면 그 도구가 맡은 범위만 끝난 것이며 전체 개선의 완료는 메인이 합의한 기준과 실제 근거로 확인합니다.

### Harness²로 개선의 방향과 비교 근거를 다룹니다

[harness2](skills/harness2/SKILL.md)는 Google Research의 [Harness²](https://github.com/google-research/harness2)가 제시한 재귀적 하네스 개선 방법을 이 작업 공간에 맞춰 옮긴 **독립 구현**입니다. 승인된 목표·변경 범위·필수 검사·기준선·실험 예산 안에서 후보를 제안하고 실제 실행과 평가 근거를 비교해 선택·보류·회고를 지원합니다.

메인은 이 근거를 보고 어떤 수단을 쓰고 다음에 무엇을 시도할지 정합니다. 실제 실행은 연결된 워커·도구가, 최종 수용은 과업 책임자가 맡습니다. 구현 범위와 연구 원형의 차이는 [출처·적용 범위](skills/harness2/references/provenance.md)에 있습니다.

## 원본의 답과 견주며 옮깁니다: rust-repack과 ts-repack

다른 언어로 옮긴 코드는 읽어 보면 대개 원본과 같아 보입니다. 반올림한 끝자리, 사전의 키 순서, 오류 메시지의 글자처럼 실제로 돌려야 드러나는 차이는 눈으로 찾기 어렵습니다. [rust-repack](skills/rust-repack/SKILL.md)과 [ts-repack](skills/ts-repack/SKILL.md)은 먼저 원본을 실행해 답을 기록하고 옮긴 코드(port)가 같은 답을 내는지 견줍니다. 목표 언어는 각각 Rust와 TypeScript입니다.

![원본을 실행해 답을 기록하고, 버그까지 그대로 옮긴 뒤 기록과 대조합니다. 차이가 있으면 옮긴 코드를 고칩니다. gate가 새 입력으로 다시 확인하고, 통과하면 이름·타입·책임을 정리해 gate를 한 번 더 통과시킵니다. 요청이 허용할 때만 호출자를 연결하고, 결과는 COMPLETE나, 확인하지 못한 범위를 적은 INCOMPLETE로 돌려줍니다. 아래에는 rust-repack과 ts-repack의 목표 언어, 함수 단위로 받는 언어, 비교 엔진, 앱 전체의 지원 범위가 있습니다.](assets/repack-flow.svg)

### 두 스킬이 함께 지키는 것

- **원본을 실행한 결과가 기준입니다.** 버그도 그대로 옮깁니다. 차이는 port를 고쳐 없앱니다. 기록이나 입력 범위를 port에 유리하게 바꾸지 않습니다.
- **충실히 옮긴 다음에 정리합니다.** 첫 gate를 통과한 뒤 이름과 타입, 책임을 다듬고 같은 gate를 다시 통과시킵니다.
- **허용은 요청에 적힌 것만 씁니다.** 원본 수정, 호출자 연결, 허용 오차는 요청에 없으면 하지 않습니다. 중간에 승인을 묻지 않는 대신 무엇을 정하면 더 할 수 있는지 결과에 적습니다.
- **확인하지 못한 것은 통과로 세지 않습니다.** 결과는 `COMPLETE`나 `INCOMPLETE`이며, 실행한 명령과 남은 차이를 `PORTING.md`에 남깁니다.

`COMPLETE`는 시험한 입력에서 답이 같았고 필요한 검사를 마쳤을 때만 씁니다. 시험하지 않은 입력에서도 같다는 증명은 아니며, 속도는 따로 재야 합니다.

### 어느 것을 고를까

| | rust-repack | ts-repack |
|---|---|---|
| **목표 언어** | Rust | TypeScript |
| **함수 단위로 받는 언어** | TypeScript·JavaScript, Python, C, Go, Ruby, Java, Kotlin, PHP, C#, PowerShell, Swift | Python, JavaScript, Go |
| **이미 목표 언어인 코드** | 기존 테스트를 기준으로 정리만 합니다. | 옮기지 않습니다. |
| **앱 전체** | CLI, HTTP 서버, 라이브러리. 수용 시험이 다루지 않은 미검증 절차입니다. | 언어와 상관없이 CLI와 HTTP 서버 |
| **비교 엔진** | 버전을 고정한 [rust-anything](https://github.com/erkamyaman/rust-anything) 6.5.0 | 스킬 안에 새로 쓴 엔진 |
| **호출자 연결** | `enable`은 TypeScript·JavaScript, Python, PowerShell. 나머지는 요청이 지정한 연결 코드(shim) | `enable`은 JavaScript, Python |
| **준비물** | Rust 1.97 이상, Python 3.11 이상, 원본 언어의 런타임 | Node.js 24 이상, 원본 언어의 런타임(Python은 3.12 이상) |

### rust-repack: gate가 보지 못하는 곳까지 확인합니다

rust-repack은 rust-anything의 절차를 한국어로 옮긴 스킬입니다. 원래 사람의 확인을 기다리던 자리는 요청의 입력으로 바꿨습니다. 앞에는 권한과 보존 계약을, 뒤에는 클린코드 정리를 붙였습니다. 출처와 바꾼 점은 [적용 기록](skills/rust-repack/references/adaptation.md)에 있습니다.

gate는 반환값, 오류, 호출 뒤의 인자, 표준 출력을 비교합니다. 파일을 쓰거나 모듈의 상태를 바꾸는 일이 빠져도 이 비교는 통과할 수 있습니다. 그래서 보조 검사 두 가지를 더했습니다.

- `near_inputs`는 기록된 호출과 가까운 까다로운 입력을 만들어 원본과 port에 함께 넣습니다.
- `outside_view`는 기록된 호출을 다시 실행하며 파일, 모듈 상태, 객체의 동일성, 오류의 class를 봅니다. Python과 TypeScript·JavaScript에서 쓸 수 있습니다.

틀리게 옮긴 코드, 옳게 옮긴 코드, 연결한 뒤에 생기는 변화를 Python·TypeScript·Go에서 만들어 [257가지 상황](skills/rust-repack/tests/gaps/table.json)을 시험했습니다. rust-anything의 검사만으로는 48가지를 놓쳤습니다. 지금은 보조 검사가 27가지를 잡습니다. 12가지는 절차로 잡습니다. 예를 들어 상수로 옮긴 값을 실행 중에 바꾸는 코드가 있는지 연결하기 전에 찾습니다. 나머지 9가지는 잡지 못합니다.

- **Go의 파일·상태 변화와 기록이 닿지 못한 분기(6가지):** Go에는 `outside_view`가 없어 에이전트가 원본을 읽고 확인합니다.
- **선언된 타입을 벗어난 인자(2가지):** 원본과 답이 다를 수 있습니다.
- **유니코드 판의 차이(1가지):** 원본의 실행기와 Rust가 쓰는 유니코드 판 사이에 바뀐 글자는 대소문자 변환이 다를 수 있습니다.

작은 함수는 언어 사이를 오가는 비용 때문에 원본보다 느려지기도 합니다. 속도가 목적이면 `bench`로 먼저 재 봅니다.

### ts-repack: 비교 엔진을 처음부터 썼습니다

ts-repack은 rust-repack의 계약을 따르지만 비교 엔진은 이 저장소에서 새로 썼습니다. 외부 의존성은 `typescript`와 `@types/node`뿐입니다. 참고한 두 프로젝트에서 무엇을 확인했고 왜 코드를 가져오지 않았는지는 [적용 기록](skills/ts-repack/references/adaptation.md)에 있습니다.

gate는 원본을 다시 실행해 기록이 여전히 맞는지, 시험이 닿지 않은 줄과 분기가 있는지, 기록에 없던 새 입력에서도 답이 같은지 봅니다. 파일을 쓰는 것처럼 부작용이 보이는 함수는 단위로 옮기지 않습니다. 계산 부분이 별도 함수로 있으면 그것을 옮기고 아니면 앱 전체를 옮깁니다. 앱은 바깥에서 비교합니다. CLI는 종료 코드·출력·만든 파일을, HTTP 서버는 상태·헤더·본문을 견줍니다.

[판정 시험 자료](skills/ts-repack/tests/corpus/)에는 틀리게 옮긴 코드 33개와 옳게 옮긴 코드 12개가 있습니다. 틀린 코드는 저마다 정해 둔 검사에서 거절되어야 하고 옳은 코드는 통과해야 합니다. 실제 코드에서도 확인하려고 CPython 표준 라이브러리 함수 15개를 옮겨 [따로 잽니다](skills/ts-repack/tests/real/README.md).

쓰기 전에 알아 둘 점입니다.

- 메서드와 class, Python `async`, Go 제네릭은 함수 단위로 옮기지 못합니다.
- 함수를 실행할 때는 임시 폴더 밖의 쓰기를 막지만 완전한 격리는 아닙니다. Landlock이 없는 커널에서는 Go에 이 보호가 없습니다. 앱 전체를 옮길 때는 원본 명령을 격리 없이 실행합니다.
- 어떤 입력으로도 닿을 수 없는 줄은 에이전트가 이유를 적고 검사에서 뺄 수 있습니다. 뺀 줄은 결과에 남습니다.

### 준비하고 요청하기

두 스킬은 꺼진 상태로 배포합니다. 캠페인에서는 `open --skills`로 고르고, 캠페인 밖에서는 아래처럼 켭니다. rust-repack의 CLI는 스킬 폴더 안에만 설치합니다.

```bash
# rust-repack
python3 -B scripts/skill_activation.py enable rust-repack --apply
cargo install --locked --version 6.5.0 --root skills/rust-repack/.tools rust-anything

# ts-repack
python3 -B scripts/skill_activation.py enable ts-repack --apply
(cd skills/ts-repack && npm ci)
node skills/ts-repack/src/cli.ts doctor
```

요청에는 옮길 범위와 출력 경로, 고쳐도 되는 파일을 적습니다. 범위나 출력 경로가 없으면 옮기지 않고 빠진 입력을 알려 줍니다. 연결 허용이 없으면 옮긴 코드와 gate 결과까지만 만듭니다. rust-repack에는 옮긴 뒤의 형태(end state)도 정해 줍니다. 원본 언어의 호출자가 계속 불러 쓰면 `bindings`입니다.

> “`skills/rust-repack/SKILL.md`를 읽고 `lib/textkit.py`를 Rust로 옮겨 줘. 단위는 textkit 하나, end state는 `bindings`, 출력 경로는 `rust/`야. `lib/textkit.py`에는 `enable`을 허용하고 `cli.py`는 바꾸지 마. 허용 오차는 쓰지 마.”
>
> “`skills/ts-repack/SKILL.md`를 읽고 `lib/pricing.py`의 `quote`를 TypeScript로 옮겨 줘. 출력 경로는 `ts/`야. 호출자는 연결하지 마.”

## 이번 개선을 다음 개선의 출발점으로

개선은 변경 전후의 차이를 합의한 기준으로 확인하는 과정입니다. 목표·보존할 동작·완료 기준을 먼저 정합니다. 그다음 후보를 실행해 실제 결과와 필수 검사를 확인합니다. 필요하면 같은 조건의 기준선과 비교해 채택·기준선 유지·보류를 결정합니다.

![목표와 기준에서 시작해 후보·실행·검증·판단·회고를 반복합니다. 과업 전반의 의도·계획·실행·검증 기록을 wiki-desk로 찾을 수 있게 보존하고 다음 개선의 근거로 재사용합니다.](assets/improvement-loop.svg)

성공뿐 아니라 실패한 접근, 비교 조건, 보류 이유와 적용 한계도 함께 남깁니다. 다음 과업은 이 기록의 원문을 조회해 출발점으로 삼고 현재 대상·환경·기준에 유효한 근거인지 확인합니다. 이 프로젝트는 이렇게 **루프 엔지니어링의 자산**을 쌓습니다.

이 흐름의 규칙은 세 헌장이 정합니다.

| 헌장 | 정하는 내용 |
|---|---|
| [작업수행규칙](rules/workflow.md) | 목표·권한·역할·도구 독립성·검증·수용·중단과 재개 |
| [문서발행규칙](rules/docs.md) | 역할별 문서·task_id·연결·명명·갱신·위키 입고 |
| [하네스규칙](rules/harness.md) | 아우터/이너 하네스·어댑터·역할 판정·실행자 기록·전환과 인계·권한 |

과업 기록은 **interview → plan → devlog → checklist**로 연결합니다. 의도와 합의, 수행 계획, 실제 실행, 검증 결과를 같은 과업의 기록으로 이어 갑니다. 필요할 때는 `request` 문서를 추가합니다. [wiki-desk](skills/wiki-desk/SKILL.md)는 이 문서의 위치와 원문 구간을 찾아 줍니다. 다만 검색 순위나 카드 메타데이터를 승인·정답의 대체물로 쓰지 않습니다.

헌장·스킬·역할별 작성 가이드는 재사용할 수 있도록 Git으로 배포합니다. 실제 과업 문서와 생성된 위키 카드·index·log·receipt·캐시는 각 작업 공간에 로컬로 보존합니다.

## 오래 걸리는 개선은 캠페인으로 나눠 이어 갑니다

대상 프로젝트의 개선은 며칠씩 이어지기도 하므로 과업 기록을 두 계층으로 나눕니다. **1계층**은 `docs/`의 네 문서이며 의도·계획·이력·통합 검증을 담습니다. **2계층**은 [campaigns/](campaigns/README.md)의 캠페인 인스턴스이며 항목(cell)의 상태와 사건을 파일에 기록합니다. 새 세션이나 다른 하네스는 대화 기억이 아니라 이 파일에서 작업을 이어 갑니다.

![1계층 docs의 네 문서가 범위·검사·상한과 수용을 맡고, 2계층 캠페인에서는 cell이 준비와 변경만 밟습니다. 검증 묶음의 gate가 검사를 한 번 돌려 실행·재사용·덮임·거절로 가르고, 마지막 전체 검증이 한 번 돌아 checklist로 이어집니다. progress-monitor가 단계 위임·정체 감시·방향 조정을 맡습니다.](assets/campaign-gate.svg)

검증은 항목마다 반복하지 않습니다. 함께 바뀌고 같은 검사로 확인되는 항목을 **검증 묶음**으로 모은 뒤, 묶음의 변경이 모두 끝나면 gate에서 한 번 실행합니다. 실행한 검사는 명령·기준·환경·입력의 Git 객체 ID를 담은 **영수증**을 남깁니다. gate는 그 영수증으로 다음을 판정합니다.

| gate의 판단 | 조건 | 처리 |
|---|---|---|
| **실행** | 새 입력이거나 입력이 커밋되지 않은 경우 | 검사를 실행하고 영수증을 남깁니다. |
| **재사용** | 같은 입력으로 이미 통과한 경우 | 다시 실행하지 않고 기존 영수증을 가리킵니다. |
| **덮임** | 이 검사를 포함하는 넓은 검사가 같은 입력으로 통과한 경우 | 좁은 검사를 따로 실행하지 않습니다. |
| **거절** | 같은 입력으로 이미 실패한 경우 | 다시 실행하지 않고 입력을 고칩니다. |

건너뛴 검사는 통과로 세지 않고 근거가 된 영수증을 가리킵니다. 묶음 사이의 상호작용은 캠페인을 닫기 전 마지막 전체 검증에서 gate 결과를 재사용하지 않고 한 번 확인합니다.

[progress-monitor](skills/progress-monitor/SKILL.md)는 이 흐름의 운영 규칙과 실행기입니다.

- **단계 위임:** 단계 하나를 새 맥락의 수행자에게 맡기고 주소(캠페인 폴더·항목·단계)만 넘깁니다. 상태와 근거는 파일에 남깁니다.
- **정체 감시:** 종료 훅이 남은 일을 알려 줍니다. 상태 변화 없이 같은 일이 반복되면 한 번 재시도한 뒤 우회합니다. 감시기(`pm.py watch`)를 켠 캠페인은 systemd 타이머가 점검하며 채팅에 브리핑합니다. 멈춘 일은 채팅을 깨우거나 백그라운드 작업자를 띄워 다시 잇습니다. 훅은 추적하지 않는 로컬 설정에만 둡니다.
- **방향 조정:** 수행 중의 항목 추가·취소·묶음 재편을 사건으로 남깁니다. 후보가 둘 이상이면 실제로 실행해 비교합니다. 목표·수용 기준·검사 기준·상한을 바꾸는 결정은 사람에게 넘기고, 그동안 다른 항목을 계속합니다.

실행기는 최종 수용을 판정하지 않습니다. 덮임 관계와 입력 선언의 타당성은 선언한 사람이 책임지고 최종 수용은 1계층 checklist와 과업 책임자가 맡습니다. 새 맥락 검토는 plan에서 지정한 항목에만 적용합니다. 차단 지적이 없으면 그 회차로 닫습니다. 2회차부터는 앞 회차의 차단 지적이 해소됐는지만 확인합니다. 회차 상한(기본 3회)은 채워야 할 목표가 아니라 멈춤 장치입니다. 상한에 닿으면 사람에게 넘깁니다.

## 저장소 안내

| 경로 | 내용 |
|---|---|
| [AGENTS.md](AGENTS.md) | 모든 이너 하네스 공통 진입 지침(Codex·Antigravity CLI가 직접 읽음) |
| [CLAUDE.md](CLAUDE.md) | Claude Code 진입 파일(`@AGENTS.md`) |
| [rules/workflow.md](rules/workflow.md) | 역할·승인 범위·검증·중단과 재개 |
| [rules/docs.md](rules/docs.md) | 의도 → 계획 → 수행 기록 → 검증 문서 연결 |
| [rules/harness.md](rules/harness.md) | 이너 하네스 애그노스틱 정책과 어댑터 표 |
| [skills/](skills/) | 재사용할 수 있는 스킬과 내부 검사(정본) |
| `.agents/skills/`, `.claude/skills/` | Codex·Antigravity CLI의 공유 발견 링크와 Claude Code의 발견 링크 |
| `.claude/settings.json` | Claude Code용 공통 금지선(deny/ask). 자율도는 로컬 설정 |
| `scripts/init_harness.sh`, `scripts/e2e.sh` | 최초 클론 시 3종 하네스(Codex·Claude Code·Antigravity CLI) 로컬 자율(Auto/YOLO) 모드 설정 초기화와 세션 실행기 |
| [assets/](assets/) | README의 SVG 구조도·하네스 어댑터·도구 구성도·이식 흐름·개선 루프·캠페인 gate |
| [docs/](docs/) | 역할별 `doc_gen_guide.md`: 문서의 용도·작성법·예시 |
| [campaigns/](campaigns/) | 오래 걸리는 개선 과업을 항목과 단계로 나누는 규약과 틀 |
| `scripts/check_campaign.py` | 캠페인의 틀과 인스턴스 형식을 읽기 전용으로 검사 |
| [skills/progress-monitor](skills/progress-monitor/SKILL.md) | 캠페인의 운영 규칙과 실행기: 검증 묶음의 gate, 검사 결과의 재사용, 정체 감시, 방향 조정 |
| `envs/` | 스킬이 쓰는 API 키와 Judge 프로필(로컬 전용). 예시만 추적 |
| `skill-activation.yaml`, `scripts/skill_activation.py` | 선택 수단의 활성화 knob(공유 기본값)과 링크 동기화·검사·캠페인별 켜기·끄기. 로컬 값은 `skill-activation.local.yaml` |
| [__llm-wiki/](__llm-wiki/) | 로컬 포인터 위키를 만들 계약·용어집 |
| [codebase-analysis/](codebase-analysis/README.md) | 대상별 분석 범위·결과와 검토 이력을 보관하는 로컬 공간. `README.md`와 `.gitignore`만 추적 |
| [repack_target/](repack_target/README.md) | 로컬 개선 대상, 외부 배포 패키지와 최종 산출물을 준비할 공간. 사용 지침만 추적 |
| [PUBLICATION.md](PUBLICATION.md) | 공개 범위와 공개본 생성 절차 |

## 시작하기

필요한 스킬만 가져오거나 이 저장소를 지휘자 작업 공간으로 사용할 수 있습니다. 헌장과 문서 배치는 적용할 프로젝트의 기존 규칙을 검토한 뒤 채택합니다. 이 저장소를 복사한 사실만으로 대상 프로젝트의 수정·실행 권한이 생기지는 않습니다.

기반 CLI는 Node.js 24 이상과 Python 3를 사용합니다. 외부 워커를 호출하려면 사용할 Claude Code, Codex 또는 Antigravity CLI(`agy`)를 별도로 준비하고 인증해야 합니다. 개별 수단 도구의 추가 의존성은 각 스킬의 설치 지침을 따릅니다.

### 최초 클론 초기화와 3종 하네스 자율(Auto/YOLO) 모드 기동

저장소를 처음 `git clone`한 뒤에는 루트에서 초기화 스크립트를 한 번 실행해 3종 하네스의 로컬 자율 모드 설정 파일(모두 Git 제외)을 생성합니다. 기존 로컬 설정 파일이 있으면 덮어쓰지 않고 보존합니다. 초기화 템플릿으로 되돌릴 때만 `--force`를 붙입니다.

```bash
bash scripts/init_harness.sh
```

생성되는 로컬 파일(5종):
- `.agents/agy-settings.local.json`: Antigravity CLI용 가드레일형 자율(YOLO) 설정 — `agentMode: "accept-edits"`, `toolPermission: "always-proceed"`, 공통 금지선 `permissions.deny`/`ask` (`--settings` 파서 제약에 따라 `"$schema"` 키 미포함)
- `.agents/hooks.json`: Antigravity CLI용 `progress-monitor` 훅(`Stop` 평면 배열 + `PreToolUse` 그룹형 `matcher: "*"` 배열)
- `.claude/settings.local.json`: Claude Code용 로컬 `allow` 기본값과 `Stop`·`PostToolUse`·`PreToolUse` 훅 (`.claude/settings.json`의 금지선 `deny`/`ask`는 유지)
- `.codex/config.toml`: Codex용 `default_permissions = ":danger-full-access"`, `approval_policy = "never"`
- `.codex/hooks.json`: Codex용 `Stop`·`PostToolUse`·`PreToolUse` 훅

초기화 후 신뢰하는 저장소 루트에서 아래 명령으로 각 하네스를 자율 모드로 기동합니다. 뒤에 각 CLI 인자를 덧붙일 수 있습니다.

| 하네스 | 직접 기동 명령 | 실행기 명령 | 세션 동작 |
|---|---|---|---|
| **Antigravity CLI (`agy`)** | `agy --settings .agents/agy-settings.local.json` | `bash scripts/e2e.sh agy` | 가드레일형 자율(YOLO) 모드(`accept-edits` + `always-proceed`)로 편집·명령·도구를 무승인 실행하되, 공통 `deny`/`ask` 금지선(`git push`, 파괴적 Git 명령, 전역 설정 경로 보호)을 적용합니다. |
| **Claude Code** | `claude --permission-mode auto` | `bash scripts/e2e.sh claude` | Auto 모드에서 도구 요청을 분류하며 기존 `deny`/`ask` 금지선을 유지합니다. |
| **Codex** | `codex` (신뢰 프로젝트에서 `.codex/config.toml` 자동 적용) | `bash scripts/e2e.sh codex` | **YOLO 모드로 명령 승인과 샌드박스를 끕니다.** |

> **Antigravity CLI(`agy`) 기동 및 계정 호환 주의**:
> 1. `agy`는 프로젝트 폴더 안의 `settings.json`을 자동 로드하지 않으므로, 전역 설정(`~/.gemini/antigravity-cli/settings.json`)을 바꾸지 않고 로컬 설정을 적용하려면 반드시 **`agy --settings .agents/agy-settings.local.json`**(또는 `bash scripts/e2e.sh agy`)으로 기동합니다. `agy --settings` 파서는 런타임 설정 키만 허용하므로 해당 JSON에 `"$schema"` 키를 넣으면 기동 오류가 발생합니다.
> 2. 공식 문서상 `agentMode: "auto"`(`--mode auto`)는 개인(Personal) Google 계정 전용입니다. Google Workspace(Team Standard/Premium, Workspace PAYG)·Enterprise 계정에서는 `default`(`request-review`)로 자동 폴백됩니다. 모든 계정 유형에서 동일하게 반복 승인을 없애려고 `agentMode: "accept-edits"` + `toolPermission: "always-proceed"` + `permissions.deny`/`ask` 조합을 기본으로 사용합니다(보수적인 샌드박스 제한이 필요하면 로컬 파일에서 `"enableTerminalSandbox": true`, `"toolPermission": "proceed-in-sandbox"`로 변경할 수 있습니다).
> 3. HITL 의사결정 질문(설계 선택 등)은 도구 권한 승인과 별개이므로 대화형 세션에서 정상적으로 사용자에게 물어봅니다.

Codex와 `always-proceed` 모드의 Antigravity CLI는 샌드박스 밖 명령도 자동 실행할 수 있습니다. 격리된 환경에서 신뢰할 수 있는 입력으로만 사용하세요. 새 세션에 기본 적용하는 방법과 한계는 [하네스 권한](rules/harness.md#장시간-실행)을 따릅니다. 이 명령은 캠페인을 시작하거나 워커의 권한을 바꾸지 않습니다.

### Antigravity CLI(`agy`)로 시작하기와 호환성 검증

Antigravity CLI로 로컬 자율 모드 세션을 시작하려면 `bash scripts/init_harness.sh` 실행 뒤 저장소 루트에서 `agy --settings .agents/agy-settings.local.json`(또는 `bash scripts/e2e.sh agy`)을 실행합니다. 계획 검토부터 시작하려면 `agy --mode plan`을 실행한 뒤 `/skills`에서 `wiki-desk` 등 프로젝트 스킬을 확인합니다. `/wiki-desk`처럼 이름을 입력해 스킬을 호출할 수 있으며, 비대화형 실행에는 `agy -p '<요청>' --output-format stream-json`(본작업 자동 실행 시 `--settings <파일>` 또는 `--dangerously-skip-permissions` 병행 가능)을 사용합니다. 실행 모드와 도구 권한은 해당 작업의 승인 범위에 맞춰 지정합니다. [Antigravity 스킬](https://antigravity.google/docs/skills/) · [Headless 모드](https://antigravity.google/docs/cli/headless/) · [CLI 레퍼런스](https://antigravity.google/docs/cli/reference)

Antigravity CLI `1.5.15`(Linux)에서 이 저장소를 오케스트레이터 작업 공간으로 열어 아래 항목의 실동작을 검증했습니다.

| 검증 영역 | 확인한 동작 |
|---|---|
| 진입 지침·헌장 | 새 세션에서 `AGENTS.md` 자동 주입과 세 헌장(`rules/*.md`) 직접 읽기 |
| 활성/비활성 스킬 접근 | `.agents/skills/` 심볼릭 링크 기준 활성 스킬만 `/skills`와 `/<skill>`에 노출되고, 비활성 선택 스킬은 미확장 |
| 선택 스킬 활성화·실사용·복원 | `skill_activation.py enable --apply`와 로컬 `.agents/mcp_config.json` 병합 후 새 세션에서 `skillevaluator` CLI 실행 및 `deepeval` MCP 도구(`deepeval_status`·`deepeval_validate`·`deepeval_evaluate`) 실호출, `disable --apply` 시 MCP 잔류 탐지와 제거 후 비활성 상태 복원 |
| 외부 워커 통신 | `worker-agent-control` 확장과 `task_executor.mjs`를 통한 실제 Codex CLI 워커의 질문(`input_required`)·동일 세션 답변 재개·`PASS` receipt 반환 |

현재 Antigravity CLI 연동 범위는 이너 하네스(오케스트레이터), `worker-agent-control`의 워커 provider, `progress-monitor`의 로컬 훅(`.agents/hooks.json`: `Stop` 및 `PreToolUse` 선택 스킬·MCP·세션 펜싱 격리)입니다. agy 워커는 연결 확인에서 세션 전용 deny 규칙과 사후 Git 비교로, 본작업에서 세션 설정과 실행기의 선택 쓰기 경계(`write_boundary`)로 제한합니다. 이 제한은 OS 격리가 아닙니다. 컨테이너 등 일부 환경에서는 워커 OS read-only 샌드박스 제약이 적용될 수 있습니다.

### 워커 연결·위키·도구 준비

먼저 대상 프로젝트의 기존 규칙을 확인하고 목표·허용 수정 범위·완료 기준부터 정합니다.

> “이 대상의 현재 동작을 보존하면서 오류 처리를 개선해 줘. 대상 경로와 완료 기준을 확인하고, 오케스트레이터와 워커의 역할 및 사용할 도구를 계획해 줘.”

워커를 연결할 때 로컬 설정이 없으면 예시 파일을 복사하고 기존 설정이 있으면 필요한 항목을 검토해 갱신합니다. 작업 경로·실행 CLI·진입 지침은 실제 대상에 맞춥니다. 실제 경로가 담긴 설정은 로컬에만 보관합니다.

```bash
cp skills/worker-agent-control/config.example.json skills/worker-agent-control/config.json
```

대상과 호출 권한을 정한 뒤 연결을 확인합니다. 연결 명령·필수 인자·권한·결과 확인은 [worker-agent-control](skills/worker-agent-control/SKILL.md)의 지침을 따릅니다. 읽기 전용 discovery도 실제 CLI를 호출합니다. 연결 성공과 본작업 완료를 구분합니다. 개선 실험 계약은 [harness2](skills/harness2/SKILL.md)에서 확인합니다.

새 clone에서는 [문서발행규칙의 최초 위키 초기화](rules/docs.md#wiki-desk-입고)를 한 번 수행합니다. 이후 생성 문서를 입고·검사하고 스킬 자체검사를 실행할 수 있습니다. 외부 프로젝트는 실행하지 않습니다.

```bash
node skills/wiki-desk/src/cli.ts sync
node skills/wiki-desk/src/cli.ts sync --apply
node skills/wiki-desk/src/cli.ts check
```

선택한 도구는 각 스킬의 실행 계약을 확인합니다. 예를 들어 Harness²의 로컬 자체검사는 다음과 같습니다. 실제 대상의 개선 평가는 과업의 완료 기준으로 별도 수행합니다.

```bash
node --test skills/harness2/tests/experiment.test.mjs
```

캠페인의 틀과 실행기는 다음 명령으로 확인합니다. Codex·Claude Code·Antigravity CLI의 캠페인 종료 훅은 하네스별 로컬 설정을 사용합니다. [훅 설치 안내](skills/progress-monitor/references/hooks.md)

```bash
python3 scripts/check_campaign.py
python3 -B -m unittest discover -s skills/progress-monitor/tests
```

선택 평가 도구는 켠 뒤에 준비합니다. 예를 들어 `deepeval-pack`은 다음과 같이 준비합니다. MCP 등록은 [로컬 설치](skills/deepeval-pack/references/installation.md)를 따릅니다. provider와 model은 각 작업 공간에서 직접 정하며 스킬이 기본값을 채우지 않습니다.

```bash
python3 scripts/skill_activation.py enable deepeval-pack --apply
(cd skills/deepeval-pack && uv sync --frozen)
cp -n envs/.env.example envs/.env                         # 사용할 키만 채웁니다
cp -n envs/profile.example.yaml envs/opus_profile.yaml    # model·settings를 고칩니다
cp -n skills/deepeval-pack/config.example.yaml skills/deepeval-pack/config.yaml   # provider, judge_profile을 채웁니다
skills/deepeval-pack/.venv/bin/python -B skills/deepeval-pack/scripts/run.py check
```

`skillevaluator`는 `enable skillevaluator --apply`로 켠 뒤 SkillEvaluator CLI를 스킬 폴더의 `.venv`에 설치하고(`enable`이 설치 명령을 출력합니다) `python3 -B skills/skillevaluator/scripts/run.py check`로 준비 상태를 확인합니다. 실행은 `run.py exec -- <CLI 인자>`로 하고 키 없이 돌릴 수 있는 Tier 1부터 시작합니다.

`rust-repack`과 `ts-repack`의 준비는 [두 스킬의 장](#준비하고-요청하기)에 있습니다.

## 문서 작성과 배포 경계

기본 과업은 `interview → plan → devlog → checklist`로 연결하고 필요할 때 `request` 문서를 추가합니다. 각 폴더의 가이드에서 역할별 필수 내용을 확인합니다. 공통 명명·frontmatter·연결·입고 규칙은 [문서발행규칙](rules/docs.md)을 따릅니다.

대상 프로젝트를 개선하는 과업은 오래 걸리므로 [campaigns/](campaigns/README.md)에서 항목(cell)과 단계(phase)로 나눠 수행합니다. 네 문서에는 큰 범주만 적고 항목별 상태와 사건은 캠페인 인스턴스에 둡니다. 검증은 항목마다 돌리지 않고 검증 묶음의 gate에서 한 번 실행합니다. 그 운영 규칙과 실행기는 [progress-monitor 스킬](skills/progress-monitor/SKILL.md)에 있습니다. 형식은 다음 명령으로 검사합니다.

```bash
python3 scripts/check_campaign.py
```

`docs/*/doc_gen_guide.md`와 `campaigns/README.md`·`campaigns/_template/`만 Git으로 배포합니다. 같은 폴더에 생성하는 실제 과업 문서, 캠페인 인스턴스, 위키 카드·index·log·receipt·캐시는 추적하지 않습니다. 생성 문서의 작성·검증·입고와 기존 과업의 재개 의무는 유지합니다. 기존 로컬 이력은 추적 해제 뒤에도 그대로 남습니다. 이 설정만으로 과거 Git 커밋이 지워지지는 않습니다.

기본 라이선스는 [MIT](LICENSE)입니다. 외부에서 가져온 자산의 원래 라이선스와 출처는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 및 각 스킬 디렉터리에 보존합니다.
