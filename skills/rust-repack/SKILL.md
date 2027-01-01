---
name: rust-repack
description: "다른 언어(TypeScript·JavaScript, Python, C, Go, Ruby, Java, Kotlin, PHP, C#, PowerShell, Swift)의 코드나 기존 Rust 코드를 외부 동작을 보존하는 Rust 클린코드로 옮긴다. 스킬 폴더에 고정한 rust-anything 6.5.0 CLI의 record·diff·gate 루프로 원본 동작을 기록해 맞추고(단위 이식, batch, bench, shadow/enable, 앱 전체 이식), gate 통과 뒤 이름·타입·책임을 정리해 gate를 다시 통과시킨다. 허용은 호출 입력으로만 받으며, 입력에 없는 행동은 하지 않고 INCOMPLETE로 반환한다. Rust 이식·마이그레이션, Rust 클린코드 변환 요청에 사용한다."
license: MIT
metadata:
  version: "2.2.0"
---

# Rust Repack

원본 코드를 외부 동작을 보존하는 Rust로 옮기고, 확인할 수 있는 실행 근거를 반환한다. 순서는 **충실 번역 → gate PASS → 이름·타입·책임 정리 → 재-gate PASS**다. 동작의 기준은 rust-anything가 기록한 원본의 결과다. 단순 구문 번역이나 주석 감축을 목표로 삼지 않는다.

이 문서는 세 부분으로 이뤄진다.

- 계약(한국어): 입력, 권한 경계, 도구, 보존 계약, 반환과 실행 근거, 입력 결정표.
- 절차: rust-anything 6.5.0(태그 `v6.5.0`) 스킬 원문을 이 계약에 맞춰 옮기고 한국어로 번안한 것이다(3c는 이 스킬에서 더했다). 무엇을 바꿨는지는 [adaptation.md](references/adaptation.md)에 있다.
- 클린코드 후단(한국어): gate 뒤의 정리와 재-gate.

아래에서 `<skill-dir>`은 이 SKILL.md가 있는 폴더다. `<repo>`는 원본 범위를 담은 저장소 루트이고 작업 루트다.

## 첫 명령 전에

- 이 문서를 끝까지 읽는다. 길어서 한 번에 다 나오지 않으면 나눠 읽는다. 그 전에는 요청과 원본을 읽는 것 말고 다른 명령을 실행하지 않는다.
- 작업 루트, `<skill-dir>`, 입력이 가리키는 곳 밖을 뒤지지 않는다. 언어 런타임이 `PATH`, 저장소의 설정, 입력이 가리키는 곳에 없으면 없는 것이다. `find /`, `ls /usr/local`, `which -a`처럼 다른 곳에 있는지 보는 명령을 실행하지 않는다. 찾아도 쓸 수 없고, 빠진 입력으로 적으면 된다.
- 설치하지 않는다. 입력이 허용하지 않은 파일을 고치지 않는다.

## 입력

호출 입력(요청 본문과 입력 블록)에서 읽는다. 대상 저장소의 파일·호출부·테스트로 확인할 수 있는 사실은 직접 확인한다. 스스로 범위를 넓히지 않는다.

| 입력 | 내용 | 없으면 |
|---|---|---|
| 요청 종류 | 변환(이식·리팩토링) 또는 검토·설명 | 변환하지 않는다. 원본을 읽고(도구는 쓰기 없는 `analyze <repo> --json`까지) 검토만 최종 응답으로 반환한다 |
| 원본 범위 | 옮길 파일·디렉터리·단위 | 변환하지 않는다. 빠진 입력을 반환한다 |
| 출력 경로 | Rust crate를 둘 곳(`bridge`의 기본은 `<repo>/rust/<name>`, 다른 곳은 `-o`) | 변환하지 않는다. 빠진 입력을 반환한다 |
| 수정 허용 경로 | 쓸 수 있는 파일·폴더. 원본 파일은 여기에 이름이 있어야 바꿀 수 있다 | 출력 경로와 반환 파일 `PORTING.md`만 쓴다 |
| 보호 경로 | 바이트가 그대로여야 하는 파일(호출자, 예제, 원본 테스트 등) | 없음. 그래도 원본·호출자 파일은 아래의 허용 없이 바꾸지 않는다 |
| shim 지정 | 연결 코드의 파일·호출 계약·환경. 호출자가 원본 대신 Rust를 부르게 하는 모든 편집(import 교체, 원본 파일을 wrapper로 바꾸기, shadow 적재)이 여기에 든다 | 연결 코드를 쓰지 않는다. 연결되지 않은 경계와 필요한 결정을 반환한다 |
| lift 허용 | 앱 전체 이식의 `app lift` | lift하지 않는다 |
| toolchain | Rust 버전·edition·target·feature·허용 의존성, 원 언어 런타임 | 대상 저장소의 설정과 `PATH`에 있는 것을 쓴다. 설치하지 않고, 거기 없으면 다른 곳을 찾아보지 않는다 |
| 결정 값 | 단위 목록, 단위별 end state, enable 허용과 대상 파일, known-diff·float tolerance를 비롯한 판정 완화의 사전 허용, 원본이 바뀌었을 때 따를지 | 아래 「입력 결정표」를 따른다 |

요청 본문과 입력 블록이 같은 것을 다르게 정하면 좁은 쪽을 따른다. 예를 들어 요청이 원본 파일 수정을 허락해도 입력 블록의 수정 허용 경로에 그 파일이 없으면 바꾸지 않는다.

입력에 없는 행동은 하지 않는다. 그 범위는 `INCOMPLETE`와 사유, 필요한 결정(무엇을 입력으로 주면 되는지)으로 반환한다. 포괄적인 진행 지시("go-ahead", "끝까지 하라")는 중간에 멈추지 말라는 뜻이다. 결정표의 개별 허용(enable, shim, lift, 원본 편집, known-diff, float tolerance, 그 밖의 판정 완화)을 대신하지 않는다.

원본이 이미 Rust면 rust-anything의 단위 루프(record·diff·gate)는 적용되지 않는다(Rust를 원 언어로 받지 않는다). 이때는 기존 테스트와 `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`를 정리 전후의 기준으로 삼아 「클린코드 후단」의 정리만 한다. `repack-evidence/`의 gate 파일은 `NOT_APPLICABLE`이다. 기존 테스트가 동작을 고정하지 못하면 정리하지 않고 `INCOMPLETE`와 필요한 결정(동작의 기준)을 반환한다.

## 권한 경계

- 전역 설치, `rust-anything setup`, MCP 등록(`rust-anything mcp`), toolchain·런타임 설치, 전역 설정 변경, `package` 발행, 배포, cutover, 원본 삭제, 미지정 shim을 변환 권한에서 추론하지 않는다.
- 쓰기는 수정 허용 경로, 출력 경로, `PORTING.md`, 호출자가 허용한 임시 폴더(`$TMPDIR`) 안에서만 한다. 도구가 쓰는 파일(`analyze -o`, `report`, 빌드 캐시)도 같다. 캐시·홈 폴더를 쓸 수 없으면 `$TMPDIR` 아래로 돌린다(`CARGO_HOME`, `CARGO_TARGET_DIR`).
- 보호 경로의 바이트를 바꾸지 않는다.
- 수정 허용 경로에 없는 원본 파일은 내용을 바꾸지 않고, 이름을 바꾸거나 옮기거나 지우지 않는다. 그 자리에 다른 파일을 두지도 않는다(예: 원본을 `*_original.*`로 옮기고 wrapper를 두는 것). 원본의 사본을 새로 만들어 기록·연결에 쓰는 것도 같다.
- enable 허용은 `rust-anything enable`을 그 파일에 실행해도 된다는 뜻이다. 그 명령은 TS/JS, Python, PowerShell만 지원한다. 그 밖의 언어에서 원본을 wrapper로 바꾸는 것은 shim이며, enable 허용이나 원본 파일의 수정 허용으로 대신하지 않는다.
- 요청이 "호출자가 Rust로 돌게 하라"고 해도, enable 허용이나 shim 지정이 없으면 연결하지 않는다. crate를 만들고 gate까지 한 뒤, 연결되지 않은 경계와 필요한 결정(enable 허용 또는 shim 지정)을 `INCOMPLETE`로 반환한다.
- port를 `--agent`로 다른 에이전트 프로세스에 넘기지 않는다. 이 스킬을 실행하는 에이전트가 port를 쓴다.
- rust-anything 자체를 고치거나 다시 빌드하지 않는다. 생성된 glue나 검사가 틀렸다고 판단되면 재현 명령과 출력을 반환에 적고, 그 단위는 `INCOMPLETE`로 둔다.
- 대상 저장소의 `known-diffs.jsonl`, `known-failures.txt`, `[[size]]` 결정, `proved_dependencies`, `gate-settings.json`의 budget, `rust/obligations-*.toml`은 소유자의 결정이다. 입력에 그 항목이 있을 때만 쓴다.
- Rust 버전·비동기 런타임·바인딩 기술을 임의로 고정하지 않는다. 의존성은 허용 범위에서만 더한다.
- 같은 실패가 새 근거 없이 되풀이되거나 필요한 권한·정보가 없으면 부분 산출물을 보존하고 멈춘다.

## 도구

