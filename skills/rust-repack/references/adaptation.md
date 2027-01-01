# 적용 기록

rust-repack 2.2.0이 무엇을 어디서 가져와 어떻게 바꿨는지 적는다.

## 출처

| 항목 | 값 |
|---|---|
| 상류 | rust-anything, https://github.com/erkamyaman/rust-anything |
| 고정 | 태그 `v6.5.0`, 커밋 `9bb42f9829335fa63c8803c233abe54454bb72f4`. 그 뒤의 미출시 커밋은 쓰지 않았다. 2.0.0의 고정은 태그 `v5.0.2`, 커밋 `e0c1894b8c890f36701f459764cb808bfca9e534`였다 |
| 원문 | `skills/rust-anything/SKILL.md`, `skills/rust-anything/whole-app.md`, `skills/rust-anything/languages/*.md` 11개(12개 언어. TS와 JS는 `typescript.md` 하나) |
| 라이선스 | 상류는 `v6.5.0`에서 MIT다(`v5.0.2`는 `MIT OR Apache-2.0`)(`LICENSE-MIT`, Copyright (c) 2026 Erkam Yaman (erkamyaman)). 고지 원문은 [LICENSE](../LICENSE)에 있다 |
| 도구 | crates.io `rust-anything` 6.5.0(Rust 1.97 이상). `cargo install --locked --version 6.5.0 --root <skill-dir>/.tools rust-anything`으로 스킬 폴더 안에 둔다. Git이 추적하지 않고(`.gitignore`의 `/.tools/`) 배포에 싣지 않는다. 설치는 스킬을 쓰기 전의 준비이며 스킬 절차가 아니다 |
| 1.0.0에서 계승 | 계약(입력·권한 경계, 보존 계약, `COMPLETE`/`INCOMPLETE`와 `PASS`/`FAIL`/`NOT_RUN`/`NOT_APPLICABLE` 반환, 실행 근거)과 `references/clean-code.md`. 1.0.0의 MIT 고지(BeautifulRust, Morgan Linton)는 그대로 둔다 |

상류 갱신은 자동으로 따라가지 않는다. 새 태그로 옮길 때는 이 표의 고정값, 도구 버전, 아래 표를 다시 쓰고 수용 시험([evaluation.md](../tests/evaluation.md))을 다시 돌린다.

## 바꾼 것의 종류

| 종류 | 내용 |
|---|---|
| A 확인 지점 → 입력 | 사람의 응답·확인을 전제한 문장을 호출 입력을 기준으로 하는 문장으로 바꿨다. 입력에 있으면 따르고, 없으면 그 행동을 하지 않고 `INCOMPLETE`와 필요한 결정으로 반환한다(SKILL.md 「입력 결정표」) |
| B 도구 | MCP 서버·`rust-anything setup`·설치 안내를 뺐다. CLI는 `<skill-dir>/.tools/bin/rust-anything`이고, `--version`이 6.5.0이 아니면 `NOT_RUN`/`INCOMPLETE`다. MCP 도구 이름(`app_record` 등)은 CLI 하위 명령(`app record` 등)으로 적었다 |
| C 권한 연결 | enable, shim(shadow 적재, import 교체), lift, case 변경, `go`의 두 번째 실행, 판정 완화 플래그와 결정 파일, `drift` 뒤의 재기록, obligations의 waive·attest·bind를 입력의 허용에 묶는 문장을 더하거나 바꿨다 |
| D 범위 밖·미검증 | cutover와 packaging·release를 범위 밖으로 적었다. 앱 전체 이식과 lift는 수용 시험이 다루지 않는 미검증 절차로 표시했다 |
| E 구조 | frontmatter를 이 스킬의 것으로 바꿨다. 앞에 한국어 계약과 입력 결정표, 뒤에 한국어 클린코드 후단을 더했다. 상류 SKILL.md의 제목 단계를 한 칸씩 내렸다. 링크를 `references/` 기준 경로로 바꿨다 |
| F 1.0.0 문서 | 1.0.0에서 가져온 문서의 확인 문장을 A의 원칙으로 바꾸고, gate 뒤 정리 단계의 기준으로 위치를 정했다 |
| G 보조 검사 | 상류에 없는 절차 3c와 `scripts/`, 켜기 전의 `confidence` 확인을 더했다(아래 「빈틈 시험 뒤 보강」) |

