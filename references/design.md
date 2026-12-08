# codeviz technical design

`codeviz` is a shared skill that shows a Python project's module structure, size distribution, and its execution, data, domain, and state design in a local browser. This document covers the specification that applies to every Python project.

## 1. Background and design decisions

`codeviz` started with two static views, a module dependency graph and a treemap. It then grew to cover the C4 system context, data flow, domain model, state machine, and the `codeviz init` procedure. Static import analysis alone does not show execution flow or system boundaries, and separate documents drift away from code changes easily.

- **Static analysis that never runs the target code**: `analysis_engine.py` does not import or execute the target project. It parses the source with `ast` and `tokenize`. For `--diff`, it reads blobs directly with `git ls-tree` and `git cat-file --batch` and does not check out the working tree.
- **Static analysis and agent interpretation are separate**: the CLI generates the two static views (`#graph`, `#treemap`) automatically. A coding agent reads the code and docs and writes candidate JSON for the other five (`#sequence`, `#context`, `#dataflow`, `#domain`, `#state`). There is no background daemon and no automatic LLM call.
- **Automatic hashes and non-Python evidence**: a candidate JSON can carry only `path` and an optional `symbol`. `extract_evidence()` then verifies the SHA-256 hash from `current.json` or from a repository file (for example `README.md`, `pyproject.toml`, SQL, YAML) and fills it in. If `hash` is given, it must match exactly. All schema and evidence errors are collected and reported at once.
- **Bundled offline ELK layout and local serving**: the graph-style views (`#graph`, `#context`, `#dataflow`, `#domain`, `#state`) compute their layout offline with the bundled `assets/vendor/elk.bundled.js`. `serve()` listens on `127.0.0.1` and accepts only the `127.0.0.1:<port>` and `localhost:<port>` Host headers. `--export` writes a single offline HTML file.
- **Bundled node icons, no icon registry in the viewer**: `assets/vendor/icons.json` holds about 40 generic Lucide icons and about 44 Simple Icons brand logos as shape lists on a 24x24 box. `tools/build_icons.py` generates it byte for byte from the unpacked `lucide-static` and `simple-icons` npm packages, holds the curated name lists, records both package versions, and fails on a missing name, a name collision, a brand with a `custom` license, or a shape outside its allowlist. Custom `.svg` and `.png` files in `.codeviz/icons/` share one flat namespace with the bundled icons and win on a name clash. The payload carries only the icons its nodes use, so the viewer and an export need nothing else.

## 2. Seven diagram types

| Type (fragment) | Made by | Question it answers | Meaning of lines / area |
| --- | --- | --- | --- |
| Module dependency graph (`#graph`) | Static, automatic | Which packages and modules import what, and what changed? | Line: aggregated package edge or local import direction, drawn to the module that defines a name a package re-exports (`typeOnly` is round-dotted with an open chevron) |
| Size treemap (`#treemap`) | Static, automatic | Which files and folders hold the most code? | Area: raw bytes of each `.py` file (`sizeBytes`; with `--diff`, deleted files are included) |
| Execution sequence (`#sequence`) | Agent interpretation | In what call order does a key scenario run? | Line: caller, callee, and message of each step (`steps`) |
| C4 system context (`#context`) | Agent interpretation | What is the central system (`system`) and its external boundary? | Line: request direction to and from people and external systems |
| Data flow (`#dataflow`) | Agent interpretation | Where does data come in, get processed, and get stored? | Line: name of the data that moves between `external`, `process`, and `store` |
| Domain model (`#domain`) | Agent interpretation | What are the core `entity` and `value` types and their relationships? | Line: domain relationship and confirmed cardinality |
| State machine (`#state`) | Agent interpretation | Which events and conditions change the state of a target? | Line: `event [guard]` transition (self-transitions allowed) |

A node of `#context`, `#dataflow`, `#domain`, or `#state` may carry an optional `icon` name, drawn in its header. `initial` and `final` state nodes cannot. Sequence participants and `#graph` modules have no icons.

