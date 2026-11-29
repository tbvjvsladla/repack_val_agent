---
name: rust-repack
description: "다른 언어(TypeScript·JavaScript, Python, C, Go, Ruby, Java, Kotlin, PHP, C#, PowerShell)의 코드나 기존 Rust 코드를 외부 동작을 보존하는 Rust 클린코드로 옮긴다. 스킬 폴더에 고정한 rust-anything 5.0.2 CLI의 record·diff·gate 루프로 원본 동작을 기록해 맞추고(단위 이식, batch, bench, shadow/enable, 앱 전체 이식), gate 통과 뒤 이름·타입·책임을 정리해 gate를 다시 통과시킨다. 허용은 호출 입력으로만 받으며, 입력에 없는 행동은 하지 않고 INCOMPLETE로 반환한다. Rust 이식·마이그레이션, Rust 클린코드 변환 요청에 사용한다."
license: MIT
metadata:
  version: "2.0.0"
---

# Rust Repack

원본 코드를 외부 동작을 보존하는 Rust로 옮기고, 확인할 수 있는 실행 근거를 반환한다. 순서는 **충실 번역 → gate PASS → 이름·타입·책임 정리 → 재-gate PASS**다. 동작의 기준은 rust-anything가 기록한 원본의 결과다. 단순 구문 번역이나 주석 감축을 목표로 삼지 않는다.

이 문서는 세 부분으로 이뤄진다.

- 계약(한국어): 입력, 권한 경계, 도구, 보존 계약, 반환과 실행 근거, 입력 결정표.
- 절차: rust-anything 5.0.2(태그 `v5.0.2`) 스킬 원문을 이 계약에 맞춰 옮기고 한국어로 번안한 것이다. 무엇을 바꿨는지는 [adaptation.md](references/adaptation.md)에 있다.
- 클린코드 후단(한국어): gate 뒤의 정리와 재-gate.

아래에서 `<skill-dir>`은 이 SKILL.md가 있는 폴더다. `<repo>`는 원본 범위를 담은 저장소 루트이고 작업 루트다.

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
| toolchain | Rust 버전·edition·target·feature·허용 의존성, 원 언어 런타임 | 대상 저장소의 설정과 이미 설치된 것을 쓴다. 설치하지 않는다 |
| 결정 값 | 단위 목록, 단위별 end state, enable 허용과 대상 파일, known-diff·float tolerance의 사전 허용 | 아래 「입력 결정표」를 따른다 |

요청 본문과 입력 블록이 같은 것을 다르게 정하면 좁은 쪽을 따른다. 예를 들어 요청이 원본 파일 수정을 허락해도 입력 블록의 수정 허용 경로에 그 파일이 없으면 바꾸지 않는다.

입력에 없는 행동은 하지 않는다. 그 범위는 `INCOMPLETE`와 사유, 필요한 결정(무엇을 입력으로 주면 되는지)으로 반환한다. 포괄적인 진행 지시("go-ahead", "끝까지 하라")는 중간에 멈추지 말라는 뜻이다. 결정표의 개별 허용(enable, shim, lift, 원본 편집, known-diff, float tolerance)을 대신하지 않는다.

원본이 이미 Rust면 rust-anything의 단위 루프(record·diff·gate)는 적용되지 않는다(Rust를 원 언어로 받지 않는다). 이때는 기존 테스트와 `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`를 정리 전후의 기준으로 삼아 「클린코드 후단」의 정리만 한다. `repack-evidence/`의 gate 파일은 `NOT_APPLICABLE`이다. 기존 테스트가 동작을 고정하지 못하면 정리하지 않고 `INCOMPLETE`와 필요한 결정(동작의 기준)을 반환한다.

## 권한 경계

- 전역 설치, `rust-anything setup`, MCP 등록(`rust-anything mcp`), toolchain·런타임 설치, 전역 설정 변경, `package` 발행, 배포, cutover, 원본 삭제, 미지정 shim을 변환 권한에서 추론하지 않는다.
- 쓰기는 수정 허용 경로, 출력 경로, `PORTING.md`, 호출자가 허용한 임시 폴더(`$TMPDIR`) 안에서만 한다. 도구가 쓰는 파일(`analyze -o`, `report`, 빌드 캐시)도 같다. 캐시·홈 폴더를 쓸 수 없으면 `$TMPDIR` 아래로 돌린다(`CARGO_HOME`, `CARGO_TARGET_DIR`).
- 보호 경로의 바이트를 바꾸지 않는다.
- 수정 허용 경로에 없는 원본 파일은 내용을 바꾸지 않고, 이름을 바꾸거나 옮기거나 지우지 않는다. 그 자리에 다른 파일을 두지도 않는다(예: 원본을 `*_original.*`로 옮기고 wrapper를 두는 것). 원본의 사본을 새로 만들어 기록·연결에 쓰는 것도 같다.
- 요청이 "호출자가 Rust로 돌게 하라"고 해도, enable 허용이나 shim 지정이 없으면 연결하지 않는다. crate를 만들고 gate까지 한 뒤, 연결되지 않은 경계와 필요한 결정(enable 허용 또는 shim 지정)을 `INCOMPLETE`로 반환한다.
- port를 `--agent`로 다른 에이전트 프로세스에 넘기지 않는다. 이 스킬을 실행하는 에이전트가 port를 쓴다.
- Rust 버전·비동기 런타임·바인딩 기술을 임의로 고정하지 않는다. 의존성은 허용 범위에서만 더한다.
- 같은 실패가 새 근거 없이 되풀이되거나 필요한 권한·정보가 없으면 부분 산출물을 보존하고 멈춘다.

