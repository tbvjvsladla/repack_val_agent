# 하네스규칙

## 아우터 하네스와 이너 하네스

val_agent가 배포하는 것은 **아우터 하네스**다. 사람이 설계한 헌장(`rules/`), 스킬(`skills/`), 과업 문서 체계(`docs/`), 위키 계약이 여기에 속한다. 그 위에서 파일을 읽고 명령을 실행하는 **이너 하네스**(Codex CLI, Claude Code 등 Agentic CLI)는 교체할 수 있는 실행 도구다. 이너 하네스가 바뀌어도 규칙, 승인, 과업 상태, 작업 이력은 그대로 유지된다.

정본은 하네스 중립 경로에만 둔다. 하네스별 경로에는 진입 파일, 발견용 링크, 하네스 고유 설정만 둔다. 정본 내용을 하네스별로 복제하지 않는다.

| 이음매 | 정본 | Codex 어댑터 | Claude Code 어댑터 | Antigravity CLI 어댑터 |
|---|---|---|---|---|
| 진입 지침 | `AGENTS.md` | `AGENTS.md` 자동 발견 | `CLAUDE.md` = `@AGENTS.md` | `AGENTS.md` 자동 발견 |
| 헌장 | `rules/*.md` | AGENTS.md의 지시에 따라 읽는다 | 같음 | 같음 |
| 스킬 | `skills/<name>/` | 기반 5종은 `.agents/skills/<name>` 심볼릭 링크(추적). 선택 7종(`skill-activation.yaml`)은 링크 없이 캠페인 `activation.json` 매니페스트로 온디맨드 로드 | 기반 5종은 `.claude/skills/<name>` 심볼릭 링크(추적). 선택 7종은 링크 없이 `activation.json` 매니페스트로 온디맨드 로드 | Codex와 기반 5종 `.agents/skills/<name>` 심볼릭 링크 공유. 선택 7종은 링크 없이 매니페스트로 온디맨드 로드 |
| 스킬 호출 | SKILL.md의 `name`·`description` | 기반: `$name`, `/skills`, 자동 선택. 선택: 허용된 정본 `skills/<name>/SKILL.md` 직접 읽기 | 기반: `/name`, 자동 선택. 선택: 허용된 정본 `skills/<name>/SKILL.md` 직접 읽기 | 기반: `/name`, `/skills`, 자동 선택. 선택: 허용된 정본 `skills/<name>/SKILL.md` 직접 읽기 |
| 하네스 고유 메타데이터 | 없음 | `skills/<name>/agents/openai.yaml` | 없음 | 없음 |
| 권한·자율도 | 공통 금지선(아래) | `.codex/config.toml`(로컬, Git 제외), 사용자 설정 | `.claude/settings.json`(금지선만 추적), `.claude/settings.local.json`(로컬 allow 목록), 자율 모드는 사용자 설정이나 실행 플래그 | `.agents/agy-settings.local.json`(로컬, Git 제외. 옵션 없는 `agy`에는 `agy-gate` 훅이, `--settings` 기동에는 agy가 금지선·자율도를 적용), `~/.gemini/antigravity-cli/settings.json`(사용자 설정), `--mode` |
| 로컬 훅 | `scripts/init_harness.sh` 및 스킬 참조 문서 | `.codex/hooks.json`(로컬, Git 제외: `Stop`, `PostToolUse`, `PreToolUse`) | `.claude/settings.local.json`(로컬, Git 제외: `Stop`, `PostToolUse`, `PreToolUse`) | `.agents/hooks.json`(로컬, Git 제외: `Stop` 평면 배열, `PreToolUse` 그룹형 `matcher: "*"` 배열. `progress-monitor`와 `agy-gate` 두 묶음) |
| 서브에이전트 | 스킬은 "호스트의 서브에이전트 기능"이라는 의도만 적는다 | 내장 서브에이전트, `.codex/agents/*.toml` | Agent 도구, `.claude/agents/*.md` | 내장 서브에이전트, `.agents/agents/*.md` |
| headless 진입 | 이너 하네스의 자체 실행 문법 | `codex exec --json` | `claude -p --output-format json\|stream-json` | `agy -p --output-format json\|stream-json` |

