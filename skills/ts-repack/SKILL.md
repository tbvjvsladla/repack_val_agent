---
name: ts-repack
description: "Python·JavaScript·Go 함수를 외부 동작을 보존하는 TypeScript로 옮기고, 그 밖의 언어의 CLI·HTTP 앱은 앱 전체를 TypeScript로 옮긴다. 스킬 폴더의 ts-repack CLI로 원본의 동작을 실제로 기록해 port와 비교(record·diff·gate, app record·app gate)하고, 통과한 뒤 이름·타입·책임을 정리해 다시 통과시키며, 허용이 있으면 JavaScript·Python 호출자를 port에 연결(enable)한다. 확인하지 못한 범위는 INCOMPLETE로 반환한다. TypeScript 이식·마이그레이션, 함수나 앱을 TypeScript로 다시 쓰기 요청에 사용한다."
license: MIT
metadata:
  version: "0.1.0"
---

# TS Repack

원본 코드를 외부 동작을 보존하는 TypeScript로 옮기고, 실행 근거를 함께 반환한다. 순서는 **충실 번역 → gate PASS → 이름·타입·책임 정리 → 다시 gate PASS**다. 동작의 기준은 `ts-repack`이 원본을 실행해 기록한 결과다. 눈으로 보아 같아 보이는 것은 근거가 아니다.

`<skill-dir>`은 이 파일이 있는 폴더, `<repo>`는 원본을 담은 저장소 루트, `<out>`은 결과를 두는 폴더다. 아래의 `ts-repack <명령>`은 `node <skill-dir>/src/cli.ts <명령>`이다. 파일 형식과 검사의 정확한 정의는 [엔진 계약](references/engine.md)에 있다.

## 지원 범위

| 원본 | 방식 |
|---|---|
| Python(`.py`), JavaScript(`.js`·`.mjs`·`.cjs`), Go(`.go`)의 함수 | 단위 이식(아래 「단위 이식 절차」) |
| 언어와 상관없이 CLI 프로그램, HTTP 서버 | [앱 전체 이식](references/whole-app.md) |
| 그 밖의 언어의 함수 하나 | 옮기지 않는다. `INCOMPLETE`와 미지원 사유(앱 전체 이식이 가능한지는 함께 적는다) |
| 이미 TypeScript인 원본 | 옮기지 않는다. `INCOMPLETE`와 사유 |

