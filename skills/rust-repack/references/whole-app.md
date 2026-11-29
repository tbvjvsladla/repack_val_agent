# 앱 전체를 순수 Rust 앱으로 옮기기

> 이 스킬에는 이 절차가 포함되어 있지만 **미검증** 상태이다. 스킬의 수용 테스트에서 이 절차를 실행하지 않으므로 결과는 미검증으로 보고한다. 결정은 호출 입력([SKILL.md](../SKILL.md)의 입력표와 입력 결정표)에서 오며, `app lift`는 입력이 허용할 때만 실행하고, cutover는 범위 밖이다. 아래 명령의 `rust-anything`은 `<skill-dir>/.tools/bin/rust-anything`이다.

목표는 원본과 똑같이 동작하는 독립 실행형 Rust 앱이며, 원본은 참조용으로만 남긴다. 앱은 모든 단계에서 실행 가능한 상태를 유지한다. Rust **front door**가 일찍이 진입점을 맡아 아직 옮기지 않은 부분은 원본에 넘기고, 단위는 [SKILL.md](../SKILL.md)의 절차 1~5를 거쳐 한 번에 하나씩 Rust로 옮기며, 마지막의 **lift**에서 fallback을 제거한다. 결정은 호출자가 호출 입력을 통해 내리며, 사실을 찾는 일은 에이전트가 맡는다.

port를 위해 작성하는 모든 파일은 `<repo>/rust/`에 둔다. 여기에는 `MAP.md`, `DECISIONS.md`, `GLOSSARY.md`, `HANDOFF.md`, `RULES.md`, `research/`, `app-cases/`, 단위 crate들, 그리고 `app/` crate가 포함된다.
출처를 포함한 이 구조의 배경은 아래 문서에 있다:
https://github.com/erkamyaman/rust-anything/blob/main/docs/research/whole-app-port.md

## 지도

앱 전체를 옮기는 작업은 한 세션보다 오래 가므로 `rust/MAP.md`가 세션 사이에 상태를 이어 준다. 여기에는 목표, `DECISIONS.md`의 ADR 색인, 계획에 있는 모든 단위와 그 상태(`open`, `claimed by <session> <date>`, `done`), 미결 질문, 범위 밖 항목을 적는다. 초기 질의 정리가 끝난 뒤 작성하고 계속 최신 상태로 유지한다. 다른 파일을 가리키기만 하고 내용을 복사하지는 않는다.

세션은 시작 전에 지도에서 단위 하나를 **선점**하고, 그 단위를 옮긴 뒤 gate와 replay 결과를 붙여 `done`으로 표시한다. 선점된 단위는 해당 세션에 속하므로 다른 단위를 고른다. 새 세션은 `MAP.md`를 읽는 것으로 시작하고, `HANDOFF.md`가 있으면 이어서 읽는다.

`rust-anything map --write`는 crate 자체에서 `rust/PORT_MAP.md`를 생성한다. 여기에는 Rust로 옮긴 함수와 원본에 남은 함수, case, 마지막 `diff`, 여전히 fallback하는 glue, 아직 옮기지 않은 단위, 원본이 업스트림에서 변경된 port가 담긴다. 각 체크포인트마다 실행해 `MAP.md`와 대조한다. 생성된 파일은 측정된 상태이고, `MAP.md`는 계획과 선점 기록이다.

## 1. 입력에서 결정 확정

port가 의존하는 모든 결정을 호출 입력에서 확정한다. 이를 **설계 트리**로 정리한다. 각 결정은 그에 종속된 결정들로 가지를 뻗는다. **frontier**는 선행 조건이 이미 확정된 모든 결정이다. 입력이 확정하지 않은 결정은 미결로 둔다. 그 결정에 의존하는 단계는 진행하지 않고, 미결 frontier를 한 **라운드**씩 필요한 결정(`INCOMPLETE`)으로 반환에 나열한다. 각 질문에 번호를 매기고 권고안을 제시하며, "yes"로 권고안을 채택할 수 있게 문구를 작성한다:

```
❓ **Q1** - **<title>**: <question, with the choices>

➡️ <recommended answer>
```

