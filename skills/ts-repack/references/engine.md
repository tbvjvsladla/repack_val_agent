# ts-repack 엔진 계약

이 문서는 `ts-repack` CLI의 파일 형식, 관측, 비교, 프로토콜, 검사, 명령, 모듈 경계를 정한다. 모듈은 이 문서만 보고 서로 맞물려야 한다. 문서와 구현이 어긋나면 구현을 고친다. 계약을 바꿔야 하면 이 문서를 먼저 고치고 그 형식을 쓰는 모듈과 시험을 함께 고친다.

표기: `T?`는 없어도 되는 필드, `T | null`은 필드는 있고 값이 null일 수 있음이다. 모르는 필드가 있는 파일은 읽지 않고 오류로 거절한다.

## 1. 실행 형태와 폴더

`node <skill-dir>/src/cli.ts <명령> [인자]`. Node 24 이상. 런타임 의존성은 `typescript` 6.0.3과 `@types/node` 24이며 정확한 버전과 잠금 파일로 고정한다. 설치는 `<skill-dir>`에서 `npm ci` 한 번이다. 엔진 소스는 타입만 지우면 실행되는 문법만 쓰고 상대 import에는 `.ts`를 붙인다.

Python 원본에는 PATH의 `python3` 3.12 이상, Go 원본에는 PATH의 `go`가 필요하다. 엔진은 아무것도 설치하지 않는다.

### 1.1 단위 폴더 `<out>/<unit>/`

| 경로 | 쓰는 명령 | 내용 |
|---|---|---|
| `unit.json` | `bridge`, 사람 | 원본 파일, target, 타입 선언, 결정 값(3절) |
| `package.json` | `bridge`(있으면 덮어쓰지 않는다), 사람 | `{"private":true,"type":"module"}`(1.4) |
| `src/port.ts` | 사람(`bridge`가 stub 생성) | port의 진입 파일. target마다 같은 이름을 export한다 |
| `src/**/*.ts` | 사람 | port의 나머지 파일 |
| `cases.jsonl` | `record` | 기록한 case(3.3) |
| `recorded/source/<상대경로>` | `record` | 기록 때의 원본 사본(표식 블록 제외). 원본 변경을 바이트로 비교한다 |
| `recorded/discards.json` | `record` | 원본이 자원 실패해 버린 생성 입력의 수(7.5) |
| `recorded/not-run.json` | `record` | 부작용 때문에 원본을 실행하지 않았을 때의 까닭(`diff`가 읽는다). 실행한 `record`가 지운다 |
| `gate.json` | `gate` | 마지막 판정(3.4) |
| `gated/` | `gate`(통과 때만) | `unit.json`, `package.json`, `src/`, `cases.jsonl`의 사본 |
| `tsconfig.json` | `bridge` | 편집기용. 판정은 이 파일을 읽지 않는다 |
| `node_modules/` | 사람 | 선언한 의존성이 있을 때만 |
| `connect.py` | `enable` | Python 원본 연결 모듈 |
| `connect.ts` | `enable` | JavaScript 원본 연결 모듈 |
| `connected/<상대경로>` | `enable`(`disable`이 지운다) | `enable`이 쓴 원본 파일 전체의 사본. `disable`이 지금의 파일과 바이트로 견준다 |

### 1.2 앱 폴더

| 경로 | 쓰는 명령 | 내용 |
|---|---|---|
| `app.json` | 사람 | 원본 명령, port 진입 파일, 의무 목록, 결정 값(11절) |
| `package.json` | 사람 | `{"private":true,"type":"module"}`(1.4) |
| `src/**/*.ts` | 사람 | port |
| `cases.jsonl` | 사람이 입력을, `app record`가 `expect`를 채운다 | 11.2 |
| `recorded/source/` | `app record` | 원본 사본 |
| `gate.json`, `gated/`, `node_modules/` | 단위 폴더와 같음 | |

### 1.3 파일 공통 규칙

JSON은 UTF-8, 줄 끝 LF, 마지막 줄바꿈 하나. JSONL은 한 줄에 객체 하나이며 빈 줄이 없다. 파일 쓰기는 같은 폴더의 임시 파일에 쓰고 이름을 바꾼다. 파일이 같은지는 바이트를 비교해 확인한다. 디렉터리가 같다는 것은 상대 경로 집합과 각 파일의 바이트가 같다는 뜻이다.

**산출물은 한 번에 바뀐다.** `record`는 `recorded/`와 `cases.jsonl`을 옆의 임시 폴더에 다 만든 뒤 바꿔 넣는다. 중간에 실패하면 옛 기록이 그대로 남는다. 원본을 실행하지 않은 기록에는 `cases.jsonl`이 없어 `not-run.json`과 함께 있는 일이 없다. `gated/`도 다 만든 뒤 바꿔 넣으며, 마지막으로 통과한 단위다(지금의 판정은 `gate.json`이다).

### 1.4 port의 모듈 형식

port는 ES 모듈이다. 단위 폴더와 앱 폴더의 `package.json`에는 `"type": "module"`이 있어야 한다. 상위 폴더의 설정에 따라 실행과 타입 검사가 달라지지 않게 하기 위해서다. 파일이 없거나 `type`이 다르면 `record`, `diff`, `gate`, `app record`, `app gate`는 그 사실을 알리고 종료 2다. 이 파일에서는 `type`만 보며, 모르는 필드를 거절하는 규칙을 적용하지 않는다.

## 2. 타입 선언

### 2.1 JSON 형식 `TypeDecl`

| `kind` | 추가 필드 | TypeScript | 예 |
|---|---|---|---|
| `null` | 없음 | `null` | `{"kind":"null"}` |
| `undefined` | 없음 | `undefined`(반환에서는 `void`) | `{"kind":"undefined"}` |
| `bool` | 없음 | `boolean` | `{"kind":"bool"}` |
| `int` | `min?: number`, `max?: number` | `number`(안전 정수) | `{"kind":"int","min":0}` |
| `float` | 없음 | `number` | `{"kind":"float"}` |
| `bigint` | `min?: string`, `max?: string`(십진 정수) | `bigint` | `{"kind":"bigint","min":"0"}` |
| `string` | 없음 | `string` | `{"kind":"string"}` |
| `bytes` | `mutable?: true`(바꿀 수 있는 바이트) | `Uint8Array` | `{"kind":"bytes","mutable":true}` |
| `list` | `items: TypeDecl`, `tuple?: true`(길이가 정해지지 않은 튜플) | `T[]`, `tuple`이면 `readonly T[]` | `{"kind":"list","items":{"kind":"int"}}` |
| `tuple` | `items: TypeDecl[]` | `[A, B]` | `{"kind":"tuple","items":[{"kind":"int"},{"kind":"string"}]}` |
| `record` | `fields: {name: string, type: TypeDecl, optional?: boolean}[]` | `{a: A; b?: B}` | `{"kind":"record","fields":[{"name":"id","type":{"kind":"int"}}]}` |
| `object` | `values: TypeDecl` | `Record<string, V>`(일반 객체 사전). JavaScript 원본에만 쓴다 | `{"kind":"object","values":{"kind":"int"}}` |
| `dict` | `keys: TypeDecl`, `values: TypeDecl`, `ordered: boolean` | `Map<K, V>` | `{"kind":"dict","keys":{"kind":"string"},"values":{"kind":"int"},"ordered":true}` |
| `set` | `items: TypeDecl`, `frozen?: true`(바꿀 수 없는 집합) | `Set<T>` | `{"kind":"set","items":{"kind":"string"}}` |
| `literal` | `value: string \| number \| boolean` | 그 리터럴 | `{"kind":"literal","value":"asc"}` |
| `union` | `anyOf: TypeDecl[]`(2개 이상) | `A \| B` | `{"kind":"union","anyOf":[{"kind":"string"},{"kind":"null"}]}` |

`any`나 "아무 값"을 뜻하는 kind는 없다. 선언에 맞지 않는 값이 원본에서 오면 그 관측은 `unsupported`다(4절). `dict.keys`는 `string`, `int`, `bigint`, `bool`, `tuple`(원소가 이들), `literal`, `union`만 된다. `set.items`도 같다.

변경 가능한 타입(`isMutable`): `tuple`이 아닌 `list`, `record`, `object`, `dict`, `frozen`이 아닌 `set`, `mutable`인 `bytes`. `union`은 하나라도 변경 가능하면 그렇다. 변경 가능하지 않은 값은 객체 동일성 판정에서 뺀다(4절).

### 2.2 언어별 대응

| 원본 타입 | `TypeDecl` |
|---|---|
| Python `None` / `bool` / `int` / `float` / `str` | `null`(반환의 `None`은 `undefined`로 선언해 port의 반환 타입을 `void`로 둔다. `analyze`·`bridge`는 `-> None`을 `null`로 채우며, `null`로 두면 port가 `null`을 돌려줘야 한다) / `bool` / `int`(범위를 넘으면 `bigint`) / `float` / `string` |
| Python `bytes` / `bytearray` | `bytes` / `bytes`(`mutable: true`) |
| Python `list[T]` / `tuple[A, B]` / `tuple[T, ...]` | `list` / `tuple` / `list`(`tuple: true`) |
| Python `dict[K, V]` / `set[T]`, `frozenset[T]` | `dict`(`ordered: true`) / `set`(`frozenset`은 `frozen: true`) |
| Python `T \| None`, `Optional[T]` | `union`(T, `null`) |
| Python dataclass, `TypedDict` | 지원하지 않음(원본에는 `record`를 적어도 `dict`가 간다. `analyze`는 사유 없이 타입만 비운다) / `record` 또는 `dict` |
| JS `null` / `undefined` / `boolean` / `bigint` / `string` | 같은 이름 |
| JS `number` | 정수만 받는 자리는 `int`, 아니면 `float` |
| JS `Uint8Array` / `Array` / `Map` / `Set` | `bytes`(`mutable: true`) / `list` 또는 `tuple` / `dict`(`ordered: true`) / `set` |
| JS 일반 객체 | `record`(필드 고정) 또는 `object` |
| Go `bool` / `string` / `float32`, `float64` | `bool` / `string` / `float` |
| Go `int8`·`int16`·`int32`·`uint8`·`uint16`·`uint32` | `int`(그 타입의 `min`·`max`) |
| Go `int`, `int64` / `uint`, `uint64` | `int` / `int`(`min: 0`). 안전 정수를 넘는 값이 필요하면 사람이 `bigint`로 바꾸고 `min`·`max`를 적는다 |
| Go `[]byte` / `[]T` / `[N]T` | `bytes`(`mutable: true`) / `list` / `tuple` |
| Go `map[K]V` | `dict`(`ordered: false`) |
| Go struct(export한 필드, export하지 않은 필드 포함) | `record`(필드 순서는 선언 순서) |
| Go `*T` | `union`(T, `null`) |
| Go 반환 `(T, error)` | 반환은 `T`, `error`는 오류 관측(4절). `error`가 아닌 반환이 둘 이상이면 `tuple`, 없으면 `undefined` |

JavaScript 객체는 정수처럼 생긴 키를 앞으로 옮긴다. 그래서 Python·Go 단위에서 `object`와, 이름이 정수처럼 생긴(`0`, `12`) `record` 필드는 원본과 port가 다른 순서의 입력을 받게 된다. 단위를 읽는 명령은 그 자리를 알리고 `dict`(또는 `record`)를 쓰라고 하며 종료 2다.

port에는 선언의 TypeScript 타입 값이 그대로 전달된다. 따라서 JavaScript 원본이 받는 런타임 값과 선언이 1:1이어야 한다(일반 객체를 받는 함수에 `dict`를 선언하지 않는다).

원본에 넣을 값이 선언의 `min`·`max`나 원본 타입의 범위를 벗어나면 실행기는 값을 줄이거나 감싸지 않고, 원본을 부르지 않은 채 `unsupported` 관측을 낸다(4절).

**매개변수의 `min`·`max`는 입력의 범위다.** 호출 전 인자와 반환값(`value`, `partial`)에는 그 범위를 본다. 호출 뒤의 인자(`argsAfter`)에는 보지 않는다(`cart["total"] += price`처럼 함수가 인자 안의 수를 늘릴 수 있다). 뒤 값도 `int`는 안전 정수여야 하고, 선언한 타입이 아니면 `unsupported`다. 원본과 port의 뒤 값은 다른 값과 똑같이 정확히 비교한다. `union`의 뒤 값은 범위까지 맞는 갈래를 먼저 쓰고, 그런 갈래가 없을 때만 범위를 보지 않고 고른다. 다만 **정수 값은 범위와 상관없이 `int` 갈래가 `float` 갈래보다 먼저다**(안에 수가 든 `record`·`list` 갈래끼리도 정수를 `float`로 적는 곳이 더 적은 갈래를 고른다). 원본이 `int`로 늘린 값(`cart["n"] = n * 2`)을 연결이 `18.0`으로 옮기지 않게 한다. 호출 전에 같은 자리에 `float`로 적힌 같은 값은 `float`로 남는다. 자리는 `record`·`object`·`dict`의 이름이나 키와 `tuple`의 위치로 정하고, `list` 안의 위치는 가리지 않는다(정렬·`pop`이 옮긴다). Python 원본은 값의 타입이 남으므로 그대로 적고, port의 `number`에는 타입이 없어 이 규칙이 필요하다. 그래서 바뀌지 않은 값은 호출 전과 같게 적힌다. Go의 크기 있는 정수는 타입의 범위를 넘을 수 없으므로 그대로다. 세 언어의 원본 기록기, port worker, 연결(10절)이 같은 규칙을 쓴다. 연결은 호출 전 인자에는 범위를 보고, port가 돌려준 뒤 값은 범위를 보지 않고 호출자의 객체에 옮긴다.

기본값이 있는 매개변수는 `optional: true`다(3.1). 원본의 매개변수에 기본값이 있는데 선언에 `optional`이 없으면 `record`와 `gate`가 그 매개변수를 말한다(호출자가 생략할 수 있으면 선언하라고 한다. 판정은 바꾸지 않는다). `enable`은 거절한다(10절). 생략한 호출에서 port가 `undefined`를 받아 결과가 말없이 달라지기 때문이다. 지원하지 않는 target: 메서드, 클래스, `this`를 쓰는 함수, 가변·키워드 전용 인자, 기본값이 있는 위치 전용(`/`) 매개변수가 있는 Python 함수, 제너레이터, Python `async`, Go 제네릭·`chan`·`func`·`interface` 매개변수. JavaScript의 `async` 함수는 지원하며 관측은 resolve·reject 결과다. `analyze`는 지원하지 않는 함수를 사유와 함께 낸다.

`int`·`bigint`의 `min`이 `max`보다 크면 형식 오류다.

### 2.3 값의 부호화 `Encoded`

모든 case, 관측, 프로토콜의 값은 아래의 JSON으로 적는다.

| 값 | 부호 |
|---|---|
| `null`, `true`, `false` | 그대로 |
| 짝 없는 서로게이트가 없는 문자열 | JSON 문자열 |
| 짝 없는 서로게이트가 있는 문자열 | `{"$utf16":[코드 유닛,...]}` |
| 안전 정수(`-0` 제외. `float` 자리에서는 Python 원본이 `int`로 낸 것만), 정수가 아닌 유한수 | JSON 수(가장 짧은 왕복 표기) |
| `float` 자리의 정수 값(JavaScript 값, Go 실수), 원본이 실수 타입으로 낸 정수 값 실수(Python `1.0`, Go `float64(1)`), 안전 정수를 넘는 실수 | `{"$float":"1"}` |
| `-0`, `NaN`, `Infinity`, `-Infinity` | `{"$float":"-0"}`, `{"$float":"NaN"}`, `{"$float":"Infinity"}`, `{"$float":"-Infinity"}` |
| `bigint`로 선언한 값(작아도) | `{"$bigint":"123"}` |
| `undefined` | `{"$undefined":true}` |
| 바이트 | `{"$bytes":"<base64>"}` |
| 배열, list | JSON 배열 |
| 튜플(`tuple`, `tuple: true`인 `list`) | `{"$tuple":[...]}` |
| 일반 객체, record | `{"$object":[["이름", 값],...]}`(삽입·선언 순서. 없는 optional 필드는 빠진다) |
| 순서 있는 사전(`Map`, Python `dict`) | `{"$dict":[[키, 값],...]}`(삽입 순서) |
| 순서 없는 사전(Go `map`) | `{"$dict":[...]}`(키의 `canonical` 문자열 오름차순) |
| 집합 | `{"$set":[...]}`(원소의 `canonical` 문자열 오름차순) |
| 생략한 인자(`optional`인 매개변수 자리에만) | `{"$omitted":true}` |

`int`로 선언한 자리에 안전 정수 범위 밖의 값이 오면 반올림하지 않고 `unsupported`로 적으며 `bigint` 선언을 요구한다. 순환 참조, 함수, 선언에 없는 클래스 인스턴스, 구멍 있는 배열은 `unsupported`다.

`float` 자리는 선언이 `float`이거나 `int` 갈래 없이 `float` 갈래가 있는 `union`인 자리다. `int`와 `float`가 함께 있는 `union`에서는 부호가 갈래를 말한다. 입력 생성기는 고른 갈래의 부호를 직접 낸다(`int`는 JSON 수, 정수 값 `float`는 `$float`). 사람이 준 입력의 정수는 `union`에서 그 값이 (정수를 실수 자리에서 받아 주면) 맞는 갈래에 따라 고친다. 그대로 맞는 갈래가 있으면 고치지 않고, 여럿이면 고치는 곳이 가장 적은 갈래를 쓴다.

`canonical(e)`는 공백 없는 `JSON.stringify(e)`다. `decode`는 선언 없이 부호만으로 값을 만든다: `$tuple`→배열, `$object`→일반 객체, `$dict`→`Map`, `$set`→`Set`, `$float`→`number`, `$omitted`→`undefined`. `encode(value, decl)`은 선언을 따라 부호를 고른다. `float` 자리의 정수 값은 언제나 `$float`로 적는다. 그 밖의 `number`는 `-0`, `NaN`, 무한대, 안전 정수를 넘는 수만 `$float`다.

원본 쪽 harness는 부호와 그 자리의 선언을 함께 보고 원본의 타입으로 되돌린다. `$float`는 실수, 표지 없는 정수는 정수다. Python에서 `$tuple`은 `tuple`, `frozen`인 `set`은 `frozenset`, `mutable`인 `bytes`는 `bytearray`다. Python harness가 값을 적을 때는 실행 때의 타입을 따른다(`float`는 `float` 자리 밖에서도 `$float`, `int`는 `float` 자리에서도 JSON 수).

**UTF-8이 아닌 Go 문자열**은 적을 수 없다. 새 입력(`gate`)과 생성한 입력(`record`)에서 원본의 두 실행이 모두 그런 문자열을 내면 "표현할 수 없음"으로 따로 센다(`discards.json`의 `unrepresentable`). 그 target에 `unrepresentable-exclude` 결정(3.2)이 없으면 하나라도 `cases`나 `fresh`가 실패하고, 몇 건인지와 고를 것 셋(그 자리를 `bytes`로 선언, 이 결정, target을 뺌)을 말한다. 결정이 있으면 버리며, 7.5의 자원 실패와 합해 절반을 넘으면 실패다. 사람이 준 입력에서 나오면 결정이 있어도 실패이고, Go의 `string` 자리를 `bytes`로 선언하거나 그 target을 빼라고 알린다(`bytes`로 선언한 Go 문자열은 바이트 그대로 오간다. `panic`의 문구에는 쓸 수 없다).

## 3. 파일 형식

### 3.1 `unit.json`

```json
{
  "schema": 1,
  "unit": "pricing",
  "language": "python",
  "source": { "root": "../..", "files": ["shop/pricing.py"] },
  "targets": [
    {
      "name": "apply_discount",
      "file": "shop/pricing.py",
      "params": [
        { "name": "items", "type": { "kind": "list", "items": { "kind": "int" } } },
        { "name": "rate", "type": null }
      ],
      "returns": { "kind": "float" }
    }
  ],
  "decisions": []
}
```

| 필드 | 타입 | 뜻 |
|---|---|---|
| `schema` | `1` | 형식 판 |
| `unit` | 문자열 `[a-z0-9][a-z0-9_-]*` | 폴더 이름과 같다 |
| `language` | `"python" \| "javascript" \| "go"` | |
| `source.root` | 문자열 | 단위 폴더 기준 상대 경로 |
| `source.files` | 문자열[] | `root` 기준 상대 경로. target이 닿는 원본 파일 전부 |
| `targets` | 1개 이상 | 비면 비교할 것이 없으므로 종료 2 |
| `targets[].name` | 문자열 | 원본 함수 이름이자 port export 이름 |
| `targets[].file` | 문자열 | 정의된 파일(`files` 가운데 하나) |
| `targets[].params[]` | `{name, type: TypeDecl \| null, optional?: true}` | `type`의 `null`은 아직 채우지 않음. `optional`은 원본에 기본값이 있다는 뜻 |
| `targets[].returns` | `TypeDecl \| null` | |
| `decisions` | `Decision[]` | 3.2 |

### 3.2 결정 값 `Decision`

판정을 느슨하게 하는 값은 여기에만 있다. `target`은 `targets`에 있는 이름이어야 한다. 아니면 형식 오류다. 모두 비어 있지 않은 `reason`이 필요하고 `gate.json`에 그대로 복사된다.

| `kind` | 필드 | 뜻 |
|---|---|---|
| `coverage-exclude` | `target, file, lines: number[], reason` | 그 줄과 그 줄에서 시작하는 분기를 `coverage`에서 뺀다 |
| `unrepresentable-exclude` | `target, reason` | 원본의 결과가 UTF-8이 아닌 Go 문자열이어서 적을 수 없는 생성 입력을 버린다(2.3). 그 입력에서의 port는 비교하지 않는다 |
| `float-tolerance` | `target, relative: number, reason` | 반환·변경 인자의 유한한 실수를 `abs(a-b) <= relative * max(abs(a), abs(b))`로 비교한다. 정수·`NaN`·`-0`에는 적용하지 않는다 |
| `mask` | `target, field: "message" \| "stdout" \| "stderr" \| "value", pattern: string, reason` | 비교 전에 양쪽의 문자열에서 정규식 `pattern`(`gu`)에 맞는 부분을 `*`로 바꾼다. `value`는 값 안의 모든 문자열이다 |
| `dependency` | `name, version, reason` | port가 쓸 수 있는 npm 패키지. `version`은 정확한 버전이며, `gate`와 `diff`는 `<unit>/node_modules/<name>/package.json`의 `version`이 이와 다르거나 파일이 없으면 종료 2 |

`effects`에는 예외를 두는 결정이 없다. 앱의 `mask`는 `target` 자리에 case id 또는 `"*"`를, `field`에 `"stdout" \| "stderr" \| "body" \| "header:<이름>" \| "file:<경로>"`를 쓴다.

### 3.3 `cases.jsonl`(단위)

```json
{"id":"apply_discount-0001","target":"apply_discount","args":[[100,200],0.1],"origin":"boundary","expect":{"ok":true,"value":{"$float":"270"}}}
```

| 필드 | 타입 |
|---|---|
| `id` | `<target>-<4자리 이상 번호>`, 파일에서 유일 |
| `target` | `unit.json`의 target 이름 |
| `args` | `Encoded[]`(호출 전 값, 매개변수 순서. 길이는 늘 매개변수 수와 같고 생략은 `$omitted`) |
| `origin` | `"boundary" \| "constant" \| "random" \| "user" \| "exhaustive"` |
| `expect` | `Observation`(4절) |

`expect.error`의 `class`(4절)는 Python·JavaScript 원본의 `record`가, `own`은 JavaScript 원본의 `record`가 적는다. 이 필드(Python은 `class.lost`)가 없는 옛 `cases.jsonl`도 형식에 맞으며 `gate`, `diff`, `drift`, `disable`은 그대로 돈다. `enable`만 다시 `record`하라고 말하고 거절한다(10절).

`--inputs` 파일은 한 줄에 `{"target": string, "args": Encoded[]}`인 JSONL이다. `record`는 `float` 자리의 표지 없는 정수를 `$float`로 바꿔 쓴다. `optional`이 아닌 자리의 `$omitted`와 매개변수 수와 다른 `args`는 형식 오류(종료 2)다.

### 3.4 `gate.json`

```json
{
  "schema": 1,
  "kind": "unit",
  "name": "pricing",
  "passed": false,
  "created": "2026-12-29T10:00:00.000Z",
  "engine": { "version": "0.1.0", "node": "24.15.0" },
  "seed": 918273,
  "checks": [
    { "name": "replay", "outcome": "fail", "summary": "1 problems", "details": ["apply_discount-0007 (recorded order) args[0]: …"], "expected": 360, "judged": 360 }
  ],
  "targets": [
    { "name": "apply_discount", "status": "FAIL", "cases": 120, "fresh": 200, "exhaustive": false }
  ],
  "decisions": []
}
```

`kind`는 `"unit" \| "app"`(앱의 `targets`는 `[]`). 기계가 읽는 것은 `passed`, `status`, `outcome`, 수와 시드다. `summary`와 `details`는 사람이 읽는 글이며 그 꼴은 약속이 아니다. 다만 `gate`와 `app gate`의 세부는 긴 값을 앞에서 자르지 않고 두 값이 처음 갈리는 자리의 둘레를 보이며 그 자리를 말한다(글이 아닌 바이트는 16진수로 보인다). `diff`는 값을 자르지 않는다. `checks[].name`은 9절의 이름, `outcome`은 `"pass" \| "fail" \| "not_run" \| "warning"`. `details`는 문자열 배열이며 검사마다 최대 50개다. `expected`는 검사가 판정해야 했던 항목의 수, `judged`는 판정한 수다(`not_run`이면 둘 다 0). `status`는 `effects`나 `determinism`이 그 target에서 실패하면 `"INCOMPLETE"`, 다른 필수 검사가 통과하지 않으면 `"FAIL"`, 아니면 `"PASS"`다. `passed`는 모든 필수 검사의 `outcome`이 `pass`이고 모든 target이 `PASS`일 때만 `true`다.

## 4. 관측 `Observation`

한 호출의 결과다. 원본과 port가 같은 형식을 낸다.

