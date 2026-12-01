# codeviz

Python 프로젝트 구조를 로컬 브라우저에서 7종 다이어그램으로 보여 주는 에이전트 스킬입니다.

- 정적 분석으로 자동 생성: 모듈 의존 그래프(`#graph`), 크기 트리맵(`#treemap`)
- 에이전트가 코드 근거를 붙여 작성: 실행 시퀀스, C4 시스템 컨텍스트, 데이터 흐름(DFD), 도메인 모델, 상태 전이

대상 코드를 import하거나 실행하지 않고 `ast`로 파싱합니다. 외부 Python 패키지 의존성은 없습니다.

## 설치

Python 3.10 이상이 필요합니다. Claude Code에서는 스킬 디렉터리에 clone합니다.

```sh
git clone https://github.com/CozyKim/codeviz.git ~/.claude/skills/codeviz
```

## 사용

```sh
python3 scripts/codeviz.py init --project <root>          # 정적 분석과 누락 뷰 점검
python3 scripts/codeviz.py --project <root>               # 로컬 뷰어 실행
python3 scripts/codeviz.py --project <root> --diff        # HEAD 대비 변경 비교
python3 scripts/codeviz.py --project <root> --export out.html  # 단일 오프라인 HTML
```

에이전트용 절차와 JSON 스키마는 [SKILL.md](SKILL.md), 설계는 [references/design.md](references/design.md)에 있습니다.

## 테스트

```sh
python3 -m unittest discover -s tests
```

## 라이선스

[Apache-2.0](LICENSE). 번들된 `assets/vendor/elk.bundled.js`([elkjs](https://github.com/kieler/elkjs))는 [EPL-2.0](assets/vendor/LICENSE-elkjs.md)을 따릅니다.
