# 앱 전체 이식

원본이 무슨 언어든 CLI 프로그램이나 HTTP 서버를 통째로 TypeScript로 옮긴다. 비교는 바깥에서 한다: 명령을 실행해 종료 코드·stdout·stderr·만든 파일을, 서버에 요청을 보내 상태·헤더·본문을 견준다. 입력·권한·반환은 [SKILL.md](../SKILL.md)와 같고, 형식의 정의는 [엔진 계약 11절](engine.md#11-앱)에 있다. WebSocket과 스트리밍 HTTP는 다루지 않는다.

**원본은 격리 없이 실행된다**([권한 경계와 안전](../SKILL.md#권한-경계와-안전)). 직접 쓰는 case는 작업 폴더 안의 파일만 읽고 쓰게 만들고, 바깥에 영향이 있는 명령·경로는 입력이 허용할 때만 case로 쓴다. 원본이 자기 작업 폴더 밖(DB, 외부 서비스)에 상태를 두면 case 사이의 결과가 달라지므로 그 사실을 반환한다.

## 1. 의무 목록

원본을 읽어 모든 하위 명령·플래그·경로를 `obligations`에 적는다. `obligations` 검사는 **적은 것**마다 case가 있는지만 본다. 빠뜨린 플래그는 검사되지 않는다.

앱 폴더 `<app-dir>`(예: `<out>/<이름>/`)에 다음 내용의 `app.json`을 만든다.

```json
{
  "schema": 1,
  "app": "wc",
  "kind": "cli",
  "source": { "root": "../../app", "files": ["wc.pl"], "command": ["perl", "{root}/wc.pl"] },
  "port": { "entry": "src/main.ts" },
  "obligations": [
    { "id": "count", "kind": "command", "name": "count" },
    { "id": "numbered", "kind": "flag", "name": "-n" }
  ],
  "decisions": []
}
```

HTTP면 `kind`가 `http`이고 의무는 경로마다 `{"id":"sum","kind":"route","name":"POST /sum"}`처럼 적는다.

`package.json`은 `{"private":true,"type":"module"}`이다. `source.root`는 앱 폴더 기준이고 `{root}`는 그 절대 경로가 된다. `source.files`에는 동작을 정하는 원본 파일을 모두 적는다(`drift`가 견준다). 컴파일하는 언어는 원본 폴더에 쓰지 않도록 이미 만든 실행 파일이나 인터프리터 명령을 쓴다. JVM이 메모리 한도(4096 MiB) 안에서 뜨지 못하면 명령에 `-Xmx1g`를 적는다.

## 2. case

`<app-dir>/cases.jsonl`에 `expect` 없이 한 줄에 case 하나를 적는다. 바이트 값은 base64다.

```json
{"id":"c2","covers":["count","numbered"],"argv":["-n","count"],"stdin":"b25lIHR3bwp0aHJlZQo=","env":{},"files":{}}
```

```json
{"id":"h1","covers":["sum"],"requests":[{"method":"POST","path":"/sum","headers":{},"body":"eyJ2YWx1ZXMiOlsxLDJdfQ=="}]}
```

HTTP는 `app.json`의 `kind`가 `http`이고 서버는 `PORT` 환경 변수의 포트를 `127.0.0.1`에서 들어야 한다(원본과 port 모두). case마다 서버를 새로 띄운다. 환경 변수는 `PATH`, `HOME`(작업 폴더), `LANG=C.UTF-8`과 case의 `env`뿐이다.

case는 사용자가 준 것을 먼저 넣고, 의무마다 정상·경계·오류(잘못된 인자, 빈 입력, 마지막 줄바꿈 없음, ASCII 밖의 글자, 많은 입력)를 더한다. 줄이나 낱말을 여럿 담은 입력을 넣는다(5절의 `fresh`가 그것을 변형한다).

## 3. 기록

```sh
node <skill-dir>/src/cli.ts app record <app-dir>
```

원본을 돌려 case의 `expect`와 `recorded/source/`를 쓴다. 비결정이거나 결과가 없는(시간 초과 5초, 죽음) case가 있으면 1이다. 시각·경로·난수가 출력에 섞이면 `mask`가 필요하다. `mask`는 입력의 허용이 있어야 한다. `decisions`에 `{"kind":"mask","target":"c1","field":"stdout","pattern":"\\d{4}-\\d\\d-\\d\\d","reason":"…"}`처럼 적는다. `field`는 `stdout`, `stderr`, `body`, `header:<이름>`, `file:<경로>`다.

## 4. port

`port.entry`가 진입 파일이다. 읽을 수 있는 곳은 `src/`, `package.json`, `node_modules/`와 case의 작업 폴더이고 쓸 수 있는 곳은 작업 폴더뿐이다. 원본 폴더와 자식 프로세스에는 닿지 못한다. 쓸 수 있는 내장 모듈과 전역은 [source 검사](engine.md#91-source-검사)에 있고, TypeScript 규칙은 [클린코드 기준](clean-code.md)의 「엔진의 제약」, 언어별 함정은 [Python](languages/python.md)·[JavaScript](languages/javascript.md)·[Go](languages/go.md)에 있다(다른 언어는 원본 언어의 문서를 확인한다).

- 인자는 `process.argv.slice(2)`, 종료 코드는 `process.exitCode`로 낸다(`process.exit`는 남은 출력을 잘라 낼 수 있다).
- 원본의 usage·오류 글도 같은 흐름에 같은 바이트로 낸다.
- **HTTP는 `date`·`connection`·`keep-alive`를 뺀 모든 응답 헤더가 같아야 한다.** 원본 서버가 붙이는 `server`, `content-length`, `content-type`까지 맞춘다. Node는 길이를 적지 않으면 `transfer-encoding: chunked`를 붙인다. 원본이 둘 다 보내지 않으면 응답을 쓰기 전에 `response.useChunkedEncodingByDefault = false`를 둔다. 첫 `app gate`의 `replay` 세부가 다른 헤더를 알려 준다.

## 5. gate와 정리

```sh
node <skill-dir>/src/cli.ts app gate <app-dir>
```

| 검사 | 보는 것 |
|---|---|
| `obligations` | 의무마다 case가 있다 |
| `cases` | 원본을 다시 돌린 결과가 기록과 같다 |
| `drift` | 원본 파일이 그대로다 |
| `determinism` | 원본 두 번의 결과가 같다 |
| `replay` | port의 결과가 모든 case에서 같다 |
| `fresh` | case를 변형한 새 입력에서 원본과 port가 같다. 줄 빼기·되풀이·뒤집기와 낱말, HTTP는 마지막 요청 빼기·되풀이. 명령 인자·환경·경로·헤더·본문은 바꾸지 않는다 |
| `source`, `types` | port의 규칙과 타입 |

모두 통과해야 한다. **`fresh`가 `warning`이면 기록한 답을 외운 port를 가려내지 못한 것이다.** JSON처럼 줄이나 낱말을 옮기면 깨지는 입력만 있는 앱에서 자주 그렇다. 반환에 적는다(`argv`만 있는 앱도 같다).

통과는 case가 다룬 곳의 일치다. port를 다 만든 뒤에, port를 쓰며 알게 된 갈래(분기, 오류, 인자 조합)를 겨냥한 **새 case를 더해** `app record`와 `app gate`를 다시 돌린다. 여기서 드러난 차이는 port를 고친다.

통과하면 `mkdir -p <app-dir>/evidence` 뒤 `gate.json`을 `evidence/gate-faithful.json`에, `src/`를 `evidence/src-faithful`에 복사한다(`src-faithful`이 남아 있으면 먼저 지운다. 겹쳐 들어간다). [클린코드 기준](clean-code.md)으로 정리하고 `app gate`를 다시 통과시켜 `evidence/gate-clean.json`을 남긴다. 고칠 수 없이 깨지면 `rm -rf <app-dir>/src && cp -r <app-dir>/evidence/src-faithful <app-dir>/src`로 되돌린다.

앱에는 `enable`이 없다. 호출하는 쪽을 port로 바꾸는 것은 입력의 허용이 있는 별도의 편집이며, 하지 않았으면 그렇게 반환한다.