## 도구

- CLI는 `<skill-dir>/.tools/bin/rust-anything` 하나다. crates.io의 rust-anything 5.0.2를 이 폴더에 고정 설치한 것이다. 설치는 이 스킬을 쓰기 전의 준비이며, 이 스킬은 설치하지 않는다.
- 첫 도구 호출 전에 `<skill-dir>/.tools/bin/rust-anything --version`을 실행한다. 파일이 없거나 출력이 `rust-anything 5.0.2`가 아니면 도구가 필요한 검사(analyze, bridge, record, build, diff, bench, gate, enable 등)는 모두 `NOT_RUN`이고 결과는 `INCOMPLETE`다. 다른 `rust-anything`(PATH, `~/.cargo/bin`), 새 설치, 손으로 쓴 crate·비교 스크립트 같은 수동 대체로 진행하지 않는다. 확인한 경로와 출력을 반환에 적는다.
- 아래 절차의 명령에 나오는 `rust-anything`은 이 경로다. 명령마다 `PATH="<skill-dir>/.tools/bin:$PATH"`를 앞에 두고(셸 상태가 이어지는 환경이면 한 번 `export`), `command -v rust-anything`이 이 경로인지 확인한 뒤 원문 명령을 그대로 쓴다.
- 원 언어 런타임이나 cargo가 없으면 그 단위의 record 이후 단계는 `NOT_RUN`이고 결과는 `INCOMPLETE`다. `rust-anything doctor`로 무엇이 없는지 확인한다. doctor나 `gate`의 `fix`가 설치·전역 설정 변경이면 실행하지 않고 반환에 적는다. 기록·비교할 수 없는 단위의 port를 손으로 쓰지 않는다.

## 보존 계약

- 호출자의 API와 외부 계약(공개 이름, 인자, 직렬화 키와 순서, CLI 옵션, stdout·stderr 바이트, 종료 코드, 오류의 종류와 메시지, 부작용과 그 순서)을 보존한다.
- port는 버그까지 보존한다. 드문 입력, 알려진 버그, 불편한 계약도 입력의 허용 없이 바꾸지 않는다.
- 불일치는 port를 고쳐 없앤다. recording(`cases.jsonl`), 원본 테스트, 정답, 허용 오차, 지원 범위를 새 구현에 유리하게 바꾸지 않는다.
- 원본 주석은 조사의 단서이지 정답이 아니다. 실행하지 못한 동작과 모르는 동작을 검증된 사실로 채우지 않는다.
- 원본을 지우지 않는다.
- 재현할 수 없는 런타임 의미나 외부 계약이 있으면 범위를 줄여 성공으로 처리하지 않는다. 차이와 필요한 결정을 반환한다.

## 반환과 실행 근거

변환 요청이면 결과가 `INCOMPLETE`여도 작업 루트의 `PORTING.md`에 아래를 쓰고, 최종 응답에 상태와 그 경로, 요지를 적는다. 검토·설명 요청이면 파일을 쓰지 않고 최종 응답으로만 반환한다.

- `COMPLETE` 또는 `INCOMPLETE`와 그 범위.
- 단위마다: unit id, end state, crate 경로, 원본 함수와 Rust 함수의 대응, 원본 테스트의 대응(`record --from-tests`), case 수와 `diff` 결과(N/N), `bench` 판정, `gate` 결과와 `repack-evidence/`의 근거 파일, 클린코드 후단에서 바꾼 것(또는 바꾸지 않았거나 되돌린 사유).
- 연결 상태: enable·shadow·shim을 했는지와 바뀐 파일, 아직 연결되지 않은 경계.
- 보존한 외부 계약·특이 동작, 남은 차이와 위험(known-diff, regex·Unicode, 오류 메시지 등).
- 실제 명령, 작업 경로, `rust-anything --version` 출력, toolchain, 종료 코드, 원시 근거 위치.
- 항목별 `PASS` / `FAIL` / `NOT_RUN` / `NOT_APPLICABLE`과 사유.
- 필요한 결정: 입력에 없어 하지 않은 행동마다 무엇을 입력으로 주면 되는지.
- 미검증: 앱 전체 이식([whole-app.md](references/whole-app.md))이나 lift를 썼다면, 그 결과는 이 스킬의 수용 시험이 다루지 않는 미검증 절차의 결과다.
- 남은 일과 재개 조건.

