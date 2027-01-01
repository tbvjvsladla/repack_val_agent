# TypeScript·JavaScript 이식

bridge는 napi-rs(또는 wasm-bindgen)이며 `enable`로 단위를 제자리에서 켤 수 있다. 타입은 TS 주석, JSDoc이나 같은 위치의 `.d.ts`에서 가져오며 `bridge` 이후 `port.rs`에 들어간다. 생성된 도우미는 `src/js.rs`에, 단위가 문자열 오프셋을 다룰 때는 `src/utf16.rs`에도 놓인다. 인자나 결과에 필요한 함수가 없으면 `bridge`는 `src/js.rs`를 만들지 않는다. 그런 crate에서 아래의 `js::` 도우미를 쓰려면 빈 파일로 만들고 `rust-anything refresh <crate>`를 실행한 뒤 `port.rs`에 `use crate::js;`를 더한다.

## 구문 대응

- **오류**: `throw`는 함수뿐 아니라 생성자와 메서드에서도 `Err`가 된다. 내장 오류는 원본의 클래스를 접두사로 반환한다. `Err("RangeError: negative step")`은 메시지가 `negative step`인 `RangeError`를 던진다(`TypeError`, `SyntaxError`, `ReferenceError`, `URIError`, `EvalError`, 그리고 내부 오류 없이 던져지는 `AggregateError`도 같다). `Err("Error: text")`와 그냥 `Err("text")`는 둘 다 메시지가 `text`인 일반 `Error`를 던진다. 원본 자체의 클래스에는 텍스트만 반환한다. port는 일반 `Error`를 던지고 `diff`는 이를 받아들인다. 내장 오류의 하위 클래스(`class ParseError extends SyntaxError`)에는 내장 오류 접두사(`Err("SyntaxError: text")`)도 된다. 메시지는 글자 그대로 옮긴다. `diff`는 텍스트만 다른 case에 `error wording only`를 붙이고, `record --messages`로 기록한 단위는 그 case에서 실패한다.
- **undefined와 null**: `T | undefined`, `T | null`과 기본값이 있는 모든 매개변수는 `Option<T>`이다. `serde_json::Value` 안에서 `undefined`는 `{"$undefined": true}` 마커이며 `js::undefined()`로 만들고 `js::is_undefined`로 검사한다.
- **숫자**: `number`는 `f64`이다. 비트 연산자는 `i32`로(`>>>`는 `u32`로) 자르므로 명시적으로 변환한다. NaN, 무한대와 `-0`은 `{"$num": "NaN"}` 마커로 경계를 넘는다.
- **문자열**: JS는 UTF-16 코드 단위로, Rust `str`은 UTF-8 바이트로 인덱싱한다. 모든 오프셋, 길이와 슬라이스에 `src/utf16.rs`를 쓴다. 서로게이트 쌍을 자를 수 있는 부분 문자열은 `String`이 아니라 `js::utf16_string(utf16::slice_units(..))`로 돌려보낸다.
- **컬렉션**: `Map`, `Set`과 객체 키는 삽입 순서를 유지한다. 순서가 출력에 도달하는 곳에서는 `indexmap`을 쓰고 `delete`에는 `remove`가 아니라 `shift_remove`를 쓴다. 정수 모양의 객체 키는 숫자 순서대로 먼저 온다(`Object.keys({b: 1, 2: 1, a: 1, 1: 1})`은 `["1", "2", "b", "a"]`이다).
- **클래스**: 상속 계층은 트레이트와 합성으로, `instanceof` 검사는 열거형으로 바꾼다. 함수 매개변수가 있으면 함수는 JS에 남는다.
- **RegExp**: `RegExp` 매개변수나 결과는 port에서 `js::RegExp { source, flags }`이며 `{"$regexp": {"source": "a+", "flags": "g"}}`로 경계를 넘는다(`docs/types.md`). 고른 엔진으로 컴파일한다. `bridge`는 `new RegExp`에 닿는 매개변수마다 비용을 출력한다.

## 함정

