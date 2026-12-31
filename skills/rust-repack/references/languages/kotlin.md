# Kotlin 이식

Kotlin은 Java bridge를 통해 경계를 넘으므로 [java.md](java.md)도 함께 읽는다. 그 문서의 오류, 숫자 폭, UTF-16 문자열, 반올림과 출력 규칙이 여기에도 적용된다. 단위는 최상위 함수와 `@JvmStatic` 멤버로 이루어진 Gradle 모듈이며 `record`와 `diff`는 `PATH`에 `kotlinc`가 필요하다.

## 구문 대응

- **코드 위치**: 최상위 함수는 `<File>Kt`의 정적 메서드로 컴파일되며(`NativeLib.kt`는 `NativeLibKt`가 된다), `object`나 `companion object`의 `@JvmStatic` 멤버만 바깥쪽 클래스에 놓인다.
- **오류**: `require`는 `IllegalArgumentException`, `check`는 `IllegalStateException`, `!!`는 `NullPointerException`을 던지므로 `Err("IllegalArgumentException: message")` 등을 반환한다. 클래스와 규칙은 Java와 같다. 모든 `Throwable`을 정확히 그 메시지로 던지고, 클래스 이름만 쓰면 메시지가 없다(Java 문서 참고).
- **Null**: `T?`는 `Option<T>`이고 `List<Int?>`는 `Vec<Option<i64>>`이다.
- **숫자**: `Int`, `Long`, `Short`, `Byte`는 port에서 `i64`이지만 Kotlin은 선언된 폭에서 래핑되므로(`Int.MAX_VALUE + 1`은 `Int.MIN_VALUE`이다) 원본이 오버플로할 수 있는 곳에서는 `i32`에 `wrapping_*`을 쓴다. `Float`은 port에서 `f64`이므로 `f32`로 계산한 뒤 넓힌다. `UInt`, `ULong`, `Char`, `Any`, `Set`, `Pair`, 람다와 `Sequence`가 있으면 함수는 Kotlin에 남으며, Java 와이어가 아직 나르지 못하는 `ByteArray`, `ShortArray`, `FloatArray`도 마찬가지다.
- **컬렉션**: `HashMap`과 `HashSet`은 해시 순서로 순회하므로 출력 전에 정렬한다.
- **코루틴과 `@Synchronized`**: 동시성은 Kotlin 호출자에 두고 순차 핵심부만 옮긴다.

## Android

`build --profile android`는 NDK로 각 ABI(API 26 이상)용 JNI 라이브러리를 빌드하고, `record`/`diff --profile android`는 연결된 기기의 ART 아래에서 단위를 replay한다. UI, 생명주기와 SDK 전용 클래스는 Kotlin에 남긴다.
