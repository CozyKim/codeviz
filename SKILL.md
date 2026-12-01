---
name: codeviz
description: Python 프로젝트의 모듈 의존 그래프, 트리맵, 시퀀스, C4 시스템 컨텍스트, 데이터 흐름(DFD), 도메인 모델, 상태 머신 다이어그램을 초기화(`codeviz init`)하고 로컬 브라우저로 보여준다. 코드 변경 비교, docstring 확인, 시스템 경계 파악, 코드 근거가 있는 다이어그램 생성·갱신에 사용한다.
---

# codeviz

`<root>`에는 분석할 프로젝트 경로를, `<skill-dir>`에는 이 파일이 있는 디렉터리 경로를 넣는다. 명령은 Python 3.10 이상에서 실행한다. 아키텍처와 상세 계약은 [references/design.md](references/design.md)를 참고한다.

## 실행 모드

- **뷰어 실행**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--port <N>] [--no-open]`
  - CLI가 출력한 loopback URL을 사용자에게 보고하고, 브라우저를 열었다면 세션을 유지한다.
- **단일 HTML 내보내기**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] --export <out.html>`
  - 서버 없이 오프라인으로 열 수 있는 standalone HTML 파일을 생성한다.
- **초기화 (`init`)**: `python3 <skill-dir>/scripts/codeviz.py init --project <root>`
  - 정적 분석(`current.json` 갱신)과 `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, `missingViewTypes` JSON을 출력한다.
- **경량 조회 (`inspect`)**: `python3 <skill-dir>/scripts/codeviz.py inspect --project <root> [--path <dir>] [--symbols] [--limit 100]`
  - `current.json` 전체를 읽지 않고 패키지 요약, 파일 목록, 심볼명·줄 번호를 조회한다.
- **변경 비교 (`--diff`)**: `--diff`는 기본적으로 `HEAD`와 working tree를 비교한다. merge commit이면 `--diff --base HEAD^1`, fast-forward 병합은 병합 직전 커밋을 `--base`에 지정한다.
- **해석 뷰 작성·갱신 (`--refresh`)**: `python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate|->]`. `<TYPE>`은 `sequence`, `context`, `dataflow`, `domain`, `state` 중 하나다. `--input -`로 표준입력(stdin) 파이프 전달도 가능하다.

## 정적 다이어그램 (`#graph`, `#treemap`)

- 모듈 의존 그래프(`#graph`)와 트리맵(`#treemap`)은 정적 분석으로 자동 생성된다.
- `#graph`는 큰 코드베이스에서 패키지 단위로 자동 묶기·테스트 숨김(`tests/`)·가중치 집계 간선을 기본 제공하며, 패키지 카드 더블클릭 또는 `+`/`-`로 제자리 펼치기, 브레드크럼 드릴다운, `TYPE_CHECKING` 숨김, 순환 의존(`순환만`) 필터를 지원한다.
- `#treemap`의 면적은 `.py` 파일의 원본 바이트 크기 기준이며 `--diff` 시 삭제된 파일도 표시한다.

## `codeviz init` 초기화 절차

사용자가 `codeviz init`을 요청(최초 실행 및 재실행 포함)하면 다음 순서로 진행한다.

1. `python3 <skill-dir>/scripts/codeviz.py init --project <root>`를 실행한다.
2. `missingViewTypes`는 아직 파일이 0개인 유형을 알리는 최소 점검표일 뿐, 유형당 1개 상한이 아니다. 먼저 `inspect` 커맨드와 프로젝트 문서·소스를 읽어 진입점, 데이터 파이프라인, 도메인 경계, 상태 머신을 파악한다.
3. 재-`init` 시 이미 저장된 뷰는 `stale` 상태여도 덮어쓰지 않는다. 기존 뷰는 명시적 갱신 요청 시에만 같은 이름으로 갱신한다.
4. 프로젝트에 해당 구조나 근거가 없는 유형(또는 단순 보조 스크립트 수준)은 임의로 만들지 않고 건너뛴다.
5. 근거가 확인된 유형은 아래 분리 기준에 따라 서로 다른 구조적 축마다 별도 `<name>.json` 후보를 작성해 `--refresh <TYPE> --input -` (또는 파일 경로)로 검증·저장한다.
6. 누락 유형 처리를 마친 뒤 `init`을 재실행하고 생성된 뷰 목록·미생성 사유를 보고하며, 요청에 맞게 뷰어를 연다.

## 다이어그램 분리 기준

개수는 프로젝트 특성에 맞게 자율로 정하되, 서로 다른 축을 한 다이어그램에 우겨 넣지 않고 아래 단위로 분리한다.