```json
{"ok":false,"error":{"kind":"ValueError","message":"rate out of range"},"argsAfter":[[2,1],0.5],"stdout":"aGkK"}
```

| 필드 | 있는 때 | 뜻 |
|---|---|---|
| `ok` | 항상 | 반환이면 `true`, 그 밖은 `false` |
| `value` | `ok: true` | 반환값 |
| `error` | 오류 | `{kind: string \| null, message: string, thrown?: Encoded, partial?: Encoded, class?: ThrownClass, own?: OwnProperty[]}` |
| `timeout` | 시간 초과 | `true`(이때 `error`가 없다) |
| `crash` | 프로세스가 말없이 죽음 | 종료 코드나 신호. 엔진만 적는다(`error`가 없다) |
| `ended` | 코드가 자기 프로세스를 끝냄 | 호출 밖의 잡히지 않은 예외(microtask·timer·goroutine의 panic), `process.exit`·`os.Exit`. 무엇인지의 글(`error`가 없다) |
| `limit` | `error`가 실행의 한도에서 남 | `true`(7.5) |
| `promise` | 호출이 thenable을 돌려줬을 때만 | `true`. 이때 `value`·`error`는 resolve·reject 결과다. Python·Go 원본에는 나타나지 않는다 |
| `unsupported` | 원본을 부르지 못했거나 값을 적지 못함 | `"<경로>: <이유>"`. 이 관측에는 `ok: false`와 이 필드만 있다 |
| `argsAfter` | 호출 뒤 인자가 바뀐 때만 | 인자 전체의 부호 배열. 선언의 `min`·`max`는 보지 않는다(2.2). 호출 앞뒤를 같은 방법으로 부호화한 `canonical`이 다를 때만. 생략한 자리는 `$omitted` 그대로다 |
| `identity` | 목록이 비지 않을 때 | `[뒤 경로, 앞 경로 \| null][]`(아래) |
| `stdout`, `stderr` | 비어 있지 않을 때 | 호출 동안 쓴 바이트의 base64 |

오류의 `kind`와 `message`:

| 원본 | `kind` | `message` | port가 내야 할 것 |
|---|---|---|---|
| Python 예외 | `type(e).__name__` | `str(e)` | `name`과 `message`가 같은 `Error`를 던진다 |
| JavaScript `Error` | `e.name` | `e.message` | 같음 |
| JavaScript에서 `Error`가 아닌 값을 던짐 | `null` | `""`, `thrown`에 그 값 | 같은 값을 던진다 |
| Go `error` 반환 | `"error"` | `err.Error()` | `name = "error"`인 `Error`. 함께 반환한 값이 영값이 아니면 `partial`(Go)과 오류 객체의 `partial` 속성(port) |
| Go `panic` | `"panic"` | `fmt.Sprint(v)` | `name = "panic"`인 `Error` |

**던져진 class `ThrownClass`.** Python 원본의 예외와 JavaScript 원본이 던진 `Error`에는 원본의 기록기가 실제 class를 적는다. 이름만으로는 class를 알 수 없고 소스를 읽은 짐작은 틀릴 수 있기 때문이다. port의 관측과 Go에는 없다. **비교(5절)에는 쓰지 않으며** 연결(10절)만 읽는다.

`{name: string, module?: string, file?: string, end?: number, hidden?: true, lossy?: true, lost?: string[]}`

| 언어와 class | 적는 것 |
|---|---|
| Python 내장 | `module: "builtins"`, `name` |
| Python 원본 파일의 class | `file`(원본 root 기준 경로), `name`(`__qualname__`) |
| Python 그 밖(표준 라이브러리, package) | `module`(`__module__`), `name`(`__qualname__`). 그 module에서 `name`을 따라가면 그 class여야 한다 |
| JavaScript 내장 `Error`류 | `module: "builtins"`, `name` |
| JavaScript 원본 파일에 적힌 class·함수 | `file`, `end`(그 글이 끝나는 자리. 원본 글의 UTF-16 위치), `name` |
| JavaScript 그 밖(package 등) | `name`(생성자의 이름) |

`hidden`은 연결이 가리킬 수 없는 class다(Python의 함수 안에서 만든 것, JavaScript에서 prototype에 자기 `constructor`가 없는 것, 선언의 자리를 알 수 없는 것). JavaScript의 class는 글을 파일에서 찾는 것으로 정하지 않는다. 런타임이 말하는 함수의 자리(inspector의 `[[FunctionLocation]]`)가 원본 파일 안이고 그 자리를 품는 곳의 글이 그 함수의 글이면 그 선언이다. 그래서 주석이나 문자열에 같은 글이 있거나 같은 선언이 둘이어도 던진 것을 가리키고, 원본 파일 밖(dependency, Node)의 class는 글이 같은 선언이 원본에 있어도 `name`만 적는다. prototype이 내장 `Error`류의 `prototype`을 바로 상속하고 자기 `constructor`로 그 class를 주며(Node는 접근자다) 오류의 `code`가 `ERR_`로 시작하면(Node가 스스로 던지는 오류) 내장 class다. `constructor`를 적지 않은 옛 꼴(`Foo.prototype = Object.create(Error.prototype)`)은 `hidden`이다. 그런 오류의 `code`는 「오류의 속성」이 견주고, `String(e)`가 `TypeError [ERR_…]: …`인 것은 port가 만든 `TypeError`에는 없다(한계). `lossy`는 Python에서 `message`만으로 같은 class의 `str(e) == message`인 객체를 다시 만들 수 없는 것이다.

**오류의 속성.** 이름과 메시지가 같아도 호출자는 `e.code`, `e.status`, `e.errno`를 읽는다.

- **JavaScript.** 원본과 port의 worker는 던져진 `Error`의 자기 속성을 `own`에 적는다. `name`·`message`·`stack`·`cause`만 빼며 열거되지 않는 것도 넣는다. 속성이 없으면 `[]`다. `OwnProperty`는 `{name: string, value?: Encoded, hidden?: true, opaque?: true}`이고 순서는 객체의 것, `hidden`은 열거되지 않음, `opaque`는 값을 적지 못함이다(accessor, symbol 키, 함수, class instance, 순환, 그런 것을 담은 값). 읽을 때 getter를 부르지 않는다. 안에 든 객체와 배열도 accessor·symbol 키·열거되지 않는 속성이 있으면 `opaque`다. symbol 키의 `name`은 `String(symbol)`이다. 200단보다 깊거나, 같은 객체를 담은 곳마다 세어 원소가 100,000개를 넘는 값도 `opaque`다.
- **Python.** port의 오류는 Python 객체의 속성을 나를 수 없다. 원본의 기록기는 `lossy`를 정할 때 다시 만든 객체(10절)와 원본의 객체를 속성까지 견주어 사라지는 이름을 `class.lost`에 적는다(없으면 `[]`). 견주는 것은 `vars(e)`와 MRO의 `BaseException` 아래 class가 가진 자리(`errno`·`strerror`·`filename`·`value`·`code` 등 C의 descriptor와 `__slots__`)다. 값은 `None`, `bool`, `int`, `float`, `str`, `bytes`와 그것들의 `tuple`만 타입과 `repr`로 같다고 보며, 그 밖은 같은 객체일 때만이다. 그래서 `json.JSONDecodeError`(`msg`·`doc`·`pos`), 인자 둘의 `OSError`, 실행 중에 난 `AttributeError`(`name`)는 사라지는 것이 있다. 원본 파일의 class가 `__init__`·`__new__`를 가지면 만들어 보지 않고 `[]`다(`enable`이 그 class를 거절한다).
- 원인의 사슬(JavaScript의 `cause`, Python의 `__cause__`·`__context__`)은 적지도 견주지도 옮기지도 않는다(10절의 한계). Python의 `args`와 traceback도 같다.

`record`와 `gate`는 `opaque`인 속성과 `lost`의 이름을 말하고(`gate`는 `cases`의 주석) `enable`이 그 이름을 말하며 거절한다.

**객체 동일성.** 호출 뒤(반환이든 오류든) 반환값과 인자에서 닿는 변경 가능한 객체(`isMutable`)마다, 호출 전 인자의 어느 경로에 있던 객체인지를 `identity`에 적는다.

- 경로는 배열이다. 첫머리는 `"args"`와 인자 번호, 또는 `"value"`이고, 이어서 `list`·`tuple`은 원소 번호, `record`·`object`는 이름, `dict`는 키의 `canonical` 문자열을 쓴다. 예: `[["value"],["args",0]]`은 반환값이 첫 인자 자체라는 뜻이다.
- 인자의 같은 경로에 같은 객체가 그대로 있으면 적지 않는다.
- 반환값 안에서 새로 만든 객체는 적지 않는다. 인자에 새 객체가 들어왔으면 앞 경로가 `null`이다.
- 앞 경로가 여럿이면 호출 전 인자를 앞에서부터 훑어(인자 순서, 부호의 원소 순서) 처음 만나는 것이다.
- 목록은 뒤 경로의 `canonical` 문자열 오름차순이다. 비면 필드를 뺀다.

Go는 slice의 첫 원소 주소와 길이, map·pointer의 값이 같으면 같은 객체이며 이 셋만 판정한다. 값 타입 struct의 이동(`[]struct`의 정렬 등)은 `identity`에 적지 않으며, port는 객체를 옮기지 않고 자리마다 내용을 덮어쓴다. 한계: 반환값 안의 객체끼리, 또는 반환값의 새 객체와 인자의 새 객체가 같은지는 관측하지 않는다. 호출 뒤 인자에서도 반환값에서도 닿지 않게 된 객체의 변경도 관측하지 않는다. 호출 사이에 공유되는 객체(같은 반환 객체를 다시 돌려주고 호출자가 고치는 경우)도 관측하지 않는다. port 쪽은 9.1의 `module-state` 규칙이 그런 상태를 막는다.

**`unsupported`.** 2.2의 범위 검사나 2.3의 부호화 때문에 원본을 부르지 못했거나 값을 적지 못하면 그 사실을 관측으로 남긴다. 생성 입력에서도 버리지 않는다. 한 건이라도 있으면 `record`는 종료 1이고 `gate`의 `cases`(기록한 case) 또는 `fresh`(새 입력)가 `fail`이며, 세부에 그 경로·이유와 고칠 선언을 적는다.

## 5. 비교 규칙

`compareObservations(expected, actual, ctx)`는 차이의 목록을 낸다. 빈 목록이면 일치다.

1. `ok`가 다르거나 한쪽만 `timeout`이면 차이. port의 `timeout`은 언제나 차이다. 어느 쪽이든 `unsupported`면 문구가 같아도 차이다.
2. 값(`value`, `argsAfter`, `thrown`, `partial`)은 구조를 따라 비교한다. 수는 `$float` 표지를 벗긴 뒤 `Object.is`다(`-0`≠`0`, `NaN`=`NaN`). `bigint`와 `number`는 다르다. `null`과 `undefined`는 다르다. 문자열은 UTF-16 코드 유닛이 같아야 하며 정규화하지 않는다.
3. `$object`와 순서 있는 `$dict`는 키 순서까지 같아야 한다. 순서 없는 `$dict`(`ordered: false`)와 `$set`은 순서를 보지 않는다. 선언을 따라 판단한다.
4. `error.kind`와 `error.message`는 정확히 같아야 한다. `error.class`는 견주지 않는다. 기대한 쪽에 `error.own`이 있으면(JavaScript 원본) 속성의 이름·순서·`hidden`·값이 같아야 한다. 실제 쪽에 `own`이 없으면 속성이 없는 것이다. 기대한 쪽에서 `opaque`인 이름은 양쪽에서 빼고, 실제 쪽만 `opaque`인 것은 차이다. 값에는 `float-tolerance`와 `mask`를 적용하지 않는다. 차이의 `path`는 `error.own`과 `error.own.<이름>`이다.
5. `promise`의 유무가 같아야 한다(차이의 `path`는 `promise`). `argsAfter`의 유무와 내용, `identity`, `stdout`, `stderr`가 같아야 한다. `identity`는 유무와 목록이 정확히 같아야 한다.
6. `float-tolerance`와 `mask`는 해당 target의 결정이 있을 때만 적용한다. 기본 허용 오차는 없고 메시지 비교를 끄는 기본값도 없다. 두 결정은 이 절의 비교를 쓰는 모든 검사(`cases`, `determinism`, `replay`, `fresh`)에 같게 적용한다. 결정이 없으면 어느 검사도 느슨해지지 않는다.

`representation` 검사: 원본이 낸 수가 선언과 다르거나 섞이면 `warning`이다. port에서는 `int`와 `float`가 같은 `number`라 구별이 사라진다는 뜻이다. 반환, 호출 뒤의 인자, 안에 든 값(목록·dict·record 등)을 원본의 관측 전체에서 본다.

- `float` 자리(2.3)에 원본이 `int`로 낸 값(표지 없는 정수)이 하나라도 있으면 그 자리를 알리고 `int`로, 둘 다 나오면 `int`와 `float`의 `union`으로 선언하라고 말한다. Python 원본에만 있다(JavaScript와 Go의 `float` 자리의 정수 값은 언제나 `$float`다).
- `int` 갈래와 `float` 갈래가 함께 있는 자리에서도, 반환값의 정수를 받는 `int` 갈래가 하나도 없으면(`int`의 `min`·`max` 밖) `float` 자리에 나온 정수다. 연결이 `18`을 `18.0`으로 돌려주게 된다. 그 자리를 알리고 `int`의 범위를 넓히거나 빼라고 말한다. 반환값에 범위를 보는 것(2.2)은 그대로다. 호출 뒤의 인자는 범위를 보지 않으므로 어느 `int` 갈래든 그 정수를 받는다.
- 그 밖의 자리에서는 같은 경로에 `$float` 정수 표지가 붙은 수와 붙지 않은 정수가 함께 나오면 알린다.

차이 `Difference`: `{path: string, expected: string, actual: string, reason: string}`. `path`는 `value.items[2]`, `args[0]`, `error.message`, `identity`, `stdout` 꼴이다.

## 6. 입력 생성

`generateInputs(target, {seed, count, constants, computed?, portConstants?, portComputed?, exclude, examples?})`. 난수는 `mulberry32(seed)` 하나만 쓴다. 같은 인자면 같은 순서의 같은 출력이다. `Math.random`을 쓰지 않는다.

경계값:

| 타입 | 값 |
|---|---|
| `int` | 0, 1, -1, 2, 3, 7, 10, 100, -100, 2147483647, -2147483648, `±Number.MAX_SAFE_INTEGER`, `2^8·10·16·20·30·32·40·50`과 `10^3·6·9·12·15`의 그 값과 ±1. `min`·`max`가 있으면 그 값과 이웃, 범위 안만 |
| `float` | 0, -0, 0.5, -0.5, 1, -1, 0.1, 1.5, 2.5, 1e-10, 1e10, 1e308, NaN, Infinity, -Infinity, 정수 값 실수, -1.5, -2.5, 3.5, 0.125, 1.005, 1000.5, 위의 2·10 거듭제곱 |
| `bigint` | 0, 1, -1, `2^53`, `-2^53`, `2^64`, `10^30`, `2^8·16·31·32·63·64`와 그 1 작은 값 |
| `string` | `""`, `" "`, `"a"`, `"A"`, `"abc"`, `"0"`, `"-1"`, `"a b"`, `"\n"`, `"a\r\nb"`, `"\u2028"`, `"\u000b"`, `"\u001c"`, `"é"`, `"e\u0301"`, `"İ"`, `"ß"`, `"한글"`, `"😀"`, `"a😀b"`, 길이 256. 짝 없는 서로게이트(`"\ud800"`, `"a\ud800b"`)는 `target.file`의 확장자가 `.py`·`.js`·`.mjs`·`.cjs`일 때만 넣고 `.go`에는 넣지 않는다 |
| `bytes` | 빈 값, `00`, `ff`, UTF-8이 아닌 열, 길이 256 |
| `list`, `set`, `dict`, `object` | 빈 것, 원소 1개, 길이 10. 목록은 같은 값 둘과 내림차순 3개도. `set`은 겹침과 순서가 없어 원소 3개, `dict`·`object`는 값이 같은 키 둘과 키의 내림차순 3개. 목록은 몇 가지 값만 되풀이되는 길이 13·33·130. 문자열 키에는 `"10"`, `"2"`, `"a"`, `"__proto__"`를 섞은 삽입 순서를 반드시 하나 만든다 |
| `tuple`, `record` | 모두 첫 값인 것과, 한 자리씩 그 자리의 값을 다 거치는 것(다른 자리는 경계값을 돌려 쓴다). 곱 전체는 아니다. optional 필드는 있는 것과 없는 것 |
| `bool`, `null`, `undefined`, `literal` | 가능한 모든 값 |
| `union` | 각 갈래의 값 |

부호는 2.3을 따른다. `float` 자리의 정수 값은 `$float`다. `int`·`bigint`에 `min`·`max`가 있으면 경계값·상수 이웃·난수 모두 그 범위 안에서만 만든다(`bigint`도 그 값과 이웃을 경계값에 넣는다).

`optional` 매개변수마다 그것을 생략한 입력을 하나 이상 만든다. `optional`이 여럿이면 뒤에서부터 둘, 셋, …을 함께 생략한 입력도 만든다. 유한한 도메인을 셀 때 `optional`의 도메인에는 생략이 든다.

상수: 원본 분석이 준 수·문자열 상수를 그대로 쓰고, 수는 `±1`(실수는 `±0.001`도), 문자열은 앞뒤에 한 글자를 더하거나 뺀 이웃을 더한다(`origin: "constant"`). 문자열과 `bytes` 자리에는 다음도 더한다. 부호화 길이의 경계(U+007F·0080·07FF·0800·D7FF·E000·FFFD·FFFF·10000·10FFFF)와 ASCII 밖의 숫자, 대·소·제목 글자가 고르지 않은 글자 몇 개, 원본이 쓰는 글자 하나씩(앞뒤 코드의 글자 포함), 낱말(문자열 상수와 그 안의 글자·숫자 덩어리)의 되풀이, `1낱말`, `낱말1`, 다음 낱말과의 이음(낱말이 8개 이하면 두 낱말의 모든 순서쌍을 붙인 것과 앞이나 사이에 `a`를 둔 것), 그리고 2~300의 정수 상수와 ±1 길이의 `111…`·`aaa…`. 원본이 쓰는 글자는 문자열 상수의 글자와 9 이상 0x10FFFF 이하인 정수 상수의 글자(Go의 rune·byte 상수)다. 분석은 JavaScript의 정규식 리터럴 본문과 Python의 `bytes` 상수도 문자열 상수로 주고, JavaScript의 `**`·`<<`·`Math.pow`와 Python의 `**`·`<<`로 쓴 정수는 그 값도 수 상수로 준다. 목록 자리에는 같은 상수 길이의 목록도 더한다. 선언이 같은 매개변수 둘에는 같은 값을 둔 입력을 더한다(경계값 앞의 12개). `bigint` 자리는 정수 상수와 십진 정수 꼴의 문자열 상수(`"-12"`)를 모두 상수로 쓴다.

조합: 매개변수마다 한 값씩 바꿔 가며 경계·상수 입력을 만든다. 그때 다른 자리도 그 자리의 경계값을 차례로 돌려 쓴다. 그 뒤 무작위 입력(`origin: "random"`)으로 `count`까지 채운다. 경계·상수 입력이 많아 남은 자리가 모자라도 무작위 입력은 `count`의 40% 이상이며, 그때 전체는 `count`를 넘는다.

예(`examples`, 그 target 호출의 인자)가 있으면 무작위 입력의 절반은 예를 조금 바꿔 만든다(`origin`은 `random`): 문자열·바이트·목록의 원소를 빼기·되풀이·맞바꾸기·바꾸기·넣기, 다른 예의 것과 잇기·섞기, 수는 ±1·부호·두 배·절반, 필드 하나를 바꾸거나 같은 선언의 다른 필드 값으로 두기, 매개변수 하나를 다른 예의 것으로 바꾸기. 앞에 있는 예를 더 자주 고른다. `record`의 예는 `--inputs`로 받은 입력이고, `gate`의 예는 기록한 case이며 `origin: "user"`가 앞이다.

값은 무작위로 고르며 중첩은 깊이 3 이하다. 다섯에 하나는 그 타입의 상수 값을 다시 쓴다. 문자열은 일반 글자(영숫자, ASCII 구두점 전부, 공백류), 원본이 쓰는 글자, 특별한 글자, 두세 글자만 섞은 것, 낱말·수·글자를 이은 것 가운데 한 가지로 만들고 길이는 짧은 것이 많다. `bytes`는 임의의 바이트, 인쇄 가능한 ASCII, 무작위 문자열 가운데 하나다. 바깥 목록의 길이는 대부분 0~40이고 일부는 129~200이며 안쪽은 0~4다. 목록의 절반은 몇 가지 값만 되풀이한다. 한 호출 안에서 선언이 같은 원시값은 가끔 앞에서 뽑은 것을 다시 쓴다. 정수의 4분의 1은 앞자리가 적은 둥근 수나 2의 거듭제곱 둘레를 먼저 시도한다. 실수의 15%는 `0`, `-0`, `NaN`, `±Infinity`, `±1`이다. 안전 정수가 아닌 `int`는 만들지 않는다. 무작위 `int`·`bigint`는 0(범위 밖이면 가장 가까운 경계)에서의 거리를 작은 것(100 이하), 중간(10^9 이하), 큰 것, 범위 전체에서 고루 뽑는 것의 네 갈래로 나눠 고른다. 중간과 큰 것은 비트 길이가 고르게 뽑는다. `bigint`의 열린 쪽은 `10^30`까지 간다.

모든 매개변수가 유한한 도메인(`bool`, `null`, `undefined`, `literal`, `min`과 `max`가 다 적힌 `int`·`bigint`, 이들의 `union`·`tuple`·`record`·`set`·`dict`)이고 곱이 1024 이하면 전부 만든다(`origin: "exhaustive"`). `int`·`bigint`는 `min`부터 `max`까지의 모든 정수를 센다. 한쪽만 적힌 범위와 값이 1024개를 넘는 범위는 유한한 도메인이 아니다. 순서가 값에 드는 `dict`(`ordered`)는 넣은 순서마다 따로 센다. `list`·`object`는 유한한 도메인이 아니다.

생성한 입력의 모든 인자는 선언한 타입에 끝까지(원소, 키, 필드, 갈래, 범위, literal) 맞는다. 생성기는 내기 전에 입력마다 확인하고, 어긋난 것은 엔진의 결함이다(종료 3). `-0`은 `int`의 값이 아니다. 예의 인자가 선언에 어긋나면 그 인자는 쓰지 않고, `union`의 값은 그 값이 맞는 갈래에서만 바꾼다. `gate`의 새 입력이 `count`에 모자라면 문구가 `--count`를 줄여 다시 기록하라고 알린다(값이 1024개를 조금 넘는 범위를 거의 다 기록한 경우).

**덧붙이는 입력.** 아래는 위의 입력에 더하며 `count`와 무작위 몫을 줄이지 않는다(`extra: true`).

- `float`를 받는 매개변수가 둘 이상이면 그 자리들에 `0`과 `-0`을 모든 짝으로 둔다(5개까지. 더 많으면 둘씩).
- **식의 값.** 문턱값을 `24 * 60 * 60`이나 `7 * HOUR`처럼 적으면 그 수는 소스에 없고, port가 같은 식을 옮기면 port의 상수에도 없다. 원본 분석의 `computed`(7.1)와, `gate`에서는 port가 적은 식의 값(64개를 넘으면 시드로 64개를 고른다)으로 상수의 입력을 더 만든다. 식이 아니어도 `int`·`bigint` 매개변수가 있는 target은 원본과 port의 소수 상수(`1234.5`)의 양옆 정수(`1234`, `1235`)를 여기에 넣어, 그 둘과 이웃을 준다. 원본의 상수 입력과 port의 상수 입력 뒤에 더하므로 앞의 입력은 바뀌지 않는다.
- 0x20 이상의 정수 상수는 글자 번호일 수 있다. 문자열 자리에 그 글자와 양옆 글자를 홀로, 뒤와 앞에 `a`를 붙여 둔다(surrogate 제외).
- `gate`는 port의 상수도 본다. 원본이 내장 함수 하나로 하는 일을 port가 글자의 범위로 옮기면 동작이 갈리는 자리는 port에만 적혀 있기 때문이다. `src/`의 TypeScript 파일에 적힌 수, 문자열, 정규식의 글자 가운데 원본에 없는 것으로 상수의 입력과 무작위 입력(`count`의 절반)을 더 만든다. 타입 자리와 `import`는 읽지 않고, 32자를 넘는 문자열은 글자로 나눠 센다. 64개를 넘으면 시드로 64개를 고르고 `fresh`의 `details`에 적는다. `record`는 port를 보지 않는다.

