---
name: worker-agent-control
description: "이 스킬을 설치한 지휘 프로젝트의 오케스트레이터가 연결된 워커 프로젝트에게 작업·질의·검토를 위임하거나 응답을 중계할 때 사용한다. 기본 워커는 Claude Code이며 사용자가 Codex를 워커로 명시하면 Codex CLI를 호출한다. 사용자가 Antigravity CLI를 워커로 명시하면 agy를 호출한다. 사용자가 Hermes Agent를 워커로 명시하면 hermes를 호출한다. 여러 워커는 workspace·실행기·진입 지침을 프로필로 구분하며, 실제 대상 CLI의 연결·지침·권한·산출물을 확인한다. 지휘 프로젝트 자체의 단순 파일 조회에는 사용하지 않는다."
license: MIT
metadata:
  version: "2.2.0"
  host: "harness-neutral project-local"
  runtime: "Node.js 24+ (native .ts, zero dependencies) + Python 3.10+ legacy wrappers"
---

# 워커 에이전트 제어

이 스킬을 읽는 **지휘 프로젝트(이 스킬을 설치한 프로젝트)의 현재 이너 하네스가 지휘자**다. 지휘자 하네스와 워커 CLI는 서로 독립이며 같은 종류여도 된다. 실제 워커 CLI는 **기본 Claude Code**, 사용자가 워커로 Codex를 요청하면 **Codex CLI**, Antigravity CLI를 요청하면 **agy**, Hermes Agent를 요청하면 **hermes**다. 지휘자는 Claude Code·Codex CLI·Antigravity CLI 3종이며, Hermes Agent는 워커로만 지원한다. “너가 지휘해”처럼 지휘자를 가리키는 말은 워커 선택 변경이 아니다. 선택이 충돌할 때만 확인한다. 실패했다고 다른 CLI나 지휘자 직접 실행으로 조용히 대체하지 않는다.

대상 설정은 로컬 `config.json` 또는 `--config <파일>`에서 읽는다. 로컬 설정이 없으면 [config.example.json](config.example.json)을 읽으며, 경로를 지정하기 전까지 연결 확인을 거부한다. 명시한 `--config`가 없으면 예시로 대체하지 않고 거부한다. 실제 경로가 든 `config.json`은 Git과 배포·공유하는 사본에서 제외한다. 예시의 `_hermes_worker_example`은 실행기가 읽지 않는 hermes 워커 프로필의 모양이다. 쓰려면 `workers` 객체 안으로 옮긴다.

- **여러 워커:** `workers` 객체에 이름별 `workspace`·`default_provider`·`context_files`를 두고(공통 예산은 최상위에, 프로필 값이 우선) `--worker <이름>`으로 명시 선택한다. 첫 워커를 자동 선택하지 않는다. 미등록 이름, 프로필의 provider·workspace와 다른 `--provider`·`--workspace`는 native 실행 전에 거부한다. `default_provider`·`--provider` 값은 `claude`·`codex`·`agy`·`hermes`다. hermes 프로필에는 `hermes_profile`(Hermes 프로필 이름, 기본 `default`, 형식 `^[a-z0-9][a-z0-9_-]*$`)과 `hermes_discovery_max_turns`(연결 확인의 `--max-turns`, 기본 4)를 둘 수 있다. 두 키를 다른 provider의 설정에 두면 `CONFIG_HERMES_KEY_FOR_NON_HERMES`로 거부한다. 사용자가 정한 워커별 CLI를 지키며 다른 실행기로 조용히 대체하지 않는다.
- **단일 대상:** 최상위 `workspace`·`default_provider`·`context_files`를 쓰고, 경로는 `--workspace`, 실행기는 `--provider`로 바꿀 수 있다. 대상의 진입 파일 구성이 예시와 다르면 `context_files`에 실제 파일을 지정한다.

```json
{"discovery_timeout_seconds": 300, "claude_discovery_max_turns": 24,
 "workers": {"builder": {"workspace": "/path/to/builder_project", "default_provider": "claude", "context_files": ["CLAUDE.md"]},
             "reporter": {"workspace": "/path/to/reporter_project", "default_provider": "codex", "context_files": ["AGENTS.md"]},
             "assistant": {"workspace": "/path/to/assistant_project", "default_provider": "hermes", "hermes_profile": "default", "context_files": ["AGENTS.md"]}}}
```

