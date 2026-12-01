# codeviz technical design

`codeviz` is a shared skill that shows a Python project's module structure, size distribution, and its execution, data, domain, and state design in a local browser. This document covers the specification that applies to every Python project.

## 1. Background and design decisions

`codeviz` started with two static views, a module dependency graph and a treemap. It then grew to cover the C4 system context, data flow, domain model, state machine, and the `codeviz init` procedure. Static import analysis alone does not show execution flow or system boundaries, and separate documents drift away from code changes easily.

- **Static analysis that never runs the target code**: `analysis_engine.py` does not import or execute the target project. It parses the source with `ast` and `tokenize`. For `--diff`, it reads blobs directly with `git ls-tree` and `git cat-file --batch` and does not check out the working tree.
- **Static analysis and agent interpretation are separate**: the CLI generates the two static views (`#graph`, `#treemap`) automatically. A coding agent reads the code and docs and writes candidate JSON for the other five (`#sequence`, `#context`, `#dataflow`, `#domain`, `#state`). There is no background daemon and no automatic LLM call.
- **Automatic hashes and non-Python evidence**: a candidate JSON can carry only `path` and an optional `symbol`. `extract_evidence()` then verifies the SHA-256 hash from `current.json` or from a repository file (for example `README.md`, `pyproject.toml`, SQL, YAML) and fills it in. If `hash` is given, it must match exactly. All schema and evidence errors are collected and reported at once.
- **Bundled offline ELK layout and local serving**: the graph-style views (`#graph`, `#context`, `#dataflow`, `#domain`, `#state`) compute their layout offline with the bundled `assets/vendor/elk.bundled.js`. `serve()` listens on `127.0.0.1` and accepts only the `127.0.0.1:<port>` and `localhost:<port>` Host headers. `--export` writes a single offline HTML file.

## 2. Seven diagram types

| Type (fragment) | Made by | Question it answers | Meaning of lines / area |
| --- | --- | --- | --- |
| Module dependency graph (`#graph`) | Static, automatic | Which packages and modules import what, and what changed? | Line: aggregated package edge or local import direction (`typeOnly` is dashed) |
| Size treemap (`#treemap`) | Static, automatic | Which files and folders hold the most code? | Area: raw bytes of each `.py` file (`sizeBytes`; with `--diff`, deleted files are included) |
| Execution sequence (`#sequence`) | Agent interpretation | In what call order does a key scenario run? | Line: caller, callee, and message of each step (`steps`) |
| C4 system context (`#context`) | Agent interpretation | What is the central system (`system`) and its external boundary? | Line: request direction to and from people and external systems |
| Data flow (`#dataflow`) | Agent interpretation | Where does data come in, get processed, and get stored? | Line: name of the data that moves between `external`, `process`, and `store` |
| Domain model (`#domain`) | Agent interpretation | What are the core `entity` and `value` types and their relationships? | Line: domain relationship and confirmed cardinality |
| State machine (`#state`) | Agent interpretation | Which events and conditions change the state of a target? | Line: `event [guard]` transition (self-transitions allowed) |

## 3. Components and data flow

```mermaid
flowchart LR
  CLI["codeviz.py (CLI · HTTP · Export)"] --> AE["analysis_engine.py (AST · Git blob)"]
  AE --> CUR[".codeviz/analysis/current.json"]
  AG["Agent (inspect / --refresh --input)"] -->|"extract_evidence: validate + auto-hash"| VIEWS[".codeviz/views/<type>/"]
  CUR --> PAY["Project.payload() · load_views()"]
  VIEWS --> PAY
  PAY -->|"GET /data.json (ETag)"| HTTP["ThreadingHTTPServer (127.0.0.1)"]
  PAY -->|"--export"| HTML["Single offline HTML"]
  HTTP -->|"2 s polling · 304/200"| UI["assets/viewer.html + viewer.css + viewer.js + elk.bundled.js"]
```

1. `Project.scan()` checks a fingerprint of the path, inode, mtime, and size of each `.py` file with `working_signature()`. On a change, it runs `analyze()` and writes `current.json` as UTF-8 JSON (`ensure_ascii=False`).
2. `analysis_engine.py` resolves relative imports directly as POSIX paths, so it also works in hyphenated directories. It detects multiple source roots automatically (`src`, `lib`, `app`, `backend`, `python`, and `__init__.py` boundaries) and keeps edges between same-named modules apart. For symbols that share a qualified name, such as a `@property` and its setter, it keeps the first `doc` and `line` and hashes all body fragments together. Imports inside an `if TYPE_CHECKING:` block get the `typeOnly` flag, and test paths get the `isTest` flag.
3. `Project.payload()` combines `current`, an optional `base`, the result of `load_views()`, and per-view parse errors (`viewErrors`) into the `/data.json` response. When the stat fingerprints of the view directories and the non-Python evidence files are unchanged, it reuses the cache.

