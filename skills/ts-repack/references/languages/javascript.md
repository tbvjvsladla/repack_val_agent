# JavaScript → TypeScript

같은 언어라 구문은 그대로 옮기고 타입을 붙인다. 갈리는 곳은 타입에 맞추려고 **식을 바꿀 때**다. 식을 그대로 두고 타입을 맞춘다.

## 먼저: 바꿀 글

port는 `replace`·`replaceAll`에 실행 중에 만든 글을 넘기지 않고 함수를 넘긴다(`() => value`). 바꿀 글이 `$1` 같은 묶음 참조를 뜻으로 쓰면 리터럴을 그 자리에 바로 쓰거나 규칙 표에 `as const`를 붙인다. **원본이 같은 호출(실행 중에 만든 글을 바꿀 글로 넘김)을 하면 그 단위는 예외다.** 원본과 같은 호출을 그대로 쓴다. 예외인 단위는 `gate`의 출력이 그 사실을 말하며, 틀에 글을 채우는 함수의 실수가 대부분 통과하므로 `$&`가 든 예를 `--inputs`로 준다.

## 선언

`analyze`는 JSDoc에서 확인되는 타입만 채운다. `number`는 정수만 받는 자리면 `int`(`min`·`max`), 아니면 `float`다. 고정 필드 객체는 `record`, 키가 자유로운 객체는 `object`(`Record<string, V>`), `Map`은 `dict`다. port에는 선언한 타입의 값이 그대로 오므로 원본이 일반 객체를 받는 자리에 `dict`를 적지 않는다.

`source.files`에 든 `.ts` 파일에 Node가 타입만 지울 수 없는 문법(`enum`, 매개변수 속성 등)이 있으면 `record`가 종료 2로 거절한다.

## 함정

| 원본의 동작 | 틀리기 쉬운 TypeScript | 맞는 TypeScript |
|---|---|---|
| `a == b`(느슨한 비교) | `a === b`, `String(a) === String(b)`(`1`과 `"01"`, `0`과 `""`에서 원본과 갈린다) | `a == b`를 그대로 둔다(`int \| string`끼리는 `types`가 받는다). `number`와 `string`처럼 선언 타입이 겹치지 않아 거절되면 `a === Number(b)`. `[1,"01"]`, `[0,""]` 같은 쌍을 `--inputs`로 준다 |
| `x \|\| d`는 `0`, `""`, `NaN`에도 `d` | `x ?? d` | `\|\|`를 그대로 |
| `obj[key]`는 `constructor`·`__proto__`를 찾는다. `Map`은 아니다 | 원본의 `Map`을 일반 객체로, 원본의 객체를 `Map`으로 | 원본의 `Map`은 `Map`. 키가 글뿐이고 순회하지 않으면 `Object.create(null)`도 된다(수 `1`과 글 `'1'`을 한 키로 만든다). 원본이 객체를 글로 찾으면 그대로 객체 |
| 객체는 정수 같은 키를 앞에 오름차순으로 둔다 | `Map`으로 바꿔 넣은 순서 유지 | 객체를 그대로 |
| `xs.sort()`는 글로 비교(`[1, 10, 9]`) | `sort((a, b) => a - b)` | 원본의 비교자를 그대로(없으면 없이) |
| `sort`·`reverse`·`splice`·`push`는 인자를 바꾼다 | 사본을 만들어 "정리" | 바꾸는 것을 그대로(`readonly`를 붙이지 않는다) |
| `for…in`은 상속한 열거 속성도 돌고 `null`·`undefined`에서 아무것도 하지 않는다. `Object.keys`는 거기서 던지고, `for…of`는 키가 아니라 값을 돈다 | 셋을 서로 바꿈 | 그대로 |
| 색인을 벗어나면 `undefined`이고 계산은 `NaN` | `?? 0` 같은 기본값 | 식을 그대로 둔다. `xs[i]!`의 `!`는 실행을 바꾸지 않는다 |
| `parseInt(x)`는 `Number(x)`·`+x`와 다르다(`Number('') === 0`, `parseInt('12px') === 12`). `bigint`에는 `+x`가 던지고 `Number(x)`는 바꾼다 | 하나로 통일 | 그대로 |
| `throw '글'`, `throw { code }` | `Error`로 감싼다 | 같은 값을 던진다 |
| `const e = new Error(m); e.code = 'E_BAD'; throw e` | `new Error(m)`만 던진다 | `name`·`message`·`stack`·`cause` 밖의 자기 속성을 같은 순서와 열거 여부로 붙인다(`Object.assign(new Error(m), { code: 'E_BAD' })`) |
| 정수를 빼거나 더하는 함수 | 범위 없이 선언 | `min`·`max`를 호출자가 줄 수 있는 범위로([타입과 입력 범위](../../SKILL.md#3-타입과-입력-범위)). 없으면 안전 정수 밖의 값으로 거절되거나, 드문 갈래에서는 seed에 따라 `fresh`에서만 거절된다 |

## 덮기와 연결

- `split`은 언제나 조각이 하나 이상이라 `for (… i < a.length …)` 같은 반복의 0번 실행은 닿을 수 없다. [판정 완화](../../SKILL.md#판정-완화)의 `coverage-exclude`를 쓴다.
- class는 모든 method가 덮여야 한다. 부르지 않는 method도 같다.
- `enable`은 `function` 선언, `let`·`var`, `exports`의 함수를 연결한다. 객체를 거쳐 내보낸 것(`module.exports = api`, `export default { f }`)은 함수 선언이면 연결한다. `const` 함수와, 객체에 바로 적어 그 객체를 나중에 내보내거나 `Object.freeze`한 함수는 거절한다([연결](../engine.md#10-연결-enable-disable)).