워커 브랜치는 현재 체크아웃을 사용하며 자동 전환하지 않는다. 이 스킬의 위치와 워커의 작업 디렉터리를 혼동하지 않는다. 참조·스크립트 경로는 **이 SKILL.md가 있는 디렉터리**에서 해석한다. Hermes Agent는 워커로만 부른다.

## 연결 확인

호스트 명령 실행 도구의 작업 디렉터리를 워커 루트로 명시한다(예: Codex `exec_command`의 `workdir`, Claude Code Bash에서 워커 루트로 `cd`한 단일 명령). `scripts/discover.py`는 같은 작업 디렉터리에서 `subprocess`로 실제 CLI를 실행한다. 현재 HOME·CODEX_HOME·CLAUDE_CONFIG_DIR·인증·모델 설정을 상속하며 자격증명을 출력하거나 복사하지 않는다. agy는 HOME 아래 사용자 settings(`~/.gemini/antigravity-cli/settings.json`)를 상속하고 그 파일을 바꾸지 않는다. agy의 세션 제한은 `--settings`로만 준다. hermes는 HOME 아래 Hermes 프로필 홈(`~/.hermes`, 이름 있는 프로필은 `~/.hermes/profiles/<이름>`)의 설정·인증·모델을 상속하고 바꾸지 않는다. 자식 환경에서는 `HERMES_TUI_GATEWAY_URL`만 지운다(원격 gateway에 붙지 않게).