## 3. Components and data flow

```mermaid
flowchart LR
  CLI["codeviz.py (CLI · HTTP · Export)"] --> AE["analysis_engine.py (AST · Git blob)"]
  AE --> CUR[".codeviz/analysis/current.json"]
  AG["Agent (inspect / --refresh --input)"] -->|"extract_evidence: validate + auto-hash"| VIEWS[".codeviz/views/<type>/"]
  CUR --> PAY["Project.payload() · load_views()"]
  VIEWS --> PAY
  CUR --> VI["view_impact.py (ChangeIndex · annotate_views)"]
  VIEWS --> VI
  VI -->|"--diff: change · impacts · moduleViews"| PAY
  AG -->|"view_history.record"| HIST[".codeviz/history/"]
  HIST --> VH["view_history.py (attach · compare)"]
  VIEWS --> VH
  VH -->|"--diff: history · removedViews · historyNote"| PAY
  PAY -->|"GET /data.json (ETag)"| HTTP["ThreadingHTTPServer (127.0.0.1)"]
  PAY -->|"--export"| HTML["Single offline HTML"]
  HTTP -->|"2 s polling · 304/200"| UI["assets/viewer.html + viewer.css + viewer.js + elk.bundled.js"]
```

1. `Project.scan()` checks a fingerprint of the path, inode, mtime, and size of each `.py` file with `working_signature()`. On a change, it runs `analyze()` and writes `current.json` as UTF-8 JSON (`ensure_ascii=False`).
2. `analysis_engine.py` resolves relative imports directly as POSIX paths, so it also works in hyphenated directories. It detects multiple source roots automatically (`src`, `lib`, `app`, `backend`, `python`, and `__init__.py` boundaries) and keeps edges between same-named modules apart. Each symbol gets a `kind`. A class is `class`. A `def` directly in a class body is `method`, or `property` when it has a `property` or `cached_property` decorator (by name) or a `.setter`, `.getter`, `.deleter`, or `.cached_property` decorator (by attribute). Every other `def`, including a `def` nested in a function, is `function`. An `async def` puts `async ` before `function` or `method`. For symbols that share a qualified name, such as a `@property` and its setter, it keeps the `kind` and `line` of the first fragment and the first `doc`, and hashes all body fragments together. The `kind` is not part of the hash. Imports inside an `if TYPE_CHECKING:` block get the `typeOnly` flag, and test paths get the `isTest` flag. A file that does not parse or decode keeps a node with its `hash`, `sizeBytes`, `isTest`, an empty `doc`, `symbols`, and `constants`, and `parseError`, the same text as its entry in `errors`. It has no outgoing edges, but its path stays in the import index, so the modules that import it keep their edges. After it builds the edges, the analyzer moves each name that a package `__init__.py` re-exports onto an edge to the module that defines the name. See [contracts.md](contracts.md) for `constants`, the edge contract, and this resolution.
3. `Project.payload()` combines `current`, an optional `base`, the result of `load_views()`, and per-view parse errors (`viewErrors`) into the `/data.json` response. When the stat fingerprints of the view directories, the custom icon files in `.codeviz/icons/`, and the non-Python evidence files are unchanged, it reuses the cache. With `--diff`, the cache key also holds the inode, mtime, and size of `.codeviz/history/index.jsonl`, so a new snapshot rebuilds the payload.
4. With `--diff`, `Project.payload()` also calls `code_diff.module_diffs()` for the line diffs, `view_impact.annotate_views()` for the change marks, and `view_history.attach()` for the version of each view at the base. `view_impact.py` matches the evidence of each view item against the module and symbol changes between the base graph and the current graph, and follows the current import edges for indirect impacts. `view_history.py` picks a saved snapshot of each view as its base version and pairs its items with the current ones. See [contracts.md](contracts.md) and [history.md](history.md) for these results.


## 4. `init`, `inspect`, `changes`, `refresh`, `export`, and storage layout

