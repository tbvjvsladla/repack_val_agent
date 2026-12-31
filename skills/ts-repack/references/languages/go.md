# Go → TypeScript

원본은 Go module 안에 있어야 한다. **Go에는 실행 중 보호가 없다.** `record`·`gate` 전에 원본이 무엇을 하는지 읽는다.

## 먼저: 바꿀 글은 함수로 넘긴다

`strings.ReplaceAll`은 글자 그대로다. TypeScript의 `replace`·`replaceAll`에 실행 중에 만든 글을 넘기지 않고 함수를 넘긴다(`() => value`). `regexp.ReplaceAllString`의 `$1`을 옮길 때는 리터럴을 그 자리에 바로 쓰거나 규칙 표에 `as const`를 붙인다.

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
| 정수 나눗셈은 0 쪽으로 자른다 | `a / b`, `Math.floor` | `Math.trunc(a / b) + 0`(`-0` 제거) |
| 0으로 나누면 `panic` | `Infinity` | 던진다(`runtime error: integer divide by zero`) |
| 정수는 넘치면 감싼다(`int32(-2147483648) / -1`은 그대로) | 그대로 계산 | `\| 0`, `>>> 0`, `Math.imul`, 64비트는 `BigInt.asIntN` |
| `len(s)`, `s[i]`는 바이트 | `s.length` | `new TextEncoder().encode(s)`(함수 안에서) |
| `for _, r := range s`는 코드 포인트 | `for (let i…)` | `for (const r of s)` |
| 문자열 비교는 바이트(코드 포인트) 순 | `<` (UTF-16 순) | 코드 포인트 비교 |
| `strings.Fields`·`TrimSpace`의 공백에 U+0085·U+00A0이 있고 U+FEFF는 없다 | `\s`, `trim()` | `/[\t-\r \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/` |
| nil slice 반환은 빈 목록으로 관측된다 | `null` | `[]` |
| `sort.Slice`는 안정 정렬이 아니다 | `sort`(안정) | 같은 키의 순서가 결과에 드러나면 `diff`로 확인한다 |
| 값 타입 struct의 slice 정렬 | 객체를 옮긴다 | 자리마다 내용을 덮어쓴다(객체 동일성) |
| `map` 순회는 순서가 없다 | 넣은 순서에 기댄다 | 결과가 순서에 달리면 `determinism`이 거절한다 |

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