- **서로 관계있는 값**. 흔한 이식 실수는 두 값이 서로 관계있어야 드러난다. 값을 자리마다 따로 고르면 그런 조합이 드물다. 따로 둔 난수열과 경계값 순환을 쓰므로 위의 입력은 바뀌지 않는다. 자리의 정의는 `src/slots.ts`에, 종류마다의 짝·특별한 값·담는 법은 `src/pairs.ts`에, 둘을 조합하는 코드는 `src/related.ts`에 있다.
  - **자리.** 매개변수와, 그 안의 `record` 필드와 `tuple` 위치(겹친 것 포함)다. `union`은 갈래마다 그 종류의 자리다. 없는 optional 필드를 지나는 자리는 그 필드를 만들어 채운다.
  - **짝.** 선언이 같은 두 자리(글은 문자열끼리)와, `list`의 원소 둘에, 그 종류의 짝을 두 순서로 둔다.
    - 글: 하나가 다른 하나를 겹쳐·여러 번·끝에 품음, 같은 글자의 다른 순서·개수·간격, 대소문자나 표기만 다름, 코드 포인트·UTF-16·locale·수의 순서가 서로 다름, 서로게이트 한쪽이 같음. 원본이 찾을 만한 것을 품은 글과 바꿀 글의 특별한 꼴(`$&`, `$$`, `$1`, `\1`, `%s`, `{}` 등)의 짝도 두고, 남는 글 자리에는 그 꼴을 돌려 둔다. 바꿀 글은 찾는 글로 만들기도 하므로(낱말 감싸기), 본문이 특별한 꼴을 품고 찾는 글이 바로 그 꼴인 짝(`a$&b`와 `$&`. `$&`, `$$`, `$1`, ``$` `` 넷)도 둔다.
    - `list`와 `bytes`: 원소를 글자로 본 모양의 표(품음·겹쳐 품음·앞·끝·빈 것·같음·뒤집힘·순서만 다름·개수만 다름·회전·하나만 다름). 원소는 그 선언의 서로 다른 값을 시드로 고른다. `bytes`에는 글의 짝을 UTF-8로 바꾼 것도 둔다.
    - `dict`·`object`: 같은 항목의 다른 순서, 한 항목이 빠짐, 값 하나만 다름, 겹치지 않음. `set`: 부분, 하나만 다름, 겹치지 않음.
    - `float`: 거의 같은 두 수. `int`·`bigint`: 같음과 1 차이.
    - `record`·`tuple`(겹친 값): 같은 값에서 안쪽 자리 하나에만 그 종류의 짝을 둔 두 값이다. 짝이 없는 종류(`bool` 등)와 `union`에는 그 선언의 서로 다른 두 값을 둔다. 안쪽 자리마다 같은 수의 후보를 내고 고를 때도 고르게 나누어, 상한에 밀려 빠지는 필드가 없다. 또 안쪽의 글 자리 둘(또는 `int` 자리 둘)에 경계만 다른 값을 둔다. 글은 `a+b`,`c`와 `a`,`b+c`이고 원본의 3자 이하 문자열 상수 `w`를 사이에 둔 `a+w+b`,`c`와 `a`,`b+w+c`도 둔다. 정수는 `1`,`23`과 `12`,`3`이다. 문자열이나 정수의 `list` 둘에도 같은 경계의 짝을 둔다.
    - **한 입력에 짝 여럿.** 짝을 둔 두 자리 말고 같은 선언의 자리가 둘 이상 남으면 둘씩 저마다의 짝을 두거나, 그 자리들에 앞 짝의 두 값을 다시 둔다(많은 값 가운데 가장 작고 큰 것은 그 둘의 비교에 달린다). 글에서는 입력 둘에 하나가 지금처럼 남는 자리에 특별한 꼴을 둔다. 입력의 수와 `MAX_RELATED`는 그대로다.
    - 짝 옆의 `int` 자리에는 셋 가운데 둘에 1, 0, 2, -1을 둔다. 글 옆의 수는 횟수나 자리일 때가 많다.
  - **품음.** 글 자리의 글이, 다른 자리의 `dict`·`object`의 키나 문자열 `list`·`set`의 원소를 원본의 문자열 상수(6개까지) 사이에 두 번 품는다(상수 둘로 양쪽, 하나로 양쪽, 한쪽만, 상수 없이). 감싸는 꼴마다 담긴 글이 보통의 글인 것, 특별한 꼴(`$$`. `$&`를 찾아 `$&`가 든 글로 바꾸면 같은 글이 되어 드러나지 않는다)인 것, 맵의 값이 글이거나 문자열 갈래가 있는 `union`이면 값이 특별한 꼴인 것을 모두 후보로 낸다(`{이름}` 치환처럼 맵의 키와 값이 바꿀 글이 되는 일). 글 자리가 둘 이상이고 상수가 있으면, 글 자리마다 그 글이 나머지 글 자리의 짧은 글을 저마다 상수 사이에 두고 이은 것을 두 번 품는다(`{k}{v} {k}{v}`. 감싸는 꼴은 위에서 상수 없는 것을 뺀 것).
    - 모든 종류: 한 자리의 값을, 원소의 선언이 같은 `list`·`set` 자리나 키·값의 선언이 같은 `dict`·`object` 자리가 처음·끝·두 번·홀로 담고, 담지 않은 것도 둔다. 값은 그 종류의 경계값에서 고르며 값마다 고르게 낸다(`float`이면 `NaN`과 `-0`이 든다).
    - 한 글 안의 되풀이: 원본의 3자 이하 문자열 상수 `v`, `w`로 나뉜 글에서 앞조각이 되풀이된다(`a`+`v`+`b`+`w`+`a`+`v`+`c`). 상수가 하나면 `a`+`w`+`b`+`w`+`a`다. 그 글과 되풀이되는 앞조각(`a`)의 짝도 글 자리 둘에 두 순서로 둔다. 되풀이되는 키의 앞의 것과 나중 것은 다른 자리의 글이 그 키일 때 갈린다.
  - **이름과 표식.** 글 자리에 BOM으로 시작하는(또는 BOM뿐이거나 끝에 붙은) 글과 UTF-16 단위 수가 글자 수와 다른 글(BMP 밖의 글자)을, `bytes` 자리에 그 BOM 글의 UTF-8을 둔다. 원본이 Python이나 Go이면(`target.file`의 확장자 `.py`·`.go`) 글 자리와 문자열 키·원소에 `constructor`, `__proto__`, `toString`도 둔다. port가 맵을 객체에 두면 거기서 걸리는 이름이다. JavaScript·TypeScript 원본에는 두지 않는다. 그 원본이 스스로 객체를 글로 찾으면(`TABLE[name] ?? 0`) 이 이름에서 선언에 없는 값을 내어 옳은 port도 거절되기 때문이다. 그래서 원본의 `Map`을 port가 객체로 바꾼 실수는 이 이름으로 드러나지 않는다. 위의 `dict`·`object` 경계값에 있는 `__proto__` 키는 언어와 상관없이 둔다. 글 자리에는 원본의 문자열 상수(6개까지)와 `abc`의 끝이나 앞에 줄바꿈을 붙인 글도 둔다.
  - 한 호출에 글이 둘 이상이면(목록의 원소와 `dict`의 키 포함) 무작위 입력과 예를 바꾼 입력의 한 글을 다른 글에서 만든다(여러 번 품기, 앞뒤에 붙이기, 조각, 대소문자). `count`의 4분의 1까지다. 만든 글은 코드 포인트로 자르며 400자 이하다.
  - 마지막 항목을 뺀 관계있는 입력은 한 대상에 `MAX_RELATED`(240) 이하다. 종류마다 상한(글의 짝 160, 바꿀 글의 짝 80, 되풀이되는 앞조각의 짝 16, `list`·`bytes`·`dict`·`set`의 모양 90, `bytes`의 글 짝 20, `int` 40, 실수 42, 줄바꿈 48, 이름과 표식 24, 품음 60, 담긴 이름 18(Python·Go만), 겹친 값의 한 자리 240과 경계 60, `list`의 경계 20, 담는 자리 60, 되풀이 40, 다른 글을 모두 품음 24)이 있고, 합이 240을 넘으면 상한이 24 이하인 묶음은 그대로 두고 나머지 상한을 같은 비율로 줄여 시드로 고른다. 마지막 항목과 `0`·`-0`까지 더한 덧붙임은 `--fresh` 기본값에서 300 이하가 보통이다. `gate`가 port의 상수로 더하는 것은 이 수에 들지 않아 300을 넘을 수 있다.

`count`에 모자라는지는 덧붙인 것을 빼고 센다.

입력의 동일성 `inputKey(target, args)`는 `canonical([target, args])`다. `exclude`에 있는 키와 이미 낸 키는 다시 내지 않는다. 낼 것이 없으면 `count`보다 적게 낸다.

## 7. 기록기와 port 실행기

### 7.1 공통 인터페이스

```ts
type Call = { id: string; target: string; args: Encoded[] };
type CallResult = { id: string; observation: Observation };
type Effect = { target: string; kind: "fs" | "net" | "process" | "env" | "module-state" | "external"; detail: string; file: string; line: number; via: "ast" | "runtime" };
type CoverageGap = { target: string; file: string; line: number; what: "line" | "branch" };
type AnalyzedFunction = { name: string; file: string; line: number; params: { name: string; type: TypeDecl | null; optional?: true }[]; returns: TypeDecl | null; constants: (string | number)[]; computed?: (string | number)[]; unsupported: string | null };

type RunRequest = {
  unit: Unit; unitDir: string; sourceRoot: string; calls: Call[];
  hashSeed: number; coverage: boolean; timeoutMs: number; memoryMb: number;
};
type RunResult = { results: CallResult[]; effects: Effect[]; gaps: CoverageGap[]; executed: boolean; unguarded?: string };  // unguarded: 8.5

interface Recorder {
  analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]>;
  run(request: RunRequest): Promise<RunResult>;
}
```

`analyze`의 `params`·`returns`는 주석 타입(Python), JSDoc(JavaScript), Go 타입에서 확인되는 것만 채우고 나머지는 `null`이다. 원본에 기본값이 있는 매개변수에는 `optional: true`를, Go의 크기 있는 정수에는 2.2의 `min`·`max`를 채운다. `constants`는 그 함수와 같은 단위에서 닿는 함수의 상수다. `computed`는 같은 코드에 적힌 **수로만 된 식의 값** 가운데 `constants`에 없는 것이다. 식은 수, 괄호, 부호, 사칙, 나머지, 몫(`//`, `Math.floor`·`trunc`·`round`·`ceil`, Python의 `math.floor`·`ceil`·`trunc`·`int`·`round`), 거듭제곱, 비트 연산, 그리고 한 번만 대입된 수의 이름(모듈의 것, import한 것, 그 함수의 지역 변수. 이름이 이름을 가리키는 것까지)으로 된 것이며, 가장 바깥 식의 값만 준다. 값은 원본 언어의 뜻으로 계산한다(Python의 큰 정수와 `/`·`//`, JavaScript의 `number`와 `bigint`, Go의 상수와 정수 나눗셈). 정수가 안전 정수를 넘거나 값이 유한하지 않으면 뺀다. 이름과 식의 값은 한 번만 계산해 둔다(앞 값을 두 번 쓰는 줄이 이어져도 줄 수에 비례하는 시간이 든다). 자기를 거쳐 도는 이름은 값이 없고, 중간의 정수가 4096비트를 넘는 식도 값이 없다. JavaScript의 `bigint` 값은 십진 문자열이다. `src/port-constants.ts`는 port의 TypeScript에 같은 계산을 한다. `run`은 `calls` 순서대로 한 프로세스에서 부르며, 호출마다 `args`를 새로 decode한다. 생략(`$omitted`)한 자리는 원본에 넘기지 않아 원본의 기본값이 쓰이게 한다. Python harness는 첫 생략 뒤의 인자를 이름으로 넘긴다(감싼 함수의 서명이 `*args`를 받으면 원본의 `def`가 적은 이름). JavaScript 원본에는 뒤쪽의 생략은 넘기지 않고, 뒤에 넘길 인자가 있는 생략은 `undefined`를 넘긴다. port는 생략한 자리에 `undefined`를 받는다. `coverage: false`면 `gaps`는 `[]`다. `effects`는 AST 판별과 실행 관측을 합쳐 중복을 없앤 것이다.

`timeoutMs` 기본 5000. 시간을 넘긴 호출은 `{"ok":false,"timeout":true}`로 적고 프로세스를 죽인 뒤 남은 호출을 새 프로세스에서 잇는다. 프로세스가 죽으면 그 호출은 `{"ok":false,"crash":"<종료 코드 또는 신호>"}`이고, 코드가 스스로 끝냈으면 `{"ok":false,"ended":"<무엇>"}`다.

`executed`는 원본을 실행했는지다. JavaScript와 Python 기록기는 정적 판별(`via: "ast"`)이 부작용을 하나라도 찾으면 하위 프로세스를 띄우지 않고 `{results: [], effects, gaps: [], executed: false}`를 돌려준다. 원본은 격리되지 않은 사용자의 코드이고 입력은 생성한 값이기 때문이다. Go 기록기도 같다(빌드도 하지 않는다). 그 밖에는 `true`다.

마지막 호출 뒤에 worker(JavaScript 원본, port)는 남은 일을 끝까지 돌린 뒤 `done`을 낸다. 그 사이의 비정상 종료, 잡히지 않은 예외, 시간 초과는 오류다. port는 그 프로세스의 마지막 호출의 관측이 `crash`·`ended`·`timeout`이 되고, 원본은 `run`이 던진다.

원본 실행은 `sourceRoot`에 파일을 만들지 않는다. 표식 블록(10절)은 기록기를 부르는 쪽(`record`, `gate`)이 한곳에서 처리한다. 원본에 블록이 있으면 블록을 뺀 사본을 임시 폴더에 만들고 그 경로를 `sourceRoot`로 넘긴다. 사본에는 일반 파일, 폴더, 심볼릭 링크만 담고 FIFO·소켓·장치는 건너뛴다. 기록기와 그 harness는 표식을 모른다.

### 7.2 프로토콜

상주하는 worker(JavaScript 원본, port, Python)는 같은 줄 단위 JSON을 쓴다. 요청은 stdin, 응답은 fd 3이다. 줄은 LF로만 나눈다. JSON 문자열에는 U+2028·U+2029가 그대로 올 수 있어, 이것도 줄 끝으로 보는 `readline`은 쓰지 않는다. stdout·stderr는 target의 것이므로 프로토콜에 쓰지 않는다.

```text
→ {"op":"load","nonce":"<32 hex>","language":"...","root":"<절대경로>","files":[...],"targets":[...],"coverage":false,"watch":[...]}
← {"nonce":"...","op":"ready","watched":[...]}   또는 {"nonce":"...","op":"error","message":"..."}
→ {"op":"call","id":"f-0001","target":"f","args":[...]}
← {"nonce":"...","op":"result","id":"f-0001","observation":{...},"effects":[...]}
→ {"op":"end"}
← {"nonce":"...","op":"done","gaps":[...],"effects":[...]}
← {"nonce":"...","op":"ended","reason":"..."}   코드가 프로세스를 끝낼 때(어느 시점이든)
```

`watch`는 JavaScript worker에만 있고 모듈 상태를 비교할 파일마다 덧붙일 자리와 최상위 이름이다(8절). `done`의 `effects`는 마지막 호출 뒤에 알아낸 것이며, 없으면 비거나 빠진다. JavaScript worker의 `ready`의 `watched`는 감시가 붙은 파일이고, Python harness는 대신 `ready`에 `watching`(실행 감시가 켜짐)을, `done`에 `files`(coverage를 잰 파일 수)를 낸다. JavaScript의 `done`의 `execution`에는 coverage에 오른 파일(`scripts`)이 있다.

`nonce`가 다른 응답과 `id`가 어긋난 응답은 실행기 오류다. JavaScript worker는 호출 동안 `process.stdout.write`와 `process.stderr.write`를 가로채 관측에 담는다. 가로채지 못한 바이트가 자식의 실제 stdout·stderr로 나오면 실행기 오류다. Python harness는 fd 1·2를 임시 파일로 돌려 담는다. Go는 단위마다 `go test -overlay`로 harness를 컴파일해 `calls`를 파일로 주고 결과를 파일로 받는다. 원본 폴더에는 파일을 만들지 않고 비공개 함수도 부른다. harness는 overlay에만 있는 모듈 안의 별도 패키지라 대상 패키지가 내장 이름을 다시 선언해도 빌드되며, 대상 패키지에는 target을 넘기는 test 파일 하나만 더한다. Go 원본은 Go module 안에 있어야 한다.

### 7.3 port 실행기

```ts
runPort(request: { unit: Unit; unitDir: string; calls: Call[]; timeoutMs: number; memoryMb: number }): Promise<{ results: CallResult[]; watched: string[] | null }>
```

별도 프로세스를 `node --permission --disallow-code-generation-from-strings`로 띄우고 읽기는 `<unit>/src`, `<unit>/package.json`, 선언한 의존성이 있으면 `<unit>/node_modules`, 엔진의 `src/`만 허용한다. 쓰기, 자식 프로세스, 워커, inspector, addon, WASI는 허용하지 않는다. 네트워크는 `source` 검사가 막는다(Node 24의 권한 모델은 막지 않는다. Node 25부터는 `--allow-net`을 주지 않으므로 권한 모델도 막는다). port를 불러오기 전에 worker는 `process`의 `getBuiltinModule`, `binding`, `_linkedBinding`, `mainModule`, `dlopen`, `kill`, `_kill`, `_debugProcess`, `execve`를 쓸 수 없게 막는다. 모듈 상태를 비교하는 load hook을 port가 걷어내지 못하게 `module.register`·`module.registerHooks`도 막는다. port의 모듈 상태는 원본과 같은 비교(8.2)로 보며 `src/**`의 모든 파일이 대상이다. 내장 객체(8.2의 늘 비교하는 것)의 속성도 먼저 잡아 둔다. 전역 객체에 새로 더한 속성은 이 비교가 아니라 `source`의 `forbidden-global`이 막는다. 불러오는 동안 바뀌면 적재 실패(`LoadError`)이고, 호출 중에 바뀌면 되돌린 뒤 그 호출을 `error.kind: "ReplacedBuiltin"`으로 낸다. port의 진입 파일은 `<unit>/src/port.ts`이고 target 이름의 export가 없으면 그 호출은 `kind: "MissingExport"` 오류다.

### 7.4 원본 실행의 제한

JavaScript 원본이 BOM으로 시작하면 Node처럼 그것을 뗀 글을 읽고 돌리고 견준다. 줄과 칸은 BOM이 없을 때와 같고, `drift`와 `recorded/source`는 파일의 바이트를 그대로 본다. `.ts` 원본은 도는 글, 곧 Node가 타입을 지운 글을 읽는다(자리와 줄은 그대로다). 판별과 비교와 coverage의 요구 대상이 같은 글을 본다. 그래서 overload의 선언, `implements`, `declare`는 읽은 것에 없다. Node가 타입을 지울 수 없는 문법(`enum`, 매개변수 속성, 값이 있는 `namespace`, `<T>식`)이 `source.files`에 있으면 `record`·`gate`는 원본을 실행하지 않고 파일과 까닭을 말하며 종료 2다. JavaScript 원본은 `node --permission`(읽기: `sourceRoot`와 엔진 `src/`, coverage 때 `--allow-inspector`)에서 실행한다. coverage는 inspector의 precise coverage(block)다. V8이 범위를 내지 않는 `else` 없는 `if`의 다른 쪽과 0번 도는 반복은, 임시 폴더의 원본 사본에 계수기를 넣어 재고 `branch`로 낸다(줄은 바뀌지 않는다). 소스만으로 한 번 이상 도는 것이 확실한 반복(조건 없음·`true`, 비지 않은 배열 리터럴의 순회 등. 이름을 도는 것은 **그 자리에서 그 이름이 뜻하는 선언**이 비지 않은 배열 리터럴의 `const`일 때만이다. 같은 이름의 매개변수나 지역 선언이 가리면 요구한다)은 뺀다. Python은 `python3 -B`, `PYTHONHASHSEED=<hashSeed>`, coverage는 `sys.monitoring`의 LINE·BRANCH다. Python harness는 원본을 불러오기 **전에** 감사 훅을 켜고 프로세스가 끝날 때까지 끄지 않는다. 임시 작업 폴더 밖의 쓰기·지우기·이름 바꾸기·권한 변경·링크·폴더 만들기(`dir_fd`는 `/proc/self/fd`로 풀고, 풀 수 없으면 막는다), 하위 프로세스, 소켓, 신호, 작업 폴더 변경, `ctypes`는 막고 부작용으로 적는다. 감사 사건이 없는 `os.mkfifo`·`os.mknod`는 호출 자체를 막는다. Go는 `-coverprofile`이며 블록 단위로 `line`을 보고한다. coverage의 대상은 target과, 같은 단위의 파일 안에서 target이 닿는 함수다. **모르면 요구한다.** 요구하는 것은 판별이 읽은 함수, 이름으로 부르거나 어느 것을 부르는지 모르는 값의 함수, 호출 중에 실행된 단위의 함수다. JavaScript와 Python의 class는 모든 method를 요구한다(소스만으로 어느 method가 불리는지 알 수 없다). 부르지 않는 method는 `coverage-exclude`로 뺀다. Go는 타입으로 알 수 있어 이름으로 부르거나 인터페이스로 넘어가는 method만 닿는다. 빼는 것은 넷뿐이다. (1) `assert`의 실패 쪽. (2) Python에서 `typing`이나 `typing_extensions`의 `overload`로 확인되는 decorator가 붙은 `def`의 몸통. 그 몸통은 도는 일이 없는 선언이다. 확인된다는 것은 decorator가 그 import가 묶은 이름(`overload`, `typing.overload`, `as`로 바꾼 이름)이고 파일의 다른 곳에서 그 이름을 다시 정하지 않았다는 뜻이다. 같은 이름의 앞선 보통 `def`는 빼지 않는다. `typing_extensions.overload`는 외부 이름 가운데 이것 하나만 부작용이 아닌 것으로 본다. (3) **적재 때만 도는 함수**(JavaScript와 Python)의 빈 곳. 이런 함수는 적재 때의 coverage로 잰다: 적재하는 동안 돌지 않은 줄과 갈래만 요구한다. 그 밖의 함수는 호출의 coverage로만 잰다(적재 때 돈 것은 세지 않는다). 이름이 단위 전체에서 decorator, 최상위 문장의 직접 호출, 적재 때만 도는 다른 함수 자신의 코드에서의 직접 호출로만 쓰이면 적재 때만 도는 함수다. 다른 이름의 `import`·`export`, 같은 글자의 속성 이름과 문자열, 값으로 쓰임이 하나라도 있으면 아니다. 이름 없는 함수는 그런 자리에서 그것을 부르는 내장에 바로 적힌 것만이다: JavaScript는 `Array.from`과 배열의 순회 method(단위에 그 이름의 member가 없을 때)와 바로 부르는 함수 표현식, Python은 `all`·`any`·`frozenset`·`list`·`max`·`min`·`set`·`sorted`·`sum`·`tuple`의 generator 식과 `max`·`min`·`sorted`의 `key` lambda(단위가 그 내장 이름을 다시 정하지 않았을 때). target은 아니다. 호출 중에 한 번이라도 돌았으면 호출의 coverage로 잰다. 이름을 실행 중에 만들어 닿는 것(`getattr(module, 만든 문자열)`)은 그 호출이 실행되지 않았으면 가려지지 않는다. JavaScript의 같은 줄의 이웃은 블록이 시작하는 자리로 가른다. (4) Python `match` pattern의 **거짓이 될 수 없는 구조 검사**의 거짓 쪽(맞는 쪽은 그대로 요구한다). 구조 검사는 열인지와 길이, 매핑인지와 키가 있는지, class다. 근거는 둘뿐이다. subject가 tuple·list·dict 리터럴인 것(`*`·`**`가 없고 key가 상수), 그리고 target 함수의 **다시 대입하지 않은 매개변수의 선언한 타입**이다: 고정 길이의 `tuple`, `record`의 필수 필드, `list`·`dict`·`set`·`record`·`tuple`이라는 종류, `int`·`bigint`·`string`·`bool`·`null`·`bytes`의 class, `str`·`bool` 리터럴. `union`은 모든 갈래에서 거짓이 될 수 없어야 한다. `float`는 원본이 `int`를 받을 수 있으므로 근거가 아니다. 안쪽 pattern은 원소와 필드의 모양으로 이어서 본다. class pattern은 파일이 다시 묶지 않은 내장 이름이고 속성 pattern이 없는 것만이다. 길이가 정해지지 않은 list의 길이 검사(`[*x]` 하나뿐인 것은 검사가 없다)와 값의 비교는 두 쪽을 요구한다. 다음이면 매개변수의 타입은 근거가 아니다: `optional`이거나 원본에 기본값이 있다. 함수에 decorator가 있다. 그 함수의 이름이 `def` 밖의 어디에든 적혀 있다(원본이 다른 값으로 부를 수 있다. `__all__`의 문자열은 부르는 것이 아니므로 세지 않는다). 그 이름을 함수 안에서 다시 묶는다(대입·삭제·`for`·`with`·capture·`import`·`nonlocal`). 모양에 `record`의 필드가 들어 있는데 매개변수를 `match`의 subject와, 비교·연산·`return`에 바로 쓰는 `p[…]` 밖으로도 쓰거나 그 `match`가 묶은 이름을 비교·연산·`return` 밖에 쓴다(field를 지울 수 있다). 바뀔 수 있는 모양(list·dict)은 그 `match`의 guard에 호출이나 `:=`가 있으면 근거가 아니다. **한계:** `list[int]`의 마지막 `case [a, *rest]`처럼 길이에 달린 갈래, `pair = (a, b)` 뒤의 `match pair`처럼 지역 변수를 거친 subject, target이 아닌 도우미 함수의 `match`, 이름을 `from .m import f`로 다시 내보내거나 재귀로 부르는 target은 두 쪽을 그대로 요구한다. 맞을 수 없는 쪽은 `coverage-exclude`에 까닭을 적어 뺀다.

### 7.5 자원 한도와 자원 실패

원본과 port를 실행하는 프로세스에는 메모리 한도를 둔다. `memoryMb`의 기본은 1024(MiB)다. 한도를 걸 수 없는 환경(필요한 도구가 없거나 설정이 실패)이면 한도 없이 실행하지 않고 실행기 오류로 멈춘다(종료 2).

| 실행 대상 | 수단 |
|---|---|
| Python 원본 | harness가 원본을 불러오기 전에 `resource.setrlimit(resource.RLIMIT_AS, …)`를 `memoryMb`로 건다 |
| JavaScript 원본, port | `prlimit --data=<memoryMb 바이트>`로 띄우고 `node --max-old-space-size=<memoryMb의 절반>`을 준다. `--max-old-space-size`만으로는 heap 밖의 `ArrayBuffer`가 막히지 않는다 |
| Go 원본 | harness 프로세스(컴파일된 test 실행 파일)에 메모리 한도를 건다. 실행 파일을 8.5의 보호 프로그램 뒤에서 `prlimit --data=<memoryMb 바이트>`로 띄운다(Linux의 `RLIMIT_DATA`는 Go heap이 쓰는 익명 mmap도 센다). `GOMEMLIMIT`은 넘을 수 있는 목표값이라 한도가 아니며, 앞선 호출의 쓰레기가 한도에 닿지 않게 절반을 함께 줄 뿐이다. 컴파일에는 걸지 않는다. harness는 새 프로세스 그룹으로 띄워 호출이 끝나면 그룹째 죽이고, 엔진이 죽으면 함께 죽는다(`PR_SET_PDEATHSIG`) |

