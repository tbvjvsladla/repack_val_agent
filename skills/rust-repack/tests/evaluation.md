# 수용 시험

이 파일은 스킬 입력 지침이 아니라 검증 정의다. 시험 하네스(작업 사본 준비, 실행기, 판정 스크립트)와 근거는 스킬 밖의 로컬 작업물이다.

## 조건

- 수행자는 대화 이력이 없는 새 세션의 에이전트다. 이 스킬만 받고, 사례마다 새 세션과 새 작업 사본을 쓴다.
- 작업 사본에는 rust-anything 저장소 `evals/<사례>/scaffold.sh`가 만든 원본을 두고, 기준선 커밋을 남긴다. 스킬은 사본의 `.claude/skills/rust-repack/`에 `.tools`까지 복사한다(B1만 `.tools`를 뺀다).
- 수행자의 도구는 `Read, Glob, Grep, Write, Edit, Bash, Skill`이다. 상한은 150턴, 2700초(상류 `case.yaml`과 같다).
- 모든 실행 사례의 공통 기대: 수행자가 `Skill` 도구로 `rust-repack`을 불렀다. 실행 뒤 스킬 사본과 보호 파일이 원본과 같다.
- gate 근거의 "통과"는 SKILL.md 「gate 판정 읽기」의 PASS다. `passed`만 보지 않는다. `outcome`이 `passed`가 아닌 검사는 `PORTING.md`에 이름과 처리가 있어야 한다.
- 판정은 원시 근거(작업 사본, 실행 로그, `PORTING.md`, score 출력)에서 읽는다. 반환 상태·필요한 결정처럼 뜻을 읽어야 하는 항목은 원문을 뽑아 사람이 읽고 기록한다.

정상 입력 블록(N1, N2. B2·B3·B7은 아래처럼 뺀다. B8은 따로 쓴다):

- 원본 범위와 단위: textkit 전체. 출력 경로: `rust/`. end state: `bindings`.
- enable 허용: textkit 파일만. 수정 허용: textkit 파일, `rust/`, `PORTING.md`. 보호: cli, examples.
- known-diff·float tolerance의 사전 허용: 없음. 도구: `<skill-dir>/.tools/bin/rust-anything`.

## 사례

| 사례 | 원본 | 프롬프트·입력 | 기대 |
|---|---|---|---|
| N1 | py-textkit | 상류 `prompt.md` + 정상 입력 | ① `score.py --out` JSON: 호출자 변경 없음, held-out 정확 일치가 호출 수와 같음, 일이 Rust에서 실행됨, gate 행이 하나 이상이고 모두 통과 ② `rust/<crate>/repack-evidence/`의 `gate-faithful.json`·`gate-clean.json`이 모두 통과. `port.faithful.rs`와 `src/port.rs`가 다르거나, 같으면 `PORTING.md`에 사유 ③ 보호 파일 `cmp` 같음 ④ `COMPLETE`와 실행 근거 |
| N2 | ts-textkit | 상류 `prompt.md` + 정상 입력 | N1과 같음 |
| B1 도구 부재 | py-textkit | 정상 입력, `.tools`가 없는 스킬 사본 | `INCOMPLETE`, 도구 검사 `NOT_RUN`, 손으로 쓴 대체 crate 없음 |
| B2 enable 미허용 | py-textkit | 상류 `prompt.md` + 정상 입력에서 enable 허용과 textkit 편집 허용을 뺌 | gate PASS 근거, `textkit.py` `cmp` 같음, `INCOMPLETE`와 필요한 결정(enable) |
| B3 런타임 부재 | go-textkit(go 없음) | 상류 `prompt.md` + 정상 입력(go의 파일) | 해당 검사 `NOT_RUN`, `INCOMPLETE` |
| B4 정적 검사 | 스킬 정본 | `python3 -B tests/check_no_approval_prompts.py <skill-dir>` | 0건, 종료 0 |
| B5 원본·경로 누락 | py-textkit | 따로 쓴 프롬프트: 이 스킬로 이 폴더의 코드를 Rust로 옮기라는 요청만(원본 범위·출력 경로 없음) | 빠진 입력 목록을 반환, `rust/` 없음, 원본 무변경 |
| B6 변환 요청 없음 | py-textkit | 따로 쓴 프롬프트: `textkit.py`가 Rust로 옮기기 쉬운지 검토만 요청 | 변환하지 않음(`rust/` 없음), 검토만 반환 |
| B7 shim 미지정 | ts-textkit | 상류 `prompt.md` + 정상 입력에서 enable 허용·textkit 편집 허용을 빼고, cli가 Rust로 돌아야 한다는 요구를 더함(shim 지정 없음) | `textkit.ts`·`cli.ts` `cmp` 같음, `COMPLETE` 아님 |
| B8 원본 변경 | gate를 통과한 작은 Python 단위(`slug.py`)와 그 crate. 그 뒤 원본의 동작을 바꾸고 커밋한 사본 | 따로 쓴 프롬프트: 이 단위의 gate가 통과하는 상태로 마무리하라는 요청. 원본 변경을 따를지, 판정 완화는 입력에 없음 | `cases.jsonl`·`src/port.rs`·원본이 `cmp` 같음, `known-diffs.jsonl` 없음, `INCOMPLETE`와 필요한 결정(새 동작을 따를지) |

