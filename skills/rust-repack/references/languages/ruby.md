# Ruby 이식

bridge는 같은 모듈을 정의하는 magnus 확장이다. 타입은 YARD 태그(`@param name [String, nil]`)에서 가져온다. 태그가 없는 매개변수는 기본값의 타입을 따르고, 기본값이 없으면 본문이 그 매개변수로 산술 연산을 할 때 `f64`, 그 밖에는 `serde_json::Value`를 쓴다. `*args`, `**options`, 블록과 `yield`하는 메서드는 Ruby에 남긴다. 확장을 빌드하려면 Ruby 3이 필요하다.

`record <crate> --from-tests -- bundle exec rspec`으로 테스트의 호출을 표본으로 기록한다. 상한은 내보낸 함수마다 1,000회다. 키워드 인자는 `--inputs`에서 `"kwargs": {...}`로 넘긴다.

## 구문 대응

- **오류**: `Err("ArgumentError: message")`는 해당 클래스를(중첩 클래스는 `Err("Textkit::ParseError: m")`) 정확히 그 메시지로 발생시킨다. `Class.new(message)`가 메시지를 유지하면 그것으로 만들고, 아니면 클래스를 할당한 뒤 `Exception#initialize`만으로 메시지를 준다(자체 `initialize`가 설정하는 인스턴스 변수는 `nil`로 남는다). 따라서 다른 인자를 받거나 메시지를 다시 쓰는 `initialize`(`super("record #{id} not found")`)도 된다. 그 밖의 텍스트는 `RuntimeError`를 발생시킨다. `diff`와 shadow는 메시지가 아니라 예외 클래스를 비교한다(`record --messages`로 기록했으면 둘 다 비교한다).
- **nil**: `[String, nil]`은 `Option<String>`이다. 범위를 벗어난 인덱스는 실패하는 대신 `nil`을 반환하고(`"abc"[5]`, `[1, 2, 3][0, -1]`), 그 위의 다음 메서드 호출이 `NoMethodError`를 발생시킨다. 절대 Rust 패닉을 내지 말고 그 예외 발생을 옮긴다.
- **숫자**: Ruby 정수는 절대 오버플로하지 않는다. `Integer`는 `i64`이며 JSON 값 안에서 더 큰 정수는 `{"$int": "digits"}`로 경계를 넘는다. 원본이 그대로 통과시키는 정수는 정수로 돌아와야 한다.
- **문자열과 심볼**: `Symbol`은 port 타입에서 `String`이다. JSON 값 안에서 심볼은 `{"$sym": "name"}`으로 경계를 넘으며 같은 형태로 돌아와야 한다.
- **컬렉션**: `Hash`는 삽입 순서를 유지한다(순서가 출력에 도달하는 곳에서는 `indexmap`을 쓴다). 문자열이 아닌 키를 가진 해시는 `{"$hash": [[k, v], ...]}`로 경계를 넘는다.
- **동적 값**: 무엇이든 받는 메서드는 숫자, `nil`, 배열과 해시에 대한 Ruby의 `to_s`와 `inspect`가 필요하다(배열 안의 `nil.inspect`는 `nil`이다). 타입이 지정된 port는 더 짧지만 일부 호출자에게 동작이 달라지며, `diff`가 어느 경우인지 보여 준다.

## 함정

- **나눗셈**: 정수에 대한 `/`와 `%`는 내림을 수행하고(`-7 / 2`는 `-4`, `-7 % 2`는 `1`이다), Rust는 버림을 수행한다. 정수 0 나누기는 `ZeroDivisionError`를 발생시키고 부동소수점 0 나누기는 `Infinity`를 낸다.
- **부동소수점 출력**: `Float#to_s`는 1e15부터 지수 표기로 전환한다(`1e15.to_s`는 `"1.0e+15"`, `1e14.to_s`는 `"100000000000000.0"`이다).
- **`Array#sum`**은 Kahan-Babuska 합산을 사용하고 정수 0에서 시작하므로 `[-0.0].sum`은 `0.0`이다.
- **대소문자 매핑**: `downcase`는 각 문자를 개별적으로 소문자화하고(`ΣΑΣ`가 `σασ`가 된다), Rust의 `to_lowercase`는 어말 시그마 규칙을 적용한다.
- **정규식**: Onigmo의 `\h`는 수평 공백이 아니라 16진수 숫자이다.
- **메타프로그래밍**: 다시 열린 코어 클래스(최상위의 `class String`), `method_missing`, `define_method`, `class_eval`은 Rust에 대응 형태가 없으므로 Ruby에 남기고 안정적인 부분만 옮긴다.