이후 호출의 입력이 질문에 답하면 frontier를 다시 계산해 다음 라운드를 나열한다. 다른 미결 질문에 의존하는 질문은 다음 라운드로 미룬다.

사실을 찾는 일은 에이전트의 몫이며 사용자의 몫이 아니다. `analyze --whole-app`과 `profile`을 실행하고 코드를 읽으며, 나머지는 서브에이전트에 맡긴다. `analyze --whole-app`은 앱의 형태와 진입점, 모든 의존성과 그 crate 및 적합도, 옮길 순서대로 정리된 구성 요소, 권고안이 붙은 번호 매긴 결정 목록(keep 단위, 차단된 단위, crate가 없거나 일부만 있는 의존성, 얽힌 단위)을 알려 준다. 트리는 여기서 시작한다. 진행 중인 조회에 의존하는 질문은 기다리고, 나머지를 지금 나열한다.

시작 가지(답변에 따라 트리가 자란다):

- **형태**: CLI, HTTP 서버, 워커, 라이브러리, 데스크톱 또는 UI 앱. 어떤 진입점을 가지는지.
- **범위**: 모든 기능을 포함할지, 쓰이지 않거나 폐기 예정인 기능을 뺄지. `keep` 단위(UI, 편집기 코드)는 Rust 대체 구현을 둘지, Rust 밖에 남길 부분을 둘지.
- **동등성 기준**: 바이트 단위 동일 출력인지, 정규화(키 순서, 부동소수점 서식, 공백, 오류 문구) 후 동등인지. 종료 코드, 오류 메시지, 로그 줄. 수치 코드의 경우 float tolerance(`record`와 `app record`의 `--float-tolerance`, 예: `1e-9`)인지, N단계 후 같은 상태인지.
- **호환성**: 그대로 유지해야 하는 설정 파일, 환경 변수, 디스크 및 와이어 형식, CLI 플래그, HTTP 라우트와 상태 코드.
- **의존성**: 계획에 나열된 모든 외부 의존성에 대응하는 Rust crate, 특히 적합도가 `none`이거나 `unknown`인 항목. 비동기 런타임, HTTP 프레임워크, 데이터베이스 계층.
- **대상**: 플랫폼, 최소 Rust 버전, 패키징, 바이너리 크기 또는 속도 목표.
- **체크포인트**: 멈추고 반환할 지점(기본값: 계획의 각 wave 이후). 다음 wave는 이후 호출의 입력이 지정한다.
- **Cutover**: 한 번에 전환할지, 먼저 Rust 앱을 원본과 나란히 실행할지(기록만 한다. cutover는 이 스킬의 범위 밖이다).

frontier가 비면 완료이다. 입력이 확정한 모든 결정은 짧은 ADR로 `rust/DECISIONS.md`에 각 절로 나누어 기록한다. 순서대로 번호를 매기며 번호를 다시 매기지 않는다. 이 파일이 이후 port 작업의 정본이다:

```
## ADR-007: Keep the config file format
Status: accepted (2026-11-16)   (later: superseded by ADR-012)
Context: <the facts that forced the choice>
Decision: <what we do>
Consequences: <what it rules in and out>
```

결정이 바뀌면 이전 결정을 대체하는 새 ADR을 추가한다. 그 옆에 `rust/GLOSSARY.md`를 시작한다. 원본의 각 도메인 용어, 그 뜻, Rust에서의 이름(타입, 모듈, 함수)을 적어 모든 단위가 같은 대상을 같은 이름으로 부르게 한다. 단위가 새 용어를 가져올 때마다 추가한다.

## 2. 백그라운드 조사

의존성 및 프레임워크 결정마다, 그리고 계획에서 위험도가 `high`로 표시된 항목마다 백그라운드 서브에이전트를 보내 **1차 출처**만 기준으로 조사하게 한다. 1차 출처는 원본 라이브러리의 자체 문서와 코드, docs.rs, 해당 crate의 저장소, 언어 명세이다. 각 서브에이전트는 `rust/research/<topic>.md` 파일 하나를 작성하며, 모든 주장의 출처를 인용하고 발견한 의미적 함정을 나열한다.

서브에이전트가 읽는 동안 작업을 계속한다. 진행 중인 주제에 의존하는 단위만 그 주제를 기다린다. 어떤 단위를 옮기기 전에 해당 단위가 걸친 주제의 파일을 읽는다.

