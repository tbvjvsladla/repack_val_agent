# Python → TypeScript

## 먼저: 바꿀 글은 함수로 넘긴다

`replace`·`replaceAll`의 둘째 인자 글에서 `$&`, `$$`, `$1`은 뜻을 갖는다. 실행 중에 만든 글은 `s.replaceAll(a, () => b)`로 넘긴다(그러지 않으면 [types 검사](../engine.md#92-types-검사)가 거절한다). Python의 `str.replace`는 글자 그대로다. 정규식 `re.sub`의 `\1` 참조를 뜻으로 옮길 때는 `'$1'` 리터럴을 그 자리에 바로 쓰거나 규칙 표에 `as const`를 붙인다.

## 선언

| Python | `TypeDecl` / port |
|---|---|
| `int` | `int`(`min`·`max`를 적는다), 안전 정수를 넘으면 `bigint` |
| `float` | `float` |
| `list[T]`, `tuple[A, B]`, `tuple[T, ...]` | 배열(`tuple: true`는 `readonly T[]`) |
| `dict[K, V]` | `Map`(`dict`, `ordered: true`). 일반 객체가 아니다 |
| `set`, `frozenset` | `Set` |
| `bytes`, `bytearray` | `Uint8Array` |
| `None` 반환 | `undefined`(port의 반환 타입 `void`) |

dataclass 인자는 지원하지 않는다. 생략할 수 있는 인자는 `undefined`로 오므로 기본값을 port에서 둔다.

## 함정

| 원본의 동작 | 틀리기 쉬운 TypeScript | 맞는 TypeScript |
|---|---|---|
| `a // b`, `a % b`는 내림이고 나머지의 부호는 `b`를 따른다(`-7 // 2 == -4`, `-7 % 2 == 1`). 0으로 나누면 `ZeroDivisionError`(메시지는 아래 「오류」) | `Math.trunc(a / b)`, `a % b` | `Math.floor(a / b)`, `((a % b) + b) % b`. `b === 0`이면 던진다 |
| 정수에는 `-0`이 없다 | `Math.floor(-5 * 0 / 100)` → `-0` | 결과에 `+ 0` |
| `round`는 짝수 쪽(`round(2.5) == 2`) | `Math.round` | 정확히 반이면 짝수를 고른다. `round(x, 2)`와 `format`은 이진값을 정확히 반올림하므로 `toFixed`와 견줘 본다 |
| `sum`은 실수를 보정해 더한다(3.12: `sum([0.1]*10) == 1.0`) | `reduce((a, b) => a + b)` → `0.9999999999999999` | 보정 합(Neumaier)을 쓴다. 정수는 `reduce`로 된다 |
| `len`·색인·슬라이스는 코드 포인트 | `s.length`, `s[i]` | `[...s]` |
| 문자열 비교·`sorted`는 코드 포인트 순 | `.sort()`는 UTF-16 순 | 코드 포인트 비교자. 수는 `(a, b) => a - b` |
| `sorted`·`reversed`는 새 목록, `.sort()`는 제자리 | `xs.sort()` | 원본이 새로 만들면 `[...xs].sort(…)` |
| `s.split()`은 공백류 덩어리로 나누고 빈 조각이 없다. U+001C~U+001F, U+0085는 공백이고 U+FEFF는 아니다 | `s.split(/\s+/)`(`\s`는 반대다) | `/[\t-\r\x1c- \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/`로 나누고 빈 조각을 버린다. `strip()`도 같은 집합이다(`trim()`이 아니다) |
| `s.split(",")`은 빈 조각을 남긴다. `s.split("")`은 `ValueError` | 그대로 | `split(',')`은 같고 빈 구분자는 던진다 |
| `splitlines()`는 `\r\n`, `\r`, `\x0b`, `\x0c`, `\x1c`~`\x1e`, `\x85`, `\u2028`, `\u2029`에서도 나누고 마지막 줄바꿈 뒤에 빈 줄이 없다 | `split('\n')` | 그 집합으로 나누고 마지막 빈 조각을 버린다 |
| `removeprefix`/`lstrip(chars)`는 각각 접두 하나 / 글자 집합 | `replace(p, '')`, `trimStart()` | `startsWith` 뒤 `slice`, 글자 집합을 도는 반복 |
| `upper()`는 `ß` → `SS`. `title()`·`capitalize()`의 첫 글자는 titlecase다(`ᾳ` → `ᾼ`) | `toUpperCase()`(`ᾳ` → `ΑΙ`) | titlecase가 다른 글자(`ǅ`류, `ᾳ`류)를 따로 다룬다. `title()`은 글자가 아닌 것 뒤에서 다시 대문자다(`y'z` → `Y'Z`) |
| `str(1.0) == "1.0"`, `str(1e16) == "1e+16"`, `str(1e-5) == "1e-05"`, `None`·`True`·`False` | 템플릿 문자열 | Python의 표기를 만드는 도우미 |
| `KeyError`의 메시지는 키의 repr(`'k'`) | `key` 그대로 | repr 꼴을 만든다 |
| `int("١")`, `int(" 1_0 ")`은 된다 | `Number`, `parseInt` | 원본이 받는 꼴을 정규식과 변환으로 옮기고 나머지는 같은 `ValueError` |
| 빈 목록·`dict`·`0`·`""`은 거짓 | `if (xs)` | `xs.length > 0`, `map.size > 0` |
| `==`는 내용 비교 | `===` | 원소를 견주는 함수 |
| `dict`는 넣은 순서, 정수 같은 키도 그대로 | 객체에 담기 | `Map` |
| `[[0] * n] * m`, 기본값 공유 | 새로 만들기 | 원본이 같은 객체를 쓰면 같은 객체를 쓴다 |

Python 3.12는 Unicode 15.0, Node 24는 17.0이라 그 뒤에 생긴 글자의 대소문자가 다르다. 입력에 나올 수 있으면 위험으로 적는다.

## 오류

`name`은 예외 class의 이름, `message`는 `str(e)`다.

```ts
function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}
```

Python이 스스로 던지는 것(`IndexError: list index out of range`, `ZeroDivisionError`: `//`는 `integer division or modulo by zero`, `%`는 `integer modulo by zero`, `KeyError`, `TypeError`)도 port가 같은 글로 던져야 한다. TypeScript는 색인을 벗어나도 던지지 않는다. 메시지는 `diff`가 보여 주는 `expected`를 그대로 옮긴다.