1. 대상의 `AGENTS.md`/`CLAUDE.md`와 그 문서가 지시하는 규칙을 직접 읽는다. 대상의 스킬은 그 정본 경로에서 읽는다. Agent Card가 있으면 capability 자료로 읽되 승인·정체성의 대체물로 취급하지 않는다. **카드가 없으면 부재를 밝히고 실제 진입 지침으로 확인한다.** 카드나 하네스 값을 만들어내지 않는다.
2. 아래 연결 검증을 선택한 CLI로 실행한다. `--output-dir`는 **워커 밖의 새 경로**여야 한다. 스크립트 기본값은 config.json에서 읽는다. `workers` 설정에서는 `--worker`가 필수이고 프로필의 provider를 쓴다(Codex 프로필은 `codex exec`, Claude 프로필은 `claude -p`, agy 프로필은 `agy -p`, hermes 프로필은 `hermes -p <Hermes 프로필> chat`). hermes의 `-p`는 Codex처럼 profile이다(claude·agy의 `-p`는 print). 단일 설정에서 `--provider codex`·`--provider agy`·`--provider hermes`는 명시 선택이다.
   - workspace가 지휘 프로젝트 자신이면 지휘 프로젝트 안의 어느 경로도 워커 안이므로 거부된다. 지휘 프로젝트 밖의 새 경로(예: 세션 임시 폴더)에 출력하고, 끝난 뒤 그 폴더를 근거 위치로 복사한다.
   - `--model <모델 ID>`·`--effort <low|medium|high|xhigh|max>`는 agy에서만 받는다. claude·codex·hermes에 주면 사용법 오류로 거부하며, 세 provider는 모델을 정하지 않으면 기존 설정을 쓴다. hermes의 모델은 Hermes 프로필 설정에서 온다. agy의 기본 모델은 사용자 settings에서 오므로, 정한 모델로 연결을 증명하려면 `--model`을 준다.
   - agy의 인증 사전점검은 `agy models`다(인증 상태 명령이 없다). `--model`을 줬으면 그 ID가 목록에 있어야 하고(`MODEL_NOT_LISTED`), stream-json의 `init.model`이 같아야 한다(`MODEL_MISMATCH`). effort는 이벤트에 보고되지 않으므로 `effort_observed: false`다.
   - hermes의 사전점검은 `hermes -p <프로필> status`다. 종료 0이어야 하고(`AUTH_PREFLIGHT_FAILED`), 출력의 `Model:` 줄이 비어 있으면 `HERMES_MODEL_UNCONFIGURED`다. `Model:`·`Provider:`·`Gateway:` 값을 receipt `hermes_status`에 남긴다.
   - hermes 연결 확인은 `hermes -p <프로필> chat --query-file - --format stream-json --source tool --in <WS> -t todo --max-turns <n>`이다. 프롬프트는 stdin이다. 끝나면 `hermes -p <프로필> sessions export --session-id <id> -`로 세션을 감사한다. 세션 id·`cwd`가 같고 노출 도구가 읽기 전용 메타 도구(`tool_search`·`tool_describe`·`tool_call`·`todo_list`)뿐이어야 한다(`HERMES_AUDIT_FAILED`, `HERMES_TOOLSET_NOT_READ_ONLY`).
   - hermes 읽기 전용 수단의 한계: `-t todo`는 파일·셸·웹 도구를 노출하지 않는 toolset 제한이며 deny 규칙이나 OS 격리가 아니다. 워커는 파일을 읽지 못하므로, 진입 지침은 Hermes가 시스템 프롬프트에 주입한 내용으로 확인한다(receipt `context_files_basis: system_prompt_injection`). Hermes는 `.hermes.md`/`HERMES.md`, `AGENTS.md` 체인, `CLAUDE.md`, `.cursorrules` 중 먼저 찾은 한 종류만 주입하고 프로필의 `SOUL.md`·메모리도 함께 싣는다. 세션·로그·LLM이 만든 세션 제목이 `~/.hermes`에 남으며 Git 비교는 이를 보지 못한다. timeout은 SIGINT를 먼저 보내며, 클라이언트가 끝나도 gateway의 턴은 취소되지 않는다.

   ```bash
   # v2 통합 TypeScript CLI (Node 24+, 어댑터·예산표·grade 합승·비차단 재호출 가드레일)
   node <skill-dir>/scripts/cli.ts adapters
   node <skill-dir>/scripts/cli.ts budget --provider agy --grade L1
   node <skill-dir>/scripts/cli.ts discover --output-dir <워커 밖의 새 경로> [--worker <워커명>] [--provider <claude|codex|agy|hermes>] [--task-summary "<과업 요약>"] [--model <모델 ID> --effort <low|medium|high|xhigh|max>]
   # 하위 호환 Python discovery 진입점 (기존 호출자 유지)
   python3 <skill-dir>/scripts/discover.py --output-dir <워커 밖의 새 경로>
   python3 <skill-dir>/scripts/discover.py --provider codex --output-dir <워커 밖의 새 경로>
   python3 <skill-dir>/scripts/discover.py --worker <워커명> --output-dir <워커 밖의 새 경로>
   python3 <skill-dir>/scripts/discover.py --provider agy --model <모델 ID> --effort <low|medium|high|xhigh|max> --output-dir <워커 밖의 새 경로>
   ```

   hermes discover는 TS CLI 전용이다. Python `discover.py`는 hermes 워커·`--provider hermes`를 `PROVIDER_REQUIRES_TS_CLI:hermes`로 거부한다(종료 2).