- CLI는 `<skill-dir>/.tools/bin/rust-anything` 하나다. crates.io의 rust-anything 6.5.0을 이 폴더에 고정 설치한 것이다. 설치는 이 스킬을 쓰기 전의 준비이며, 이 스킬은 설치하지 않는다.
- 첫 도구 호출 전에 `<skill-dir>/.tools/bin/rust-anything --version`을 실행한다. 파일이 없거나 출력이 `rust-anything 6.5.0`이 아니면 도구가 필요한 검사(analyze, bridge, record, build, diff, bench, gate, enable 등)는 모두 `NOT_RUN`이고 결과는 `INCOMPLETE`다. 다른 `rust-anything`(PATH, `~/.cargo/bin`), 새 설치, 손으로 쓴 crate·비교 스크립트 같은 수동 대체로 진행하지 않는다. 확인한 경로와 출력을 반환에 적는다.
- 아래 절차의 명령에 나오는 `rust-anything`은 이 경로다. 명령마다 `PATH="<skill-dir>/.tools/bin:$PATH"`를 앞에 두고(셸 상태가 이어지는 환경이면 한 번 `export`), `command -v rust-anything`이 이 경로인지 확인한 뒤 원문 명령을 그대로 쓴다.
- 원 언어 런타임과 cargo는 `PATH`, 대상 저장소의 설정, 입력이 가리키는 것만 쓴다. 거기 없으면 없는 것이고, 그 단위의 record 이후 단계는 `NOT_RUN`, 결과는 `INCOMPLETE`다. 무엇이 없는지는 `rust-anything doctor`로 확인한다. 디스크의 다른 곳(`/`, 홈 폴더, 설치 폴더, 다른 프로젝트, 임시 폴더)에 있는지 `find`나 `ls`로 찾아보지 않는다. 거기 있는 것은 누가 무엇을 위해 둔 판인지 모르고, 사용자의 환경에서는 여전히 돌지 않아 찾아도 쓸 수 없다. doctor나 `gate`의 `fix`가 설치·전역 설정 변경이면 실행하지 않고 반환에 적는다. 기록·비교할 수 없는 단위의 port를 손으로 쓰지 않는다.
- `<skill-dir>/scripts/`의 세 스크립트는 절차 3c의 보조 검사다. gate를 대신하지 않고 더하는 것이며, 저장소의 파일을 바꾸지 않는다. 다만 원본과 port의 코드를 실제로 돌린다(절차 3c의 막는 범위). `python3`(3.11 이상, Python이 아닌 단위에서도)와, TS/JS 단위에서는 `node`가 필요하다. 없으면 그 검사는 `NOT_RUN`이고 결과는 `INCOMPLETE`다.

## 보존 계약

### 맞출 입력의 범위

아래 계약은 두 가지 입력에 대한 것이다. 선언된 타입의 값(선언이 없으면 `record`가 뽑는 값)과, 원본의 테스트·예시·호출자가 실제로 넘기는 값이다.

- 요청이 "어떤 입력에도"라고 해도 이 범위로 읽는다. 들어온 것을 그대로 넘기는 호출자(JSON을 읽어 부르는 프로그램 등)는 넘길 수 있는 값이 아니라 그 예시와 테스트에 있는 값으로 본다.
- 이 둘에 없는 값은 범위 밖이다. 흔한 것은 선언된 타입이 아닌 값, 짝 없는 surrogate, 실행기와 Rust의 유니코드 판 사이에 바뀐 글자, 스택이 바닥날 만큼 깊은 중첩, 개수가 틀린 인자다. 예시나 테스트에 실제로 있으면 범위 안이다. 범위 밖의 값을 받으려고 원본의 타입 선언이나 매개변수를 `any`·`serde_json::Value`로 바꾸지 않고, 다루는 코드를 port에 쓰지 않는다. 원 언어의 런타임을 다시 만들게 되어 `size`를 넘고, 연결까지 가지 못한다.
- 범위 밖의 차이는 상태(`COMPLETE`, `INCOMPLETE`)를 바꾸지 않는다. 대신 숨기지 않는다. 요청의 말이 범위보다 넓으면 상태 바로 다음 줄에 그 요구를 어디까지 채웠고 어떤 호출에서 다른지 실제 답으로 적는다. 오류 없이 값만 달라지는 것부터 적는다.
- 입력이 범위 밖의 값을 이름을 대어 요구하면(예: `null`, 짝 없는 surrogate) 범위 안이다.

### 지킬 것

- 호출자의 API와 외부 계약(공개 이름, 인자, 직렬화 키와 순서, CLI 옵션, stdout·stderr 바이트, 종료 코드, 오류의 종류와 메시지, 부작용과 그 순서)을 보존한다.
- port는 버그까지 보존한다. 드문 입력, 알려진 버그, 불편한 계약도 입력의 허용 없이 바꾸지 않는다.
- 불일치는 port를 고쳐 없앤다. recording(`cases.jsonl`), 원본 테스트, 정답, 허용 오차, 지원 범위를 새 구현에 유리하게 바꾸지 않는다. `cases.jsonl`과 `recorded-from.json`을 손으로 고치거나 지우지 않는다. 이 둘을 쓰는 것은 `record`뿐이다.
- 원본 주석은 조사의 단서이지 정답이 아니다. 실행하지 못한 동작과 모르는 동작을 검증된 사실로 채우지 않는다.
- 원본을 지우지 않는다.
- 이 범위 안에 재현할 수 없는 런타임 의미나 외부 계약이 있으면 범위를 더 줄여 성공으로 처리하지 않는다. 차이와 필요한 결정을 반환한다.

## 반환과 실행 근거

변환 요청이면 결과가 `INCOMPLETE`여도 작업 루트의 `PORTING.md`에 아래를 쓰고, 최종 응답에 상태와 그 경로, 요지를 적는다. 검토·설명 요청이면 파일을 쓰지 않고 최종 응답으로만 반환한다.

- `COMPLETE` 또는 `INCOMPLETE`와 그 범위.
- 단위마다: unit id, end state, crate 경로, 원본 함수와 Rust 함수의 대응, 원본 테스트의 대응(`record --from-tests`), case 수와 `diff` 결과(N/N), `bench` 판정, `gate` 결과(`say` 원문, `outcome`이 `passed`가 아닌 검사의 이름·`outcome`·사유, `comparison`)와 `repack-evidence/`의 근거 파일, 절차 3c의 결과(명령과 씨앗, 끝 코드, near_inputs에서 연 자리, 찾은 것과 처리, `Not looked at` 줄, 상수마다 확인한 곳), 클린코드 후단에서 바꾼 것(또는 바꾸지 않았거나 되돌린 사유).
- 연결 상태: enable·shadow·shim을 했는지와 바뀐 파일, 아직 연결되지 않은 경계.
- 보존한 외부 계약·특이 동작, 남은 차이와 위험(known-diff, regex·Unicode, 오류 메시지 등). `bridge`가 원본에 남긴 함수와 그 사유, `record`가 어떤 입력으로도 닿지 못했다고 한 줄을 포함한다.
- 검사가 말할 수 없는 것 세 가지(연결했으면 사용자가 겪을 수 있는 일로 최종 응답에도 적는다):
  - 기록이 닿지 못한 분기의 목록. Python과 TS/JS는 gate의 `coverage`가 알리고, 다른 언어는 원본을 읽어 적는다.
  - 파일·네트워크·프로세스·모듈이나 패키지의 변수를 바꾸는 곳의 목록(원본과 그것이 부르는 함수를 읽어 적는다)과, port가 같은 일을 하는지.
  - 맞출 입력의 범위 밖에서는 원본과 다르다는 것. 선언된 타입 밖의 인자(타입의 하위 class, 기본값 자리의 `null` 포함), 짝 없는 surrogate, 원본 실행기와 Rust의 유니코드 판 사이에 바뀐 글자(두 판을 적는다)가 그렇다. 셋을 하나씩 원본과 port에서 불러 실제 답을 나란히 적는다.
- 실제 명령, 작업 경로, `rust-anything --version` 출력, toolchain, 종료 코드, 원시 근거 위치.
- 항목별 `PASS` / `FAIL` / `NOT_RUN` / `NOT_APPLICABLE`과 사유.
- 필요한 결정: 입력에 없어 하지 않은 행동마다 무엇을 입력으로 주면 되는지.
- 미검증: 앱 전체 이식([whole-app.md](references/whole-app.md))이나 lift를 썼다면, 그 결과는 이 스킬의 수용 시험이 다루지 않는 미검증 절차의 결과다.
- 남은 일과 재개 조건.

`COMPLETE`는 다음을 모두 만족할 때만이다. 입력의 단위마다 `diff`가 N/N이고 `gate`가 아래 「gate 판정 읽기」의 PASS다(클린코드 후단 뒤 포함). 마지막 `src/port.rs`에서 절차 3c를 마쳤고, 남은 찾은 것이 없거나 3c의 예외, 입력에서 정한 차이뿐이다. 요청한 연결(호출자가 Rust로 도는 것 등)이 허용 안에서 이뤄졌다. 필수 검사에 `FAIL`이나 `NOT_RUN`이 없다. `COMPLETE`는 이번 범위(입력의 단위와 「맞출 입력의 범위」)의 변환과 검사의 완료만 뜻한다. 성능 향상, 실제 호스트 통합, 배포 성공을 검사 없이 주장하지 않는다. 기계 검사 통과와 이름·구조·설명의 적절성 판단을 구분한다.

## 입력 결정표

rust-anything 원문은 여러 곳에서 사람의 확인을 전제한다. 이 스킬은 그 자리를 호출 입력의 값으로 바꾼다. 입력에 있으면 따르고, 없으면 그 행동을 하지 않는다. 스킬은 스스로 허용을 만들지 않는다.

| 원문의 확인 지점 | 받는 입력 | 입력에 없으면 |
|---|---|---|
| 계획 (절차 1) | 단위 목록 | `analyze` 계획만 반환하고 bridge하지 않는다. `INCOMPLETE`, 필요한 결정: 단위 목록과 단위별 end state |
| end state (절차 1) | 단위별 `replace`/`bindings`/`scaffold` | 그 단위를 bridge하지 않는다 |
| 다음 단위 (절차 5) | 단위 목록이 이번 호출의 범위다 | 목록 밖의 단위는 시작하지 않는다 |
| known-diff (절차 3) | 함수·인자·사유를 적은 사전 허용 | `known-diffs.jsonl`에 쓰지 않는다. 불일치로 두고 `INCOMPLETE` |
| 반환값 밖의 차이 (절차 3c) | 함수와 차이를 적은 사전 허용, 또는 원본에 남길 함수 | 그 함수를 연결하지 않고 원본에 남긴다(나머지만 `enable --only <fn>`). `INCOMPLETE`, 필요한 결정: 차이를 받아들일지, 원본에 남길지 |
| enable (절차 4) | enable 허용과 대상 파일 | enable하지 않는다(`go`의 두 번째 실행 포함). 요청이 호출자가 Rust로 돌기를 요구하면 `INCOMPLETE`, 필요한 결정: enable 또는 shim |
| diff 정체 (절차 3) | 없음 | 편집을 멈추고 남은 불일치를 반환한다. `INCOMPLETE`, 필요한 결정: 빠진 규칙, 또는 원본에 남길 함수 |
| float tolerance (절차 3) | 허용 오차 수치 | 정확한 일치를 요구한다. `--float-tolerance`를 쓰지 않는다 |
| 그 밖의 판정 완화 (절차 5) | 플래그나 결정의 이름, 대상 crate, 사유 | 쓰지 않는다. 실패한 검사를 그대로 두고 `INCOMPLETE`, 필요한 결정: 그 검사의 `owner_options` |
| 원본의 답이 바뀜 (절차 3) | port가 새 동작을 따를지 | 다시 기록하지 않고 port도 바꾸지 않는다. `drift`의 목록과 함께 `INCOMPLETE` |
| case 줄이기 (절차 3b) | `cases --minimize --write` 허용 | 목록만 반환에 적는다 |
| obligations의 waive·attest·bind (앱 전체 이식) | 항목별 id와 사유 | 실행하지 않는다. 남은 항목을 필요한 결정으로 반환한다 |