- **숫자 출력**: `${n}`은 `1e+21`, `1e-7`, 그리고 `-0`에 대해 `0`을 내므로 절대 `{}`가 아니라 `js::number_to_string`을 쓴다.
- **반올림**: `Math.round(-2.5)`는 `-2`이고 Rust의 `round`는 `-3`을 내므로 `js::math_round`를 쓴다. `(2.5).toFixed(0)`은 `"3"`이지만 Rust의 `{:.0}`은 짝수로 반올림한다.
- **`parseInt`**는 접두사를 읽고(`parseInt("12px")`는 12이다) 비교자 없는 **`sort`**는 문자열로 비교한다(`[10, 9, 1]`은 `[1, 10, 9]`로 정렬된다). NaN을 반환할 수 있는 비교자에는 `js::sort`가 필요하다.
- **정규식**: `u` 없는 `/i`는 비-ASCII 문자를 ASCII 문자와 절대 일치시키지 않지만 Rust의 `(?i)`는 일치시킨다(`ſ`와 `s`, 켈빈 기호와 `k`). `(?i-u)`로 쓴다. 전후방 탐색, 역참조와 `y` 플래그에는 `fancy-regex`가 필요하며 `d` 플래그와 `lastIndex`는 UTF-16 오프셋이다.
- **단독 서로게이트**: JS 문자열은 이를 담을 수 있지만 Rust `String`은 담을 수 없다. 생성된 가드는 그런 인자를 변경하는 대신 `TypeError`를 던지므로 이를 차이로 보고한다.
- **객체 키가 제어 문자 한 글자**: Node 24.15의 `JSON.parse`는 키 `"\\"`를 가진 같은 꼴의 객체가 앞서 있었으면 `{"\n":1}`의 키를 `"\\"`로 읽는다. 엔진이 답을 옮길 때 이것에 걸리면 원본의 기대값이 `{"\\":1}`이고 port는 `{"\n":1}`인 차이로 나온다. 원본을 `node`에서 직접 불러 키가 제어 문자인지 확인하고, 맞으면 port를 고치지 않고 그 입력과 확인한 결과를 반환에 적는다.
- **유니코드 판**: `node -p process.versions.unicode`가 `char::UNICODE_VERSION`(Rust 1.98은 17.0.0)과 같으면 `toLowerCase`·`toUpperCase`는 `to_lowercase`·`to_uppercase`와 같다(Node 24.15에서 모든 코드 포인트로 확인). 다르면 판 사이에 바뀐 글자에서 답이 다르다. 맞출 입력의 범위 밖이므로 두 판과 함께 반환에 적는다.
- **`Intl`, `localeCompare`, `normalize`, `toLocale*`**는 V8의 ICU 데이터 위에서 실행된다. ICU4X crate가 이를 다루지만 경계에서 다르다(V8은 ICU4X가 하나로 두는 가타카나 복합어를 분리한다). CJK, 태국어와 악센트가 있는 입력을 기록한다.
- **`Date.parse`와 `new Date(string)`**은 어떤 crate도 똑같이 파싱하지 않는 형식을 허용하고 시간대 없는 날짜-시각을 로컬 시각으로 읽으므로 데이터에 들어 있는 형식만 옮긴다.
- **`URL`, `URLSearchParams`**: `url` crate가 같은 WHATWG 표준을 따른다. `atob`는 먼저 검증하고 `btoa`는 Latin-1을 받으며 `TextDecoder`는 잘못된 UTF-8을 치환하고 BOM을 제거한다.
- **시계와 난수**(`Date.now()`, `new Date()`, `Math.random`): `record --pin-clock`이 이를 고정하며 port는 `src/port/pinned.rs`에서 같은 값을 읽는다.

## 기록

