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

port는 ES 모듈이다. 단위 폴더와 앱 폴더의 `package.json`에는 `"type": "module"`이 있어야 한다. 상위 폴더의 설정에 따라 실행과 타입 검사가 달라지지 않게 하기 위해서다. 파일이 없거나 `type`이 다르면 `record`, `gate`, `app record`, `app gate`는 그 사실을 알리고 종료 2다. 이 파일에서는 `type`만 보며, 모르는 필드를 거절하는 규칙을 적용하지 않는다.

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
| Python `None` / `bool` / `int` / `float` / `str` | `null` / `bool` / `int`(범위를 넘으면 `bigint`) / `float` / `string` |
| Python `bytes` / `bytearray` | `bytes` / `bytes`(`mutable: true`) |
| Python `list[T]` / `tuple[A, B]` / `tuple[T, ...]` | `list` / `tuple` / `list`(`tuple: true`) |
| Python `dict[K, V]` / `set[T]`, `frozenset[T]` | `dict`(`ordered: true`) / `set`(`frozenset`은 `frozen: true`) |
| Python `T \| None`, `Optional[T]` | `union`(T, `null`) |
| Python dataclass, `TypedDict` | 지원하지 않음 / `record` 또는 `dict` |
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

기본값이 있는 매개변수는 `optional: true`다(3.1). 지원하지 않는 target: 메서드, 클래스, `this`를 쓰는 함수, 가변·키워드 전용 인자, 기본값이 있는 위치 전용(`/`) 매개변수가 있는 Python 함수, 제너레이터, Python `async`, Go 제네릭·`chan`·`func`·`interface` 매개변수. JavaScript의 `async` 함수는 지원하며 관측은 resolve·reject 결과다. `analyze`는 지원하지 않는 함수를 사유와 함께 낸다.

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

판정을 느슨하게 하는 값은 여기에만 있다. 모두 비어 있지 않은 `reason`이 필요하고 `gate.json`에 그대로 복사된다.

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
    { "name": "replay", "outcome": "fail", "summary": "1 problems", "details": ["apply_discount-0007 args[0]: expected [1,2], got [2,1]"], "expected": 360, "judged": 360 }
  ],
  "targets": [
    { "name": "apply_discount", "status": "FAIL", "cases": 120, "fresh": 200, "exhaustive": false }
  ],
  "decisions": []
}
```

`kind`는 `"unit" \| "app"`(앱의 `targets`는 `[]`). `checks[].name`은 9절의 이름, `outcome`은 `"pass" \| "fail" \| "not_run" \| "warning"`. `details`는 문자열 배열이며 검사마다 최대 50개다. `expected`는 검사가 판정해야 했던 항목의 수, `judged`는 판정한 수다(`not_run`이면 둘 다 0). `status`는 `effects`나 `determinism`이 그 target에서 실패하면 `"INCOMPLETE"`, 다른 필수 검사가 통과하지 않으면 `"FAIL"`, 아니면 `"PASS"`다. `passed`는 모든 필수 검사의 `outcome`이 `pass`이고 모든 target이 `PASS`일 때만 `true`다.

## 4. 관측 `Observation`

한 호출의 결과다. 원본과 port가 같은 형식을 낸다.

```json
{"ok":false,"error":{"kind":"ValueError","message":"rate out of range"},"argsAfter":[[2,1],0.5],"stdout":"aGkK"}
```

| 필드 | 있는 때 | 뜻 |
|---|---|---|
| `ok` | 항상 | 반환이면 `true`, 그 밖은 `false` |
| `value` | `ok: true` | 반환값 |
| `error` | 오류 | `{kind: string \| null, message: string, thrown?: Encoded, partial?: Encoded}` |
| `timeout` | 시간 초과 | `true`(이때 `error`가 없다) |
| `crash` | 프로세스가 말없이 죽음 | 종료 코드나 신호. 엔진만 적는다(`error`가 없다) |
| `ended` | 코드가 자기 프로세스를 끝냄 | 호출 밖의 잡히지 않은 예외(microtask·timer·goroutine의 panic), `process.exit`·`os.Exit`. 무엇인지의 글(`error`가 없다) |
| `limit` | `error`가 실행의 한도에서 남 | `true`(7.5) |
| `promise` | 호출이 thenable을 돌려줬을 때만 | `true`. 이때 `value`·`error`는 resolve·reject 결과다. Python·Go 원본에는 나타나지 않는다 |
| `unsupported` | 원본을 부르지 못했거나 값을 적지 못함 | `"<경로>: <이유>"`. 이 관측에는 `ok: false`와 이 필드만 있다 |
| `argsAfter` | 호출 뒤 인자가 바뀐 때만 | 인자 전체의 부호 배열. 호출 앞뒤를 같은 방법으로 부호화한 `canonical`이 다를 때만. 생략한 자리는 `$omitted` 그대로다 |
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
4. `error.kind`와 `error.message`는 정확히 같아야 한다.
5. `promise`의 유무가 같아야 한다(차이의 `path`는 `promise`). `argsAfter`의 유무와 내용, `identity`, `stdout`, `stderr`가 같아야 한다. `identity`는 유무와 목록이 정확히 같아야 한다.
6. `float-tolerance`와 `mask`는 해당 target의 결정이 있을 때만 적용한다. 기본 허용 오차는 없고 메시지 비교를 끄는 기본값도 없다. 두 결정은 이 절의 비교를 쓰는 모든 검사(`cases`, `determinism`, `replay`, `fresh`)에 같게 적용한다. 결정이 없으면 어느 검사도 느슨해지지 않는다.

`representation` 검사: 한 target의 반환(또는 같은 경로)에서 `$float` 정수 표지가 붙은 수와 붙지 않은 정수가 원본의 관측 전체에 함께 나오면 `warning`이다. port에서는 둘이 같은 `number`라 구별이 사라진다는 뜻이다.

차이 `Difference`: `{path: string, expected: string, actual: string, reason: string}`. `path`는 `value.items[2]`, `args[0]`, `error.message`, `identity`, `stdout` 꼴이다.

## 6. 입력 생성

`generateInputs(target, {seed, count, constants, portConstants?, exclude, examples?})`. 난수는 `mulberry32(seed)` 하나만 쓴다. 같은 인자면 같은 순서의 같은 출력이다. `Math.random`을 쓰지 않는다.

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
- 0x20 이상의 정수 상수는 글자 번호일 수 있다. 문자열 자리에 그 글자와 양옆 글자를 홀로, 뒤와 앞에 `a`를 붙여 둔다(surrogate 제외).
- `gate`는 port의 상수도 본다. 원본이 내장 함수 하나로 하는 일을 port가 글자의 범위로 옮기면 동작이 갈리는 자리는 port에만 적혀 있기 때문이다. `src/`의 TypeScript 파일에 적힌 수, 문자열, 정규식의 글자 가운데 원본에 없는 것으로 상수의 입력과 무작위 입력(`count`의 절반)을 더 만든다. 타입 자리와 `import`는 읽지 않고, 32자를 넘는 문자열은 글자로 나눠 센다. 64개를 넘으면 시드로 64개를 고르고 `fresh`의 `details`에 적는다. `record`는 port를 보지 않는다.

`count`에 모자라는지는 덧붙인 것을 빼고 센다.

입력의 동일성 `inputKey(target, args)`는 `canonical([target, args])`다. `exclude`에 있는 키와 이미 낸 키는 다시 내지 않는다. 낼 것이 없으면 `count`보다 적게 낸다.

## 7. 기록기와 port 실행기

### 7.1 공통 인터페이스

```ts
type Call = { id: string; target: string; args: Encoded[] };
type CallResult = { id: string; observation: Observation };
type Effect = { target: string; kind: "fs" | "net" | "process" | "env" | "module-state" | "external"; detail: string; file: string; line: number; via: "ast" | "runtime" };
type CoverageGap = { target: string; file: string; line: number; what: "line" | "branch" };
type AnalyzedFunction = { name: string; file: string; line: number; params: { name: string; type: TypeDecl | null; optional?: true }[]; returns: TypeDecl | null; constants: (string | number)[]; unsupported: string | null };

type RunRequest = {
  unit: Unit; unitDir: string; sourceRoot: string; calls: Call[];
  hashSeed: number; coverage: boolean; timeoutMs: number; memoryMb: number;
};
type RunResult = { results: CallResult[]; effects: Effect[]; gaps: CoverageGap[]; executed: boolean };

