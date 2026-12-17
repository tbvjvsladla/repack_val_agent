# 설계와 구현의 출처

codegraph의 MIT 저작권과 허가 고지는 [LICENSE](../LICENSE)에 보존했다. 원본의 src/extraction 아래에서 참고한 tree-sitter 추출 방법을 [src/code.ts](../src/code.ts)의 definitions와 extractCode에 다시 작성했다.

| 원본 파일 | 적용한 방법 |
|---|---|
| tree-sitter.ts | 구문 트리를 순회하며 이름 붙은 정의와 호출 위치를 수집한다 |
| languages/python.ts | function_definition, class_definition, call 노드를 구분한다 |
| languages/javascript.ts | 함수 선언과 메서드, 호출식을 구분한다 |
| languages/typescript.ts | JS 계열 구문에 인터페이스와 타입 별칭 등 정의를 추가한다 |
| languages/rust.ts | function_item과 function_signature_item, impl 소유자, call_expression을 구분한다 |

문법은 패키지의 WASM 파일에서 읽는다. 해석은 범위와 import 안에서 후보가 하나인 경우로 좁혔다. SQLite와 Rust 커널, 데몬, 프레임워크별 추론은 가져오지 않았다.

auto-ontology(Apache-2.0)의 모델에서 선언 관계와 추론 관계의 구분, 출처와 검토 상태를 참고했다. context-mode(Elastic-2.0)에서는 위치 우선 응답, 길이 제한과 이어받기, 호출자가 지정한 검색 조건만 적용하는 방식을 참고했다. 두 프로젝트의 코드는 포함하지 않았다. 런타임 의존성은 package-lock.json에 따라 설치 시 받는다.
