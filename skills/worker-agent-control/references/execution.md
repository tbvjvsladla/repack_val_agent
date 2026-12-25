# 네이티브 실행·검증 계약

## 공통

`WS`는 실제 대상 루트, `OUT`은 지휘 프로젝트 쪽의 워커 밖 새 attempt 경로다. 프롬프트는 셸 인용 문제가 없도록 파일/stdin 또는 `subprocess` 인자 배열로 전달한다. 비밀값·인증 파일은 프롬프트나 로그로 가져오지 않는다. agy는 프롬프트를 `-p` 인자로 받으므로 같은 머신의 프로세스 목록에 보인다. 공개 프롬프트만 넣는다. hermes는 프롬프트를 `--query-file -`로 stdin에서 받는다. `HOME`·`CODEX_HOME`을 다른 용도의 변수로 재지정하지 않는다. hermes는 `-p <프로필>`로 고른 Hermes 프로필 홈(`~/.hermes`, 이름 있는 프로필은 `~/.hermes/profiles/<이름>`)을 상속하며, `HERMES_HOME`을 따로 지정하지 않는다.

지휘자는 현재 사용자 요청에 맞춰 작업 범위·완료 기준·권한을 먼저 확인한다. 단순 결정론 반복은 적절한 스크립트에 맡기고, 원인 분석·전략 같은 추론 작업은 워커에게 위임한다. 서로 다른 실행 단계를 무리하게 한 호출에 넣지 않고 필요한 중간 결과를 인수한다. 하나의 추론 과제를 기계적으로 쪼개지도 않는다.

## Claude Code (기본)

- 인증 확인: 대상 workdir에서 `claude auth status`. 현재 CLI가 지원하는 상태 명령을 사용하고 성공 exit만 연결 사전조건으로 삼는다. 네트워크·실제 추론 가능성은 discovery가 확인한다.
- discovery: `claude -p --tools Read --allowedTools Read --output-format json --max-turns <예산>`; Read만 제공하므로 Bash/Edit/Write를 작업 도구로 허용하지 않는다. 프로젝트 지침·설정은 유지한다. hooks·MCP·CLI 사용자 영역 기록은 별개이므로 도구 제한을 전체 OS sandbox라고 표현하지 않는다.
- 본작업 예시: 워커 workdir에서 `claude -p --output-format json --max-turns <과업 예산> --allowedTools <필요한 도구>`. 프롬프트는 stdin. 설치 CLI의 `--help`·실제 지원을 확인한다. read-only 검토는 `--tools Read` 또는 필요한 읽기 도구만 제공한다. 편집/실행 작업은 승인된 범위에 필요한 도구를 지정하며 `--dangerously-skip-permissions`를 자동 추가하지 않는다.
- JSON wrapper의 `is_error`, `subtype`, `errors`, `permission_denials`, 실제 result/structured_output을 모두 확인한다. `error_max_turns`와 빈 응답·파싱 실패를 성공으로 처리하지 않는다. `num_turns`는 관측값일 때만 기록한다.
- `--max-turns`는 Claude 실행 예산이다. 난이도·실측·남은 작업으로 편성한다. discovery의 config 값은 가벼운 지침 읽기용 초기값이며 모든 작업의 고정 예산이 아니다.

## Codex CLI (사용자가 워커로 명시)