코드블록, 명령, 플래그, 경로, URL은 남긴 절차 안에서 상류 원문 그대로다. 한국어 번안 뒤에도 같다(아래 「한국어 번안」). 바뀐 인라인 코드는 위 B·E에 적은 것(CLI 경로, MCP 도구 이름, 링크 경로)과 새로 더한 문장의 것뿐이다. `--agent`를 쓰지 않는다는 문장은 상류에도 있어 그대로 두었다.

## 파일별 표

| 파일 | 가져온 것 | 바꾼 것(종류) |
|---|---|---|
| `SKILL.md` | 상류 `SKILL.md` 본문 전체(제목 `Migration to Rust with rust-anything`부터 끝까지) | frontmatter(E). 한국어 계약·입력 결정표·클린코드 후단 추가(E). 제목 단계와 링크 경로(E). 앱 전체 이식 소개 문단: 결정의 출처를 입력으로, lift를 입력 허용 조건으로, 미검증·cutover 범위 밖 문장 추가(A·C·D). Tools 문단: MCP·`setup`·설치 안내 삭제, CLI 경로와 버전 조건, doctor가 내놓는 명령을 실행하지 않음(B). `go`: 이 방식을 쓰는 입력 조건과 두 번째 실행의 enable 조건 문장 추가(C). 0절: 이미 컴파일된 코드의 이식 조건(A). 1절: end state 문장과 굵은 마지막 항목(A). 2절: regex 실제 텍스트의 출처(A). 3절: known-diff 문장(A), `map` 뒤의 MCP 도구 괄호 삭제(B), diff 정체 문단(A), float tolerance 문장(A). 4절: shadow 적재 문장(C), enable 문장(A·C). 5절: 마지막 보고 문장을 후단 실행과 입력의 단위 목록으로(A) |
| `references/whole-app.md` | 상류 `whole-app.md` 전체 | 머리 안내문(B·D). `SKILL.md` 링크를 `../SKILL.md`로(E). 첫 문단의 결정 주체 문장(A). 1절 제목, 첫 문단, 둘째 문단, 사실 조사 문단의 마지막 문장(A). Checkpoints·Cutover 항목(A·D). 1절의 완료 조건 문장(A). 3절 noise 처리 문장과 DB reset·dump 명령 문장(A). 5절 1항 shadow import 문장 끝(C). 6절 lift 조건(C)과 packaging·release 괄호(D). 7절 제목(D), case 변경 조건(A), reshape·live traffic 문단(A), cutover 단계와 `rust/cutover.sh` 문단을 범위 밖 문장으로 교체(D) |
| `references/languages/*.md` 11개 | 상류 `languages/` 11개 파일 전체 | 한국어 번안. 사람의 답을 전제한 문장(`c.md`의 미정의 동작, `csharp.md`·`python.md`의 known-diff, `go.md`의 `--no-messages`)을 입력 결정표의 해당 행으로(A). `typescript.md`의 어댑터·guard 생성, 타입 변경, 도메인 축소를 수정 허용 경로와 입력에 묶음(C). `swift.md`에 호출자 변경을 반환에 적는 문장 추가(C) |
| `references/clean-code.md` | rust-repack 1.0.0 | 「이 기준을 쓰는 자리」 절 추가(F). 주석 언어가 정해지지 않은 경우의 문장(F) |
| `references/adaptation.md` | 없음 | 새로 작성 |
| `scripts/`, `tests/gaps/`, `tests/check_skill.py`, `tests/test_check_skill.py`, `tests/test_near_inputs.py`, `tests/test_outside_view.py`, `tests/test_run_gaps.py` | 없음 | 새로 작성(G). `outside_view.py`는 엔진이 crate에 만드는 `.rust-anything/driver.py`를 불러 기록된 값을 푼다 |
| `tests/evaluation.md`, `tests/check_no_approval_prompts.py`, `tests/test_check_no_approval_prompts.py` | 없음 | 새로 작성. 수용 시험은 상류 `evals/`의 textkit 사례와 `score.py`를 시험 쪽에서 복사해 쓰며, 스킬에 싣지 않는다 |
| `LICENSE` | 상류 `LICENSE-MIT` | 1.0.0의 BeautifulRust 고지 뒤에 덧붙였다 |
| `agents/openai.yaml` | rust-repack 1.0.0 | 설명을 2.0.0에 맞췄다 |