단위 이식의 대상은 export된(Go는 패키지의, Python은 모듈 최상위의) **함수**다. 메서드, class, `this`, 가변·키워드 전용 인자, 제너레이터, Python `async`, Go 제네릭과 `chan`·`func`·`interface` 매개변수는 지원하지 않는다([engine.md 2.2](references/engine.md#22-언어별-대응)). 지원하지 않거나 부작용이 있는 함수는 앱 전체로 옮길 수 있을 때만 [앱 방식](references/whole-app.md)으로 옮기고, 아니면 그 함수를 `INCOMPLETE`로 남긴다.

## 입력

호출 입력(요청과 입력 블록)에서 읽는다. 저장소의 파일·호출부·테스트로 확인할 수 있는 사실은 직접 확인한다. 범위를 스스로 넓히지 않는다. 요청과 입력 블록이 다르게 정하면 좁은 쪽을 따른다.

| 입력 | 내용 | 없으면 |
|---|---|---|
| 요청 종류 | 이식(변환) 또는 검토·설명 | 검토·설명이면 파일을 쓰지 않는다. 읽고 `analyze`까지만 쓰고 최종 응답으로 답한다 |
| 원본 범위 | 옮길 파일·함수·앱 | 옮기지 않는다. 빠진 입력을 반환한다 |
| 출력 경로 `<out>` | 단위·앱 폴더를 둘 곳 | 옮기지 않는다. 빠진 입력을 반환한다 |
| 수정 허용 경로 | 쓸 수 있는 파일·폴더 | `<out>`만 쓴다 |
| 보호 경로 | 바이트가 그대로여야 하는 파일 | 원본과 호출자는 아래의 허용 없이 바꾸지 않는다 |
| enable 허용 | 대상 파일. 원본 파일을 고쳐 호출자가 port를 쓰게 하는 것 | 연결하지 않는다. 호출자가 TypeScript로 돌아야 한다는 요청이면 port와 gate까지 하고 `INCOMPLETE`, 필요한 결정: enable 허용과 대상 파일 |
| 판정 완화 허용 | `float-tolerance`, `mask`, `unrepresentable-exclude`, `dependency` 각각의 대상·값·이유 | 쓰지 않는다. 실패를 그대로 두고 `INCOMPLETE`, 필요한 결정: 그 완화 |
| 원본 수정 허용 | 원본의 어느 파일을 어떻게 고쳐도 되는지 | 원본을 고치지 않는다 |

## 권한 경계와 안전

**`record`와 `gate`는 원본 함수를 생성한 입력으로 실제 실행한다.** 다음을 알고 시작한다.

- 정적 분석이 부작용을 찾으면 원본을 실행하지 않고 거절한다. 분석은 부작용이 없다는 증명이 아니고 실행은 완전한 격리가 아니다.
- 실행 중의 보호는 임시 폴더 밖의 쓰기를 막는 것이다. Python은 감사 훅, JavaScript는 Node 권한 모델, Go는 커널의 Landlock이 막는다([engine.md 8.5](references/engine.md#85-go-원본의-실행-중-보호)). Landlock이 없는 커널에서는 Go에 실행 중 보호가 없고 `record`·`gate`가 그렇게 말한다. Go의 보호는 권한·소유자 바꾸기, UDP, 이름 있는 unix socket을 막지 않는다.
- **앱 전체 이식의 원본은 사용자가 준 명령을 격리 없이 돌린다.** case가 하는 일(삭제, 네트워크 요청)이 실제로 일어난다.
- 원본이 위험한 일을 할 수 있다고 읽히면 실행하지 않고 그 사실을 반환한다.
- 입출력을 하는 함수는 순수한 계산 부분이 이미 별도 함수면 그것을 단위로 삼고, 아니면 앱 전체로 옮긴다. 원본을 나누는 것은 원본 수정이므로 허용이 있을 때만 한다.

쓰기는 `<out>`, 수정 허용 경로, 임시 폴더 안에서만 한다. 원본을 지우거나 옮기지 않는다. 전역 설치와 런타임·도구 설치를 하지 않는다(`<skill-dir>`의 `npm ci`는 예외). 엔진이나 `unit.json`의 기록 산출물(`cases.jsonl`, `recorded/`, `gate.json`, `gated/`)은 손으로 고치지 않는다. 엔진의 결함으로 보이면 재현 명령과 출력을 반환하고 그 대상은 `INCOMPLETE`로 둔다.

## 보존 계약

- 공개 이름과 인자, 반환값의 타입·값·키 순서, 오류의 이름과 메시지(JavaScript 원본은 `Error`에 붙인 속성까지), 인자의 제자리 변경, 반환값이 인자와 같은 객체인지, stdout·stderr, 앱이면 종료 코드·파일·상태·헤더·본문을 보존한다.
- 버그까지 보존한다. 원본의 이상한 동작을 고치려면 입력의 허용이 필요하다.
- 불일치는 port를 고쳐 없앤다. case, 타입 선언, 입력 범위를 port에 유리하게 바꾸지 않는다.
- `port.ts`는 원본을 부르거나(위임) 기록한 답을 외우지 않는다. 직접 계산한다.

## 준비

```sh
cd <skill-dir> && npm ci      # node_modules가 없을 때만. Node 24 이상
node <skill-dir>/src/cli.ts doctor
```

`doctor`가 0이 아니면 필수 도구가 없는 것이다. 원본 언어의 런타임(Python 3.12 이상, Go)이 `doctor`에서 `missing`이면 그 언어의 단위는 `record`부터 돌지 않는다. 설치하지 않고 `INCOMPLETE`로 반환한다.

## 단위 이식 절차

### 1. 분석과 범위

```sh
node <skill-dir>/src/cli.ts analyze <repo> --file <rel>
```

함수마다 서명과 지원하지 않는 사유가 나온다. 아무것도 쓰지 않는다. 호출부와 테스트를 읽어 옮길 함수를 정한다. 입력의 범위 밖 함수는 넣지 않는다.

### 2. 단위 만들기

```sh
node <skill-dir>/src/cli.ts bridge <repo> --out <out> --unit <이름> --file <rel> --target <함수>
```

`<out>/<이름>/`에 `unit.json`, `package.json`, `src/port.ts`(stub), `tsconfig.json`이 생긴다. `--target`을 빼면 비공개 도우미까지 지원하는 함수 전부가 target이 되므로 옮길 함수를 적는다. 언어가 다른 파일은 단위를 나눈다. target이 닿는 원본 파일은 모두 `--file`(또는 `source.files`)에 있어야 한다.

### 3. 타입과 입력 범위

`unit.json`의 `null`인 타입을 모두 채운다([타입 선언](references/engine.md#2-타입-선언)). 채워져 있는 타입도 호출부와 맞는지 확인한다. 언어별 주의는 [Python](references/languages/python.md), [JavaScript](references/languages/javascript.md), [Go](references/languages/go.md)에 있다.

- 원본의 매개변수에 기본값이 있으면 `optional: true`로 선언하고 port에도 같은 기본값을 둔다. 빠뜨리면 `record`·`gate`가 알리고 `enable`이 거절한다.
- `int`의 `min`·`max`는 **호출자가 줄 수 있는 값**의 범위다. 원본이 검사·clamp·포화·기본값으로 다루는 값은 범위 안에 넣고 경계 밖 양쪽까지 둔다(`max(0, min(v, 100))`이면 0보다 작은 값과 100보다 큰 값도). 호출부가 보장하는 것이 없으면 넓게 잡는다. 범위가 없으면 안전 정수 밖의 입력이 만들어져 `unsupported`로 거절될 수 있다. `record`·`gate`가 범위의 끝이 원본의 상수와 같아 그 밖을 시험하지 않았다고 알리면, 호출자가 그 밖의 값을 줄 수 있는지 다시 본다.
- 넓게 잡은 범위가 안전 정수 거절과 부딪치면(`side * side`에 ±1e9) 호출자가 그 크기를 실제로 줄 수 있는지 본다. 줄 수 있으면 `bigint`로 선언한다(JavaScript 원본의 `number`는 `bigint`가 아니라 `float`다). 줄 수 없으면 근거를 적고 거절되지 않는 범위로 줄이며, 줄인 바깥은 확인하지 않은 입력으로 반환에 적는다.
- 값이 정해진 몇 가지면 `literal`의 `union`으로 적는다. 원본이 그 밖의 값도 다루면(`.get(k, d)`, 마지막 `else`) 그 값도 받는 타입(`string` 등)으로 적는다.
- 범위 밖은 확인하지 않은 입력이다. 범위마다 근거와 함께 반환에 적는다. port의 차이를 피하려고 좁히지 않으며, 좁혀서 닿지 않게 된 줄은 `coverage-exclude`의 대상이 아니다.
- `min`·`max`는 **입력의 범위**다. 호출 뒤의 인자(제자리 변경의 결과)에는 적용하지 않는다.
- 선언은 원본이 실제로 주고받는 것에 맞춘다. Python 원본은 주석이 `float`여도 `int`를 돌려줄 수 있다(`min(price, 500)`). `float`로 선언한 자리에 원본이 `int`를 냈으면 `gate`의 `representation`이 그 자리를 말한다(9의 「`float` 자리에 내는 `int`」). 매개변수를 `int`로 바꿨으면 반환과, 목록·`dict`·`record` 타입 안의 수 선언도 다시 본다.
- Python 원본에서 `float`를 받아 `int`를 내는 함수(`round(x)`)가 반환의 `integer outside the safe range`로 거절되면 반환을 `bigint`로 선언한다.
- Python을 연결할 것이면 `float` 자리에 호출부가 `int`를 주는지 여기서 본다(9의 「`float` 자리의 `int`」).

### 4. 원본 기록

```sh
node <skill-dir>/src/cli.ts record <unit-dir> --inputs <inputs.jsonl>
```

`--inputs`의 한 줄은 `{"target":"f","args":[...]}`이고 값의 표기는 [값의 부호화](references/engine.md#23-값의-부호화-encoded)를 따른다. 엔진은 경계값·원본의 상수·난수를 만들고 예를 조금씩 바꿔 더 만들지만 **입력의 형식을 스스로 알지 못한다.** 다음은 예를 직접 준다.

- 형식이 있는 글(날짜, 버전, 코드, 경로): 옳은 예와 틀린 예를 몇 개씩. 형식이 빡빡하면 경계(윤년, 달의 끝, 앞자리가 같은 버전 쌍).
- 생성 입력이 놓치기 쉬운 관계: `bytes`가 ASCII가 아닌 글을 품음, 수와 그 수를 적은 글이 한 목록에 있음, 배율을 곱한 뒤의 반올림 경계(정확히 반인 값), 시작 표식보다 앞에 끝 표식이 있는 글, 대소문자를 무시한 끝 비교, 글 셋 이상의 UTF-16 순서, 틀에 글을 채우는 함수의 `$&`가 든 글.
- 매개변수·필드가 아주 많은 함수는 덧붙이는 입력이 옅어진다. 순수한 부분을 따로 target으로 삼을 수 있으면 삼는다.

`record`가 1로 끝나면 출력이 까닭을 말한다. 부작용이면 그 target을 `unit.json`에서 빼고 `INCOMPLETE`에 적는다(원본을 고치지 않는다). `unsupported`·자원 한도면 선언과 범위를 고친다. 비결정이면 그 target은 옮길 수 없다.

### 5. port 쓰기

해당 언어 문서를 읽은 뒤 `src/port.ts`(와 필요한 `src/**`)를 쓴다. 원본의 구조·분기·오류 경로를 그대로 옮긴다.

- export 이름은 target 이름과 같다. 오류는 원본의 종류 이름을 `name`에, 메시지를 그대로 `message`에 둔 `Error`를 던진다([관측](references/engine.md#4-관측-observation)). JavaScript 원본이 `Error`에 붙인 다른 속성(`code`, `status` 등)은 같은 순서와 열거 여부로 붙인다. `gate`가 `error.own`으로 견준다.
- 생략할 수 있는 인자는 `undefined`로 온다.
- TypeScript에서 쓸 수 없는 꼴(타입, 모듈 수준의 값, 문법)은 [엔진의 제약](references/clean-code.md#엔진의-제약)에 있다. 첫 번역부터 지킨다.

### 6. 차이 좁히기

```sh
node <skill-dir>/src/cli.ts diff <unit-dir> --limit 5
```

port만 돌려 기록과 견준다. 차이가 0이 될 때까지 port를 고친다. 같은 차이가 새 근거 없이 되풀이되면 멈추고 반환한다.

### 7. gate

```sh
node <skill-dir>/src/cli.ts gate <unit-dir>
```

원본을 다시 돌려 기록과 견주고, 덮지 못한 줄·분기를 세고, 기록에 없는 새 입력에서 원본과 port를 견준다. 아래 「gate 판정 읽기」를 따른다. 통과하면 근거를 남긴다.

```sh
mkdir -p <unit-dir>/evidence
cp <unit-dir>/gate.json <unit-dir>/evidence/gate-faithful.json
rm -rf <unit-dir>/evidence/src-faithful   # 남아 있으면 그 안에 src/가 겹쳐 들어간다
cp -r <unit-dir>/src <unit-dir>/evidence/src-faithful
```

### 8. 정리와 다시 gate

[클린코드 기준](references/clean-code.md)으로 `src/`를 정리하고 `diff`(차이 0)와 `gate`를 다시 통과시킨 뒤 `gate.json`을 `<unit-dir>/evidence/gate-clean.json`에 복사한다. 정리가 gate를 깨고 같은 범위에서 고칠 수 없으면 `rm -rf <unit-dir>/src && cp -r <unit-dir>/evidence/src-faithful <unit-dir>/src`로 되돌려 `gate`를 다시 돌리고 그 사실을 반환에 적는다. 정리할 것이 없었으면 그렇게 적는다(근거 두 개는 그래도 남긴다).

### 9. 연결(허용이 있을 때만)

```sh
node <skill-dir>/src/cli.ts enable <unit-dir> --file <rel>
node <skill-dir>/src/cli.ts disable <unit-dir> --file <rel>
```

`enable`은 JavaScript와 Python 원본만 된다. gate를 통과한 상태와 원본이 그대로여야 하고, 원본 파일에 표식 블록을 넣어 호출자가 port를 쓰게 한다. `--target`으로 일부만 연결할 수 있다. 연결한 뒤에는 저장소의 호출자나 테스트를 실행해 확인한다. 알아야 할 것:

- 단위 폴더(Python은 `<skill-dir>`도)를 옮기거나 지우기 전에 `disable`한다. 옮긴 뒤에는 다시 `enable`한다. Python의 연결은 절대 경로로 찾는다. JavaScript의 연결은 단위 폴더만 있으면 돈다.
- 연결한 파일은 `node`가 있는 곳에서만 돈다. 연결 블록은 원본 파일의 일부이므로 `git`에 올리면 그대로 들어간다. 배포할 코드에 둘지는 반환에서 결정 항목으로 적는다.
- Python 호출자가 선언한 타입이나 `min`·`max` 밖의 인자를 주면 `TypeError`다(원본 함수를 대신 부르지 않는다). **JavaScript 연결은 검사하지 않는다.** 범위 밖의 인자도 말없이 port로 간다.
- **`float` 자리의 `int`(Python).** port는 `3`과 `3.0`을 구별하지 못하고, 연결하면 `f"{x}"`의 `3`이 오류 없이 `3.0`이 된다. 호출부가 `int`만 주면 `int`로, `float`도 주면 `int`(`min`·`max`)와 `float`의 `union`으로 선언해 `record`부터 다시 한다. `gate`가 통과하고 `representation`이 `pass`일 때만 연결한다. 실패하거나 `warning`이면(반환하는 수의 `int`·`float`가 뒤바뀔 수 있다) 연결하지 않고 `INCOMPLETE`, 필요한 결정: 호출부가 `float(x)`로 넘기게 고치는 허용. `int | float`로 주석된 target도 `representation`이 `warning`이면 연결하지 않는다(원본이 낸 `2.0`이 호출자에게 `2`가 된다). `union`으로 통과할 수 없는 target은 선언을 `float`로 되돌려 `record`부터 다시 해 port와 gate의 근거를 남기고, 연결만 하지 않는다.
- **`float` 자리에 내는 `int`(Python).** 연결은 선언한 타입으로 돌려주므로 원본이 낸 `120`이 `120.0`이 된다. `representation`이 그 자리를 말한다. 반환을 범위가 있는 `int`와 `float`의 `union`으로 선언했는데 그 범위 밖의 `int`가 나온 자리도 같다(`int`의 범위를 넓히거나 뺀다). 그 자리의 값이 모두 `int`면 `int`로 선언해 `record`부터 다시 한다. 다른 수와 섞이는(`[price, price / 2]`) target은 연결하지 않고 `INCOMPLETE`, 필요한 결정: 원본이 `float`만 내게 고치는 허용. 그 target 때문에 `representation`이 `warning`이면 다른 단위로 나눈다.
- 강제 종료가 원본 옆에 `<파일>.ts-repack-tmp-<pid>`를 남길 수 있다.
- 연결은 `record`가 적은 실제 예외 class를 돌려준다. 원인의 사슬(`cause`, `__cause__`·`__context__`)은 견주지도 옮기지도 않는다. 원인을 읽는 호출자가 있으면 연결하지 않는다. Node가 스스로 던지는 `ERR_…` 오류의 `String(e)`는 `TypeError [ERR_…]: …`이고 port가 만든 오류는 `TypeError: …`다(class·`code`·`message`는 같다). 이전 엔진의 `cases.jsonl`이면 `record`부터 다시 한다(`disable`·`drift`는 그대로 된다).
- 연결이 거절되는 원본(`const` 함수, 이름을 다시 묶는 코드, 속성을 더하는 오류 class, 값으로 적을 수 없는 속성(함수, accessor, class instance, symbol 키, `AggregateError`의 `errors`, 200단보다 깊거나 원소가 100,000개를 넘는 값)이 붙은 JavaScript 오류, port의 오류가 나를 수 없는 속성이 붙은 Python 오류(`e.code`, `add_note`의 `__notes__`, `OSError`의 `errno`, `JSONDecodeError`의 `doc`·`pos`), 한 이름으로 던진 class가 둘, 가리킬 수 없는 class 등)과 그 까닭은 [연결](references/engine.md#10-연결-enable-disable)에 있다. 원본을 고쳐야 풀리면 원본 수정 허용이 필요하다.
- **밖에서 바뀌는 상태.** 원본의 다른 코드가 target이 읽는 모듈 변수의 객체를 바꾸는 자리가 보이거나(`setRate`, `configure`) 바꾼다고 알려진 표준 함수에 넘기면(`heapq.heappush`, `Object.assign`) `record`·`gate`가 변수와 자리를 말하고 `enable`이 거절한다(Go는 말하기만 한다). 읽는지 바꾸는지 모르는 함수에 넘기면(모르는 package, 매개변수로 받은 함수) `enable`은 연결하고 `record`·`gate`·`enable`이 `<변수> is passed to <받는 것> (<파일>:<줄>), which may change it; the port keeps its own value`로 말한다. 읽기만 하는 함수는 말하지 않는다. 그 객체를 돌려주거나 담거나 export하는 자리도 말하기만 한다. `enable`이 이런 줄이나 port가 값을 굳힌 변수의 이름을 말하면, 받는 것의 코드와 나열한 파일 밖의 코드(`m.RATE = 3`, `m.settings()['rate'] = 3`. 글로 알 수 없다)가 그 객체를 바꾸는지 확인하고, 바꾸면 `disable`한다. 반환에도 적는다.
- 연결된 동안에는 원본을 고쳐도 효과가 없다. 원본을 고치려면 먼저 `disable`한다.
- 연결한 파일을 이미 고쳤으면 `disable`이 2로 거절한다. `>>> ts-repack <unit>` 줄부터 `<<< ts-repack <unit>` 줄까지(두 줄 포함, 블록마다)를 손으로 지운다. 고친 내용은 남는다. 원본이 바뀌었으므로 다시 연결하려면 `record`부터 한다.

## gate 판정 읽기

통과는 종료 코드 0, `gate.json`의 `passed: true`, 모든 target `PASS`다. `representation`이 `warning`이면(정수와 실수의 구별이 사라짐) 호출자에게 영향이 있는지 확인해 반환에 적는다.

| 검사 | 실패하면 |
|---|---|
| `drift` | 원본이 기록 뒤에 바뀌었다. 입력에서 원본 변경을 따르라고 했으면 `record`부터 다시 한다. 아니면 `INCOMPLETE` |
| `cases` | `unsupported`는 타입·범위 선언을 고친다. 절반 넘게 버려졌으면 `int`에 `min`·`max` |
| `effects` | 그 target은 단위 이식의 대상이 아니다. 예외 없음. 빼고 `INCOMPLETE`, 또는 앱 전체 이식 |
| `determinism` | 원본이 호출마다 답이 다르다. `INCOMPLETE` |
| `coverage` | 그 줄·분기에 닿는 입력을 `--inputs`로 주고 `record`부터 다시 한다. 어떤 입력으로도 닿을 수 없으면 아래 「판정 완화」의 `coverage-exclude` |
| `replay` | port의 차이. port를 고친다 |
| `fresh` | 새 입력에서의 차이. port를 고치고, 드러난 입력을 `--inputs`에 더해 `record`를 다시 한다. 통과해도 `no new input`(기록이 모든 입력을 담음)이면 `min`·`max`·`literal`이 너무 좁지 않은지 다시 본다 |
| `source` | finding이 말하는 대로 port를 고친다 |
| `types` | 타입 오류를 port에서 고친다 |

`gate`는 매번 새 시드를 쓴다. 드문 갈래의 차이는 어느 시드에서만 드러난다. 실패가 다음 실행에서 사라져도 통과로 치지 말고 `gate.json`의 `seed`와 세부로 재현해(`--seed <n>`) 원인을 고친다. `--fresh`를 기본값보다 줄이면 통과가 아니다. `exit 2`는 판정이 아니라 전제 조건 오류다(stderr를 읽는다). `exit 3`은 엔진의 결함이다.

## 판정 완화

판정을 느슨하게 하는 값은 `unit.json`의 `decisions`에만 있고 `gate.json`에 그대로 남는다. 형식은 [결정 값](references/engine.md#32-결정-값-decision)이다.

- `coverage-exclude`: **어떤 입력으로도 닿을 수 없는** 줄에만 쓴다(예: `split` 결과는 비지 않으므로 0번 도는 반복이 없다. JavaScript의 `for`·`if`는 그 문장이 시작한 줄 번호를 적는다). 입력의 허용 없이 스스로 판단해 쓰되 `reason`에 코드에서 확인되는 까닭을 적고, 뺀 줄마다 줄 번호와 까닭을 반환에 옮긴다. 입력을 못 찾은 것은 닿을 수 없는 것이 아니다.
- `float-tolerance`, `mask`, `unrepresentable-exclude`, `dependency`: 입력에 허용이 있을 때만 쓴다.
- `effects`에는 예외가 없다.

```json
{"kind":"coverage-exclude","target":"compareVersions","file":"lib/version.js","lines":[9],"reason":"split returns at least one part, so the loop runs at least once"}
```

## 반환

변환 요청이면 결과가 `INCOMPLETE`여도 `<out>/PORTING.md`에 쓰고 최종 응답에 상태·경로·요지를 적는다.

- `COMPLETE` 또는 `INCOMPLETE`와 그 범위.
- 단위(앱)마다: 원본 함수와 port의 대응, case 수, `diff` 결과, `gate`의 검사별 outcome과 `passed`(충실 번역 뒤와 정리 뒤), `seed`, `decisions`와 그 이유, 근거 파일의 경로.
- 타입 선언에서 정한 `min`·`max`와 그 근거.
- `coverage-exclude`로 뺀 줄마다 파일, 줄 번호, 닿을 수 없는 까닭.
- 정리에서 바꾼 것(또는 바꾸지 않았거나 되돌린 까닭).
- 연결 상태: 바뀐 원본 파일, 연결하지 않은 경계.
- 남은 차이와 위험, 아래 「한계」 가운데 이 대상에 해당하는 것.
- 실행한 명령과 종료 코드, `doctor` 결과. 항목별 `PASS`/`FAIL`/`NOT_RUN`/`NOT_APPLICABLE`.
- 필요한 결정: 입력에 없어 하지 않은 행동마다 무엇을 주면 되는지.

`COMPLETE`는 입력의 대상마다 `gate`(정리 뒤 포함)가 통과하고, 요청한 연결이 허용 안에서 이뤄졌고, 필수 검사에 `FAIL`·`NOT_RUN`이 없을 때만이다. 그 범위의 변환과 검사의 완료만 뜻하며 성능·배포는 주장하지 않는다. 통과는 돌린 입력에서 같았다는 뜻이다.

## 한계

- 함수 단위는 export된(Go는 패키지의, Python은 모듈 최상위의) 함수만이다. 관측하는 것과 못 하는 것은 [관측](references/engine.md#4-관측-observation)에 있다(호출 사이에 공유되는 객체 등).
- 부작용 판별은 증명이 아니다. JavaScript의 모듈 상태는 정적 판별과 호출 앞뒤의 비교로 찾으며, 기록한 입력에서 일어나지 않는 변경은 놓칠 수 있다([보증하지 않는 것](references/engine.md#84-보증하지-않는-것)). Python도 같다.
- 원본이 모듈에 둔 상태를 볼 수 없는 객체(JavaScript의 `TextEncoder`·`Intl.Collator`, Python의 iterator·generator·lock 등)를 쓰거나 `csv.writer`처럼 순수하다고 알려지지 않은 호출을 하면 기록이 거절된다. Go는 모듈 상수표를 다른 함수에 넘기는 것처럼 읽기라고 확인되지 않는 사용도 거절한다. 원본을 몰래 고치지 않고 `INCOMPLETE`와 이유, 필요한 결정(원본 수정 허용, 또는 앱 전체로 이식)을 반환한다.
- 생성 입력은 입력의 형식을 모른다. 표에 없는 실수 꼴은 놓칠 수 있다(수와 그 글의 관계, `bytes`와 글, 드문 반올림 경계).
- 실행의 시간 한도는 호출당 5초, 메모리 한도는 1024 MiB(앱 원본은 4096 MiB)다. 프로세스 메모리를 512 MiB 이하로 제한한 환경에서는 Node가 시작하지 못한다. 원본을 읽는 분석에는 60초(Go는 2048 MiB도)의 한도가 있고 넘으면 종료 2다.
- 앱은 case가 근거의 전부에 가깝다. 사용자가 준 case가 얇으면 앱 gate의 근거도 얇다([앱의 fresh](references/whole-app.md#5-gate와-정리)).