스킬과 헌장에는 "서브에이전트에 맡긴다", "명령을 워커 루트에서 실행한다"처럼 의도만 적는다. 특정 하네스의 도구 이름이 필요하면 지원하는 하네스의 예시를 함께 적는다. 워커 호출 문법은 해당 스킬의 provider 구현과 참조 문서에 둔다. 새 하네스를 붙일 때는 이 표에 어댑터를 추가한다. 스킬 본문은 공통 정본에 둔다.

## 역할은 호출 형태로 정한다

- 사용자가 띄운 대화 세션에서 동작하면 val_agent는 **오케스트레이터**다. Codex, Claude Code, Antigravity CLI에서 이 역할을 맡을 수 있다.
- 다른 에이전트가 headless로 val_agent를 호출하면 val_agent는 그 호출자의 **워커**다. 이때는 호출자의 요청과 승인 범위를 따른다. 산출물은 과업 문서와 실행 근거로 회수할 수 있어야 한다. 워커 모드의 구체적인 receipt 계약은 실제 호출자가 생길 때 정한다.
- 오케스트레이터 하네스와 그가 부리는 워커 CLI는 서로 독립이다. worker-agent-control의 워커 provider는 Claude Code, Codex, Antigravity CLI다.

## 실행자 기록과 대체 금지

- 모든 실행에는 실제 실행자(하네스, 모델, native 세션)를 기록한다. 요청된 실행자가 명시돼 있었다면 그것도 함께 기록한다.
- 사용자가 명시하지 않을 때 모든 이너 하네스와 워커 호출은 기본 추론 강도(`reasoning_effort`)를 `medium`으로 둔다. 기본 모델은 Claude Code에서 `sonnet`, Codex CLI에서 `gpt-6.1-terra`(약칭 `terra`), Antigravity CLI에서 `gemini-4-neon-medium`(약칭 `neon`)을 쓴다.
- 명시된 실행자를 다른 하네스나 모델로 조용히 대체하지 않는다. 승인을 받아 대체했더라도 그 성공을 원래 요청한 실행자의 성공으로 집계하지 않는다.
- 프로세스 exit 0이나 에이전트의 완료 선언은 업무 완료의 증거가 아니다. 검증과 수용은 [작업수행규칙](workflow.md)을 따른다.

## 하네스 전환과 인계

- 하네스를 전환해도 과업을 초기화하지 않는다. 기존 승인, 과업 문서, 진행 상태를 그대로 이어받는다. 하네스 전환은 새 루프를 여는 사유가 아니다. 새 루프는 [작업수행규칙](workflow.md)에 따라 사용자의 요청이나 승인으로만 연다.
- native 세션 ID는 하네스 사이에서 재사용하지 않는다. 인계는 과업 문서(interview·plan·devlog·checklist)와 원시 근거 경로로 한다. 2계층 과업은 캠페인 인스턴스도 함께 넘긴다. 이어받은 하네스는 devlog에 자기 실행자 정보와 재개 지점을 남긴다.
- **2계층 캠페인 1세션 1캠페인 및 명시적 인계**: 모든 활성 캠페인의 세션 소유권은 `campaigns/_sessions.json`에 1:1 양방향 불변식으로 기록한다. 자동·묵시 교차 하네스 인계와 기존 바인딩의 무검증 덮어쓰기는 전면 금지한다. 다른 세션이나 다른 하네스로 캠페인 소유권을 넘기려면 반드시 사용자 승인 근거(`--ref`)를 붙여 `pm.py session handover --instance <id> --harness <새 하네스> --session <새 id> --ref <근거>`를 호출한다.
  - **경로 A (기존 세션 종료·비활성 확인)**: 기존 세션 프로세스·실행 중 gate·백그라운드 감시 작업자·등록된 대기가 모두 비활성임을 확인한 뒤 `fencing_token`을 1 올려 소유권을 이관한다.
  - **경로 B (기존 세션 활성 공존 중 명시 이관)**: `session handover request`로 대기 상태를 남기고 기존 세션의 훅·감시 채널에 즉시 중단·양보 통지를 전달한다. 기존 세션이 `session yield`로 양보를 확정하고 진행 중 작업이 멈춘 뒤 `session handover complete`가 `fencing_token`을 올려 이관한다. 이관 뒤 구 세션의 쓰기 명령과 도구 호출은 `session-fenced`로 즉시 차단된다.