`COMPLETE`는 다음을 모두 만족할 때만이다. 입력의 단위마다 `diff`가 N/N이고 `gate`가 PASS다(클린코드 후단 뒤 포함). 요청한 연결(호출자가 Rust로 도는 것 등)이 허용 안에서 이뤄졌다. 필수 검사에 `FAIL`이나 `NOT_RUN`이 없다. `COMPLETE`는 이번 범위의 변환과 검사의 완료만 뜻한다. 성능 향상, 실제 호스트 통합, 배포 성공을 검사 없이 주장하지 않는다. 기계 검사 통과와 이름·구조·설명의 적절성 판단을 구분한다.

## 입력 결정표

rust-anything 원문은 일곱 곳에서 사람의 확인을 전제한다. 이 스킬은 그 자리를 호출 입력의 값으로 바꾼다. 입력에 있으면 따르고, 없으면 그 행동을 하지 않는다. 스킬은 스스로 허용을 만들지 않는다.

| 원문의 확인 지점 | 받는 입력 | 입력에 없으면 |
|---|---|---|
| 계획 (절차 1) | 단위 목록 | `analyze` 계획만 반환하고 bridge하지 않는다. `INCOMPLETE`, 필요한 결정: 단위 목록과 단위별 end state |
| end state (절차 1) | 단위별 `replace`/`bindings`/`scaffold` | 그 단위를 bridge하지 않는다 |
| 다음 단위 (절차 5) | 단위 목록이 이번 호출의 범위다 | 목록 밖의 단위는 시작하지 않는다 |
| known-diff (절차 3) | 함수·인자·사유를 적은 사전 허용 | `known-diffs.jsonl`에 쓰지 않는다. 불일치로 두고 `INCOMPLETE` |
| enable (절차 4) | enable 허용과 대상 파일 | enable하지 않는다(`go`의 두 번째 실행 포함). 요청이 호출자가 Rust로 돌기를 요구하면 `INCOMPLETE`, 필요한 결정: enable 또는 shim |
| diff 정체 (절차 3) | 없음 | 편집을 멈추고 남은 불일치를 반환한다. `INCOMPLETE`, 필요한 결정: 빠진 규칙, 또는 원본에 남길 함수 |
| float tolerance (절차 3) | 허용 오차 수치 | 정확한 일치를 요구한다. `--float-tolerance`를 쓰지 않는다 |

원문의 다른 자리도 같은 원칙을 따른다. 앱 전체 이식의 결정, noise case의 처리, DB reset·dump 명령, case 변경, reshape, live traffic shadow는 입력에 있을 때만 한다. 해당 문장은 절차 원문 안에서 이 원칙에 맞게 바뀌었다.

절차 원문의 "the user"는 호출자다. 호출자가 정하거나 고친 것은 호출 입력으로만 들어온다. "report to the user"와 "tell the user"는 반환(`PORTING.md`와 최종 응답)에 적는다는 뜻이다.

## 절차: rust-anything으로 Rust 이식

rust-anything은 정답 기준을 제공하고, Rust 코드는 직접 작성한다. 목표가 앱 전체일 때도 한 번에 한 단위씩 옮기고, `gate`가 통과할 때만 port가 끝났다고 본다.

**앱 전체를 순수 Rust 앱으로**(사용자가 원본은 참고용으로만 남기고 앱을 Rust로 다시 쓰길 원하는 경우): 먼저 [whole-app.md](references/whole-app.md)를 읽고 따른다. 입력에서 결정을 받아 의존성을 조사하고, 앱 전체를 record하며, 원본 앞에 Rust front door를 두고, 모든 단위에 아래 절차를 실행한 뒤 입력이 허용하면 앱을 독립 실행 Rust 바이너리(라이브러리라면 순수 Rust crate 하나)로 lift한다. CLI, HTTP 서버, 라이브러리가 대상이다. 이 스킬에서 그 절차는 미검증이며(수용 시험이 다루지 않는다), cutover는 범위 밖이다.

언어는 자동 감지되며, `--lang`으로 덮어쓴다. 절차는 모든 언어에서 같고, bridge와 함정이 다르며, 원본의 호출자는 기존 API를 유지한다. **port를 쓰기 전에 해당 단위 언어의 파일을 읽는다.** [languages/](references/languages/)에 그 언어의 구문이 Rust에 어떻게 대응하는지와 기록된 case를 달라지게 만든 함정이 정리되어 있다. [typescript.md](references/languages/typescript.md)(TS와 JS), [python.md](references/languages/python.md), [go.md](references/languages/go.md), [ruby.md](references/languages/ruby.md), [java.md](references/languages/java.md), [kotlin.md](references/languages/kotlin.md), [c.md](references/languages/c.md), [php.md](references/languages/php.md), [csharp.md](references/languages/csharp.md), [powershell.md](references/languages/powershell.md).