**Go의 생성 코드.** 원본의 package에 더하는 test 파일이 쓰는 이름은 매개변수까지 모두 `tsrepack`·`TestTsRepack`으로 시작한다. target의 이름을 가리지 않는다.

**worker의 수명.** 원본과 port의 worker(세 언어)는 `setpriv --pdeathsig KILL`로 띄운다. 엔진이 어떤 신호로 죽어도 커널이 함께 죽인다.

**원본을 읽는 분석.** Go의 분석기와 `go` 명령은 worker와 같은 방법(`setpriv --pdeathsig KILL`, `prlimit --core=1`)으로 띄운다. 분석기가 안에서 부르는 `go list`도 분석기가 죽으면 죽는다. Go 분석기에는 `prlimit --data`(2048 MiB)와 시간 한도(60초)를 건다. 시간은 `go list`의 답을 받은 뒤부터 잰다(`go list`는 원본이 import하는 package를 먼저 컴파일할 수 있다). Python과 JavaScript의 분석에도 같은 60초를 둔다. 한도를 넘으면 까닭을 말하고 종료 2다. 식 하나가 아주 깊어도(수천 항의 더하기) 같다. Python의 분석기는 큰 stack의 thread와 높인 재귀 한도에서 읽고, 그래도 넘거나 JavaScript의 분석이 call stack을 넘으면 식이 너무 깊다고 말하고 종료 2다. 임시 폴더는 어떻게 끝나도 지운다(엔진이 `SIGKILL`로 죽으면 지울 기회가 없다).

**core dump.** 원본·port·앱·Go의 worker와 연결된 port의 서버는 `prlimit --core=1`로 띄운다. 커널의 `core_pattern`이 수집기로 보내는 `|`이면 비정상 종료가 덤프를 넘기느라 시간 한도를 넘겨 시간 초과로 적힌다. 한도 0은 그대로 보내고 1은 커널이 건너뛴다. 사용자의 기계에 덤프가 쌓이지도 않는다. 이미 hard 한도가 0인 환경은 올릴 수 없으므로 그대로 띄운다.

**프로세스를 끝낸 호출의 되풀이.** 시간 초과(`timeout`), 죽음(`crash`), 코드가 스스로 끝냄(`ended`)은 까닭을 가리지 않고 센다. 그런 호출의 다음 호출에는 새 프로세스가 든다. 한 실행에서 한 target에 그런 호출이 3번 나면 port는 그 target의 남은 호출을 부르지 않는다. 원본은 3번 이상이면서 그 target 호출의 절반을 넘어야 멈춘다(그대로는 판정할 수 없는 것이 확실하다). 부르지 않은 호출은 `{"ok":false,"timeout":true,"skipped":true}`다. 여기의 `timeout`은 관측이 없다는 표시이고 앞의 호출이 시간 초과였다는 뜻이 아니다. 부르지 않은 호출이 있으면 port의 검사(`replay`, `fresh`)와 원본의 검사(`cases`, `fresh`)는 `fail`이고, `replay`·`fresh`는 target마다 부르지 않은 수를 말한다. 프로세스 안에서 끝나는 자원 실패(`limit`)는 세지 않는다.

자원 실패는 원본의 논리가 아니라 실행 환경의 한도에서 나온 결과다. **원본이 스스로 적을 수 있는 것으로는 판정하지 않는다.** 관측의 `timeout`, `crash`, `limit` 셋이 전부이며 `error.kind`·`message`만으로는 한도가 아니다.

| 표시 | 뜻 |
|---|---|
| `timeout` | 시간 초과 |
| `crash` | 프로세스가 말없이 죽음: heap 부족의 abort, 신호, Go의 `fatal error`(harness가 `debug.SetCrashOutput`으로 받아 가르므로 원본 module의 Go는 1.23 이상의 도구로 빌드한다) |
| `limit`(Python) | 예외의 class가 내장 `MemoryError`·`RecursionError` 그 자체이고, traceback의 마지막 frame이 단위 파일의 `raise` 문이 아님 |
| `limit`(JavaScript 원본) | `RangeError`이며 메시지가 `Array buffer allocation failed`, `Invalid string length`, `Maximum call stack size exceeded`. 단위의 소스에 그 글자가 있거나 `RangeError`를 만드는 식(생성, 상속)이나 `name`을 바꾸는 대입이 있으면 그 단위에서는 붙이지 않는다 |

`ended`는 한도가 아니라 원본의 논리다. 원본이면 `record`와 `gate`(`cases`, `fresh`)가 무엇이 일어났는지 말하고 거절한다.

- 생성 입력(`boundary`, `constant`, `random`, `exhaustive`, `fresh`의 새 입력)에서 원본이 어느 실행에서든 자원 실패하면 그 입력은 case로 적지 않고 `fresh` 비교에도 쓰지 않는다. 대신할 입력을 더 만들지 않는다.
- 사용자가 준 입력(`origin: "user"`)은 버리지 않는다. 원본이 자원 실패해도 관측과 함께 case로 적고, `record`는 그 입력을 보이고 종료 1이며, `gate`의 `cases` 검사는 `fail`이다.
- port만 자원 실패하면 차이다.
- `record`는 버린 결과를 `recorded/discards.json`에 쓰고 target마다 버린 수와 예 하나를 출력한다. 형식은 `{"schema":1,"targets":[{"name":"f","generated":100,"discarded":2,"example":[<Encoded>...] | null}]}`이며 `generated`는 버린 것을 포함한 생성 입력의 수다.
- `gate`는 그 수와 예를 `cases` 검사의 `details`에 적고, `fresh`에서 버린 수와 예는 `fresh` 검사의 `details`에 적는다. `discards.json`이 없거나 형식에 맞지 않으면 `cases`는 `fail`이다.
- 한 target에서 `discarded`가 `generated`의 절반을 넘으면 `cases`는 `fail`이고, `record`는 종료 1이다. 둘 다 `unit.json`의 그 `int` 타입에 `min`·`max`를 적으라고 안내한다.
- `fresh`의 새 입력도 한 target에서 버린 것이 절반을 넘으면 `fail`이다. 버리고 남은 새 입력이 0건이면 `fresh`는 `pass`가 아니다. 버린 입력이 있는 target은 `exhaustive`로 치지 않는다.

## 8. 부작용 `effects`

**원리.** 통과는 port가 관측(4절)만 맞추면 원본을 대신할 수 있다는 판정이다. 그래서 다음 셋을 지킨다.

1. 관측에 담기지 않는 바깥 영향이 있는 target은 옮기지 않는다.
2. 호출 사이에 남는 것은 모두 보거나 거절한다(JavaScript·Python).
3. 판정은 읽고 확인한 코드에 대해서만 한다.

**규칙.** 부작용이 하나라도 있으면 그 target은 단위 이식의 대상이 아니다. 예외를 두는 결정은 없다. 인자 변경, 반환, 오류, stdout, stderr는 부작용이 아니다.

| `kind` | 뜻 |
|---|---|
| `fs` | 파일·디렉터리 읽기와 쓰기 |
| `net` | 소켓, HTTP, DNS |
| `process` | 자식 프로세스, 신호, 종료, 작업 폴더 변경 |
| `env` | 환경 변수 읽기와 쓰기. JavaScript의 함수 안 `process.env`·`process.exitCode` 쓰기는 `module-state`다 |
| `module-state` | 모듈(패키지) 변수의 대입, 그 객체의 변경, 함수 속성·전역의 변경 |
| `external` | 판별하지 못한 외부 호출과 시각 읽기(`detail: "clock"`). `detail`에 이름 |

판별은 둘이다. 먼저 원본을 실행하지 않고 소스를 읽는다(8.1, `via: "ast"`). 여기서 하나라도 나오면 실행하지 않는다. 다음으로 실행하며 본다(8.2, `via: "runtime"`). Go는 소스만 읽고, 실행할 때에는 부작용을 찾지 않고 커널이 막는다(8.5).

꼴마다의 판정은 `tests/contract.test.ts`의 표와 기록기 시험에 있다. 아는 이름의 목록은 기록기의 코드가 정본이다.

### 8.1 소스를 읽는 판별

**JavaScript의 export.** `module.exports = { f }`, `exports.f = …`, `export` 선언 말고도 객체를 거친 export를 읽는다: `module.exports = Object.freeze({ f })`, `Object.assign(exports, { f })`, `export default { f }`, `export { api as default }`(`export default api`와 같다), 최상위에 적힌 `export default function main() {}` 뒤의 `main.f = …`, 그리고 그 파일이 가진 객체나 함수를 내보낸 것(`const api = { f }; module.exports = api`, `module.exports = util; util.f = …`, `export default api`). 뒤의 둘에서 member는 객체 literal의 것과 최상위의 `name.member = …`, `Object.assign(name, {…})`가 넣은 것이다. 그 객체가 다른 길로도 바뀔 수 있으면(함수 안이나 블록 안의 대입, 계산한 이름, 호출의 인자로 넘김, 다른 이름에 담음) 읽은 함수가 도는 함수가 아닐 수 있으므로 어느 member도 읽지 않는다. 다른 파일에서 `u.f(x)`, `const { f } = require(…)`로 부르는 member도 같은 읽기로 따라가 판별한다.

**원리.** 읽기라고 아는 것만 지나간다. 모르는 것은 보고하거나 실행 비교에 맡긴다.

**모든 언어.**

- target에서 닿는 같은 단위의 코드를 읽는다.
- 입출력 호출, 모듈 변수의 대입·변경, 순수하다고 알려지지 않은 외부 호출을 보고한다.
- 프로세스 전역 설정을 가진 모듈(`decimal`, `random`, `warnings` 등)은 허용한 이름 밖이 `module-state`다.
- 난수는 여기서 보지 않는다. `determinism`이 잡는다.

**JavaScript와 Python의 거절.** 다음은 실행하지 않고 거절한다.

- 모듈 값의 확실한 변경(대입, 삭제, 아는 변경 method).
- 모듈 값이나 거기서 꺼낸 함수를 부르는데 어느 함수인지 모르는 것.
- `prototype`·`constructor`·`__proto__`를 꺼내는 것.
- 함수·class의 속성, static 필드, `this`, Python의 class 변수와 가변 기본값은 읽기의 허용 꼴(색인, 속성, 순회, 비교·연산, 읽기 method 등)이 아닌 것.
- worker가 읽을 길이 없는 값(블록 안의 선언, `catch`의 이름, 반복문의 `const`)이 원시값 리터럴이 아닌 것.
- JavaScript의 private static은 선언한 값으로 본다. 쓰기와, 소스가 모양을 다 말하지 않는 값은 거절이다.
- JavaScript에서 값을 훑어도 보이지 않는 전역: `RegExp`의 옛 전역(`RegExp.lastMatch`), `import.meta`의 읽기 전용 쓰임(`url`, `dirname`, `filename`, `main`, `resolve()`) 밖.

**모르는 호출이 아닌 것.** 상태를 두지 않는 내장 함수(직접, 다시 쓰지 않는 별칭, 객체 리터럴에 이름으로 넣은 것), 플래그를 소스가 말하는 `new RegExp`, 표준 라이브러리의 순수한 호출.

**원시값인 식.** JavaScript에서 뜻으로 결과가 언제나 원시값인 식은 재료와 관계없이 원시값이다: 단항 연산(`-`·`+`·`~`·`!`·`typeof`·`void`, `++`·`--`), 산술·비트·비교 연산(`&&`·`||`·`??`·쉼표·대입은 아니다), template, 전역 `Number`·`String`·`Boolean`·`BigInt`·`parseInt`·`parseFloat`·`Math.*`·`Number.*`의 호출, 문자열임을 아는 값(문자열·template, 그것을 만드는 식과 그것을 담은 `const`)의 `String.prototype` 메서드(`split`·`match`·`matchAll` 밖). 그래서 `const D = Math.floor(172800.5)`, `NAMES.length * 86400`, `'AB-C'.toLowerCase()`는 그대로 돌려줘도 `module-state`가 아니다. 가려진 이름(`const Number = …`)은 전역이 아니다. **속성 `length`·`size`**는 받는 쪽이 문자열·배열·`Map`·`Set`·함수임을 소스가 말하거나 모듈 수준의 이름이 아닐 때만 개수(원시값)다. 값의 모양을 말할 때와 모듈 값의 쓰임을 따라갈 때 같은 판별이다: 그 밖의 `size`·`length`는 다른 속성처럼 모듈 값의 일부다. 객체 literal에 `size: {…}`처럼 적혀 있으면 그 적힌 값의 모양이고, 값을 다시 속성으로 읽거나 쓰면(`x.size.big`, `x.length.push`, 숫자의 method는 빼고) 개수가 아니다. 선언을 따라가다 도는 것은 지금 따라가는 길에서만 모르는 값이고, 같은 이름을 두 번 읽는 것은 아니다.

**비교 요청.** 거절하지 않은 것 가운데, 호출 중에 도는 코드가 이름으로 닿는 모듈 수준의 값은 모두 `{file, name}`으로 worker에 맡긴다. 변수, 함수, class, export, target 자신이 든다. 값의 모양과 쓰임을 가리지 않는다.

**호출 중에 도는 코드.**

- 원리: 적재 뒤에 다시 돌지 않는 코드는 호출 사이에 남는 것을 만들지 않는다. 그 코드가 쓰던 값은 호출 중의 코드가 닿을 때만 훑는다.
- 함수 밖에서 바로 도는 코드(최상위 초기식, static 초기값과 static block, Python의 class 몸과 매개변수 기본값)만 쓰는 이름은 요청하지 않고 거절하지도 않는다.
- 적재 때만 도는 함수(7.4)의 요청과 거절은 미룬다. 그 함수가 호출 중에 돌았으면 되살린다. 실행을 다 재지 못해도 되살린다.
- 예외: JavaScript의 instance field 초기값과 매개변수 기본값은 호출 중에 도는 코드다. private static이 있는 class, async·generator 함수도 그렇게 본다.
- 예외: `external`, `fs`, `net`, `env`, `process`, `RegExp`, `import.meta`, 전역 객체에 쓰는 것은 미루지 않는다.

**불러올 때의 최상위 코드.** 그 모듈을 쓰는 누구에게나 일어나고 생성한 입력을 받지 않는다. 그래서 바깥에 흔적을 남기는 것만 본다.

- `fs`, `net`, `process`는 모든 target의 부작용이다. JavaScript는 환경 변수와 `exitCode` 쓰기, 단위에 없는 코드의 `import`도 그렇다.
- 그 밖의 외부 호출은 적지 않는다. target이 닿는 식(그 값의 초기식 포함)은 그대로 판별한다.
- `__main__` 블록은 보지 않는다.

**불러올 때 채우는 모듈 변수 (JavaScript·Python).** 최상위 초기식만이 값의 출처가 아니다. target이 읽는 모듈 변수마다, **불러올 때 도는 코드 가운데 그 변수나 그 안의 객체를 바꾸거나 바꿀 수 있는 자리**(10절 「밖에서 바뀌는 상태」와 같은 찾기)를 값의 출처로 읽고, 거기서 읽는 밖의 것(시계, 환경 변수, 파일, 네트워크, 판별하지 못한 호출 등)을 초기식과 같은 종류·같은 글로 target의 부작용으로 말한다. 쓰기(`module-state`)는 말하지 않는다. 순수한 식이나 계산으로 채우면 통과한다.

- 불러올 때 도는 코드: 최상위 문장, 거기서 부르거나 콜백·decorator·읽지 않는 함수에 넘겨 도는 함수(거듭). 이름을 적기만 한 함수와 `__main__` 블록(Python `if __name__ == "__main__":`, JavaScript `require.main === module`·`import.meta.main`) 안은 아니다.
- 바꾸는 자리가 최상위에 있으면 그 최상위 문장 전체를(조건 포함), 함수 안이면 그 함수 전체를 읽는다. 그 함수를 인자를 주어 부르는 자리는 인자와 수신 객체의 식, 그 식이 쓰는 지역 변수에 넣은 식을 읽고, 부른 자리가 함수 안이면 그 함수를 부르는 자리로 거듭 올라간다.
- **채우는 함수는 전체로 읽되, 채우는 값에 닿을 수 없다고 아는 문장만 뺀다.** (1) 말하기만 한다고 아는 호출인 식 문장(Python `print`(`file=`은 `sys.stdout`·`sys.stderr`만), `logging`의 module 함수, `logging.getLogger(…)`가 만든 logger의 method. JavaScript 전역 `console.*`)과 몸이 그런 문장뿐인 `if`(조건 포함), (2) 뺀 문장에서만 쓰이는 지역 이름에 하는 대입. 모듈 값을 바꾸는 자리가 든 문장, 지역 값을 받아 바꿀 수 있는 호출(읽기라고 아는 내장·method 밖에 지역 이름을 넘기거나 그 method를 부르는 것), 밖에 남을 이름을 `:=`로 묶는 문장은 빼지 않는다. 함수 안에서 만든 class의 몸은 지역 이름의 대입이 아니므로 그 안의 문장은 빼지 않는다. **셈하다 실패할 수 있는 문장**(말하는 호출의 인자, 뺀 대입의 값, `if`의 조건에 글자·이름 말고 첨자·호출·속성·연산 등이 있는 것)은 `try`(Python의 `with` 포함, JavaScript의 `.catch`·`.then`을 붙인 호출 포함) 몸 안과, 거기서 이름을 적은 함수에서 이름으로 닿는 함수 안에서는 마지막 자리라도 빼지 않는다. 조건·조기 반환·`try`·key를 거쳐 값에 닿는 읽기는 계속 세어진다.
- 모듈 값을 말하기만 한다고 아는 호출에 넘기는 것은 그 값을 바꿀 수 있는 자리가 아니다(`log.info("%s", CONFIG)`, `console.log(config)`). 알려지지 않은 호출에 넘기는 것은 바꿀 수 있는 자리다.
- 바꾸는 자리도 값이 오는 자리도 아닌 코드의 읽기(시각을 재서 출력만 하는 최상위 문장, 그 변수를 바꾸지 않는 함수가 읽는 환경 변수)는 세지 않는다.
- 읽은 자리가 다른 모듈 변수를 읽으면 그 변수도 같은 규칙으로 따라간다.

**class의 상수 (Python).** target이 읽는 class 속성이 그 class 몸에서 한 번만 대입되고 class 밖에서 다시 대입되지 않으면(`self.X =`는 instance의 것이다), 그 식의 class 몸의 이름과 `다른class.속성`을 module 변수와 같은 방법으로 풀어 값을 안다. 원시값(과 그 tuple)임을 알면 어떻게 읽어도 된다. 그 밖(목록·dict·모르는 호출, `Enum`의 member)은 아는 읽기 꼴만 지나간다.

**불러올 때 채운 class 속성 (Python).** class 몸의 문장은 module 몸의 문장과 같이 불러올 때 도는 코드다. **target이 읽는 속성의 값을 만드는 식은 module 변수의 값과 같은 판별을 받는다**: 그 속성을 묶거나 바꾸는 class 몸의 문장 전체(둘러싼 조건·반복 포함), 그 문장이 쓰는 같은 몸의 이름을 만드는 문장, 거기서 부르는 함수까지 읽고, 읽는 밖의 것을 target의 부작용으로 말한다(쓰기는 말하지 않는다).

- 불러올 때 class의 속성을 `setattr`·`delattr`로 바꾸는 자리는 그 class를 바꾸는 자리다(아래 「불러올 때 채우는 모듈 변수」). class는 이름, 그 이름을 담은 module 변수, `cls`·`type(self)`, 부르는 자리가 그 매개변수에 준 class로 안다. 속성 이름이 글자로 적혀 있으면 그 속성을 읽을 때만, 알 수 없으면 어느 속성을 읽든 센다. JavaScript의 `Object.defineProperty`·`Object.assign`·`Reflect.set` 등이 class에 쓰는 것도 같다(`this`는 static method의 class다).
- 속성은 이름으로 가린다. target이 닿는 코드가 그 이름의 속성을 읽으면(`Config.X`, `self.X`, `cls.X`, instance의 `.X`, `match`의 `Config(X=…)`) 그 class와 물려주는 class, 중첩 class의 그 속성을 읽은 것이다.
- class나 instance를 속성 접근과 호출 말고 다른 데 쓰면(돌려줌, 반복, 넘김, `getattr`, 견주기, 첨자) 그 class와 base의 모든 속성을 읽은 것이다. 부른 결과(instance)와 그것을 담은 이름, `self`·`cls`도 같다. `Enum`의 호출은 값으로 member를 찾으므로 모두 읽은 것이다. `isinstance`·`issubclass`·`except`·`raise`·base로 적는 것은 속성을 읽지 않는다.
- 읽지 않는 속성이 밖의 것을 읽는 것은 거절하지 않는다. 속성이 module 변수를 읽으면 그 변수도 아래 「불러올 때 채우는 모듈 변수」 규칙으로 따라간다.

**Python의 `ipaddress`.** 파일도 소켓도 만지지 않고 설정도 없으므로 부작용이 아니다.

**Python의 `pathlib`.** `PurePath`·`PurePosixPath`·`PureWindowsPath`는 파일 시스템을 만지지 않으므로 부작용이 아니다. `Path`를 비롯한 그 밖의 이름은 `fs`다. `zoneinfo`는 시스템의 시간대 자료를 읽으므로 거절한다.

**Python의 이름.** 다른 원본 파일을 거쳐 가져온 이름(`from common import date`, `common.date`, `*`, 거쳐 온 모듈)은 그 이름을 정의한 자리까지 따라가 바로 쓴 것과 같이 판별한다(뒤에 붙는 속성까지). `match`의 capture 패턴(`case x`, `as x`, `*x`, `**x`)이 묶는 이름은 대입이다. `*` 가져오기는 단위 파일과 아는 표준 모듈에 대해 펼친다. `try`·`if`의 대체 대입은 가져온 이름을 가리지 않는다. dunder로 인터프리터에 닿는 속성, 모듈이 다시 내놓는 `os`·`sys`는 `external`이다. package의 이름은 `source.files`에 있는 하위 module까지 따라간다(`__init__.py`가 없는 폴더의 package도 든다). module이 묶는 이름은 `def`·`class`·`import`(`import a.b` 포함)·대입·`for`·`with … as`·`:=`·`except … as`·`match`의 capture와, 함수나 class 몸에서 `global`로 선언해 묶는 이름 전부다. **원본 파일의 이름을 따라갔는데 그 파일이 묶지 않으면 조용히 넘기지 않고 `external`이며 어느 파일의 어느 이름인지 말한다.** `setattr(sys.modules[…], …)`, `globals().update(…)`, module `__getattr__`로만 생기는 이름이 여기에 든다. module 자신의 속성(`__name__`, `__doc__`, `__file__`, `__package__`, `__spec__`, `__loader__`, `__path__`, `__cached__`, `__annotations__` 등)은 묶지 않아도 있는 이름이다.

**Python의 `global` 함수가 묶는 이름.** 한 이름을 묶는 자리(module 몸과, `global`로 선언한 모든 함수·class 몸)를 모두 모은다. 한 자리가 다른 자리를 덮어쓰지 않는다.

- 함수 안에서 넣는 값이 밖의 것이면 그 이름을 밖의 것으로도 판별한다. 함수 안의 `import`가 묶은 지역 이름을 거친 값(`from datetime import date as d` 뒤 `date = d`, `env = o.environ`), 짝을 맞춘 tuple 대입, 지역 이름을 거듭 거친 대입도 따라간다. module 몸의 `from datetime import date`와 다른 함수의 `from fake import date`처럼 서로 다른 것을 묶으면 모두 판별한다.
- **값을 알 수 없는 자리**는 값이 매개변수, `for`·`with`·`except`·`match`가 묶는 것, 짝을 맞출 수 없는 지역 값의 일부인 자리다. 그런 자리가 있고, module 몸이 그 이름에 값을 주지 않았거나(`None`만 준 것 포함) 그 함수가 불러올 때 돌면, 그 이름을 부르거나, 속성·원소를 읽거나, 내장이 아닌 함수나 호출하는 내장에 넘기는 자리가 `external`이다. 산술·비교·반환에만 쓰는 이름은 밖을 읽지 못하므로 아니다.
- 함수의 호출 결과, 식, comprehension, literal은 그 식을 따라가 판별하는 값이다. `+=`는 새 자리가 아니다. `global BASE; BASE = 5`, `global math; import math`, `global` counter는 지금처럼 통과한다.
- `if __name__ == "__main__":` 안의 코드는 불러올 때 돌지 않는다. 그 안의 대입·채우기는 module 값의 출처가 아니고, 그 안에서만 부르는 함수는 불러올 때 도는 함수가 아니다.

**Go.** 실행 중에 보는 것이 없고 커널이 막는 것(8.5)은 일부이므로 모르는 것은 보고한다.