- 인증 확인: 대상 workdir에서 `codex login status`. `auth.json` 파일 존재를 유효 인증의 유일한 조건으로 삼지 않는다. 키 기반·기존 저장소 설정도 유지하며 실제 호출로 확인한다.
- discovery: `codex exec -C <WS> -s read-only --json --output-schema <schema> -o <OUT/identity.json> -`. prompt는 stdin. 이 호출만 read-only로 제한하며 대상 `.codex/config.toml`을 수정하지 않는다. 실제 선택된 권한은 실행 로그에서도 확인한다. 제한 적용 실패는 연결 성공이 아니다.
- 호스트가 read-only sandbox를 실행할 수 없다면 실패를 보존한다. 기존 워커 프로필 사용을 별도로 승인받은 경우에만 discover.py의 `--codex-permissions inherit`로 새 attempt를 실행한다. 이는 sandbox 인자(`-s`)를 생략해 기존 설정을 따르는 것이며 설정 파일이나 credentials를 바꾸지 않는다. 대상의 Codex 권한 설정이 읽기 전용이 아니면(예: `default_permissions = ":danger-full-access"`) 파일 비수정은 과제 지시·호출 전후 관측으로만 확인하고 OS read-only sandbox로 강제했다고 보고하지 않는다.
- 본작업: `codex exec -C <WS> --json -o <OUT/final.txt> -`. 모델을 정했을 때만 `-m`을 더한다. 권한은 대상 프로젝트와 현재 사용자/managed 정책을 유지한다. 대상 프로젝트의 native 권한 설정(예: `.codex/config.toml`)에 legacy sandbox 설정을 덧붙이지 않는다. 사용자 승인 없이 `--dangerously-bypass-approvals-and-sandbox`, `--ignore-user-config`, `--ignore-rules`를 더하지 않는다.
- Codex `-p`는 print가 아니라 profile이다. Claude `--max-turns`를 Codex에 전달하지 않는다. 시간 예산은 호스트가 추적하며 실행 CLI의 세션·체크포인트로 이어받는다.
- JSONL `error`/`turn.failed`·최종 메시지·exit code를 함께 확인한다. `item.completed`만으로 전체 성공을 선언하지 않는다. `-o` 최종 JSON/텍스트와 JSONL 이벤트 로그는 다른 파일로 보관한다.

## Antigravity CLI (사용자가 워커로 명시)

- 인증 확인: 대상 workdir에서 `agy models`. 인증 상태 명령이 없고, 목록을 서버에서 받아 오므로 인증이 필요하다. 종료 0이 아니면 `auth-required`(`AUTH_PREFLIGHT_FAILED`)다. `--model`을 줬으면 출력의 첫 열에 그 ID가 있어야 한다(`MODEL_NOT_LISTED`).
- discovery: `agy -p <프롬프트> --output-format stream-json --json-schema <OUT>/schema.json --disable-slash-commands --settings <OUT>/session-settings.json [--model M] [--effort E]`. 프롬프트는 인자로 주고 stdin은 닫는다.
  - 세션 설정은 `{"permissions":{"allow":["read_file(<W>)","read_file(<G>)"],"deny":["write_file(*)","command(*)","unsandboxed(*)","read_url(*)","execute_url(*)","mcp(*)"]}}`다. `<W>`는 workspace 실경로, `<G>`는 Git 메타데이터 폴더 실경로다(worktree·submodule의 `.git` 파일이면 `gitdir:` 대상). receipt의 `permissions`는 `session-allow(read_file:workspace)+session-deny(write_file,command,unsandboxed,read_url,execute_url,mcp)`다.
  - agy 헤드리스는 `read_file` 허가를 물을 수 없어, 확인이 필요한 경로는 allow가 없으면 자동 거부한다(1.5.30에서 확인. 1.6.4에서는 `.git` 안의 파일이 그렇다). allow는 workspace와 Git 폴더에만 주고 `read_file(*)`·`read_file(/)`은 쓰지 않는다. **이 allow는 읽기를 workspace로 제한하지 않는다.** 사용자의 agy 설정에 따라 workspace 밖 읽기가 허용될 수 있고(1.6.4에서 관측), deny가 allow보다 우선하므로 세션 규칙으로 "workspace만 읽기"를 만들 수 없다. 밖 읽기를 막아야 하면 OS 격리를 쓴다. `unsandboxed(*)`는 1.5.30에서 무효 규칙 경고가 나지만 무시될 뿐이고, 같은 효과는 `command(*)` deny가 낸다.
  - `--settings`는 세션 전용이며 저장되지 않는다. 사용자 settings(`~/.gemini/antigravity-cli/settings.json`)와 인증 정보는 바꾸지 않는다.