- **CLI `init` vs `inspect` vs `changes` vs `refresh`**: `init` creates the `.codeviz/` directory and its `.gitignore`, updates `current.json`, and prints JSON with `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, and `missingViewTypes`. `inspect` takes `--path`, `--symbols`, and `--limit` and lists the package summary, files, and symbols without reading all of `current.json`. `changes` prints `staleViews` and a `codeChanges` summary since the Git `--base` revision (default `HEAD`). An incremental update reads only what these two parts name. `icons` prints `{"project", "generic", "brands", "custom"}`, the sorted icon names that a node may use. `--refresh <TYPE> --input <file|->` reads a candidate JSON from standard input (`-`) or a file, validates it, saves it, and records it in the view history.
- **Keep existing views, split new ones by axis**: on a rerun of `init`, views that already exist are kept and not overwritten, even when they are `stale`. Types without confirmed evidence are skipped, not invented. `missingViewTypes` is the minimum signal for types with zero views. Each type can have several `<name>.json` files, split by entry point, pipeline, domain boundary, or state machine to fit the project.
- **View history (`history/`)**: every `--refresh` records a snapshot in `.codeviz/history/` for diagram comparison under `--diff`. See [history.md](history.md) for the storage format, selection rules, and pairing.

```text
<project>/.codeviz/
├── .gitignore                  # "*" (analysis, view, and history output is not tracked by Git)
├── analysis/
│   └── current.json            # latest static module graph with symbol kinds, hashes, docstrings, sizeBytes, isTest
├── icons/<name>.svg|png        # custom node icons, 256 KB at most each (written by the user, never by the CLI)
├── history/
│   ├── index.jsonl             # one line per recorded view version, in time order
│   └── objects/<sha256>.json   # exact bytes of one view file version, named by their SHA-256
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
python3 <skill-dir>/scripts/codeviz.py changes --project <root> [--base <rev>]
python3 <skill-dir>/scripts/codeviz.py icons --project <root>
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>] [--raw-impacts]] [--port <N>] [--no-open]
python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate.json|->]
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>] [--raw-impacts]] --export <out.html>
```

For the detailed JSON schemas, writing guidelines, and reporting procedure, see [SKILL.md](../SKILL.md).


## Reference documents

- [contracts.md](contracts.md) — JSON payload contracts, evidence hashing and `staleReason`, static analysis (`constants`, `codeHash`, re-export edge resolution), `moduleDiffs`, `view_impact`, node icons, and `/symbol.json` / line references.
- [history.md](history.md) — `.codeviz/history/` storage format, `history` / `removedViews` / `historyNote` payload schema, base version selection rules, item pairing, and `/view-compare.json`.
- [viewer.md](viewer.md) — viewer UI interactions, package clustering, `Changes` tab and review popup, marks/legends, diagram export, `Current`/`Diff`/`Base` modes, version pickers, and limits.

## Source and tests

- [SKILL.md](../SKILL.md)
- [codeviz.py](../scripts/codeviz.py)
- [analysis_engine.py](../scripts/analysis_engine.py)
- [code_diff.py](../scripts/code_diff.py)
- [view_impact.py](../scripts/view_impact.py)
- [view_history.py](../scripts/view_history.py)
- [node_icons.py](../scripts/node_icons.py)
- [build_icons.py](../tools/build_icons.py)
- [viewer.html](../assets/viewer.html)
- [viewer.css](../assets/viewer.css)
- [viewer.js](../assets/viewer.js)
- [elk.bundled.js](../assets/vendor/elk.bundled.js)
- [icons.json](../assets/vendor/icons.json)
- [test_analysis_engine.py](../tests/test_analysis_engine.py)
- [test_code_diff.py](../tests/test_code_diff.py)
- [test_codeviz.py](../tests/test_codeviz.py)
- [test_view_impact.py](../tests/test_view_impact.py)
- [test_view_history.py](../tests/test_view_history.py)
- [test_node_icons.py](../tests/test_node_icons.py)