## 3. 앱 전체 기록

이후 모든 빌드가 같은 동작을 따르도록 앱이 외부에서 어떻게 동작하는지 포착한다:

- **CLI**: 입력으로 인자, stdin, 환경 변수; 출력으로 stdout, stderr, 종료 코드, 기록된 파일.
- **HTTP 서버**: 입력으로 요청; 출력으로 상태, 중요한 헤더, 본문.
- **라이브러리**: 각 단위에서 `rust-anything record`로 공개 API를 기록한다. replay할 프로세스가 없으므로 `app record`는 건너뛴다. 단위의 기록된 case가 증명이 된다.

입력으로는 앱의 테스트, 예제, 실제 워크로드, 오류 경로(잘못된 입력, 없는 파일, 실패한 호출), 그리고 의미적 함정(비ASCII 및 이모지 문자열, 음수 나눗셈과 나머지, 정수 오버플로, 매우 크거나 작은 부동소수점, 맵과 집합의 순서, 정규식 전후방 탐색)을 쓴다.

모든 case에 대해 원본을 두 번 실행한다. 원본의 실행끼리 서로 다른 부분은 **noise**이며, `app record`는 이를 세 종류로 분류해 case별로 나열한다:

- `values`: 줄의 일부가 바뀐 경우(타임스탬프, ID). `[..]` 와일드카드가 된다.
- `order`: 같은 줄이 다른 순서로 나온 경우(해시 맵, 동시성). replay는 순서를 가리지 않고 비교하지만, port는 정확히 그 줄들을 출력해야 한다.
- `lines`: 줄 수가 달라진 경우. 그 구간은 무엇이든 일치하는 `...`가 된다.

noise를 묵묵히 넘기지 않는다. `order`나 `lines` case는 port에서 실제로 동작이 달라질 수 있는 바로 그 지점이다. 각 항목의 답은 입력에서 가져오고(순서가 계약의 일부인지, 출력을 정렬해야 하는지), 입력이 확정하지 않은 항목은 필요한 결정으로 나열하며, 가능한 경우 `lines` 와일드카드를 수동으로, 또는 출력을 안정시키는 입력으로 좁힌다. noise는 port가 아니라 case에서 정규화한다. `rust-anything app record <repo> -- <command that runs the original>`이 이 모든 일을 처리한다. 앱의 문서화된 예제, 수집한 테스트·워크로드·오류 경로를 넣는 `--inputs`, 함정, 두 번 실행, 이름 붙은 noise를 다루는 `--normalize`가 포함된다. CLI의 case는 `rust/app-cases/`의 trycmd 파일이다. 서버는 `--http`를 붙인다. 명령이 서버를 띄우며 포트는 `PORT`나 `{port}`(고정이면 `--port`)에서 받고, 요청은 문서의 `curl` 줄과 `--inputs`(`{"method", "path", "headers", "body"}`)에서 가져와 `rust/app-cases/http/`에 저장한다. PHP 서버는 `php -S 127.0.0.1:{port} router.php`로 실행하고, C# 앱은 빌드된 상태로 기록한다(`dotnet out/app.dll`, 서버는 `--urls http://127.0.0.1:{port}`). 앱이 이메일을 보내거나 웹훅·API를 호출하거나 데이터베이스에 쓰면 그 효과도 함께 기록한다. `--effects http,smtp`(자체 URL이나 메일 설정은 `--effect-env VAR=KIND`), 데이터베이스에는 `--db-reset`과 `--db-dump`를 쓴다. 데이터베이스가 로컬 파일이 아니면 입력에서 reset과 dump 명령을 가져온다. 이 명령이 없으면 데이터베이스는 기록하지 않고 필요한 결정으로 나열한다. 그다음 `rust-anything app replay <repo>`를 실행한다. 원본은 100% 통과해야 한다. 플래그는 `rust/app-cases/rust-anything.json`에 저장되며, 다시 기록할 때 어떤 설정이 유지·병합·초기화되는지는 [저장된 설정](https://github.com/erkamyaman/rust-anything/blob/main/docs/whole-apps.md#saved-settings-rustapp-casesrust-anythingjson)을 본다.