3. `receipt.json`에서 워커명(`worker`)·읽은 설정(`config_path`), native 인증 사전점검, 실제 실행 여부, 종료코드, 출력 검증, workspace/provider/branch/진입문서 일치, Git 전후 비교를 확인한다. `discovery_verified`만 해당 호출의 연결 성공이다. **본작업 완료가 아니다.** Git 비교는 ignored 파일과 CLI 사용자 영역 기록까지 무변경임을 증명하지 않는다. agy receipt에는 `native_session_id`(conversation ID), `observed_model`, `requested_model`·`requested_effort`, `effort_observed`, `permission_denials`, `soft_deny_notices`, 그리고 `permissions`(`session-allow(read_file:workspace)+session-deny(…)`)가 더 있다. hermes receipt에는 `hermes_profile`, `hermes_status`, `native_session_id`, `observed_model`(세션 export의 `model`), `hermes_billing_provider`, `hermes_gateway_runtime`, `hermes_tool_names`, `hermes_tool_call_count`, `hermes_git_branch`, `hermes_result_error`, `hermes_pending_approval`, `hermes_tokens`, `permission_denials`, `audit_argv`, `branch_source`, `provider_source`, `worker_reported_provider`, `context_files_basis`, 그리고 `permissions`(`toolset(todo)`)가 더 있다. 워커가 branch를 보지 못해 빈 값으로 답하면 세션 export의 `git_branch`로 대조하고 `branch_source: session_export`로 적는다. 워커가 provider를 백엔드 이름(예 `codex`)으로 답해도 export 감사가 통과하고 export의 `profile_name`·`source: tool`·`cwd`·세션 id가 맞으면 provider를 확인된 것으로 보고 `provider_source: session_export`로 적는다(워커가 답한 값은 `worker_reported_provider`). workspace 불일치는 여전히 실패다.
4. 실패하면 원문 로그·실패코드·부분 결과를 확인한다. 모델·인증·권한·proxy를 자동 변경하지 않는다. 샌드박스 오류는 호스트의 승인 절차로 해결한다. 승인받아 워커의 기존 권한 프로필을 유지할 경우에만 `--provider codex --codex-permissions inherit`를 **새 attempt로 명시**한다. 이 옵션은 `-s`를 생략하며 OS 수준 read-only 보장이 아니다. 자동 fallback으로 쓰지 않는다. 같은 환경·선택 CLI·경로·브랜치·지침의 유효한 discovery는 한 과업 안에서 재사용하고, 관련 조건이 바뀌면 다시 확인한다.
   - agy의 `AGY_CONTROL_FAILED`는 워커가 막힌 도구를 한 번이라도 시도했다는 뜻이다(거부된 도구 단계나 stderr의 `auto-denied` 알림). 원시 로그를 남기고 원인을 적은 뒤 새 attempt로 한 번 더 한다. 전역 agy 설정이나 deny 목록을 바꾸지 않는다.
   - hermes의 `HERMES_CONTROL_FAILED`는 도구 결과에 오류(`tool_result.is_error`)가 있었다는 뜻이고, `HERMES_RESULT_NOT_SUCCESS`는 `result`의 `exit_code`가 0이 아니거나 `error`가 있다는 뜻이다. `HERMES_RESULT_MISSING`·`HERMES_SESSION_INVALID`는 `result` 줄이나 유효한 세션 id가 없다는 뜻이다. 종료 3(`HERMES_INPUT_REQUIRED`, `hermes_pending_approval: true`)은 승인 요청으로 세션이 gateway에서 대기 중이라는 뜻이다. 원시 로그를 남기고 새 attempt로 한 번 더 한다. Hermes 프로필 설정·toolset 설정을 바꾸지 않는다.

## 본작업 위임과 중계

[실행·검증 계약](references/execution.md)을 읽고 선택 CLI의 네이티브 구문으로 호출한다. `discover.py`는 **읽기 전용 연결 확인 전용**이며 자유 작업을 실행하는 우회 진입점이 아니다.

