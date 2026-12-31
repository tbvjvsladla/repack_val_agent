# Swift 이식

단위는 Swift 파일의 최상위 함수이다(메서드와 `extension` 안의 함수는 아니다). bridge는 C ABI 위의 JSON 디스패처이다. 생성된 `swift/<Crate>.swift`가 각 함수를 원래 레이블, 기본값, `throws`와 함께 다시 선언하고, `swift/<Crate>Native/`의 C 모듈(`module.modulemap`과 헤더)을 통해 Rust에 닿는다. `shadow`, `--batch`, `profile`은 아직 없다. `diff`가 통과하면 원본 파일 대신 래퍼를 `-I swift`와 `-L swift`(또는 SwiftPM system-library 타깃)로 타깃에 컴파일해 넣는다. 클로저, `inout`, 가변 인자, 제네릭, `async`, `rethrows`, 튜플, `Set`, `Character`, `UInt`/`UInt64`, Foundation 타입(`Date`, `Data`, `URL`), 프로젝트 자체의 구조체·클래스·열거형은 Swift에 남긴다. `swiftc`(Xcode 또는 Swift 5.9+ toolchain)가 필요하다.

## 구문 대응

- **오류**: Swift는 값을 던지며 `record`는 `String(describing: error)`와 오류의 타입 이름을 기록한다. `ScoreError.outOfRange(150)`은 타입 `ScoreError`의 `outOfRange(150)`으로 기록된다. 같은 텍스트를 반환한다(`Err(format!("ScoreError: outOfRange({n})"))`). 래퍼는 `typeName`과 `message`를 가진 `<Crate>Error`를 던지므로 `ScoreError` 자체를 잡는 코드는 대신 그것을 잡아야 한다. 호출자를 바꿔야 하는 이 차이는 반환에 적는다.
- `diff`는 기본으로 타입과 텍스트를 비교한다. `record --no-messages`를 쓰면 타입과, 기록된 설명에서 파싱할 수 있는 열거형 case를 검사한다. `First failure` 같은 사용자 정의 설명이면 타입 검사만 남는다.
- **트랩**: Swift는 `Int` 오버플로, `nil`에 대한 `!`, 범위를 벗어난 인덱스, 범위를 벗어난 `Double`의 `Int(x)`, 0 나누기에서 프로그램을 멈춘다. `record`는 이런 case를 트랩(`"error_type": "trap"`)으로 남긴다. crate는 release에서 `overflow-checks = true`로 빌드되므로 `a + b`는 오버플로에서 패닉하고, 래퍼는 Rust 패닉을 `fatalError`로 바꾼다. `diff`는 트랩을 트랩과 비교한다. Swift가 `+`를 쓰는 곳에 `wrapping_add`를 쓰지 않는다. `&+`, `&-`, `&*`는 래핑된다.
- **숫자**: `Int`, `Int32`와 그 밖의 부호 있는 폭과 좁은 폭은 port에서 `i64`이며, 선언된 폭에 맞지 않는 입력은 기록되지 않는다. `Float`은 port에서 `f64`이지만 Swift는 단정밀도로 계산하므로 `f32`로 계산한 뒤 넓힌다. `1 << 70`은 Swift에서 `0`이고 Rust에서는 패닉이므로 `checked_shl(n).unwrap_or(0)`을 쓴다.
- **옵셔널과 컬렉션**: `T?`는 `Option<T>`, `[T]`는 `Vec<T>`, `[String: T]`는 `serde_json::Value`이다. `Dictionary`는 실행마다 다른 순서로 순회한다. 결과는 키를 정렬해 기록하므로 port는 어떤 순서로 만들어도 되지만, 순회 순서를 반환하는 코드(`Array(d.keys)`)는 실행마다 다른 답을 낸다.

## 함정

- **자소**: `String.count`, 인덱스, `prefix`, `reversed`, `first`는 자소 클러스터 단위로 동작한다(`"👍🏽".count`와 `"e\u{301}".count`는 1이다). `chars()`가 아니라 `unicode-segmentation`의 `graphemes(true)`로 센다. `==`는 정준 동등성을 비교하므로(`"é" == "e\u{301}"`은 참) NFC 형태로 비교한다(`unicode-normalization`).
- **대소문자 변환**: `lowercased()`는 각 문자를 개별적으로 매핑하고 어말 시그마 규칙이 없지만(`"ΣΑΣ"`가 `"σασ"`가 된다), Rust의 `str::to_lowercase`는 단어 끝에 `ς`를 쓴다. 대신 `chars().flat_map(char::to_lowercase)`를 모은다.
- **Double의 텍스트 변환**: `"\(x)"`와 `String(x)`는 같은 값으로 되읽히는 가장 짧은 숫자를 출력한다. 정수 값에는 `.0`을 붙이고(`1.0`), 1e16 이상과 1e-4 미만에서는 지수를 쓰며(`1e+16`, `1e-05`), `inf`, `-inf`, `nan`을 출력한다. Rust의 `{}`는 `1`, `10000000000000000`, `0.00001`을 출력하므로 규칙을 직접 풀어 쓰고, 정수 값과 아주 작거나 큰 값을 기록한다.
- **분할**: `split(separator: " ")`는 문자 전체를 비교하므로 뒤에 결합 기호가 붙은 공백은 구분자가 아니며, 빈 조각은 버려진다.
- **시계와 난수**(`Date()`, `.random(in:)`, `UUID()`): `--pin-clock`은 Swift를 다루지 않으므로 시각과 시드를 매개변수로 전달한다.