## 4. front door 구축

이제부터 진입점을 소유하는 `rust/app`을 만들고, `DECISIONS.md`에 따라 인자 파서, 설정 로딩, 서버 설정을 넣는다. 아직 처리하지 않는 모든 것은 원본으로 fallback한다:

- **CLI**: 같은 인자, stdin, 환경 변수로 원본을 실행하고 그 출력과 종료 코드를 그대로 전달한다.
- **HTTP 서버**: 아직 옮기지 않은 모든 라우트를 원본 서버로 프록시한다.
- **라이브러리**: 공개 API를 가진 Rust crate이다. 원본 패키지는 호출자를 유지하면서 각 단위의 shadow 드롭인을 통해 그 단위의 Rust 구현에 도달한다.

`rust-anything app front-door <repo>`가 이를 스캐폴딩하고 replay한다. CLI에는 기록된 명령과 플래그로부터 clap 파서를, 서버에는 자체 포트에서 원본을 띄워 프록시하는 axum 앱을, 라이브러리(`main`도 서버도 없거나 `--library`인 경우)에는 모든 단위의 export를 나열하는 라이브러리 crate를 만든다. 어떤 단위든 옮기기 전에 front door 대상 `replay`가 100% 일치해야 한다. fallback 횟수를 센다. **fallback rate**는 원본이 여전히 응답하는 case의 비율(라이브러리는 공개 export의 비율)이며, 이 비율은 내려가기만 한다. 스캐폴딩이 끝나면 `rust/app`의 코드는 에이전트가 직접 관리하며, `front-door`는 이를 절대 덮어쓰지 않는다.

## 5. 모든 단위 옮기기

계획의 wave를 가장 아래쪽부터 따라가 모든 단위의 의존성이 이미 Rust가 되게 한다. 얽힌 코어는 주변에 glue를 쓰지 말고 하나의 큰 덩어리로 가져온다. `MAP.md`에서 단위를 선점하고 먼저 `rust-anything rules <repo>`를 실행한다. `rust/RULES.md`에는 사용자가 지금까지 바로잡은 모든 동작이 들어 있으며, port는 각 규칙을 지킨다. 사용자가 동작을 바로잡으면 계속하기 전에 `rust-anything rules <repo> --add "<rule>"`로 추가한다. 각 단위는 `--end-state scaffold`로 SKILL.md의 절차 1~5를 거친 뒤(lift가 bindings를 삭제한다) 다음을 수행한다:

1. 단위를 front door에 연결하고, 해당 단위가 담당하는 부분의 fallback을 중단한다: `rust-anything app wire <repo> <unit> --command <name>`(명령으로 앱 자신의 이름을 쓰면 명령을 지정하지 않은 argv, 즉 인자가 없거나 알 수 없는 명령을 받는다). 서버는 `--route 'GET /users/{id}'`(axum 문법; 메서드 무관은 `/path`, 다른 단위가 응답하지 않는 모든 라우트는 `*`)를 쓴다. `rust/app/src/units/<unit>.rs`에 glue를 작성하고(인자나 요청을 읽어 `<crate>::port`를 호출하고, 원본이 응답하는 것과 똑같이 출력과 종료 코드 또는 상태·헤더·본문을 반환한다) `app wire <repo> <unit>`을 다시 실행한다. 라이브러리는 명령이나 라우트 없이 `app wire <repo> <unit crate>`를 실행한다. 단위의 export가 `rust/app`의 모듈이 되고 `wire`가 단위의 shadow를 생성한다. 원본 패키지가 단위 대신 shadow를 임포트하도록 바꾸어 호출자가 Rust 구현에 도달하게 한다(shim은 입력이 그 파일을 명시한 곳에만 둔다. 그렇지 않으면 해당 단위를 연결되지 않은 상태로 보고한다).
2. `wire`가 replay를 실행한다. 다시 100%가 되고 fallback rate는 낮아진다.
3. `wire`가 추가하는 **kill switch**를 유지한다. lift 전까지 `RUST_ANYTHING_UNIT_<NAME>=original`은 단위를 원본으로 되돌린다(C 라이브러리의 shadow는 빌드 시점에 전환한다).

