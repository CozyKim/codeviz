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
2. `analysis_engine.py` resolves relative imports directly as POSIX paths, so it also works in hyphenated directories. It detects multiple source roots automatically (`src`, `lib`, `app`, `backend`, `python`, and `__init__.py` boundaries) and keeps edges between same-named modules apart. Each symbol gets a `kind`. A class is `class`. A `def` directly in a class body is `method`, or `property` when it has a `property` or `cached_property` decorator (by name) or a `.setter`, `.getter`, `.deleter`, or `.cached_property` decorator (by attribute). Every other `def`, including a `def` nested in a function, is `function`. An `async def` puts `async ` before `function` or `method`. For symbols that share a qualified name, such as a `@property` and its setter, it keeps the `kind` and `line` of the first fragment and the first `doc`, and hashes all body fragments together. The `kind` is not part of the hash. Imports inside an `if TYPE_CHECKING:` block get the `typeOnly` flag, and test paths get the `isTest` flag.
3. `Project.payload()` combines `current`, an optional `base`, the result of `load_views()`, and per-view parse errors (`viewErrors`) into the `/data.json` response. When the stat fingerprints of the view directories and the non-Python evidence files are unchanged, it reuses the cache.

## 4. `init`, `inspect`, `changes`, `refresh`, `export`, and storage layout