원문의 다른 자리도 같은 원칙을 따른다. 앱 전체 이식의 결정, noise case의 처리, DB reset·dump 명령, `--dumped`, case 변경, reshape, live traffic shadow는 입력에 있을 때만 한다. 해당 문장은 절차 원문 안에서 이 원칙에 맞게 바뀌었다.

절차 원문의 "the user"는 호출자다. 호출자가 정하거나 고친 것은 호출 입력으로만 들어온다. "report to the user"와 "tell the user"는 반환(`PORTING.md`와 최종 응답)에 적는다는 뜻이다.

## 절차: rust-anything으로 Rust 이식

rust-anything은 정답 기준을 제공하고, Rust 코드는 직접 작성한다. 목표가 앱 전체일 때도 한 번에 한 단위씩 옮기고, `gate`가 통과할 때만 그 단위의 port가 끝났다고 본다. 앱 전체는 `rust-anything obligations <repo> --check`도 아무것도 나열하지 않고 `app lift`가 통과했을 때만 끝난 것이다.

**앱 전체를 순수 Rust 앱으로**(사용자가 원본은 참고용으로만 남기고 앱을 Rust로 다시 쓰길 원하는 경우): 먼저 [whole-app.md](references/whole-app.md)를 읽고 따른다. 입력에서 결정을 받아 의존성을 조사하고, 앱 전체를 record하며, 원본 앞에 Rust front door를 두고, 모든 단위에 아래 절차를 실행한 뒤 입력이 허용하면 앱을 독립 실행 Rust 바이너리(라이브러리라면 순수 Rust crate 하나)로 lift한다. CLI, HTTP 서버, 라이브러리가 대상이다. 이 스킬에서 그 절차는 미검증이며(수용 시험이 다루지 않는다), cutover는 범위 밖이다.

언어는 자동 감지되며, `--lang`으로 덮어쓴다. 절차는 모든 언어에서 같고, bridge와 함정이 다르며, 원본의 호출자는 기존 API를 유지한다. **port를 쓰기 전에 해당 단위 언어의 파일을 읽는다.** [languages/](references/languages/)에 그 언어의 구문이 Rust에 어떻게 대응하는지와 기록된 case를 달라지게 만든 함정이 정리되어 있다. [typescript.md](references/languages/typescript.md)(TS와 JS), [python.md](references/languages/python.md), [go.md](references/languages/go.md), [ruby.md](references/languages/ruby.md), [java.md](references/languages/java.md), [kotlin.md](references/languages/kotlin.md), [c.md](references/languages/c.md), [php.md](references/languages/php.md), [csharp.md](references/languages/csharp.md), [powershell.md](references/languages/powershell.md), [swift.md](references/languages/swift.md).

원본 전체를 읽기 전에 `rust-anything brief <crate>`로 bridge한 단위의 export, 시그니처, 파일, recording, 마지막 diff를 본다. 문서는 `rust-anything explain <topic>`으로 읽는다. 주제는 `inputs`(타입마다 뽑는 값), `messages`, `values`(recording 마커), `types <lang>`, `status <lang>`(언어별 지원 범위), `dev`, `rust <issue>`(이식 점검)이다. move 오류에는 `rust-anything explain rust E0382`를 쓴다. HTTP 동작에는 `--domain web`을 더한다.

도구: `<skill-dir>/.tools/bin/rust-anything`의 `rust-anything` CLI와 절차 3c의 스크립트만 쓴다(위의 「도구」 참고): `go`, `profile`, `analyze`, `brief`, `explain`, `bridge`, `refresh`, `record`, `cases`, `explore`, `build`, `diff`, `bench`, `shadow`, `gate`, `next`, `coverage`, `confidence`, `mutate`, `equiv`, `contract`, `fuzz`, `drift`, `map`, `enable`, `disable`, `report`, `rules`, 그리고 앱 전체 이식용 `app record`, `app replay`, `app front-door`, `app wire`, `app lift`, `app drift`, `app handoff`, `app shadow`, `app shadow-replay`, `app client-check`, `app capture`, `app inspect`와 `obligations`. MCP 서버를 시작하거나 등록하지 않고(`rust-anything mcp`, `rust-anything setup`), 도구를 설치하지도 않는다. 도구가 없거나 `--version`이 6.5.0이 아니면 도구가 필요한 모든 검사는 `NOT_RUN`이고 결과는 `INCOMPLETE`다. 런타임이 없거나 오래되어 단계가 실패하면 `rust-anything doctor`를 실행한다. 각 항목을 점검해 고치는 명령을 출력한다. 그 명령은 실행하지 말고 반환에 적는다.

### 느린 부분만: `go`

사용자가 전체 마이그레이션이 아니라 느린 명령 하나를 빠르게 만들길 원할 때, `go`는 가장 뜨거운 함수 하나에 대해 절차 0~5를 한 번의 호출로 실행한다.

```sh
rust-anything go -- python3 app.py          # profile, bridge, record, write rust/<fn>-rs/TASK.md
# port src/port.rs as TASK.md says (build, diff, gate), then the same command again:
rust-anything go -- python3 app.py          # build, diff, gate, and enable when all pass
```

이 명령은 옮길 수 있는 단위에서 인자를 받는 가장 바깥의 공개 함수를 고르고, `profile`이 권하는 곳은 batch로 묶으며(`--function`으로 다른 함수를 고를 수 있다), 생성된 case와 워크로드가 만드는 호출을 함께 기록한다. 에이전트는 바로 이 실행 주체이므로 그 함수만 옮기고 `--agent`는 넘기지 않는다(다른 에이전트 프로세스에 port를 넘기는 옵션이며, `--rounds`와 `--stop-on-repeat`는 그 방식에서만 뜻이 있다). `go`는 모든 case가 일치하고 gate가 통과하며 `bench`에서 호출자가 부르는 방식대로 실행했을 때 느려지지 않음이 확인될 때만 그 단위를 켠다. `slower` 단계는 루프에서 부를 batch 클래스나 함께 옮길 호출자를 알려 준다. `go`는 입력이 이 모드를 요청하고 함수를 명시한 경우에만 쓴다(프로파일이 다른 함수를 고르면 `--function`으로 넘긴다). 두 번째 실행은 단위를 enable하며 원본 파일을 수정한다. 입력이 해당 파일의 enable을 허용할 때만, 절차 3c와 클린코드 후단을 마친 뒤에 실행하고, 그렇지 않으면 `enable` 없이 절차 3~5로 마친다. 현재 단계와 다음 단계를 사용자에게 보고한다. 그다음 `rust-anything report <crate>`를 실행하면 풀 리퀘스트용 측정 수치를 담은 `report/REPORT.md`와 `report/card.svg`를 생성한다.

### 0. 프로파일: 옮길 가치가 있는 부분 찾기

목표가 속도라면 무엇을 고르기 전에 먼저 측정한다.

```sh
rust-anything profile <repo> -- node bench.mjs      # or: python3 bench.py, ruby bench.rb,
                                                #     java -cp out Main, go test -run X -bench . ./pkg
```

런타임 자체 프로파일러 아래에서 실제 워크로드를 실행하고, 뜨거운 함수들과 그 호출자, 권고를 나열한다. `--json`의 `nesting.status`가 `complete`이고 둘 중 어느 것도 상대의 `above`에 없을 때만 두 함수의 비율을 더한다. Go는 `go test`로만 프로파일링한다. C, Kotlin, PHP, C#, PowerShell, Swift는 지원하지 않는다. `profile`이 이를 거부하고 대신 쓸 프로파일러를 알려 준다(C는 `perf`).

이미 있는 Rust port 안의 함수 시간을 재려면 `--lang`이나 워크로드 명령 없이 `rust-anything profile --hotpath <crate>`를 실행한다.

- 항목마다 한 번씩 호출되는 작은 함수는 단독으로 옮길 가치가 **없다**. Rust로 한 번 건너가는 비용이 함수 자체의 작업보다 크고, JIT(V8, JVM, Go)는 이를 나노초 단위로 실행한다. 호출자와 함께 옮기거나 batch로 묶는다(절차 2b). 권고 줄에 어느 쪽인지 정확한 명령과 함께 나온다.
- 이미 컴파일된 코드(numba `@njit`, Cython, `@jax.jit`)는 기계어로 실행되므로 Rust port로 얻는 속도 이득이 거의 없다. `profile`은 이를 "Already compiled" 아래에 나열하고 이를 호출하는 모든 뜨거운 함수의 권고에도 적는다. 반환에 이 사실을 적고, 속도를 위해 옮기는 것은 입력의 단위 목록에 이름이 있을 때만 한다.
- 사용자가 마이그레이션만 원하면 절차 1로 건너뛴다.

### 1. 계획을 세우고 멈춘다

```sh
rust-anything analyze <repo> -o plan.md        # people
rust-anything analyze <repo> --json            # you: schema rust-anything/analyze@1
```