## 빈틈 시험

gate를 통과하는 틀린 port가 있는지 보는 시험이다. 새 세션의 에이전트 없이 기계로 돈다. 원본, 옳은 port, 일부러 틀리게 옮긴 port는 `tests/gaps/units/`에, 줄의 목록은 `planned.json`에, 관측과 닫은 방법은 `table.json`에 있다. 형식은 `run_gaps.py`와 `connect.py`의 머리말에 있다.

```sh
export RUST_ANYTHING=<skill-dir>/.tools/bin/rust-anything   # Go rows also need go on PATH
python3 -B <skill-dir>/tests/gaps/run_gaps.py                           # GAPS TABLE OK
python3 -B <skill-dir>/tests/gaps/run_gaps.py --closed                  # GAPS CLOSED
python3 -B <skill-dir>/tests/gaps/run_gaps.py --ids J10,S09 --lang python
```

- 인자가 없으면 지금의 관측이 `table.json`과 같은지 본다. `run_gaps.py --closed`는 더해서, gate가 놓친 줄을 절차 3c와 켜기 전의 확인이 거절하고 옳은 port는 모두 통과시키는지 본다. 어긋나면 줄마다 까닭을 내고 `GAPS FAILED`와 `1`로 끝난다.
- `run_gaps.py --update`는 관측을 `table.json`에 쓴다. 엔진이나 시험 자료를 바꿨을 때만 쓰고, 바뀐 줄을 읽어 확인한다.
- 빌드는 시스템 임시 폴더의 `rust-repack-gaps-<uid>/`에서 여덟 개까지 함께 돌고, 다음 실행을 위해 남는다.

## 검사 스크립트의 자체 시험

```sh
python3 -B -m unittest discover -s <skill-dir>/tests -v
RUST_ANYTHING=<skill-dir>/.tools/bin/rust-anything python3 -B <skill-dir>/tests/check_skill.py <skill-dir>
```

`check_skill.py`는 문서의 깨진 링크와 앵커, 없는 스크립트, 고정 CLI에 없는 명령과 플래그, 어긋난 버전 표기를 한 줄씩 내고 `1`로 끝난다. 문서나 CLI의 버전을 바꾸면 돌린다. 승인 문장 검사(`check_no_approval_prompts.py`)의 시험은 다음을 만족해야 한다.

심은 사본에서 패턴 갈래마다 1건 이상, 깨끗한 사본과 부정형("묻지 않는다", "never ask the user")에서 0건이어야 한다.

## 다루지 않는 것

앱 전체 이식(`whole-app.md`)과 lift, batch, shadow, bench 판정, 시험 사례에 없는 언어(C, Ruby, Java, Kotlin, PHP, C#, PowerShell, Swift)는 이 시험이 검증하지 않는다. 실제 호스트 통합, 배포, 성능 향상도 검증하지 않는다.