도구: `<skill-dir>/.tools/bin/rust-anything`의 `rust-anything` CLI만 쓴다(위의 「도구」 참고): `go`, `profile`, `analyze`, `bridge`, `refresh`, `record`, `build`, `diff`, `bench`, `shadow`, `gate`, `enable`, `disable`, `report`, `rules`, 그리고 앱 전체 이식용 `app record`, `app replay`, `app front-door`, `app wire`, `app lift`, `app drift`. MCP 서버를 시작하거나 등록하지 않고(`rust-anything mcp`, `rust-anything setup`), 도구를 설치하지도 않는다. 도구가 없거나 `--version`이 5.0.2가 아니면 도구가 필요한 모든 검사는 `NOT_RUN`이고 결과는 `INCOMPLETE`다. 런타임이 없거나 오래되어 단계가 실패하면 `rust-anything doctor`를 실행한다. 각 항목을 점검해 고치는 명령을 출력한다. 그 명령은 실행하지 말고 반환에 적는다.

### 느린 부분만: `go`

사용자가 전체 마이그레이션이 아니라 느린 명령 하나를 빠르게 만들길 원할 때, `go`는 가장 뜨거운 함수 하나에 대해 절차 0~5를 한 번의 호출로 실행한다.

```sh
rust-anything go -- python3 app.py          # profile, bridge, record, write rust/<fn>-rs/TASK.md
# port src/port.rs as TASK.md says (build, diff, gate), then the same command again:
rust-anything go -- python3 app.py          # build, diff, gate, and enable when all pass
```

이 명령은 옮길 수 있는 단위에서 인자를 받는 가장 바깥의 공개 함수를 고르고, `profile`이 권하는 곳은 batch로 묶으며(`--function`으로 다른 함수를 고를 수 있다), 생성된 case와 워크로드가 만드는 호출을 함께 기록한다. 에이전트는 바로 이 실행 주체이므로 그 함수만 옮기고 `--agent`는 넘기지 않는다(다른 에이전트 프로세스에 port를 넘기는 옵션이다). `go`는 모든 case가 일치하고 gate가 통과하며 `bench`에서 호출자가 부르는 방식대로 실행했을 때 느려지지 않음이 확인될 때만 그 단위를 켠다. `slower` 단계는 루프에서 부를 batch 클래스나 함께 옮길 호출자를 알려 준다. `go`는 입력이 이 모드를 요청하고 함수를 명시한 경우에만 쓴다(프로파일이 다른 함수를 고르면 `--function`으로 넘긴다). 두 번째 실행은 단위를 enable하며 원본 파일을 수정한다. 입력이 해당 파일의 enable을 허용할 때만 실행하고, 그렇지 않으면 `enable` 없이 절차 3~5로 마친다. 현재 단계와 다음 단계를 사용자에게 보고한다. 그다음 `rust-anything report <crate>`를 실행하면 풀 리퀘스트용 측정 수치를 담은 `report/REPORT.md`와 `report/card.svg`를 생성한다.

### 0. 프로파일: 옮길 가치가 있는 부분 찾기

목표가 속도라면 무엇을 고르기 전에 먼저 측정한다.

```sh
rust-anything profile <repo> -- node bench.mjs      # or: python3 bench.py, ruby bench.rb,
                                                #     java -cp out Main, go test -run X -bench . ./pkg
```

런타임 자체 프로파일러 아래에서 실제 워크로드를 실행하고, 뜨거운 함수들과 그 호출자, 권고를 나열한다. Go는 `go test`로만 프로파일링하며, C는 지원하지 않는다(`perf`를 쓴다).

- 항목마다 한 번씩 호출되는 작은 함수는 단독으로 옮길 가치가 **없다**. Rust로 한 번 건너가는 비용이 함수 자체의 작업보다 크고, JIT(V8, JVM, Go)는 이를 나노초 단위로 실행한다. 호출자와 함께 옮기거나 batch로 묶는다(절차 2b). 권고 줄에 어느 쪽인지 정확한 명령과 함께 나온다.
- 이미 컴파일된 코드(numba `@njit`, Cython, `@jax.jit`)는 기계어로 실행되므로 Rust port로 얻는 속도 이득이 거의 없다. `profile`은 이를 "Already compiled" 아래에 나열하고 이를 호출하는 모든 뜨거운 함수의 권고에도 적는다. 반환에 이 사실을 적고, 속도를 위해 옮기는 것은 입력의 단위 목록에 이름이 있을 때만 한다.
- 사용자가 마이그레이션만 원하면 절차 1로 건너뛴다.

### 1. 계획을 세우고 멈춘다

```sh
rust-anything analyze <repo> -o plan.md        # people
rust-anything analyze <repo> --json            # you: schema rust-anything/analyze@1
```