- **실행 시퀀스 (`sequence`)**: 독립된 진입점 또는 핵심 유스케이스 단위로 분리한다(예: 온라인 조회, 쓰기·인덱싱, 배치 처리, 오류·복구 흐름).
- **C4 시스템 컨텍스트 (`context`)**: 독립 배포·운영 경계 단위로 분리한다. 단일 시스템이면 하나로 표현하고, 외부 행위자와 경계가 뚜렷이 다른 배포 단위가 공존할 때만 나눈다.
- **데이터 흐름 (`dataflow`)**: 소스와 저장소 조합이 다른 독립 데이터 파이프라인 단위로 분리한다(예: 수집·적재, 실시간 검색, 배치 집계·정리).
- **도메인 모델 (`domain`)**: 개념과 관계가 응집된 바운디드 컨텍스트 또는 핵심 애그리게이트 축 단위로 분리한다.
- **상태 전이 (`state`)**: 독립된 수명주기와 전이 규칙을 가진 엔티티·작업 단위로 분리한다.

## 근거(Evidence) 공통 형식

해석 다이어그램의 모든 단계·노드·관계에는 아래 근거 필드를 넣는다.

- `path`: 프로젝트 루트 기준 파일 경로 (`.py`뿐 아니라 `README.md`, `pyproject.toml`, `.yaml`, `.sql` 등 저장소 내 일반 파일도 허용)
- `symbol`: Python 심볼의 qualified name (모듈 전체 또는 비-Python 파일이면 `""` 또는 생략)
- `hash`: **선택 필드**. 생략하면 CLI가 `current.json` 또는 파일에서 현재 해시·`line`·`doc`을 자동 검증 후 채운다. 특정 시점 해시를 엄격 검증하려면 명시할 수 있다.

이후 소스나 파일이 바뀌면 뷰어에서 `stale`(`modified` 또는 `missing`) 상태로 표시된다.

## 해석 뷰 후보 JSON 스키마

### 1. 시퀀스 (`sequence` → `.codeviz/views/sequences/<name>.json`, `#sequence`)

진입점부터 실제 호출을 따라가며 작성한다. 분기 경로는 제목이나 메시지에 조건을 명시한다.

```json
{
  "name": "lowercase-kebab-slug",
  "title": "제목",
  "steps": [
    {
      "source": "참여자 A",
      "target": "참여자 B",
      "label": "호출 메시지",
      "path": "src/app/service.py",
      "symbol": "place_order"
    }
  ]
}
```

### 2. C4 시스템 컨텍스트 (`context` → `.codeviz/views/contexts/<name>.json`, `#context`)

중심 시스템(`system`) 노드 ID와 직접 상호작용하는 `person`·외부 `system`을 정의한다.

```json
{
  "name": "ordering-context",
  "title": "주문 시스템",
  "system": "ordering",
  "nodes": [
    {"id":"ordering","kind":"system","label":"주문 서비스","description":"주문을 접수한다.","path":"app.py","symbol":"create_app"},
    {"id":"customer","kind":"person","label":"구매 고객","description":"상품을 주문한다.","path":"README.md"}
  ],
  "relationships": [
    {"source":"customer","target":"ordering","label":"상품 주문을 제출한다","path":"checkout.py","symbol":"place_order"}
  ]
}
```

### 3. 데이터 흐름 · 도메인 모델 · 상태 전이 (`dataflow`, `domain`, `state`)

`system` 필드 없이 공통 `nodes`·`relationships` 형태를 사용한다.

```json
{
  "name": "lowercase-kebab-slug",
  "title": "제목",
  "nodes": [
    {"id": "node-id", "kind": "<유형별 kind>", "label": "이름", "description": "설명", "path": "src/mod.py", "symbol": "MyClass"}
  ],
  "relationships": [
    {"source": "src-id", "target": "dst-id", "label": "관계 설명", "path": "src/mod.py", "symbol": "MyClass.run"}
  ]
}
```

- **`dataflow`** (`.codeviz/views/dataflows/<name>.json`, `#dataflow`): `kind`는 `external` | `process` | `store`, 관계 `label`은 오가는 데이터 이름.
- **`domain`** (`.codeviz/views/domains/<name>.json`, `#domain`): `kind`는 `entity` | `value`, 노드 선택 필드 `attributes` (문자열 배열), 관계 선택 필드 `sourceCardinality`·`targetCardinality` (확인된 경우만 기재).
- **`state`** (`.codeviz/views/states/<name>.json`, `#state`): `kind`는 `initial` | `state` | `final`, 관계 `label`은 `event [guard]` 형식, 자기 전이 허용.

## 보고 기준

실행 모드와 `--base` 기준, 생성된 URL(및 fragment) 또는 `--export` 경로, `viewErrors`·`stale` 여부, `init` 재실행 결과와 미생성 사유를 함께 보고한다.