`replay`가 실패하면 한 번에 하나의 case만 고친다. `rust-anything app replay <repo> --build <build> --case <name>`은 보고서에 이름이 나온 case만(라이브러리는 해당 단위만) 몇 초 안에 매번 같은 방식으로 다시 실행한다. diff를 읽고 가설 하나를 세워 port를 고친 뒤, 그 case가 통과할 때까지 다시 실행하고, 수정이 다른 부분을 깨뜨리지 않았는지 전체 `replay`를 실행한다. 보고서의 "Distinct differences" 표는 같은 방식으로 다른 실패 case들을 묶어 주며, `app replay --redact`는 공유할 수 있게 형태만 남겨 출력한다.

한 wave 안의 단위들은 서로 의존하지 않으므로 wave를 **병렬로** 진행할 수 있다. 조율은 에이전트가 맡고, 각 단위를 단위 ID, `MAP.md` 선점 정보, 읽어야 할 파일(`DECISIONS.md`, `GLOSSARY.md`, 단위의 조사 문서)과 함께 각자의 서브에이전트에 넘긴다. 각 서브에이전트는 SKILL.md의 절차 1~5를 실행해 gate와 diff 결과를 반환하며, 에이전트가 단위를 하나씩 연결하고 매번 replay한다. 서브에이전트가 저지른 모든 실수는 ADR, 용어집 항목, 테스트, 또는 port 규칙(`rules --add`)으로 만들어 다음 단위가 같은 실수를 되풀이하지 못하게 한다.

먼저 원본의 구조, 타입, 오류 경로를 충실하게 옮긴다. `replay`가 통과한 뒤에만 관용적으로 다듬고, 다시 `replay`를 실행한다. 원본이 오류를 반환하거나 던지는 곳에서는 오류를 반환한다. `unwrap`, `expect`, `panic!`은 원본도 불가능하다고 취급하는 상태에만 쓰며 `// INFALLIBLE: <why>`로 표시한다. 원본이 오류를 반환하는 함수에 그 밖의 것이 있거나, 기록된 어떤 case도 도달하지 않는 오류 경로가 있으면 `gate`가 실패한다.

`DECISIONS.md`의 체크포인트에서 멈추고, 완료한 단위, gate 결과, `replay` 결과, fallback rate, 남은 작업을 보고한다. 각 체크포인트마다 `MAP.md`를 갱신하고 새 세션을 위한 `rust/HANDOFF.md`를 작성한다. 여기에는 port의 현재 위치(fallback rate, wave, 다음 단위), 진행 중이거나 깨진 항목, `MAP.md`·지금 중요한 ADR·마지막 replay 보고서로의 링크, 그리고 다음에 불러올 스킬(이 스킬)을 적는다. 파일을 가리키기만 하고 내용을 복사하지 않는다.

## 6. 순수 Rust 앱으로 lift

fallback rate가 0이고 모든 단위가 `gate`를 통과했으며 입력이 lift를 허용하면 `rust-anything app lift <repo>`를 실행한다. 그 허용이 없으면 lift를 다음 단계로 보고하고 멈춘다. 두 조건이 모두 충족되기 전에는 실행을 거부하고 모든 차단 요인(여전히 fallback하는 case의 이름, 라이브러리의 경우 아직 원본에만 있는 export, 아직 스텁인 glue, gate에 실패한 단위)을 나열한다. 그다음 복사본에서 먼저 다음 작업을 수행한다:

1. fallback 경로와 kill switch를 삭제한다.
2. 각 단위 crate를 `rust/app`의 일반 라이브러리로 바꾼다. `cdylib`, bindings, 생성된 래퍼, shadow는 없애고 `rust/app`이 glue를 통해 `port.rs`를 호출한다(라이브러리는 이를 재export한다).
3. lift 체크리스트를 처리한다. 실행 시점에 읽는 자산이나 임베드되지 않은 자산 폴더(조치해야 할 경고), 설치된 환경에서 빌드 또는 검사한 `DECISIONS.md`의 모든 대상, 그리고 `cargo test` 시 trycmd로 `rust/app-cases`를 실행해 CI가 cargo만으로 replay를 돌리게 해 주는 `rust/app/tests/app_cases.rs`가 포함된다(서버는 CI에서 `app replay --build <binary>`를 실행하고, 라이브러리의 case는 lift가 제거하는 bindings를 통해 실행되었으므로 중요한 case를 Rust 테스트로 바꾼다). 라이브러리의 경우 shadow를 여전히 임포트하는 원본 파일도 나열하므로, 참조용으로 남는 원본 자체 모듈을 다시 가리키게 돌린다.
4. 모든 단위 crate와 `rust/app`에서 fmt, clippy `-D warnings`, `cargo test`를 실행한 뒤, 순수 바이너리에 `replay`를 실행한다(라이브러리는 각 `port.rs`가 case와 일치하던 상태 그대로 하나의 crate로 빌드한다).

