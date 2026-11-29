# TypeScript·JavaScript 이식

bridge는 napi-rs(또는 wasm-bindgen)이며 `enable`로 단위를 제자리에서 켤 수 있다. 타입은 TS 주석, JSDoc이나 같은 위치의 `.d.ts`에서 가져오며 `bridge` 이후 `port.rs`에 들어간다. 생성된 도우미는 `src/js.rs`에, 단위가 문자열 오프셋을 다룰 때는 `src/utf16.rs`에도 놓인다.

## 구문 대응

- **오류**: `throw`는 `Err`가 된다. `Err("TypeError: message")`는 내장 오류(`TypeError`, `RangeError`, `SyntaxError`, `ReferenceError`, `URIError`, `EvalError`)에 대해 해당 클래스를 던지고, 그 밖의 텍스트는 그 메시지를 가진 일반 `Error`를 던진다. `diff`는 두 throw가 모두 발생하면 일치로 간주하므로 호출자가 읽는 곳에서는 클래스와 메시지를 직접 맞춘다.
- **undefined와 null**: `T | undefined`, `T | null`과 기본값이 있는 모든 매개변수는 `Option<T>`이다. `serde_json::Value` 안에서 `undefined`는 `{"$undefined": true}` 마커이며 `js::undefined()`로 만들고 `js::is_undefined`로 검사한다.
- **숫자**: `number`는 `f64`이다. 비트 연산자는 `i32`로(`>>>`는 `u32`로) 자르므로 명시적으로 변환한다. NaN, 무한대와 `-0`은 `{"$num": "NaN"}` 마커로 경계를 넘는다.
- **문자열**: JS는 UTF-16 코드 단위로, Rust `str`은 UTF-8 바이트로 인덱싱한다. 모든 오프셋, 길이와 슬라이스에 `src/utf16.rs`를 쓴다. 서로게이트 쌍을 자를 수 있는 부분 문자열은 `String`이 아니라 `js::utf16_string(utf16::slice_units(..))`로 돌려보낸다.
- **컬렉션**: `Map`, `Set`과 객체 키는 삽입 순서를 유지한다. 순서가 출력에 도달하는 곳에서는 `indexmap`을 쓰고 `delete`에는 `remove`가 아니라 `shift_remove`를 쓴다. 정수 모양의 객체 키는 숫자 순서대로 먼저 온다(`Object.keys({b: 1, 2: 1, a: 1, 1: 1})`은 `["1", "2", "b", "a"]`이다).
- **클래스**: 상속 계층은 트레이트와 합성으로, `instanceof` 검사는 열거형으로 바꾼다. 함수나 `RegExp` 매개변수가 있으면 함수는 JS에 남는다.

## 함정

- **숫자 출력**: `${n}`은 `1e+21`, `1e-7`, 그리고 `-0`에 대해 `0`을 내므로 절대 `{}`가 아니라 `js::number_to_string`을 쓴다.
- **반올림**: `Math.round(-2.5)`는 `-2`이고 Rust의 `round`는 `-3`을 내므로 `js::math_round`를 쓴다. `(2.5).toFixed(0)`은 `"3"`이지만 Rust의 `{:.0}`은 짝수로 반올림한다.
- **`parseInt`**는 접두사를 읽고(`parseInt("12px")`는 12이다) 비교자 없는 **`sort`**는 문자열로 비교한다(`[10, 9, 1]`은 `[1, 10, 9]`로 정렬된다). NaN을 반환할 수 있는 비교자에는 `js::sort`가 필요하다.
- **정규식**: `u` 없는 `/i`는 비-ASCII 문자를 ASCII 문자와 절대 일치시키지 않지만 Rust의 `(?i)`는 일치시킨다(`ſ`와 `s`, 켈빈 기호와 `k`). `(?i-u)`로 쓴다. 전후방 탐색, 역참조와 `y` 플래그에는 `fancy-regex`가 필요하며 `d` 플래그와 `lastIndex`는 UTF-16 오프셋이다.
- **단독 서로게이트**: JS 문자열은 이를 담을 수 있지만 Rust `String`은 담을 수 없다. 생성된 가드는 그런 인자를 변경하는 대신 `TypeError`를 던지므로 이를 차이로 보고한다.
- **`Intl`, `localeCompare`, `normalize`, `toLocale*`**는 V8의 ICU 데이터 위에서 실행된다. ICU4X crate가 이를 다루지만 경계에서 다르다(V8은 ICU4X가 하나로 두는 가타카나 복합어를 분리한다). CJK, 태국어와 악센트가 있는 입력을 기록한다.
- **`Date.parse`와 `new Date(string)`**은 어떤 crate도 똑같이 파싱하지 않는 형식을 허용하고 시간대 없는 날짜-시각을 로컬 시각으로 읽으므로 데이터에 들어 있는 형식만 옮긴다.
- **`URL`, `URLSearchParams`**: `url` crate가 같은 WHATWG 표준을 따른다. `atob`는 먼저 검증하고 `btoa`는 Latin-1을 받으며 `TextDecoder`는 잘못된 UTF-8을 치환하고 BOM을 제거한다.
- **시계와 난수**(`Date.now()`, `new Date()`, `Math.random`): `record --pin-clock`이 이를 고정하며 port는 `src/port/pinned.rs`에서 같은 값을 읽는다.

## 기록

- `record <crate> --from-tests -- npx jest`(임의의 러너)는 테스트 스위트가 보내는 호출을 기록한다. 함수 선언이 아닌 내보내기(`export const f = () => ...`)는 포착되지 않음으로 표시된다.
- Node가 직접 실행하지 못하는 TS(확장자 없는 임포트, 경로 별칭): `--module dist/x.mjs`로 빌드 출력에서 기록하거나 `--node-arg=--import=tsx`를 전달한다.