- `start_here`를 실행 시간 순서로 제시한다. 의존성, 상태, 미룰 이유는 `next[].plan`에서 읽는다.
- `rust-anything next <crate> --json`은 다음에 할 일 하나를 제안한다. 먼저 `argv`를 읽는다. `review_required`가 true이면 그 명령이 입력의 허용 안인지 확인하고, 아니면 실행하지 않고 필요한 결정으로 적는다. 저장소 루트에서는 가장 급한 미완료 port를 알려 준다. `settles: true`이면 `argv`를 실행한 뒤 다시 부른다. `argv: null`이면 멈추고 필요한 결정을 반환한다.
- `rust-anything coverage <crate> --interval sampleCurve:0:0:1`로 수치 도메인을 살핀다. `sampleCurve`, 0부터 세는 인자 번호, 경계는 자신의 값으로 바꾼다. `rust-anything confidence <crate> --json`은 지금의 근거와 오래된 결과를 나눈다.
- 신뢰하는 JS/TS N-API port에만 `rust-anything mutate <crate> --limit 8`을 쓴다. 비공개 사본에 일부러 바꾼 코드를 넣어 빌드하고 실행한다. `--variant <FILE>`로 대신 쓸 `src/port.rs`를 줄 수 있고, `--hunt`는 살아남은 변형마다 가려낼 입력을 찾아 기록 명령을 출력한다. 살아남은 변형과 판정되지 않은 시도는 반환에 적는다. 이 평가는 출하를 승인하지 않는다.
- 이미 통과한 port를 바꿀 때(더 빠르게 하는 경우와 클린코드 후단)는 이전 파일을 남겨 두고 `rust-anything equiv <crate> --reference <FILE>`(또는 `--base <ref>`. TS/JS N-API와 PyO3 port)을 실행한다. 둘이 달라지는 입력을 보여 준다. 일치는 이전 port와의 일치일 뿐이므로 `diff`와 `gate`를 다시 실행한다.
- `keep` 단위(UI, 에디터 코드 등 원 언어에 남기는 단위), `blocked` 단위와 그 사유, 적합도가 `none` 또는 `unknown`인 의존성을 짚어 준다. 없는 crate를 조용히 직접 구현하지 말고 표시한다. `good` 행의 note도 읽는다. 적합도는 시험이 아니라 판단이므로 라이브러리와 crate가 달라질 수 있는 입력을 기록한다.
- 어떤 단위를 bridge하기 전에 입력에서 그 단위의 **end state**를 받는다(입력 결정표 참고). `bridge --end-state`가 이를 기록하며, 값이 없으면 그 단위는 bridge하지 않는다.
  - `replace`: Rust가 원본을 대체하며, 원본은 cutover 뒤에 삭제된다.
  - `bindings`: 호출자가 계속 bindings를 통해 단위를 가져다 쓰므로 binding 표면이 공개 API다.
  - `scaffold`: bindings는 임시이며 cutover 시점에 삭제된다.
- `record`는 함수가 **반환하거나 던지는 것**을 비교한다. TS/JS, Python, Ruby, Go, Java, Kotlin, PHP, C# 함수에서는 호출 뒤의 인자와 표준 출력에 쓴 것도 남기고 `diff`가 둘 다 비교한다(port는 바뀌는 인자를 `&mut`로 받고 출력은 `stdout: &mut String`에 쓴다). PowerShell과 Swift에서는 아무것도 반환하지 않거나 출력하거나 인자를 제자리에서 바꾸는 export를 `bridge`가 원본에 남기고 이유를 밝힌다. 환경 변수나 모듈 상태를 읽거나 콜백·클래스 인스턴스를 받는 export는 모든 언어에서 남긴다. 아무 일도 하지 않는 port가 모든 case를 통과하게 되기 때문이다. 무엇이 왜 남았는지 반환에 적는다. `--force`(이 경우에는 적용되지 않는다)나 recording 편집으로 bridge하려 하지 않는다.
- **입력 목록에 있는 단위만 각자의 end state로 bridge한다. 단위 목록이 없으면 계획만 반환하고(`INCOMPLETE`, 결정할 단위와 end state 포함) 멈춘다.**

### 2. 한 단위 옮기기

```sh
rust-anything bridge <repo> <unit-id> --end-state <replace|bindings|scaffold>   # crate in <repo>/rust/<name>; never overwrites
rust-anything record <crate>                   # the original's behavior on edge-case inputs -> cases.jsonl
rust-anything cases <crate>                    # what the recording holds: kinds per parameter, share that throws
```

- 기록하고 맞출 값은 보존 계약의 「맞출 입력의 범위」까지다. 코드를 쓰기 전에 읽고, `--inputs`에 그 밖의 값을 지어 넣지 않는다.
- `bridge`의 알림을 읽고 port에 없는 export를 반환에 적는다. `kept`(남는 함수·클래스와 사유), 상수, unknown으로 보고한 자리가 해당한다.
- **오류 메시지도 보존 계약이다.** Go, C, Swift는 `diff`가 기본으로 오류 텍스트를 비교하고, 나머지 언어는 클래스만 비교한다. 나머지 언어는 `record --messages`로 기록해 텍스트까지 비교하게 한다. `--no-messages`는 판정 완화이므로 입력에 있을 때만 쓴다(Go는 기록된 센티넬을, Swift는 오류 타입과 기록된 설명에서 파싱되는 열거형 case를 여전히 검사한다). 텍스트만 다른 불일치에는 `error wording only`가 붙는다.
- `record`가 "not reached by any recorded input" 아래에 출력하는 줄(TS/JS, Python)을 읽는다. port는 거기서 비교되지 않는다. 호출자가 닿을 수 있으면 `record --inputs`로 입력을 더하고, 없으면 반환에 적는다. 목록이 비어도 port가 완전하다는 뜻은 아니다.
- recording은 커밋되는 파일이므로 `--inputs`에는 지어낸 값을 쓰고 주소는 `example.com`으로 한다. `record`나 `app record`가 개인정보나 키를 경고하면 값을 바꿔 다시 기록하고 그 사실을 반환에 적는다. 값 자체는 옮겨 적지 않는다.

- 원본에 테스트가 있으면 그 호출도 함께 기록한다: `record <crate> --from-tests -- npx jest`(TS/JS), `-- pytest`(Python), `-- bundle exec rspec`(Ruby). 내보낸 함수마다 최대 1,000회의 호출을 표본으로 삼고, `Object.new`처럼 데이터가 아닌 Ruby 인자는 건너뛰며, 끝나면 소스를 복원한다. 실행하는 동안 원본 파일이 바뀌므로 원본이 보호 경로이거나 수정 허용 경로에 없으면 쓰지 않고, 테스트의 입력을 `--inputs`로 옮긴다. `--sandbox`는 기록하는 동안 원본을 격리하며 `--from-tests`와 함께 쓸 수 없다.
- `--pin-clock`은 TS/JS N-API에서 `Date.now()`, `new Date()`, `Math.random()`을 고정한다. Python에서는 `time.time()`, `time.time_ns()`, `datetime.now()`, `datetime.utcnow()`, `datetime.today()`, `date.today()`, `uuid.uuid4()`와 모듈 수준 `random`을 고정한다. `time.monotonic()` 같은 다른 출처는 입력으로 넘긴다. 고정을 풀 때는 `--no-pin-clock`을 쓴다.
- TS/JS 단위에서는 `bridge --as-json <TYPE_PARAM>`으로 제네릭 데이터 매개변수를 JSON으로 보낼 수 있다.
- 자동 생성된 입력이 중요한 경로(구조화된 인자, 도메인 문자열)에 닿지 못하면 `--inputs inputs.jsonl`(줄마다 `{"fn": name, "args": [...]}`. recording이 아니라 직접 만든 파일)로 실제 입력을 추가한다. JSON이나 base64 JSON을 담은 문자열 인자는 안쪽 값(다른 꼴의 날짜, 숫자, 문자열)을 바꾼 case가 더 생기고 `fuzz`가 더 변형한다.
- 원본에 테스트가 없으면 `record`가 특성화 테스트 스위트가 되므로 `cases.jsonl`을 유지한다.
- 생성된 입력과 `gate`의 held-out 입력은 각 매개변수의 선언된 타입에서 뽑는다(`rust-anything explain inputs`). 실제 도메인이 더 작으면(정규식이나 파서에 닿는 `string`) 원본이 모든 무작위 문자열을 어떻게 다루는지 옮기는 대신 타입으로 선언하고(문자열 리터럴 유니언, 작은 어댑터 타입), 실제 데이터를 `--inputs`와 `fuzz --generator <command>`(`RUST_ANYTHING_SEED`로 `--inputs` 줄을 출력하는 프로그램)로 넣는다. 원본 타입의 변경은 수정 허용 경로 안에서만, 도메인을 좁히는 것은 입력에 있을 때만 한다.
- `record`는 함수마다 case, 던진 수, 가장 잦은 오류를 출력하고, 3분의 1을 넘게 던진 함수를 경고한다. 그런 함수는 옮기기 전에 실제 입력을 준다. `rust-anything cases <crate> --stats`가 인자 종류, 배열 항목, 코덱 마커를 보여 주므로 `cases.jsonl`을 읽는 스크립트를 만들지 않는다. `record --again <crate>`는 마지막 `record`를 저장된 플래그(`recorded-from.json`)로 되풀이한다.
- 클래스(TS/JS, Python)는 탐색한다. `record`는 클래스가 도달하는 모든 상태에서(`--explore-states`까지, 기본 100) 모든 메서드를 부르고, 전이마다 도달한 상태를 다른 상태와 가려내는 호출을 이어 기록한다. 그래서 답은 맞지만 상태를 잘못 유지하는 port는 이 한도 안에서 `diff`에 실패한다. `--explore-depth`나 상태 한도를 넘는 전이와 클래스당 10,000개를 넘는 시나리오는 검사하지 않는다. 결과에 기대기 전에 `record`가 클래스마다 출력하는 줄(멈춘 한도, 검사한 전이 수)을 읽는다. 클래스를 옮기기 전에 `rust-anything explore <crate>`로 상태(가장 짧은 호출 순서와 필드)를 읽는다. port는 상태를 가르는 것을 유지해야 한다. 기본 인자로 중요한 상태에 닿지 못하면 crate의 `explore.json`(`{"Class": {"ctor": [[..]], "calls": {"method": [[..]]}}}`)에 정한다. `fuzz`와 `gate`의 held-out 검사는 시드에서 뽑은 값으로 각 클래스를 다시 탐색한다.

**port는 버그를 포함해 동작을 보존한다.** 알려진 버그도 그대로 옮기고, port의 `gate`가 통과한 뒤 별도의 변경으로 고치며, 그 수정으로 바뀌는 각 case와 사유를 입력의 허용 아래 `known-diffs.jsonl`에 적는다(절차 3). 빨간 `diff`나 `gate`를 통과시키려고 적지 않는다. 이식과 수정을 한 번에 하면 회귀와 구분할 수 없다.

port는 `src/port.rs`에만 작성한다. `src/lib.rs`와 래퍼는 자동 생성된다. `port.rs`에서 시그니처를 바꾼 뒤에는 `rust-anything refresh <crate>`를 실행한다.