- 본작업 예시: 워커 workdir에서 `agy -p <프롬프트> --output-format stream-json --settings <세션 설정 파일> --print-timeout <시간>`. 모델·effort를 정했을 때만 `--model`·`--effort`를 더한다. 재개는 같은 인자에 `--conversation <id>`를 더한다.
  - 실행기로 부를 때는 [중립 작업 실행기](task-executor.md)의 agy 템플릿을 쓴다(`-p {prompt}`, 재개 `--conversation {session_id}`).
  - 세션 설정에는 과업에 필요 없는 도구 종류의 deny 규칙을 둔다. `--dangerously-skip-permissions`를 자동으로 더하지 않는다.
  - `--continue`·`-c`(마지막 대화), `--add-dir`(workspace 밖 쓰기 영역), `--remote-agent`·`--remote-control`(원격 실행), `-i`·`--prompt-interactive`(대화형)는 쓰지 않는다. 실행기는 이 토큰을 거부한다.
- 시간 예산: agy에는 턴 예산이 없고 `--print-timeout`이 그 자리다. 콜드 스타트 지연(실측 8~12초)을 고려해 v2 예산표(`cli.ts budget --provider agy --grade <S|L0..L4>`)는 권장 하한을 60초 이상으로 둔다.
  - 만료는 exit 3, `result.status: ERROR`, `finished_reason: print_timeout`이다. 실행기는 이를 `budget_exhausted`(열린 체크포인트)로 두고 같은 conversation으로 재개한다(`cli.ts resume --budget-override`로 증액 가능).
  - 실행기의 `attempt_timeout_seconds`가 먼저 끝나면 프로세스 그룹을 끊는 종료 실패(`timeout`)다. 그래서 `--print-timeout`을 그보다 짧게 둔다. 호스트도 시간을 따로 추적한다.
  - Claude `--max-turns`를 agy에 넘기지 않는다. agy `-p`는 print다(Codex·hermes `-p`는 profile).
- stream-json 해석
  - `init`: `conversation_id`, `model`(`--model`을 줄 때), `permission_mode`, `tools`.
  - `step_update`: `step_type`(`user_input`·`agent_response`·`tool`), `state`(`ACTIVE`·`DONE`·`ERROR`).
  - `result`: `status`, `response`, `num_turns`, `usage`. 실패면 `error`·`finished_reason`도 있다.
  - 세 사건의 `conversation_id`는 모두 같은 UUID 하나여야 한다. 재개의 `response`는 이번 턴만 담고, `num_turns`는 누적이다.
- 거부 판정: `state: ERROR`이고 `tool_info.error.message`가 `permission check failed for `로 시작하는 도구 단계가 거부다.
  - deny 규칙의 거부는 stderr가 비고 exit 0, `SUCCESS`다. ask 규칙은 headless에서 soft-deny된다. 응답이 비면 stderr에 `auto-denied` 알림이 남는다. 그러니 exit 0만으로 성공이 아니다.
  - 연결 확인은 거부 도구 단계나 알림이 하나라도 있으면 `AGY_CONTROL_FAILED`다. 실행기의 판정은 [중립 작업 실행기](task-executor.md)의 「권한 거부」를 따른다.
- 강제 강도의 한계: 세션 deny 규칙이며 OS 격리가 아니다. 문서가 정한 규칙 종류 밖의 도구(예: 이미지 생성, 일정)는 규칙으로 막지 않는다. 그 한계는 사후 Git 비교와 프롬프트로만 다룬다. 기본 print 모드는 workspace 안 파일 쓰기를 묻지 않고 실행하므로, 본작업은 세션 설정과 실행기의 `write_boundary`로 범위를 둔다.
- 모델·effort 기록: 요청값과 관측값을 나눈다. 주 모델 근거는 stream-json의 `init.model`뿐이고 `--model`을 줄 때만 나온다(`json` 출력에는 모델이 없다). effort는 보고되지 않으므로 요청값으로 채우지 않는다. 알 수 없는 모델은 대체 없이 실패한다. 실패해도 모델을 바꾸지 않는다.
- capacity: agy의 capacity를 추정하지 않으며, capacity 재시도 래퍼가 없다.