- target에서 닿는 코드와, 함께 빌드되는 표준 밖 패키지의 `init`·변수 초기값을 읽는다. 초기화의 대입은 세지 않는다.
- `net`·`net/http`에서 소켓·DNS·HTTP를 쓰지 않는 것은 부작용이 아니다: `net.ParseIP`·`ParseCIDR`·`ParseMAC`·`SplitHostPort`·`JoinHostPort`·`CIDRMask`·`IPv4`·`IPv4Mask`와 `IP`·`IPNet`·`IPMask`·`HardwareAddr`의 메서드, `http.StatusText`·`CanonicalHeaderKey`·`DetectContentType`·`ParseHTTPVersion`·`ParseTime`과 `http.Header`의 메서드. 그 밖(`LookupHost`, `Dial`, `ResolveTCPAddr`, `http.Get` 등)은 `net`이다.
- 초기화에서 command line flag를 등록하는 것(package 변수를 `flag.Bool`·`Int`·`String`·`Duration` 등의 결과로 두거나 `flag.XxxVar(&변수, …)`, `flag.Func`·`BoolFunc`)은 기본값을 적어 둘 뿐이라 부작용이 아니다. `*flag.FlagSet`의 같은 이름의 method로 등록하는 것(함수 안의 `flag.NewFlagSet`, 매개변수로 받은 set, `flag.CommandLine`, method expression)도 같게 읽는다. package 변수가 아닌 지역 값에 묶는 것은 아무것도 묶지 않는다. `flag`가 나중에 부를 코드(`Func`·`BoolFunc`의 callback, `Var`에 준 값의 `Set`, `TextVar`에 준 값의 `UnmarshalText`)에서 닿는 코드가 바꾸거나 밖으로 넘기는 package 변수도 그렇게 묶인 것이다. `Var`·`TextVar`에 준 값이 `&x`로 적혀 있지 않으면(`(*list)(&tags)`, package 변수인 pointer나 map, `value{&rate}`, `newValue(&rate)`) 값이 그대로 가리키는 package 변수와 값 안에 주소를 담은 package 변수를 묶는다. 변환, composite literal, 지역 이름, 매개변수, 원본 함수의 반환값을 따라간다. 값 안에 이름으로만 담긴 package 변수는 `Set`의 쓰기를 아래의 타입 규칙으로 따라가 묶는다. 값 안에 담은 pointer로 쓰는 것(`*v.into = x`)은 한 변수만의 것이 아니어서, 그 타입에 닿는 나뉘는 변수도 함께 묶인다. 묶을 것을 찾지 못하거나 값에 따라갈 수 없는 부분이 있으면 그 등록은 init에서 `env`다. 그 코드를 다 읽을 수 없으면 등록 자체가 `env`다: callback이 함수 literal도 선언한 함수나 package 변수의 method도 아닌 것, literal이 참조를 담은 바깥의 지역 변수를 잡은 것, interface의 method, 판별하지 못한 호출이 닿는 것. 그 코드의 쓰기는 적힌 이름으로 변수를 정한다. **쓰기가 가리키는 변수를 하나로 정하지 못하면, 읽은 파일(함께 빌드되는 표준 밖 package 전부)에서 주소를 딴 package 변수(`&rate`, 주소를 딴 struct의 필드, 배열의 slice 포함)를 모두 그 flag에 묶인 것으로 본다.** **정하는 것은 아래에 적힌 꼴의 식뿐이고, 그 밖의 모든 식은 모른다.** 아는 꼴: `nil`과 타입이 불·수·문자열인 값(`uintptr` 밖), composite literal, `new`·`make`, `&x`(x에 쓰는 것이 정한 것일 때), 변환(안쪽 식을 따라간다), 그리고 다음 둘이다. (1) 이름(지역·receiver·package 변수)은 넣는 값이 모두 아는 꼴일 때: 대입(다른 package의 이름으로 적은 것 포함), 선언, 이름 있는 결과에 대한 `return`. package 변수에서 시작해 따라간 `&x`는 x가 composite literal일 때만이다. 그 이름의 주소를 딴 변수(`&p`)는 모른다. 매개변수는 그 함수의 모든 쓰임이 직접 호출이고 거기 주는 값이 모두 불·수·문자열(또는 `nil`)일 때만 안다. (2) 표준 package의 함수(method와 `expvar` 밖)의 결과는, 결과가 불·수·문자열(과 그 slice), `error`, 표준 타입의 포인터나 이름 있는 interface이고 인자가 모두 아는 꼴일 때만 안다(`url.Parse(t)`, `bufio.NewScanner(strings.NewReader(t))`). 그 밖의 표준 함수의 결과(`cmp.Or(&rate)`, `atomic.Pointer`의 `Load`)는 모른다. 필드, 색인, type assertion, channel 수신, `range`의 값, 표준 밖 함수의 결과는 모른다. embedding한 포인터를 거친 쓰기, 모르는 포인터를 pointer receiver method에 넘기는 것(method value, method expression `(*T).m(p)`, `flag.XxxVar(&p.필드, …)`도 같다)은 정하지 못한 쓰기다. receiver 자신의 값(필드, map, slice)에 쓰는 것은 정한 것이다. method 호출로 암묵적으로 딴 주소는 세지 않는다. **표준 함수에 모르는 포인터(또는 `any`의 값)를 넘기는 것**은, 그 함수가 포인터로 쓰는 것(`fmt.Sscan`류, `json.Unmarshal`, `binary.Read`, `errors.As` 등)이거나 아래의 읽기만 하는 것이 아닐 때 정하지 못한 쓰기다. 읽기만 하는 것: `fmt`의 `Print`·`Sprint`·`Errorf`류와 `Fprint`·`Append`류의 둘째 인자부터, `log`의 `Print`·`Fatal`·`Panic`류, `strconv`, `strings`, `errors`의 `New`·`Is`·`Unwrap`·`Join`, `json.Marshal`·`MarshalIndent`. 다만 pointer receiver method가 있는 지역 타입의 모르는 포인터는 읽는 함수에 넘겨도 정하지 못한 쓰기다. **참조를 담은 변수.** 주소를 따지 않아도 값 자체가 참조인 변수(`var scale = &Setting{1}`, map, slice)는 다른 이름·그릇에 담기면 이름만으로는 정해지지 않는다. 그래서 `flag`의 코드가 참조를 거쳐 쓰는 자리마다 **쓰는 자리의 타입**을 적는다: `s.f = x`면 `s`가 가리키는 struct, `*p = x`면 `*p`의 타입, `m[k] = x`(`delete`·`clear`·`copy`, 자른 slice에 대한 `append`, 표준 함수·method가 그 참조로 쓰는 것 포함)면 그 map이나 slice의 타입이다. 쓰는 참조가 **한 변수만의 것**이면 그 변수만 묶는다(위의 규칙 그대로다). 한 변수만의 것이란 넣는 값이 모두 그 자리에서 새로 만든 것이고(불·수·문자열, `nil`, 새 값만 담은 composite literal, `new`·`make`, 새 값을 더하는 `append`, 인자가 모두 새것인 표준 함수의 결과) 그 안의 어떤 참조도 다른 변수·그릇·반환·모르는 함수로 나가지 않는 것이다. 지역 이름은 같은 조건으로, 매개변수와 receiver는 모든 호출(`flag.Var`·`TextVar`의 등록 포함)이 주는 값이 한 변수만의 것일 때 그렇게 본다. 자기 안에서 옮기거나 더하는 것(`*l = append(*l, v)`, `h[k] = append(h[k], v)`, `c.items = append(c.items, v)`, `tags = append(tags, v)`)은 나가는 것이 아니다. 그렇지 않으면 **한 변수만의 것이 아닌 package 변수 가운데, 값에서 참조(pointer, map, slice, chan과 그것을 담은 struct·배열)를 따라가 쓰는 자리의 타입에 닿는 것을 모두** 묶는다. interface(`error` 밖)·함수 값·`unsafe.Pointer`는 무엇이든 담으므로 닿는 것으로 본다. 표준 타입 `regexp.Regexp`, `strings.Replacer`, `time.Location`, `time.Time`, `sync.Mutex`·`RWMutex`·`Once`·`WaitGroup`, `sync/atomic`의 수와 `Bool`은 안을 보지 않는다. 쓰는 자리의 타입을 모르면(`unsafe.Pointer`를 거친 쓰기, `reflect`의 `Set`류·`Copy`, 무엇인지 모르는 `any`나 표준 interface의 값) 참조를 가진 그런 변수를 모두 묶는다. 타입이 닿지 않는 변수는 묶지 않는다. 그렇게 묶인 변수를 target에서 닿는 코드가 읽으면 값이 `flag.Parse`에 달렸으므로 `env`이고, 매개변수로 받으라고 말한다. `flag.Parse`·`Args`·`NArg`와 그 밖의 `flag`는 어디서나 `env`다.
- interface 호출은 이름과 매개변수·결과의 수가 같은 메서드를 모두 따라간다.
- **값이 interface가 되는 자리는 한 곳에서 판단한다.** Go 명세의 대입 가능성이 쓰이는 자리 전부다: 대입(`=`, 이미 있는 이름의 `:=`, 여러 값·comma-ok), 타입을 적은 `var`·`const`(package 수준 포함), 호출 인자(가변 인자, `f(g())`, 내장 함수), 반환, composite literal의 필드·원소·키(이름으로, 자리로), channel 보내기, map 색인의 키, `range`의 `=`, `==`·`!=`와 `switch`의 비교, 명시적 변환. 지역 타입의 값이 `any`, 표준의 interface, `error`, 이름 없는 interface로 바뀌면 그 interface의 메서드와 표준 라이브러리가 이름으로 찾아 부르는 메서드(`String`, `Error`, `Format`, `GoString`, `Is`, `As`, `Unwrap`, `Marshal*`, `Unmarshal*`(`MarshalJSONTo`, `UnmarshalJSONFrom` 포함), `AppendText`, `AppendBinary`, `IsZero`, `Scan`, `Value`, `Gob*`, `WriteTo`, `ReadFrom`, `WriteString`, `ReadByte`, `ReadRune`)를 따라간다. 타입의 안쪽(필드, 원소, key, 포인터)까지 본다. 그 메서드는 coverage의 요구에 든다(매개변수의 타입에만 나오는 타입도). interface 호출로 닿는 method(지역 interface를 거친 것 포함)는 그 수신 타입이 **걷는 코드의 어느 타입에든** 나타나면 요구한다: 매개변수와 결과의 타입, 모든 식의 타입, 그 원소·key·필드. generic 타입의 method는 그 타입의 instance가 하나라도 나타나면 요구한다. 요구하지 않는 method 자신의 코드에 적힌 타입은 세지 않는다(그러지 않으면 method가 스스로를 나타나게 한다). 지역의 이름 있는 interface(메서드가 있는 것)로 바뀌는 것은 interface 호출과 아래 규칙이 맡는다.
- **표준 package가 부를 수 있는 이름은 그 package의 소스에서 읽는다.** 값이 표준 package의 함수·method(함수 값 포함)나 표준의 interface 자리에 가면, 부작용의 판별은 위의 이름에 더해 **그 package와 그것이 import를 따라 닿는 표준 package들의 소스에 적힌 interface 타입의 method 이름**을 모두 따라간다(함수 몸 안의 `v.(interface{ … })`도 든다. 소문자 method가 있는 interface는 밖에서 구현할 수 없으므로 뺀다. 파일과 build tag는 `go list`의 답이다). 손으로 적은 목록은 Go의 새 판이 더하는 이름을 모른다. 이 넓은 이름으로만 닿는 method는 부작용만 보고 **coverage의 요구와 상수에는 넣지 않는다**(부르지 않는 method의 줄을 요구하지 않는다).
- **interface 타입의 값**이 표준 함수·표준의 interface 자리·type assertion으로 가면, 닿는 코드(package 초기화 포함)에 나오는 타입 가운데 그 interface를 구현하는 것(`T`, `*T`)만 같은 메서드를 따라간다. type parameter의 값은 제약을 구별하지 않고 나오는 타입 모두다. 따라갈 것은 (interface, 중복 없는 메서드 이름의 집합)으로 알아보고 같은 것은 한 번만 다룬다. interface를 구현하는 타입이 그 interface를 필드로 품어도(감싼 오류, `fmt.Stringer` 자식이 있는 tree) interface와 이름이 유한해 따라가기는 끝난다.
- template 실행은 내보낸 메서드를 모두 따라간다. 직접 호출만이 아니다. `text/template`을 import한 원본에서 `Execute`·`ExecuteTemplate`와 이름과 서명이 같은 interface method의 호출(지역·이름 없는 interface, type assertion으로 얻은 것 포함)은 그 인자를 template의 data로 보고(매개변수와 결과의 타입은 별칭을 푼 뒤 견준다. 아래 `reflect`도 같다), 실행 method를 함수 값(method value, method expression)으로 쓰면 data를 알 수 없으므로 걷는 코드에 나타난 모든 타입의 내보낸 method를 따라간다.
- 함수값 호출은 선언 말고는 아무도 바꾸지 않는 함수 자체(또는 그것만 담은 리터럴)일 때만 허용한다. 그 밖, `reflect`의 호출(`reflect.Value`의 `Call`·`CallSlice`·`Method`·`MethodByName`을 함수 값으로 쓰는 것과, 같은 이름·서명의 지역 interface method를 거치는 것 포함), 본문 없는 함수, 단위 밖 함수는 `external`이다.
- 패키지 변수는 읽기라고 아는 꼴(색인, 길이, 순회, 비교, 원시값 조회, 값만 읽는 표준 함수)이 아니고 참조를 담으면 `module-state`다. `maps.Keys`·`Values`·`All`은 내놓는 원소가 참조를 담지 않으면 값만 읽는다. 메서드가 상태를 바꾸지 않는 표준 타입의 포인터(`*regexp.Regexp`(`Longest` 밖), `*strings.Replacer`, `*time.Location`)를 담은 표는 순회하거나 꺼낸 값을 지역 이름에 담아, 그 이름으로 그 메서드를 부르거나 비교만 하면 읽기다.

### 8.2 실행하며 보는 것

**바깥 영향.** Python은 감사 훅으로 본다. JavaScript는 호출이 호출자에게 내보낸 권한 거부(`ERR_ACCESS_DENIED`)와 전역 객체 속성의 추가·삭제·교체를 본다. export를 깊이 8까지 적은 글도 견준다.

**모듈 상태.** 값을 훑는 코드는 언어마다 하나다(`src/worker/state.ts`, `src/lang/python/harness.py`의 `_State`).

- 원리: 비교하는 그림을 만드는 코드가 그림에 담지 못하는 것을 말한다. 받아들인 값은 정의상 그림에 다 있다.
- 규칙: 적재 직후에 요청한 값을 훑는다. 상태를 다 담지 못하는 것에 처음 닿으면 `module-state`이고 이름과 종류를 말한다. 값의 코드는 실행하지 않는다.
- 요청한 이름을 읽지 못했거나 한 번도 비교하지 않았으면 통과가 아니다.
- 그 뒤 호출마다 끝난 뒤의 상태를 앞과 견주고, 마지막 호출 뒤에 남은 일이 끝난 다음 한 번 더 견준다.
- 거절해도 원본은 이미 돌았으므로 `cases.jsonl`은 남는다.

**받는 값.** 그 밖은 모두 거절한다. closure, private 필드, 내부 슬롯처럼 값을 나열할 수 없는 상태가 거절의 까닭이다.

| 언어 | 받는 것 |
|---|---|
| JavaScript | 원시값. 내장 prototype 그대로인 `Array`, 보통 객체, `Map`, `Set`, `Date`, typed array, `ArrayBuffer`, `RegExp`(접근자는 부르지 않고 그 함수를 훑는다). 모듈 최상위에 적힌 함수와 class(부모까지)와 그 instance. 런타임과 불러온 내장 모듈이 처음부터 가진 함수 |
| Python | 타입이 정확히 그것인 내장 값과 `collections`의 컨테이너, 바뀌지 않는 표준 값(`re.Pattern`, `Decimal`, `Fraction`, 날짜·시각). 단위의 class와 그 instance. 함수(기본값, `__dict__`, closure의 cell)와 `property`·`staticmethod`·`classmethod`·`cached_property`, `dataclass`의 `Field`, `NewType`의 값, `operator`의 `itemgetter`·`attrgetter`·`methodcaller`. 그 밖의 표준 class의 instance는 pickle이 쓰는 재료(`__reduce_ex__`가 주는 만드는 함수·인자·상태와 `__dict__`)로 견준다 |

- JavaScript의 밖: `Proxy`, bound 함수, 그 밖의 native 함수, `process`, 표준 stream, `console`, 전역 객체, private 필드가 있는 class의 instance.
- JavaScript의 "최상위에 적힌 함수"는 worker가 불러올 글로 안다. 다른 함수, static block, 이름을 선언한 블록, field 초기값의 화살표 함수처럼 바깥을 붙들 수 있는 자리의 글은 닫힌 것이다. 함수의 글이 열린 무리에 있고 닫힌 무리에 없을 때만 받는다.
- Python의 밖: 모듈, iterator, generator, 예외 instance(속성 밖의 `__traceback__` 등이 있다), 재료를 주지 않는 값(lock, `memoryview`, `TypeVar` 등).
- Python의 재료 읽기: 값의 class가 인터프리터의 것이거나 표준 라이브러리에서 이름으로 찾은 바로 그 class이고, MRO에 원본의 class가 없을 때만 `__reduce_ex__`를 부른다. 그런 class의 부모는 표준 라이브러리가 만든 것이므로 이름으로 다시 찾지 않는다(`urllib.parse.ParseResult`의 부모는 같은 이름의 `namedtuple`이다). 원본의 class가 끼거나 instance에 reducer를 얹었으면 부르지 않고 거절한다. 부르며 생기는 새 그릇은 내용만 견준다. pickle할 수 없는 것 가운데 `mappingproxy`는 담긴 mapping을, `struct.Struct`는 `format`을 견준다. 재료가 담지 않는 C 내부 상태의 변경은 보지 못한다.
- Python에서 건너뛰는 class 이름은 `_NOT_STATE`다. `Flag`가 조합을 만들며 채운 캐시는 세지 않는다.

**늘 비교하는 것.** 함수 안의 별칭으로도 바꿀 수 있으므로, 모듈 값에서 닿지 않아도 본다. 원본과 port에 같다. 자기 속성의 이름과 값의 신원만 본다(얕게).

- JavaScript: 런타임 객체와 prototype, 불러온 내장 모듈의 객체, 전역의 `Symbol.for` 속성. `process`와 표준 stream은 속성 이름만 본다.
- Python: 단위가 `import`한 표준 모듈과 `builtins`, 그 class와 파이썬 함수.
- 적재 앞뒤도 견준다. 불러오기만으로 바뀌면 원본은 `module-state`, port는 적재 실패다.
- 예외: JavaScript의 런타임·내장 모듈 함수에 얹은 속성은 수가 많아 적재 뒤와 마지막 호출 뒤에 한 번씩만 견준다.
- 예외: Python 라이브러리가 `global`로 다시 묶는 캐시가 `None`에서 채워지는 것은 세지 않는다.

**JavaScript 비교의 방법.**

- load hook이 각 파일의 첫 문장 앞 같은 줄에 최상위 이름을 읽는 함수를 덧붙인다. 파일은 고치지 않고 줄 번호는 같다. 넘겨받지 못하면 적재 실패다.
- 비교 대상은 원본의 `source.files`와 port의 `src/**`다. 그 이름과 export에서 닿는 전부를 깊이 제한 없이 본다: 신원, prototype, 확장 가능 여부, 모든 자기 속성과 서술자, `Map`·`Set`의 내용과 순서, `Date`의 시각, 바이트, `URL`의 글, `RegExp`의 `source`·`flags`.
- `Proxy`에 닿으면 바뀌지 않았어도 판별하지 못한 것으로 보고한다.
- 원본이 달라지면 `module-state` 부작용이다. port가 달라지면 그 호출의 관측이 `{"ok":false,"error":{"kind":"ModuleState","message":"<파일 이름> changed"}}`다.
- 호출자가 돌려받은 원소를 나중에 바꾸는 것은 원본의 상태 변경으로 세지 않는다. port는 새 객체를 돌려줘도 된다.
- 비교에 쓰는 내장 함수는 코드를 불러오기 전에 잡아 둔다. 비용은 모듈 값의 크기에 비례해 호출마다 든다.

통과한 `gate`의 `effects`는 비교에 맡긴 이름을 `details`에 적는다.

### 8.3 실행한 코드는 읽은 코드다

**원리.** 읽지 않은 코드의 상태와 동작은 아무것도 판별한 적이 없다.

**규칙.** 적재 뒤부터 마지막 호출까지 실행된 함수는 모두 그 target의 판별이 읽은 것이어야 한다. 호출마다 target의 선언 자체가 실행돼야 한다. 어긋나면 `external`(`via: "runtime"`)이고 대신 실행된 것(파일:줄)과 그 target을 빼라는 말을 적는다. 결정으로 풀 수 없다.

- JavaScript는 `callCount`로, Python은 `PY_START`로 잰다. 엔진과 `node:`의 코드, Python의 표준 라이브러리와 `dataclasses`·`namedtuple`이 만든 함수는 된다.
- Python의 C 구현은 실행이 보이지 않으므로, 읽은 함수의 이름이 여전히 그 함수에 묶였는지도 본다.
- Go는 이름이 컴파일할 때 묶이므로 대상이 아니다.
- 예외(놓친다): JavaScript 최상위가 도우미를 내장 함수로 바꾼 것(`h.g = Math.abs`)은 실행에 나타나지 않는다.

### 8.4 보증하지 않는 것

`effects`의 `pass`는 읽을 수 있는 꼴과 돌린 입력에서 보지 못했다는 뜻이다. 부작용이 없다는 증명이 아니다. 원본의 실행은 격리도 아니다. 아래는 확인하거나 코드로 보아 아는 틈이며 전부라는 뜻이 아니다. `tests/contract.test.ts`가 고정한다.

- 한 호출 안에서 바꿨다가 되돌린 상태.
- 돌리지 않은 입력에서만 하는 변경.
- 늘 비교는 얕다. 표준 class의 속성이 담은 객체 안, 런타임 함수에 얹은 객체의 안, 그 속성을 바꿨다가 되돌린 것.
- 소스가 읽지 못하는 코드(실행 때 만든 함수)의 시각 읽기와 네트워크. 원본이 스스로 삼킨 권한 거부와, 감사 사건 없이 막히는 호출(`os.mkfifo`)의 삼킨 거부.
- `Reflect.construct(Date, [])`, 인자 없는 `Intl.DateTimeFormat().format()` 같은 시각 읽기.
- 불러올 때의 환경 변수 일부: 읽은 값이 target이 읽는 모듈 변수를 바꾸는 자리(8.1)로 가지 않는 읽기와, JavaScript의 `Object.assign`류 쓰기, Python의 쓰기.
- 불러올 때 채우는 값 가운데 읽지 못하는 것: 인자 없이 채우는 함수를 부를지 말지를 정하는 조건(`if os.environ.get('X'): load()`), 읽은 속성의 getter·`property`가 안에서 하는 일, `globals()`·`exports`를 거친 다시 넣기.
- Go의 flag: `init` 밖의 등록에서 `Set`·callback을 다 읽을 수 없거나 callback이 참조를 담은 바깥 지역 변수를 잡으면 그 코드의 쓰기를 묶지 않는다. `&x`로 적지 않고 pointer 값을 주는 `flag.IntVar(p, …)`류는 `init` 밖에서는 아무것도 묶지 않고, 함수 값으로 꺼낸 등록(`reg := fs.IntVar`)은 읽지 않는다.
- Go: 표준 struct의 `error`·`any` 필드에 담은 값의, 표준 method가 안에서 부르는 특이한 method(`url.Error.Timeout()`이 담긴 오류의 `Timeout`을 부른다)는 읽지 않을 수 있다. 그때 파일은 8.5의 보호가 지킨다.

### 8.5 Go 원본의 실행 중 보호

정적 판별이 놓친 원본이 사용자의 파일을 바꾸지 못하게, Go 원본은 커널의 Landlock 아래에서 돌린다. 표준 라이브러리만 쓰는 작은 Go 프로그램(`src/lang/go/guard/`)을 분석기처럼 임시 폴더에 build하고, 이 프로그램이 `NO_NEW_PRIVS`와 Landlock을 자기의 한 thread에 건 뒤 그 thread에서 harness 실행 파일(과 그 앞의 `prlimit`)을 `exec`한다. 그래서 원본 package의 `init`보다 먼저 걸리고, 원본이 띄우는 프로세스에도 걸린다. 커널의 ABI를 묻고 그 ABI가 아는 권한만 요청한다.

| | 막는 것 | ABI |
|---|---|---|
| 파일 | 쓰기, 만들기(폴더·링크·device·socket·fifo 포함), 지우기 | 1 |
| | 다른 폴더로의 이름 바꾸기와 링크 | 1(2부터 임시 폴더 안에서는 된다) |
| | 잘라내기 | 3 |
| | device의 `ioctl` | 5 |
| 그 밖 | TCP `bind`·`connect` | 4 |
| | 밖의 프로세스에 보내는 신호, abstract unix socket | 6 |

- 허용하는 것은 읽기와 실행, 그 실행의 임시 폴더(작업 폴더이자 `HOME`, `TMPDIR`) 안의 쓰기, `/dev/null` 쓰기다.
- 막힌 동작은 원본에 "permission denied" 오류로 보인다. 원본이 그 오류를 삼키면 결과는 그대로이고, **판별이 놓친 부작용이 있다는 것은 알려 주지 않는다.**
- Landlock을 쓸 수 없으면(판을 묻는 syscall이 `ENOSYS`, `EOPNOTSUPP`, 또는 옛 컨테이너의 seccomp처럼 `EPERM`. Linux가 아닌 곳과 mips도 같다) 보호 없이 돌리고(Unix에서는 그때도 `exec`해 harness의 부모가 바뀌지 않는다) `record`는 출력에, `gate`는 `effects`의 `details`에 그 사실을 한 줄로 적는다. 판을 받은 뒤 거는 데 실패하면 원본을 돌리지 않고 까닭을 말하며 종료 2다.
- 막지 않는 것: 파일의 권한·소유자·시각·확장 속성 바꾸기, 작업 폴더 바꾸기, UDP, 이름 있는 unix socket에의 연결, 읽기. ABI 3보다 낮으면 잘라내기, 4보다 낮으면 TCP, 6보다 낮으면 신호와 abstract socket도 막지 않는다. 격리가 아니다.

## 9. 검사와 판정

**원리.** 통과는 센 것으로 정한다. 확인하지 못한 것은 통과가 아니다. 판정을 느슨하게 하는 것은 결정(3.2)뿐이다.

**규칙.** `gate`는 아래 순서로 돈다. 검사는 반대 근거가 없고, 판정한 수가 기대한 수와 같고, 그 수가 0이 아닐 때만 `pass`다. 앞의 결과가 있어야 돌 수 있는 검사는 앞이 실패하면 `not_run`이다. 모두 필수이고 `representation`만 `warning`일 수 있다(필수가 아니다). 0건이 옳은 것은 `fresh`뿐이며(모든 target의 유한 도메인이 전부 기록됨) 그 까닭을 `details`에 적는다.

