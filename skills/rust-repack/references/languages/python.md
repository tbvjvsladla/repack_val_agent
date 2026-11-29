# Python 이식

bridge는 PyO3이며 `enable`로 단위를 제자리에서 켤 수 있다. 타입은 타입 힌트에서 가져온다. 힌트가 없는 매개변수는 기본값의 타입을 따르고, 기본값이 없으면 본문이 그 매개변수로 산술 연산을 할 때 `f64`, 그 밖에는 `serde_json::Value`를 쓴다. `*args`, `**kwargs`와 제너레이터가 있으면 함수는 Python에 남는다.

## 구문 대응

- **오류**: `raise`는 `Err("ValueError: message")`가 된다. 내장 예외는 이름으로, 원본 자체의 클래스는 bindings가 임포트하는 점 구분 경로(`Err("mypkg.errors.ParseError: message")`)로 쓴다. `diff`는 메시지가 아니라 예외 타입을 비교하며 bindings에서 나온 `TypeError`(거부된 인자)는 어떤 오류와도 일치하는 것으로 간주한다.
- **None**: `Optional[T]`와 `T | None`은 `Option<T>`이며 매개변수마다 `None`의 의미를 정한다.
- **숫자**: Python에서 int는 절대 오버플로하지 않는다. `int`는 `i64`이며 JSON 값 안에서 2**53을 넘는 정수는 `{"$int": "digits"}`로 경계를 넘고, `crate::pynum::Num`은 `i64`를 넘는 정수를 부동소수점으로 바꾼다. 원본이 그대로 통과시키는 정수는 정수로 돌아와야 한다. 정수일 수도 부동소수점일 수도 있는 값은 `f64`나 `serde_json::Value`가 아니라 `crate::pynum::Num`(`true_div`, `modulo`, `max`, `min`)으로 계산한다.
- **문자열**: `len`, 인덱스와 슬라이스는 코드 포인트를 센다. 바이트 오프셋이 아니라 `chars()`를 쓴다.
- **컬렉션**: `dict`는 삽입 순서를 유지한다(순서가 출력에 도달하는 곳에서는 `indexmap`을 쓴다). 튜플, 집합, 바이트열과 문자열이 아닌 키를 가진 딕셔너리는 `$tuple`, `$set`, `$bytes`, `$dict` 마커로 경계를 넘는다. 집합 순회 순서는 Python의 해싱에서 나오므로 출력 전에 정렬한다.
- **클래스**: 상속 계층은 트레이트와 합성으로, `isinstance` 검사는 열거형으로 바꾼다.

## 함정

- **내림 나눗셈**: `//`는 내림을 하고 `%`는 제수의 부호를 따른다(`-7 // 2`는 `-4`, `-7 % -2`는 `-1`, `-7 % 2`는 `1`이다). Rust는 버림을 수행한다. `Num::modulo`나 명시적인 내림 계산을 쓰며 `rem_euclid`는 제수가 양수일 때만 일치한다.
- **반올림**: `round(2.5)`는 `2`, `round(0.5)`는 `0`(짝수로 반올림)인 반면 Rust의 `round`는 0에서 멀어지는 쪽으로 반올림한다.
- **비교에서의 NaN**: `max(nan, 1, 2)`는 `nan`이다(뒤에 오는 값이 더 크다고 비교되지 않는 한 첫 값이 이긴다). `-0.0 % 1.0`은 `0.0`이다.
- **문자**: `str.isalpha`는 문자만 받는 반면 Rust의 `char::is_alphanumeric`은 숫자와 그 밖의 것도 받는다. 일반 범주로 원본의 규칙을 맞춘다.
- **numpy**: `record`는 `np.ndarray` 인자를 생성하지 못한다. 대신 앱을 기록하거나 일반 리스트를 받는 호출자와 함께 함수를 옮긴다. numba, Cython, `@jax.jit` 아래의 코드는 이미 기계어이므로 옮겨도 속도 이득이 거의 없다.
- **시계와 난수**(`time.time`, `datetime.now`, `random`): `record --pin-clock`이 이를 고정하며 port는 `src/port/pinned.rs`에서 같은 값을 읽는다.

## 기록

- `record <crate> --from-tests -- pytest`는 테스트 스위트가 단위에 보내는 모든 호출을 기록한다.
- 타입이 없는 코드: 기록된 case 네 개 중 하나마다 정수 값을 int로 전달하며, 이것이 `f64` port의 문제를 드러낸다.