## Hermes Agent (사용자가 워커로 명시)

Hermes Agent는 워커로만 지원한다(지휘자는 Claude Code·Codex CLI·Antigravity CLI). 비대화 `chat`은 로컬에서 에이전트를 돌리지 않고, 프로필의 gateway에 붙어 세션을 만들고 프롬프트를 보내는 클라이언트다. 근거는 [적용 기록](adaptation.md)의 v2.1.0 절에 있다.

- 인증·모델 확인: 대상 workdir에서 `hermes -p <프로필> status`. 종료 0이 아니면 `auth-required`(`AUTH_PREFLIGHT_FAILED`)다. 출력의 `Model:`이 비어 있으면 `HERMES_MODEL_UNCONFIGURED`다. `Model:`·`Provider:`·`Gateway:` 값을 receipt `hermes_status`에 남긴다. `hermes usage`는 네트워크 호출이라 사전점검에 쓰지 않는다.
- 프로필: 워커 설정의 `hermes_profile`(기본 `default`)을 `-p <프로필>`로 하위 명령 앞에 준다. 별칭 스크립트 대신 `hermes -p <이름>`을 직접 쓴다. sticky 기본 프로필(`active_profile`)에 기대지 않는다.
- discovery: `hermes -p <프로필> chat --query-file - --format stream-json --source tool --in <WS> -t todo --max-turns <hermes_discovery_max_turns, 기본 4>`. 프롬프트는 stdin이다. 자식 환경에서 `HERMES_TUI_GATEWAY_URL`을 지운다.
  - `-t todo`는 메타 도구 `tool_search`·`tool_describe`·`tool_call`과 지연 카탈로그의 `todo_list`만 노출한다. 파일·셸·웹 도구가 없다. receipt의 `permissions`는 `toolset(todo)`다.
  - 워커는 파일을 읽을 수 없으므로, 실행기가 프롬프트에 "시스템 프롬프트에 주입된 진입 지침과 workspace 정보만 근거로 답하고, branch가 보이지 않으면 빈 문자열로 답하라"는 문장을 덧붙인다. receipt `context_files_basis`는 `system_prompt_injection`이다.
  - 세션 감사: 끝나면 `hermes -p <프로필> sessions export --session-id <id> -`(모델 호출이 아님)로 세션 행을 읽는다. 세션 id·`cwd`가 같고 `tool_names`가 위 네 도구 안에 있어야 한다. 아니면 `HERMES_AUDIT_FAILED` 또는 `HERMES_TOOLSET_NOT_READ_ONLY`다. export의 `model`·`billing_provider`·`model_config.gateway_runtime`·`tool_call_count`·`git_branch`를 receipt에 남긴다.
  - 워커가 branch를 빈 값으로 답하면 export의 `git_branch`를 Git의 현재 branch와 대조한다(`branch_source: session_export`). 다르면 `BRANCH_MISMATCH`다.
  - 프롬프트는 provider 필드가 모델·백엔드가 아니라 실행한 CLI 하네스 이름(`hermes`)이라고 알린다. 그래도 워커가 다른 값(예 `codex`)으로 답하면 export 감사 통과, export `profile_name` = `hermes_profile`, `source` = `tool`, `cwd` = workspace, 세션 id 일치를 모두 만족할 때만 provider를 확인된 것으로 본다(`provider_source: session_export`, 답한 값은 `worker_reported_provider`). 하나라도 어긋나면 `WORKSPACE_OR_PROVIDER_MISMATCH`이고, workspace 판정은 바뀌지 않는다.
