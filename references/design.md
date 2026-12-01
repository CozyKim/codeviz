# codeviz 기술 설계 문서

`codeviz`는 Python 프로젝트의 모듈 구조, 크기 분포, 실행·데이터·도메인·상태 설계를 로컬 브라우저로 시각화하는 공용 스킬이다. 이 문서는 모든 Python 프로젝트에 공통으로 적용되는 사양을 다룬다.

## 1. 배경과 설계 결정

초기 `codeviz`는 정적 모듈 의존 그래프와 트리맵 2종으로 시작해 C4 시스템 컨텍스트, 데이터 흐름, 도메인 모델, 상태 전이와 `codeviz init` 절차까지 확장되었다. 정적 import 분석만으로는 실행 흐름이나 시스템 경계를 읽기 어렵고, 별도 문서만 두면 코드 변경과 쉽게 어긋나기 때문이다.

- **대상 코드 미실행 정적 분석**: `analysis_engine.py`는 대상 프로젝트를 import하거나 실행하지 않고 `ast`와 `tokenize`로 파싱한다. `--diff` 비교 시에도 `git ls-tree`와 `git cat-file --batch`로 blob을 직접 읽어 워킹 트리를 체크아웃하지 않는다.
- **정적 분석과 에이전트 해석의 분리**: 정적 2종(`#graph`, `#treemap`)은 CLI가 자동 생성하고, 나머지 5종(`#sequence`, `#context`, `#dataflow`, `#domain`, `#state`)은 코딩 에이전트가 코드·문서를 읽어 후보 JSON을 작성한다. 전용 백그라운드 daemon이나 자동 LLM 호출은 두지 않는다.
- **자동 해시 기록과 비-Python 근거**: 후보 JSON은 `path`와 선택적 `symbol`만 적어 보내도 `extract_evidence()`가 `current.json` 또는 저장소 파일(예: `README.md`, `pyproject.toml`, SQL/YAML)의 SHA-256 해시를 검증·자동 채움한다. `hash`를 명시한 경우에는 엄격 일치 여부를 검증하고, 모든 스키마·근거 오류를 한 번에 모아서 보고한다.
- **오프라인 번들 ELK 레이아웃과 로컬 서빙**: 그래프형 뷰(`#graph`, `#context`, `#dataflow`, `#domain`, `#state`)는 스킬 내부 `assets/vendor/elk.bundled.js`를 사용해 오프라인으로 레이아웃을 계산한다. `serve()`는 `127.0.0.1`에서 `127.0.0.1:<port>` 및 `localhost:<port>` Host 헤더만 허용하고, `--export`로 단일 오프라인 HTML 파일 생성도 지원한다.

## 2. 7가지 다이어그램 체계

| 유형 (Fragment) | 주체 | 답하는 질문 | 선 / 면적의 의미 |
| --- | --- | --- | --- |
| 모듈 의존 그래프 (`#graph`) | 정적 자동 | 어떤 패키지·모듈이 무엇을 import하며 바뀌었는가 | 선: 패키지 집계 또는 로컬 import 방향(`typeOnly`는 점선) |
| 크기 트리맵 (`#treemap`) | 정적 자동 | 어느 파일과 폴더가 코드 비중이 큰가 | 면적: `.py` 파일의 원본 바이트(`sizeBytes`, `--diff` 시 삭제 파일 포함) |
| 실행 시퀀스 (`#sequence`) | 에이전트 해석 | 주요 시나리오가 어떤 호출 순서로 흐르는가 | 선: 단계별 호출 주체·대상·메시지(`steps`) |
| C4 시스템 컨텍스트 (`#context`) | 에이전트 해석 | 중심 시스템(`system`)과 외부 경계는 무엇인가 | 선: 사용자·외부 시스템과의 요청 방향 |
| 데이터 흐름 (`#dataflow`) | 에이전트 해석 | 데이터가 어디서 들어와 가공·저장되는가 | 선: `external`·`process`·`store` 간 이동 데이터 이름 |
| 도메인 모델 (`#domain`) | 에이전트 해석 | 핵심 `entity`·`value`와 관계는 무엇인가 | 선: 도메인 관계 및 확인된 기수(`Cardinality`) |
| 상태 전이 (`#state`) | 에이전트 해석 | 대상 상태가 어떤 사건·조건으로 바뀌는가 | 선: `event [guard]` 전이(자기 전이 허용) |