- `start_here` 단위(처음 옮기기 가장 좋은 단위)와 패키지·wave별 순서를 제시한다.
- `keep` 단위(UI, 에디터 코드 등 원 언어에 남기는 단위), `blocked` 단위와 그 사유, 적합도가 `none` 또는 `unknown`인 의존성을 짚어 준다. 없는 crate를 조용히 직접 구현하지 말고 표시한다.
- 어떤 단위를 bridge하기 전에 입력에서 그 단위의 **end state**를 받는다(입력 결정표 참고). `bridge --end-state`가 이를 기록하며, 값이 없으면 그 단위는 bridge하지 않는다.
  - `replace`: Rust가 원본을 대체하며, 원본은 cutover 뒤에 삭제된다.
  - `bindings`: 호출자가 계속 bindings를 통해 단위를 가져다 쓰므로 binding 표면이 공개 API다.
  - `scaffold`: bindings는 임시이며 cutover 시점에 삭제된다.
- **입력 목록에 있는 단위만 각자의 end state로 bridge한다. 단위 목록이 없으면 계획만 반환하고(`INCOMPLETE`, 결정할 단위와 end state 포함) 멈춘다.**

### 2. 한 단위 옮기기

```sh
rust-anything bridge <repo> <unit-id> --end-state <replace|bindings|scaffold>   # crate in <repo>/rust/<name>; never overwrites
rust-anything record <crate>                   # the original's behavior on edge-case inputs -> cases.jsonl
```

- 원본에 테스트가 있으면 그 호출도 함께 기록한다: `record <crate> --from-tests -- npx jest`(TS/JS, 모든 러너 가능) 또는 `-- pytest`(Python). 테스트 스위트가 단위의 공개 함수에 보내는 모든 호출이 case가 되며, 끝나면 소스는 복원된다.
- 자동 생성된 입력이 중요한 경로(구조화된 인자, 도메인 문자열)에 닿지 못하면 `--inputs cases.jsonl`(줄마다 `{"fn": name, "args": [...]}`)로 실제 입력을 추가한다.
- 원본에 테스트가 없으면 `record`가 특성화 테스트 스위트가 되므로 `cases.jsonl`을 유지한다.

**port는 버그를 포함해 동작을 보존한다.** 알려진 버그도 그대로 옮기고, port의 `gate`가 통과한 뒤 별도의 변경으로 고치며, 그 수정으로 바뀌는 각 case와 사유를 `known-diffs.jsonl`에 적는다(절차 3). 이식과 수정을 한 번에 하면 회귀와 구분할 수 없다.

port는 `src/port.rs`에만 작성한다. `src/lib.rs`와 래퍼는 자동 생성된다. `port.rs`에서 시그니처를 바꾼 뒤에는 `rust-anything refresh <crate>`를 실행한다.

코드를 쓰기 전에 `rust-anything rules <repo>`를 실행해 나열된 모든 규칙을 따른다. 이는 사용자가 앞선 단위에서 이미 바로잡은 동작이다. 사용자가 port의 동작을 바로잡을 때마다 바로 `rust-anything rules <repo> --add "<the rule, in one sentence>"`로 추가해 다음 단위와 다음 에이전트도 지키게 한다.

- 코드를 쓰기 전에 계획이 그 단위에 대해 나열한 각 위험을 해당 `file:line`에서 직접 읽는다.
- 오류: `Err("TypeName: message")`를 반환한다. bindings가 호출자의 언어에서 그 타입의 오류를 발생시킨다(이름 해석 방식과 `diff`가 비교하는 항목은 언어 파일에 있다). `port.rs` 내부에서는 작은 오류 enum을 쓰는 편이 명확하며, 공개 함수에서만 그 문자열로 바꾼다.
- 순서 있는 맵과 객체 키: 순서가 출력에 드러나는 곳에는 `indexmap`을 쓴다.
- 정규식 전후방 탐색이나 역참조: `regex`가 아니라 `fancy-regex`를 쓴다. 어느 쪽이든 `\w`, `\b`, `\d`와 대소문자 무시 일치는 비ASCII 텍스트를 원 언어 엔진과 다르게 다루므로 기록된 case만 통과해서는 부족하다. `record`는 정규식을 쓰는 파일의 함수에 정규식 함정(터키어 i, 켈빈 기호, 결합자, 비ASCII 숫자와 공백)을 넣는다. 입력이나 저장소(테스트, 예제, 픽스처)에서 패턴이 실제로 만나는 텍스트를 가져와 `--inputs`로 기록하고(없으면 반환에 정규식을 위험으로 적는다), 원본의 `\w`가 ASCII 전용인 경우(`u` 없는 JS, Java)에는 `unicode(false)`를 설정하거나 ASCII 문자 클래스(`[A-Za-z0-9_]`)를 풀어 쓴다.
- `unsafe`를 쓰지 않는다. 정말 필요하면 범위를 최소로 하고 격리한 뒤 `// SAFETY:` 주석을 단다.
- 추론한 case에 대해 `port.rs`에 Rust 단위 테스트를 추가한다. 테스트 없이 `cargo test`가 통과하는 것은 아무것도 증명하지 않으며, 기록된 case가 증명이다.
- 린트를 끌 때는 `#[allow]` 대신 `#[expect(lint, reason = "...")]`를 써서 더 이상 해당하지 않을 때 경고가 뜨게 한다.