- 본작업 예시: 워커 workdir에서 `hermes -p <프로필> chat --query-file - --format stream-json --source tool --in <WS> -t <toolsets> --max-turns <과업 예산>`. 프롬프트는 stdin이다. 재개는 같은 인자에 `--resume <id>`를 더한다.
  - 실행기로 부를 때는 [중립 작업 실행기](task-executor.md)의 hermes 템플릿을 쓴다. `-t`에는 과업에 필요한 toolset만 적는다.
  - 재개의 정책 플래그(`--source`, `-t`, `--max-turns`, `-m`, `--in`)는 생성 때와 같은 값이어야 한다. 다르면 Hermes가 종료 2로 거부한다. 실행기는 재개 템플릿이 시작 템플릿 + `--resume {session_id}`인지 미리 확인한다.
  - `-z`·`--oneshot`(승인 자동 통과), `--yolo`, `-c`·`--continue`, `--resume latest`(사람이나 다른 워커의 세션을 잡을 수 있다), `-q`·`--query`(프롬프트가 argv에 보인다), `--checkpoints`, `--run-budget`(stream-json에서 Unsupported), `-w`·`--worktree`, `--accept-hooks`, `--safe-mode`, `--pass-session-id`는 쓰지 않는다. 실행기는 이 토큰을 거부한다.
- 시간 예산: 턴 예산은 `--max-turns`이며 세션을 만들 때 고정된다. 재개에서 바꿀 수 없으므로 `--budget-override`는 시간 예산만 바꾼다. 시간 상한은 실행기의 `attempt_timeout_seconds`다. provider 지연 편차(실측 6초와 101초)를 고려해 v2 예산표(`cli.ts budget --provider hermes --grade <S|L0..L4>`)는 권장 하한을 300초 이상으로 둔다.
  - timeout이 되면 실행기는 SIGINT를 먼저 보낸다. Hermes는 SIGINT에 `interrupted` result 줄을 남기고 종료 130으로 끝난다(SIGTERM에는 핸들러가 없다).
  - 클라이언트가 끝나도 gateway의 턴은 취소되지 않는다(detach).
- stream-json 해석
  - `system`(`subtype: init`): 연결 전에 쓰이므로 `model`은 `-m`을 줄 때만 있고 `session_id`는 비어 있다.
  - `text`: 답의 델타. `tool_use`·`tool_result`(`name`, `output`, `is_error`).
  - `result`: `session_id`, `exit_code`, `text`, `tokens`, `duration_ms`. 실패면 `error`, 중단이면 `interrupted`도 있다. 마지막 `result` 줄의 `text`가 최종 텍스트다.
  - 세션 id는 `result.session_id`, 없으면 stderr의 `session_id: <id>`·`Session: <id>`에서 얻는다. 형식은 `local-<hex 64자>`이고 레거시 `YYYYMMDD_HHMMSS_<hex>`도 받는다. 두 곳의 id가 다르면 무효다.
- 거부 판정: `tool_result`의 `is_error: true`를 거부로 센다. 승인이 필요한 동작이 나오면 Hermes는 승인을 자동 통과하지 않고 detach해 종료 3으로 끝난다(stderr `Input required; …`). 세션은 gateway에서 승인 대기로 남는다. 연결 확인에서는 도구 오류가 하나라도 있으면 `HERMES_CONTROL_FAILED`다.
- 강제 강도의 한계: 읽기 전용은 toolset 선택에만 기댄다. deny 목록이나 OS 격리가 아니다. 비기본 context engine이면 toolset이 더해질 수 있다. 세션·로그·LLM이 만든 세션 제목이 Hermes 프로필 홈에 남고, 새 세션마다 제목 생성 보조 호출이 붙는다. 프로필 메모리가 시스템 프롬프트에 주입된다. Git 비교는 이 기록을 보지 못한다.
- 모델 기록: 모델은 Hermes 프로필 설정에서 온다. 연결 확인은 `--model`·`--effort`를 받지 않는다. 사전에는 `status`의 `Model:`을, 사후에는 세션 export의 `model`을 기록하고 둘이 같은지(`hermes_model_matches_status`)를 남긴다. stream-json의 `init.model`은 `-m`을 줄 때만 나온다. effort flag는 없다.
- capacity: hermes의 capacity를 추정하지 않으며, capacity 재시도 래퍼가 없다.