- 오케스트레이터에서 한도, 인증 만료, 미도달 같은 실행자 측 실패가 나면 멈춘 지점과 부분 산출물을 보존하고 사용자에게 보고한다. 다른 하네스로의 전환은 사용자가 확인한 뒤에만 한다. 워커 쪽의 자동 회전은 해당 워커 프로젝트의 계약을 따른다.
- 서로 다른 대상 저장소(`target.root` 또는 `target.projects`/`owns`)를 다루는 캠페인은 메인 워크스페이스에서 3종 하네스 세션별로 동시에 병렬 수행할 수 있다. 같은 대상 저장소에는 두 활성 캠페인이 동시에 쓸 수 없다(`target-already-active`). 같은 작업 트리에 동시 작업이 필요하면 분리된 워크트리나 범위를 과업 plan에 정한다.

## 권한

자율도(승인 모드, allow 목록, 샌드박스 수준)는 머신과 하네스별 설정이며 저장소의 정본이 아니다. 하네스마다 설정 문법과 세분도가 다르므로 동등성을 주장하지 않는다. 에이전트가 모든 항목을 조정할 수는 없으며, 사용자가 추가로 조정하는 것을 전제로 한다.

하네스와 관계없이 다음 행동에는 사용자 승인이 필요하다. 각 하네스 설정에서 가능한 범위로 막거나 확인을 요구하되, 설정이 없다는 사실을 허가로 해석하지 않는다.

- 원격 발행: `git push`와 공개 저장소 반영.
- 이력 파괴: force push, `git reset --hard`, `git clean -f`, 이력 재작성, 브랜치 삭제.
- 작업 공간 밖 쓰기: 워커 저장소, 사용자 전역 설정(`~/.codex`, `~/.claude`), 인증 정보.

Claude Code는 `.claude/settings.json`과 `.claude/settings.local.json`에 적힌 `bypassPermissions`·`auto` 모드를 무시한다. 이 모드는 사용자 설정(`~/.claude/settings.json`)이나 실행 플래그(`--permission-mode`)로만 켤 수 있다. 따라서 추적하는 `.claude/settings.json`에는 위 금지선의 deny/ask 규칙만 둔다. 로컬 allow 목록은 `.claude/settings.local.json`에, 자율 모드는 사용자 설정이나 실행 플래그에 둔다. Codex의 프로젝트 `.codex/config.toml`은 trusted 프로젝트에서만 적용되며, 이 저장소에서는 로컬 파일로 둔다.