| `name` | `pass` 조건 | 실패하면 |
|---|---|---|
| `drift` | `source.files` 각각(표식 블록 제외)이 `recorded/source/`와 바이트로 같다 | 원본을 부르는 검사는 모두 `not_run` |
| `cases` | `cases.jsonl`이 형식에 맞고 target마다 1건 이상이며, 원본을 다시 실행한 결과가 모든 `expect`와 같고, `unsupported` 관측이 없다 | `replay`, `fresh`, `coverage`는 `not_run` |
| `effects` | 모든 target의 `Effect`가 0개 | 그 target `INCOMPLETE`. 나머지 검사는 계속 |
| `determinism` | 서로 다른 프로세스 2번(두 번째는 호출 순서를 뒤집고 `hashSeed`를 바꿈)의 관측이 case마다 같다 | 그 target `INCOMPLETE` |
| `coverage` | 기록된 case만 실행했을 때 덮지 못한 줄·분기가 `coverage-exclude`를 빼고 0 | |
| `replay` | 모든 case에서 port의 관측이 `expect`와 일치 | |
| `fresh` | 새 시드로 만든 기록에 없는 입력(기본 target당 200)에서 원본과 port가 일치하고, 새 입력이 1건 이상이고, `unsupported` 관측이 없다. 새 입력 0건은 유한 도메인을 모두 기록한 target(`exhaustive`)만 `pass` | 새 입력에서 원본이 비결정이면 `determinism` 실패 |
| `source` | 9.1의 규칙 위반이 0 | |
| `types` | 9.2의 타입 검사 진단이 0 | |
| `representation` | 5절의 알림이 없음 | `warning` |

**범위가 원본의 상수에서 끝날 때.** 매개변수(안에 든 값 포함)의 `int`·`bigint`에 선언한 `min`·`max`가 그 target의 원본 상수(식의 값 `computed` 포함)와 같으면, 원본이 그 범위 밖에서 하는 일(`max(0, min(v, 100))`에 0~100)은 어느 검사도 보지 않는다. `record`는 출력에, `gate`는 `fresh`의 `details`에 target, 매개변수의 자리, 상수를 적고 범위 밖은 시험하지 않았다고 알린다. 원본의 타입 자체가 가진 경계(Go의 크기 있는 정수와 `uint`)는 세지 않는다. `outcome`과 종료 코드는 바뀌지 않는다.

**부품은 시킨 일을 다 해야 한다.** 다음을 `gate`가 스스로 센다. 어긋나면 판정이 아니라 엔진의 결함이다(종료 3, `gate.json`을 남기지 않는다).

- 실행기는 요청한 호출마다 관측 하나를 4절의 모양으로 낸다. 빠짐·중복·다른 id가 없다. 프로세스를 끝낸 호출이 되풀이돼 부르지 않은 호출(7.5)은 받았지만 판정하지 않은 것이고 그 검사는 `fail`이다.
- 기록기는 잰 양을 함께 낸다(읽은 함수 수, coverage를 잰 파일 수, 실행 감시가 켜졌는지). 빈 `effects`·`gaps`는 잰 것이 있을 때만 "없음"이다.
- 감시를 요청한 파일(원본의 `source.files`, port의 `src/port.ts`)은 worker가 붙었다고 알려야 한다.
- 새 입력은 서로 다르고 기록에 없다. 유한 도메인에서 기록에 없는 입력은 모두 생성돼야 한다.

`src/port.ts`가 없으면 `source`와 `types`는 `fail`이다.

**입력의 양.** `--fresh`가 기본값보다 작으면 돌려서 보여 주지만 `fresh`는 `pass`가 아니다. 유한하지 않은 도메인에서 생성기가 `--fresh`보다 적게 만들면(덧붙인 입력은 세지 않는다) `fail`이고 모자란 수를 말한다. 입력의 다양성은 실행 중의 `gate`가 재지 않는다. 생성기가 만드는 것은 6절에 있고, 그 힘은 `core` 묶음의 시험이 이식 실수의 표(`tests/slips.ts`와 `tests/slips-*.ts`)로 지킨다(항목마다 seed 20개 가운데 19개 이상에서 옳은 동작과 틀린 동작이 갈린다). 표에 없는 꼴은 놓칠 수 있다. 이미 아는 한계는 다음이다: 수와 그 수를 적은 글의 관계, `bytes`와 글의 관계, 드물게 걸리는 반올림의 경계.

**`replay`.** case를 기록 순서로 한 번, 역순으로 한 번, 서로 다른 port 프로세스에서 돌린다. 역순에서는 case마다 연달아 두 번 부른다. 모든 관측을 `expect`와 견준다. port에 남는 상태를 잡기 위해서다.

**`determinism`의 셈.**

- 두 관측이 같은 문구의 `unsupported`면 차이로 보지 않는다. 그 실패는 `cases`나 `fresh`에 남는다.
- 자원 실패(7.5)가 든 case와 입력은 비결정으로 세지 않는다.
- `cases`와의 차이가 비결정 때문이면 `determinism`만 `fail`이다. `cases`는 결정적인 case로만 판단한다.

`effects`는 `cases`와 `fresh`의 원본 실행에서 본 것을 모두 합친다.

**원본을 실행하지 않은 때.** 기록기가 `executed: false`를 돌려주면(7.1) `effects`는 `fail`이고 원본을 실행해야 하는 검사(`cases`, `determinism`, `coverage`, `replay`, `fresh`, `representation`)는 `not_run`이다. `record`는 `cases.jsonl`을 남기지 않으며 `gate`는 그것 없이 판정한다.

**안내.** 원본의 부작용에는 원본을 고치라고 하지 않는다. 그 줄은 원본의 것이라 port로 답할 수 없다. `effects`의 안내는 target을 빼고 다시 record하거나 앱 전체로 이식하라는 것이고, 막힌 target마다 까닭을 적는다. port를 고치는 법은 `source` 검사의 `module-state` finding만 말한다. 선언한 `int` 자리에 원본이 `int`의 하위 class(`IntEnum` 원소 등)를 돌려주면 그 이름을 말하며 적을 수 없다고 한다.

**`gate.json`이 남는 때.** `gate`는 다른 인자를 해석하기 전에, 자리 인자 가운데 `unit.json`이 있는 폴더의 이전 `gate.json`을 지운다. 그런 폴더가 없으면 아무것도 건드리지 않는다. 판정할 수 없으면 종료 2이고 `gate.json`을 남기지 않는다.

- `unit.json`이나 `cases.jsonl`이 없거나 형식에 맞지 않음(원본을 실행하지 않은 기록은 예외), `record`를 한 적이 없음.
- `package.json`(1.4)이나 `src/`가 없음, 타입이 `null`, `dependency`의 설치 버전이 다름.
- 원본을 실행기가 돌릴 수 없음. 도는 동안 단위의 파일이 바뀜.

port가 불려오지 않는 것(구문 오류, `src/port.ts` 없음)은 판정이다. `LoadError` 관측이 되어 `replay`가 `fail`이고 종료 1이다.

`gated/`에는 판정을 시작할 때 읽은 바이트를 쓴다. `record`와 `gate`는 강제 종료된 명령이 단위 폴더에 남긴 임시물(`.record.tmp-<pid>-*`, `gated.tmp-<pid>`, `*.old-<pid>`)을 그 pid가 돌고 있지 않을 때 치운다. `.old-`는 그 자리에 새 것이 없으면 남긴다(유일한 사본일 수 있다). OS 임시 폴더의 것은 치우지 않는다.

`--seed`를 주지 않으면 새 시드를 만들고 `gate.json`에 남긴다.

### 9.1 `source` 검사

**원리.** port는 고칠 수 있다. 그래서 원본보다 좁게 받는다. port는 선언한 의존성과 `src/` 안만 쓰고, 검사를 끄거나 답을 외우지 않는다.

`checkSource({ dir, profile, dependencies }): Finding[]`, `Finding = {rule, file, line, message}`, `profile = "unit" | "app-cli" | "app-http"`. `<dir>/src/**/*.ts`를 TypeScript AST로 본다. 위반은 파일·규칙·줄마다 한 번 낸다.

| `rule` | 거절하는 것 |
|---|---|
| `any` | `any` 타입 |
| `suppression` | `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, `oxlint-disable`, `biome-ignore` |
| `double-assertion` | `x as unknown as T`, `as never` |
| `stub` | "not implemented"류 오류만 던지는 본문, 빈 함수 본문, `TODO`·`FIXME` 주석 |
| `empty-catch` | 문장이 없는 `catch` |
| `recorded-table` | `unit`만. 입력(또는 그 직렬화)을 키로 결과를 고르는 표·`switch`에 `cases.jsonl`의 인자와 반환이 짝지어 8개 이상. 원본에도 있는 상수표는 허용(아래) |
| `forbidden-module` | 허용 목록 밖의 내장 모듈(`node:` 접두 무관, 하위 경로 포함). `import type`은 뺀다 |
| `forbidden-global` | 코드를 만들거나 바깥에 닿는 전역, 허용 밖의 `process`, 내장 객체의 변경 |
| `module-state` | `unit`만. export에서 닿는 코드가 모듈 상태를 바꾸거나, 바꾸지 않는다고 볼 수 없음 |
| `undeclared-dependency` | `dependency` 결정에 없는 패키지 |
| `outside-unit` | `src/` 밖의 상대 import, 절대 경로, URL, TypeScript가 아닌 파일 |

**원본에도 있는 상수표.** 원본 파일의 리터럴을 그 언어의 뜻으로 읽은 **값**과 견준다(`src/checks/literals.ts`. escape와 raw 문자열을 풀어 읽어, `\u03b1`로 적은 원본의 표를 port가 `α`로 적어도 같다). JavaScript(`.ts` 포함) 원본의 코드는 TypeScript parser의 token으로 읽는다. 정규식 리터럴 안의 따옴표·backtick·`/*`는 문자열이나 주석의 시작이 아니다(주석 안의 값은 지금처럼 든다). Python의 f-string은 `{…}` 안에 같은 따옴표를 다시 써도 한 문자열이다. 표의 항목이 원본에 키와 값의 순서로 이어져 적혀 있거나(위치가 키인 표는 값의 순서), 원본의 길이가 같은 두 목록 리터럴(list, tuple, 배열, slice)의 같은 자리에 표의 **모든** 쌍이 있으면(port가 `values`와 `symbols`를 쌍의 표로 합친 것. 쌍을 뒤집은 것 포함) 원본의 표다. 원본의 **문자열 리터럴 안**에 항목의 key와 값이 차례로, 사이에 글자·숫자가 아닌 것만 하나 이상 두고 적혀 있어도 원본의 표다(여러 줄의 데이터 블록, `"kr:82,us:1"`. 위치가 키인 표는 값 전체가 그 순서로 한 문자열에 있을 때). key와 값은 낱말의 일부가 아니어야 하고, 수는 더 긴 수의 일부(`1.5`의 `1`)나 부호를 뗀 것(`:-5`의 `5`)이 아니어야 한다. 항목마다 어느 문자열에 있어도 된다. 문자열의 속은 따로 보며 위의 값의 줄과 목록에는 섞지 않는다. 문자열 안의 차례는 값을 하나씩 이어 찾고 표 전체를 정규식 하나로 만들지 않으므로, 값이 수만 개인 표도 판정이 난다. 그보다 넓게 풀지 않는다.

`dependencies`는 `unit.json`의 `dependency` 결정 객체 `{kind,name,version,reason}[]`다(9.2도 같다).

**허용 모듈.** `unit`은 `assert`, `buffer`, `crypto`, `events`, `path`, `querystring`, `string_decoder`, `url`, `util`. `app-cli`는 여기에 `fs`, `os`, `readline`, `stream`, `timers`, `tty`, `zlib`, `app-http`는 다시 `http`, `https`, `net`. `process` 모듈은 `forbidden-global`로 본다.

**전역.** `eval`, `Function` 생성자, `fetch`, `WebSocket`, `EventSource`, `require`는 쓰지 않는다. `import()`는 `src/` 안의 상대 경로 리터럴만 된다. `globalThis`·`global`은 금지하지 않은 이름의 정적 멤버 접근으로만 쓴다. `constructor`·`__proto__`는 어떤 꼴로도 읽지 않는다. 내장 객체(그것을 담은 지역 이름 포함. 선언의 초깃값이든 뒤의 `=`·`??=`·`||=`·`&&=`든 담으면 그렇다)의 속성을 바꾸지 않는다(앱의 `process.exitCode`·`process.env` 쓰기는 된다). `undefined`, `NaN`, `Infinity`는 속성을 바꿀 수 있는 내장 객체가 아니어서, 그것으로 시작하는 지역 이름은 내장 객체를 담은 것이 아니다.

**`process`.** 정적 멤버 접근으로만 쓴다. `unit`은 `stdout.write`·`stderr.write`만이다. 앱은 `argv`, `env`, `exit`, `exitCode`, `stdin`, `stdout`, `stderr`, `cwd`, `on`, `once`, `off`, `platform`, `hrtime`, `nextTick`, `uptime`, `memoryUsage`다. `on` 계열은 결과를 쓰지 않는 호출문이고 listener는 화살표 함수다. `node:process`는 default와 허용한 이름의 named import만 된다.

**`module-state`.** 원본이 모듈 상태를 바꾸면 `effects`가 이미 거절하므로, 통과할 수 있는 port에는 바꿀 까닭이 없다. 그래서 원본이라면 실행 비교에 맡길 꼴도 port에서는 거절한다.

- 상수표는 리터럴로 적고 읽기만 한다.
- 계산으로 만든 표의 원소를 돌려주는 것, 모듈의 배열·객체를 도우미에 넘기는 것, 모듈에 둔 `TextEncoder` 같은 객체를 쓰는 것은 거절한다. 함수 안에서 만든다.
- finding에는 고치는 법을 적는다.
- 구문 오류가 있는 port에는 적용하지 않는다(`types`가 거절한다). 같은 줄의 내장 객체 변경은 `forbidden-global`로만 낸다.
- 이 규칙은 소스를 읽으므로 놓치는 꼴이 있다. 그런 상태는 port를 실행하는 검사의 비교(8.2)가 본다. 둘 다 놓치는 것은 8.4에 있다.

### 9.2 `types` 검사

`checkTypes({ dir, dependencies, replacesText? }): Diagnostic[]`, `Diagnostic = {file, line, message}`. 컴파일러 API를 엔진의 고정 옵션으로 쓴다: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noEmit`, `target: esnext`, `module: nodenext`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `types: ["node"]`(엔진의 `node_modules`). 검사 대상은 `src/**/*.ts`다. 또한 target마다 `port.ts`의 export가 선언에서 만든 함수 타입(`tsTypeOf`)에 대입 가능해야 한다. `optional` 매개변수의 타입은 `T | undefined`다. 
반환 타입은 `cases.jsonl`의 그 target 관측(시간 초과·`unsupported` 제외)이 정한다. 모두 `promise: true`면 `Promise<T>`, 있는 것과 없는 것이 섞였으면 `T | Promise<T>`, 하나도 없으면 `T`다. 그런 case가 없을 때만 원본을 본다: `async` 함수이거나 JSDoc 반환 타입이 `Promise<…>`면 `Promise<T>`, 아니면 `T`다. `T`인 target은 export의 반환 타입이 thenable이면 진단을 낸다(`void`나 빈 record처럼 대입만으로는 드러나지 않는 경우 포함).

**바꿀 글의 규칙.** `replace`·`replaceAll`은 문자열로 넘긴 바꿀 글의 `$&`, `$$` 같은 꼴을 글자 그대로 읽지 않는다. 그래서 실행 중에 만든 글을 바꿀 글로 넘기는 port는 거절한다(`src/checks/replacement.ts`. 진단은 그 호출의 줄에 내고 두 길을 말한다: 실행 중에 만든 글이면 함수를 넘긴다(`() => value`). `$1` 같은 묶음 참조를 뜻으로 코드에 적은 글이면 그 자리에 바로 쓰거나 적은 곳에 `as const`를 붙인다. 표·필드·매개변수로 옮겨 타입이 `string`이 된 글도 거절되며, 이때 함수를 넘기면 `$1`이 글자 그대로 남는다).

- 대상: 받는 쪽의 타입에 문자열이 들 수 있는(`string`, 그 갈래가 든 `union`, `any`) `replace`·`replaceAll` 호출. 점과 대괄호 이름, `?.` 모두.
- 거절: 둘째 인자의 타입에 문자열이 들 수 있고 문자열 리터럴(과 그 `union`)이 아닌 것. `any`도 거절한다. 앞의 두 인자 안에 펼침(`...`)이 있으면 거절한다.
- 통과: 함수, 문자열 리터럴 타입(`'$1'`처럼 쓴 사람이 아는 글).
- **예외.** 원본이 JavaScript이고 `source.files`에 위에 걸리는 호출이 있으면 그 단위에는 이 규칙을 쓰지 않는다. port가 원본과 같은 뜻으로 읽어야 하기 때문이다. 원본에도 같은 판별을 `allowJs`로 돌려 정한다(JavaScript에서는 매개변수가 `any`다). Python·Go에는 예외가 없다. 예외인지는 부르는 쪽이 `replacesText`로 넘긴다. 예외 단위에서 port의 실수는 6절의 입력이 맞혀야 한다. 예외를 쓴 `gate`와 `app gate`는 `types`의 `details`(곧 출력과 `gate.json`)에 규칙을 쓰지 않았다는 것, 원본의 그 호출이 있는 파일과 줄, 그 글을 port가 어떻게 읽는지는 입력으로만 확인했다는 것을 적는다. `outcome`은 그대로다.
- 이름으로 부르는 호출만 본다. `call`·`apply`·`bind`로 부르거나 메서드를 변수에 담아 부르는 것은 보지 않는다.

## 10. 연결 `enable`, `disable`

JavaScript(`.js`·`.mjs`·`.cjs`)와 Python(`.py`) 원본만 된다. 다른 언어와 확장자는 종료 2다. `enable` 조건: `gate.json`의 `passed`가 `true`, 단위의 `unit.json`·`package.json`·`src/`·`cases.jsonl`이 `gated/`와 같고, 원본(표식 블록 제외)이 `recorded/source/`와 같고, `--file`이 `source.files`에 있다. `--target`이 없으면 그 파일의 target 모두를, 있으면 그것만 연결한다(그 파일의 target이 아니면 거절). 하나라도 어긋나면 아무것도 쓰지 않고 종료 2이며 까닭을 stderr에 낸다.

**원본에 쓰기.** 사용자의 파일을 고치는 곳은 여기뿐이다. 1.3의 바꿔치기를 따르되 다음이 더해진다. 심볼릭 링크면 끝까지 푼 실제 파일의 폴더에 임시 파일을 만들어 그 파일을 바꾼다(링크는 그대로다). 임시 파일에 원본의 권한 비트(`mode & 07777`)와 소유자를 주고 `fsync`한 뒤 이름을 바꾸므로, 어느 때 끊겨도 원본은 옛 내용이거나 새 내용이다(끊긴 임시 파일 `<파일>.ts-repack-tmp-<pid>`은 남을 수 있다). 이름을 바꾸기 직전에 원본이 읽은 그대로인지 다시 본다. 하드 링크가 둘 이상인 파일과 소유자를 되돌릴 수 없는 파일은 거절한다. 한계: ACL과 확장 속성은 옮기지 않는다.

**자리.** 바꿔치기는 함수가 값을 얻는 자리에 둔다. 그 뒤에 도는 코드는 모두 port를 쓰고, 그 앞에 도는 코드는 그 이름을 쓸 수 없다. 그래서 최상위 코드가 target을 쓰는지는 가리지 않는다.

| 원본 | 자리 |
|---|---|
| Python의 최상위 `def f` | 그 `def`가 끝나는 줄 바로 뒤. 같은 이름의 `def`가 여럿이면 마지막 것 |
| JavaScript의 `function f` 선언(ESM, CommonJS, `export`, `export default function f`) | 파일의 첫 문장 앞. `#!` 줄과 지시문(`'use strict'`)의 뒤 |
| `let f = …`, `var f = …` | 그 문장 바로 뒤 |
| `export default function main() {}`, `module.exports = main` 뒤의 `main.f = (x) => …`(함수 식을 최상위에서 속성에 바로 대입한 것) | 그 문장 바로 뒤. `main.f = …wrap(main.f, port.f)`. 그 속성에 다시 대입하는 코드(`Object.assign(main, …)`, `main[k] = …` 포함)가 있으면 거절한다. 판별은 그 값을 `main`과 함께 비교한다 |
| `exports.f = function …`, `module.exports = function …`, `module.exports = { f() {…} }` | 그 문장 바로 뒤. 그 문장이 `exports`에 넣은 옛 함수를 새 것으로 바꾼다 |

자리는 늘 줄의 처음이다(BOM이 있으면 첫 줄은 BOM 뒤다). 한 파일에 블록이 여럿일 수 있고, 자리가 같은 target은 한 블록에 든다. 이미 블록이 있으면(어느 단위의 것이든) 거절한다. 블록만큼 뒤 줄의 번호가 밀린다(traceback, stack, debugger).

```text
<주석기호> >>> ts-repack <unit>
...
<주석기호> <<< ts-repack <unit>
```

블록 제외(`stripMarker(bytes)`)는 모든 블록에서 시작 줄부터 끝 줄의 줄바꿈까지를 지워 원래 바이트를 그대로 되돌린다. 줄바꿈 없이 끝난 파일의 마지막 줄 뒤에 넣을 때만 앞에 줄바꿈을 더하고 시작 줄에 `no-eol`을 덧붙여 함께 지운다. `record`·`gate`·`drift`는 블록을 뺀 원본을 본다. `disable`은 블록만 지워 `enable` 전의 바이트와 권한을 되돌린다. 지금의 파일이 `connected/<rel>`과 바이트로 같지 않거나(어디든 손으로 고친 것), 블록을 지운 것이 `recorded/source/<rel>`과 다르거나, 블록이 없으면 종료 2다. `enable`은 `connect.py`(Python)나 `connect.ts`(JavaScript), `connected/<rel>`, 원본의 순서로 쓴다. 다음 `enable`·`disable`은 쓰기 직전에 그 파일 옆의 `<파일>.ts-repack-tmp-<pid>` 가운데 그 PID의 프로세스가 없는 것을 치운다.

**거절하는 원본.** 원본은 실행하지 않고 소스를 읽어 가린다.

- 다시 대입할 수 없는 선언(`const`), 이름 없는 `export default`, 다른 파일에서 다시 내보낸 것.
- JavaScript: 함수를 객체 안에 바로 적었는데 그 문장이 `exports`에 넣는 문장이 아닌 것(`const api = { f() {} }; module.exports = api`, `Object.freeze({ f: () => … })`). 블록이 그 객체의 member를 바꿀 수 없다. 함수 선언을 객체에 이름으로 넣은 것은 그 선언에 대입하므로 된다.
- target의 이름에 다른 값을 넣는 코드가 그 파일에 있는 것(`f = lru_cache(f)`, 함수 안의 `global f`와 `f = …`, 다른 `import`·`class`·`del`). `gate`가 견준 것은 마지막 값인데 연결은 `def`의 값을 바꾸므로 뜻이 달라진다. 거절의 글은 그 줄을 가리킨다. 같은 이름의 앞선 `def`(`typing.overload`)는 된다. `exports.f`로 내보낸 것은 그 문장 뒤(또는 함수 안)에서 `exports.f`·`module.exports`에 대입하는 코드가 같다.
- JavaScript: 한 문장 안의 뒤쪽이 target을 부를 수 있는 것(`let f = …, t = f(1)`), 자리가 될 줄의 처음이 없는 것(같은 줄에 다음 문장이 이어진다. 뒤에 주석만 있는 줄은 되고, 주석 사이나 여러 줄 주석의 끝에 이어지는 문장은 문장이다).
- Python: 파일의 최상위에 바로 있지 않은 `def`(`if`·`try` 안), decorator가 붙은 `def`, 서명이 선언의 매개변수와 다른 것.
- 원본 파일(`source.files` 전부)의 예외 class에 decorator·`__init__`·`__new__`가 있는 것(속성을 되살릴 수 없다)과 아래의 「예외의 class」.
- 원본의 매개변수에 기본값이 있는데 선언에 `optional`이 없는 target(2.2).
- 원본에 `__tsrepack`(JavaScript)이나 `_ts_repack`(Python)이 이미 있는 것.
- target이 읽는 모듈 변수를 target 밖의 코드가 바꿀 수 있는 것(아래 「밖에서 바뀌는 상태」).

**밖에서 바뀌는 상태.** port는 원본의 모듈 변수를 상수로 옮겨 자기 것을 쥔다. `setRate(3)`, `configure()`처럼 원본의 다른 함수가 그 변수를 바꾸면 연결한 port는 옛 값을 계속 쓰고, target만 돌리는 `gate`는 보지 못한다. 그래서 글을 읽어 **값이 어디로 가는지** 따라간다(`sharedState`, `src/lang/index.ts`. `src/lang/python/shared.py`, `src/lang/javascript/shared.ts`). target의 순수성 판정(8.1)과는 다른 규칙이며 판정과 비교를 바꾸지 않는다. 8.1은 target이 값을 읽기만 하는지를 묻고, 여기서는 원본의 객체가 바뀌는지를 묻는다.