코드를 쓰기 전에 `rust-anything rules <repo>`를 실행해 나열된 모든 규칙을 따른다. 이는 사용자가 앞선 단위에서 이미 바로잡은 동작이다. 사용자가 port의 동작을 바로잡을 때마다 바로 `rust-anything rules <repo> --add "<the rule, in one sentence>"`로 추가해 다음 단위와 다음 에이전트도 지키게 한다.

- 코드를 쓰기 전에 계획이 그 단위에 대해 나열한 각 위험을 해당 `file:line`에서 직접 읽는다.
- 오류: 원본의 오류 클래스와 정확한 메시지 텍스트를 같은 방식으로(같은 단어, 따옴표, 숫자) 만들어 언어 파일이 말하는 형태로 반환한다. 대부분의 언어에서 `Err("TypeName: message")`이다. 오류 문구를 고쳐 쓰지 않는다. `port.rs` 내부에서는 작은 오류 enum을 쓰는 편이 명확하며, 공개 함수에서만 그 문자열로 바꾼다. 원본이 하지 않는 한 나가는 오류를 다른 것으로 바꾸지 않는다(재시도 도우미, 모두 받는 변형).
- **Rust 진단을 고치기 전에** `rust-anything explain rust`로 지원하는 코드와 주제를 본다. 예를 들어 `clone()`을 더하기 전에, 원본에서 한쪽에 쓴 뒤 두 핸들로 읽은 결과를 비교한다. bridge가 동일성을 보존할 수 없으면 호출자 테스트를 남긴다. 다시 빌드하고 diff와 gate를 다시 실행한다.
- **조용한 기본값을 두지 않는다.** 타입마다 변환(정수, float, 문자열로), 참·거짓 판정, 동등성과 순서, 순회를 원본의 정의에서 옮기거나, 원본의 오류로 호출이 실패하게 한다. 원본이 다르게 동작하는 자리에서 그럴듯한 값을 내는 트레이트 기본 구현, `#[derive(PartialEq)]`, `unwrap_or_default()`를 쓰지 않는다. 조용히 0을 반환하는 변환은 어떤 case가 우연히 닿기 전까지 모든 case를 통과한다.
- 순서 있는 맵과 객체 키: 순서가 출력에 드러나는 곳에는 `indexmap`을 쓴다.
- 정규식 전후방 탐색이나 역참조: `regex`가 아니라 `fancy-regex`를 쓴다. 어느 쪽이든 `\w`, `\b`, `\d`와 대소문자 무시 일치는 비ASCII 텍스트를 원 언어 엔진과 다르게 다루므로 기록된 case만 통과해서는 부족하다. `record`는 정규식을 쓰는 파일의 함수에 정규식 함정(터키어 i, 켈빈 기호, 결합자, 비ASCII 숫자와 공백)을 넣는다. 입력이나 저장소(테스트, 예제, 픽스처)에서 패턴이 실제로 만나는 텍스트를 가져와 `--inputs`로 기록하고(없으면 반환에 정규식을 위험으로 적는다), 원본의 `\w`가 ASCII 전용인 경우(`u` 없는 JS, Java)에는 `unicode(false)`를 설정하거나 ASCII 문자 클래스(`[A-Za-z0-9_]`)를 풀어 쓴다.
- `unsafe`를 쓰지 않는다. 정말 필요하면 범위를 최소로 하고 격리한 뒤 `// SAFETY:` 주석을 단다.
- 추론한 case에 대해 `port.rs`에 Rust 단위 테스트를 추가한다. 테스트 없이 `cargo test`가 통과하는 것은 아무것도 말해 주지 않으며, port가 비교되는 대상은 기록된 case다.
- 린트를 끌 때는 `#[allow]` 대신 `#[expect(lint, reason = "...")]`를 써서 더 이상 해당하지 않을 때 경고가 뜨게 한다.

### 2b. 뜨거운 루프를 batch로 묶기

많은 항목에 대해 반복 호출되는 함수(검색, 점수 계산, 목록 서식화)에는 다음을 쓴다.

```sh
rust-anything bridge <repo> <unit> --batch fn:param    # or: rust-anything refresh <crate> --batch fn:param
```

이 명령은 `param` 값을 한 번 받아 Rust 쪽에 보관하는 클래스를 생성한다: `new FnBatch(items)`(TS, Java), `FnBatch(items)`(Python, Kotlin), `Mod::FnBatch.new(items)`(Ruby), `NewFnBatch(items)`(Go). 질의마다 `run(<other args>)`는 모든 결과를 배열 하나로 반환하고, `rank(<other args>, min)`은 항목 인덱스를 높은 순으로 반환한다. 모든 코어에서 실행되며 오류는 원본과 같다. Go와 Java에서는 사용이 끝나면 batch를 닫는다(finalizer는 fallback일 뿐이다).

- 호출자가 질의마다가 아니라 한 번만 batch를 만들게 한다. 반환된 인덱스를 항목으로 되돌릴 때는 단순 루프를 쓴다. JS에서 `Array.from(order, fn)`은 20배 더 비싸다.
- 항목을 한 번만 전처리하려면(소문자 변환, 마스크, 위치 표) `port.rs`에 `new(items)`와 `run(<other args>) -> Result<Vec<R>, String>`을 갖춘 `pub struct FnIndex`를 정의한다. 항목별로 함수와 같은 결과를 내야 하며, 모든 항목에 대해 함수 결과와 비교해 테스트한다.
- 순위 계산에서 작업을 건너뛸 수 있다면 인덱스에 자체 `rank(<other args>, min) -> Result<Vec<u32>, String>`을 둔다(사용자가 입력할 때 직전 질의의 일치 항목으로 좁히기, 표 조회 등). 함수 결과를 순위 매긴 것과 일치해야 하며, 점수는 높은 순으로, 동점은 항목 순서대로 정렬한다.
- batch는 일을 여러 코어에 나눌 수 있다. 같은 입력으로 원본과 비교하고 인자를 묶는 비용과 결과를 읽는 비용을 포함한다. `diff` 통과를 유지한다.
- 항목과 다른 인자, 결과: 숫자, 불리언, 문자열. Ruby는 JSON 값도 받고 N-API는 `Vec<u16>`을 반환할 수 있다. C, PHP, C#, PowerShell, Swift는 `bridge --batch`를 거부한다.
- crate는 batch든 아니든(TS/JS, Python, Ruby, Go, Java, Kotlin) C로 빌드되는 mimalloc으로 메모리를 할당한다. 대상 환경에 C 컴파일러가 없으면 `bridge`에 `--allocator rusty_alloc`을 넘긴다.
- port가 더는 지원할 수 없는 batch만 버리고 나머지를 유지하려면 `rust-anything refresh <crate> --no-batch fn`(또는 `fn:param`)을 실행한다.

### 3. 검사하기

```sh
rust-anything build <crate>
rust-anything diff <crate>                     # must be N/N
rust-anything bench <crate>                    # original vs Rust, bridge included, with a verdict
```

`bench`는 port 자체와 경계 통과 비용을 원본 옆에 나눠 출력하고, 머신의 부하와 Node 버전도 출력한다. 머신이 바쁘거나 Node가 맞지 않으면 다시 실행한다. `bench --explain --counts`는 함수마다 무엇이 지배적인지(호출당 할당, 원본의 regex·Date·JSON·Intl 호출) 알려 주고, `--instructions`는 Linux에서 callgrind로 명령어를 센다. `bench --baseline`은 port가 있기 전에 TS/JS 원본의 시간을 잰다.

batch를 생성한 신뢰하는 JS/TS N-API port에는 batch 매개변수만 달라지는 recording을 쓴다. `rust-anything bench <crate> --batch-sweep <function> --json`으로 이득이 유지되는 가장 작은 batch 크기를 찾는다. 크기는 `--batch-sizes <sizes>`로 고르거나 기본값을 쓴다. 불일치가 나오면 멈춘다. 이 실험은 스칼라 bench를 대신하지 않고 활성화를 승인하지도 않는다.

`diff`는 불일치를 서로 다른 차이별 그룹으로 묶어 주고(가장 큰 그룹부터 고친다) 각 그룹이 처음 달라지는 위치(`at`: 채널, JSON 경로, 문자)를 알려 준다. `diff --group <id> --show 5`는 한 차이의 불일치를 출력하고, `.rust-anything/last-diff.json`에는 차이마다 몇 개씩 남는다. 잎 함수부터 옮기고 옮길 때마다 검사한다. `diff --fn <name>`은 그 함수의 case만 비교하고 몇 개를 뺐는지 알려 준다. `engine limit` 그룹은 원본의 스택이나 메모리가 바닥난 case이고, `marker not revived`는 port가 아니라 생성된 glue를 가리킨다. 그룹에는 가능한 원인(부동소수점 반올림, int와 float, null과 undefined, -0과 0, 키 순서, 공백, 대소문자, 유니코드, 오류 클래스, `error wording only`, 센티넬 오류)이 붙기도 한다. case가 테스트, 입력 파일, fuzz에서 왔으면 `from` 줄에 적히므로 추측하기 전에 그 테스트나 입력을 읽는다. `diff --all`은 처음 20개가 아니라 모든 불일치를 나열한다. 실패한 diff를 다른 사람에게 넘길 때는 `diff --redact`를 쓰면 인자나 출력 없이 형태와 해시만 보여 준다.

아직 맞지 않는 case를 `<crate>/known-failures.txt`에 올려(`diff --write-known-failures`) 함수 하나씩 반영하는 방식은 입력이 허용할 때만 쓴다. 올린 case의 실패는 알려진 실패로 세고, 통과하기 시작하면 그 줄을 지울 때까지(`diff --prune-known-failures`) `gate`가 실패하므로 목록은 줄기만 한다. 새 항목은 `--accept-known-failures N`을 넘길 때까지 `gate`를 실패시킨다. `gate --history`는 최근 실행의 통과, 알려진 실패, 실패 수를 보여 준다.