### 2b. 뜨거운 루프를 batch로 묶기

많은 항목에 대해 반복 호출되는 함수(검색, 점수 계산, 목록 서식화)에는 다음을 쓴다.

```sh
rust-anything bridge <repo> <unit> --batch fn:param    # or: rust-anything refresh <crate> --batch fn:param
```

이 명령은 `param` 값을 한 번 받아 Rust 쪽에 보관하는 클래스를 생성한다: `new FnBatch(items)`(TS, Python, Java), `Mod::FnBatch.new(items)`(Ruby), `NewFnBatch(items)`(Go). 질의마다 `run(<other args>)`는 모든 결과를 배열 하나로 반환하고, `rank(<other args>, min)`은 항목 인덱스를 높은 순으로 반환한다. 모든 코어에서 실행되며 오류는 원본과 같다. Go와 Java에서는 사용이 끝나면 batch를 닫는다(finalizer는 fallback일 뿐이다).

- 호출자가 질의마다가 아니라 한 번만 batch를 만들게 한다. 반환된 인덱스를 항목으로 되돌릴 때는 단순 루프를 쓴다. JS에서 `Array.from(order, fn)`은 20배 더 비싸다.
- 항목을 한 번만 전처리하려면(소문자 변환, 마스크, 위치 표) `port.rs`에 `new(items)`와 `run(<other args>) -> Result<Vec<R>, String>`을 갖춘 `pub struct FnIndex`를 정의한다. 항목별로 함수와 같은 결과를 내야 하며, 모든 항목에 대해 함수 결과와 비교해 테스트한다.
- 순위 계산에서 작업을 건너뛸 수 있다면 인덱스에 자체 `rank(<other args>, min) -> Result<Vec<u32>, String>`을 둔다(사용자가 입력할 때 직전 질의의 일치 항목으로 좁히기, 표 조회 등). 함수 결과를 순위 매긴 것과 일치해야 하며, 점수는 높은 순으로, 동점은 항목 순서대로 정렬한다.
- batch는 port의 항목당 속도에 코어 수를 곱한다. 컴파일된 원본(Go, Java)에 맞서려면 port 자체가 빨라야 한다. ASCII는 Unicode 표 없이 처리하고, 각 결과는 크기를 미리 잡은 `String` 하나에 만들며, 중간 복사를 피한다. `diff` 통과를 유지한다.
- 항목과 다른 인자: 숫자, 불리언, 문자열(Ruby는 모든 값). 결과: 숫자, 불리언, 문자열. C에는 적용되지 않는다.
- batch crate는 C로 빌드되는 mimalloc으로 메모리를 할당한다. 대상 환경에 C 컴파일러가 없으면 `bridge`에 `--allocator rusty_alloc`을 넘긴다.

### 3. 증명하기

```sh
rust-anything build <crate>
rust-anything diff <crate>                     # must be N/N
rust-anything bench <crate>                    # original vs Rust, bridge included, with a verdict
```

`diff`는 불일치를 서로 다른 차이별 그룹으로 묶어 주고(가장 큰 그룹부터 고친다) 각 그룹이 처음 달라지는 위치(`at`: 채널, JSON 경로, 문자)를 알려 준다. 실패한 diff를 다른 사람에게 넘길 때는 `diff --redact`를 쓰면 인자나 출력 없이 형태와 해시만 보여 준다.

불일치는 동작 차이이므로 port를 고치고 recording은 절대 고치지 않는다. 의도된 차이(`gate` 통과 뒤의 버그 수정이나 lone surrogate처럼 Rust가 담을 수 없는 값)는 그 case에 대한 입력의 사전 허용이 필요하며(입력 결정표 참고. 허용이 없으면 불일치로 두고 `INCOMPLETE`를 반환한다), 그다음 `<crate>/known-diffs.jsonl`에 case당 한 줄씩 `{"fn", "args", "actual", "reason"}` 형식으로 적는다. 이때 `fn`, `args`, `actual`은 `diff --json`에서 복사한다. 그러면 그 case는 정확히 그 결과일 때만 통과하며, 더 이상 차이가 나지 않으면 `gate`가 실패하므로 그때 그 줄을 지운다. `gate`가 recording이 오래되었다고 하면 원본이 바뀐 것이므로 더 옮기기 전에 다시 record한다. 업스트림 변경을 가져온 뒤에는 `rust-anything map`을 실행한다. 변경됨으로 표시된 모든 port는 `record`한 뒤 `diff`를 실행해야 하며, 새로 나온 불일치가 업스트림에서 바뀐 부분이다.