- **CLI `init` vs `inspect` vs `changes` vs `refresh`**: `init` creates the `.codeviz/` directory and its `.gitignore`, updates `current.json`, and prints JSON with `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, and `missingViewTypes`. `inspect` takes `--path`, `--symbols`, and `--limit` and lists the package summary, files, and symbols without reading all of `current.json`. `changes` prints `staleViews` and a `codeChanges` summary since the Git `--base` revision (default `HEAD`). An incremental update reads only what these two parts name. `--refresh <TYPE> --input <file|->` reads a candidate JSON from standard input (`-`) or a file, validates it, and saves it.
- **Keep existing views, split new ones by axis**: on a rerun of `init`, views that already exist are kept and not overwritten, even when they are `stale`. Types without confirmed evidence are skipped, not invented. `missingViewTypes` is the minimum signal for types with zero views. Each type can have several `<name>.json` files, split by entry point, pipeline, domain boundary, or state machine to fit the project.

```text
<project>/.codeviz/
├── .gitignore                  # "*" (analysis and view output is not tracked by Git)
├── analysis/
│   └── current.json            # latest static module graph with symbol kinds, hashes, docstrings, sizeBytes, isTest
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
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] [--port <N>] [--no-open]
python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate.json|->]
python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] --export <out.html>
```

For the detailed JSON schemas and the reporting procedure, see [SKILL.md](../SKILL.md).

## 5. JSON contract, evidence status, and diff

- **Evidence checks and `staleReason`**: on save, `extract_evidence()` records the SHA-256 hash of the Python file or symbol, or of a plain repository file. On read, `load_views()` compares it with the latest state. A changed item gets `stale: true, staleReason: "modified"`. A deleted file or symbol gets `stale: true, staleReason: "missing"`. Both `savedDoc` and the latest `doc` are sent. The baseline for evidence is the snapshot from the time the view was saved, not Git. When the `savedDoc` and `doc` of a `stale` item differ, the item also gets `docRows` (`code_diff.doc_rows(savedDoc, doc)`, in the `Rows` format below). A deleted Python symbol therefore has only `"-"` rows. A code change that keeps the same description has no `docRows`, and neither has an item that is not `stale`. These fields exist only in the payload and are never written back to the view files. The inspectors and the sequence step detail show one description: `savedDoc` for a `missing` item, and `doc` otherwise. When `docRows` exists, the same **Changed** button as the module docstring opens the description diff popup.
- **Error isolation and atomic writes**: `write_atomic()` blocks symlink escapes and writes atomically by replacing a temporary file. If one view JSON is broken, it is only recorded in `viewErrors`, and the other views and the graph are served normally.
- **Git-based comparison**: by default, `--diff` compares `HEAD` with the working tree. A repository without a first commit uses an empty graph and the label `"before first commit"`. To compare against a merge commit, pass `--base HEAD^1`.
- **Project identity (`projectName`, `projectWorktree`)**: when `Project.payload()` builds a new payload, `project_identity()` fills two strings from the output of `git rev-parse --show-toplevel --git-dir --git-common-dir`. `projectName` is the repository folder name. When `--project` is a subfolder of the checkout, it ends with `/<subpath>` (POSIX separators). `projectWorktree` is the folder name of a linked worktree, which is a checkout whose `--git-dir` differs from its `--git-common-dir`. It is `""` for the main checkout, and also when the folder name equals the repository name. For a linked worktree, the repository name is the name of the folder that holds the shared `.git`. For a bare repository, it is the repository folder name without the `.git` suffix. Outside a Git repository, or when git is missing, the fields are the `--project` folder name and `""`. The viewer shows them in the top bar and in the tab title (`<name> · <worktree> · Codeviz`). Neither field holds an absolute path: `--export` HTML files are easy to share, and an absolute path contains the user name of the home folder.
- **`moduleDiffs` (payload for `--diff` only)**: `Project.payload()` adds `payload["moduleDiffs"]` only with `--diff`. The payload cache stores it under the existing cache key. Python computes every line comparison (`code_diff.py`, `difflib.SequenceMatcher(autojunk=False)`). The viewer only groups the rows into hunks and draws them. The inspector draws no inline docstring diff and shows only the docstring of the compared side. The module `doc`, the symbol `rows`, and the symbol `docRows` all open in one diff popup, which has **Source** and **Docstring** tabs for a symbol. The popup supports the `inline` and `split` layouts. The popup meta names the two sides (`sides`). The defaults are **Base** and **Current**, and an evidence description popup uses **Saved** and **Current**. Source adds line ranges, as in `Base L… → Current L…`. Prose shows only `Base → Current`. The symbol popup shows the symbol `kind` in small text above its title. `split` puts the base on the left and the current side on the right, and it draws context rows on both sides. It pairs each run of `"-"` rows with the `"+"` rows that follow, in order, and leaves an empty cell where one side runs out. The hunk view splits the hunks first and then pairs rows inside each hunk. The viewer adds Python syntax colors to a source diff on the client, with no payload field. A multi-line string can span context rows and changed rows, so the viewer does not tokenize row by row. It tokenizes the base side (`" "` and `"-"` rows) and the current side (`" "` and `"+"` rows) as one text each, and then hands the tokens back to the rows line by line. The context rows of `split` therefore use the tokens of their own side. A docstring diff is prose, so it gets no colors. Its line numbers count inside the docstring, so the popup hides the line number column and the line range. `moduleDiffs` does not change `current.json` or any module or symbol `hash`.

```text
moduleDiffs = {
  "<relpath>": {                 # a module whose hash differs or that exists on one side only. Unchanged modules are absent
    "doc": Rows | null,          # only when both sides exist and the module docstring differs. Line numbers count from 1 inside the docstring
    "symbols": {
      "<qualname>": {            # only symbols whose hash differs or that exist on one side only. A symbol that only moved is absent
        "status": "added" | "removed" | "modified",
        "rows": Rows,            # the whole symbol source, decorators included. added is all "+", removed is all "-"
        "docRows": Rows          # only when status is modified and the symbol docstring differs
      }
    }
  }
}
Row  = [tag, oldLine|null, newLine|null, text]   # tag is " " | "-" | "+". Source line numbers are real file line numbers
Rows = list[Row]                                 # a replace block emits all of its "-" rows before its "+" rows (git order)
```

- **Status and source reads**: only a hash comparison (`symbol_changes()`) decides the status of a symbol. The added, modified, and removed symbol lists of `codeviz changes` use the same function. `analysis_engine.symbol_lines()` builds the source lines of a symbol from the same span that the hash uses, decorators included. It joins the fragments of one qualified name, such as a property getter and setter, in source order. `read_sources()` reads the current side from the working tree and the base side from Git blobs. A base before the first commit (`revision=None`) reads nothing from Git and treats every module as added.
- **Read and parse failures stay isolated**: a file can change after the scan, so the hash of the bytes read can differ from the hash in the graph. Such a module, and a module that fails to read or parse, is left out of `moduleDiffs`, and the payload is still built. The viewer shows a module without an entry as a plain symbol list with no change marks.
- **Line reference copy**: when `--diff` compares with a real Git revision, `Project.payload()` adds `baseCommit`, the first 8 characters of the revision. A base before the first commit and a payload without a comparison have no such key. In a source popup, the point where a drag starts decides the side. In `split`, the side is the half where the drag starts. During the drag, the cells of the other half have `user-select: none`, so the selection shows on one side only. In `inline`, a drag that starts on a `"-"` row picks the base side, and any other start picks the current side. The range runs from the smallest to the largest line number on that side among the rows that the selection touches, even by one character. The hunk view uses the same rule. On the current side, **Copy ref** copies `@<path>#L<start>-<end>` (`@<path>#L<line>` for one line). On the base side, it copies `<baseCommit>:<path>#L<start>-<end>`. Base-side lines are not in the working tree, so their reference has no `@` and uses the Git `<commit>:<path>` form. Without `baseCommit`, the base-side reference button is hidden. **Copy code**, and Cmd+C or Ctrl+C on a selection across several rows, join the row text of the chosen side with `\n`, without signs or line numbers. A selection inside one row uses the default browser copy. A prose (description) popup has no toolbar. A measurement with `claude -p` in Claude Code 2.1.334 gave these results. `@probe.py#L3-5` and `@probe.py#3-5` attached lines 3 to 5 only. `@probe.py#L4` and `@probe.py#L4-4` attached line 4 only. `@probe.py` without `#` attached more lines. An `@` path resolves from the working directory of the session, and `path` is relative to the `--project` root. Run the agent session that receives the reference in the `--project` root.
- **Symbol source lookup (`/symbol.json`)**: the local server answers `GET /symbol.json?path=<relpath>&symbol=<qualname>` with the working-tree source of that symbol as `{"path", "symbol", "hash", "rows"}` (`Cache-Control: no-store`). `code_diff.symbol_source_rows()` builds `rows` as `[" ", n, n, text]` context rows. The diff popup draws them unchanged, and a line reference is the current-side `@<path>#L…`. Each request first runs `Project.scan()` under the same lock as `/data.json`. A module or symbol that is not in the scanned graph gets 404, so a path such as `README.md` or `../x.py` cannot read other files. When the SHA-256 of the bytes read differs from the module `hash` of the scan, the answer is 409. The Host check is the same as on the other paths. The viewer caches rows by `(path, symbol, hash)` and looks them up with the `hash` of its own scan. A reopened symbol sends no request, and the viewer fetches again after a file change refreshes `/data.json`. When no row is `"+"` or `"-"`, the popup hides the range and layout toggles and the `+N −N` count. It draws the whole source inline with one line number column. The meta is `Current L<a>–<b>`, and the status badge reads `Unchanged` in compare mode only. `--export` does not include this source, so only changed symbols open there. The person who receives a shared snapshot does not have that working tree, so an `@` reference does not help them. Full source would also make the file much larger. On one project with 310 modules, the analyzed `.py` files total 4.08 MB. That source would about double a 4.1 MB export without a comparison and make a 6.0 MB `--diff` export about 1.7 times larger.