모든 검사가 통과할 때만 변경 사항을 저장소에 다시 기록한다. 실패하면 저장소는 원래대로 두고 살펴볼 복사본을 알려 준다. 각 `warn` 줄과 건너뛴 대상을 고치고(패키징과 릴리스는 이 스킬의 범위 밖이므로 나열한다), 그다음 사용자에게 보고한다.

## 7. 앱 검증 (cutover는 범위 밖)

`app lift`는 순수 Rust 앱 대상 `replay`로 끝난다. 어떤 변경이든 한 뒤에는 `rust-anything app replay <repo> --build <path to the binary>`를 다시 실행하고, CI에서는 `rust/app`에서 `cargo test`를 실행한다. 모든 case가 `DECISIONS.md`의 기준에 맞게 일치해야 한다. 라이브러리는 lift 전에 모든 단위의 `app replay`가 100%인 것으로 증명하고, 그 뒤에는 `cargo test`와 추가한 Rust 테스트로 증명한다. 불일치는 case가 아니라 port의 버그이다. 입력이 변경을 허용할 때만 case를 바꾸고 그 이유를 `DECISIONS.md`에 기록한다.

그 뒤에도 원본의 변경을 따라가려면 `rust-anything app drift <repo>`를 실행한다(CI에서도 실행한다). 이 명령은 원본과 빌드를 case에 대고 replay하며, 어떤 case도 기록하지 않은 문서화된 예제를 나열한다. 원본이 바꾼 case는 `app record`를 다시 실행한 뒤 변경 사항을 옮겨야 하며, port의 회귀는 port의 버그이다.

lift 이후에는 Rust 앱이 더 이상 원본의 구조를 그대로 따를 필요가 없다. case는 내부가 아니라 앱 경계의 동작을 검사한다. 구조 재정비 패스(옛 배치 때문에만 존재하던 단위 병합, 옮겨 온 우회 코드를 관용적 Rust로 교체, bridge에 필요했던 간접 계층 제거)는 입력이 요청할 때만 한 번에 한 변경씩 수행하며 매 변경 후 `app replay`가 통과해야 한다. 그렇지 않으면 가능한 다음 단계로 반환에 나열한다.

서버의 경우, 실제 트래픽으로 빌드를 점검하는 작업은 입력이 요청하고 포트나 업스트림을 제공할 때만 실행한다. 원본 앞단에 `rust-anything app shadow <repo> --build <binary> --listen <port>`(이미 실행 중인 서버에는 `--upstream HOST:PORT`)를 두면 모든 요청에 원본으로 응답하면서 빌드의 불일치를 형태만 남겨 `rust/app-cases/shadow/mismatches.jsonl`에 기록한다. `--keep`을 붙이면 불일치한 각 요청이 `rust/app-cases/shadow/inputs.jsonl`에 저장되고, 여기에 `app record --inputs`를 실행하면 `app replay --case`로 고칠 case로 바뀐다.

사용자에게 replay 결과, 모든 crate의 gate 결과, 원본 대비 속도, 알려진 모든 동작 차이를 보고한다. cutover는 사용자가 결정한다. 사용자가 달리 지시할 때까지 원본을 참조용으로 그대로 둔다.

cutover는 이 스킬의 범위 밖이다. 어떤 cutover 단계(배포, DNS, 시크릿, 스토어 등록, 프로덕션 트래픽 전환, 원본 폐기)도 실행하지 않으며 `rust/cutover.sh`를 작성하지 않는다. 남은 단계는 반환에 나열한다.