## 인수 기록

각 본작업 attempt에는 workspace·branch, 선택 provider·실제 argv(비밀 제외), 실행 여부·native session ID, 시간/턴 배정·관측, 종료코드·실패 원인, 출력/산출물·직접 검사 결과, 남은 과업·재개 조건을 남긴다. 상태는 `working`, `input-required`, `auth-required`, `failed`, `canceled`, `unknown`, `completed`처럼 관측에 맞춰 정한다. `completed`는 합의된 업무 결과 검증까지 통과했을 때만 사용한다.

신호·timeout·프로세스 종료는 그 자체로 사용자 취소가 아니다. 사용자가 중지를 요청했을 때만 `canceled`로 적는다. native 성공 반환에 권한 거부가 섞이면 거부 목록을 인수 기록에 남긴다. 거부된 동작이 업무에 필요했는지 따로 판정한다.

다른 CLI나 지휘자의 직접 처리가 필요하면 실행자를 바꾸는 이유와 기존 요청의 수용 범위를 확인하고 별도 attempt로 남긴다. 변경 실행을 원래 provider의 성공으로 집계하지 않는다. 인증·권한 거부·사용자 중지·정체성 불일치·미해결 실행 상태는 그대로 보고한다.

공유 workspace의 본작업은 provider와 무관하게 실행기의 `write_boundary`로 사후 Git 대조를 할 수 있다([중립 작업 실행기](task-executor.md) 「쓰기 경계 (선택)」). Git이 무시하는 경로(예: workspace가 지휘 프로젝트 자신일 때 그 프로젝트가 Git에서 제외한 임시 폴더나 작업 기록)의 쓰기는 기준선에 들어가지 않아 보지 못한다. 그래서 워커 프롬프트에 그 임시 폴더나 작업 기록에 쓰지 말라고 적는다.

## 워커 질문 중계

headless 워커는 대화형으로 물을 수 없다. 사람의 결정이 필요한 업무는 프롬프트에 아래 규약을 넣는다.

- 결정 없이는 더 진행할 수 없으면, 할 수 있는 일을 마친 뒤 멈춘다. 최종 메시지의 비어 있지 않은 **마지막 줄**에 아래 JSON 객체를 펜스·백틱·접두어·줄바꿈 없이 한 줄로 남기고, 그 뒤에는 아무것도 쓰지 않는다. 질문은 한 번에 하나다. 예시(꺾쇠 자리를 채운 이 모양 그대로):

  {"worker_status": "input-required", "question": {"id": "<짧은 고유 id>", "prompt": "<사람에게 보일 질문 원문>", "blocking": true}}

- `question`의 키는 `id`·`prompt`·`blocking` 셋뿐이다. 결정에 필요한 사실·선택지·권고는 모두 `prompt` 문자열 안에 쓴다.
- 질문하지 않을 때는 최종 메시지에 `worker_status`·input-required 표식이나 질문 객체를 쓰지 않는다(인용도 하지 않는다).

- `blocking: false`는 지금 결정하지 않아도 남은 일을 끝낸 질문이다. 그래도 답을 받기 전까지 작업은 열린 상태다.
- 워커는 자기 승인 형식(예: 승인 절)을 채우지 않고 비워 둔 채 묻는다.

지휘자의 처리:

1. 실행 결과가 `input_required`면 질문 `prompt`를 출처(워커)와 함께 원문 그대로 사용자에게 보인다. 지휘자의 설명이나 권고는 구분해 덧붙인다.
2. 사용자 답은 아래 형식의 파일로 남긴다.

   ```json
   {"question_id": "<id>", "question": "<사용자에게 전달한 질문>", "answer": "<사용자 발화 원문>", "answered_utc": "<…Z>", "source": "user"}
   ```

   `source`는 `user`만 쓴다. 지휘자의 정정은 답 파일이 아니라 새 attempt로 보낸다.
3. 같은 native 세션으로 이어 간다.
   - [중립 작업 실행기](task-executor.md)를 쓰면 같은 job을 `resume --answer <파일>`로 재개한다. 실행기는 답을 불변 기록으로 남긴 뒤, 재개 안내·질문과 답 원문·"답은 승인 범위를 넓히지 않으며 승인 전사는 워커가 직접 한다"는 고지를 보낸다. 원 프롬프트는 다시 보내지 않는다.
   - native CLI를 직접 부르면 같은 세션(`claude -p --resume <id>`, `codex exec resume <id>`, `agy -p <블록> --conversation <id> --output-format stream-json`, `hermes -p <프로필> chat --query-file - --format stream-json <생성 때와 같은 정책 플래그> --resume <id>`)에 같은 내용의 블록을 보내고, 답 파일을 attempt 폴더에 남긴다.
4. 답이 승인이면 워커가 그 원문을 자기 승인 형식에 전사한다. 지휘자는 전사 결과를 읽어 뜻이 같은지 본다. 지휘자는 대필하지 않는다.
   - 통과: 결정(고른 답), 대상과 범위(허용한 것·허용하지 않은 것), 주체, 시점이 원문과 같은 뜻이면 통과다. 표현·어순·줄바꿈·문장부호·요약 여부·뜻을 바꾸지 않는 오타는 결함이 아니다.
   - 고치게 하는 경우: 뜻이 바뀌었을 때만이다. 다른 답이 적혔거나, 범위가 넓어지거나 좁아졌거나, 지휘자의 말이 사용자의 답으로 적혔거나, 기록이 없을 때다.
   - 기록을 바이트·줄 단위로 대조하지 않는다. 뜻이 같은 기록을 원문 그대로 다시 옮기게 하는 정오 job을 만들지 않는다.
5. 실행 결과가 `invalid_question`(종료 실패)이면, 표식이 보였지만 형식에 맞지 않았다는 뜻이다. `native.json`의 `question.invalid`와 최종 텍스트 원문을 확인한다.
   - 실제 질문이 있으면 그 원문을 사용자에게 보인다. 답은 같은 native 세션에 직접 CLI로 보낸다(`claude -p --resume <id>`, `codex exec resume <id>`, `agy -p <블록> --conversation <id> --output-format stream-json`, `hermes -p <프로필> chat … --resume <id>`).
   - 실제 질문이 없으면, 표식을 언급하거나 인용해서 생긴 오탐일 수 있다. 산출물을 직접 대조하고, receipt FAIL의 사유를 인수 기록에 남긴다. 끝난 과업을 새 job으로 다시 돌리지 않는다.
6. 지휘자의 정정이나 새 지시는 답이 아니다. 새 attempt(실행기에서는 새 job과 새 native 세션)로 보낸다. 대기 중인 job은 `receipt --close-open FAIL --note "<새 지시로 대체>"`로 닫는다. 닫기 전까지는 열린 상태로 남는다.

## Capacity 이후 Codex 재개

`scripts/run_codex.py`는 사용자 승인이 있는 명시 model/effort의 Codex 호출을 한 번의 제한된 재시도 묶음으로 실행한다. 이 실행기 사용 전 기존 discovery와 대상 지침·역할·권한이 유효한지 확인한다. OS 격리나 업무 수용을 보증하는 실행기가 아니다.