## 3. 구성과 데이터 흐름

```mermaid
flowchart LR
  CLI["codeviz.py (CLI · HTTP · Export)"] --> AE["analysis_engine.py (AST · Git blob)"]
  AE --> CUR[".codeviz/analysis/current.json"]
  AG["에이전트 (inspect / --refresh --input)"] -->|"extract_evidence 검증 및 자동 해시"| VIEWS[".codeviz/views/<유형>/"]
  CUR --> PAY["Project.payload() · load_views()"]
  VIEWS --> PAY
  PAY -->|"GET /data.json (ETag)"| HTTP["ThreadingHTTPServer (127.0.0.1)"]
  PAY -->|"--export"| HTML["단일 오프라인 HTML"]
  HTTP -->|"2초 폴링 · 304/200"| UI["assets/viewer.html + viewer.css + viewer.js + elk.bundled.js"]
```

1. `Project.scan()`이 `working_signature()`로 `.py` 파일의 경로·inode·mtime·크기 지문을 확인하고, 변경 시 `analyze()`를 실행해 UTF-8 JSON(`ensure_ascii=False`)으로 `current.json`을 쓴다.
2. `analysis_engine.py`는 상대 import를 POSIX 경로로 직접 해석해 하이픈 디렉터리에서도 동작하며, `src`/`lib`/`app`/`backend`/`python` 및 `__init__.py` 경계로 다중 소스 루트를 자동 인식해 동명 모듈 간선을 구분한다. `@property`/setter 같은 동일 qualname 심볼은 첫 `doc`과 `line`을 유지한 채 전체 본문 조각을 합쳐 해시하고, `if TYPE_CHECKING:` 블록 안의 import에는 `typeOnly` 플래그를, 테스트 경로에는 `isTest` 플래그를 붙인다.
3. `Project.payload()`는 `current`, 선택적 `base`, `load_views()` 결과, 개별 뷰 파싱 오류(`viewErrors`)를 결합해 `/data.json` 응답을 만든다. 뷰 디렉터리 및 비-Python 근거 파일의 stat 지문이 같으면 캐시를 재사용한다.

## 4. `init` · `inspect` · `refresh` · `export` 저장 구조

- **CLI `init` vs `inspect` vs `refresh`**: `init`은 `.codeviz/` 디렉터리와 `.gitignore`를 만들고 `current.json`을 갱신한 뒤 `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, `missingViewTypes` JSON을 출력한다. `inspect`는 `--path`, `--symbols`, `--limit`으로 `current.json` 전체를 읽지 않고 패키지 요약과 파일·심볼 목록을 가볍게 조회한다. `--refresh <TYPE> --input <file|->`는 표준입력(`-`)이나 파일에서 후보 JSON을 읽어 검증 후 저장한다.
- **기존 뷰 보존과 능동적 분리 생성**: 재-`init` 시 이미 저장된 뷰는 `stale` 상태여도 덮어쓰지 않고 보존한다. 근거가 확인되지 않는 유형은 임의로 만들지 않고 건너뛴다. `missingViewTypes`는 0개인 유형을 알리는 최소 기준이며, 각 유형은 프로젝트 특성에 따라 진입점·파이프라인·도메인 경계·상태 머신 단위로 여러 `<name>.json`을 생성할 수 있다.

```text
<project>/.codeviz/
├── .gitignore                  # "*" (분석·뷰 산출물 Git 추적 제외)
├── analysis/
│   └── current.json            # 최신 정적 모듈 그래프 및 심볼 해시·docstring·sizeBytes·isTest
└── views/
    ├── sequences/<name>.json   # 실행 시퀀스 (kebab-case 슬러그)
    ├── contexts/<name>.json    # C4 시스템 컨텍스트 (system 필드 필수)
    ├── dataflows/<name>.json   # 데이터 흐름 (external / process / store)
    ├── domains/<name>.json     # 도메인 모델 (entity / value, attributes·기수 선택)
    └── states/<name>.json      # 상태 전이 (initial / state / final)