## 6. Viewer interaction, package clustering, and limits

- **Hierarchical package grouping and aggregate edges (`#graph`)**: the graph builds on the directory tree and compresses single-child paths (for example `src/order_app`). With more than 25 modules, it starts collapsed to top-level packages with `tests/` hidden. Several imports between two packages merge into one aggregate edge that shows its weight. Clicking the edge lists every `source -> target` pair in the inspector.
- **Edge inspector links (`#graph`)**: both module paths of each import pair select that module in the graph. In focus mode, a module already on screen is selected in place. Each imported name opens the popup of the module symbol list when a scanned module defines it as a class or function. The viewer looks for the definition in the edge's target module first. If the target does not define the name, the viewer follows the target's own imports of that name, explicit or `*`, so a package re-export leads to the defining module. An import with an alias does not match, because an edge stores the original names. Constants and names from outside the project stay plain text. An aggregate edge shows six names per pair, and a `+N more` button shows the rest.
- **Expand in place, drill down, explore cycles**: double-click a package card or use the `+`/`-` buttons to expand only that package as a compound group. Use the `↘` button or the breadcrumb to drill into a package. The graph supports the `Depth 1`, `Depth 2`, and `All` presets, `Hide tests`, `Hide TYPE_CHECKING`, a `Cycles only` filter based on Tarjan's SCC algorithm, and `Focus on selection (F)` (both directions, dependents, or dependencies).
- **Shared viewport and five interpreted views**: `#graph`, `#sequence`, `#context`, `#dataflow`, `#domain`, and `#state` share one `CanvasViewport` (wheel zoom around the cursor, drag to pan, `Fit`/`0` to fit the screen). `elkjs` lays out the four network-style interpreted views without label collisions. The step detail panel of `#sequence` and the inspectors of the other four views support `stale` badges, a description diff popup against the saved view, and a `"Show module in graph"` jump. The symbol list of the module inspector shows the `kind` of each symbol above its name in small text, colored by kind. `#treemap` splits area with the squarified algorithm.
- **Limits**: Python 3.10 or later is required. Static `ast` analysis does not add edges for dynamic `importlib` calls or for external packages.

## Source and tests

- [SKILL.md](../SKILL.md)
- [codeviz.py](../scripts/codeviz.py)
- [analysis_engine.py](../scripts/analysis_engine.py)
- [code_diff.py](../scripts/code_diff.py)
- [viewer.html](../assets/viewer.html)
- [viewer.css](../assets/viewer.css)
- [viewer.js](../assets/viewer.js)
- [elk.bundled.js](../assets/vendor/elk.bundled.js)
- [test_analysis_engine.py](../tests/test_analysis_engine.py)
- [test_code_diff.py](../tests/test_code_diff.py)
- [test_codeviz.py](../tests/test_codeviz.py)
