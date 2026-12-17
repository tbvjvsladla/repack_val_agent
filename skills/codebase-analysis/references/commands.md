# 명령과 예시

프로젝트 루트에서 `node <스킬 폴더>/src/cli.ts` 뒤에 명령을 붙인다. MCP에서는 명령 이름의 공백과 하이픈을 밑줄로 바꾸고 인자 키는 하이픈을 유지한다. 꺾쇠는 위치 인자, 대괄호는 선택 옵션이다.

공통 옵션은 `--project P --store D --format F`, 읽기 옵션은 `--with-text --include-proposals --cursor C`, 쓰기 작성자 옵션은 `--author-harness H --author-model M --author-session S`이다.

| 명령 | 종류 | 용도 |
|---|---|---|
| `init` | 쓰기 | 저장 폴더 초기화 |
| `scope set --target TARGET [--file FILE] [--start START] [--include INCLUDE] [--exclude EXCLUDE]` | 쓰기 | 범위 저장 |
| `scope show --target TARGET` | 읽기 | 범위 확인 |
| `analyze --target TARGET --root ROOT` | 쓰기 | 정본과 보기 재생성 |
| `status [--target TARGET]` | 읽기 | 상태와 다음 명령 |
| `overview --target TARGET` | 읽기 | 개수와 검토 현황 |
| `find <query> --target TARGET [--kind KIND] [--limit LIMIT] [--text]` | 읽기 | 이름·경로 검색 |
| `neighbors <point> --target TARGET [--edge EDGE] [--direction DIRECTION] [--limit LIMIT]` | 읽기 | 한 단계 이웃 |
| `bundle <point> --target TARGET [--edge EDGE] [--depth DEPTH] [--limit LIMIT]` | 읽기 | 여러 단계 관계 |
| `unlinked --target TARGET [--reason REASON] [--limit LIMIT]` | 읽기 | 코드와 미연결인 섹션 |
| `proposals --target TARGET [--type TYPE] [--section SECTION] [--status STATUS] [--author-session AUTHOR-SESSION] [--limit LIMIT]` | 읽기 | 제안 목록 |
| `queue --target TARGET [--entry-only] [--limit LIMIT]` | 읽기 | 검토 대기열 |
| `propose --target TARGET --from FROM --to TO --type TYPE --evidence EVIDENCE [--rationale RATIONALE]` | 쓰기 | 관계 제안 |
| `confirm <id> --by BY` | 쓰기 | 제안 확인 |
| `reconfirm <id> --by BY` | 쓰기 | 내용 변경 후 재확인 |
| `review complete --target TARGET --section SECTION` | 쓰기 | 검토 완료 |
| `review none --target TARGET --section SECTION --reason REASON` | 쓰기 | 코드 관계 없음 |
| `verify [--report REPORT]` | 읽기 | 네이티브 의존성 검사 |

## 처음 분석하기

`--project`는 기본 현재 폴더다. 적재 공간은 `--store`, `CODEBASE_ANALYSIS_STORE`, 프로젝트 아래 `codebase-analysis` 순으로 고른다. 출력은 기본 `json`, Markdown 코드 블록은 `--format md`다. 쓰기 작성자는 옵션이 환경 변수보다 우선한다. 아래 세 변수는 실행자가 실제 값으로 미리 설정한다. 도구는 누락을 거절하지만 신원을 인증하지 않는다.

```bash
: "${CODEBASE_ANALYSIS_AUTHOR_HARNESS:?}" "${CODEBASE_ANALYSIS_AUTHOR_MODEL:?}" "${CODEBASE_ANALYSIS_AUTHOR_SESSION:?}"
cli=/absolute/path/to/codebase-analysis/src/cli.ts
node "$cli" init
node "$cli" scope set --target demo --start README.md --include README.md --include 'src/**'
node "$cli" analyze --target demo --root .
node "$cli" find parse --target demo --kind sym
node "$cli" neighbors README.md:5-12 --target demo --edge mentions-code --direction out
```

예시는 Git이 추적하는 README.md와 src 아래 소스를 가정한다. 범위는 대상 루트 기준이다. `--start`는 시작 Markdown 파일, `--include`와 `--exclude`는 포함·제외 패턴이다. 각각 반복할 수 있다. 또는 이 세 옵션 대신 `--file`에 다음 형태의 JSON 파일을 준다.

```json
{"schema_version":1,"target":"demo","start":["README.md"],"include":["README.md","src/**"],"exclude":[]}
```

MCP에서는 `scope_set`에 배열과 작성자 정보를 전달한다. 위 마지막 조회에 원문을 추가한 예시는 `neighbors` 도구의 다음 인자에 해당한다.

```json
{"target":"demo","point":"README.md:5-12","edge":"mentions-code","direction":"out","with-text":true}
```

## 읽기

- `find`의 종류는 file, sec, sym이다. `--text`는 원문에서 문자열을 찾고 `--with-text`는 결과 노드에 원문을 붙인다.
- 시작점은 반환된 ID, 경로:줄 또는 경로:시작-끝이다. 지침 줄을 지정하면 근거 구간이 겹치는 간선에서 출발한다. 코드에서는 가장 안쪽 정의를 찾는다. 방향은 in, out, both다. `bundle`은 기본 깊이 2로 양방향을 따라가며 contains는 제외한다.
- `state`와 `items`를 읽는다. 기본 한도는 검색 10개, 나머지 목록 20개, 응답 15,000자다. 현재 페이지 시작 이후의 total은 returned와 remaining의 합이다. truncated이면 같은 요청에 `--cursor`로 next를 넘긴다. 큰 항목은 json_fragment를 complete까지 순서대로 이어 한 번 파싱한다. 상태 안내의 next는 후속 명령이다.
- `unresolved`는 미해결 호출·참조 수, `excluded_proposals`는 제외한 제안 수다. 관계 조회에 제안도 보려면 `--include-proposals`를 준다. 대기열은 미연결, 이름만 일치, 나머지 순이다. `--entry-only`는 시작 지침으로 제한한다.

## 검토 기록

`--from`에 섹션 ID 또는 경로:줄, `--to`에 코드 ID 또는 경로[#이름]을 준다. `--evidence`는 출발 섹션 안의 경로:시작-끝이다. 아래는 README 8행에 src/parser.ts의 parse 동작을 요구하는 문장이 있고 이 함수가 구현임을 확인한 예다.

```bash
node "$cli" propose --target demo --from README.md:8 --to 'src/parser.ts#parse' --type implemented-by --evidence README.md:8-8
node "$cli" review complete --target demo --section README.md:8
node "$cli" proposals --target demo --author-session "$CODEBASE_ANALYSIS_AUTHOR_SESSION"
```

제안 ID로 확인할 때 `--by`에 실제 확인자를 넣는다. 검토 상태와 [제안 유형 및 한계](model.md)를 구분한다.

## 실행 환경 검사

`verify`는 임시 폴더에 의존성을 설치하고 네이티브 애드온 사용 여부를 검사한다. 설치에 네트워크가 필요할 수 있다. 대상 분석 데이터는 변경하지 않는다. `--report`를 주면 해당 경로에 결과를 쓰므로 새 파일 경로를 지정한다.
