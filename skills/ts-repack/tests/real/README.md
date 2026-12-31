# 실제 코드로 `gate` 재기

표준 라이브러리의 Python 함수 15개와 손으로 옮긴 port를 돌려, 옳은 port가 통과하는지와 한 곳을 바꾼 port가 거절되는지를 잰다. 시험 묶음(`tests/run.ts`)에는 들지 않는다. 네트워크를 쓰지 않는다.

## 원본을 받는 방법

원본 소스는 저장소에 두지 않는다. 도구가 로컬 CPython의 표준 라이브러리에서 작업 폴더로 복사한다.

- 이름과 판: CPython 3.12.3의 `Lib/`. `coverage-exclude`의 줄 번호가 이 판의 것이다.
- 주소: <https://github.com/python/cpython>의 태그 `v3.12.3`.
- PATH의 `python3`가 3.12.3이 아니면 그 소스를 직접 받아 `--lib <Lib 폴더>`로 준다.

`units/*/src/port.ts`는 그 함수를 TypeScript로 옮긴 것이다. 원저작물은 CPython(Copyright (c) 2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023 Python Software Foundation; All Rights Reserved)이며 PSF License를 따른다. 원문은 [LICENSE](LICENSE)다. 바꾼 점은 언어를 Python에서 TypeScript로 옮긴 것이고, 그에 따라 수·문자열·바이트·예외를 다루는 방식이 함수마다 다르다.

## 고른 규칙

- 모듈 최상위의 밑줄 없는 `def`를 파일 순서로 최대 6개씩 조사 대상으로 삼는다. 콜백, class 인스턴스, 파일 객체를 주고받는 함수와 `main`은 뺀다. 순수한지는 엔진을 돌리기 전에 소스를 읽고 적는다.
- 그 가운데 손으로 옮긴 15개를 둔다. 문자열(`capwords`, `dedent`, `translate`), 경로와 URL(`splitext`, `urlunsplit`), 수(`rgb_to_hls`, `hsv_to_rgb`, `leapdays`, `mean`, `median`), 바이트(`b64decode`, `v4_int_to_packed`), 인자를 바꾸는 것(`heappush`, `heappop`, `heapify`)이다.
- `heapq`의 셋은 거절돼야 한다. 원본의 `from _heapq import *`가 C 함수로 바꿔 놓아 읽은 코드가 실행되지 않는다.

## 돌리기

```text
python3 -B tests/real/run.py <엔진 폴더> <새 작업 폴더> [--changes 40] [--lib <Lib 폴더>]
```

`<엔진 폴더>`는 `src/cli.ts`와 `node_modules/`가 있는 폴더다. 출력은 옳은 port마다 `record`·`gate`의 종료 코드, 바꾼 port마다의 결과다. `other result`는 통과했지만 탐색 입력에서 옳은 port와 결과가 다른 것, `same on search`는 그런 입력을 찾지 못한 것이다. 탐색 입력은 인자 타입에서 만들며 문자열은 첫 평면의 모든 코드 포인트와 나머지 평면의 17번째마다를 넣는다. 그래도 못 찾은 것이 같다는 증명은 아니다. 180초 안에 `gate`가 끝나지 않은 것은 `unfinished`다. 바꾼 반복이 메모리를 먹어 호출마다 죽는 port는 엔진이 target마다 3번째에서 남은 호출을 멈춘다(references/engine.md 7.5). 옳은 port의 결과가 기대와 다르면 종료 1이다. 모두 돌리면 코어 32개에서도 10분이 넘는다.
