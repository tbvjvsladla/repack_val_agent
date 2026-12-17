---
name: codebase-analysis
description: "Git 프로젝트에서 Markdown 지침과 Python·TypeScript·JavaScript·Rust 코드의 관계를 분석한다. 규칙의 구현 위치, 호출자와 영향 범위, 끊긴 참조, 미연결 섹션을 찾거나 근거가 있는 관계를 제안·검토할 때 쓴다."
---

# 지침과 코드의 관계 분석

디스크 설치에서는 프로젝트 루트에서 `node <스킬 폴더>/src/cli.ts <명령> [옵션]`으로 실행한다. MCP로 제공받았으면 MCP 도구만 사용한다. 도구 이름에서만 공백과 하이픈을 밑줄로 바꾼다. 옵션은 앞의 `--`만 빼고 위치 인자는 표의 꺾쇠 안 이름으로 보낸다.

1. `status --target T`로 시작한다. 기존 범위는 `scope show`로 확인한다. 새 대상이면 저장소와 대상 이름을 정하고 `init`, `scope set`, `analyze` 순으로 진행한다. 쓰기에는 실제 하네스·모델·세션이 모두 필요하다. 원본이 없으면 위치를 확인하고, 낡았다면 재분석 후 판단한다.
2. `overview`로 규모와 미해결 건수를 보고 `find`로 시작점을 좁힌다. 특정 문단에서 코드로 이어지는 관계는 `neighbors`에 줄 범위와 `--edge mentions-code`를 준다. 호출자는 `--edge calls --direction in`, 피호출자는 `out`으로 찾는다. 여러 단계는 `bundle`을 쓴다.
3. 답할 때 파일·줄 구간과 출처를 제시한다. 이름만 일치한 경우와 제안은 따로 밝힌다. 결과가 잘렸으면 `next`로 이어 읽는다. 미해결이나 미연결만으로 구현이 없다고 단정하지 않는다.
4. 검토를 요청받으면 `queue --with-text`로 섹션을 읽고 코드 원문과 대조한다. 관계가 있으면 근거 구간을 붙여 `propose`한 뒤 `review complete`로 표시한다. 관계가 없다고 판단한 경우에만 이유와 함께 `review none`을 쓴다. 판단할 수 없으면 대기열에 둔다. 확인과 재확인은 별도 결정이다.

[설치와 등록](references/installation.md) · [명령과 예시](references/commands.md) · [분석 규칙과 한계](references/model.md) · [출처](references/adaptation.md)

## 명령 표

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
