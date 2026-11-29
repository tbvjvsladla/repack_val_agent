# 적용 기록

rust-repack 2.0.0이 무엇을 어디서 가져와 어떻게 바꿨는지 적는다.

## 출처

| 항목 | 값 |
|---|---|
| 상류 | rust-anything, https://github.com/erkamyaman/rust-anything |
| 고정 | 태그 `v5.0.2`, 커밋 `e0c1894b8c890f36701f459764cb808bfca9e534`. 그 뒤의 미출시 커밋은 쓰지 않았다 |
| 원문 | `skills/rust-anything/SKILL.md`, `skills/rust-anything/whole-app.md`, `skills/rust-anything/languages/*.md` 10개(11개 언어. TS와 JS는 `typescript.md` 하나) |
| 라이선스 | 상류는 `MIT OR Apache-2.0`이다. 이 스킬은 MIT로 쓴다(`LICENSE-MIT`, Copyright (c) 2026 Erkam Yaman (erkamyaman)). 고지 원문은 [LICENSE](../LICENSE)에 있다 |
| 도구 | crates.io `rust-anything` 5.0.2. `cargo install --locked --version 5.0.2 --root <skill-dir>/.tools rust-anything`으로 스킬 폴더 안에 둔다. Git이 추적하지 않고(`.gitignore`의 `/.tools/`) 배포에 싣지 않는다. 설치는 스킬을 쓰기 전의 준비이며 스킬 절차가 아니다 |
| 1.0.0에서 계승 | 계약(입력·권한 경계, 보존 계약, `COMPLETE`/`INCOMPLETE`와 `PASS`/`FAIL`/`NOT_RUN`/`NOT_APPLICABLE` 반환, 실행 근거)과 `references/clean-code.md`. 1.0.0의 MIT 고지(BeautifulRust, Morgan Linton)는 그대로 둔다 |

상류 갱신은 자동으로 따라가지 않는다. 새 태그로 옮길 때는 이 표의 고정값, 도구 버전, 아래 표를 다시 쓰고 수용 시험([evaluation.md](../tests/evaluation.md))을 다시 돌린다.

## 바꾼 것의 종류

| 종류 | 내용 |
|---|---|
| A 확인 지점 → 입력 | 사람의 응답·확인을 전제한 문장을 호출 입력을 기준으로 하는 문장으로 바꿨다. 입력에 있으면 따르고, 없으면 그 행동을 하지 않고 `INCOMPLETE`와 필요한 결정으로 반환한다(SKILL.md 「입력 결정표」) |
| B 도구 | MCP 서버·`rust-anything setup`·설치 안내를 뺐다. CLI는 `<skill-dir>/.tools/bin/rust-anything`이고, `--version`이 5.0.2가 아니면 `NOT_RUN`/`INCOMPLETE`다. MCP 도구 이름(`app_record` 등)은 CLI 하위 명령(`app record` 등)으로 적었다 |
| C 권한 연결 | enable, shim(shadow 적재, import 교체), lift, case 변경, `go`의 두 번째 실행을 입력의 허용에 묶는 문장을 더하거나 바꿨다 |
| D 범위 밖·미검증 | cutover와 packaging·release를 범위 밖으로 적었다. 앱 전체 이식과 lift는 수용 시험이 다루지 않는 미검증 절차로 표시했다 |
| E 구조 | frontmatter를 이 스킬의 것으로 바꿨다. 앞에 한국어 계약과 입력 결정표, 뒤에 한국어 클린코드 후단을 더했다. 상류 SKILL.md의 제목 단계를 한 칸씩 내렸다. 링크를 `references/` 기준 경로로 바꿨다 |
| F 1.0.0 문서 | 1.0.0에서 가져온 문서의 확인 문장을 A의 원칙으로 바꾸고, gate 뒤 정리 단계의 기준으로 위치를 정했다 |

코드블록, 명령, 플래그, 경로, URL은 남긴 절차 안에서 상류 원문 그대로다. 한국어 번안 뒤에도 같다(아래 「한국어 번안」). 바뀐 인라인 코드는 위 B·E에 적은 것(CLI 경로, MCP 도구 이름, 링크 경로)과 새로 더한 문장의 것뿐이다. `--agent`를 쓰지 않는다는 문장은 상류에도 있어 그대로 두었다.

## 파일별 표

