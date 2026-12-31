# C# 이식

bridge는 P/Invoke 위의 JSON 디스패처이며, 원래 `public static` 메서드를 가진 `<namespace>.Rust` 클래스로 생성된다(`Acme.Text.Slug.Slugify`는 `Acme.Text.Rust.Slug.Slugify`가 된다). `shadow`와 `--batch`는 없다. `diff`가 통과하면 생성된 `cs/` 래퍼를 프로젝트에 컴파일해 넣고 `.Rust` 클래스를 호출하거나 `using`으로 별칭을 지정한다. 호출당 약 1~3 µs가 들므로 `bench`에서는 작은 메서드가 .NET보다 느리게 나온다. `ref`, `out`, `params`, 제네릭 메서드, 델리게이트, `Task`, `decimal`, `ulong`, `char`, `object`, `dynamic`은 C#에 남긴다.

## 구문 대응

- **오류**: 예외의 전체 타입 이름과 `Message`를 반환한다(`Err("System.InvalidOperationException: closed")`, 중첩 타입에는 `+`를 쓴다). 타입은 `(string)` 생성자가 메시지를 유지하면 그것으로 만들고, 아니면 생성자를 실행하지 않고 메시지를 설정해 만든다. 따라서 다른 인자를 받거나 메시지를 다시 쓰는 생성자도 되고, 문자열 하나짜리 생성자가 이름을 받는 `ObjectDisposedException`도 된다. `ArgumentException` 계열에서는 .NET이 덧붙이는 ` (Parameter 'name')`이 `ParamName`을 설정한다(`Err("System.ArgumentOutOfRangeException: must be positive (Parameter 'i')")`). 어떤 예외 타입으로도 해석되지 않는 이름은 `InvalidOperationException`을 던진다. `diff`는 메시지가 아니라 타입을 비교한다(`record --messages`로 기록했으면 둘 다 비교한다).
- **null**: `int?`는 `Option<i64>`이다. `null` 레코드나 일반 클래스 인자는 원본이 `NullReferenceException`을 던지게 하므로 port도 누락된 필드로 계산하지 말고 그 오류를 반환해야 한다. 원본이 `null` 문자열에 대해 예외를 던지는 곳에서는 `port.rs`에서 매개변수 타입을 `Option<String>`으로 지정하고 `refresh`를 실행한다.
- **숫자**: `int`, `long`, `short`, `byte`는 port에서 모두 `i64`이지만, C#은 `checked` 코드가 아니면 선언된 폭에서 래핑된다(`int.MaxValue + 1`은 `-2147483648`이다). `i32`에 `wrapping_*`을 쓴다. `float`은 port에서 `f64`이지만 C#은 단정밀도로 계산한다(`1.0f / 3`은 `0.33333334`이다). `f32`로 계산한 뒤 넓힌다. 정수 0 나누기는 `System.DivideByZeroException`을 던지므로 절대 패닉하지 말고 `Err`를 반환한다.
- **문자열**: C#은 UTF-16 코드 단위로 인덱싱한다(`"😀".Length`는 2이며 `Substring`, `IndexOf`도 마찬가지다). 문자열은 단독 서로게이트를 담을 수 있고 경계를 넘을 때 `{"$utf16": [...]}`로 전달되는데 `String` 매개변수는 이를 거부한다. 이런 case는 U+FFFD로 매핑하지 않는다. 입력이 허용하면(SKILL.md 입력 결정표의 known-diff 행) 그 사유와 함께 `known-diffs.jsonl`에 적는다. `diff`를 통과시키려고 스스로 더하지 않는다.
- **컬렉션**: `Dictionary`와 `HashSet`은 해시 순서로 순회하며 `HashSet`은 그 순서의 배열로 경계를 넘어가므로 출력 전에 정렬한다. LINQ 쿼리는 지연 실행되므로 실체화된 결과를 옮긴다.
- **클래스**: 프로젝트의 레코드나 클래스는 public이고, 기반 타입 목록이 없으며, 인자가 있는 생성자가 없고, 경계를 넘을 수 있는 프로퍼티만 가질 때 `serde_json::Value`로 경계를 넘는다. 그렇지 못할 때는 `bridge`가 그 사유를 밝힌다.

## 함정

- **반올림**: `Math.Round(2.5)`는 `2`, `Math.Round(-2.5)`는 `-2`(짝수로 반올림)인 반면 Rust의 `round`는 0에서 멀어지는 쪽으로 반올림한다. `(int)2.7`은 `as i32`와 마찬가지로 `2`로 버린다.
- **문화권**: `ToString()`과 문자열 보간은 현재 문화권으로 숫자를 서식화한다(`tr-TR`에서 `0.1`은 `0,1`로 출력된다). 앱이 실행되는 문화권에서 기록한다.
- **대소문자 변환**: `ToLowerInvariant`는 `İ`를 그대로 두고 어말 시그마 규칙이 없으며(`ΣΑΣ`가 `σασ`가 된다), `OrdinalIgnoreCase`는 `ı`나 `ſ`를 ASCII로 접지 않는다. Rust의 `to_lowercase`가 아니라 .NET처럼 문자 단위로 접는다. 대소문자를 구분하지 않는 `[a-z]`는 macOS에서는 `İ`와 일치하지만 불변 전역화(`DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`, GitHub의 Ubuntu 러너와 동일)에서는 일치하지 않으므로 코드가 실행되는 머신에서 기록한다.
- 문자열의 **`GetHashCode`**는 프로세스마다 다르므로 이것으로 만든 결과는 기록할 수 없다.
