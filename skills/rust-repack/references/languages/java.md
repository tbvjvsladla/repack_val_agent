# Java 이식

bridge는 원래 `public static` 메서드를 유지하는 래퍼 클래스에서 생성된 바이너리 와이어를 사용하는 타입 지정 JNI이다. `char`, `Object`, 순서 없는 `Set`, `BigInteger`/`BigDecimal`, 함수형 인터페이스, 스트림, 제네릭 및 가변 인자 메서드는 Java에 남긴다. 앱 상태를 읽는 메서드도 남는다. 싱글턴(`LocaleManager.instance()`, `getInstance()`), `final`이 아닌 정적 필드, 시계나 기본 로케일을 직접 또는 단위의 다른 메서드를 거쳐 읽는 경우다. 그 상태를 매개변수로 받는 순수한 부분을 옮긴다. `BigDecimal`과 `BigInteger`는 Java에 남지만 상태를 담지 않는다. `toString()` 텍스트를 받고 돌려주는, 자기 이름을 가진 `public static` 이음매는 bridge되며 그 호출자도 마찬가지다. 단위가 외부의 클래스를 임포트할 때는 `record`, `diff`, `bench` 전에 프로젝트가 빌드에 쓰는 jar와 클래스 폴더를 `CLASSPATH`에 설정한다.

## 구문 대응

- **오류**: `Err("NumberFormatException: message")`는 해당 클래스를 정확히 그 메시지로 던진다. checked 예외를 포함한 모든 `Throwable`이 되며 `throws` 절 없이 던져진다. 단순 이름은 `java.lang`, `java.util`, `java.io`, `java.time`, `java.time.format`, `java.util.regex`, `java.text`, `java.nio.file`, `java.util.concurrent`에서 찾으며, 그 밖의 클래스는 전체 이름(`com.acme.ValidationException`)을 쓴다. 클래스는 `(String)`이나 `(String, Throwable)` 생성자가 메시지를 유지하면 그것으로 만들고, 아니면 생성자를 실행하지 않고 만든다(생성자가 설정하는 필드는 기본값으로 남는다). 따라서 다른 인자를 받거나 메시지를 다시 쓰는 생성자도 된다. `sun.reflect.ReflectionFactory`가 없는 JVM(Android)은 생성자만 시도한다. `Err("IllegalStateException")`처럼 이름만 쓰면 `new IllegalStateException()`처럼 메시지가 `null`인 예외를 던진다. 그 밖의 텍스트는 `RuntimeException`이다. `PatternSyntaxException`은 port가 설정할 수 없는 필드로 메시지를 만들므로 클래스만 일치한다. `diff`는 메시지가 아니라 예외 클래스를 비교한다(`record --messages`로 기록했으면 둘 다 비교한다). Rust 패닉은 절대 일치하지 않는 `RuntimeException`이 된다.
- **null**: 박싱된 `Integer`는 옵셔널이 아니다. `Optional<T>`와 `OptionalInt`가 `Option`이다. `null` `String` 인자는 Rust가 실행되기 전에 래퍼에서 `NullPointerException`을 던진다.
- **숫자**: `int`, `long`, `short`, `byte`는 port에서 모두 `i64`이지만 Java는 선언된 폭에서 래핑된다(`Integer.MAX_VALUE + 1`은 `-2147483648`이다). 원본이 오버플로할 수 있는 곳에서는 `i32`에 `wrapping_*`으로 계산하며 `hashCode`도 마찬가지다. `float`은 port에서 `f64`이지만 Java는 단정밀도로 계산한다(`1.0f / 3`은 `0.33333334`이다). `f32`로 계산한 뒤 넓힌다. 정수 0 나누기는 `ArithmeticException: / by zero`를 던진다. Rust는 패닉하므로 `Err`를 반환한다.
- **문자열**: Java는 UTF-16 코드 단위로 인덱싱한다(`charAt`, `substring`, `length`; `"😀".length()`는 2이다). `encode_utf16()`을 통해 인덱싱한다. 래퍼는 들어오는 길에 단독 서로게이트를 U+FFFD로 바꾼다.
- **컬렉션**: `HashMap`과 `HashSet`은 Java의 해시 순서로 순회하므로 출력 전에 정렬한다. `TreeSet`, `SortedSet`, `LinkedHashSet`은 집합의 순서대로 `Vec`으로 경계를 넘는다.
- **클래스**: 상속 계층은 트레이트와 합성으로, `instanceof` 검사는 열거형으로 바꾼다.