## 4. `init`, `inspect`, `refresh`, `export`, and storage layout

- **CLI `init` vs `inspect` vs `refresh`**: `init` creates the `.codeviz/` directory and its `.gitignore`, updates `current.json`, and prints JSON with `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, and `missingViewTypes`. `inspect` takes `--path`, `--symbols`, and `--limit` and lists the package summary, files, and symbols without reading all of `current.json`. `--refresh <TYPE> --input <file|->` reads a candidate JSON from standard input (`-`) or a file, validates it, and saves it.
- **Keep existing views, split new ones by axis**: on a rerun of `init`, views that already exist are kept and not overwritten, even when they are `stale`. Types without confirmed evidence are skipped, not invented. `missingViewTypes` is the minimum signal for types with zero views. Each type can have several `<name>.json` files, split by entry point, pipeline, domain boundary, or state machine to fit the project.

```text
<project>/.codeviz/
├── .gitignore                  # "*" (analysis and view output is not tracked by Git)
├── analysis/
│   └── current.json            # latest static module graph with symbol hashes, docstrings, sizeBytes, isTest
└── views/
    ├── sequences/<name>.json   # execution sequence (kebab-case slug)
    ├── contexts/<name>.json    # C4 system context (system field required)
    ├── dataflows/<name>.json   # data flow (external / process / store)
    ├── domains/<name>.json     # domain model (entity / value, optional attributes and cardinality)
    └── states/<name>.json      # state machine (initial / state / final)
```

```sh
python3 <skill-dir>/scripts/codeviz.py init --project <root>
python3 <skill-dir>/scripts/codeviz.py inspect --project <root> [--path <dir>] [--symbols] [--limit 100]
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] [--port <N>] [--no-open]
python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate.json|->]
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] --export <out.html>
```

For the detailed JSON schemas and the reporting procedure, see [SKILL.md](../SKILL.md).

## 5. JSON contract, evidence status, and diff

- **Evidence checks and `staleReason`**: on save, `extract_evidence()` records the SHA-256 hash of the Python file or symbol, or of a plain repository file. On read, `load_views()` compares it with the latest state. A changed item gets `stale: true, staleReason: "modified"`. A deleted file or symbol gets `stale: true, staleReason: "missing"`. Both `savedDoc` and the latest `doc` are sent.
- **Error isolation and atomic writes**: `write_atomic()` blocks symlink escapes and writes atomically by replacing a temporary file. If one view JSON is broken, it is only recorded in `viewErrors`, and the other views and the graph are served normally.
- **Git-based comparison**: by default, `--diff` compares `HEAD` with the working tree. A repository without a first commit uses an empty graph and the label `"before first commit"`. To compare against a merge commit, pass `--base HEAD^1`.

## 6. Viewer interaction, package clustering, and limits

- **Hierarchical package grouping and aggregate edges (`#graph`)**: the graph builds on the directory tree and compresses single-child paths (for example `src/order_app`). With more than 25 modules, it starts collapsed to top-level packages with `tests/` hidden. Several imports between two packages merge into one aggregate edge that shows its weight. Clicking the edge lists every `source -> target` pair in the inspector.
- **Expand in place, drill down, explore cycles**: double-click a package card or use the `+`/`-` buttons to expand only that package as a compound group. Use the `↘` button or the breadcrumb to drill into a package. The graph supports the `Depth 1`, `Depth 2`, and `All` presets, `Hide tests`, `Hide TYPE_CHECKING`, a `Cycles only` filter based on Tarjan's SCC algorithm, and `Focus on selection (F)` (both directions, dependents, or dependencies).
- **Shared viewport and five interpreted views**: `#graph`, `#sequence`, `#context`, `#dataflow`, `#domain`, and `#state` share one `CanvasViewport` (wheel zoom around the cursor, drag to pan, `Fit`/`0` to fit the screen). `elkjs` lays out the four network-style interpreted views without label collisions. The step detail panel of `#sequence` and the inspectors of the other four views support `stale` comparison and a `"Show module in graph"` jump. `#treemap` splits area with the squarified algorithm.
- **Limits**: Python 3.10 or later is required. Static `ast` analysis does not add edges for dynamic `importlib` calls or for external packages.

## Source and tests

- [SKILL.md](../SKILL.md)
- [codeviz.py](../scripts/codeviz.py)
- [analysis_engine.py](../scripts/analysis_engine.py)
- [viewer.html](../assets/viewer.html)
- [viewer.css](../assets/viewer.css)
- [viewer.js](../assets/viewer.js)
- [elk.bundled.js](../assets/vendor/elk.bundled.js)
- [test_analysis_engine.py](../tests/test_analysis_engine.py)
- [test_codeviz.py](../tests/test_codeviz.py)
