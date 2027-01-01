# Python 이식

bridge는 PyO3이며 `enable`로 단위를 제자리에서 켤 수 있다. 타입은 타입 힌트에서 가져온다. 힌트가 없는 매개변수는 기본값의 타입을 따르고, 기본값이 없으면 본문이 그 매개변수를 숫자로 쓸 때 `f64`, 그 밖에는 `serde_json::Value`를 쓴다. 숫자로 쓴 것으로 치는 경우는 다음과 같다. 그 매개변수와의 `-`, `/`, `//`, `**`, 숫자 리터럴과의 비교(`x < 1`), `min`, `max`, `abs`, `round`, `divmod`, `math.*` 호출, float 리터럴 옆의 `*`(`x * 0.5`), 숫자 리터럴 옆의 `+`, 숫자 리터럴 뒤의 `%`. `"ab" * 2`가 문자열을 반복하므로 `x * 2`는 치지 않는다. 피연산자나 호출 인자가 매개변수 이름 그대로일 때만 치며 `(x) - 1`, `-x`, `abs(f(x))`는 치지 않는다. `*args`, `**kwargs`와 제너레이터가 있으면 함수는 Python에 남는다.

## 구문 대응

- **오류**: `raise`는 `Err("ValueError: message")`가 된다. 내장 예외는 이름으로, 원본 자체의 클래스는 bindings가 임포트하는 점 구분 경로(`Err("mypkg.errors.ParseError: message")`)로 쓴다. 생성자가 메시지 아닌 다른 인자를 받거나 인자를 받지 않는 클래스는 `__init__`을 실행하지 않고 만들어 메시지를 출력하며, 그 클래스에 대한 `except`는 그대로 잡는다. 그런 클래스에 자체 `__str__`이 있으면 이름과 모듈이 같은 하위 클래스 하나를 한 번 만들어 재사용해 발생시킨다. `isinstance`와 `except`가 동작하고 오류의 pickle과 복사도 되지만 `type(e) is ParseError`는 거짓이다. `diff`는 메시지가 아니라 예외 타입을 비교하며(`record --messages`로 기록했으면 둘 다 비교한다) bindings에서 나온 `TypeError`(거부된 인자)는 어떤 오류와도 일치하는 것으로 간주한다.
- **`KeyError`의 메시지**: `str(KeyError(m))`은 `repr(m)`이다. `record --messages`는 그 텍스트를 기록하므로 port도 따옴표와 이스케이프까지 `repr`한 메시지를 반환한다(`Err("KeyError: \"line 1: bad key ''\"")`).
- **None**: `Optional[T]`와 `T | None`은 `Option<T>`이며 매개변수마다 `None`의 의미를 정한다. 기본값이 `None`도 리터럴도 아닌 매개변수(`lat=LAT`)도 `Option<...>`이다. 호출자가 생략하면 `None`이고, 명시적 `None`은 `Some(Value::Null)`(`Option<Option<T>>`에서는 `Some(None)`)로 도착하므로 원본이 예외를 내는 곳에서 port도 낼 수 있다.
- **숫자**: Python에서 int는 절대 오버플로하지 않는다. `int`는 `i64`이며 JSON 값 안에서 2**53을 넘는 정수는 `{"$int": "digits"}`로 경계를 넘고, `crate::pynum::Num`은 `i64`를 넘는 정수를 부동소수점으로 바꾼다. 원본이 그대로 통과시키는 정수는 정수로 돌아와야 한다. 정수일 수도 부동소수점일 수도 있는 값은 `f64`나 `serde_json::Value`가 아니라 `crate::pynum::Num`(`true_div`, `modulo`, `max`, `min`)으로 계산한다. 실제 입력에 `i64`면 충분하다는 결정이 입력에 있으면(SKILL.md 입력 결정표의 known-diff 행) `known-diffs.jsonl`의 한 줄이 함수 전체에 대해 이를 밝힌다. `{"fn": "add", "when": "int-beyond-i64", "reason": "..."}`이며 `args`와 `actual`은 없다. 이 줄은 원본의 결과에 `i64` 밖의 int(맞지 않는 `{"$int": "..."}`)가 있거나, 인자에 그런 int가 있어 port가 `OverflowError`로 거부하는 불일치를 설명한다. `record`는 타입이 지정된 `int` 매개변수에 이런 인자 값을 넣으므로, `i64`를 받는 port는 이 줄이 받아들일 때까지 차이를 보고한다.
- **문자열**: `len`, 인덱스와 슬라이스는 코드 포인트를 센다. 바이트 오프셋이 아니라 `chars()`를 쓴다.
- **컬렉션**: `dict`는 삽입 순서를 유지한다(순서가 출력에 도달하는 곳에서는 `indexmap`을 쓴다). 튜플, 집합, 바이트열과 문자열이 아닌 키를 가진 딕셔너리는 `$tuple`, `$set`, `$bytes`, `$dict` 마커로 경계를 넘는다. 집합 순회 순서는 Python의 해싱에서 나오므로 출력 전에 정렬한다.
- **클래스**: 상속 계층은 트레이트와 합성으로, `isinstance` 검사는 열거형으로 바꾼다.