Antigravity CLI 세션에서 권한을 확인하며 시작하려면 `agy --mode plan`으로 열고, 구현은 승인 범위에 맞는 모드에서 이어 간다. 표준 워크스페이스 MCP 설정은 `.agents/mcp_config.json`에 두며 Git에서 제외한다. 위 승인 요구는 native 모드와 무관하게 적용한다. [Antigravity 권한](https://antigravity.google/docs/cli-permissions) · [Antigravity 설정](https://antigravity.google/docs/cli-settings)

### 장시간 실행

최초 클론 뒤 3종 하네스의 로컬 자율(Auto/YOLO) 모드 설정과 `progress-monitor` 로컬 훅(`Stop`·`PostToolUse`·`PreToolUse`)을 준비할 때는 저장소 루트에서 [초기화 스크립트](../scripts/init_harness.sh)를 한 번 실행한다. 이 스크립트는 Git에서 제외된 다섯 로컬 파일(`.codex/config.toml`, `.codex/hooks.json`, `.claude/settings.local.json`, `.agents/agy-settings.local.json`, `.agents/hooks.json`)만 생성하며, 기존 파일은 `--force` 없이는 덮어쓰지 않는다. 저장소 루트의 [실행기](../scripts/e2e.sh)는 선택한 세션에만 시작 옵션을 전달한다. 승인된 범위 안의 작업은 이어 간다. 범위 변경, 파괴적 작업, 승인되지 않은 외부 발행에는 공통 권한 규칙이 적용된다. 별도 워커의 권한, 최초 인증·신뢰, 훅 승인과 조직 정책은 유지된다.

- [Claude Code](https://code.claude.com/docs/en/permission-modes)는 `--permission-mode auto`를 사용한다. `.claude/settings.local.json`에 로컬 allow 기본값을 두고, 추적 중인 `.claude/settings.json`의 deny·ask는 유지한다. 지원 모델과 조직 정책에 따라 자동 판정이 제한될 수 있다.
- [Antigravity CLI](https://antigravity.google/docs/cli/reference)는 로컬 `.agents/agy-settings.local.json`(`agentMode: "accept-edits"`, `toolPermission: "always-proceed"`, 그리고 위 공통 금지선에 대응하는 `permissions.deny`·`permissions.ask`; `--settings` 파서가 알 수 없는 최상위 키를 거부하므로 `"$schema"`는 넣지 않는다)을 둔다. agy는 이 파일을 `--settings`로 줄 때만 읽는다. 옵션 없이 켠 `agy`에는 `agy-gate` 훅([scripts/agy_gate.py](../scripts/agy_gate.py))이 같은 파일을 적용한다. `deny`에 걸리면 거부하고, `ask`에 걸리면 auto 모드에서도 묻게 하고(`force_ask`), 나머지는 승인한다. 파일이 없거나 해석할 수 없으면 승인하지 않는다. 명령 `deny`·`ask`는 `.claude/settings.json`과 같게 유지하며 `scripts/test_agy_gate.py`가 두 목록을 대조한다. 훅의 승인은 agy 자체의 `deny`·`ask` 규칙과 plan 모드를 덮지 못한다. agy가 auto 모드로 켜지는 환경에서는 agy의 위험 판정이 따로 물을 수 있으며, 이때는 `bash scripts/e2e.sh agy`로 켠다. 공식 문서상 `agentMode: "auto"`(`--mode auto`)는 개인(Personal) Google 계정 전용이라 Google Workspace(Team)·Enterprise 계정에서는 `default`(`request-review`)로 자동 폴백되므로, 계정 유형과 무관하게 동작하는 가드레일형 자율(YOLO) 조합을 기본으로 둔다. 실행기 `bash scripts/e2e.sh agy`는 이 파일이 있으면 `--settings .agents/agy-settings.local.json`을, 없으면 `--mode accept-edits`를 전달한다. 샌드박스 내부 명령만 자동 승인하려면 로컬 파일에서 `enableTerminalSandbox: true`, `toolPermission: "proceed-in-sandbox"`로 바꾸면 된다. 전역 설정(`~/.gemini/antigravity-cli/settings.json`)은 덮어쓰지 않는다.
- [Codex](https://developers.openai.com/codex/config-reference)는 실행기에서 `--dangerously-bypass-approvals-and-sandbox`를 사용한다. 외부 격리 환경에서만 사용한다. 신뢰한 프로젝트의 일반 `codex` 기동에도 같은 권한을 기본 적용하려면 Git에서 제외된 `.codex/config.toml`의 최상위에 다음 두 키를 둔다(`scripts/init_harness.sh`가 생성). 기존 `sandbox_mode` 또는 `sandbox_workspace_write`와 혼용하지 않는다.

```toml
default_permissions = ":danger-full-access"
approval_policy = "never"
```

이 로컬 설정은 캠페인 밖에서도 해당 프로젝트 설정을 읽는 새 Codex 세션에 적용된다. 되돌릴 때는 추가한 두 키를 제거하고 기본 CLI로 새 세션을 연다. 설정을 바꿔도 이미 실행 중인 세션은 기존 정책을 따른다. `bash scripts/test_init_harness.sh`와 `bash scripts/test_e2e.sh`로 모델 호출 없이 초기화와 인자 전달을 검사한다.

### 외부 LLM과 선택 수단

스킬이 외부 LLM을 부를 때 쓰는 API 키와 Judge 프로필은 프로젝트 루트의 `envs/`에 둔다. 키는 `envs/.env`에, 프로필은 `envs/<name>_profile.yaml`(model과 생성 설정, 키 없음)에 둔다. `envs/`에서는 예시(`envs/.env.example`, `envs/profile.example.yaml`)만 추적하고, 실제 키·프로필 파일은 Git·공개본에 넣지 않는다. 이미 설정된 프로세스 환경변수가 파일보다 먼저다. 키 값을 문서·로그·설정·응답에 옮겨 적지 않는다.

이런 스킬은 자기 `config.yaml`에 `provider`와 `judge_profile`(envs 안의 파일 이름) 두 knob을 두고, 스킬 안의 어댑터가 공용 프로필을 자기 런타임의 설정으로 바꾼다. 런타임이 받지 못하는 프로필 항목은 적용하지 않았다고 보고하며, 조용히 버리거나 다른 값으로 대체하지 않는다. 스킬은 프로젝트 루트를 자기 설치 위치로 정해 `envs/`를 찾고, 다른 위치는 명시 인자로 받는다. 키·프로필을 새로 만들거나 바꾸는 것은 사용자가 한다.

선택 가능한 수단 스킬(Level 3 비노출)은 공유 등록부 `skill-activation.yaml`(추적·공개)에 올린다. 기반 도구와 개선 방향 도구 5종은 knob에 오르지 않고 `.agents/skills/`·`.claude/skills/`의 상대 심볼릭 링크를 Git으로 추적한다. 반면 **선택 수단 7종(`code-review`·`rust-repack`·`pr-review-toolkit`·`anti-code-slop`·`deepeval-pack`·`skillevaluator`·`ts-repack`)은 `.agents/skills/`·`.claude/skills/`에 전역 심볼릭 링크를 절대 두지 않으며**, 잔존 링크가 있으면 `python3 scripts/skill_activation.py sync --apply`로 제거하고 `check_harness_adapters.py`·`skill_activation.py check`가 실패로 잡는다.

- **캠페인별 정본 매니페스트와 동일 세션 즉시 활성화**: 각 캠페인은 `pm.py open --skills <a,b|none>`로 자기 허용 선택 스킬을 `campaigns/<id>/activation.json`(`mode: "manifest"`, 정본 `skills/<name>/SKILL.md` 경로·설명·`mcp_server`)에 기록한다. 전역 링크를 건드리지 않으므로 서로 다른 병렬 캠페인이 각기 다른 선택 스킬 조합을 동시에 열 수 있고, `open --harness ...` 또는 `session bind` 직후 같은 세션의 다음 도구 호출부터 **세션 재시작 없이** 허용된 스킬 정본을 바로 읽고 실행할 수 있다. `pause`·`resume`·`close`는 해당 인스턴스의 `activation.json` 상태만 전이한다.
- **Level 2 MCP 런타임 격리**: MCP 서버 등록은 사용자·프로젝트 설정이므로 스크립트가 직접 쓰지 않고 `enable`/`campaign-open`이 등록 명령만 출력한다. `skill_activation.py check`는 `ACTIVE`에 속한 열린 캠페인 중 어느 하나라도 해당 스킬을 선택했거나 로컬 `skill-activation.local.yaml`의 `mcp_allow`에 수동 허용된 경우 등록을 통과시키고, 어느 곳에서도 허용되지 않은 등록이 남아 있으면 제거 명령과 함께 실패한다. 세션별 실행 차단(`PreToolUse`)은 `pm.py pre-tool-hook --harness claude|codex|agy`가 담당해, 현재 세션의 바인딩 캠페인이 허용하지 않은 선택 스킬 파일·`Skill` 호출과 해당 MCP 서버(Claude Code·Codex의 `mcp__<server>__*`·`<server>:*`, Antigravity CLI의 `mcp_tool`·`call_mcp_tool` `ServerName`)를 런타임에서 거부한다.
- **3종 하네스 서브에이전트의 선택 스킬 상속 모델**:
  1. **Claude Code**: 서브에이전트 훅 페이로드가 부모 `session_id`를 공유하므로 부모 캠페인의 허용 집합을 자동 상속한다.
  2. **Codex CLI**: 서브에이전트 rollout의 `session_meta.parent_thread_id`로 부모 세션을 추적해 부모 캠페인의 허용 집합을 자동 상속한다.
  3. **Antigravity CLI (`agy`)**: 서브에이전트가 별도 `conversationId`를 가지므로, headless 백그라운드 작업자는 `PM_WORKER=1`과 `PM_INSTANCE=<camp-id>`로 해당 캠페인의 허용 집합을 사용하고, 대화형 서브에이전트(단계 수행자·독립 검토자)는 부모가 `pm.py session bind-delegate --instance <id> --harness agy --session <child_conversation_id>`로 1:1 위임 등록하거나 정본 `SKILL.md`·적용 참조 원문을 인계 지시문에 인라인 전달한다. 전역·와일드카드 위임은 금지한다.

과업에 적용하는 정본의 위치는 메인이 위임할 때 함께 전달한다. 다른 저장소의 워커와 새 검토 맥락에도 같은 적용 범위를 넘긴다. 수신자가 경로를 읽을 수 있는 실행 환경인지 확인한다. 경로를 공유하지 않으면 승인된 작업 요청에 `SKILL.md`와 적용되는 참조 구간의 원문을 출처와 함께 넣는다. 적용되는 일을 다시 위임할 때도 해당 원문과 출처가 다음 수행자에게 닿게 한다. 수행자와 검토자는 착수 전에 받은 원문과 참조를 읽고, 접근할 수 없는 자료나 실행 도구가 있으면 영향 범위와 함께 보고한다. 적용 여부와 실제 근거의 기록 방식은 작업수행규칙과 캠페인 계약을 따른다.

로컬 훅(`Stop`, `PostToolUse`, `PreToolUse`)은 하네스별 로컬 설정 파일에 둔다. Antigravity CLI `.agents/hooks.json`은 `Stop`을 평면 배열로, `PreToolUse`를 `matcher: "*"` 그룹형 배열로 등록한다. 두 묶음의 판정이 다르면 `deny`가 이긴다. 추적하는 설정에는 훅을 두지 않는다. 저장소를 받은 사람의 세션이 뜻하지 않게 막히지 않게 하기 위해서다.

### 대상 프로젝트 개정·전파·원격 발행

이 절은 3종 이너 하네스(Codex, Claude Code, Antigravity CLI) 공통 정본이며 특정 하네스에만 적용하지 않는다. `val_agent`에서 프로젝트 개정 작업을 수행할 때 대상은 다음 둘로 구분한다.

1. **`repack_target/<project>` 대상 프로젝트**: 저장소 내부의 로컬 대상 프로젝트다. 해당 폴더에서 개정·검증을 마치고 그 저장소를 커밋·푸시하는 것이 1차 최종 목표다.
2. **외부 대상 프로젝트**: 워커 에이전트가 연결되어 있고 사용자가 명시적으로 언급한 프로젝트다. 이때 `worker-agent-control` 스킬을 함께 기동해 실제 대상 CLI의 연결·지침·권한·산출물을 확인한다.

개정이 완료된 대상 프로젝트의 기능을 이미 설치해 사용 중인 에이전트 작업 공간이 있으면, 사용자가 지정한 배포 대상들에게 개정판을 전파(배포)하고 각 작업 공간에서 설치·동작을 검증한다. 작업 공간 밖 쓰기에는 사용자의 명시 승인이 필요하다.

배포 대상에 `val_agent` 자신이 포함되는 경우 — 즉 (1)·(2) 대상 프로젝트가 `val_agent`의 로컬 스킬(`skills/<name>/`)로 이미 설치되어 있거나 설치할 예정인 경우 — 이는 `val_agent`의 **하네스 개정 작업**에 속한다. 이 경우 반드시 다음 순서를 따른다.

1. (1)·(2) 대상 프로젝트 저장소 개정·검증 및 커밋·푸시.
2. 사용자가 지정한 외부 설치 에이전트 작업 공간 전파 및 검증.
3. `val_agent` 로컬 스킬(`skills/<name>/`)·계약 반영, 어댑터·회귀 검증 및 `val_agent` 저장소 커밋·푸시.

원격 발행(`git push`)은 위 공통 금지선에 따라 사용자 승인 하에 수행한다. HTTPS 원격 푸시에는 프로세스 환경변수 또는 `envs/.env`의 `SKILL_PAT_TOKEN`을 사용하는 것을 기본 원칙으로 하며, 토큰 값은 문서·로그·설정·원격 URL·응답에 절대 노출하지 않는다. 커밋·푸시는 비대화형 인증 대기와 실수를 막기 위해 결정론적 스크립트 `scripts/git_publish.py`를 사용한다(`check`로 원격·브랜치·PAT 존재 확인 → `push` dry-run 계획 확인 → `push --apply` 실행; force push와 detached HEAD 푸시는 거부한다).

## 검사

`python3 scripts/check_harness_adapters.py`는 진입 파일과 스킬 링크의 연결, 하네스 고정 문구, 옛 정본 경로의 잔존을 검사한다. 정적 검사 통과는 각 하네스가 실제로 인식한다는 증거가 아니다. 실제 인식은 하네스별 새 세션에서 따로 확인하고 기록한다.

`python3 scripts/check_campaign.py`는 캠페인의 틀과 인스턴스가 형식을 지키는지 읽기 전용으로 검사한다. 이 검사는 선언한 검사 명령을 실행하지 않으며, 통과가 항목의 결과가 옳다는 증거는 아니다. 선언한 검사를 실행하고 그 결과를 기록하는 것은 progress-monitor 스킬의 실행기다.