- `record <crate> --from-tests -- npx jest`(임의의 러너)는 테스트 스위트가 보내는 호출을 기록한다. 함수 선언이 아닌 내보내기(`export const f = () => ...`)는 포착되지 않음으로 표시된다.
- `record`는 `.ts` 소스를 번들 없이 그대로 실행한다. resolve 훅이 번들러는 허용하고 Node는 허용하지 않는 것을 따라간다. 확장자 없는 임포트, `./x.ts`를 가리키는 `./x.js`, 폴더의 `index` 파일, tsconfig `paths` 별칭(내보낸 파일마다 가장 가까운 `tsconfig.json`에서, 그 `baseUrl`과 상대 경로로 `extends`한 설정 포함), 이름으로 부르는 워크스페이스 패키지(`src/`가 있으면 그곳)가 해당한다. recording의 지문과 `gate`의 `size`도 같은 임포트를 따라간다.
- 번들은 Node 자체가 실행하거나 해석하지 못하는 것에만 필요하다. JSX(`.tsx`), 데코레이터, CSS 같은 에셋 임포트, 패키지(`@tsconfig/...`)나 이름이 `tsconfig.json`이 아닌 파일을 `extends`해서만 오는 `paths`, `paths` 없이 `baseUrl`로 해석되는 bare 임포트가 해당한다. 이때는 `--module dist/x.mjs`로 빌드에서 기록하거나 `--node-arg=--import=tsx`를 전달한다. `record`는 그 파일을 실행하지만 오래됨은 TS 소스로 판정하므로 `record`할 때마다 먼저 다시 빌드한다.
- 타입 제거가 `enum` 같은 구문을 거부하면 `record`가 `--experimental-transform-types`로 다시 시도한다. `paths` 집합은 단위 전체에 대해 합쳐진다. tsconfig 두 개가 같은 패턴을 정의하면 첫 번째 export의 대상이 모든 파일에 적용된다. 워크스페이스 패키지 이름은 `exports`나 `main`이 아니라 패키지의 `src/`(없으면 폴더) 아래 `index`로 해석되므로, 선언된 진입점을 확인하고 다르면 그 파일에서 기록한다. 상대 `.js` 임포트는 `.ts`보다 이미 있는 옆의 `.js`를 먼저 불러오므로 그런 빌드 출력은 최신이거나 없어야 한다.
- 매개변수 타입마다 무엇을 뽑는지, `record --messages`가 port의 일치 조건을 어떻게 바꾸는지는 `rust-anything explain inputs`와 `explain messages`에 있다. 실제 도메인이 선언된 타입보다 작으면(`new RegExp`에 닿는 `string`) 타입을 좁히거나 `--inputs`와 `fuzz --generator <command>`로 실제 데이터를 더한다. 원본의 타입을 바꾸는 것은 수정 허용 경로 안에서만 한다.

## bridge 종류

napi는 Node에서 옮기고 측정하기 위한 것이다. `record`, `diff`, `bench`, `gate`가 거기서 실행한다. 브라우저에서도 도는 라이브러리는 wasm-bindgen으로 출하한다. `port.rs` 하나가 둘 다에 쓰인다. napi로 옮기고 gate한 뒤 `bridge <repo> <unit> --kind wasm --name <crate>-wasm`을 실행하고, `src/port.rs`를 그 crate로 복사한 다음 `refresh`를 실행한다. 단위에 어느 쪽이 맞는지는 `bridge`가 알려 준다.

## 어댑터와 guard

공개 API가 함수, 클래스, 팩토리로 만든 옵션 객체를 받는 라이브러리는 어댑터를 통해 bridge한다. 어댑터는 라이브러리를 호출하는, 평범한 데이터를 받는 함수들로 된 작은 TS 파일이다(`transform(value: string, spec: MaskSpec): string`을 내보내는 `adapter/mask.ts`). 어댑터와 guard 파일은 입력의 수정 허용 경로에 있을 때만 만든다. 어댑터의 입력 검사는 옮기지 않아도 된다. 옆의 guard 모듈 `<file>.guard.js`(또는 `.cjs`, `.mjs`, `.ts`, `.mts`, `.cts`)에 두고, export마다 이름과 매개변수가 같은 함수 하나를 내보낸다. 이 함수는 어댑터가 거부하는 입력에서 예외를 던지고 그 밖에는 아무것도 반환하지 않는다.

