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
| `None` 반환 | `undefined`(port의 반환 타입 `void`. `bridge`가 `-> None`에 채운 `null`은 바꾼다) |

dataclass 인자는 지원하지 않는다. 기본값이 있는 인자는 `unit.json`에 `optional: true`로 선언한다(없으면 `record`·`gate`가 알리고 `enable`이 거절한다). 생략한 인자는 `undefined`로 오므로 기본값을 port에서 둔다.

## 함정

| 원본의 동작 | 틀리기 쉬운 TypeScript | 맞는 TypeScript |
|---|---|---|
| `a // b`, `a % b`는 내림이고 나머지의 부호는 `b`를 따른다(`-7 // 2 == -4`, `-7 % 2 == 1`). 0으로 나누면 `ZeroDivisionError`(메시지는 아래 「오류」) | `Math.trunc(a / b)`, `a % b`, `((a % b) + b) % b`(`-0`이 나오고 큰 수에서 틀린다) | 몫 `Math.floor(a / b) + 0`. 나머지는 `const r = a % b;` 뒤 `r !== 0 && (r < 0) !== (b < 0) ? r + b : r + 0`. `b === 0`이면 던진다 |
| 정수에는 `-0`이 없다 | `Math.floor(-5 * 0 / 100)` → `-0` | 결과에 `+ 0` |
| `round`는 짝수 쪽(`round(2.5) == 2`). `round(x, n)`·`format(x, ".2f")`는 이진값을 정확히 반올림하고 반이면 짝수 쪽(`0.125` → `0.12`) | `Math.round`, `toFixed`(`0.125` → `0.13`) | `round(x)`: `Math.floor(x)`와의 차로 올림·내림하고 정확히 0.5면 짝수, 끝에 `+ 0`. 자릿수가 있으면 아래 「자릿수 반올림」 |
| `sum`은 실수를 보정해 더한다(3.12: `sum([0.1]*10) == 1.0`). 빈 목록은 `0` | `reduce((a, b) => a + b)` → `0.9999999999999999`, 빈 목록에서 `TypeError` | 보정 합(Neumaier): 잃은 값을 `c`에 모으고 끝에 `c && Number.isFinite(c) ? s + c : s`. 정수는 `reduce((a, b) => a + b, 0)` |
| `len`·색인·슬라이스는 코드 포인트 | `s.length`, `s[i]` | `[...s]` |
| 문자열 비교·`sorted`는 코드 포인트 순 | `.sort()`는 UTF-16 순 | 코드 포인트 비교자. 수는 `(a, b) => a - b` |
| `sorted`·`reversed`는 새 목록, `.sort()`는 제자리 | `xs.sort()` | 원본이 새로 만들면 `[...xs].sort(…)` |
| `s.split()`은 공백류 덩어리로 나누고 빈 조각이 없다. U+001C~U+001F, U+0085는 공백이고 U+FEFF는 아니다 | `s.split(/\s+/)`(`\s`는 반대다) | `/[\t-\r\x1c- \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/`로 나누고 빈 조각을 버린다. `strip()`도 같은 집합이다(`trim()`이 아니다) |
| `s.split(",")`은 빈 조각을 남긴다. `s.split("")`은 `ValueError` | 빈 구분자를 그대로 `split('')`에 | `split(sep)`은 같다. `sep === ''`이면 던진다(`ValueError`, `empty separator`) |
| `splitlines()`는 `\n`, `\r\n`(하나로), `\r`, `\x0b`, `\x0c`, `\x1c`~`\x1e`, `\x85`, `\u2028`, `\u2029`에서 나누고 마지막 줄바꿈 뒤에 빈 줄이 없다 | `split('\n')` | 그 집합으로 나누고 마지막 빈 조각을 버린다 |
| `removeprefix`/`lstrip(chars)`는 각각 접두 하나 / 글자 집합 | `replace(p, '')`, `trimStart()` | `startsWith` 뒤 `slice`, 글자 집합을 도는 반복 |
| `title()`·`capitalize()`의 첫 글자는 titlecase이고 나머지는 소문자다. `title()`은 대소문자가 없는 글자(숫자, `'`, 한글) 뒤에서 다시 대문자다(`y'z` → `Y'Z`). `upper()`는 `toUpperCase()`와 같다(`ß` → `SS`) | 첫 글자에 `toUpperCase()`(`ᾳ` → `ΑΙ`, `ß` → `SS`. Python은 `ᾼ`, `Ss`), `/\b\w/` | 아래 「titlecase」 |
| `str(1.0) == "1.0"`, `str(1e16) == "1e+16"`, `str(1e-5) == "1e-05"`, `None`·`True`·`False` | 템플릿 문자열 | 도우미를 만든다. 실수는 `nan`·`inf`·`-inf`, `0.0`·`-0.0`, `toExponential()`의 지수가 -4 미만이거나 16 이상이면 지수 표기(지수는 부호와 두 자리 이상), 아니면 `String(x)`에 점이 없을 때 `.0` |
| `KeyError`의 메시지는 키의 repr(`'k'`) | `key` 그대로 | repr 꼴을 만든다. 작은따옴표로 감싸되 글에 `'`가 있고 `"`가 없으면 큰따옴표로 감싼다. 감싼 따옴표와 `\`는 `\`를 붙이고, `\t`·`\n`·`\r`은 그 표기, `/[\p{C}\p{Z}]/u`에 맞는 글자는 U+0020만 빼고 `\xhh`·`\uhhhh`·`\Uhhhhhhhh` |
| `int("١")`, `int(" 1_0 ")`은 된다 | `Number`, `parseInt` | 앞뒤 공백(`split()`의 집합에서 U+001C~U+001F를 뺀 것), 부호, `\p{Nd}` 숫자, 숫자 사이의 `_` 하나만 받는다. 나머지는 `ValueError`(`invalid literal for int() with base 10: ` 뒤에 repr의 앞 200자). 안전 정수를 넘는 값이 나오면 `bigint` |
| 빈 목록·`dict`·`0`·`""`은 거짓 | `if (xs)` | `xs.length > 0`, `map.size > 0` |
| `==`는 내용 비교 | `===` | 원소를 견주는 함수 |
| `dict`는 넣은 순서, 정수 같은 키도 그대로 | 객체에 담기 | `Map` |
| `[[0] * n] * m`은 같은 행 `m`개다. 음수 `n`·`m`은 빈 목록 | 행마다 새로 만들기, `new Array(n)`(음수에서 던진다) | `const row = Array.from({ length: n }, () => 0);` 뒤 `Array.from({ length: m }, () => row)`. 바뀌는 기본값(`def f(x, acc=[])`)은 `record`가 거절한다 |

Python 3.12는 Unicode 15.0, Node 24는 17.0이라 그 뒤에 생긴 글자의 대소문자가 다르다(`ɤ`의 `upper()`는 그대로, `toUpperCase()`는 `U+A7CB`). 입력에 나올 수 있으면 위험으로 적는다.

### 자릿수 반올림

`round(x, n)`과 `format(x, ".nf")`의 글은 `toFixed(n)`에서 시작해 다음만 고친다.

- 정확히 반(`Math.abs(x * 2 ** (n + 1)) % 2 === 1`)이고 끝자리가 홀수면 끝자리에서 1을 뺀다.
- `x`가 `-0`이면 `-`를 붙인다.
- `Math.abs(x) >= 1e21`이면 `toFixed`가 지수 표기를 내므로 `BigInt(x)`에 `.`과 `0` `n`개를 붙인다.
- 무한대와 `NaN`은 `inf`·`-inf`·`nan`이다.

`round(x, n)`의 값은 그 글의 `Number`이고, `x`가 유한하지 않으면 `x`다.

`round`의 `n`이 음수면(`round(1250.0, -2) == 1200.0`, `toFixed`는 음수에서 던진다) 다음을 쓴다. 결과가 `Infinity`면 Python은 `OverflowError`(`rounded value too large to represent`)다. 인자가 `int`면 결과에 `+ 0`을 한다.

```ts
function roundNegative(x: number, n: number): number {
  if (!Number.isFinite(x)) return x;
  const whole = Math.trunc(x);
  const unit = 10n ** BigInt(-n);
  let q = BigInt(whole) / unit;
  const rest = BigInt(whole) - q * unit;
  const twice = (rest < 0n ? -rest : rest) * 2n;
  if (twice > unit || (twice === unit && (x !== whole || q % 2n !== 0n))) q += x < 0 ? -1n : 1n;
  const value = Number(q * unit);
  return value === 0 && (x < 0 || Object.is(x, -0)) ? -0 : value;
}
```

### titlecase

- 첫 글자: Python에서 `chr(c).title()`이 `chr(c).upper()`와 다른 글자(`ß`, `ﬁ` 같은 합자, `ǅ`류, `ᾳ`류, 조지아 문자)를 뽑아 리터럴 표로 적고, 표에 없으면 `toUpperCase()`다.
- `title()`은 앞 글자가 `/\p{Cased}/u`이면 소문자, 아니면 첫 글자 꼴이다. `capitalize()`는 첫 글자만 첫 글자 꼴이다.
- 글자마다 소문자로 바꾸면 낱말 끝의 `Σ`를 놓친다. 먼저 글 전체에서 `/(?<=(?!\p{Case_Ignorable})\p{Cased}\p{Case_Ignorable}*)Σ(?!\p{Case_Ignorable}*(?!\p{Case_Ignorable})\p{Cased})/gu`를 `ς`로 바꾼다. 수식 글자(`ʰ`)처럼 둘 다인 글자는 Python이 건너뛰므로 `(?!\p{Case_Ignorable})`를 빼지 않는다.

## 오류

`name`은 예외 class의 이름, `message`는 `str(e)`다. 예외의 속성(`e.code`, `e.errno`, `__notes__`, `JSONDecodeError.pos`)은 port의 오류가 나를 수 없다. `record`·`gate`가 그 이름을 말하고 `enable`이 거절한다. 원인의 사슬(`raise … from`)은 옮기지 않는다.

```ts
function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}
```

Python이 스스로 던지는 것(`IndexError: list index out of range`, `ZeroDivisionError`: `//`는 `integer division or modulo by zero`, `%`는 `integer modulo by zero`, `KeyError`, `TypeError`)도 port가 같은 글로 던져야 한다. TypeScript는 색인을 벗어나도 던지지 않는다. 메시지는 `diff`가 보여 주는 `expected`를 그대로 옮긴다.