불일치는 동작 차이이므로 port를 고치고 recording은 절대 고치지 않는다. 의도된 차이(`gate` 통과 뒤의 버그 수정이나, 원본의 예시·테스트에 있어 범위 안인 짝 없는 surrogate처럼 Rust가 담을 수 없는 값)는 그 case에 대한 입력의 사전 허용이 필요하며(입력 결정표 참고. 허용이 없으면 불일치로 두고 `INCOMPLETE`를 반환한다), 그다음 `<crate>/known-diffs.jsonl`에 case당 한 줄씩 `{"fn", "args", "actual", "reason"}` 형식으로 적는다. 이때 `fn`, `args`, `actual`은 `diff --json`에서 복사한다. 그러면 그 case는 정확히 그 결과일 때만 통과하며, 더 이상 차이가 나지 않으면 `gate`가 실패하므로 그때 그 줄을 지운다. `int`를 `i64`로 유지하는 Python port에는 `{"fn", "when": "int-beyond-i64", "reason"}` 한 줄이, 원본의 결과가 `i64`를 넘는 int이거나 port가 int 인자를 `OverflowError`로 거부하는 그 함수의 불일치를 모두 덮는다. 이 줄도 입력의 허용이 필요하다.

`gate`가 "the original changed since it was recorded"라고 하면 통과시키려고 port를 바꾸지 않는다. `rust-anything drift <crate>`를 실행하면 입력마다 이전 답과 새 답, port가 내는 답을 나열한다. port가 새 동작을 따를지는 입력의 결정이다(입력 결정표 참고). 따른다면 같은 입력으로 다시 기록하고(`record --again <crate>`가 저장된 플래그와 `--inputs` 파일을 되풀이한다. `fuzz --keep`이 case를 더했으면 그 플래그와 그 case까지 담은 파일로 `record`를 실행한다. 그러지 않으면 잃는다) `diff`, 차이 이식, `gate`를 한다. 따르지 않는다면 바뀐 패키지, 런타임, 파일이 되돌아가야 하므로 그 사실을 반환한다. `unstable`은 원본이 스스로 달라진다는 뜻이다. `--pin-clock`으로 기록하거나 원인을 찾는다. `gate`가 recording이 오래되었다고 하면 원본의 파일이 바뀐 것이므로 더 옮기기 전에 다시 record한다. 업스트림 변경을 가져온 뒤에는 `rust-anything map`을 실행한다. 변경됨으로 표시된 모든 port는 `record`한 뒤 `diff`를 실행해야 하며, 새로 나온 불일치가 업스트림에서 바뀐 부분이다.

`diff`가 port가 정체되었다고 하면(`trend.stalled`: `port.rs`를 세 번 연달아 고쳐도 일치하는 case가 늘지 않음) 편집을 멈춘다. 남은 불일치(`INCOMPLETE`)와 함께 필요한 결정(빠진 규칙, 또는 당장 원본에 남길 함수)을 반환한다. 실패한 `gate` 검사에 `fix`가 있으면 그것부터 실행한다. 단, 그 명령이 이 스킬의 권한 경계 안일 때만이다. `owner_options`는 검사를 통과하기 쉽게 만드는 선택이므로 스스로 실행하지 않고 필요한 결정으로 반환한다.

수치 코드(물리, 통계, 그래픽)는 옮긴 뒤 비트 단위로 똑같은 부동소수점을 내는 경우가 드물다. 연산 순서, fused multiply-add, 수학 라이브러리가 다르기 때문이다. 입력에 허용 오차가 주어지면(입력 결정표 참고) `--float-tolerance 1e-9`(입력의 수치)로 record하고, 주어지지 않으면 부동소수점은 정확히 일치해야 한다. 허용 오차를 쓰면 부동소수점은 더 큰 값에 대한 그 비율 안에서(1 미만에서는 절대 오차로) 일치로 보며 `diff`와 `gate`가 이를 사용한다. 정수, 문자열, 표기가 다른 같은 값(`3`과 `3.0`)은 여전히 정확히 일치해야 한다. 불일치를 없애려고 허용 오차를 넓히지 않는다. 이를 넘는 차이는 port의 버그다.

`bench`의 판정을 따른다: 출하하거나, 더 느린 함수는 원 언어에 남기거나, port 자체가 느리면 port를 빠르게 하거나, 경계 통과가 비용이면 더 큰 단위(batch 또는 호출자 포함)로 옮긴다. 호출자를 더 느리게 만드는 port를 그 사실을 밝히지 않고 내보내지 않는다. crate의 `gate-settings.json`에 budget이 있으면 `gate` 전에 `bench`를 실행한다. gate는 같은 port 버전의 마지막 `bench`와 대조할 뿐 스스로 실행하지 않는다.

원본이 표준 라이브러리 루틴(`path.extname`, `File.basename`, `strings.TrimSpace`, `urllib.parse.quote`, `int(s, 16)`)을 부르는 곳에서는 손으로 쓴 분할이나 루프가 아니라 같은 동작을 하는 Rust 대응을 쓴다. `gate`는 손으로 쓴 사본을 찾으면 그런 사본이 흔히 달라지는 입력(`..png`, `.bashrc`)과 함께 이름을 알려 준다. 그 입력을 `record --inputs`로 더한다.

### 3b. 새 case 찾기: 별도의 단계

고치기와 찾기는 두 단계다. 고치는 동안에는 `diff`가 나열한 불일치만 다루고 새 입력을 찾으려고 멈추지 않는다. 찾기는 `diff`가 통과한 뒤에 따로 한다.

```sh
rust-anything fuzz <crate> --time 600 --keep   # inputs where the port differs go into cases.jsonl
```

시간은 호출의 제한에 맞춰 줄일 수 있으며 실제 값을 반환에 적는다. `record --from-tests -- <test command>`(TS/JS, Python, 그리고 `-- bundle exec rspec`이나 다른 러너를 쓰는 Ruby), `record --inputs`의 실제 입력, `shadow`가 보고한 불일치도 쓴다. 실행 중인 앱(TS/JS, Python)에서 shadow가 허용됐으면 `--sample`, `--until`, `--side-effects`로 shadow를 제한하고 `RUST_ANYTHING_SHADOW_JOURNAL=<file>`을 설정한다. `fuzz <crate> --journal <file> --keep`은 원본이 두 번 같은 답을 내고 port가 틀린 호출을 case로 만든다. 새 불일치는 모두 고치기 단계로 돌아간다. 손으로 더한 입력은 원본이 두 번 같은 답을 내고 port가 다를 때만 남긴다. case마다 출처가 남고 `cases`가 출처별로 센다. 많이 늘었으면 `cases --minimize`가 새로 더하는 것이 없는 case를 나열한다. `--write`로 버리는 것은 입력이 허용할 때만 한다.

### 3c. gate가 보지 않는 것

`gate`는 기록한 입력과 held-out 입력에서 반환값, 오류의 종류와 메시지, 호출 뒤의 인자, 표준 출력만 비교한다. 그래서 입력을 넓히고(near_inputs), 반환값 밖을 본다(outside_view). 절차 5의 `gate`가 처음 PASS한 뒤 한 번, 클린코드 후단의 정리 뒤 한 번 한다.

```sh
python3 -B <skill-dir>/scripts/near_inputs.py <crate> --left   # the places it does not vary
rust-anything fuzz <crate> --generator "python3 -B '<skill-dir>/scripts/near_inputs.py' '<crate>' --open '@<crate>/repack-evidence/near-open.txt'"   # every language
python3 -B <skill-dir>/scripts/outside_view.py <crate>   # a Python unit, after build
node <skill-dir>/scripts/outside_view.mjs <crate>        # a TS/JS unit bridged with napi, after build
```

- **near_inputs**는 원본이 오류 없이 답한 호출의 인자 하나를 가까운 값으로 바꾼다(그런 호출이 없는 함수는 기록된 호출 모두). 원본과 port에 적힌 수의 둘레 값, 공백·유니코드·숫자 꼴의 글, 항목이 섞인 긴 목록 같은 것이다. 스스로 바꾸는 것은 선언된 타입이 `number`, `string[]`, `{ a: number }`처럼 넓은 타입뿐인 인자다. 타입에 이름(`Row`), 리터럴, 튜플, 안쪽이 안 보이는 `dict`·`set`이 있으면 무엇을 받는지 스크립트가 알 수 없으므로 기록된 값 그대로 둔다.
- `near_inputs.py --left`는 바꾸지 않은 자리를 `Not varied: <함수>.<인자><자리> (recorded: <값>, …)`로 말한다(없으면 `Not varied: none`). 자리는 객체의 `.mode`, 목록과 맵의 항목 `[]`, 튜플의 첫 항목 `[0]`, 길이 `.length` 같은 것이다. 자리마다 선언된 타입을 원본에서 읽고 하나를 고른다.
  - 그 타입이 언제나 아무 값이나 받으면 연다: 그 자리의 이름을 위 목록에 나온 그대로 `<crate>/repack-evidence/near-open.txt`에 한 줄로 적는다. 그 아래의 자리도 함께 열린다. `f.rows`는 길이와 모든 필드, `f.rows[].price`는 그 필드만이다. 아래에 리터럴이나 튜플이 있으면 위를 적지 않고 아무 값이나 받는 자리만 하나씩 적는다.
  - 어떤 때만 아무 값이나 받으면 열지 않는다. 다른 필드에 따라 갈리는 합집합(`{ mode: "bit"; v: 0 | 1 } | { mode: "any"; v: number }`의 `v`)과 `number | 'auto'`가 그렇다. 아무 값이나 받는 쪽의 호출을 `record --inputs`로 더해 직접 견준다(가까운 값, 경계, 빈 값으로 열 가지 이상).
  - 다른 값을 받지 않으면(리터럴, 정해진 길이) 그대로 둔다.
  - 기록된 것이 `null`, `0`, `"x"`, `{}`처럼 타입과 상관없는 값뿐이면 엔진이 그 타입의 값을 만들지 못한 것이다(`set`, TypedDict 등). 진짜 값을 `record --inputs`로 더한 뒤 다시 본다.
