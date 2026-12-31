# PowerShell 이식

bridge는 P/Invoke 위의 JSON 디스패처이며 각 함수를 원래 `param()` 블록과 함께 다시 선언하는 생성된 `ps/<crate>.ps1` 안에 놓인다. `enable`은 원본 파일의 끝에 이를 dot-source한다. 필터, `begin`/`process` 블록, 파이프라인 입력, `[scriptblock]`, `[ref]`와 그 밖의 .NET 타입은 PowerShell에 남긴다. `shadow`, `--batch`, `profile`은 없다. 호출당 약 0.1 ms가 들므로 그보다 많은 일을 하는 함수만 빨라진다. 도구가 명령마다 새 `pwsh`를 시작해서 느린 경우에는 어떤 port로도 해결되지 않는다. PowerShell 7.4 이상이 필요하다.

## 구문 대응

- **오류**: `throw "text"`는 `System.Management.Automation.RuntimeException`을 발생시키며 `Err("text")`도 마찬가지다. `Err("System.ArgumentException: message")`는 해당 타입을 정확히 그 메시지로 발생시킨다. C#과 같은 방식으로 만들므로 `Err("System.ArgumentOutOfRangeException: must be positive (Parameter 'i')")`는 `ParamName`을 설정한다. 스크립트가 정의한 클래스(`class ValidationError : System.ArgumentException`)는 이름으로 발생시킨다(`Err("ValidationError: bad age")`). 운영에서 래퍼가 스크립트 뒤에 실행되듯이 `diff`도 래퍼 전에 스크립트의 클래스와 열거형을 실행한다. 래퍼만 단독으로 불러오면 이 클래스 대신 `RuntimeException`이 발생한다. `diff`는 메시지가 아니라 예외 타입과 다른 스트림에 쓰인 텍스트를 비교한다(`record --messages`로 기록했으면 둘 다 비교한다).
- **출력**: `return`이 지정한 값뿐만 아니라 함수가 대입하거나 버리지 않은 모든 값이 출력되며, 배열은 나가는 길에 펼쳐진다. 출력이 없으면 `$null`, 항목이 하나면 그 항목으로 읽히고 `,@(x)`는 배열을 유지한다. `$r = f ...`가 보는 값(여러 항목이면 `Vec`)을 옮긴다. `Write-Host` 텍스트와 비종료 `Write-Error` 레코드는 `output`으로 기록되는데 port는 이를 생성할 수 없으므로 함수가 이를 쓰지 않을 때까지 해당 case는 실패한다.
- **Null과 매개변수**: 타입 없는 매개변수는 `serde_json::Value`이다. 타입 없는 매개변수, 배열, `[hashtable]` 또는 `[object]` 매개변수는 `Mandatory`가 아니고 `$null` 이외의 기본값도 없으면 `Option<T>`이다.
- **숫자**: port에서 `[int]`, `[long]`, `[byte]`는 `i64`이고 `[decimal]`은 `f64`이다.
- **컬렉션**: `@{}`는 해시 순서로 순회하고 `[ordered]@{}`는 삽입 순서(`indexmap`)를 유지한다.

## 함정

- **기본 대소문자 미구분**: `-eq`, `-ne`, `-like`, `-match`, `-replace`, `-split`, `-contains`, `-in`, `switch`와 `@{}` 키는 `-ceq`, `-cmatch`, `switch -CaseSensitive`로 쓰지 않는 한 대소문자를 무시한다. 접은 문자열을 비교하고, 정규식은 `(?i)`로 쓰며, 맵의 키도 접은 문자열로 둔다. .NET은 문자 단위로 접는다. `ToLowerInvariant`는 `İ`를 그대로 두고 `OrdinalIgnoreCase`는 `ı`나 `ſ`를 ASCII로 접지 않으므로 Rust의 `to_lowercase`는 그런 case에서 실패한다.
- **암시적 변환**: 오른쪽 피연산자가 왼쪽 피연산자의 타입으로 변환된다(`'10' -eq 10`과 `10 -eq '10.0'`은 참이고 `'a' + 1`은 `a1`이다). 두 정수에 대한 `/`는 double을 낸다(`5 / 2`는 2.5이다). 오버플로한 `[int]`는 `[double]`이 되며 `[int]` 캐스트는 반올림 시 짝수로 맞춘다(`[int]2.5`는 2, `[int]3.5`는 4). `$x`가 배열일 때 `$null -eq $x`와 `$x -eq $null`은 다르다(뒤쪽은 배열을 필터링한다). Rust에서는 각 변환을 명시적으로 풀어 쓴다.
- **머신 의존 일치**: 대소문자를 구분하지 않는 `-replace '[a-z]'`는 macOS에서는 `İ`와 일치하지만 .NET의 불변 전역화(GitHub의 Ubuntu 러너)에서는 일치하지 않으므로 코드가 실행되는 머신에서 기록하거나 `DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1`로 재현한다.
- **`ConvertFrom-Json`**은 `-DateKind String`(7.5 이상)으로 호출하지 않는 한 ISO 날짜 모양의 문자열을 `[datetime]`으로 바꾸므로 JSON을 읽는 코드의 port도 똑같이 해야 한다.
- **시계와 난수**(`Get-Date`, `Get-Random`, `New-Guid`): `--pin-clock`은 PowerShell을 다루지 않으므로 시각과 시드를 매개변수로 전달한다.