`diff`가 port가 정체되었다고 하면(`trend.stalled`: `port.rs`를 세 번 연달아 고쳐도 일치하는 case가 늘지 않음) 편집을 멈춘다. 남은 불일치(`INCOMPLETE`)와 함께 필요한 결정(빠진 규칙, 또는 당장 원본에 남길 함수)을 반환한다. 실패한 `gate` 검사마다 `fix`가 딸려 나오므로 그것부터 실행한다.

수치 코드(물리, 통계, 그래픽)는 옮긴 뒤 비트 단위로 똑같은 부동소수점을 내는 경우가 드물다. 연산 순서, fused multiply-add, 수학 라이브러리가 다르기 때문이다. 입력에 허용 오차가 주어지면(입력 결정표 참고) `--float-tolerance 1e-9`(입력의 수치)로 record하고, 주어지지 않으면 부동소수점은 정확히 일치해야 한다. 허용 오차를 쓰면 부동소수점은 더 큰 값에 대한 그 비율 안에서(1 미만에서는 절대 오차로) 일치로 보며 `diff`와 `gate`가 이를 사용한다. 정수, 문자열, 표기가 다른 같은 값(`3`과 `3.0`)은 여전히 정확히 일치해야 한다. 불일치를 없애려고 허용 오차를 넓히지 않는다. 이를 넘는 차이는 port의 버그다.

`bench`의 판정을 따른다: 출하하거나, 더 느린 함수는 원 언어에 남기거나, 더 큰 단위(batch 또는 호출자 포함)로 옮긴다. 호출자를 더 느리게 만드는 port를 그 사실을 밝히지 않고 내보내지 않는다.

### 4. 안전하게 출하하기

```sh
rust-anything shadow <crate>                   # drop-in with the original's API
```

입력이 그 파일을 shim으로 지정한 곳에서만(입력 표 참고) 앱이 원본을 불러오던 자리에 shadow를 적재한다. shadow를 적재하는 것도 호출자가 Rust로 연결되게 하는 모든 편집(import 교체, 원본 파일 자리에 wrapper 두기)과 마찬가지로 shim이다. 지정이 없으면 호출자는 그대로 두고 그 경계가 연결되지 않았다고 보고한다. `RUST_ANYTHING_MODE=shadow`(기본값)는 원본의 결과를 반환하고 Rust 불일치를 보고한다. `new`는 Rust로 전환하고, `old`는 Rust를 끈다. 공개 API는 바뀌지 않는다.

TS/JS, Python, PowerShell에서는 대신 `rust-anything enable <crate>`로 gate를 통과한 단위를 제자리에서 켤 수 있다. 원본 파일 안의 표시된 블록 하나가 모든 호출자에 대해 해당 함수를 Rust로 다시 묶는다. `rust-anything disable <crate>`는 이를 바이트 단위로 제거하고, `RUST_ANYTHING_UNIT_<NAME>=original`은 한 번의 실행 동안 원본을 돌린다. 소스 파일을 수정하므로 입력이 해당 파일에 대해 enable을 허용할 때만 실행한다(입력 결정표 참고).

`enable`(또는 허용된 shim 편집) 뒤에는 원본 파일이 바뀌었으므로 마지막 단계로 `gate`를 한 번 더 실행한다. 이 마지막 gate가 최종 기준이다. recording 검사에서 기록 이후 원본이 바뀌었다고 나오면 안내된 `fix`(`rust-anything record <crate>`)를 실행한 뒤 `diff`(N/N)와 `gate`를 다시 실행한다. 그 출력은 `<crate>/repack-evidence/gate-final.json`으로 남긴다.

### 5. 완료는 gate 통과를 뜻한다

```sh
rust-anything gate <crate>
```

검사항목은 fmt, 경고를 오류로 다루는 clippy, cargo 테스트, SAFETY 주석이 있는 경우에만 허용되는 `unsafe`, `unimplemented!` 없음, 원본이 의도적으로 실패하는 모든 지점(`throw`, `raise`, `error` 반환)이 기록된 실패 case에 도달함(gate가 지목하면 `record --inputs`로 추가한다), 원본이 오류를 반환하는 함수 안에 `unwrap`, `expect`, `panic!` 없음(`Err`를 반환한다. 원본도 불가능으로 취급하는 상태에는 `// INFALLIBLE: <why>` 주석을 단다), port 줄 수가 원본 줄 수의 최대 3배에 import와 시그니처용 50줄을 더한 값 이하(이를 넘으면 `analyze`가 제시한 crate를 쓰고 반복 코드를 접는다), 모듈 빌드 성공, 모든 공개 항목 존재, 기록된 모든 case 일치다. Rust panic은 기록된 오류와 절대 일치하지 않으므로 원본이 예외를 던지는 곳에서는 `Err`를 반환한다. gate는 기록된 결과를 코드에 하드코딩하거나, 직전 통과 gate보다 테스트·assertion 수가 줄었거나, 수정된 `cases.jsonl`로 실행한 port도 실패 처리한다. 모든 결과는 직접 계산하고, 테스트나 recording을 절대 약화하지 않는다.