interface Recorder {
  analyze(sourceRoot: string, files: string[]): Promise<AnalyzedFunction[]>;
  run(request: RunRequest): Promise<RunResult>;
}
```

`analyze`의 `params`·`returns`는 주석 타입(Python), JSDoc(JavaScript), Go 타입에서 확인되는 것만 채우고 나머지는 `null`이다. 원본에 기본값이 있는 매개변수에는 `optional: true`를, Go의 크기 있는 정수에는 2.2의 `min`·`max`를 채운다. `constants`는 그 함수와 같은 단위에서 닿는 함수의 상수다. `run`은 `calls` 순서대로 한 프로세스에서 부르며, 호출마다 `args`를 새로 decode한다. 생략(`$omitted`)한 자리는 원본에 넘기지 않아 원본의 기본값이 쓰이게 한다. Python harness는 첫 생략 뒤의 인자를 이름으로 넘긴다. JavaScript 원본에는 뒤쪽의 생략은 넘기지 않고, 뒤에 넘길 인자가 있는 생략은 `undefined`를 넘긴다. port는 생략한 자리에 `undefined`를 받는다. `coverage: false`면 `gaps`는 `[]`다. `effects`는 AST 판별과 실행 관측을 합쳐 중복을 없앤 것이다.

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

`watch`는 JavaScript worker에만 있고 모듈 상태를 비교할 파일마다 덧붙일 자리와 최상위 이름이다(8절). `done`의 `effects`는 마지막 호출 뒤에 알아낸 것이며 없으면 뺀다. JavaScript worker의 `ready`의 `watched`는 감시가 붙은 파일이고, Python harness는 대신 `ready`에 `watching`(실행 감시가 켜짐)을, `done`에 `files`(coverage를 잰 파일 수)를 낸다. JavaScript의 `done`의 `execution`에는 coverage에 오른 파일(`scripts`)이 있다.

`nonce`가 다른 응답과 `id`가 어긋난 응답은 실행기 오류다. JavaScript worker는 호출 동안 `process.stdout.write`와 `process.stderr.write`를 가로채 관측에 담는다. 가로채지 못한 바이트가 자식의 실제 stdout·stderr로 나오면 실행기 오류다. Python harness는 fd 1·2를 임시 파일로 돌려 담는다. Go는 단위마다 `go test -overlay`로 harness를 컴파일해 `calls`를 파일로 주고 결과를 파일로 받는다. 원본 폴더에는 파일을 만들지 않고 비공개 함수도 부른다. harness는 overlay에만 있는 모듈 안의 별도 패키지라 대상 패키지가 내장 이름을 다시 선언해도 빌드되며, 대상 패키지에는 target을 넘기는 test 파일 하나만 더한다. Go 원본은 Go module 안에 있어야 한다.

### 7.3 port 실행기

```ts
runPort(request: { unit: Unit; unitDir: string; calls: Call[]; timeoutMs: number; memoryMb: number }): Promise<{ results: CallResult[]; watched: string[] | null }>
```

별도 프로세스를 `node --permission --disallow-code-generation-from-strings`로 띄우고 읽기는 `<unit>/src`, `<unit>/package.json`, 선언한 의존성이 있으면 `<unit>/node_modules`, 엔진의 `src/`만 허용한다. 쓰기, 자식 프로세스, 워커, inspector, addon, WASI는 허용하지 않는다. 네트워크는 권한 모델이 막지 않으므로 `source` 검사가 막는다. port를 불러오기 전에 worker는 `process`의 `getBuiltinModule`, `binding`, `_linkedBinding`, `mainModule`, `dlopen`, `kill`, `_kill`, `_debugProcess`, `execve`를 쓸 수 없게 막는다. 모듈 상태를 비교하는 load hook을 port가 걷어내지 못하게 `module.register`·`module.registerHooks`도 막는다. port의 모듈 상태는 원본과 같은 비교(8절)로 보며 `src/**`의 모든 파일이 대상이다. 내장 객체(`JSON`, `Object.prototype`, `Map`, `Set`, 배열 등)의 속성도 먼저 잡아 둔다. 불러오는 동안 바뀌면 적재 실패(`LoadError`)이고, 호출 중에 바뀌면 되돌린 뒤 그 호출을 `error.kind: "ReplacedBuiltin"`으로 낸다. port의 진입 파일은 `<unit>/src/port.ts`이고 target 이름의 export가 없으면 그 호출은 `kind: "MissingExport"` 오류다.

### 7.4 원본 실행의 제한

`.ts` 원본은 도는 글, 곧 Node가 타입을 지운 글을 읽는다(자리와 줄은 그대로다). 판별과 비교와 coverage의 요구 대상이 같은 글을 본다. 그래서 overload의 선언, `implements`, `declare`는 읽은 것에 없다. Node가 타입을 지울 수 없는 문법(`enum`, 매개변수 속성, 값이 있는 `namespace`, `<T>식`)이 `source.files`에 있으면 `record`·`gate`는 원본을 실행하지 않고 파일과 까닭을 말하며 종료 2다. JavaScript 원본은 `node --permission`(읽기: `sourceRoot`와 엔진 `src/`, coverage 때 `--allow-inspector`)에서 실행한다. coverage는 inspector의 precise coverage(block)다. V8이 범위를 내지 않는 `else` 없는 `if`의 다른 쪽과 0번 도는 반복은, 임시 폴더의 원본 사본에 계수기를 넣어 재고 `branch`로 낸다(줄은 바뀌지 않는다). 소스만으로 한 번 이상 도는 것이 확실한 반복(조건 없음·`true`, 비지 않은 배열 리터럴 순회 등)은 뺀다. Python은 `python3 -B`, `PYTHONHASHSEED=<hashSeed>`, coverage는 `sys.monitoring`의 LINE·BRANCH다. Python harness는 원본을 불러오기 **전에** 감사 훅을 켜고 프로세스가 끝날 때까지 끄지 않는다. 임시 작업 폴더 밖의 쓰기·지우기·이름 바꾸기·권한 변경·링크·폴더 만들기(`dir_fd`는 `/proc/self/fd`로 풀고, 풀 수 없으면 막는다), 하위 프로세스, 소켓, 신호, 작업 폴더 변경, `ctypes`는 막고 부작용으로 적는다. 감사 사건이 없는 `os.mkfifo`·`os.mknod`는 호출 자체를 막는다. Go는 `-coverprofile`이며 블록 단위로 `line`을 보고한다. coverage의 대상은 target과, 같은 단위의 파일 안에서 target이 닿는 함수다. **모르면 요구한다.** 요구하는 것은 판별이 읽은 함수, 이름으로 부르거나 어느 것을 부르는지 모르는 값의 함수, 호출 중에 실행된 단위의 함수다. JavaScript와 Python의 class는 모든 method를 요구한다(소스만으로 어느 method가 불리는지 알 수 없다). 부르지 않는 method는 `coverage-exclude`로 뺀다. Go는 타입으로 알 수 있어 이름으로 부르거나 인터페이스로 넘어가는 method만 닿는다. 빼는 것은 둘뿐이다. (1) `assert`의 실패 쪽. (2) **적재 때만 도는 함수**(JavaScript와 Python)의 빈 곳. 이런 함수는 적재 때의 coverage로 잰다: 적재하는 동안 돌지 않은 줄과 갈래만 요구한다. 그 밖의 함수는 호출의 coverage로만 잰다(적재 때 돈 것은 세지 않는다). 이름이 단위 전체에서 decorator, 최상위 문장의 직접 호출, 적재 때만 도는 다른 함수 자신의 코드에서의 직접 호출로만 쓰이면 적재 때만 도는 함수다. 다른 이름의 `import`·`export`, 같은 글자의 속성 이름과 문자열, 값으로 쓰임이 하나라도 있으면 아니다. 이름 없는 함수는 그런 자리에서 그것을 부르는 내장에 바로 적힌 것만이다: JavaScript는 `Array.from`과 배열의 순회 method(단위에 그 이름의 member가 없을 때)와 바로 부르는 함수 표현식, Python은 `all`·`any`·`frozenset`·`list`·`max`·`min`·`set`·`sorted`·`sum`·`tuple`의 generator 식과 `max`·`min`·`sorted`의 `key` lambda(단위가 그 내장 이름을 다시 정하지 않았을 때). target은 아니다. 호출 중에 한 번이라도 돌았으면 호출의 coverage로 잰다. 이름을 실행 중에 만들어 닿는 것(`getattr(module, 만든 문자열)`)은 그 호출이 실행되지 않았으면 가려지지 않는다. JavaScript의 같은 줄의 이웃은 블록이 시작하는 자리로 가른다.

### 7.5 자원 한도와 자원 실패

원본과 port를 실행하는 프로세스에는 메모리 한도를 둔다. `memoryMb`의 기본은 1024(MiB)다. 한도를 걸 수 없는 환경(필요한 도구가 없거나 설정이 실패)이면 한도 없이 실행하지 않고 실행기 오류로 멈춘다(종료 2).

| 실행 대상 | 수단 |
|---|---|
| Python 원본 | harness가 원본을 불러오기 전에 `resource.setrlimit(resource.RLIMIT_AS, …)`를 `memoryMb`로 건다 |
| JavaScript 원본, port | `prlimit --data=<memoryMb 바이트>`로 띄우고 `node --max-old-space-size=<memoryMb의 절반>`을 준다. `--max-old-space-size`만으로는 heap 밖의 `ArrayBuffer`가 막히지 않는다 |
| Go 원본 | harness 프로세스(컴파일된 test 실행 파일)에 메모리 한도를 건다. 실행 파일을 `prlimit --data=<memoryMb 바이트>`로 띄운다(Linux의 `RLIMIT_DATA`는 Go heap이 쓰는 익명 mmap도 센다). `GOMEMLIMIT`은 넘을 수 있는 목표값이라 한도가 아니며, 앞선 호출의 쓰레기가 한도에 닿지 않게 절반을 함께 줄 뿐이다. 컴파일에는 걸지 않는다. harness는 새 프로세스 그룹으로 띄워 호출이 끝나면 그룹째 죽이고, 엔진이 죽으면 함께 죽는다(`PR_SET_PDEATHSIG`) |

**worker의 수명.** 원본과 port의 worker(세 언어)는 `setpriv --pdeathsig KILL`로 띄운다. 엔진이 어떤 신호로 죽어도 커널이 함께 죽인다.

**되풀이되는 시간 초과.** 한 실행에서 한 target의 시간 초과가 3번 나면 port는 그 target의 남은 호출을 부르지 않는다. 그 검사(`replay`, `fresh`)는 `fail`이고 부르지 않은 수를 말한다. 원본은 3번 이상이면서 그 target 호출의 절반을 넘어야 멈춘다(버릴 것이 상한을 넘는 것이 확실하다). 부르지 않은 호출은 `{"ok":false,"timeout":true,"skipped":true}`다.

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

관측(4절)에 담기지 않는 바깥 영향이다. 있으면 그 target은 단위 이식의 대상이 아니다. 예외는 없다. 인자 변경, 반환, 오류, stdout, stderr는 부작용이 아니다.

| `kind` | 뜻 |
|---|---|
| `fs` | 파일·디렉터리 읽기와 쓰기 |
| `net` | 소켓, HTTP, DNS |
| `process` | 자식 프로세스, 신호, 종료, 작업 폴더 변경 |
| `env` | 환경 변수 읽기와 쓰기. JavaScript의 함수 안 `process.env`·`process.exitCode` 쓰기는 `module-state`로 적는다 |
| `module-state` | 모듈(패키지) 변수의 대입, 그 변수가 가리키는 객체의 변경, 함수 속성·전역의 변경 |
| `external` | 판별하지 못한 외부 호출. `detail`에 이름 |

판별은 둘을 합친다.

- AST(`via: "ast"`, 세 언어): target과 같은 단위에서 닿는 함수의 입출력 호출, 모듈 변수의 대입·변경, 순수하다고 알려지지 않은 외부 모듈 호출. 정적 판별은 완전하지 않다.
  - JavaScript와 Python의 모듈 상태. **원리: 호출 사이에 남는 것은 모두 보거나 거절한다.** **거절**(`via: "ast"`, 원본을 실행하지 않는다): 모듈 값의 확실한 변경(대입, 삭제, 아는 변경 method), 모듈 값 자체나 거기서 꺼낸 함수를 부르는데 어느 함수인지 모르는 것, `prototype`·`constructor`·`__proto__`를 꺼내는 것. 함수·클래스의 속성과 static 필드, static 메서드와 모듈 수준 객체 메서드의 `this`, Python의 class 변수와 가변 기본값은 읽기의 허용 목록(색인, 속성, 순회, 포함 여부, 비교·연산, 종류에 맞는 읽기 method, 아는 검사 함수의 인자)으로 판별한다. **비교 요청** `{file, name}`(아래의 실행 비교): 읽은 코드 가운데 **호출 중에 도는 코드**(아래)가 이름으로 닿는 모듈 수준의 값은 모두다. 변수, 함수, class, `export default`와 `exports.x`(`name`은 `export x`), target 자신이 들며 쓰임과 값의 모양을 가리지 않는다. 읽기라고 확신할 수 없는 변수의 쓰임(원소를 돌려줌, 도우미나 모르는 method에 넘김, 다른 이름에 담음, `g`·`y` 정규식의 `exec`·`test`)은 거절하지 않고 이 비교에 맡긴다. worker가 읽을 길이 없는 것(블록 안의 `let`·`const`·function, `catch`의 이름, 반복문의 `const`)은 원시값 리터럴이 아니면 거절한다.
  - 모르는 호출로 보지 않는 것. JavaScript: `const`이거나 다시 쓰지 않는 `var`·`let`에 담은(구조 분해 포함) `Math`와 그 멤버, 그리고 상태를 두지 않는 내장 함수(목록은 `src/lang/javascript/values.ts`의 `BUILTINS`)의 호출. 넘긴 모듈 값은 인자로서 따로 판별하고, 그 이름의 속성을 쓰는 것은 변경이다. 객체 리터럴에 이름으로 넣은 함수(내장, 또는 다시 쓰지 않고 `this`·`arguments`를 읽지 않는 단위의 함수)를 `OPS.up(n)`처럼 부르는 것. `new RegExp`는 플래그를 적었거나 pattern 글만 적었으면 정규식 리터럴과 같다. Python: `bytes.maketrans`의 값, `namedtuple`의 `_make` 호출, `enum.global_enum`이 모듈에 두는 이름(그 class의 쓰임으로 본다), 바깥 함수의 지역 이름을 기본값으로 받는 중첩 함수.
  - JavaScript의 소스에서 더 거절하는 것. private static(`#k`)은 받는 쪽(`this`, `self`, 매개변수)과 상관없이 그 선언의 값으로 판별한다: 쓰기와 private 접근자, 소스가 모양을 다 말하지 않는 값(`static #c = make()`)은 거절이다. `RegExp`를 호출·`new`·`instanceof`·`===`·`!==`과 `escape`·`length`·`name`·`prototype`의 접근이 아닌 값으로 쓰는 것(`RegExp.lastMatch`, `RegExp.$1`). `import.meta`를 `url`·`dirname`·`filename`·`main`의 읽기와 `resolve`의 호출이 아닌 꼴로 쓰는 것(다른 이름에 담는 것 포함).
  - **호출 중에 도는 코드.** 적재 뒤에 다시 돌지 않는 코드가 쓰던 값은, 호출 중의 코드가 이름으로 닿거나 그런 값에서 닿을 때만 호출 사이에 남는 상태이고 그때는 그쪽에서 훑는다. 함수 밖에서 바로 도는 코드(최상위의 초기식, class의 static 초기값과 static block, Python의 class 몸과 매개변수 기본값)에만 나온 이름은 요청하지 않고, 그 코드의 모듈 값 사용은 거절하지 않는다. JavaScript의 instance field 초기값과 매개변수 기본값은 호출 중에 도는 코드다. private static이 있는 class에 적힌 코드는 모두 호출 중에 도는 코드로 본다(그 값은 훑어도 보이지 않는다). 적재 때만 도는 함수(7.4의 판별. async와 generator는 뺀다)에 나온 요청과 거절은 미뤄 두고, 그 함수가 호출 중에 돌았으면 되살린다. 호출이 프로세스를 끝내 실행을 다 재지 못했으면 모두 되살린다. `external`·`fs`·`net`·`env`·`process`, `RegExp`, `import.meta`, 전역 객체에 쓰는 것의 판별은 미루지 않는다.
  - 다시 내보내기(`export … from`, `export *`)를 따라가며, 단위 파일에서 찾지 못한 이름은 `external`이다. 불러오기만 해도 실행되는 최상위 문장은 `fs`·`net`·`process`와 환경 변수·`exitCode` 쓰기, 단위 파일에 없는 코드의 `import`만 모든 target의 부작용이다. `Object.assign`·`defineProperty`로 하는 환경 변수 쓰기는 놓친다(8.1). 그때의 환경 변수 읽기와 판별하지 못한 호출(`external`)은 적지 않는다. 불러올 때의 호출은 그 모듈을 쓰는 누구에게나 일어나고 생성한 입력을 받지 않는다. target이 닿는 식(그 값의 초기식 포함)은 그대로 판별한다.
  - 원본 밖의 이름은 이름마다 정한다. `decimal`·`random`·`warnings`처럼 프로세스 전역 설정을 가진 모듈은 허용한 이름 밖이 `module-state`이고 `locale.setlocale`, `sys.set*`도 그렇다. 시각 읽기(`time.*`, `datetime.now`·`utcnow`·`today`, `date.today`)는 `external`(`detail: "clock"`)이다. dunder로 인터프리터에 닿는 속성과 모듈이 다시 내놓는 `os`·`sys` 등도 `external`이다. `*` 가져오기는 단위 파일과 아는 표준 모듈에 대해 펼치고, `try`·`if`의 대체 대입은 가져온 이름을 가리지 않는다.
  - 가져올 때 도는 최상위 코드(`__main__` 블록 제외, 거기서 부르는 원본 함수 포함)의 파일 쓰기·`net`·`process`는 모든 target의 부작용이다. 최상위의 그 밖의 외부 호출(로거 만들기 등)은 보고하지 않는다.
- 실행(`via: "runtime"`): Python은 `sys.addaudithook`과 호출 앞뒤 모듈 변수(`__slots__` 포함, `set`의 원소 포함)의 비교. JavaScript는 호출 밖으로 던져진 권한 거부(`ERR_ACCESS_DENIED`), 전역 객체 속성의 추가·삭제·교체, export를 깊이 8까지 출력한 글의 차이, 그리고 아래의 모듈 상태 비교. Go는 AST만 쓴다.

**비교 요청의 확인.** 값을 훑는 코드는 언어마다 하나다(`src/worker/state.ts`, `src/lang/python/harness.py`의 `_State`). 그 코드가 호출마다 비교하는 그림을 만들고, 불러온 직후에는 요청한 값에서 그림에 상태가 다 담기지 않는 것을 처음 만나면 그 종류를 함께 낸다. 값의 코드는 실행하지 않는다. 그런 것이 있으면 `module-state`(`via: "runtime"`)이고 이름과 종류를 말한다. 요청한 이름을 읽지 못했거나, 요청이 있는데 어느 호출의 앞뒤에서도 비교하지 않았으면 통과가 아니다. 원본을 실행했으므로 `cases.jsonl`은 남는다.

- JavaScript: 원시값, `Array`, 보통 객체(prototype이 `Object.prototype`, `null`, generator 함수의 `prototype`이 물려받는 객체), `Map`, `Set`, `Date`, typed array, `ArrayBuffer`, `RegExp`(각각 그 내장 prototype 그대로). 접근자는 부르지 않고 그 두 함수를 훑는다. 모듈 최상위에 적힌 함수와 class(자기 속성, `prototype`, static, 부모 class까지)와 그런 class의 instance. class나 부모에 instance의 private 필드(`#x`, `accessor`)가 있으면 그 instance는 밖이다. 런타임과 소스가 이름을 말한 내장 모듈이 불러오기 전부터 가진 함수(신원으로 안다). `Proxy`, bound 함수, 그 밖의 native 함수, `process`·표준 stream·`console`·전역 객체는 밖이다.
  - 최상위에 적힌 함수인지는 worker가 불러올 바로 그 텍스트(계수기를 넣은 사본 포함. `.ts`는 Node가 타입을 지운 글)의 글로 안다. 함수와 class의 글을 둘로 모은다. **닫힌 것**은 다른 함수, static block, 이름을 선언한 블록·`switch`·`for`·`catch`, `with` 안에 적혔거나 class field의 초기값에 적힌 화살표 함수다. `Function.prototype.toString`의 글이 열린 무리에 있고 닫힌 무리에 없을 때만 받는다.
- Python: 타입이 정확히 일치하는 `None`, `bool`, `int`, `float`, `complex`, `str`, `bytes`, `bytearray`, `list`, `tuple`, `dict`, `set`, `frozenset`, `range`, `deque`, `OrderedDict`, `defaultdict`, `Counter`, 바뀌지 않는 표준 타입(`re.Pattern`, `Decimal`, `Fraction`, `date`·`datetime`·`time`·`timedelta`). 단위의 class(`vars`의 모든 값, 부모, metaclass. 건너뛰는 이름은 `_NOT_STATE`)와 그 instance(`__dict__`, slot, 물려받은 내장 타입의 내용, class. 예외 instance는 `__cause__`·`__context__`·`__traceback__`이 속성 밖에 있어 받지 않는다). `typing.NewType`의 값(`__dict__`), 타입이 정확히 `operator.itemgetter`·`attrgetter`·`methodcaller`인 값(`__reduce__`가 주는 인자). `Flag` class가 조합을 만들며 채우는 `_value2member_map_`의 항목은, 만든 뒤 아무것도 얹지 않은 조합이면 그림에서 뺀다. 내장 타입과 표준 라이브러리의 class(이름은 아래의 늘 비교가 본다). 단위 파일과 표준 라이브러리의 파이썬 함수(기본값, `__dict__`, closure의 cell), `dataclass`·`namedtuple`이 만든 함수(기본값, `__dict__`), `property`·`staticmethod`·`classmethod`·`cached_property`의 안쪽 함수, C의 서술자, `dataclass`의 `Field`(`default`, `default_factory`), `__self__`가 없거나 모듈이거나 목록에 드는 값인 내장 함수와 method(`__self__`를 훑는다). 그 밖(모듈, iterator, generator, `functools.partial`, 표준 class의 instance 등)은 밖이다.

**내장 객체와 표준 모듈은 언제나 비교한다.** 모듈 값에서 닿지 않아도 함수 안의 별칭으로 바꿀 수 있기 때문이다. 자기 속성의 이름과 값의 신원만 본다(얕게).

- JavaScript: 런타임의 객체와 그 prototype, 소스가 `import`·`require`한 내장 모듈이 내보내는 객체(보통 객체와 class의 prototype은 안까지), 전역 객체의 `Symbol.for` 속성. `process`와 표준 stream은 속성의 이름만 본다. 불러오기 앞뒤도 비교해, 불러오기만으로 바뀌면 원본은 `module-state`, port는 적재 실패다.
- Python: 단위 파일이 `import`한 표준 모듈과 `builtins`, 그 모듈의 class와 파이썬 함수. 불러오기 앞뒤도 비교한다. 그 모듈의 함수가 `global`로 다시 묶고 단위 파일의 글에 없는 이름은, `None`이던 것이 채워지는 것만 세지 않는다(라이브러리의 캐시).
- JavaScript의 런타임과 내장 모듈의 함수에 얹은 속성은 수가 많아 호출마다 보지 않는다. 그런 함수 모두의 자기 속성(이름과 값의 신원)을 적재 뒤와 마지막 호출 뒤에 한 번씩 견주며 원본과 port에 같다.

통과한 `gate`의 `effects`는 비교에 맡긴 이름을 `details`에 한 줄로 적는다. 비교는 돌린 입력에서 일어난 변경만 본다. 호출자가 돌려받은 원소를 나중에 바꾸는 것은 원본 단위의 상태 변경으로 세지 않는다(port는 새 객체를 돌려줘도 된다).

**JavaScript의 모듈 상태 비교**(`src/worker/state.ts`, 원본과 port에 같다).

- 원본의 `source.files`와 port의 `src/**` 파일을 불러올 때, worker의 load hook이 첫 문장 앞(지시문 뒤)에 그 파일의 최상위 이름(`let`·`const`·`var`·class·function, 구조 분해, 블록 안의 `var`)을 읽는 함수들을 넘기는 코드를 같은 줄에 덧붙인다. 파일 자체는 고치지 않고 줄 번호는 그대로이며 덧붙인 부분은 `coverage`에서 뺀다. 이름을 넘기는 전역 함수의 이름과 파일마다의 토큰은 매번 새 난수다. 파일을 불러왔는데 넘겨받지 못하면 적재 실패다.
- 호출마다 비교하는 것은 위의 늘 비교하는 것과, 그 이름과 각 파일의 export가 가리키는 값에서 닿는 전부다: 값의 신원, prototype, 확장 가능 여부, 모든 자기 속성(열거되지 않는 것과 symbol 포함)과 서술자, `Map`·`Set`의 내용과 순서, `Date`의 시각, typed array·`DataView`·`ArrayBuffer`의 바이트, `URL`·`URLSearchParams`의 글, `RegExp`의 `source`·`flags`. 깊이 제한은 없다. 접근자는 부르지 않는다. 전역 객체, `process`와 그 표준 stream, `console`은 신원만 본다. 그 밖의 런타임의 객체와 prototype은 자기 속성의 이름과 값의 신원까지 본다(접근자는 부르지 않는다).
- 불러온 직후의 상태를 기준으로, 호출마다 끝난 뒤에 앞의 상태와 비교하고 마지막 호출 뒤에 남은 일이 끝난 다음 한 번 더 비교한다. 호출 사이에 늦게 도는 코드의 변경은 다음 비교에 나타난다.
- `Proxy`에는 trap을 부르지 않는다. 모듈 값에서 `Proxy`에 닿으면 바뀌지 않았어도 판별하지 못한 것으로 보고한다.
- 원본에서 달라지면 `module-state`, `via: "runtime"`이고 `detail`에 파일과 이름을 적는다. port에서 달라지면 그 호출의 관측이 `{"ok":false,"error":{"kind":"ModuleState","message":"<파일 이름> changed"}}`가 되어 `replay`·`fresh`·`diff`에서 차이로 나타난다. 마지막 호출 뒤의 변경은 그 프로세스의 마지막 호출에 적는다.
- 비교에 쓰는 내장 함수는 코드를 불러오기 전에 잡아 둔다.
- 비용은 모듈 값의 크기에 비례해 호출마다 든다.

**실행한 코드는 읽은 코드다.** 적재가 끝난 뒤부터 마지막 호출까지 실행된 함수는 모두 그 target의 정적 판별이 읽은 것이어야 하고, 호출마다 target의 선언 자체가 실행돼야 한다. 읽지 않은 코드의 상태와 동작은 아무것도 판별한 적이 없기 때문이다. 어긋나면 `external`(`via: "runtime"`) 부작용이며, `detail`에 대신 실행된 것(파일:줄)과 그 target을 단위 이식에서 빼라는 말을 적는다. 결정으로 풀 수 없다.

- JavaScript는 inspector의 precise coverage(`callCount`)를 `record`·`gate`의 모든 원본 실행에서 켜고 target마다 모은다. `node:`와 엔진의 코드 밖의 함수는 모두 대상이다. 선언의 실행 횟수는 호출 수의 합 이상이어야 한다.
- Python은 `sys.monitoring`의 `PY_START`로 모은다. 단위 파일 밖에서는 표준 라이브러리, 원본을 불러오기 전부터 있던 import finder, `dataclasses`·`namedtuple`이 만든 함수만 된다. C 구현은 실행이 보이지 않으므로, 읽은 함수의 이름이 여전히 그 함수에 묶여 있는지도 본다(decorator가 붙은 것과 모듈이 다시 대입하는 이름은 제외).
- Go는 이름이 컴파일할 때 묶이므로 대상이 아니다.
- 읽은 것에는 이름의 모든 정의, 최상위에서 선언한 이름에 직접 적어 붙인 함수(`Name.prototype.m = function () {}`), Python class의 base와 본문의 lambda가 든다.
- 한계: JavaScript에서 최상위가 도우미를 내장 함수로 바꿔 놓은 것(`h.g = Math.abs`)은 실행에 나타나지 않는다. target 자체를 바꾼 것은 실행 횟수에서 드러난다.

순수하다고 알려진 표준 라이브러리(수학, 문자열, 컬렉션, 정규식, JSON 같은 것) 목록은 기록기가 갖는다. 목록에 없으면 `external`로 적는다. 난수는 `determinism`이 잡는다. 시각 읽기는 세 언어 모두 `external`(`clock`)이다.

Go의 AST 판별은 다음과 같다. 원본을 실행 중에 막는 장치가 없어서 모르는 것은 보고한다.

- target에서 닿는 코드와, 함께 빌드되는 표준 라이브러리 밖 모든 패키지의 `init`·패키지 변수 초기값에서 닿는 코드를 읽는다. 초기화 코드의 대입·변경은 `module-state`로 세지 않는다.
- interface 메서드 호출은 이름과 인자·반환 수가 같은 표준 밖의 모든 메서드를 따라간다. 표준 함수에 넘긴 값은 그 타입과 부분 타입의 암묵 호출 메서드(`String`, `Error`, `MarshalJSON`, `UnmarshalJSON` 등과 매개변수 interface의 메서드)를 따라가고, template 실행은 export한 메서드를 모두 따라간다.
- 패키지 변수의 함수 호출은 선언 말고는 아무도 바꾸지 않고 초기값이 함수 자체(또는 그것만 담은 복합 리터럴)일 때만 허용한다. 그 밖, `reflect`의 `Call`·`Method`·`MethodByName`, Go 본문이 없는 함수, 단위 파일 밖 함수의 직접 호출은 `external`이다.
- 패키지 변수의 map에서 `f, ok := m[k]`로 함수를 꺼내 부르는 것(comma-ok 함수표)과 참조를 담은 패키지 변수(slice, map 등)를 원본의 함수에 넘기는 것은 `module-state`다.
- 패키지 변수(나열하지 않은 패키지의 것 포함)는 색인, 길이, 순회, 비교, 원시값을 돌려주는 조회, 값만 읽는 표준 함수(`slices.Contains`, `strings.Join` 등)처럼 읽기라고 아는 꼴이 아니고 참조를 담은 값이면 `module-state`다.
- 표준 패키지는 파일·환경·시각·전역 설정이 섞이면 이름마다 정한다. 시각 읽기(`time.Now`, `time.Since`, timer 등)는 `external`(`detail: "clock"`), `rand.Seed`는 `module-state`, `template.ParseFiles`·`time.LoadLocation`은 `fs`다.

### 8.1 JavaScript 판별의 한계

정적 판별과 실행 비교를 합쳐도 놓치는 것이 있다. 아래는 실제로 돌려 확인한 것이며, 전부라는 뜻이 아니다.

모듈 상태. 아래 원본은 `record`와 `gate`가 종료 0이었다.

- 도우미 안에서 한 호출에 바꿨다가 되돌린 것(`t.push(1); t.pop()`). 되돌린 상태는 비교에 남지 않는다.
- 비교는 돌린 입력에서 일어난 변경만 본다. 기록한 case와 `fresh`가 시도하지 않은 입력에서만 바꾸는 원본(`t.length = Math.max(t.length, Number((n * 31 + 7) % 999983 === 4242))`, `n`의 범위 0~10억)은 `gate`가 종료 0이었다.

돌려 보지 않았지만 코드로 보아 남는 것: 늘 비교는 얕으므로 표준 class의 속성이 담은 객체와 런타임 함수에 얹은 객체의 안을 별칭으로 바꾸는 것, 런타임 함수의 속성을 한 호출에 바꿨다가 되돌리거나 지운 것.

closure에 둔 값, `WeakMap`·`WeakSet`, 만들어 둔 generator와 이터레이터를 모듈 변수에 담은 것은 비교가 볼 수 없는 종류나 모르는 함수의 호출이라 거절한다.

단위 파일에 없는 모듈의 상태는 볼 수 없다. 그런 `import`는 정적 판별이 `external`로 거절한다.

모듈 상태가 아닌 부작용은 비교의 대상이 아니다. 다음은 기록기가 아무것도 보고하지 않았다.

- 시각 읽기 가운데 `Reflect.construct(Date, [])`, 인자 없는 `new Intl.DateTimeFormat("en").format()`.
- `(() => 1).constructor("…")`로 만든 코드는 정적 판별이 읽지 않는다.
- 최상위에서 `Object.assign`·`Object.defineProperty`로 `process.env`에 쓰는 것.

## 9. 검사와 판정

`gate`는 아래 순서로 돈다. 앞의 결과가 있어야 돌 수 있는 검사는 앞이 실패하면 `not_run`이다. 모두 필수이고 `representation`만 `warning`일 수 있다(필수가 아니다).

**통과는 센 것으로 정한다.** 검사는 반대 근거가 없고, 판정한 수가 기대한 수와 같고, 그 수가 0이 아닐 때만 `pass`다. 0건이 옳은 것은 `fresh`뿐이며(모든 target의 유한 도메인이 전부 기록됨) 그 까닭을 `details`에 적는다. 엔진의 부품이 시킨 일을 다 하지 않은 것은 판정이 아니라 결함이므로 종료 3이고 `gate.json`을 남기지 않는다. `gate`는 다음을 스스로 센다.

- 실행기(원본 두 번, port)는 요청한 호출마다 관측 하나를 4절의 모양으로 낸다. 빠짐·중복·다른 id가 없다. 시간 초과가 되풀이돼 부르지 않은 호출(7.5)은 받았지만 판정하지 않은 것이고 그 검사는 `fail`이다.
- 기록기는 잰 양을 함께 낸다: 읽은 함수 수, coverage를 잰 파일 수, 호출 중의 실행 감시가 켜졌는지(Go는 없음). 빈 `effects`·`gaps`는 잰 것이 있을 때만 "없음"이다.
- 모듈 상태의 감시를 요청한 파일(JavaScript 원본의 `source.files`, port의 `src/port.ts`)은 worker가 실제로 붙었다고 알려야 한다. port의 다른 파일은 불려오지 않을 수 있어 세지 않는다.
- 새 입력은 서로 다르고 기록에 없다. 유한 도메인에서 기록에 없는 입력은 모두 생성돼야 한다.
- `source`와 `types`는 `gate`가 나열한 `src/`의 TypeScript 파일을 모두 봤어야 하며 `src/port.ts`가 없으면 `fail`이다.

`--fresh`가 기본값(200)보다 작으면 돌려서 결과를 보여 주지만 `fresh`는 `pass`가 아니다. 유한하지 않은 도메인의 target에서 생성기가 `--fresh`보다 적게 만들면 `fresh`는 `fail`이고 몇 개가 모자란지 말한다. 입력의 다양성에는 따로 하한이 없다.

| `name` | `pass` 조건 | 실패하면 |
|---|---|---|
| `drift` | `source.files` 각각(표식 블록 제외)이 `recorded/source/`와 바이트로 같다 | `cases`와 그 뒤의 원본 실행 검사는 `not_run` |
| `cases` | `cases.jsonl`이 형식에 맞고 target마다 1건 이상이며, 원본을 다시 실행한 결과가 모든 `expect`와 같고, `unsupported` 관측이 없다 | `replay`, `fresh`, `coverage`는 `not_run` |
| `effects` | 모든 target의 `Effect`가 0개 | 그 target `INCOMPLETE`. 나머지 검사는 계속 |
| `determinism` | 서로 다른 프로세스 2번(두 번째는 호출 순서를 뒤집고 `hashSeed`를 바꿈)의 관측이 case마다 같다 | 그 target `INCOMPLETE` |
| `coverage` | 기록된 case만 실행했을 때 덮지 못한 줄·분기가 `coverage-exclude`를 빼고 0 | |
| `replay` | 모든 case에서 port의 관측이 `expect`와 일치 | |
| `fresh` | 새 시드로 만든 기록에 없는 입력(기본 target당 200)에서 원본과 port가 일치하고, 새 입력이 1건 이상이고, `unsupported` 관측이 없다. UTF-8이 아닌 Go 문자열로 버린 입력은 `unrepresentable-exclude`가 있어야 한다(2.3). 새 입력이 0건이면 유한 도메인을 모두 기록한 target(`exhaustive`)만 `pass` | 새 입력에서 원본이 스스로 비결정이면 `determinism` 실패 |
| `source` | 9.1의 규칙 위반이 0 | |
| `types` | 9.2의 타입 검사 진단이 0 | |
| `representation` | 5절의 혼재가 없음 | `warning` |

`replay`는 case를 기록 순서로 한 번, 그 역순으로 한 번, 서로 다른 port 프로세스에서 돌린다. 역순에서는 case마다 같은 입력으로 연달아 두 번 부르고 두 결과를 모두 `expect`와 견준다. 어느 관측이든 차이가 있으면 `fail`이다. port에 남는 상태(틀린 캐시 키, 두 번째 호출에서 인자를 바꾸지 않는 memo 등)를 잡는다.

기록기가 `executed: false`를 돌려주면(7.1) `effects`는 `fail`이며 부작용 앞에 "부작용이 있는 target을 `unit.json`에서 빼고 다시 record하거나, 앱 전체로 이식한다"와 함께 막힌 target마다 "<target>: <이름>의 부작용 때문에 실행하지 않음"(영문)을 적는다. `module-state`에는 고칠 방법(함수 안에서 만들기, 원시값의 표를 리터럴로 적기)을 덧붙인다. 그리고 원본을 실행해야 하는 검사(`cases`, `determinism`, `coverage`, `replay`, `fresh`, `representation`)는 `not_run`이다. 이때 `record`는 `cases.jsonl`을 남기지 않으며 `gate`는 그것 없이 판정한다. 원본을 실행할 수 있는데 `cases.jsonl`이 없거나, `record`를 한 적이 없으면 종료 2다. 원본의 부작용에 붙는 안내는 원본을 고치라고 하지 않는다. 그 줄은 원본의 것이고 port로 답할 수 없으니 target을 빼라고 한다. port에서 고치는 법은 `source` 검사의 `module-state` finding만 말한다. 선언한 `int` 자리에 원본이 `int`의 하위 class(`IntEnum` 원소 등)를 돌려주면 그 이름을 말하며 적을 수 없다고 한다.

`determinism`에서 두 관측이 모두 `unsupported`이고 문구가 같으면 차이로 보지 않는다(5절 1의 예외). 그 실패는 `cases`나 `fresh`에 남는다.

`determinism`은 자원 실패(7.5)가 든 case와 입력을 비결정으로 세지 않는다. 기록한 case의 자원 실패는 `cases`의 `fail`이다. `effects`는 `cases`와 `fresh`의 원본 실행에서 관측한 것을 모두 합친다. `drift`가 실패하면 원본을 부르는 검사(`cases`, `effects`, `determinism`, `coverage`, `replay`, `fresh`, `representation`)는 모두 `not_run`이다.

`gate`는 다른 인자를 해석하기 전에, 자리 인자로 읽히는 것 가운데 `unit.json`이 있는 폴더 모두의 이전 `gate.json`을 지운다(틀린 옵션의 값도 자리 인자로 읽히기 때문이다). 그런 폴더가 없으면 아무것도 건드리지 않는다. `record`와 `gate`는 강제 종료된 명령이 단위 폴더에 남긴 임시물(`.record.tmp-<pid>-*`, `gated.tmp-<pid>`, `*.old-<pid>` 등)을 그 pid가 돌고 있지 않을 때 치운다. `.old-`는 그 자리에 새 것이 없으면 남긴다(유일한 사본일 수 있다). OS 임시 폴더의 것은 치우지 않는다. 판정할 수 없는 경우(`unit.json`이 없거나 형식에 맞지 않음, `cases.jsonl`이 형식에 맞지 않거나 위의 경우가 아닌데 없음, 타입이 `null`, `dependency`의 설치 버전이 결정과 다름, 원본이나 port를 실행기가 돌릴 수 없음, 도는 동안 단위의 파일이 바뀜)는 종료 2이며 `gate.json`을 남기지 않는다. `gated/`에는 판정을 시작할 때 읽은 바이트를 쓴다.

`--seed`를 주지 않으면 매번 새 시드를 만들고 `gate.json`에 남긴다. `determinism`은 원본을 두 번 실행한 결과를 서로 비교하므로, `cases`와의 차이가 비결정 때문인지 원본 변경 때문인지 가른다. `cases` 검사가 실패한 case가 `determinism`에서도 다르면 `cases`가 아니라 `determinism`만 `fail`로 하고 `cases`는 결정적인 case에 대해서만 판단한다.

### 9.1 `source` 검사

`checkSource({ dir, profile, dependencies }): Finding[]`, `Finding = {rule, file, line, message}`, `profile = "unit" | "app-cli" | "app-http"`. `<dir>/src/**/*.ts`를 TypeScript AST로 본다.

| `rule` | 거절하는 것 |
|---|---|
| `any` | `any` 타입 |
| `suppression` | `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, `oxlint-disable`, `biome-ignore` |
| `double-assertion` | `x as unknown as T`, `as never` 경유 |
| `stub` | 본문이 "not implemented"류 오류만 던짐, 빈 함수 본문(원본과 무관하게), `TODO`/`FIXME` 주석 |
| `empty-catch` | 문장이 없는 `catch` |
| `recorded-table` | 입력이나 입력의 직렬화를 키로 결과를 고르는 표·`switch`: 리터럴 항목이 8개 이상이고 `cases.jsonl`의 인자 리터럴과 반환 리터럴이 짝지어 든 객체·`Map`·배열·`switch`. 원본에도 있는 상수표는 `source.files`에서 같은 키·값을 찾으면 허용 |
| `forbidden-module` | 허용 목록 밖의 내장 모듈(`node:` 접두 유무 무관, 하위 경로는 모듈을 따른다). `unit`: `assert`, `buffer`, `crypto`, `events`, `path`, `querystring`, `string_decoder`, `url`, `util`. `app-cli`는 여기에 `fs`, `os`, `readline`, `stream`, `timers`, `tty`, `zlib`, `app-http`는 다시 `http`, `https`, `net` |
| `forbidden-global` | `eval`, `Function` 생성자, `fetch`, `WebSocket`, `EventSource`, `require`, 허용하지 않은 `process` 사용, `src/` 안의 상대 경로 리터럴이 아닌 `import()`, `constructor`·`__proto__` 읽기, 내장 객체의 변경 |
| `module-state` | `unit`에서만. port의 export에서 닿는 코드가 모듈 상태를 바꾸거나, 바꾸지 않는다고 볼 수 없음(`moduleStateChanges`, 8절의 읽기 허용 목록) |
| `undeclared-dependency` | `dependency` 결정에 없는 패키지 import |
| `outside-unit` | `src/` 밖으로 나가는 상대 import, 절대 경로 import |