```

```sh
python3 <skill-dir>/scripts/codeviz.py init --project <root>
python3 <skill-dir>/scripts/codeviz.py inspect --project <root> [--path <dir>] [--symbols] [--limit 100]
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] [--port <N>] [--no-open]
python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate.json|->]
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] --export <out.html>
```

세부 JSON 스키마와 보고 절차는 [SKILL.md](../SKILL.md)를 따른다.

## 5. JSON 계약, 근거 상태, diff 비교

- **근거 검증과 `staleReason`**: 저장 시 `extract_evidence()`는 Python 파일/심볼 또는 저장소 내 일반 파일의 SHA-256 해시를 기록한다. 조회 시 `load_views()`가 최신 상태와 대조해 변경되었으면 `stale: true, staleReason: "modified"`, 파일이나 심볼이 사라졌으면 `stale: true, staleReason: "missing"`을 부여하며 `savedDoc`과 최신 `doc`을 함께 전달한다.
- **오류 격리와 원자적 쓰기**: `write_atomic()`은 심볼릭 링크 이탈을 차단하고 임시 파일 교체로 원자적으로 쓴다. 개별 뷰 JSON 하나가 손상되어도 `viewErrors`에만 기록하고 나머지 뷰와 그래프는 정상 서빙한다.
- **Git 기준 비교**: `--diff`는 기본적으로 `HEAD`와 워킹 트리를 비교한다. 첫 커밋 전 저장소는 빈 그래프와 `"첫 커밋 전"` 라벨을 사용한다. merge commit 비교에는 `--base HEAD^1`을 지정한다.

## 6. 뷰어 상호작용, 패키지 클러스터링, 제한 사항

- **계층형 패키지 묶기와 집계 간선 (`#graph`)**: 디렉터리 트리를 기반으로 단일 자식 경로를 압축하고(예: `src/order_app`), 모듈이 25개를 넘으면 기본적으로 상위 패키지 단위로 접고 `tests/`를 숨긴 상태로 시작한다. 패키지 사이의 다중 import는 가중치가 표시된 하나의 집계 간선으로 합쳐지며, 클릭 시 포함된 개별 `source -> target` 목록을 인스펙터에 표시한다.
- **제자리 펼침, 드릴다운, 순환 탐색**: 패키지 카드 더블클릭이나 `+`/`-` 버튼으로 해당 패키지만 compound 그룹으로 펼치고, `↘` 버튼 또는 브레드크럼으로 특정 패키지 내부에 드릴다운한다. `1단계`·`2단계`·`전체` 깊이 프리셋, `테스트 숨김`, `TYPE_CHECKING 숨김`, Tarjan SCC 기반 `순환만` 필터, `선택 주변만(F)`(양방향/호출자/의존대상)을 지원한다.
- **통합 뷰포트와 5종 해석 뷰**: `#graph`, `#sequence`, `#context`, `#dataflow`, `#domain`, `#state`는 공통 `CanvasViewport`(커서 기준 휠 확대·축소, 드래그 패닝, 화면 맞춤 `Fit`/`0`)를 사용한다. 4개 네트워크형 해석 뷰는 `elkjs`로 라벨 충돌 없이 배치되며, `#sequence`의 단계 상세 패널과 4종 인스펙터는 `stale` 비교와 `"그래프에서 모듈 보기"` 점프를 지원한다. `#treemap`은 Squarified 알고리즘으로 면적을 분할한다.
- **제한 사항**: Python 3.10 이상이 필요하다. 정적 `ast` 분석은 동적 `importlib` 호출이나 외부 패키지를 간선에 포함하지 않는다.

## 참고 소스 및 테스트

- [SKILL.md](../SKILL.md)
- [codeviz.py](../scripts/codeviz.py)
- [analysis_engine.py](../scripts/analysis_engine.py)
- [viewer.html](../assets/viewer.html)
- [viewer.css](../assets/viewer.css)
- [viewer.js](../assets/viewer.js)
- [elk.bundled.js](../assets/vendor/elk.bundled.js)
- [test_analysis_engine.py](../tests/test_analysis_engine.py)
- [test_codeviz.py](../tests/test_codeviz.py)