## 함정

- **내림 나눗셈**: `//`는 내림을 하고 `%`는 제수의 부호를 따른다(`-7 // 2`는 `-4`, `-7 % -2`는 `-1`, `-7 % 2`는 `1`이다). Rust는 버림을 수행한다. `Num::modulo`나 명시적인 내림 계산을 쓰며 `rem_euclid`는 제수가 양수일 때만 일치한다.
- **반올림**: `round(2.5)`는 `2`, `round(0.5)`는 `0`(짝수로 반올림)인 반면 Rust의 `round`는 0에서 멀어지는 쪽으로 반올림한다.
- **비교에서의 NaN**: `max(nan, 1, 2)`는 `nan`이다(뒤에 오는 값이 더 크다고 비교되지 않는 한 첫 값이 이긴다). `-0.0 % 1.0`은 `0.0`이다.
- **단독 서로게이트**: `str`은 단독 서로게이트를 담을 수 있지만(`errors="surrogateescape"`에서 나온다) Rust `String`은 담을 수 없다. port가 `String`을 받는 곳(단독, 리스트 안, dict 키, 구조체 필드)에서 bindings는 `TypeError: argument 'a': str holds a lone surrogate, which a Rust String cannot hold`를 발생시키고, `diff`는 원본이 값을 반환한 case를 불일치로 보여 준다. 이런 문자열을 다루려면 매개변수에 힌트를 달지 않거나 `port.rs`에서 `serde_json::Value`로 지정하고 `refresh`를 실행한다. 문자열은 `{"$utf16": [code units]}`로 도착하고, 그 마커를 반환하면 Python이 같은 문자열을 돌려받는다. 상위 서로게이트 코드 포인트 바로 뒤에 하위가 오는 문자열(`"\U00010000"`이 아니라 `chr(0xD800) + chr(0xDC00)`)은 단위에서 되읽으면 다른 문자열이 되므로 recording에서도 `{"$codepoints": [...]}`로 도착한다.
- **문자**: `str.isalpha`는 문자만 받는 반면 Rust의 `char::is_alphanumeric`은 숫자와 그 밖의 것도 받는다. 일반 범주로 원본의 규칙을 맞춘다.
- **`lower`와 `upper`의 유니코드 판**: Python은 자기 판의 표로, Rust는 `char::UNICODE_VERSION`(1.98은 17.0.0)의 표로 바꾼다. 판 사이에 생긴 대소문자 짝에서 답이 갈리고, 절차 3c의 near_inputs가 그런 글자를 넣으므로 `str.lower`나 `str.upper`를 쓰는 단위는 대부분 부딪친다. 기록에 쓰는 Python의 판은 `python3 -c "import unicodedata; print(unicodedata.unidata_version)"`으로 보고, 나중에 생긴 글자를 그대로 둔다. 아래 「대소문자 도우미」를 쓴다.
- **numpy**: `record`는 `np.ndarray` 인자를 생성하지 못한다. 대신 앱을 기록하거나 일반 리스트를 받는 호출자와 함께 함수를 옮긴다. numba, Cython, `@jax.jit` 아래의 코드는 이미 기계어이므로 옮겨도 속도 이득이 거의 없다.
- **시계와 난수**(`time.time`, `datetime.now`, `random`, `uuid.uuid4`): `record --pin-clock`이 이를 고정하며 port는 `src/port/pinned.rs`에서 같은 값을 읽는다. 운영용으로는 `pinned::uuid4(real)`에 실제 생성기를 넘긴다(예: `uuid` crate의 `|| Uuid::new_v4().as_u128()`). 모듈을 임포트하는 동안 만들어지는 UUID에는 `pinned::import_uuid4(real)`을 쓴다. 오래된 `pinned.rs`에 이 함수가 없으면 그 파일을 지우고, 전에 쓴 옵션과 입력(`fuzz`가 남긴 입력 포함)으로 `record --pin-clock`을 다시 실행한다. 그 입력 없이 기록하면 해당 case를 잃는다.