- **읽는 변수.** target마다 판별(8.1)이 닿는 모듈 수준의 선언이다.
- **바꾸는 코드.** `source.files`의 모든 함수(가장 바깥 것. method와 최상위의 `lambda`·arrow 포함)와 그것이 부르거나 이름으로 가리키는 원본의 함수다. target 자신은 뺀다. 최상위 코드는 함수가 아니므로 불러올 때 한 번 채우는 표는 바꾸는 것이 아니다. 불러올 때만 도는 함수와 target이 부르는 함수는, 밖에서 이름으로 부를 수 없으면(JavaScript는 내보내지 않은 것, Python은 `_`로 시작하는 이름과 `lambda`) 뺀다.
- **따라가는 길.** 값이 옮겨 가는 곳을 모두 따라간다. 지역 이름, 반복 변수, comprehension, 풀기, 새 컨테이너의 원소, 최상위에서 다른 이름에 이은 것(`SAME = RULES`, `FIRST = RULES["a"]`), 속성과 객체의 칸(`self.rules = rules`, `{ rules: RULES }`. 속성은 이름으로 잇는다. `#rates` 같은 private field·method와 `self.__rules`도 속성이다), 원본 함수의 매개변수(기본값 포함)와 반환값, 함수 값(콜백, 표에 담긴 함수), 이름이 같은 원본의 method다. `reduce`·`functools.reduce`의 누산기는 초깃값이 있으면 초깃값과 콜백의 반환값이고, 없으면 첫 원소(와 반환값)다. 지역 그릇의 부분에 담는 것(`out[k].push(r)`, `(out[k] ??= []).push(r)`, `m.get(k).push(r)`, `out.setdefault(k, []).append(r)`)은 그릇의 뿌리 이름에 그 원소가 담긴 것이다. 말하지 않고, 그 그릇을 거쳐 원소를 고치면 바꾸는 것이다. 지역 이름은 쓰는 자리에 **반드시** 먼저 닿는 대입(`row = …`. 같은 블록이나 바깥 블록에서 앞에 있고 사이에 갈래가 없는 가장 가까운 것. Python의 `for name in …`의 본문에서는 그 `name`)이 있으면 그 값과 그 이름의 그릇에 더 담은 것만 본다(`row = ROWS[0]; row = dict(row); row["v"] = 0`은 복사본을 고친다). Python의 `+=`·`|=` 같은 것은 새 대입이 아니고 이름이 쥔 객체에 더 담는 것이다. **매개변수는 함수의 첫머리에서 부르는 쪽의 값을 받는 대입 하나다.** 그 뒤의 대입은 지역 이름과 똑같이 본다(`def f(row): row = dict(row); row["v"] = 0`은 복사본을 고친다). 갈래 안의 대입, 반복이 되돌아오는 대입, 닫힌 함수가 하는 대입은 모두 합친다. Python의 comprehension이 도는 이름은 자기 scope의 이름이다. 컨테이너를 새로 만드는 것(`dict(RULES)`, `{ ...RULES }`)은 바깥 객체만 새것이고 안의 객체는 같은 객체다. 값이 바뀔 수 없으면(수, 문자열, 그것만 담은 `tuple`·얼린 객체) 따라가지 않는다.

찾은 것은 셋으로 가른다. **바꾸는 것이 보일 때만 거절하고, 모르는 것은 말한다.**

1. **바꾼다 → 거절.** 그 변수에 다시 넣는 것, 그 객체(또는 그 안의 객체)의 item·속성에 넣거나 지우는 것, 바꾸는 method(`append`, `update`, `push`, `set` 등)를 부르는 것이다. 글자로 부른 것(`RATES["unshift"](r)`, `getattr(RATES, "append")(r)`)도 같다. `<target>: <변수> can be changed by code outside the target (<파일>:<줄>)`이며 줄은 실제로 바꾸는 줄이다. **바꾼다고 알려진 표준 함수**의 바뀌는 자리에 넘기는 것도 거절한다(`<target>: <변수> is passed to <X>, which may change it (<파일>:<줄>)`). JavaScript는 `Object.assign`·`defineProperty`·`defineProperties`·`setPrototypeOf`의 첫 인자, `Reflect.set`·`deleteProperty`·`defineProperty`·`setPrototypeOf`의 첫 인자, `Atomics`의 쓰기, `crypto.getRandomValues`·`randomFillSync`, `Array`·`Set`·`Map`·`Date` 등의 `prototype.<바꾸는 method>.call`·`apply`(`Reflect.apply` 포함)다. Python은 `heapq.heappush`·`heappop`·`heapify`·`heapreplace`·`heappushpop`, `bisect.insort*`, `random.shuffle`, `operator.setitem`·`delitem`·`i*`, class를 거친 변경 method(`dict.update(표, …)`, `list.append(표, …)`), `struct.pack_into`, `setattr`·`delattr`다. `random.Random`·`random.SystemRandom`의 객체의 `shuffle`은 `random.shuffle`이다. **다른 이름으로 불러도 같다**: 한 번만 대입되고 매개변수가 아닌 이름(모듈·지역 이름, JavaScript의 `const { assign } = Object`)이 여기의 함수나 읽기만 한다고 알려진 함수를 가리키면 그 함수로 본다. 두 곳 이상에서 받거나 `global`·속성의 대입(`module.name = …`)으로 다시 넣는 이름, `for`·`with`·`except`가 묶는 이름은 모르는 함수다. **매개변수(`*args`·`**kwargs`와 구조 분해 포함)의 기본값은 가질 수 있는 값 하나일 뿐이다.** 매개변수를 부르면 부르는 쪽이 넘기는 함수를 모두 따라가고 모르는 것에 넘기는 것으로 말한다(기본값이 바꾸는 함수여도 알림이다). 그 함수를 콜백으로 넘겨 원소에 부르는 것(`map(random.shuffle, …)`)도 같고, 그 함수가 첫 인자에 넣는 다른 인자는 첫 인자의 원소로 이어 따라간다. 원본의 함수를 `call`·`apply`·`bind`·`functools.partial`로 부르면 그 함수의 매개변수로 따라간다. 그 밖에 method를 꺼내 두는 것(`hands out .push`), 객체에 읽는다고 알려지지 않은 method를 부르는 것, 넣을 수 있는 `defaultdict`·모르는 값을 index로 읽는 것도 거절한다.
2. **모른다 → 알리기만.** `source.files`에 없고 읽기만 한다고 알려지지 않은 함수·method·class(모르는 package, 매개변수로 받은 함수)에 넘기는 것, 그 객체의 method를 글로 알 수 없는 이름으로 부르는 것(`table[m](x)`, `is called through [m]`)이다. `<target>: <변수> is passed to <X> (<파일>:<줄>), which may change it; the port keeps its own value`로 변수와 자리와 받는 것을 말한다. 읽기만 하는 표준 함수·method의 목록은 두 언어의 `shared` 파일에 있고 말하지 않는다. 넘긴 함수를 그 목록의 함수가 콜백으로 부르면(`map`, `forEach`, `key=`) 콜백을 위의 규칙으로 따라간다.
3. **나간다 → 알리기만.** 밖에서 이름으로 부를 수 있는 함수가 돌려주는 것, 속성·객체·모듈의 컨테이너에 담는 것, export하는 것이다. `<target>: <변수> <is returned by f | is kept in .x | is exported> (<파일>:<줄>)`. 원본 밖의 코드가 거기서 바꾸는 것은 글로 알 수 없으므로 거절하지 않는다. 목록의 파일에 그 값을 바꾸는 자리가 있으면 1이다.

- **알림.** `record`는 출력에, `gate`는 `effects`의 `details`에 위 셋을 적는다. 판정은 바꾸지 않는다. `enable`은 고른 target에 1이 있으면 거절하고, 2·3은 연결하면서 말한다. 변수 하나에 2와 3이 함께 있으면 2를 말한다.
- **불러올 때.** 불러올 때 채우는 값의 판별(8.1)은 모르는 함수에 넘기는 것도 채우는 자리로 보고, 아래의 좁히기를 쓰지 않는다.
- **Go.** 연결이 없어 알림뿐이며 1만 가른다. 패키지 변수와, 그것을 지역 이름·반복 변수·`source.files`의 함수의 매개변수와 반환값·필드로 따라간 값을 바꾸는 자리를 말한다. 목록에 없는 함수에 넘겨 바뀔 수 있는 자리는 `is passed to …`로 함께 말한다. 돌려주기·담기는 말하지 않는다. `init`과 `init`만 부르는 내보내지 않은 함수·method는 뺀다. method 호출(`t.Set(v)`, `(*T).Set(t, v)`, embedding으로 올라온 것 포함)은 receiver를 그 method의 receiver 매개변수로 따라가고, 원본의 interface method를 거친 호출은 그것을 구현하는 이름이 같은 원본의 method를 모두 따라간다. 그래서 method가 pointer나 map·slice를 거쳐 쓰면 그 줄을 말하고, 읽기만 하는 method와 복사본만 고치는 값 receiver는 말하지 않는다. 본문이 없는 표준 타입의 method를 부르는 것은 `is used through the method …, which may change it`로 말한다. 다만 읽기 전용 표준 타입(`regexp.Regexp`(`Longest` 밖), `strings.Replacer`, `time.Location`), `time.Time`의 값 receiver method, `sync.Mutex`·`RWMutex`·`Once`·`WaitGroup`은 말하지 않는다.
- **원본 밖의 코드.** `m.RATE = 3`, `m.config.rate = 3`처럼 `source.files` 밖에서 바꾸는 것은 글로 알 수 없다. `enable`은 성공할 때 port가 값을 굳힌 변수의 이름을 한 줄로 말한다(`the port keeps its own …: a change that other code makes does not reach it`). JavaScript의 함수 선언, 원시값인 `const`, 원시값만 담아 얼린(`Object.freeze`) 객체의 `const`는 뺀다. Python은 target이 읽는 모듈 변수 모두다.

**예외의 class.** `gate`는 예외를 이름으로 견준다. 연결한 뒤 호출자가 `except`·`instanceof`로 잡는 것, `type(e) is X`·`e.constructor === X`, 메시지가 원본과 같으려면 이름이 아니라 class를 알아야 한다. `enable`은 **기록된 관측의 `error.class`**(4절)를 port의 오류 이름(`kind`)마다 모아 그 class를 돌려준다. 다음은 그 이름을 말하고 거절한다.

- `kind`가 있는 기록에 `class`가 없다(이전 엔진의 기록). `record`와 `gate`를 다시 하라고 말한다.
- 한 이름이 서로 다른 class 둘이었다(그 파일의 target 전부에서).
- class가 `hidden`이거나 `lossy`다. 원본 파일의 연결 자리에서 가리킬 수 없다.
- `kind`가 있는 기록에 `own`(JavaScript)이나 `class.lost`(Python)가 없다(이전 엔진의 기록). `record`와 `gate`를 다시 하라고 말한다.
- 그 파일의 target에 기록한 오류에 `opaque`인 속성이나 `lost`의 이름이 있다(4절의 「오류의 속성」). 그 이름을 말한다.

gate의 `coverage`는 던지는 줄을 모두 요구하므로 기록에 없는 던지기는 `coverage-exclude`로 뺀 줄뿐이다(한 줄 안의 두 갈래 가운데 기록되지 않은 쪽이 같은 이름의 다른 class를 던지는 것은 가리지 않는다). **뺀 줄과 기록에 없는 이름은 원본을 실행하지 않고 글로 본다.**

- Python: 이름은 그 파일의 target에 기록된 `kind`와 `source.files`의 `raise`가 던지는 class의 이름이다. 글로 보는 `raise`는 기록된 이름에는 뺀 줄의 것만, 기록에 없는 이름에는 모두다. `raise`가 적힌 자리에서 그 이름이 뜻하는 class를 찾는다. 함수 안의 이름, 모듈의 이름, 내장의 순서이며 `import`, `from … import`(`as` 포함), `X = 점.이름`의 대입을 따라간다. `source.files`의 파일이면 그 파일의 이름을 다시 따라가고, 표준 라이브러리면 그 모듈을 불러 class의 `__name__`을 이름으로 쓴다(`socket.timeout`은 `TimeoutError`). `from … import *`가 있는 파일에서 따로 묶이지 않은 이름은 내장으로 보지 않는다(class를 알 수 없다). `except … as e`의 `raise e`와 맨 `raise`는 새 class가 아니다. 기록에 없는 이름이 어느 `raise`에서도 정해지지 않으면 넓게 찾는다: ① `source.files`의 최상위 class ② 내장 예외 ③ `from X import K [as A]` ④ `import X` 뒤의 `X.K`(점이 여럿인 것도) ⑤ `source.files`가 import한 표준 라이브러리 모듈의 그 이름의 예외다. class를 자리에서 알 수 없는 `raise`가 있으면(기록된 이름은 그런 `raise`가 뺀 줄에 있을 때) 넓게도 찾아 함께 센다. ⑤와 표준 라이브러리를 가리키는 ③④에서만 그 모듈을 불러 본다. 글로 본 class가 기록한 class와 다르면 두 class다.
- 정한 곳(모듈과 이름)을 `connect.py`에 적고 던질 때 그 모듈에서 꺼낸다. 상대 import는 원본 모듈의 `__package__`로 푼다. 기록되지 않은 이름이 실행 중에 나오면 내장 예외에서 찾고, 없으면 그 이름을 적은 `RuntimeError`다.
- JavaScript: 내장은 그 이름의 전역 class, 원본 파일의 선언은 `file`과 `end`가 가리키는 class, 그 밖은 원본 파일이 package에서 import한 것 가운데 그 이름이 하나뿐인 것이다(package의 class는 이름으로만 맞춘다). 바꿔치기한 함수는 port의 오류(거절된 promise 포함)를 받아 그 class의 prototype을 주고 다시 던진다. `name`·`message`·`stack`은 그대로다. 다음은 거절한다. 그 class가 원본 파일의 최상위에서 닿지 않는다. 원본 파일에 적힌 것이 class가 아니다(옛 함수 생성자). 원본 파일의 class의 생성자(와 `source.files`에 있는 부모)가 `super(…)`, `this.name = …`, 속성을 남기지 않는 두 호출(`Error.captureStackTrace(this, …)`와 `Object.setPrototypeOf(this, X.prototype)`) 말고 다른 일을 하거나 `name` 말고 다른 field가 있다. 앞의 호출은 `if (Error.captureStackTrace)`(또는 `typeof … === 'function'`)로 `else` 없이 감싸도 된다(거짓 쪽 분기는 `coverage-exclude`로 뺀다). 뒤의 호출의 `X`는 `new.target`이거나 던지는 class 자신이어야 한다(부모가 자기 prototype을 넣는 것은 더 아래의 생성자가 다시 넣을 때만). 내장 가운데 prototype을 바꿔서는 흉내 낼 수 없는 것(`DOMException`)은 거절한다. 뺀 줄의 `throw new X(…)`에서 `X`가 자기 이름을 `name`에 넣지 않으면 거절하고, 넣는데 기록한 그 이름의 class와 다르면 두 class다.

**JavaScript.** `enable`이 엔진의 `src/connect/wrap.ts` 내용을 `<unit>/connect.ts`로 쓰고(첫 줄에 `enable`이 썼다고 적는다), 블록이 port(`src/port.ts`)와 그것을 상대 경로로 import한다(ESM은 `import * as`, CommonJS는 `require` 한 번, 첫 블록에). 연결한 파일은 단위 폴더만 있으면 돌고 스킬 폴더를 읽지 않는다. 지역 이름이 있는 target은 `f = …wrap(f, port.f)`이고 `export { f as g }`의 target `g`는 선언 `f`에 대입한다. 감싼 함수는 port가 던진 오류의 prototype을 기록한 class의 것으로 바꾼다. 던진 것이 이미 그 class의 객체(`e.constructor`가 그 class이고 `instanceof`)면 바꾸지 않는다. `exports`에 바로 넣은 것은 `…swap(module, 이름, port.f)`가 `module.exports`와 그 자신의 속성 가운데 옛 함수를 든 것을 새 것으로 바꾼다(바꿀 수 없으면 적재가 예외로 끝난다). port 함수의 `name`·`length`가 원본과 같고 옮길 속성과 오류 class가 없으며 원본이 `async` 함수면 port도 그러하면 port 함수를 그대로 쓰고, 아니면 감싼 함수를 쓴다. 원본이 `async` 함수면 감싼 함수도 `async` 함수다(`constructor.name`이 `AsyncFunction`). 원본과 단위 폴더의 서로의 위치가 바뀌면 `disable`하고 다시 `enable`한다. 한계: 이 파일보다 먼저 도는 다른 파일이 순환 import로 선언을 부르면 원본이 돈다. `source.files` 밖의 package에서 import한 오류 class는 생성자를 읽지 않으므로 거기서 더한 속성은 없다.

**두 언어의 한계.** `globals()["f"] = …`, `setattr(module, "f", …)`, `eval`처럼 글로 이름을 바꾸는 코드는 가리지 않는다. `source.files` 밖의 코드가 바꾸는 모듈 변수는 port에 닿지 않는다(「밖에서 바뀌는 상태」). `this`로 받아 고치는 원본의 함수를 `call`·`apply`·`bind`로 모듈의 객체에 적용하는 것(`setRate.call(CONFIG, r)`)은 거절하지 않고 `is passed to setRate.call`로 말하고 연결한다. `Map`·그릇에서 꺼냈거나 거기에 담은 배열에 원소를 담고(`let g = m.get(k); g.push(row)`, `bucket = out[k] = []`) 나중에 그 `Map`·그릇을 거쳐 원소를 고치는 것은 이어지지 않아 `is passed to g.push`로만 말하고 연결한다. 다만 Python에서 그 이름이 새 그릇만 받았으면(`bucket = out[k] = []` 하나뿐) 말하지도 않는다. 객체의 속성에 둔 `random.Random`(`self.rng.shuffle(CARDS)`)은 알아보지 못해 `is passed to self.rng.shuffle`로 말하고 연결한다. 오류의 원인의 사슬(`cause`, `__cause__`·`__context__`)은 옮기지 않는다.

**Python.** `<unit>/connect.py`를 만들고 블록이 그것을 파일 경로(절대 경로)로 불러 `f = connect.wrap("f", f)`를 한다. 호출자의 작업 폴더와 `sys.path`에 기대지 않는다. 단위 폴더나 엔진을 옮기면 `disable`하고 다시 `enable`한다. 선언은 `enable` 때의 것이 `connect.py`에 들어가고 port의 소스는 node가 뜰 때 읽는다.

- node: `node <권한 인자> <skill-dir>/src/connect/serve.ts <unit-dir> <응답 fd>`를 첫 호출 때 띄워 상주시킨다. 프로세스는 하나다. port 실행기(7.3)와 같은 권한 인자, `process`·`module.register`·`module.registerHooks` 차단, 내장 객체 확인으로 port를 부르되 모듈 상태 감시(`watch`)는 주지 않는다(`gate`가 확인했고 호출마다 비용이 든다). 요청(`load`, `call`)은 stdin, 응답(`ready`, `result`, `error`, `ended`)은 `<응답 fd>`에 LF로만 나누는 줄 단위 JSON이다. node의 stdout·stderr는 임시 파일로 받아 node가 죽었을 때의 까닭에 쓴다. 시간과 메모리의 한도는 걸지 않는다(원본 함수에도 없다).
- 끝: 호출자가 어떻게 끝나도(정상, `SIGKILL`, port가 도는 중) node는 남지 않는다. stdin의 EOF와, 호출자만 쓰는 쪽을 쥔 생명선 pipe(닫히면 커널이 node에 `SIGKILL`을 보낸다)를 쓴다. `atexit`에서 불러도 된다.
- 스레드: 한 호출의 주고받기를 잠금으로 묶는다. 주고받는 중에 같은 스레드가 다시 부르면(signal handler) `RuntimeError`다. 호출마다 번호를 맞추며, 예외(Ctrl-C 포함)로 끊기면 그 node를 버리고 다음 호출이 새로 띄운다.
- node가 호출 중에 죽으면 그 호출은 까닭을 말하는 `RuntimeError`이고 다음 호출은 새 node를 띄운다. node는 자기 process group에 있어 터미널의 Ctrl-C는 호출자만 받는다.
- `fork`: PID가 달라진 자식은 물려받은 pipe를 쓰지 않고 자기 node를 띄운다. `os.register_at_fork`로 잠금도 새로 만든다.
- 겉모습: `functools.wraps`를 쓴다. `__name__`·`__module__`·`__qualname__`·`__doc__`·`inspect.signature`가 원본과 같고 `pickle`이 된다.
- 인자: 원본의 `inspect.signature`로 호출자의 위치·이름 인자를 매개변수 자리에 놓고, 넘기지 않은 `optional` 자리는 `$omitted`로 보낸다. 서명에 맞지 않으면 `TypeError`다. 선언한 타입에 없는 값(`None`, 다른 타입, 범위 밖)은 port에 보내지 않고 매개변수 이름과 선언을 적은 `TypeError`를 던진다. 한 변경 가능한 객체가 인자의 두 곳에 있어도(`f(a, a)`, `[a, a]`) port에는 다른 객체가 되므로 `TypeError`다. 어느 경우에도 원본 함수를 대신 부르지 않는다.
- 표준 흐름이 닫힌 호출자에게도 새 pipe가 fd 0~2를 받지 않게 한다.
- 객체: 호출 전에 인자의 객체를 경로별로 쥔다. 뒤 상태는 `argsAfter`(없으면 호출 전 `args`)와 반환값이다. 뒤 경로의 객체는 `identity`에 있으면 앞 경로의 객체(`null`이면 새 객체), 없으면 인자에서는 같은 경로의 객체, 반환값에서는 새 객체다. 쥔 객체는 버리지 않고 제자리에서 고친 뒤(`list[:]`, `dict`·`set`의 `clear`·`update`, `bytearray[:]`) 뒤 경로에 다시 잇는다. 위치만 보고 덮어쓰면 정렬처럼 객체를 옮기는 함수에서 틀린다. 값이 같은 바꿀 수 없는 값은 원래 것을 둔다(`True`와 `1`은 다르다. 선언에 `int`가 있는 자리에서는 `1`과 `1.0`도 다르다). `ordered: false`인 `dict`는 호출자의 키 순서를 지키고 새 키만 뒤에 더한다. 내용도 자리도 그대로인 인자는 건드리지 않는다. 반환값은 선언을 따라 원본 타입으로 되돌린다.
- 출력: port의 stdout·stderr를 호출 뒤에 `sys.stdout`·`sys.stderr`에 다시 쓴다(두 흐름 사이의 순서는 남지 않는다).
- 오류: 위 「예외의 class」로 정한 곳에서 class를 꺼낸다. 던지는 객체는 `type(e)`가 그 class이고 `str(e)`가 `message`여야 한다. ① `cls(message)` ② `message`를 리터럴로 읽은 값(`ast.literal_eval`)으로 만든 것(`KeyError`) ③ `cls.__new__(cls)`에 `args = (message,)`를 넣은 것(`__init__`이 인자를 더 받는 class. 속성이 사라지면 4절의 `lost`로 거절한다) 가운데 처음으로 둘 다 맞는 것이다. 셋 다 아니면 하위 class로 흉내 내지 않고 class와 메시지를 적은 `RuntimeError`다. 기록기가 `lossy`를 정할 때도 같은 함수를 쓴다(원본 파일의 class가 `__init__`·`__new__`를 가지면 만들어 보지 않는다. 그런 class는 `enable`이 거절한다).
- 한계: `os.wait()`를 자식이 없을 때까지 도는 프로그램은 상주하는 node를 기다린다. 첫 호출이 인터프리터의 종료 중(`__del__`)이면 실패한다. 던진 예외의 `args`와 traceback은 원본과 다르다. 호출자가 `float` 자리에 `int`를 넘기면 port는 실수로 받으므로 결과가 원본과 다를 수 있고, `float` 자리의 정수 값 반환은 `float`가 된다. 객체 동일성의 한계는 4절과 같다. `twice.__code__`처럼 함수 속을 들여다보는 호출자는 wrapper를 본다.

## 11. 앱

### 11.1 `app.json`

```json
{
  "schema": 1,
  "app": "wc",
  "kind": "cli",
  "source": { "root": "../..", "files": ["wc.pl"], "command": ["perl", "{root}/wc.pl"] },
  "port": { "entry": "src/main.ts" },
  "obligations": [{ "id": "flag-l", "kind": "flag", "name": "-l" }],
  "decisions": []
}
```

`kind`는 `"cli" \| "http"`. `obligations[].kind`는 `"command" \| "flag" \| "route"`. `{root}`는 `source.root`의 절대 경로로 바뀐다. 원본 명령은 언어를 가리지 않는다. port는 항상 `node --permission <entry> <argv>`로 실행하며 읽기는 앱 폴더의 `src/`·`package.json`·`node_modules/`와 case의 임시 작업 폴더, 쓰기는 그 작업 폴더만 허용한다. 원본 폴더와 자식 프로세스에는 닿지 못한다. Node 25부터는 권한 모델이 네트워크도 막으므로 HTTP 앱의 port에만 `--allow-net`을 준다. 이 옵션이 없는 Node(24)에는 주지 않으며, `process.allowedNodeEnvironmentFlags.has('--allow-net')`로 가린다. CLI 앱과 단위의 port에는 어느 버전에서도 주지 않는다. 원본과 port의 프로세스에는 `prlimit --data`로 메모리 한도를 건다. port의 한도는 7.5의 1024 MiB이고, 앱 **원본**의 한도는 4096 MiB다(원본의 언어가 자유롭고, JVM은 처음 heap을 컴퓨터 메모리의 1/64로 잡아 1024 MiB에서는 뜨지 못한다). 더 큰 컴퓨터에서 4096 MiB로도 JVM이 뜨지 못하면 `source.command`에 `-Xmx`를 적는다(예: `["java", "-Xmx1g", "-jar", "{root}/app.jar"]`). 앱의 입력은 모두 사용자가 준 것이므로 원본이 자원 실패(시간 초과, 신호에 의한 종료, 메모리 부족)하면 `app record`가 그 case를 보이고 종료 1이다.

`decisions`에는 `mask`(3.2의 앱 꼴. `target`은 case id나 `"*"`)와 `dependency`만 적는다. `port.entry`는 `src/` 아래의 `.ts` 파일이고 `source.files`는 1개 이상이다.

**원본은 격리되지 않는다.** 원본은 `source.command`를 그대로 돌리는 사용자의 프로그램이다. 새 작업 폴더와 환경 변수, 메모리·시간 한도 말고는 막는 것이 없다. case는 원본을 실제로 실행하므로 그 입력이 하는 일(파일 삭제, 네트워크 요청 등)이 실제로 일어난다. `app gate`도 기록한 case를 다시 실행한다. 엔진이 스스로 만드는 실행은 `fresh`의 변형뿐이며(11.3) 사용자가 주지 않은 명령은 만들지 않는다. 원본에 표식 블록(10절)이 있으면 블록을 뺀 사본을 `{root}`로 쓴다.

**port의 실행.** port는 `node --permission --disallow-code-generation-from-strings --import <src/worker/app-preload.ts> <entry> <argv>`다. 먼저 불러오는 모듈은 단위 port와 같은 차단(7.3의 `process.getBuiltinModule`·`binding`·`kill`·`dlopen`·`mainModule` 등과 `module.register`·`registerHooks`)을 건다. 모듈 상태 비교는 하지 않는다(앱은 프로세스마다 상태를 갖는다). case의 `env`에 있는 `NODE_OPTIONS`는 port에 넘기지 않는다. 원본과 port는 `setpriv --pdeathsig KILL`로 띄우고 각자 프로세스 묶음을 이끌며, 실행이 끝나면 묶음째 죽인다. 묶음을 벗어난 자식과, 엔진이 강제로 죽었을 때 원본이 띄운 자식은 남을 수 있다.