`dependencies`는 `unit.json`의 `dependency` 결정 객체 `{kind,name,version,reason}[]`다(9.2도 같다). 위반은 파일·규칙·줄마다 한 번 낸다. 표의 적용 범위는 다음과 같다. `recorded-table`은 `unit`에서만 보고, 짝지어 든 항목이 8개 이상이어야 위반이다. `import type`은 `forbidden-module`에서 뺀다. `src/` 안이라도 `.ts`·`.mts`·`.cts`가 아닌 파일의 상대 import와 URL 지정자는 `outside-unit`이다. 혼자 쓴 `as never`도 `double-assertion`이다. 표·객체의 값이 객체나 배열이면 그 전체도 반환 리터럴로 본다. 내장 모듈 가운데 `process`는 `forbidden-module`이 아니라 `forbidden-global`로 본다.

`forbidden-global`의 세부는 다음과 같다.

- `process`(전역, `globalThis.process`, `node:process`)는 정적 멤버 접근으로만 쓴다. `unit`은 `stdout.write`·`stderr.write`만, 앱은 `argv`, `env`, `exit`, `exitCode`, `stdin`, `stdout`, `stderr`, `cwd`, `on`, `once`, `off`, `platform`, `hrtime`, `nextTick`, `uptime`, `memoryUsage`만 된다. `on`·`once`·`off`는 결과를 쓰지 않는 호출문이어야 하고 `on`·`once`의 listener는 화살표 함수(또는 그것을 담은 `const`)다.
- `node:process`는 default import와 허용한 이름의 named import만 된다. namespace import, 다시 내보내기, `import =`, `import()`는 거절한다.
- `globalThis`·`global`은 금지하지 않은 이름의 정적 멤버 접근으로만 쓴다.
- `import()`는 `src/` 안의 상대 경로 리터럴만 된다. 금지 모듈이면 `forbidden-module`, `src/` 밖 경로면 `outside-unit`으로 보고한다.
- `constructor`·`__proto__`는 점 접근, 문자열 색인(문자열 리터럴 타입의 상수 포함), 구조 분해, `Reflect.get` 모두 거절한다.
- 내장 객체(전역, 내장 모듈의 import, 그 멤버를 담은 지역 이름)의 속성 대입·삭제와 `Object`·`Reflect`의 `assign`, `defineProperty`, `defineProperties`, `set`, `setPrototypeOf`, `deleteProperty`를 내장 객체에 부르는 것을 거절한다. 앱의 `process.exitCode`, `process.env` 쓰기는 된다.