## 대소문자 도우미

Python 3.11(14.0), 3.12(15.0), 3.13(15.1)과 Rust 1.98에서 모든 코드 포인트를 견줘 맞춘 것이다. 쓰는 것만 `port.rs`에 옮긴다.

```rust
/// Cased letters that Python's Unicode does not have yet: they stay, and end a word.
fn cased_later(letter: char) -> bool {
    matches!(
        letter,
        '\u{1c89}'..='\u{1c8a}' | '\u{a7cb}'..='\u{a7cf}' | '\u{a7d2}' | '\u{a7d4}'
            | '\u{a7da}'..='\u{a7dc}' | '\u{10d50}'..='\u{10d65}' | '\u{10d70}'..='\u{10d85}'
            | '\u{16ea0}'..='\u{16eb8}' | '\u{16ebb}'..='\u{16ed3}'
    )
}

fn python_lower(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for part in text.split_inclusive(cased_later) {
        let known = part.trim_end_matches(cased_later);
        out.push_str(&known.to_lowercase());
        out.push_str(&part[known.len()..]);
    }
    out
}

fn python_upper(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for letter in text.chars() {
        // The four existed before, and got their upper case later.
        if cased_later(letter) || matches!(letter, '\u{19b}' | '\u{264}' | '\u{a7d3}' | '\u{a7d5}')
        {
            out.push(letter);
        } else {
            out.extend(letter.to_uppercase());
        }
    }
    out
}
```

- Python 3.14(16.0)에서는 `cased_later`가 `a7ce`~`a7cf`, `a7d2`, `a7d4`, `16ea0`~`16eb8`, `16ebb`~`16ed3`이고 `python_upper`의 넷은 `a7d3`, `a7d5` 둘이다.
- 그 밖의 판이나 다른 메서드(`casefold`, `title`, `isalpha` 등)는 모든 코드 포인트의 결과를 찍는 작은 Rust 프로그램의 출력과 `chr(n)`의 결과를 견줘 다른 글자를 구한다.
- 남는 차이: 대문자 시그마 `Σ` 바로 옆에 판 사이에 생기거나 성질이 바뀐 결합 부호류나 `ʕ`가 오면 `python_lower`의 `σ`와 `ς`가 다를 수 있다(3.12에서 그런 글자 90개). 남은 차이로 반환에 적는다.

## 기록

- `record <crate> --from-tests -- pytest`는 테스트 스위트가 단위에 보내는 모든 호출을 기록한다.
- 타입이 없는 코드: 기록된 case 네 개 중 하나마다 정수 값을 int로 전달하며, 이것이 `f64` port의 문제를 드러낸다.