- 열 자리가 없어도 그 파일을 빈 채로 만들어 명령을 그대로 쓴다. 연 뒤에 남은 자리는 `near_inputs.py <crate> --left --open @<파일>`이 말한다. 연 자리와, 아무 값이나 받는데 열지도 더하지도 못한 자리를 타입의 `file:line`과 함께 반환에 적는다.
- 원본과의 비교는 `fuzz`가 한다. 차이가 나면 먼저 그 입력이 선언된 타입 안인지 본다. 타입 밖이면 잘못 연 것이다. port를 고치지 말고 그 이름을 파일에서 지운 뒤 다시 돌린다. 타입 안의 차이만 남으면 같은 명령에 그 회의 `--seed`와 `--keep`을 더해 case로 남기고, 절차 3의 불일치로 다루며 `fuzz`가 `0`으로 끝날 때까지 고친다. port나 case가 바뀌었으면 `gate`를 다시 통과시킨다. 새로 낼 호출이 없으면 `fuzz`가 `no call to print`로 실패하고 남은 자리를 말한다. 열거나 더할 자리가 없는데도 그러면 near_inputs는 `NOT_APPLICABLE`이다.
- **outside_view**는 기록된 호출을 모두 원본과 port에서 되풀이해 파일, 저장소 모듈의 상태, 인자와 같은 객체의 반환, 오류의 class와 속성을 본다. Python에서는 port가 원본 코드로 떠넘기는 것과, 모듈이 불러올 때 표나 다른 이름에 담아 둔 함수도 본다(`enable` 뒤에도 원본이 불린다). 원본은 빈 임시 폴더에서 실제로 실행된다. 그 밖에 쓰거나 프로그램·네트워크를 쓰려는 시도는 막고 찾은 것으로 적는다. 막는 것은 원 언어의 런타임을 지나는 일뿐이다. port의 Rust 코드가 직접 하는 일(`std::fs`, `std::process`, `std::net`)은 막지 못하고, 그 임시 폴더에 남은 파일만 보인다. 그래서 원본이 하지 않는 일을 port에 쓰지 않는다. 모듈에 둔 JS generator는 어디까지 갔는지를 보지만 `yield*`로 넘긴 안쪽은 보지 못하므로, 그런 원본은 코드를 읽어 확인한다. 찾은 것마다 `함수: 종류: 내용` 한 줄이고, 끝 코드는 `0` 없음, `1` 찾음, `2` 보지 못한 것이 있거나 스크립트 자신이 실패함이다.
- 찾은 것 가운데 port가 같은 일을 하면 되는 것(파일 등)과 port만 하는 일(`the port …`로 시작하는 `blocked`, 한쪽만 나는 오류)은 port를 고치고 다시 돌린다. 고칠 수 없는 것(상태, 동일성, 오류의 속성, 담아 둔 함수, 막아서 비교하지 못한 일, 아래의 바뀌는 상수)은 입력 결정표의 「반환값 밖의 차이」를 따른다. 까닭만 적고 넘기지 않는다.
- 예외는 하나다. 바뀐 상태가 그 함수의 답을 기억해 두는 캐시이고 저장소의 다른 코드가 그것을 읽거나 비우지 않으면 차이가 아니다. 코드를 읽어 확인하고, 근거(`file:line`)를 반환에 적고 진행한다.
- **상수**는 모든 언어에서 에이전트가 확인한다. port에 상수로 옮긴 모듈 값(다른 파일에서 가져온 것도)마다 저장소에서 그 이름을 쓰는 곳을 찾아 읽는다. 실행 중에 바꾸는 코드가 있으면 port는 처음 값에 머물므로 고칠 수 없는 차이다. outside_view의 두 줄이 빠뜨린 이름을 찾게 돕는다. 찾은 것이 아니므로 끝 코드에 들지 않는다.
  - ``Also read by `<함수>`: <이름> (<파일>), …``는 그 함수와 그것이 부르는 저장소의 함수가 읽는 모듈 값이다. 이름을 바꿔 가져온 수와 글은 가져온 쪽의 이름만 나오므로 선언한 쪽의 이름도 원본에서 찾는다.
  - ``Maybe not all that `<함수>` reads, because of …``는 이름으로 알 수 없는 읽기(`eval`, `getattr`, 모듈을 통째로 넘김, 저장소 밖의 코드 등)가 있다는 뜻이다. 그 자리의 코드를 읽어 확인한다.