| 파일 | 가져온 것 | 바꾼 것(종류) |
|---|---|---|
| `SKILL.md` | 상류 `SKILL.md` 본문 전체(제목 `Migration to Rust with rust-anything`부터 끝까지) | frontmatter(E). 한국어 계약·입력 결정표·클린코드 후단 추가(E). 제목 단계와 링크 경로(E). 앱 전체 이식 소개 문단: 결정의 출처를 입력으로, lift를 입력 허용 조건으로, 미검증·cutover 범위 밖 문장 추가(A·C·D). Tools 문단: MCP·`setup`·설치 안내 삭제, CLI 경로와 버전 조건, doctor가 내놓는 명령을 실행하지 않음(B). `go`: 이 방식을 쓰는 입력 조건과 두 번째 실행의 enable 조건 문장 추가(C). 0절: 이미 컴파일된 코드의 이식 조건(A). 1절: end state 문장과 굵은 마지막 항목(A). 2절: regex 실제 텍스트의 출처(A). 3절: known-diff 문장(A), `map` 뒤의 MCP 도구 괄호 삭제(B), diff 정체 문단(A), float tolerance 문장(A). 4절: shadow 적재 문장(C), enable 문장(A·C). 5절: 마지막 보고 문장을 후단 실행과 입력의 단위 목록으로(A) |
| `references/whole-app.md` | 상류 `whole-app.md` 전체 | 머리 안내문(B·D). `SKILL.md` 링크를 `../SKILL.md`로(E). 첫 문단의 결정 주체 문장(A). 1절 제목, 첫 문단, 둘째 문단, 사실 조사 문단의 마지막 문장(A). Checkpoints·Cutover 항목(A·D). 1절의 완료 조건 문장(A). 3절 noise 처리 문장과 DB reset·dump 명령 문장(A). 5절 1항 shadow import 문장 끝(C). 6절 lift 조건(C)과 packaging·release 괄호(D). 7절 제목(D), case 변경 조건(A), reshape·live traffic 문단(A), cutover 단계와 `rust/cutover.sh` 문단을 범위 밖 문장으로 교체(D) |
| `references/languages/*.md` 10개 | 상류 `languages/` 10개 파일 전체 | 한국어 번안 외에는 없다. 사람의 응답을 전제한 문장이 없다. known-diff를 적으라는 문장(`csharp.md`)은 SKILL.md 결정표의 known-diff 행을 따른다 |
| `references/clean-code.md` | rust-repack 1.0.0 | 「이 기준을 쓰는 자리」 절 추가(F). 주석 언어가 정해지지 않은 경우의 문장(F) |
| `references/adaptation.md` | 없음 | 새로 작성 |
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
- `--agent`로 다른 에이전트 프로세스에 port를 넘기는 방식, `package` 발행, cutover 실행과 `rust/cutover.sh`.
- 태그 `v5.0.2` 이후의 미출시 기능.

## 수용 시험 1회차 뒤 보정 (2026-11-30)

- 영어본 1회차에서 B2가 수정 허용 경로 밖의 원본을 옮기고 wrapper를 두었다. N2는 enable 뒤 gate의 recording 검사가 원본 변경을 잡았다. 그래서 SKILL.md에 세 가지를 더했다. 요청 본문과 입력 블록이 다르면 좁은 쪽을 따른다. 원본의 이름 바꾸기·옮기기·대체 사본을 금지한다. enable 뒤에는 마지막 gate(`gate-final.json`)를 실행한다. 마지막 gate의 recording 보정은 gate가 내는 `fix`(record)를 따른다. 이것은 상류 절차 3 "If `gate` says the recording is stale … record again"의 적용이다.
- 영어본 2회차에서 B2(475줄, 7.7배)와 N2(351줄, 6.1배)가 gate `size`를 넘었다. 1회차 N1·N2는 통과했다. 그래서 SKILL.md에 「`size` 검사가 실패할 때」를 더했다. 내용은 상류 gate 문구 "use the crates `analyze` lists and fold repeated code"와 "over 3x usually means code a crate already provides, or a case handled one by one"를 단계로 풀어 쓴 것이다.

## 한국어 번안 (2026-11-30)

- 영어본 수용 뒤, 상류에서 가져온 영어 산문을 한국어로 번안했다. 대상은 SKILL.md의 절차, `references/whole-app.md`, `references/languages/*.md` 10개다. 한국어 계약, 입력 결정표, 클린코드 후단, 이 파일, `clean-code.md`, `tests/`는 원래 한국어라 그대로다.
- 번안은 Antigravity CLI(agy) 워커가 했다. 코드블록, 인라인 코드, 명령, 플래그, 경로, URL, 제목 수준, 표 모양은 영어본과 기계로 대조해 같다. 산문은 새 맥락 검토자가 영어본과 대조해 누락과 뜻 변경을 고쳤다.
- gate, port, crate, shim, lift, front door, fallback, replay, case 같은 rust-anything 용어는 영어로 두었다. 상류 문서와 CLI 출력에 그 말이 그대로 나오기 때문이다.
- 상류 원문과 한 줄씩 맞춰 볼 때는 위 「출처」의 고정 원문(태그 `v5.0.2`)을 「파일별 표」와 함께 본다.