승인된 OpenSSH 경로에서 v2 작업을 제출·조회·재개·취소할 때는 [`ssh-submit`·`ssh-lookup`·`ssh-resume`·`ssh-cancel`](references/task-executor.md#ssh-제출과-결과-조회)을 사용한다. 제출 응답이 끊겼으면 최초 `intent-dir`로 조회한다. `execution_unknown`에는 원래 ID를 보존하고 판단을 보류한다.

프로필을 선택한 본작업(`run`/`resume`/`ssh-submit`/`ssh-resume`의 `--worker <이름>`)에도 같은 workspace·provider·진입 지침을 적용한다. 연결 receipt의 워커명·경로·provider를 실제 호출과 대조한다. 특정 워커의 연결 성공을 다른 워커의 성공으로 재사용하지 않는다. 프로필 변경은 기존 연결 근거의 관련 조건을 다시 확인하는 시점이다.

- 요청 원문, 승인된 범위, 기존 계획·검증 기록과 재개 지점, 필요한 근거 경로, 금지 범위, 기대 산출물·검증을 프롬프트에 전달한다. 현재 하네스의 지시를 워커 프로젝트의 승인으로 확대하지 않는다.
- 변경이나 독립 검토를 맡길 때 워커가 따라야 할 지휘 프로젝트의 절차 문서나 참조가 있으면 그 경로, 이번 작업에 적용할 범위, 실제 적용 범위와 근거를 돌려줄 위치를 프롬프트에 넣는다. 워커의 실행 환경에서 그 경로를 읽을 수 있는지 확인하고, 읽을 수 없으면 필요한 원문을 출처와 함께 프롬프트에 넣는다. 워커가 자기 진입 지침과 함께 착수 전에 이를 확인하게 한다.
- 파일 편집·빌드·서빙·다운로드·배포 등은 사용자 요청과 워커 자체 절차의 승인 범위에서만 한다. 이미 유효한 승인·검사는 이어받는다. 워커 프로젝트의 내부 A2A는 그 프로젝트가 소유하며 여기서 재구현하거나 직접 서브노드를 제어하지 않는다.
- CLI별 모델·권한·예산·세션·출력은 별개다. 모델 미지정 시 기존 설정을 사용한다. 세션 ID를 CLI 사이에서 공유하지 않는다. “마지막 세션” 대신 확인한 native ID로 재개한다(Claude `--resume <id>`, Codex `exec resume <id>`, agy `--conversation <id>`, hermes `--resume <id>`). agy의 `--continue`·`-c`(마지막 대화)와 hermes의 `--resume latest`·`-c`/`--continue`는 쓰지 않는다(실행기가 거부한다).
- 오래 걸리는 호출은 호스트가 제공하는 장기 실행 수단(예: Codex `exec_command`의 `session_id`·`write_stdin`, Claude Code의 백그라운드 Bash와 완료 알림)으로 진행을 확인하고 사용자에게 갱신한다. 사용자 중지 시 해당 호출을 중지하고 부분 산출물·재개 지점을 남긴다. 진행 출력 부재만으로 성공·hang을 단정하지 않는다.
- 사용자가 응답 중계만 요청하면 원문을 보존해 워커에게 전달하고 답변을 중계한다. 지휘자 의견은 별도 요청이나 실재 오류 설명에 필요할 때만 구분해 덧붙인다.
- **워커 질문 중계.** 사람의 결정이 필요하면 워커는 최종 메시지의 비어 있지 않은 **마지막 줄**에 질문 JSON 한 줄을 남기고 멈춘다. 그렇게 하도록 프롬프트에 요구한다([형식](references/execution.md#워커-질문-중계)). `worker_status` 표식이나 질문 객체가 보이는데 형식이 어긋나면, 실행기는 조용한 성공이 아니라 `invalid_question` 실패로 끝낸다. 표식 없는 산문 질문은 감지하지 않는다. 그러니 exit 0이어도 최종 텍스트를 읽는다. 지휘자는 다음 순서로 중계한다.
  - 질문을 출처(워커)를 밝혀 원문 그대로 사용자에게 보인다.
  - 사용자 답의 원문과 UTC를 기록한다.
  - 그 답을 같은 native 세션으로 워커에 전한다.
  - 지휘자가 답을 만들거나, 고쳐 쓰거나, 요약해 대신하지 않는다.
- **답은 승인이 아니다.**
  - 답은 그 질문에만 해당하며, 권한이나 승인 범위를 넓히지 않는다.
  - 워커 쪽에 승인 기록이 필요하면, 사용자 발화 원문과 UTC를 전한다. 기록은 워커가 자기 승인 형식에 직접 적되, 그 말이 워커가 물은 그 행동을 승인할 때만 적는다. 대상과 허용 행동은 워커 자신의 질문 원문으로 정해지며, 지휘자가 덧붙이지 않는다. 지휘자는 승인을 대필하지 않는다.
  - 지휘자는 그 기록을 뜻으로 확인한다. 결정·대상과 범위·주체·시점이 같은 뜻이면 통과다. 표현이나 바이트 차이로 다시 고치게 하지 않는다([실행·질문 중계](references/execution.md) 4).
  - 지휘자 자신의 기술 정정이나 추가 지시는 답이 아니다. 새 명시 지시(새 attempt)로 보낸다.
- **거부는 사건이다.** native 성공 반환에 권한 거부가 섞여 있으면, 거부된 동작은 실행되지 않은 것이다.
  - 원본 로그에서 무엇이 거부됐는지 확인한다.
  - 그 동작이 업무에 필요했는지 판단한다. 필요했다면 업무 완료로 보지 않는다.
  - Claude는 `permission_denials`로 거부를 보고한다. agy의 근거는 stream-json의 권한 오류 도구 단계와 stderr의 `auto-denied` 알림이다. hermes의 근거는 stream-json `tool_result`의 `is_error: true`와, 승인 요청으로 세션이 멈춘 종료 3이다. Codex는 거부를 보고하지 않는다.
- **중단 원인은 단정하지 않는다.** 신호·timeout·프로세스 종료는 그 자체로 사용자 취소가 아니다. 실행기의 `canceled`는 중단 신호를 받았다는 관측이다. 사용자가 중지를 요청했는지는 지휘자가 따로 기록한다.
- CLI exit 0·에이전트의 완료 선언과 업무 완료를 분리한다. 원본 로그·실제 파일·검사 결과를 대조한다. timeout/예산 소진 시 부분 산출물을 먼저 확인하고 남은 과업·권한·측정 예산에 맞춰 재개한다. 실패를 숨기거나 무조건 처음부터 반복하지 않는다.
- 사용자가 capacity 이후 재개를 승인한 **모델/effort가 명시된 Codex 실행**에는 [한정 재시도 실행기](references/execution.md#capacity-이후-codex-재개)를 쓸 수 있다. 같은 native 세션·요청·권한을 유지하고 실제 capacity만 재시도한다. `capacity_deferred`는 전체 과업 종료가 아니며 다음 묶음으로 이어받는다. 다른 오류나 대화형 호스트 자체의 모델 제어를 이 기능으로 확대하지 않는다. 이 실행기는 Codex 전용이며, agy·hermes에는 capacity 재시도가 없다.

외부에서 등록한 실행 요청을 같은 작업 디렉터리·native 세션으로 기동·조회·재개·취소하고 원시 근거와 실행 receipt를 회수하려면 [중립 작업 실행기](references/task-executor.md)를 읽는다. v2 통합 CLI(`node <skill-dir>/scripts/cli.ts run|resume|cancel|status|receipt|ssh-submit|ssh-lookup|ssh-resume|ssh-cancel`)는 공통 코어(`scripts/src/core/`)와 4종 이너 하네스 어댑터(`scripts/src/adapters/{claude,codex,agy,hermes}.ts`)로 분리되어 있으며, `--worker <이름>` 프로필 라우팅·감사 기록, `SIGINT`/`SIGTERM` 및 `cancel` 프로세스 그룹 종료, 실제 PID 생존 검사(`status`), `--task-summary` grade 합승·Provider별 예산표·`resume --budget-override` 불변 감사 기록·무한 호출 방지용 **비차단 소프트 가드레일(`continuation_guidance`)**을 제공한다(재호출 자체를 횟수·예산 조정으로 거부하지 않고 추가 지침으로 회신). 기존 `scripts/task_executor.mjs`도 하위 호환으로 유지되며, claude·codex·agy만 받는다(hermes는 `cli.ts`로만 실행한다). 실행기는 업무 정답이나 최종 수용을 판정하지 않는다. 요청·관측·평가의 연계는 호출자가 소유한다. 공유 workspace의 본작업에는 요청의 선택 키 `write_boundary`(workspace 상대 경로 접두어)를 둘 수 있다. 실행기는 attempt 전후의 Git 상태를 대조해 경계 밖 쓰기나 HEAD 이동을 `boundary_violation`으로 끝낸다. provider와 무관하고, 되돌리지 않으며, Git이 무시하는 경로의 쓰기는 보지 못한다.

코드 작성 워커의 작업 폴더 밖 쓰기가 실제 확인됐거나 별도 쓰기 범위가 필요한 과업은 [선택적 쓰기 경계](references/builder-write-boundary.md)를 읽는다. per-call Claude 훅과 Linux child 내용쓰기 제한이며 전체 OS/네트워크 격리가 아니다. 실행기의 사후 Git 대조(`write_boundary`)와는 다른 장치다. 실제 운영·Terraform 역할에 자동 적용하지 않는다.

원본 계보와 공식 근거: [적용 기록](references/adaptation.md).