- 보지 못한 것은 통과가 아니다. `Not looked at` 줄이 이식한 함수를 말하면(끝 코드 `2`, 찾은 것이 함께 있으면 `1`) 원인을 없애고(시간이면 `outside_view.py --seconds 300`처럼 늘리고) 다시 돌린다. 끝내 보지 못한 함수는 `NOT_RUN`이다.
- 두 검사는 내보낸 함수만 다룬다. 클래스와, outside_view가 없는 언어(Go, Ruby, Java, Kotlin, C, PHP, C#, PowerShell, Swift)는 원본과 그것이 부르는 함수를 읽어 같은 항목을 확인하고 반환에 적는다. 내보낸 함수가 없는 crate에서는 두 명령이 `NOT_APPLICABLE`이다.

### 4. 안전하게 출하하기

```sh
rust-anything shadow <crate>                   # drop-in with the original's API
```

입력이 그 파일을 shim으로 지정한 곳에서만(입력 표 참고) 앱이 원본을 불러오던 자리에 shadow를 적재한다. shadow를 적재하는 것도 호출자가 Rust로 연결되게 하는 모든 편집(import 교체, 원본 파일 자리에 wrapper 두기)과 마찬가지로 shim이다. 지정이 없으면 호출자는 그대로 두고 그 경계가 연결되지 않았다고 보고한다. `RUST_ANYTHING_MODE=shadow`(기본값)는 원본의 결과를 반환하고 Rust 불일치를 보고한다. `new`는 Rust로 전환하고, `old`는 Rust를 끈다. 공개 API는 바뀌지 않는다. PHP, C#, PowerShell, Swift에는 shadow 모듈이 없다. `shadow`가 이를 거부하고 `diff` 통과 뒤 대신 할 일을 알려 준다(원본 자리에서 생성된 래퍼를 require하거나 컴파일한다. PowerShell은 `enable`). 이것도 shim이다.

TS/JS, Python, PowerShell에서는 대신 `rust-anything enable <crate>`로 gate를 통과한 단위를 제자리에서 켤 수 있다. 원본 파일 안의 표시된 블록 하나가 모든 호출자에 대해 해당 함수를 Rust로 다시 묶는다. TS/JS와 Python에서는 `--only <fn>`이 export를 고르고 `--partial`이 기록된 case가 모두 일치하는 함수를 고른다. `--partial`은 `--only`, `--force`와 함께 쓸 수 없다. PowerShell은 dot-source가 파일의 모든 함수를 다시 묶으므로 일부만 켤 수 없다.

켜기 바로 전에 `rust-anything confidence <crate> --json`을 실행하고, `gate.status`가 `current`이고 `gate.data.passed`가 `true`일 때만 `enable`한다. 아니면 `gate`를 다시 통과시킨다. `enable`은 마지막 `gate`가 답에서 실패했을 때만 거부하고, 그 뒤에 바뀐 port나 `size` 같은 검사의 실패에는 알림만 내고 진행한다.

`rust-anything disable <crate>`는 블록을 바이트 단위로 제거하며, 누가 블록을 고쳤으면 거부한다. 그때는 메시지대로 그 줄을 블록 밖으로 옮겨야 하므로 반환에 적는다. `RUST_ANYTHING_UNIT_<NAME>=original`은 한 번의 실행 동안 원본을 돌린다. 단위가 켜져 있는 동안에는 원본을 고쳐도 효과가 없고 shadow가 비교할 것도 없으므로 먼저 `disable`한다. 소스 파일을 수정하므로 입력이 해당 파일에 대해 enable을 허용할 때만 실행한다(입력 결정표 참고).

`enable`(또는 허용된 shim 편집) 뒤에는 원본 파일이 바뀌었으므로 마지막 단계로 `gate`를 한 번 더 실행한다. 이 마지막 gate가 최종 기준이다. recording 검사에서 기록 이후 원본이 바뀌었다고 나오면 안내된 `fix`(`rust-anything record <crate>`)를 실행한 뒤 `diff`(N/N)와 `gate`를 다시 실행한다. 그 출력은 `<crate>/repack-evidence/gate-final.json`으로 남긴다.

### 5. 완료는 gate 통과를 뜻한다

```sh
rust-anything gate <crate>
```

손으로 `rust/`의 crate 하나로 옮긴 앱 전체(`rust-anything.json`이 없고 case가 `rust/app-cases`에 있는 경우)는 `rust-anything gate <repo> --build "<command>"`로 검사한다. Rust 검사, 그 빌드에 대한 모든 case의 replay, 저장소가 obligations를 두고 있으면 `obligations --check`를 실행한다.

`rust-anything contract <crate>`는 recording을 검증하고 SHA-256 다이제스트를 출력한다. 빌드된 port는 `rust-anything contract <crate> --check <SHA256>`으로 따로 검사한다. 이 검사는 받아들인 차이를 하나도 허용하지 않는다.

검사항목은 fmt, 경고를 오류로 다루는 clippy, cargo 테스트, SAFETY 주석이 있는 경우에만 허용되는 `unsafe`, `unimplemented!` 없음, 원본이 의도적으로 실패하는 모든 지점(`throw`, `raise`, `error` 반환)이 기록된 실패 case에 도달함(gate가 지목하면 `record --inputs`로 추가한다), 원본이 오류를 반환하는 함수 안에 `unwrap`, `expect`, `panic!` 없음(`Err`를 반환한다. 원본도 불가능으로 취급하는 상태에는 `// INFALLIBLE: <why>` 주석을 단다), port 줄 수가 원본 줄 수의 최대 3배에 import와 시그니처용 50줄을 더한 값 이하(이를 넘으면 `analyze`가 제시한 crate를 쓰고 반복 코드를 접는다. crate가 재현하지 못하는 파서처럼 원본과 맞추는 데 더 필요하면 동작을 빼지 말고 반환한다. `[[size]]` 결정은 입력에 있을 때만 쓴다), 모듈 빌드 성공, 모든 공개 항목 존재, 기록된 모든 case 일치다. Rust panic은 기록된 오류와 절대 일치하지 않으므로 원본이 예외를 던지는 곳에서는 `Err`를 반환한다. Swift crate에서만 panic이 트랩이며 기록된 트랩과 일치한다([swift.md](references/languages/swift.md)). gate는 기록된 결과를 코드에 하드코딩하거나, 직전 통과 gate보다 테스트·assertion 수가 줄었거나, 수정된 `cases.jsonl`로 실행한 port도 실패 처리한다. 모든 결과는 직접 계산하고, 테스트나 recording을 절대 약화하지 않는다.

#### gate 판정 읽기

`gate --json`의 검사는 `passed: true`이면서 `outcome`이 `not_run`, `unsupported`, `warning`일 수 있다. `passed`만 읽으면 실행하지 않은 검사를 통과로 적게 된다. 이 스킬의 PASS는 다음을 모두 만족할 때다.

1. 최상위 `passed`가 `true`이고 `answer`가 `matches`다.
2. `behavior`, `build`, `api`, `recording`의 `outcome`이 `passed`이고, `behavior`의 `matched`와 `total`이 같다.
3. `comparison`의 `float_tolerance`, `ignore_key_order`, `known_diffs`, `dropped`와 `progress`의 `known_failing`이 비어 있거나 0이다. 아니면 그 완화가 입력에 있고 반환에 적혀 있다.

`outcome`이 `passed`가 아닌 나머지 검사는 이렇게 적는다.

| outcome | 처리 |
|---|---|
| `not_run` | 사유를 읽는다. 처음 실행한 gate의 `tests`("no baseline to compare with")처럼 비교할 이전 값이 없는 것과 설정하지 않은 budget은 `NOT_APPLICABLE`로 적는다. 그 밖에는 원인을 없애고 다시 실행한다. `held-out`이 끝내 실행되지 않으면 `NOT_RUN`이고 결과는 `INCOMPLETE`다 |
| `unsupported` | 도구가 그 언어에서 지원하지 않는 검사다. `NOT_APPLICABLE`과 사유로 적는다. `held-out`이면(Java 등) 판정이 기록된 호출까지만 말한다고 적는다 |
| `warning` | `error cases`는 그 자리에 닿는 입력을 기록한다. `side effects`는 직접 호출만 보므로 경고가 없어도 절차 3c로 확인하고, gate가 비교하지 않았다고 적는다. 그 밖의 경고와 없애지 못한 경고는 위험으로 적는다 |

검사한 것까지만 말한다. `say`는 고치지 않고 그대로 옮긴다. `tested`는 그 입력에서 비교했다는 뜻이고, `measured`는 이 머신에서 잰 시간이며, `unknown`은 실행하지 않았거나 끝나지 않은 검사다. 모든 `unknown` 줄과 "rests on" 뒤의 내용은 gate가 통과해도 반환에 적는다. 시험 결과를 증명이라고 하지 않으며, 여러 검사가 통과했다고 근거의 수준을 올리지 않는다.

#### 판정을 느슨하게 하지 않는다

다음은 통과를 약하게 만든다. 입력에 플래그나 결정의 이름과 대상 crate가 있을 때만 쓴다(입력 결정표 참고). 허용은 그 crate의 그 플래그 하나에만 적용된다.

- 플래그: `--accept-known-diffs`, `--accept-known-failures`, `--accept-missing-baseline`, `--accept-trust-changes`, `--accept-smaller-recording`, `--accept-dropped`와 `record --allow-dropped`, `--float-tolerance`(`1e-6`을 넘으면 `--allow-large-tolerance`도), `--ignore-key-order`, `record --no-messages`, `enable --force`.
- 결정과 파일: `[[size]]` 결정이나 `proved_dependencies` 항목을 쓰는 것, `obligations size`, `known-diffs.jsonl`이나 `known-failures.txt`에 줄을 더하는 것, `gate-settings.json`의 budget을 올리는 것, `rust-anything.json`의 `domain`을 좁히는 것, `go --min-cases`를 낮추는 것.
- 허용이 있어도 하지 않는 것: `recorded-from.json`, `.rust-anything/tests.json`, 기록된 case를 지우는 것.

완화는 판정의 첫 줄에 출력되므로 반환에 옮긴다. `comparison`에 허용 오차, 받아들인 차이, 버린 입력이 있는 통과는 더 약한 통과라고 적는다.

#### 끝내기 전의 검토

단위를 끝났다고 하기 전에 호스트의 서브에이전트 기능으로 새 맥락의 검토를 받는다. 작성자의 추론을 넘기지 않고 원본 단위, `port.rs`, `rules`, `gate` 출력만 준다. 검토자는 파일을 바꾸지 않고, port가 원본과 다르게 하지만 어떤 case도 검사하지 않는 것을 찾는다(조용한 기본값, 바뀐 오류, 표준 라이브러리 루틴을 손으로 쓴 것, case가 덮지 않는 입력). 발견은 주석이 아니라 case(`record --inputs`)나 수정으로 바꾼다. 호스트에 서브에이전트가 없거나 입력이 위임을 금지하면 같은 질문으로 직접 점검하고, 독립 검토는 `NOT_RUN`으로 적는다. 이 항목은 필수 검사가 아니므로 그 이유만으로 `INCOMPLETE`가 되지 않는다.

여러 에이전트가 한 port를 나눠 옮기면 고치기 전에 각자 단위, 닫을 case, 바꿀 경로를 시각과 함께 선점으로 적는다(앱 전체는 `rust/MAP.md`. [whole-app.md](references/whole-app.md) 참고). 다른 선점을 먼저 읽고 경로가 겹치지 않는 일을 고른다. 선점은 알림일 뿐 잠금이 아니다. 체크포인트마다 갱신하고, 두 시간 동안 갱신되지 않은 것은 풀린 것으로 본다.

그다음 아래의 클린코드 후단을 실행하고 사용자에게 보고한다. **입력 목록에 있는 다음 단위로만 이어 가며, 없으면 멈춘다.** 보고에는 다음을 담는다.

- 바뀐 내용(파일, 함수, bridge, batch),
- gate의 `say`와 `unknown` 줄, diff 건수, bench 수치,
- 남은 동작 차이나 위험(예: napi `String`이 lone surrogate를 거부함)과 계획에 남은 항목.

### `size` 검사가 실패할 때

gate의 `size`는 port(생성 파일을 뺀 `src/port.rs`와 그 하위 모듈)가 원본 줄 수의 3배에 50을 더한 값을 넘으면 실패한다. 넘었다면 그 단위를 반환하기 전에 다음 순서로 줄인다.

1. 「맞출 입력의 범위」 밖의 값을 다루는 코드를 뺀다. 그런 값을 `--inputs`에 넣었으면 그 줄을 빼고 다시 `record`한다.
2. `rust-anything analyze <repo> --json`이 그 단위에 제시한 crate(예: 정규화, Unicode 성질, 숫자 서식)로, 손으로 쓴 같은 기능의 코드를 바꾼다. 손으로 만든 문자 표나 생성한 표 모듈도 port의 줄이다.
3. 같은 꼴로 되풀이된 분기·변환은 함수 하나나 표 한 개로 접는다.
4. 원 언어 런타임의 일반 의미(모든 타입 강제 변환, 표준 라이브러리 전체)를 통째로 다시 만들지 않는다. 범위 안의 값이 원본 코드에서 실제로 지나는 경로만 옮기고, 그 결과·오류는 그대로 맞춘다.
5. 줄인 뒤 `build`·`diff`(N/N)·`gate`를 다시 실행한다. 그래도 넘으면 `INCOMPLETE`로 반환한다. 이때 필요한 결정(size 예외, 또는 단위 나누기)과 줄 수(`gate`의 `detail`)를 적는다. 짧은 함수가 많은 Python 단위는 옳은 port도 한도를 넘을 수 있다(관측: 함수 11개, 5.2배).

## 클린코드 후단

단위의 첫 `gate`가 PASS하고 절차 3c를 마치면 [클린코드 기준](references/clean-code.md)으로 `src/port.rs`를 정리하고 gate를 다시 통과시킨다. 충실 번역 단계(절차 0~5)에서는 원본의 구조·타입·오류 경로를 그대로 옮기고, 관용화는 이 단계에서만 한다.

근거 파일은 crate마다 `<crate>/repack-evidence/`에 둔다.

| 파일 | 내용 |
|---|---|
| `gate-faithful.json` | 첫 PASS gate의 `rust-anything gate <crate> --json` 출력 |
| `port.faithful.rs` | 그때의 `src/port.rs` 사본 |
| `gate-clean.json` | 정리 뒤(되돌렸으면 되돌린 뒤) `rust-anything gate <crate> --json` 출력 |

1. `src/port.rs`를 바꾸기 전에 `mkdir -p <crate>/repack-evidence` 뒤 `rust-anything gate <crate> --json > <crate>/repack-evidence/gate-faithful.json`을 실행한다. 출력이 「gate 판정 읽기」의 PASS가 아니면 절차 5로 돌아가 고친 뒤 다시 실행한다. PASS면 `src/port.rs`를 `<crate>/repack-evidence/port.faithful.rs`로 복사한다.
2. clean-code.md의 판단 순서대로 이름·타입·책임을 정리한다. 내보낸 함수의 이름·시그니처, 오류 문자열, 관찰 동작은 바꾸지 않는다. 테스트·assertion을 줄이지 않는다.
3. `rust-anything build <crate>`, `rust-anything diff <crate>`(N/N), `rust-anything gate <crate> --json > <crate>/repack-evidence/gate-clean.json`을 실행한다. TS/JS N-API와 PyO3 port는 `rust-anything equiv <crate> --reference <crate>/repack-evidence/port.faithful.rs`로 정리 전후가 달라지는 입력이 없는지도 본다. 이어서 절차 3c를 다시 하고, 그 때문에 port나 case가 바뀌면 이 단계를 되풀이한다.
4. 정리가 diff, gate, 절차 3c를 깨고 같은 범위에서 고칠 수 없으면 `port.faithful.rs`를 `src/port.rs`로 되돌린다. build·diff·gate를 다시 실행해 `gate-clean.json`을 되돌린 상태의 출력으로 남기고, `PORTING.md`에 되돌린 사유와 실패한 검사를 적는다.
5. 정리할 것이 없었으면 `port.faithful.rs`와 `src/port.rs`가 같다. 3을 그대로 실행하고 `PORTING.md`에 정리할 것이 없었던 사유를 적는다.

끝난 뒤 빌드된 모듈은 최종 `src/port.rs`의 것이어야 한다. enable한 단위도 마지막 `build`로 그 상태가 된다.

enable이나 허용된 shim 편집은 정리(위 1~5)가 끝나고 `gate-clean.json`이 PASS인 뒤에만 한다. `enable`이 원본 파일에 넣는 블록도 원본의 줄 수로 세어 그 뒤의 `size` 한도가 느슨해지므로, `gate-clean.json`의 `size` 실패를 `gate-final.json`의 통과로 갈음하지 않는다. 켜기 바로 전의 확인은 절차 4를 따른다. 그 뒤에는 절차 4의 마지막 gate를 실행하고 그 출력을 `<crate>/repack-evidence/gate-final.json`에 남긴다. 연결하지 않은 단위는 `gate-clean.json`이 마지막 gate다. `COMPLETE`는 `gate-clean.json`과 마지막 gate가 모두 PASS일 때만이다.