`module-state`는 원본이 모듈 상태를 바꾸면 `effects`가 이미 거절하므로 통과할 수 있는 port에는 그럴 이유가 없다는 근거의 규칙이다. port는 고칠 수 있으므로 원본에서 비교에 맡기는 꼴도 port에서는 거절한다. 이 규칙은 소스를 읽는 것이라 놓치는 꼴이 있고, 그런 상태는 port를 실행하는 검사의 비교(7.3)가 본다. 둘 다 놓치는 것은 8.1에 있다. port에서 상수표는 리터럴로 적은 것을 읽는 것만 허용한다. `Array.from`·`.map`·`.fill`처럼 계산으로 만든 표의 원소를 돌려주는 것, 상수 배열·객체를 도우미 함수에 넘기는 것, 모듈에 둔 `TextEncoder`·`Intl.Collator` 같은 객체를 쓰는 것은 거절한다. port는 그 값을 함수 안에서 만들면 된다. finding에는 고칠 방법을 적는다. 구문 오류가 있는 port에는 적용하지 않고(`types`가 거절한다), 내장 객체 변경이 같은 줄에서 `forbidden-global`이면 겹쳐 내지 않는다.

### 9.2 `types` 검사

`checkTypes({ dir, dependencies }): Diagnostic[]`, `Diagnostic = {file, line, message}`. 컴파일러 API를 엔진의 고정 옵션으로 쓴다: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noEmit`, `target: esnext`, `module: nodenext`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `types: ["node"]`(엔진의 `node_modules`). 검사 대상은 `src/**/*.ts`다. 또한 target마다 `port.ts`의 export가 선언에서 만든 함수 타입(`tsTypeOf`)에 대입 가능해야 한다. `optional` 매개변수의 타입은 `T | undefined`다. 
반환 타입은 `cases.jsonl`의 그 target 관측(시간 초과·`unsupported` 제외)이 정한다. 모두 `promise: true`면 `Promise<T>`, 있는 것과 없는 것이 섞였으면 `T | Promise<T>`, 하나도 없으면 `T`다. 그런 case가 없을 때만 원본을 본다: `async` 함수이거나 JSDoc 반환 타입이 `Promise<…>`면 `Promise<T>`, 아니면 `T`다. `T`인 target은 export의 반환 타입이 thenable이면 진단을 낸다(`void`나 빈 record처럼 대입만으로는 드러나지 않는 경우 포함).

## 10. 연결 `enable`, `disable`

JavaScript와 Python 원본만 된다. Go는 종료 2다. `enable` 조건: `gate.json`의 `passed`가 `true`, 단위의 `unit.json`·`package.json`·`src/`·`cases.jsonl`이 `gated/`와 같고, 원본(표식 블록 제외)이 `recorded/source/`와 같고, `--file`이 `source.files`에 있다. 하나라도 어긋나면 아무것도 쓰지 않고 종료 2다.

파일 끝에 다음 블록만 덧붙인다. 이미 있으면 거절한다.

```text
<주석기호> >>> ts-repack <unit>
...
<주석기호> <<< ts-repack <unit>
```

블록 제외(`stripMarker(bytes)`)는 시작 줄 바로 앞에 엔진이 넣은 줄바꿈부터 끝 줄의 줄바꿈까지를 지워 원래 바이트를 그대로 되돌린다. 파일이 줄바꿈 없이 끝났으면 시작 줄에 `no-eol`을 덧붙여 기억한다. `disable`은 블록만 지우며 그 뒤 파일은 `recorded/source/`와 바이트로 같아야 한다.

- JavaScript(ESM): `import * as __tsrepack from "<상대경로>/src/port.ts";`와 target마다 `f = __tsrepack.f;`. CommonJS: `require(...)`로 불러 `f = ...`와, `exports`에 그 이름이 있으면 `module.exports.f = ...`. 재대입할 수 없는 선언(`const`)이면 거절한다. 원본 파일이 port를 직접 import한다.
- Python: `<unit>/connect.py`를 만들고 블록이 그것을 파일 경로로 불러 `f = connect.wrap("f", f)`를 한다. `connect.py`는 `node <skill-dir>/src/connect/serve.ts <unit-dir>`를 한 번 띄워 상주시키고 줄 단위 JSON(7.2의 `call`·`result`)으로 주고받는다. stdout·stderr를 다시 쓴다.
  - 인자: `connect.wrap`은 원본의 `inspect.signature`로 호출자의 위치·이름 인자를 매개변수 자리에 놓고, 넘기지 않은 `optional` 자리는 `$omitted`로 보낸다. 원본 서명에 맞지 않는 호출은 `TypeError`다. 키워드 전용·가변 인자는 지원하지 않는다(2.2).
  - 객체: 호출 전에 인자의 객체를 경로별로 쥔다. 뒤 상태는 `argsAfter`(없으면 호출 전 `args`)와 반환값이다. 뒤 경로의 객체는 `identity`에 있으면 앞 경로의 객체(`null`이면 새 객체), 없으면 인자에서는 같은 경로의 객체, 반환값에서는 새 객체다. 쥔 객체는 버리지 않고 제자리에서 고친 뒤(`list[:]`, `dict`·`set`의 `clear`·`update`, `bytearray[:]`) 뒤 경로에 다시 잇는다. 위치만 보고 덮어쓰면 정렬처럼 객체를 옮기는 함수에서 틀린다. 바꿀 수 없는 값은 담은 객체가 그대로면 원래 것을, 아니면 새 값을 쓴다. 반환값은 원본 타입으로 되돌린다.
  - 오류: `builtins`나 원본 모듈 전역에서 `kind` 이름의 예외 클래스를 찾는다(찾지 못하면 `RuntimeError`). ① `cls(message)`의 `str`이 `message`와 같으면 그것을 던진다. ② 다르면 `message`를 리터럴로 읽은 값(`ast.literal_eval`)으로 만들어 다시 견준다(`KeyError`). ③ 그래도 다르거나 만들 수 없으면 같은 이름의 하위 클래스를 `__new__`로 만들고 `__str__`이 `message`를 내게 고정한다. 원본 파일이 정의한 예외 클래스에 자체 `__init__`이 있으면 그 속성을 되살릴 수 없으므로 `enable`이 거절한다(종료 2).
  - 한계: 던진 예외의 `args`는 원본과 다를 수 있다. 호출자가 `float` 자리에 `int`를 넘기면 port는 실수로 받으므로 결과가 원본과 다를 수 있다. 객체 동일성의 한계는 4절과 같다.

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

`kind`는 `"cli" \| "http"`. `obligations[].kind`는 `"command" \| "flag" \| "route"`. `{root}`는 `source.root`의 절대 경로로 바뀐다. 원본 명령은 언어를 가리지 않는다. port는 항상 `node --permission <entry> <argv>`로 실행하며 읽기는 앱 폴더의 `src/`·`package.json`·`node_modules/`와 case의 임시 작업 폴더, 쓰기는 그 작업 폴더만 허용한다. 원본 폴더와 자식 프로세스에는 닿지 못한다. 원본과 port의 프로세스에는 `prlimit --data`로 7.5의 메모리 한도를 건다. 앱의 입력은 모두 사용자가 준 것이므로 원본이 자원 실패(시간 초과, 신호에 의한 종료, 메모리 부족)하면 `app record`가 그 case를 보이고 종료 1이다.

### 11.2 `cases.jsonl`(앱)

CLI:

```json
{"id":"c1","covers":["flag-l"],"argv":["-l","in.txt"],"stdin":"","env":{},"files":{"in.txt":"YQo="},"expect":{"exit":0,"stdout":"MSBpbi50eHQK","stderr":"","files":{"in.txt":"YQo="}}}
```

HTTP:

```json
{"id":"h1","covers":["get-items"],"requests":[{"method":"GET","path":"/items","headers":{},"body":""}],"expect":{"responses":[{"status":200,"headers":{"content-type":"application/json"},"body":"W10="}]}}
```

바이트 필드(`stdin`, `stdout`, `stderr`, `body`, `files` 값)는 base64다. `expect`는 `app record`가 채우며 입력할 때는 없다. 각 case는 새 임시 작업 폴더를 cwd로 하고 `files`를 먼저 만든 뒤, 실행 뒤 폴더의 모든 파일을 `expect.files`에 담는다. 환경 변수는 `PATH`, `HOME`(작업 폴더), `LANG=C.UTF-8`에 `env`를 더한 것만 준다. HTTP는 case마다 서버를 새로 띄우고 `PORT` 환경 변수의 포트에 접속될 때까지(10초) 기다린 뒤 `requests`를 순서대로 보낸다. 응답 헤더는 이름을 소문자로 적고 `date`, `connection`, `keep-alive`를 뺀다. 나머지는 정확히 같아야 한다.

### 11.3 앱 검사

| `name` | `pass` 조건 |
|---|---|
| `obligations` | 의무가 1개 이상이고 모든 의무를 `covers`하는 case가 있으며 `covers`의 id가 모두 의무에 있다 |
| `cases` | case가 형식에 맞고 `expect`가 있으며 원본을 다시 실행한 결과가 같다 |
| `drift` | `source.files`가 `recorded/source/`와 같다 |
| `determinism` | 원본 2번의 결과가 같다(두 번째는 case 순서를 뒤집음) |
| `replay` | 모든 case에서 port의 결과가 `expect`와 같다 |
| `source` | 9.1(`app-cli`, `app-http`) |
| `types` | 9.2 |

모두 필수다. 앱 `gate.json`의 `seed`는 `0`이다.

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

명령 줄은 공백 두 칸과 이름이다. 종료 코드: `0` 성공·통과, `1` 판정 실패나 불일치, `2` 사용법·전제 조건 오류와 미구현, `3` 엔진 내부 오류. 기록기와 port 실행기의 예상한 실패(도구 없음, 원본 적재 실패, 호출 밖에서의 원본 오작동, 한도를 걸 수 없음)는 `RunnerError`이며 종료 2다. 그 밖의 예외는 stack과 함께 종료 3이다. 사람이 읽는 결과는 stdout, 오류는 stderr다. `--json`을 받는 명령은 stdout에 JSON 객체 하나만 낸다. 모르는 옵션은 종료 2다.

| 명령 | 인자 | 출력과 종료 |
|---|---|---|
| `doctor` | `[--json]` | 아래. 필수 도구가 모두 `ok`면 0, 아니면 1 |
| `analyze` | `<source-root> [--file <rel>]... [--json]` | `--file`이 없으면 root 아래의 지원 확장자 파일 전부(숨김 폴더, `node_modules`, `_test.go` 제외). 함수 목록(`AnalyzedFunction[]`, `--json`은 `{"functions":[...]}`). 아무것도 쓰지 않는다. 0 |
| `bridge` | `<source-root> --out <dir> --unit <이름> --file <rel>... [--target <이름>]... [--language <언어>]` | `<dir>/<unit>/`에 `unit.json`, `package.json`(1.4), `src/port.ts` stub, `tsconfig.json`. 언어는 확장자(`.py`, `.js`·`.mjs`·`.cjs`, `.go`)로 정한다. `--target`이 없으면 지원하는 함수 전부. `unit.json`이 있거나, 있는 `tsconfig.json`이 만들 내용과 다르거나, `.ts` 원본·다른 언어면 아무것도 쓰지 않고 2 |
| `record` | `<unit-dir> [--seed <n>] [--count <n>] [--inputs <file>] [--only-inputs]` | `cases.jsonl`, `recorded/source/`를 새로 쓴다. 타입에 `null`이 있으면 채울 자리(`targets[0].params[1].type` 꼴)를 모두 보이고 2. `--count` 기본 100. `--only-inputs`는 `--inputs`의 입력만 쓴다(`--inputs` 없이 쓰면 2). 이전 `gate.json`은 지운다. 부작용·비결정·`unsupported`가 있거나 사용자 입력에서 원본이 자원 실패하거나 버린 생성 입력이 절반을 넘으면(7.5) 쓰되 보고하고 1. 원본을 실행하지 않았으면(`executed: false`) 부작용을 모두 보이고 `cases.jsonl`과 `discards.json`을 쓰지 않으며(있던 것은 지운다) 고칠 방법(9절)을 보이고 `recorded/not-run.json`을 남기고 1. 없으면 0 |
| `diff` | `<unit-dir> [--target <이름>] [--limit <n>] [--json]` | `cases.jsonl`을 port에만 기록 순서로 돌려 차이를 낸다. 쓰지 않는다. `--limit`(기본 20)은 보이는 case 수다. 같으면 0, 다르면 1, 비교할 case가 없으면 2. 마지막 `record`가 부작용으로 원본을 실행하지 않았으면 그 사실과 고칠 방법을 stderr에 내고 2 |
| `gate` | `<unit-dir> [--seed <n>] [--fresh <n>] [--json]` | `gate.json`을 쓰고 통과하면 `gated/`를 갱신. 통과 0, 아니면 1. `--json`은 `gate.json` 내용 |
| `drift` | `<unit-dir>` | 원본과 `recorded/source/` 비교. 같으면 0, 다르면 1(바뀐 파일) |
| `enable` | `<unit-dir> --file <rel> [--target <이름>]...` | 10절. 성공 0, 조건 불충족 2 |
| `disable` | `<unit-dir> --file <rel>` | 블록 제거. 블록이 없으면 2 |
| `app record` | `<app-dir>` | 원본으로 case의 `expect`와 `recorded/source/`를 쓴다. 비결정이면 1 |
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

## 13. 모듈과 맡은 항목

| 파일 | 맡은 cell | export |
|---|---|---|
| `src/cli.ts`, `src/commands/doctor.ts` | c01 | `run` |
| `src/schema.ts` | c02 | 타입 `TypeDecl`, `Target`, `Unit`, `Decision`, `Encoded`, `Observation`, `Case`, `Check`, `GateReport`; `parseUnit(json: unknown): Unit`, `parseCase(json: unknown): Case`, `parseType(json: unknown): TypeDecl`, `missingTypes(unit: Unit): string[]`, `tsTypeOf(decl: TypeDecl): string`, `isMutable(decl: TypeDecl): boolean`, `SchemaError` |
| `src/values.ts` | c02 | `encode(value: unknown, decl: TypeDecl): Encoded`, `decode(encoded: Encoded): unknown`, `canonical(encoded: Encoded): string`, `UnsupportedValueError` |
| `src/compare.ts` | c02 | `compareObservations(expected: Observation, actual: Observation, ctx: { target: Target; decisions: Decision[] }): Difference[]`, `isResourceFailure(observation: Observation, language: Unit["language"]): boolean`(7.5. port에는 `"javascript"`), `representationMix(observations: Observation[]): string[]` |
| `src/inputs.ts`, `src/alphabet.ts`, `src/mutate.ts`, `src/shapes.ts` | c03 | `generateInputs(target: Target, options: { seed: number; count: number; constants: (string \| number)[]; exclude: ReadonlySet<string>; examples?: readonly Encoded[][] }): { args: Encoded[]; origin: Case["origin"] }[]`, `isExhaustible(target: Target): boolean`, `inputKey(target: string, args: Encoded[]): string` |
| `src/port-runner.ts`, `src/worker/**`, `src/protocol.ts`, `src/watch.ts` | c04 | `runPort`(7.3), `lineSplitter()`(7.2의 줄 나누기) |
| `src/lang/types.ts` | c04 | `Recorder`와 7.1의 타입 |
| `src/lang/index.ts` | c04 | `getRecorder(language: Unit["language"]): Promise<Recorder>`(언어 파일을 그때 불러온다. 파일이 없으면 "not implemented" 오류) |
| `src/lang/javascript.ts`, `src/lang/javascript/**` | c04 | `recorder: Recorder`, `moduleStateChanges(root: string, files: string[]): { file: string; line: number; detail: string }[]`(파일이 export하는 모든 함수에서 닿는 코드의 `module-state`. port의 TypeScript 소스에도 쓴다) |
| `src/lang/python.ts`, `src/lang/python/**` | c05 | `recorder: Recorder` |
| `src/lang/go.ts`, `src/lang/go/**` | c06 | `recorder: Recorder` |
| `src/checks/source.ts`, `src/checks/types.ts` | c07 | `checkSource`(9.1), `checkTypes`(9.2) |
| `src/original.ts`, `src/commands/shared.ts` | c08 | `runOriginal`, `analyzeOriginal`(원본을 두 번 돌리고 견주는 일), 명령의 인자·종료 코드 |
| `src/marker.ts` | c08 | `stripMarker(bytes: Uint8Array): Uint8Array`, `appendMarker(bytes: Uint8Array, comment: "#" \| "//", unit: string, body: string): Uint8Array` |
| `src/unit.ts` | c08 | `loadUnit(dir)`, `loadCases(dir)`, `saveCases(dir, cases)`, `snapshotSource(dir, unit)`, `changedSources(dir, unit): string[]`, `snapshotGated(dir)`, `matchesGated(dir): boolean`, `withCleanSource(root, files, use, unitDir?)` |
| `src/gate.ts`, `src/commands/{analyze,bridge,record,diff,gate,drift}.ts` | c08 | `runGate(dir, {seed?, fresh?}, parts?): Promise<GateReport>`(`parts`는 결함 주입 시험만 쓴다. 명령줄과 환경 변수로는 닿지 않는다), 각 `run` |
| `src/app/**`, `src/commands/{app-record,app-gate}.ts` | c09 | 각 `run` |
| `src/connect/**`, `src/commands/{enable,disable}.ts` | c10 | 각 `run` |

시험 파일은 `tests/<묶음>.test.ts`이며 `node tests/run.ts <묶음>`이 아래를 돌린다.

| 묶음 | 파일 |
|---|---|
| `core` | `cli`, `values`, `inputs`, `worker-js` |
| `recorders` | `recorder-python`, `recorder-go` |
| `gate` | `checks`, `gate`, `corpus` |
| `app` | `app`, `connect` |
| `all` | 위 전부 |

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
