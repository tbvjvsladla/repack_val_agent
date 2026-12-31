# Go → TypeScript

원본은 Go module 안에 있어야 한다. 원본은 커널의 Landlock 아래에서 돈다([engine.md 8.5](../engine.md#85-go-원본의-실행-중-보호)). 임시 폴더 밖의 쓰기·지우기·이름 바꾸기·링크·잘라내기, TCP, 밖의 프로세스에 보내는 신호를 막고, 원본에는 permission denied 오류로 보인다. 그 오류를 원본이 삼키면 판별이 놓친 부작용은 드러나지 않는다. Landlock이 없는 커널에서는 막는 것이 없다(`record`·`gate`가 말한다). 권한·소유자 바꾸기와 UDP는 어느 커널에서도 막지 않는다. 그러므로 `record`·`gate` 전에 원본이 무엇을 하는지 읽는다.

부작용으로 거절되는 것 가운데 소스만 보아서는 뜻밖인 것 둘이 있다([판별](../engine.md#81-소스를-읽는-판별)). 원본을 고치지 않고 `INCOMPLETE`로 남긴다.

- 지역 타입의 값을 표준 package에 넘기면, 그 package와 그것이 import하는 package의 interface에 적힌 이름(`Close`, `Write`, `Name`, `Timeout`, `Len` 등)의 method도 불릴 수 있다고 본다. 그 method에 부작용이 있으면 `fmt.Sprint`로 찍기만 해도 거절된다.
- `flag.Func`·`BoolFunc`의 callback, `flag.Var` 값의 `Set`, `TextVar` 값의 `UnmarshalText`가 쓰는 package 변수는 command line의 값이라 그것을 읽는 함수는 `env`다. 그 코드를 다 읽을 수 없으면 등록이 있는 package의 target이 모두 거절된다.

## 먼저: 바꿀 글은 함수로 넘긴다

`strings.ReplaceAll`은 글자 그대로다. TypeScript의 `replace`·`replaceAll`에 실행 중에 만든 글을 넘기지 않고 함수를 넘긴다(`() => value`). `regexp.ReplaceAllString`의 `$1`을 옮길 때는 리터럴을 그 자리에 바로 쓰거나 규칙 표에 `as const`를 붙인다. Go의 `$1_x`·`$1x`는 묶음 1이 아니라 이름이 `1_x`·`1x`인 묶음이라(없으면 빈 글) JavaScript의 `'$1_x'`와 다르다. 묶음 1 뒤의 글자는 Go에서 `${1}_x`다.

## 선언

| Go | `TypeDecl` / port |
|---|---|
| `int8`…`int32`, `uint8`…`uint32` | `int`(범위가 채워진다) |
| `int`, `int64`, `uint`, `uint64` | `int`. 안전 정수를 넘으면 `bigint` |
| `[]byte` | `Uint8Array` |
| `[]T`, `[N]T` | 배열, 튜플 |
| `map[K]V` | `Map`(`ordered: false`) |
| struct | 객체(`record`, 선언 순서) |
| `*T` | `T \| null` |
| `(T, error)` | 반환 `T`, 오류는 `name: 'error'`인 `Error` |

## 함정

| 원본의 동작 | 틀리기 쉬운 TypeScript | 맞는 TypeScript |
|---|---|---|
| 정수 나눗셈은 0 쪽으로 자른다 | `a / b`, `Math.floor` | `Math.trunc(a / b) + 0`, 나머지는 `a % b + 0`(Go에는 `-0`이 없다. JavaScript의 `-6 % 3`은 `-0`) |
| 0으로 나누면 `panic` | `Infinity` | 던진다(`runtime error: integer divide by zero`) |
| 정수는 넘치면 감싼다(`int32(-2147483648) / -1`은 그대로) | 그대로 계산, 8·16비트에 `\| 0` | `int32`는 `\| 0`, `uint32`는 `>>> 0`, 32비트 곱은 `Math.imul`. `int8`·`int16`은 `<< 24 >> 24`·`<< 16 >> 16`, `uint8`·`uint16`은 `& 0xff`·`& 0xffff`. 64비트는 `bigint`와 `BigInt.asIntN`·`asUintN` |
| `len(s)`, `s[i]`는 바이트 | `s.length` | `new TextEncoder().encode(s)`(함수 안에서) |
| `for i, r := range s`는 코드 포인트를 돌고 `i`는 바이트 자리 | `for (let i…)`와 `s[i]` | `for (const r of s)`. `i`를 쓰면 `r`의 UTF-8 길이를 더해 따로 센다 |
| 문자열 비교는 바이트(코드 포인트) 순 | `<` (UTF-16 순) | 코드 포인트 비교 |
| `strings.Fields`·`TrimSpace`의 공백에 U+0085·U+00A0이 있고 U+FEFF는 없다 | `\s`, `trim()` | `/[\t-\r \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/` |
| `strings.ToUpper`·`ToLower`는 글자 하나를 하나로 바꾼다(`ß`·`ﬁ` 그대로, `ᾳ` → `ᾼ`, `İ` → `i`, 낱말 끝의 `Σ` → `σ`) | `s.toUpperCase()`, `s.toLowerCase()`(`SS`, `ΑΙ`, `ς`) | `[...s]`의 글자마다 아래 `upper`·`lower` |
| nil slice 반환은 빈 목록으로 관측된다 | `null` | `[]` |
| `sort.Slice`는 안정 정렬이 아니다. 원소 12개까지는 안정 정렬과 같고 13개부터 같은 키의 순서가 갈릴 수 있다 | `sort`(안정) | 같은 키의 순서가 결과에 드러나면 `diff`·`gate`의 `replay`에 차이가 난다. `sort`로는 맞출 수 없고 Go의 정렬 알고리즘을 port에 옮겨야 한다. 옮기지 않으면 `INCOMPLETE` |
| 값 타입 struct의 slice를 정렬하면 자리(`&xs[0]`)의 내용이 바뀐다 | 객체를 옮긴다(`xs.sort`) | 정렬한 사본의 내용을 자리마다 덮어쓴다(객체 동일성) |
| `map` 순회는 순서가 없다 | 넣은 순서에 기댄다 | 순서에 달리지 않는 결과만 옮길 수 있다. 달리면 `record`가 `two runs differ`로 거절한다 |

```ts
function upper(c: string): string {
  const u = c.toUpperCase();
  if ([...u].length === 1) return u;
  const n = c.codePointAt(0)!;
  if (n >= 0x1f80 && n <= 0x1faf && (n & 15) < 8) return String.fromCodePoint(n + 8);
  return n === 0x1fb3 || n === 0x1fc3 || n === 0x1ff3 ? String.fromCodePoint(n + 9) : c;
}
const lower = (c: string): string => (c === 'İ' ? 'i' : c.toLowerCase());
```

## 오류

- `error` 반환: `name = 'error'`, `message`는 `err.Error()`. 함께 돌려준 값이 영값이 아니면 오류 객체의 `partial`에 둔다.
- `panic`: `name = 'panic'`, `message`는 `fmt.Sprint(v)`. 런타임 panic도 port가 같은 글로 던진다(`runtime error: index out of range [5] with length 1`).

```ts
function fail(message: string, name: 'error' | 'panic' = 'error'): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}
```

UTF-8이 아닌 문자열이 결과에 나오면 `bytes`로 선언하거나 [결정 값](../engine.md#32-결정-값-decision)의 `unrepresentable-exclude`가 필요하다. Go에는 `enable`이 없다.