## 1.0.0에서 지운 것

| 지운 것 | 대체 |
|---|---|
| `references/compatibility.md` | 원본 의미의 고정은 `record`·`diff`, 언어별 함정은 `references/languages/`, 테스트 대응은 `record --from-tests`, 연결 경계는 SKILL.md 입력 표의 shim 지정과 절차 4 |
| `references/verification.md` | fmt·clippy·test는 `gate`, 상태 표는 SKILL.md 「반환과 실행 근거」. rust-analyzer MCP의 선택 사용은 뺐다(MCP 등록을 하지 않는다) |
| `tests/fixtures/`, `tests/verify_contract.py` | textkit 수용 시험([evaluation.md](../tests/evaluation.md)) |
| 1.0.0 SKILL.md의 확인 문장(중요한 누락의 확인 등) | 입력 표의 "없으면" 열과 `INCOMPLETE` 반환 |

## 가져오지 않은 것

- 상류 frontmatter(이름 `rust-anything`과 영어 설명).
- MCP 서버(`rust-anything mcp`)와 `rust-anything setup`, 전역 설치 안내.
- 상류 `new-app.md`(원본 없이 새 CLI를 만드는 절차)와 `rust-anything new`·`spec`. 이 스킬은 기존 코드의 동작을 보존하는 변환이고, 그 절차는 사람이 터미널에서 case를 승인해야 진행된다.
- 상류 SKILL.md의 「Which project, and is it worth it」(`projects`, `worth-it`). 어느 프로젝트를 옮길지 고르는 일이라 원본 범위를 입력으로 받는 이 스킬의 앞 단계다.
- 상류 SKILL.md의 「When a port needs a change in rust-anything」. 도구는 고정본이므로 고치지 않고 재현을 반환한다(SKILL.md 「권한 경계」).
- MCP의 응답 전달 규칙(`result`, `detail`, `owner_decision_required`)과 클라우드 세션 설치 안내, 하위 명령 `selftest`·`log`.
- `--agent`로 다른 에이전트 프로세스에 port를 넘기는 방식, `package` 발행, cutover 실행과 `rust/cutover.sh`.
- 태그 `v6.5.0` 이후의 미출시 기능.

## 수용 시험 1회차 뒤 보정 (2026-11-30)

- 영어본 1회차에서 B2가 수정 허용 경로 밖의 원본을 옮기고 wrapper를 두었다. N2는 enable 뒤 gate의 recording 검사가 원본 변경을 잡았다. 그래서 SKILL.md에 세 가지를 더했다. 요청 본문과 입력 블록이 다르면 좁은 쪽을 따른다. 원본의 이름 바꾸기·옮기기·대체 사본을 금지한다. enable 뒤에는 마지막 gate(`gate-final.json`)를 실행한다. 마지막 gate의 recording 보정은 gate가 내는 `fix`(record)를 따른다. 이것은 상류 절차 3 "If `gate` says the recording is stale … record again"의 적용이다.
- 영어본 2회차에서 B2(475줄, 7.7배)와 N2(351줄, 6.1배)가 gate `size`를 넘었다. 1회차 N1·N2는 통과했다. 그래서 SKILL.md에 「`size` 검사가 실패할 때」를 더했다. 내용은 상류 gate 문구 "use the crates `analyze` lists and fold repeated code"와 "over 3x usually means code a crate already provides, or a case handled one by one"를 단계로 풀어 쓴 것이다.

## 한국어 번안 (2026-11-30)