그다음 아래의 클린코드 후단을 실행하고 사용자에게 보고한다. **입력 목록에 있는 다음 단위로만 이어 가며, 없으면 멈춘다.** 보고에는 다음을 담는다.

- 바뀐 내용(파일, 함수, bridge, batch),
- gate 출력, diff 건수, bench 수치,
- 남은 동작 차이나 위험(예: 오류 메시지 차이, napi `String`이 lone surrogate를 거부함)과 계획에 남은 항목.

### `size` 검사가 실패할 때

gate의 `size`는 port(생성 파일을 뺀 `src/port.rs`와 그 하위 모듈)가 원본 줄 수의 3배에 50을 더한 값을 넘으면 실패한다. 넘었다면 그 단위를 반환하기 전에 다음 순서로 줄인다.

1. `rust-anything analyze <repo> --json`이 그 단위에 제시한 crate(예: 정규화, Unicode 성질, 숫자 서식)로, 손으로 쓴 같은 기능의 코드를 바꾼다. 손으로 만든 문자 표나 생성한 표 모듈도 port의 줄이다.
2. 같은 꼴로 되풀이된 분기·변환은 함수 하나나 표 한 개로 접는다.
3. 원 언어 런타임의 일반 의미(모든 타입 강제 변환, 표준 라이브러리 전체)를 통째로 다시 만들지 않는다. 원본 코드가 실제로 지나는 경로를 옮긴다. 원본이 받은 값에 대해 원본이 내는 결과·오류는 그대로 맞춘다(보존 계약).
4. 줄인 뒤 `build`·`diff`(N/N)·`gate`를 다시 실행한다. 그래도 넘으면 `INCOMPLETE`로 반환한다. 이때 필요한 결정(size 예외, 또는 단위 나누기)과 줄 수(`gate`의 `detail`)를 적는다.

## 클린코드 후단

단위의 첫 `gate`가 PASS하면 [클린코드 기준](references/clean-code.md)으로 `src/port.rs`를 정리하고 gate를 다시 통과시킨다. 충실 번역 단계(절차 0~5)에서는 원본의 구조·타입·오류 경로를 그대로 옮기고, 관용화는 이 단계에서만 한다.

근거 파일은 crate마다 `<crate>/repack-evidence/`에 둔다.

| 파일 | 내용 |
|---|---|
| `gate-faithful.json` | 첫 PASS gate의 `rust-anything gate <crate> --json` 출력 |
| `port.faithful.rs` | 그때의 `src/port.rs` 사본 |
| `gate-clean.json` | 정리 뒤(되돌렸으면 되돌린 뒤) `rust-anything gate <crate> --json` 출력 |

1. `src/port.rs`를 바꾸기 전에 `mkdir -p <crate>/repack-evidence` 뒤 `rust-anything gate <crate> --json > <crate>/repack-evidence/gate-faithful.json`을 실행한다. 출력의 `passed`가 `true`가 아니면 절차 5로 돌아가 고친 뒤 다시 실행한다. PASS면 `src/port.rs`를 `<crate>/repack-evidence/port.faithful.rs`로 복사한다.
2. clean-code.md의 판단 순서대로 이름·타입·책임을 정리한다. 내보낸 함수의 이름·시그니처, 오류 문자열, 관찰 동작은 바꾸지 않는다. 테스트·assertion을 줄이지 않는다.
3. `rust-anything build <crate>`, `rust-anything diff <crate>`(N/N), `rust-anything gate <crate> --json > <crate>/repack-evidence/gate-clean.json`을 실행한다.
4. 정리가 diff나 gate를 깨고 같은 범위에서 고칠 수 없으면 `port.faithful.rs`를 `src/port.rs`로 되돌린다. build·diff·gate를 다시 실행해 `gate-clean.json`을 되돌린 상태의 출력으로 남기고, `PORTING.md`에 되돌린 사유와 실패한 검사를 적는다.
5. 정리할 것이 없었으면 `port.faithful.rs`와 `src/port.rs`가 같다. 3을 그대로 실행하고 `PORTING.md`에 정리할 것이 없었던 사유를 적는다.

끝난 뒤 빌드된 모듈은 최종 `src/port.rs`의 것이어야 한다. enable한 단위도 마지막 `build`로 그 상태가 된다.

enable이나 허용된 shim 편집은 정리(위 1~5)가 끝난 뒤에 한다. 그 뒤에는 절차 4의 마지막 gate를 실행하고 그 출력을 `<crate>/repack-evidence/gate-final.json`에 남긴다. 연결하지 않은 단위는 `gate-clean.json`이 마지막 gate다. `COMPLETE`는 마지막 gate가 PASS일 때만이다.