## 함정

- **반올림**: `Math.round(-2.5)`는 `-2`(반올림 시 양의 무한대 방향)이지만 Rust의 `round`는 `-3`을 낸다.
- **double 출력**: `Double.toString`은 가장 짧은 십진수를 출력하되 절대 두 자리보다 적게 출력하지 않으며(`4.9E-324`, Rust의 최단 표기는 `5e-324`이다), 1e7 이상과 1e-3 미만에서 지수 표기로 전환하고(`1.0E7`, `1.0E-4`), `.0`을 유지한다(`100.0`).
- **숫자와 문자**: `Integer.parseInt`, `Long.parseLong`, `Character.digit`, `new BigDecimal(String)`은 U+FFFF까지의 모든 유니코드 십진 숫자를 허용한다(`١٢`는 12, `１２`도 마찬가지). 파서는 UTF-16 단위를 읽으므로 `𝟙`처럼 그 너머의 숫자를 거부하지만, 코드 포인트에 대한 `Character.digit(int, int)`는 받는다. `Character.isLetterOrDigit`은 UTF-16 단위당 문자와 십진 숫자를 받으므로 U+FFFF 너머는 받지 않는 반면, Rust의 `char::is_alphanumeric`은 `²`, `Ⅰ`, `½`과 모음 기호도 받는다. 일반 범주로 원본의 규칙을 맞춘다.
- **공백과 정규식**: `\s`는 ASCII 전용인 반면 Rust의 `split_whitespace`는 U+00A0에서도 분할한다. `\w`도 ASCII 전용이므로 `[A-Za-z0-9_]`나 `unicode(false)`를 쓴다. `String.trim()`은 U+0020까지의 문자만 제거하고, `Character.isWhitespace`는 U+00A0을 포함하지 않는다.
- **분할**: `split(regex)`는 뒤쪽의 빈 문자열을 버리므로 `"12.".split("\\.")`는 `["12"]`이고 `".".split("\\.")`는 비어 있지만, `"".split("\\.")`는 `[""]`이다. 음수 limit을 주면 남는다(`"12.".split("\\.", -1)`은 `["12", ""]`).
- **절댓값**: `Math.abs(Integer.MIN_VALUE)`는 음수로 남으므로 `Math.abs(s.hashCode()) % n`이 음수가 될 수 있다. `wrapping_abs`를 쓰고, `MIN_VALUE % -1`에는 `wrapping_rem`을 쓴다.
- **로케일**: `Locale` 없는 `toLowerCase()`와 `toUpperCase()`는 기본 로케일을 따른다(터키어에서는 `I`가 `ı`가 된다). 앱이 실행되는 로케일에서 기록한다.
- **속도**: JIT 이후 리프 메서드는 나노초 단위이고 문자열이 포함된 JNI 호출은 비용이 더 크므로 작은 메서드는 호출자와 함께 옮기거나 batch로 묶는다.

## 기록

- `gate`는 Java port에서 held-out 단계를 건너뛴다. 기록된 case가 검사되는 유일한 입력이므로 모든 형태, 경계, 오류 경로에 대해 실제 입력(`--inputs`)을 기록한다.
- 바쁜 머신에서는 JVM이 stdout에 `[warning][perf,memops] Cannot use file`을 출력해 case를 실패시킬 수 있으므로, 기록 대상 앱(`app record`)을 `java -XX:-UsePerfData`로 실행한다.