**비교할 것이 없는 실행.** 시간 초과(CLI의 실행 하나와 HTTP의 요청 하나는 `TIMEOUT_MS`, 서버가 접속을 받기까지 10초), 신호에 의한 죽음, 듣기 전에 끝난 서버, 답이 없는 요청, 출력·응답·작업 폴더의 파일이 64 MiB를 넘음, 작업 폴더에 남은 링크나 특수 파일, 이름이 UTF-8이 아닌 파일이나 폴더(`files`의 글로 적을 수 없다)다. 요청 하나의 한도는 응답이 어떻게 오든 듣는다. 끝나지 않는 본문, 조금씩 끝없이 오는 본문, 연결을 다른 규약으로 바꾸는 응답(`101`, `CONNECT`의 답)은 답이 없는 요청이며 마지막 것은 한도를 기다리지 않는다. 0이 아닌 종료 코드는 결과다. 메모리 부족은 신호로 죽을 때만 가려진다. 원본이 예외를 잡아 종료 코드로 끝내면 그것이 결과다. 이런 실행은 7.5처럼 되풀이를 센다(앱 하나가 target 하나다): port는 3번, 원본은 3번 이상이면서 절반을 넘으면 남은 입력을 돌리지 않고, 검사는 `fail`이며 돌리지 않은 수를 말한다.

### 11.2 `cases.jsonl`(앱)

CLI:

```json
{"id":"c1","covers":["flag-l"],"argv":["-l","in.txt"],"stdin":"","env":{},"files":{"in.txt":"YQo="},"expect":{"exit":0,"stdout":"MSBpbi50eHQK","stderr":"","files":{"in.txt":"YQo="}}}
```

HTTP:

```json
{"id":"h1","covers":["get-items"],"env":{"MODE":"x"},"requests":[{"method":"GET","path":"/items","headers":{},"body":""}],"expect":{"responses":[{"status":200,"headers":{"content-type":"application/json"},"body":"W10="}]}}
```

바이트 필드(`stdin`, `stdout`, `stderr`, `body`, `files` 값)는 base64다. `expect`는 `app record`가 채우며 입력할 때는 없다. 각 case는 새 임시 작업 폴더를 cwd로 하고 `files`를 먼저 만든 뒤, 실행 뒤 폴더의 모든 파일을 `expect.files`에 담는다(빈 폴더는 비교하지 않는다). 프로그램이 읽기 전용이나 읽지 못하게 남긴 파일·폴더는 엔진이 소유자 권한을 되돌려 읽는다(권한은 비교하지 않는다). 임시 작업 폴더는 실행이 어떻게 끝나도 같은 방법으로 되돌린 뒤 지운다. 환경 변수는 `PATH`, `HOME`(작업 폴더), `LANG=C.UTF-8`에 `env`를 더한 것만 준다. HTTP case의 `env`는 없어도 되며 서버를 띄울 때 준다(`PORT`는 엔진의 값이 이긴다). HTTP는 case마다 서버를 새로 띄우고 `PORT` 환경 변수의 포트에 접속될 때까지(10초) 기다린 뒤 `requests`를 순서대로 보낸다. 접속은 `127.0.0.1`이고 `Host`를 적지 않은 요청에는 `localhost`를 보낸다. 같은 이름의 응답 헤더는 줄바꿈으로 이어 적는다. 응답 헤더는 이름을 소문자로 적고 `date`, `connection`, `keep-alive`를 뺀다. 나머지는 정확히 같아야 한다.

### 11.3 앱 검사

| `name` | `pass` 조건 |
|---|---|
| `obligations` | 의무가 1개 이상이고 모든 의무를 `covers`하는 case가 있으며 `covers`의 id가 모두 의무에 있다 |
| `cases` | case가 형식에 맞고 `expect`가 있으며 원본을 다시 실행한 결과가 같다 |
| `drift` | `source.files`가 `recorded/source/`와 같다 |
| `determinism` | 원본 2번의 결과가 같다(두 번째는 case 순서를 뒤집음) |
| `replay` | 모든 case에서 port의 결과가 `expect`와 같다 |
| `fresh` | 기록에 없는 변형 입력 가운데 원본이 받아들인 것에서 원본과 port가 같고 견준 것이 1개 이상이다. 견준 것이 없으면 `warning`, `replay`가 통과하지 않으면 `not_run` |
| `source` | 9.1(`app-cli`, `app-http`) |
| `types` | 9.2 |

모두 필수다. 앱 `gate.json`의 `seed`는 `0`이다. 하나가 실패해도 `fresh`를 뺀 검사는 모두 돈다.

`cases`, `determinism`, `replay`, `fresh`의 비교에는 `mask`를 같게 적용한다. 두 실행이 다른 case는 `determinism`만 `fail`이다. `source`의 원본 쪽 예외(9.2의 바꿀 글)는 원본의 언어가 자유로우므로 `source.files`의 JavaScript 파일(`.js`, `.mjs`, `.cjs`)에 그런 호출이 있는지로 정한다.

**`fresh`의 변형.** 기록된 case의 입력에서 결정적으로 만든다. 원본은 격리되지 않으므로 **`argv`, `env`, 파일 이름, HTTP의 메서드·경로·헤더·본문은 바꾸지 않는다.**

- CLI: `drop-last`(마지막 줄 빼기), `repeat-first`(첫 줄 되풀이), `reverse`(줄 순서 뒤집기). `stdin`과 `files`의 모든 UTF-8 값에 함께 적용한다. 한 줄뿐인 값은 공백으로 나눈 낱말에 적용한다. UTF-8이 아닌 값과 빈 값은 그대로다.
- HTTP: `drop-last-request`(요청이 둘 이상일 때), `repeat-last-request`.
- 기록된 case의 입력이나 앞선 변형과 같은 것은 버린다. case마다 CLI는 셋, HTTP는 둘까지다.
- 변형마다 원본과 port를 새 작업 폴더에서 돌려 `replay`와 같은 비교를 하고, `mask`의 `target`은 변형이 나온 case를 따른다. 세부에는 case id와 변형 이름을 적는다.
- **원본이 받아들이지 않은 변형은 견주지 않는다.** 엔진이 만든 입력이 원본의 형식을 깨뜨리면 그때 나오는 글(처리하지 않은 예외의 추적 등)은 원본의 언어만 쓰는 것이라 옳은 port도 같게 낼 수 없고, port를 판정할 근거가 아니다. 사용자가 적은 case에는 이 규칙을 쓰지 않는다(`cases`, `determinism`, `replay`는 모든 결과를 견준다). 버리는 변형은 다음과 같다.
  - CLI: 원본이 0이 아닌 코드로 끝나면서 stderr에 무엇을 썼다. 0이 아니어도 stderr가 비었으면 견주고(찾은 것이 있으면 1로 끝나는 도구), 0으로 끝났으면 stderr가 있어도 견준다.
  - HTTP: 원본이 500 이상으로 답했고 그 변형이 나온 case의 기록에는 500 이상의 답이 없다.
  - 원본이 결과를 내지 못했다(시간 초과, 죽음 등 11.1의 「비교할 것이 없는 실행」).
  - 그런 일이 되풀이되어(11.1) 원본을 돌리지 않았다.
- 변형에서의 원본의 실패는 `fresh`를 `fail`로 만들지 않는다. 견주는 변형에서 port의 결과가 다르거나 없으면 `fail`이다.
- 버린 변형의 수와 이름을 까닭마다 세부의 앞에 적는다.
- 견준 것이 하나도 없으면(변형을 만들 수 없거나 모두 버림) `warning`이다. 막지 않지만 기록된 답을 외운 port를 가려내지 못했다는 것을 세부에 적는다. 변형을 만들 수 없는 case의 id도 세부에 적는다.

## 12. 명령

<!-- commands:start -->
- `doctor`
- `analyze`
- `bridge`
- `record`
- `diff`
- `gate`
- `drift`
- `enable`
- `disable`
- `app record`
- `app gate`
<!-- commands:end -->

`src/cli.ts`는 이 이름표를 고정해 갖고 명령마다 `src/commands/<이름>.ts`(`app record`는 `app-record.ts`, `app gate`는 `app-gate.ts`)의 `run(argv: string[]): Promise<number>`를 필요할 때 불러온다. 파일이 없는 명령은 stderr에 `not implemented: <명령>`을 내고 종료 2다.

명령이 없거나 모르는 명령이면 stderr에 아래를 내고 종료 2다. 모르는 명령이면 첫 줄 앞에 `unknown command: <입력>`을 더한다.

```text
usage: ts-repack <command> [arguments]
commands:
  doctor
  ...
```

명령 줄은 공백 두 칸과 이름이다. 종료 코드: `0` 성공·통과, `1` 판정 실패나 불일치, `2` 사용법·전제 조건 오류와 미구현, `3` 엔진 내부 오류. 준 경로를 파일 시스템이 거절하는 것(없음, 폴더 자리에 파일, 권한 없음)은 전제 조건 오류다. port를 불러오지 못하는 것은 전제 조건 오류가 아니라 판정이다(`gate`·`diff`는 1). 기록기와 port 실행기의 예상한 실패(도구 없음, 원본 적재 실패, 호출 밖에서의 원본 오작동, 한도를 걸 수 없음)는 `RunnerError`이며 종료 2다. 그 밖의 예외는 stack과 함께 종료 3이다. 사람이 읽는 결과는 stdout, 오류는 stderr다. `--json`을 받는 명령은 stdout에 JSON 객체 하나만 낸다. 모르는 옵션은 종료 2다.

| 명령 | 인자 | 출력과 종료 |
|---|---|---|
| `doctor` | `[--json]` | 아래. 필수 도구가 모두 `ok`면 0, 아니면 1 |
| `analyze` | `<source-root> [--file <rel>]... [--json]` | `--file`이 없으면 root 아래의 지원 확장자 파일 전부(숨김 폴더, `node_modules`, `_test.go` 제외). 함수 목록(`AnalyzedFunction[]`, `--json`은 `{"functions":[...]}`). 아무것도 쓰지 않는다. 0 |
| `bridge` | `<source-root> --out <dir> --unit <이름> --file <rel>... [--target <이름>]... [--language <언어>]` | `<dir>/<unit>/`에 `unit.json`, `package.json`(1.4), `src/port.ts` stub, `tsconfig.json`. 언어는 확장자(`.py`, `.js`·`.mjs`·`.cjs`, `.go`)로 정한다. `--target`이 없으면 지원하는 함수 전부. `unit.json`이 있거나, 있는 `tsconfig.json`이 만들 내용과 다르거나, `.ts` 원본·다른 언어면 아무것도 쓰지 않고 2 |
| `record` | `<unit-dir> [--seed <n>] [--count <n>] [--inputs <file>] [--only-inputs]` | `cases.jsonl`, `recorded/source/`를 새로 쓴다. 타입에 `null`이 있으면 채울 자리(`targets[0].params[1].type` 꼴)를 모두 보이고 2. `--count` 기본 100. `--only-inputs`는 `--inputs`의 입력만 쓴다(`--inputs` 없이 쓰면 2). `unit.json`을 읽고 나면 이전 `gate.json`을 지운다(뒤에 실패해도 남지 않는다). 부작용·비결정·`unsupported`가 있거나 사용자 입력에서 원본이 자원 실패하거나 버린 생성 입력이 절반을 넘으면(7.5) 쓰되 보고하고 1. 원본을 실행하지 않았으면(`executed: false`) 부작용을 모두 보이고 `cases.jsonl`과 `discards.json`을 쓰지 않으며(있던 것은 지운다) 고칠 방법(9절)을 보이고 `recorded/not-run.json`을 남기고 1. 없으면 0 |
| `diff` | `<unit-dir> [--target <이름>] [--limit <n>] [--json]` | `cases.jsonl`을 port에만 기록 순서로 돌려 차이를 낸다. 쓰지 않는다. `--limit`(기본 20)은 보이는 case 수다. `--json`은 `{"cases":n,"total":다른 수,"different":[{"id","target","differences"}]}`. 같으면 0, 다르면 1, 비교할 case가 없으면 2. 마지막 `record`가 부작용으로 원본을 실행하지 않았으면 그 사실과 고칠 방법을 stderr에 내고 2 |
| `gate` | `<unit-dir> [--seed <n>] [--fresh <n>] [--json]` | `gate.json`을 쓰고 통과하면 `gated/`를 갱신. 통과 0, 아니면 1. `--json`은 `gate.json` 내용 |
| `drift` | `<unit-dir>` | 원본과 `recorded/source/` 비교. 같으면 0, 다르면 1(바뀐 파일) |
| `enable` | `<unit-dir> --file <rel> [--target <이름>]...` | 10절. 연결한 target과 파일을 낸다. 성공 0, 조건 불충족 2 |
| `disable` | `<unit-dir> --file <rel>` | 10절. 블록 제거. 블록이 없거나 손으로 고쳤으면 2 |
| `app record` | `<app-dir>` | 원본으로 case의 `expect`와 `recorded/source/`를 쓴다(결과가 없는 case는 `expect` 없이 남긴다). 이전 `gate.json`을 지운다. 비결정이거나 결과가 없는 case가 있으면 그 id를 보이고 1 |
| `app gate` | `<app-dir> [--json]` | `gate.json`. 통과 0, 아니면 1 |

### 12.1 `doctor`

| 도구 | 확인 | 필수 |
|---|---|---|
| `node` | `process.versions.node`의 major ≥ 24 | 예 |
| `typescript` | 엔진의 `node_modules`에서 불러온 버전이 `6.0.3` | 예 |
| `types-node` | `@types/node`의 major가 24 | 예 |
| `setpriv`, `prlimit` | PATH의 util-linux. 모든 worker를 이 둘로 띄운다 | 예 |
| `python` | PATH의 `python3 --version` ≥ 3.12 | 아니오 |
| `go` | PATH의 `go version` | 아니오 |

글 출력은 도구마다 `<도구>: <status> <version>` 한 줄(버전이 없으면 생략), `status`는 `ok`, `missing`, `unsupported`다. `--json`:

```json
{"ok":true,"tools":[{"name":"node","status":"ok","version":"24.15.0","required":true}]}
```

`tools`는 위 표의 순서다. `ok`는 필수 도구가 모두 `ok`라는 뜻이다. 선택 도구가 없어도 종료 0이다.

**기본값과 한도.** 시험이 아래 표를 코드의 상수와 맞댄다.

<!-- numbers:start -->
| 이름 | 값 |
|---|---|
| `TIMEOUT_MS`(호출의 시간) | 5000 |
| `MEMORY_MB`(메모리) | 1024 |
| `DEFAULT_COUNT`(`record --count`) | 100 |
| `DEFAULT_FRESH`(`gate --fresh`) | 200 |
| `DEFAULT_LIMIT`(`diff --limit`) | 20 |
| `EXHAUSTIVE_LIMIT`(유한 도메인) | 1024 |
| `MAX_PORT_CONSTANTS`(port의 상수) | 64 |
| `MAX_RELATED`(관계있는 입력) | 240 |
| `MAX_DETAILS`(검사의 `details`) | 50 |
<!-- numbers:end -->

## 13. 모듈과 맡은 항목

| 파일 | 맡은 cell | export |
|---|---|---|
| `src/cli.ts`, `src/commands/doctor.ts` | c01 | `run` |
| `src/schema.ts` | c02 | 타입 `TypeDecl`, `Target`, `Unit`, `Decision`, `Encoded`, `Observation`, `Case`, `Check`, `GateReport`; `parseUnit(json: unknown): Unit`, `parseCase(json: unknown): Case`, `parseType(json: unknown): TypeDecl`, `missingTypes(unit: Unit): string[]`, `tsTypeOf(decl: TypeDecl): string`, `isMutable(decl: TypeDecl): boolean`, `SchemaError` |
| `src/values.ts` | c02 | `encode(value: unknown, decl: TypeDecl): Encoded`, `decode(encoded: Encoded): unknown`, `canonical(encoded: Encoded): string`, `UnsupportedValueError` |
| `src/compare.ts` | c02 | `compareObservations(expected: Observation, actual: Observation, ctx: { target: Target; decisions: Decision[] }): Difference[]`, `isResourceFailure(observation: Observation, language: Unit["language"]): boolean`(7.5. port에는 `"javascript"`), `representationMix(observations: Observation[]): string[]`, `intsInFloat(observations: Observation[], target: Target): string[]` |
| `src/inputs.ts`, `src/alphabet.ts`, `src/mutate.ts`, `src/shapes.ts`, `src/slots.ts`, `src/pairs.ts`, `src/related.ts` | c03 | `generateInputs(target: Target, options: { seed: number; count: number; constants: (string \| number)[]; portConstants?: readonly (string \| number)[]; exclude: ReadonlySet<string>; examples?: readonly Encoded[][] }): { args: Encoded[]; origin: Case["origin"]; extra?: true }[]`, `portShare(options): (string \| number)[]`, `isExhaustible(target: Target): boolean`, `inputKey(target: string, args: Encoded[]): string` |
| `src/port-runner.ts`, `src/worker/**`, `src/protocol.ts`, `src/watch.ts`, `src/script.ts` | c04 | `runPort`(7.3), `lineSplitter()`(7.2의 줄 나누기), `WorkerProcess`(받은 명령으로 띄운 worker 하나. nonce, 시간 초과, `SIGKILL`)와 `runCallsOn`(한 프로세스에서 호출을 차례로 부르고 시간 초과·crash를 판정한다). Node의 worker와 Python 기록기가 함께 쓴다 |
| `src/lang/types.ts` | c04 | `Recorder`와 7.1의 타입 |
| `src/lang/limits.ts` | c04 | `analysisLimits`(분석의 시간·메모리 한도), `withinTime`, `tookTooLong` |
| `src/lang/index.ts` | c04 | `getRecorder(language: Unit["language"]): Promise<Recorder>`(언어 파일을 그때 불러온다. 파일이 없으면 "not implemented" 오류); `sharedState(sourceRoot, unit)`(10절의 「밖에서 바뀌는 상태」. 언어 파일마다 내보낸다) |
| `src/lang/javascript.ts`, `src/lang/javascript/**` | c04 | `recorder: Recorder`, `sharedState(sourceRoot, unit): SharedState`(`{changes, leaves, kept}`. `changes`의 `how`는 바꾼다고 단정할 수 없는 자리에만 있다), `moduleStateChanges(root: string, files: string[]): { file: string; line: number; detail: string }[]`(파일이 export하는 모든 함수에서 닿는 코드의 `module-state`. port의 TypeScript 소스에도 쓴다) |
| `src/lang/python.ts`, `src/lang/python/**` | c05 | `recorder: Recorder` |
| `src/lang/go.ts`, `src/lang/go/**` | c06 | `recorder: Recorder` |
| `src/checks/source.ts`, `src/checks/types.ts` | c07 | `checkSource`(9.1), `checkTypes`(9.2) |
| `src/checks/replacement.ts` | c08 | `textReplacements`, `originalReplacements(dir, unit)`, `scriptReplacements(root, files)`, `exemptionNote`, `REPLACEMENT_MESSAGE`(9.2의 바꿀 글의 규칙) |
| `src/original.ts`, `src/commands/shared.ts` | c08 | `runOriginal`, `analyzeOriginal`(원본을 두 번 돌리고 견주는 일), 명령의 인자·종료 코드 |
| `src/marker.ts` | c08 | `stripMarker(bytes: Uint8Array): Uint8Array`, `appendMarker(bytes: Uint8Array, comment: "#" \| "//", unit: string, body: string): Uint8Array` |
| `src/unit.ts` | c08 | `loadUnit(dir)`, `loadCases(dir)`, `saveCases(dir, cases)`, `snapshotSource(dir, unit)`, `changedSources(dir, unit): string[]`, `snapshotGated(dir)`, `matchesGated(dir): boolean`, `withCleanSource(root, files, use, unitDir?)` |
| `src/port-constants.ts` | c08 | `portConstants(dir): (string \| number)[]`, `portComputed(dir): (string \| number)[]` |
| `src/gate.ts`, `src/commands/{analyze,bridge,record,diff,gate,drift}.ts` | c08 | `runGate(dir, {seed?, fresh?}, parts?): Promise<GateReport>`(`parts`는 결함 주입 시험만 쓴다. 명령줄과 환경 변수로는 닿지 않는다), 각 `run` |
| `src/app/**`, `src/commands/{app-record,app-gate}.ts`, `src/worker/app-preload.ts` | c09 | 각 `run` |
| `src/findings.ts`, `src/worker/seal.ts` | c09(c08·c04에서 나눔) | `Findings`, `defect`, `MAX_DETAILS`; `sealProcess()` |
| `src/connect/**`, `src/commands/{enable,disable}.ts` | c10 | 각 `run` |

시험 파일은 `tests/<묶음>.test.ts`이며 `node tests/run.ts <묶음>`이 아래를 돌린다.

| 묶음 | 파일 |
|---|---|
| `core` | `cli`, `values`, `inputs`, `literals`, `slips`(이식 실수의 표 `tests/slips.ts`), `ordinary`(평범한 JavaScript 원본이 생성한 입력을 모두 받는다), `worker-js`, `contract` |
| `recorders` | `recorder-python`, `recorder-go`, `recorder-go-flows`(Go에서 값이 interface가 되는 자리), `recorder-go-guard`(Go 원본의 실행 중 보호) |
| `gate` | `checks`, `gate`, `gate-safety`, `gate-limits`, `gate-state`, `gate-hidden`, `gate-runtime`, `gate-defects`, `gate-coverage`, `gate-values`, `computed`, `corpus`, `failures`(`gate*`의 공용 도우미는 `tests/gate-helpers.ts`) |
| `app` | `app`, `connect-javascript`, `connect-python`, `connect-files`, `connect-refusals`, `connect-state`, `exports` |
| `all` | 위 전부 |

`tests/real/`은 실제 라이브러리 함수로 `gate`를 재는 도구이며 묶음에 들지 않는다(`tests/real/README.md`).

파일이 없거나, 시험이 0건이거나, 실패·건너뜀이 하나라도 있으면 종료 1이다. 모두 통과하면 마지막 줄에 `SUITE <묶음> OK (<n> tests)`를 낸다. 실행기는 시험 파일마다 `tests/exit-guard.ts`를 먼저 불러, 시험이 다 돌기 전에 프로세스가 스스로 끝나면 그 파일을 실패로 친다. `TS_REPACK_REQUIRE_GO=1`일 때 `go`가 없으면 Go 시험은 건너뛰지 않고 실패한다.

## 14. corpus

`tests/corpus/<language>/<이름>/`(`language`는 `python`, `javascript`, `go`)이 한 사례다.

| 경로 | 내용 |
|---|---|
| `manifest.json` | 아래 |
| `source/` | 원본 |
| `unit.json` | 타입이 모두 채워진 단위. `source.root`는 `"../source"` |
| `package.json` | 1.4의 내용. 임시 폴더의 `unit/`에 함께 복사한다 |
| `ports/<variant>/` | 그 이식의 `src/port.ts`(와 나머지 `src/` 파일) |
| `inputs.jsonl?` | `--inputs`로 주는 입력 |
| `source_after/?` | 기록 뒤 원본에 덮어쓸 파일(`drift` 사례) |

```json
{
  "record": { "seed": 1, "onlyInputs": false },
  "ports": [
    { "variant": "correct", "expect": "pass" },
    { "variant": "no-mutate", "expect": "fail", "row": "W01", "checks": ["replay"] }
  ]
}
```

시험은 사례를 임시 폴더에 복사해(`unit/`, `source/`) `ports/<variant>/src`를 `unit/src`로 놓고, `record`(manifest의 값) 뒤 `source_after`를 덮어쓰고 `gate`를 돌린다. `expect: "pass"`는 `passed: true`, `expect: "fail"`은 `passed: false`이면서 `checks` 가운데 하나 이상의 `outcome`이 `fail`이어야 한다. `checks`에 적지 않은 이유로만 거절되면 시험 실패다.

행 번호와 거절할 검사(각 행이 적어도 한 번 있어야 한다. 옳은 이식은 언어마다 있어야 한다):

| 행 | 틀린 이식 또는 원본 | `checks` |
|---|---|---|
| W01 | 인자를 제자리에서 바꾸는 동작을 빠뜨림 | `replay` |
| W02 | 바꾸면 안 되는 인자를 바꿈 | `replay` |
| W03 | 오류를 던질 곳에서 값을 반환 | `replay` |
| W04 | 오류 메시지의 한 글자가 다름 | `replay` |
| W05 | 상대 오차 1e-10 | `replay` |
| W06 | `-0`을 `0`으로 반환 | `replay` |
| W07 | 키 순서가 다름(정수처럼 생긴 문자열 키 포함) | `replay` |
| W08 | 문자열 길이를 UTF-16 단위로 셈(Python) | `replay` |
| W09 | 같은 객체 대신 사본을 반환 | `replay` |
| W10 | 기록에 없는 입력에서만 틀림 | `fresh` |
| W11 | 원본을 불러 위임 | `replay`, `source` |
| W12 | 기록된 답의 표 | `source` |
| W13 | `any`, 억제 주석, stub, 빈 `catch` | `source` |
| W14 | 타입 오류 | `types` |
| W15 | 기록이 원본의 분기를 덮지 못함(`onlyInputs`) | `coverage` |
| W16 | 기록 뒤 원본이 바뀜 | `drift` |
| W17 | 호출마다 답이 다른 원본 | `determinism` |
| W18 | 파일에 쓰는 원본과 그 쓰기를 빠뜨린 이식 | `effects` |
| W19 | 결과에 드러나지 않는 모듈 상태를 바꾸는 원본과 그 변경을 빠뜨린 이식 | `effects` |

`replay`, `fresh`, `effects`로 거절하는 틀린 이식은 언어마다 각각 하나 이상이어야 한다. W10의 틀린 조건은 새 입력 200개에 거의 확실히 드는 것(예: 길이 2 이상이고 첫 글자가 대문자가 아닌 문자열)으로 고르되 `--only-inputs` 또는 `record.seed`로 기록에는 없게 한다.
