# 설치와 MCP 등록

Node.js 24 이상과 Git이 필요하다. 대상 환경은 WSL2 Linux와 Node 24이며 macOS와 Windows는 미검증이다. 스킬 폴더는 package.json과 SKILL.md가 있는 디렉터리다. 숨김 파일과 잠금 파일까지 보존하고 그 폴더에서 `npm ci`를 한 번 실행한다. .npmrc가 설치 스크립트를 끈다. 스킬은 JS와 WASM으로 실행한다.

프로젝트 루트에서 `node /absolute/skill/src/cli.ts status`로 설치 상태를 본다. 미설치는 적재 공간이 아직 없다는 뜻이다. [명령 예시](commands.md)에 따라 작성자를 지정하고 초기화한다. 스킬 설치 위치와 데이터 저장 위치는 분리한다.

## 하네스별 절차

프로젝트에서 디스크로 발견하게 하려면 아래 경로에 스킬 디렉터리 또는 그 디렉터리를 가리키는 링크를 둔다. 이미 있으면 대상을 확인한다. 서버만 사용할 때는 발견 링크를 생략할 수 있다. 등록은 사용자가 예시의 /absolute/skill과 /absolute/project를 실제 절대 경로로 바꿔 수행한다. 등록은 선택 사항이다. 기존 설정을 덮어쓰지 않는다.

| 하네스 | 프로젝트 내 설치 경로 | 새 세션에서 발견 확인 | 사용자 등록 예시 | 도구 확인 |
|---|---|---|---|---|
| Claude Code | 발견 경로 .claude/skills/codebase-analysis | /codebase-analysis | [claude mcp add](../assets/mcp/claude.sh) | 새 세션에서 서버의 status 호출 |
| Codex | 발견 경로 .agents/skills/codebase-analysis | 스킬 목록 | [codex mcp add](../assets/mcp/codex.sh) | 새 세션에서 서버의 status 호출 |
| Antigravity CLI | 발견 경로 .agents/skills/codebase-analysis | /codebase-analysis | [mcpServers 항목](../assets/mcp/agy.json)을 프로젝트 .agents/mcp_config.json에 병합 | 새 세션에서 서버의 status 호출 |

## 서버만 사용할 때

stdio 실행 형식은 `node /absolute/skill/src/mcp.ts --project /absolute/project`다. 프로젝트 기본값은 서버의 현재 폴더다. 필요하면 `--store /absolute/store`를 추가한다. 도구 인자가 서버의 기본 경로를 바꿀 수 있으므로 신뢰하는 환경에서 사용한다. 쓰기에는 도구 인자로 작성자를 지정할 수 있다.

MCP 도구만 사용한다. status 호출로 도구가 연결되는지 확인하고, Skills over MCP를 지원하면 별도로 디스크 링크가 없는 프로젝트에서 스킬 이름과 지침, references/commands.md를 읽을 수 있는지 확인한다. Claude Code의 이 기능은 v2.1.331 이상 대화형 베타이며 `claude -p`에서는 동작하지 않는다. 리소스 전달이 없는 클라이언트에서는 로컬 지침을 제공한다.