요청 JSON에는 아래 필드를 모두 둔다. 파일 경로는 호출 작업 디렉터리 기준이며 이동 재개가 필요하면 절대경로를 준다. `authorization_file`은 실제 사용자 원문과 출처만 담은 `{"authorization":"...","source":"..."}`다.
`burst_seconds`는 `attempt_timeout_seconds + backoff_seconds`보다 커야 한다. 첫 resume의 대기와 한 번의 전체 실행·기동 여유를 담지 못하는 예산은 실행 전에 거부한다.

```json
{
  "workspace": "/path/to/trusted-worker",
  "executable": "/path/to/codex",
  "model": "explicit-model-id",
  "effort": "medium",
  "prompt_file": "/path/to/approved-task.txt",
  "authorization_file": "/path/to/user-authorization.json",
  "attempt_timeout_seconds": 900,
  "additional_capacity_attempts": 2,
  "backoff_seconds": 15,
  "burst_seconds": 3600
}
```

```bash
python3 <skill-dir>/scripts/run_codex.py --request request.json --output-dir <new-run-directory>
python3 <skill-dir>/scripts/run_codex.py --request request.json --resume-run <same-run-directory>
```

`receipt.json`과 attempt별 JSONL/stderr/final 메시지를 보존한다. 같은 실행의 동시 호출은 `.lock`으로 거부하며, 남은 lock은 실제 프로세스 상태를 확인한 뒤 처리한다. 자동 삭제하지 않는다. 실행기는 프로젝트/사용자 native 설정을 상속하고 model/effort만 요청값으로 전달하며 설정 파일·인증·권한을 바꾸지 않는다.

자동 재시도 조건은 exit1, `turn.failed`, 모든 구조화 오류의 정확한 `Selected model is at capacity. Please try a different model.` 또는 끝 마침표 없는 같은 문장, 관측된 같은 thread ID, 미완료 상태다. 이 두 문자열만 허용하고 stderr 문장·HTTP 번호·임의 텍스트에서 capacity를 추정하지 않는다. 각 추가 시도 전에 backoff하고 같은 `exec resume <native-id>`로 이어받아 저장된 진행과 실행 중 명령을 먼저 확인하도록 전달한다. 다음 재시도 묶음의 첫 resume도 기존 실패의 재시도이므로 backoff를 생략하지 않는다. `--last`나 조용한 모델 대체는 사용하지 않는다.

반환0/state=returned는 native 성공 반환이며 외부 업무 검증은 별도다. 반환75/state=capacity_deferred면 원시와 같은 세션을 남긴다. 호출자는 사용자에게 같은 승인을 다시 묻거나 과업을 종료하지 않고, 다른 독립 작업을 진행하거나 다음 감독 시점에 **동일 요청으로 다음 묶음을 재개**한다. 묶음의 추가 횟수는0~10이며 과업 수명의 상한이 아니다. 매번 새 묶음의 시간 경계 안에서만 실행한다.

인증/권한·세션 불일치·불완전 이벤트·timeout/신호/사용자 중지는 자동 capacity 재시도하지 않는다. 별도 상태를 회수하고 기존 복구 규약을 따른다. 실제 모델/effort가 native 이벤트에 보고되지 않으면 요청값을 관측값으로 채우지 않는다. 모델 전환은 기존 승인 범위와 별도 귀속을 확인한 새 요청으로 수행한다.

대화형 오케스트레이터 호스트가 자기 응답 생성을 중단한 경우, 지휘 프로젝트의 작업 기록·Git·native receipt의 체크포인트로 재개한다. 호스트의 모델 선택은 해당 호스트가 제공하는 제어 수단을 따른다.

자체 fixture 검사는 `python3 <skill-dir>/scripts/selftest_run_codex.py`다. 실제 subprocess로 capacity→동일 세션→성공, 소진→다음 묶음 재개, 비capacity·세션 불일치·요청 변경·timeout을 검사하며 실제 모델 가용성 근거로 쓰지 않는다.
