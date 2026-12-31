# 적용 기록

## 가져온 것

| 원천 | 가져온 것 | 바꾼 것 |
|---|---|---|
| rust-repack 2.1.0(이 저장소의 스킬) | 계약의 뼈대(입력 표, 권한 경계, 보존 계약, `COMPLETE`/`INCOMPLETE`와 검사 상태 반환, 충실 번역 → gate → 정리 → 재-gate, 판정 완화를 입력의 허용에 묶는 원칙)와 클린코드 후단의 방식 | 절차는 이 스킬의 엔진 명령으로 새로 썼다. rust-anything의 명령, Rust의 관용 규칙, cargo 검사는 옮기지 않았다. 판정 기준은 TypeScript로 새로 썼다 |

라이선스 고지는 [LICENSE](../LICENSE)에 있다(rust-repack이 계승한 BeautifulRust, rust-anything의 고지를 포함한다).

## 참고만 한 두 원류

| 원류 | 확인한 것 | 결론 |
|---|---|---|
| TS-Anything(`vittalbharadwaj/TS-Anything`, 커밋 `fa544fd`, MIT) | 빌드·시험과 틀린 이식 시험. 인자 변경 누락과 기록 밖 입력의 차이를 통과시켰다 | 코드를 가져오지 않았다. 관측에 호출 뒤 인자와 객체 동일성을 더하고 새 입력이 0건이면 통과가 아닌 설계의 근거로 썼다 |
| typescript-anything(`axoneX-code/typescript-anything`, 태그 `v4.0.0`, MIT) | 틀린 이식이 정답보다 많은 일치를 냈고 기본 비교가 상대 오차 1e-9와 NFC를 허용했다 | 코드를 가져오지 않았다. 경계 입력의 종류(터키어 `İ`, 결합 문자, 짝 없는 서로게이트, `-0`, `NaN`)를 참고했고, 허용 오차를 기본으로 두지 않았다 |

`src/`의 엔진은 두 원류의 코드를 쓰지 않고 새로 썼다. 의존성은 `typescript`와 `@types/node`뿐이다.