```js
// adapter/mask.guard.js
export function transform(value, spec) {
  if (typeof value !== 'string') throw new TypeError(`transform: value must be a string`)
}
```

어댑터가 guard를 먼저 호출하므로(`import * as guard from './mask.guard.js'` 뒤 `guard.transform(value, spec)`) recording에 guard의 오류가 담긴다. 생성된 `index.cjs`도 Rust를 부르기 전에 같은 함수를 호출하므로 port는 통과한 입력만 보며 검사나 그 메시지를 되풀이하지 않는다. `bridge`와 `refresh`는 파일을 이름으로 찾고 알림에 적는다. guard에 같은 이름의 함수가 없는 export는 그대로 호출된다. `index.cjs`는 crate 기준 상대 경로로 저장소의 guard를 불러오므로 둘 다 제자리에 둔다(`package`는 이를 복사하지 않는다). `.ts` guard에는 타입을 제거하는 Node(22.18+ 또는 23.6+)가 필요하다.

## 도메인 선언

`record`, `fuzz`, `gate`의 held-out 단계는 각 매개변수의 선언된 타입에서 입력을 뽑는다. port가 그 일부에서만 원본과 일치하면 될 때(호출자가 `new RegExp`에 넘길 수 있는 모든 문자열이 아니라 라이브러리가 스스로 만드는 패턴) `rust-anything.json`에 선언한다.

```json
"domain": {
  "params": { "transform": { "pattern": ["\\d+", "[a-z]+", { "$regexp": { "source": "x", "flags": "g" } }] } },
  "generator": "node gen/inputs.mjs"
}
```

- `params`: 함수와 매개변수마다 받을 값으로, 기록된 값의 형식으로 쓴다(마커 포함). 생성된 case는 그 인자를 목록에서 뽑고, held-out 입력은 그 인자를 기록된 그대로 두고 나머지를 바꾼다.
- `generator`: `fuzz --generator`가 받는 것처럼 `record --inputs` 형식으로 입력을 출력하는 명령(`RUST_ANYTHING_SEED`와 `RUST_ANYTHING_CASES`가 설정된다). `record`, `fuzz`(`--generator`를 주지 않은 경우), held-out 단계에서 내장 생성기를 대신한다.

`record`, `fuzz`, `gate`는 어떤 도메인 안에서 뽑았는지 출력하므로 좁힌 검사가 전체 검사로 읽히지 않는다. `--inputs`의 줄은 그대로 기록된다. 도메인을 좁히면 port가 작아지지만 그 밖에 대해서는 아무것도 약속하지 않는다. 이것은 제품 결정이므로 입력에 도메인이 있을 때만 선언하고(SKILL.md 입력 결정표의 판정 완화 행), 반환에 좁힌 범위를 적는다.

## 한 번만 컴파일하는 옵션

옵션이 많은 함수(같은 `spec`으로 수천 번 불리는 `transform(value, spec)`)는 호출마다 옵션을 다시 만든다. 대신 port에 핸들을 둔다.

```rust
pub struct Spec { /* the compiled options: regexes, tables */ }
pub fn compile_spec(spec: serde_json::Value) -> Result<Spec, String> { ... }
pub fn transform(value: String, spec: &Spec) -> Result<String, String> { ... }
```

인자 하나를 받아 `T`를 반환하는 `pub fn compile_<name>` 옆에 `name: &T` 매개변수가 있으면 `refresh`가 핸들을 생성한다(napi 전용). `index.cjs`는 `spec` 객체마다 한 번만 컴파일하고, 그 객체를 키로 하는 `WeakMap`에 핸들을 보관해 이후 호출에 넘긴다. JS API, recording, `diff`는 바뀌지 않는다(기록된 case마다 자기 객체가 있다). 핸들의 키는 객체의 동일성이다. 첫 호출 뒤에 바뀐 옵션 객체는 처음 핸들을 유지하므로, 옵션을 제자리에서 바꾸는 호출자는 새 객체를 넘겨야 한다. wasm crate와 async 함수는 여전히 호출마다 옵션을 변환한다.