- 영어본 수용 뒤, 상류에서 가져온 영어 산문을 한국어로 번안했다. 대상은 SKILL.md의 절차, `references/whole-app.md`, `references/languages/*.md` 10개다. 한국어 계약, 입력 결정표, 클린코드 후단, 이 파일, `clean-code.md`, `tests/`는 원래 한국어라 그대로다.
- 번안은 Antigravity CLI(agy) 워커가 했다. 코드블록, 인라인 코드, 명령, 플래그, 경로, URL, 제목 수준, 표 모양은 영어본과 기계로 대조해 같다. 산문은 새 맥락 검토자가 영어본과 대조해 누락과 뜻 변경을 고쳤다.
- gate, port, crate, shim, lift, front door, fallback, replay, case 같은 rust-anything 용어는 영어로 두었다. 상류 문서와 CLI 출력에 그 말이 그대로 나오기 때문이다.
- 상류 원문과 한 줄씩 맞춰 볼 때는 위 「출처」의 고정 원문을 「파일별 표」와 함께 본다.

## 상류 6.5.0 동기화 (2026-12-29, 2.1.0)

상류 `skills/rust-anything/`의 `v5.0.2..v6.5.0` 차이(14개 파일)를 옮겼다. 상류를 그대로 옮긴 것이 아니라 이 스킬의 계약에 맞춰 정한 것은 다음과 같다.

| 정한 것 | 이유 |
|---|---|
| 「gate 판정 읽기」를 새로 둠 | 6.5.0의 gate 검사는 `passed: true`이면서 `outcome`이 `not_run`·`unsupported`·`warning`일 수 있다(상류 `src/gate.rs`의 `Check::unsettled`). 2.0.0은 `passed`만 읽어 실행하지 않은 검사를 통과로 적을 수 있었다. 첫 gate의 `tests`는 비교할 기준선이 없어 늘 `not_run`이므로 모든 `outcome`이 `passed`일 것을 요구하지는 않는다 |
| 클래스만 비교하는 언어에서 `record --messages`를 기본으로 함 | 상류 기본은 Go, C, Swift만 오류 텍스트를 비교한다. 이 스킬의 보존 계약은 오류 메시지를 포함한다 |
| 판정 완화를 결정표의 한 행으로 묶음 | 상류는 플래그마다 대화로 허용을 확인한다. 이 스킬은 입력에 이름이 있는 것만 쓴다 |
| 새 맥락의 검토를 필수 검사에서 뺌 | 상류는 다른 모델이나 새 에이전트의 검토를 요구한다. 호스트에 따라 할 수 없으므로 못 하면 `NOT_RUN`으로 적는다 |
| `record --from-tests`를 원본 수정 허용에 묶음 | 실행하는 동안 원본 파일이 바뀐다 |
| 클린코드 후단에 `equiv`를 더함 | 정리 전후의 port를 새 입력으로 직접 비교한다. TS/JS N-API와 PyO3에서만 된다 |
| `enable`의 선행 조건을 `gate-clean.json`의 PASS로 못박음 | 6.5.0 실측에서 정리 뒤 `size`가 실패한 port가 `enable` 뒤에는 통과했다. 원본에 들어간 블록이 원본의 줄 수로 세어졌다 |
| `python.md`에 `KeyError` 메시지 항목을 더함 | 상류에 없는 문장이다. `record --messages`로 기록한 단위에서 실측했다 |
| `c.md`의 "case를 손으로 제거" 지시를 없앰 | 상류가 금지로 바꿨다. `gate`가 손댄 recording을 실패로 처리한다 |

「한국어 번안」 절의 기계 대조와 새 맥락 대조는 2.0.0의 영어본에 대한 기록이다. 2.1.0에서 더한 문장은 상류 영어 원문에서 바로 번안했고, 코드블록만 기계로 대조했다.

2.1.0의 확인 범위: 상류 `evals/py-textkit` 한 건을 스킬을 고친 에이전트가 직접 이식해 상류 채점기로 확인했다(호출자 변경 없음, held-out 45/45 일치, gate 통과). `tests/evaluation.md`의 새 세션 수용 시험(N1, N2, B1~B3, B5~B8)은 2.1.0으로 아직 실행하지 않았다. 2.0.0의 통과를 2.1.0의 통과로 읽지 않는다.

## 빈틈 시험 뒤 보강 (2027-01-01, 2.2.0)

상류의 고정과 번안한 원문은 2.1.0과 같다. 일부러 틀리게 옮긴 port와 연결을 돌려 본 빈틈 시험(`tests/gaps/`, Python·TypeScript·Go, 162줄)에서 48줄이 아무 알림 없이 지나갔다. 꼴마다 조건을 더하지 않고, gate가 비교하지 않는 것이 무엇인지에서 출발해 닫았다.

| 정한 것 | 이유 |
|---|---|
| 절차 3c의 near_inputs | `fuzz`와 held-out은 상수의 ±1까지만 보고, 밑줄·부호가 든 숫자 글이나 섞인 길이의 긴 목록을 잘 만들지 않는다. 비교는 엔진에 맡기고 `fuzz --generator`로 입력만 더한다. 스크립트의 `STRAYS`(`record`가 타입과 상관없이 넣는 값), `MAP_KEYS`(맵에 쓰는 키), `TAKES_ANY`(`bridge`가 적는 타입 글)는 6.5.0에서 잰 것이라 판을 올리면 다시 잰다. 기록된 값의 수로 타입을 추정하지 않는다: 합집합의 한쪽에서 본 값으로 다른 쪽의 리터럴을 열어 옳은 port를 틀렸다고 했다 |
| 절차 3c의 outside_view | gate는 반환값·오류·인자·표준 출력만 비교한다. 다른 함수를 거친 파일 쓰기, 모듈 상태, 동일성, 오류의 속성, 담아 둔 함수는 알림도 없이 통과했다 |
| 바뀌는 상수는 스크립트가 판정하지 않고 에이전트가 읽음 | 값을 바꾸는 코드를 모양으로 찾으면 모르는 꼴에서 조용히 통과한다. 스크립트는 함수가 읽는 이름만 알린다 |
| `enable` 바로 전에 `confidence` 확인 | `enable`은 gate 뒤에 바뀐 port와 `size`의 실패에 알림만 내고 진행한다(실측) |
| 결정표에 「반환값 밖의 차이」를 더함 | 상태나 동일성은 port로 고칠 수 없으므로 원본에 남길지 차이를 받아들일지는 입력의 결정이다 |
| 한계 세 가지를 반환 항목에 넣음 | Go의 분기와 부작용, 선언된 타입 밖의 인자는 스킬이 검사할 방법이 없다 |
| 보존 계약의 「맞출 입력의 범위」 | 범위가 없을 때 수용 시험 예행의 수행자 둘이 요청의 "any input"을 타입 밖의 값까지로 읽어 언어의 형 변환을 옮겼고 `size`를 넘었다(271줄, 436줄). 규칙을 절차 2에만 적었을 때는 다시 넘거나(457줄), 범위는 지켰지만 범위 밖의 차이 때문에 `INCOMPLETE`로 반환했다. 그래서 계약에 두고 상태와의 관계를 적는다. 선언된 타입대로 옮긴 같은 단위는 96줄로 모든 검사를 통과했다. 범위 밖의 차이는 실제 답과 함께 반환에 적는다 |
| 런타임은 `PATH`, 저장소의 설정, 입력이 가리키는 것만 씀 | 예행의 수행자가 `PATH`에 없는 Go를 다른 프로젝트의 폴더에서 찾아 이식했다. 사용자의 환경에서는 그 결과가 돌지 않는다. 찾은 것을 쓰지 말라고만 했을 때는 다른 수행자가 쓰지는 않으면서도 디스크 전체를 뒤졌으므로, 찾아보지도 않게 했다 |
| enable 허용은 `enable` 명령에만 미침 | 같은 수행자가 `enable`이 지원하지 않는 Go에서 원본을 손으로 쓴 wrapper로 바꿨다. 그 연결은 gate가 확인하지 못한다 |
| 유니코드 판 차이는 맞추지 않고 한계로 적음 | 판 사이에 바뀐 글자에서는 원본의 답도 실행기 판에 따라 달라진다. 맞추려면 단위마다 글자 표가 들어간다(옳은 port가 236줄에서 255줄로 늘어 `size` 한도를 넘었다) |
| `tests/check_skill.py` | 문서의 링크, CLI 명령과 플래그, 버전 표기가 고정 CLI와 맞는지 기계로 본다 |

2.2.0의 확인 범위: 세 언어의 빈틈 시험([evaluation.md](../tests/evaluation.md#빈틈-시험))이다. 나머지 언어에서는 3c의 명령을 돌려 보지 않았다. 새 세션 수용 시험의 결과는 스킬에 적지 않고 과업 기록에 둔다.
