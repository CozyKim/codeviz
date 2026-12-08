---
name: codeviz
description: Initialize (`codeviz init`), update for code changes only (`codeviz update`), and show in a local browser a Python project's module dependency graph, treemap, execution sequences, C4 system context, data flow (DFD), domain model, and state machine diagrams. Also exports everything as one self-contained offline HTML file. Use it to compare code changes, read docstrings, find system boundaries, and create or update code-backed diagrams.
---

# codeviz

Replace `<root>` with the path of the project to analyze, and `<skill-dir>` with the directory that contains this file. Run the commands with Python 3.10 or later. For the architecture and detailed contracts, see [references/design.md](references/design.md).

## Run modes

- **Viewer**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--port <N>] [--no-open]`
  - Report the loopback URL that the CLI prints to the user. If a browser was opened, keep the session running.
  - The top bar and the browser tab title show the project name. For a linked worktree, they also show the worktree folder name.
- **Single HTML export**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>] [--raw-impacts]] --export <out.html>`
  - Writes one standalone HTML file that opens offline, with no server.
- **Initialize (`init`)**: `python3 <skill-dir>/scripts/codeviz.py init --project <root>`
  - Runs the static analysis (updates `current.json`) and prints JSON with `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, and `missingViewTypes`.
- **Lightweight lookup (`inspect`)**: `python3 <skill-dir>/scripts/codeviz.py inspect --project <root> [--path <dir>] [--symbols] [--limit 100]`
  - Lists the package summary, files, and symbol names, kinds (`kind`), and line numbers without reading all of `current.json`.
- **List changes (`changes`)**: `python3 <skill-dir>/scripts/codeviz.py changes --project <root> [--base <rev>]`
  - Prints JSON with two parts. `staleViews` lists the saved interpreted views that have stale items, with each item's `path`, `symbol`, and `staleReason`. `codeChanges` summarizes the modules and symbols that were added, modified, or removed since the Git `--base` revision (default `HEAD`). A module whose file does not parse carries `parseError`, and its symbol lists are empty because its symbols are unknown.
- **List node icons (`icons`)**: `python3 <skill-dir>/scripts/codeviz.py icons --project <root>`
  - Prints JSON with the icon names a node may use: `generic` (bundled Lucide icons), `brands` (bundled Simple Icons logos), and `custom` (`.svg` and `.png` files in `<root>/.codeviz/icons/`).
- **Compare changes (`--diff`)**: by default, `--diff` compares `HEAD` with the working tree. For a merge commit, use `--diff --base HEAD^1`. For a fast-forward merge, pass the commit just before the merge as `--base`. By default, `#graph` edges ignore import line shifts and `Indirect (via imports)` ignores docstring, comment, and formatting-only changes (checking AST `codeHash`); pass `--raw-impacts` to include raw source edits and line shifts in edges and indirect impacts.
  - The viewer opens on the **Changes** tab (`#changes`) when the URL has no fragment. **BUSINESS VIEWS** has a card for each interpreted view with an item that the change reaches. **CODE CHANGES** lists the changed modules by folder, with test modules folded into `Tests (N)`. Each row shows the symbol and line counts, an **Interface** or **Internal** badge (**Parse error** for a module that does not parse), the views that cite the module, and **Unreached** when the change reaches no view. Status and nature filters narrow the list. **Diff** opens the diff of the whole module. Click a card or a row to open a review popup. The popup shows the item in its own view, with a queue and previous and next buttons, and does not change the other tabs. The URL names the open item and the view inside it (`#changes?review=<key>&at=<hash>`). Each move in the popup adds one history entry, so Back steps back through the moves and then closes the popup. `✕` and Esc close it in one step.
  - An interpreted-view item is a direct change when its evidence `symbol` changed. Evidence without a `symbol` is a direct change when its module changed. An item without a direct change is an indirect impact when its evidence module imports a changed symbol or module, directly or through `__init__.py` re-exports. A name that an `__init__.py` renames with `as` ends that chain. Each interpreted view draws the two kinds differently. The inspector and the step detail show a **This change** block with the diff buttons, and a tab with changed views gets a dot. These marks compare with `--base`. `stale` still compares with the code at the time the view was saved.
  - The **Current**, **Diff**, and **Base** control compares each saved interpreted view with its own version at `--base`, not with the code. Inside a Git work tree with at least one commit, every `--refresh` records the view it saves in `.codeviz/history/`. The control sits in the **BUSINESS VIEWS** header and in each interpreted view's toolbar, and all copies share one state. **Current** draws the current view with the code change marks. In **Diff**, each interpreted view draws its base version and its current version as one diagram. `+` marks an item added to the diagram, `~` an item with a changed label, kind, description, icon, attributes, cardinality, or focal system, and `−` a removed item, drawn as a faded ghost. `↕` marks a step that moved in the call order. Evidence edits alone mark nothing. The inspector and the step detail add a **Diagram change** block with the old and new value of each changed field, and keep the **This change** block. The canvas and its legend show the diagram marks instead of the code marks. `#graph` keeps its code marks. In **Base**, each interpreted view draws its saved base version alone, with no change marks and no fading. The inspector shows the saved fields with `saved L<n>` and no **This change** block.
  - In **Diff** and **Base**, a served viewer adds `A ▾ → B ▾` lists to each interpreted view that has saved versions. Each list has `Current` and every saved version, with `(base)` and `(= current)` marks. The defaults, A = the base version and B = `Current`, draw the comparison above. Any other pair is fetched from `/view-compare.json`: **Diff** draws A → B, and **Base** draws A alone. The URL keeps a non-default side as `va` or `vb`. The **Changes** tab keeps the default pair, and an `--export` file has no lists.
  - A view created after `--base` is new. A banner says so, and all of its items are added. A view that existed at `--base` and is gone is listed as `<title> (removed)` in **Diff** and **Base**, and **Base** draws its saved version. A view whose file still exists, even one that fails to load, is never listed as removed. A view with no version at `--base` draws as it is now in **Diff**, with a banner and no marks. In **Base**, a new view and a view with no version at `--base` show a message in place of the diagram. When no view has a version at `--base`, or the base is before the first commit, the control is disabled and the **Changes** tab shows the payload's `historyNote` next to it. In **Diff** and **Base**, **BUSINESS VIEWS** has a card for each diagram that changed, with `+N ~N −N` counts, and the tab dots follow diagram changes. In **Base**, a card opens its view in **Base**. The URL keeps the mode as `b=1` for **Diff** and `b=base` for **Base** on `#changes` and the five interpreted views, but not on `#graph` or `#treemap`. An `--export` file carries the history.
  - The module inspector shows the docstring once, from the compared side: the working tree, or the base for a removed module. It draws no inline diff. The symbols form one list that marks each symbol as added, modified, or removed. When the module docstring changed, its docstring block carries a **Changed** badge that opens the docstring diff popup. Click a changed symbol to open its source diff popup. When the symbol docstring also changed, the row carries a **Docstring changed** badge, and the popup gets **Source** and **Docstring** tabs. The popup offers a **Full** or **Hunks only** range and an **inline** or **split** layout. It remembers the last choice for the session.
  - Drag across lines in a source popup to show a toolbar. **Copy ref** copies a line reference to paste into an agent. The reference is `@<path>#L<start>-<end>` (`#L<line>` for one line) on the current side and `<commit>:<path>#L<start>-<end>` on the base side. **Copy code** and Cmd+C or Ctrl+C copy the lines of the chosen side only. The path is relative to `--project`, so start the agent session in that root.
  - With or without a comparison, the symbol list and the symbol popup title show the symbol kind above the name in small colored text. The kind is `class`, `function`, `method`, or `property`, with an `async ` prefix for coroutines. Interpreted-view evidence also shows one description. When the description changed after the view was saved, or the evidence is gone, the same **Changed** button opens a description diff popup (**Saved** to **Current**).
  - In a viewer that the local server serves, every symbol opens, with or without a comparison. An unchanged symbol opens its current source with syntax colors and the same **Copy ref** toolbar. An `--export` HTML file holds the source of changed symbols only, so only changed symbols open there.
- **Create or update an interpreted view (`--refresh`)**: `python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate|->]`. `<TYPE>` is one of `sequence`, `context`, `dataflow`, `domain`, `state`. Use `--input -` to pipe the candidate through standard input.

## Static diagrams (`#graph`, `#treemap`)

- The module dependency graph (`#graph`) and the treemap (`#treemap`) come from static analysis automatically.
- On large codebases, `#graph` starts with modules grouped by package, tests (`tests/`) hidden, and weighted aggregate edges. Double-click a package card or use `+`/`-` to expand it in place. It also supports breadcrumb drill-down, hiding `TYPE_CHECKING` imports, and a dependency cycle filter (`Cycles only`).
- An import of a name that a package re-exports (an explicit import or `*`) gets an edge to the module that defines the name, not to the `__init__.py`.
- The edge inspector in `#graph` lists the imports behind an edge and the `__init__.py` files that each re-exported name came through. Each module path selects that module in the graph. Each imported class or function opens its source popup, or its diff popup when it changed. Constants and names from outside the project stay plain text.
- **Focus on selection** (`F`) in `#graph` keeps the selected module and its neighbors, at **1-hop** or **2-hop**. A module that imports through package re-exports is one hop from the module that defines the name.
- In `#treemap`, area is the raw byte size of each `.py` file. With `--diff`, deleted files also appear.
- Every diagram tab, `#graph` and `#treemap` included, has an **Export** button with **PNG**, **SVG**, and **HTML**. It saves the whole diagram in its current state (filters, expanded packages, selection, and the **Current**, **Diff**, or **Base** mode), with a title and the screen's legend, in the browser. When the user wants to share one diagram rather than the whole viewer, point them to it.

## `codeviz init` procedure

When the user asks for `codeviz init` (first run or a rerun), follow these steps in order.

1. Run `python3 <skill-dir>/scripts/codeviz.py init --project <root>`.
2. `missingViewTypes` is only a minimum checklist of types that have zero files yet. It is not a limit of one file per type. First, use the `inspect` command and read the project docs and source to find the entry points, data pipelines, domain boundaries, and state machines.
3. On a rerun of `init`, do not overwrite views that already exist, even when they are `stale`. Update an existing view under the same name only when the user explicitly asks for it.
4. Skip a type when the project has no matching structure or evidence (or is only a small helper script). Do not invent one.
5. For each type with confirmed evidence, write a separate `<name>.json` candidate for each distinct structural axis (see the split rules below). Validate and save each one with `--refresh <TYPE> --input -` (or a file path).
6. After you handle the missing types, rerun `init`. Report the list of generated views and the reason for each type you skipped, then open the viewer as the request requires.

## `codeviz update` procedure

When the user asks to update the diagrams for the code changes only (for example "update only what changed" or `codeviz update`), do not read the whole codebase again. Follow these steps in order.

1. Run `python3 <skill-dir>/scripts/codeviz.py changes --project <root> [--base <rev>]`. `--base` defaults to `HEAD`.
2. If `staleViews` is empty and `codeChanges` has no added or modified non-test modules, do not touch the interpreted views. Report that they are up to date.
3. Do not explore the whole repository again. Read only the `.codeviz/views/<type>/<name>.json` files that `staleViews` lists, the changed source that their `staleItems` point to, and the files in `codeChanges.addedModules` and `codeChanges.modifiedModules`.
4. An item with `staleReason` `unparsed` points into a file that does not parse. Do not rewrite its view, because `--refresh` rejects evidence in such a file. Report the module's `parseError` from `codeChanges` and ask the user to fix the code first, then rerun `changes`.
5. Update each other view in `staleViews` in place with `--refresh <TYPE> --input -`. Keep its `<name>` and structure, and change only the evidence and flows that changed. If the code at the center of a view was deleted entirely, do not delete the view yourself. Ask the user first. Each `--refresh` also records a snapshot of the view in `.codeviz/history/`, so a later `--diff` can compare the diagram with its version at a base. The snapshot is automatic, and nothing else is needed.
6. Create a new `<name>.json` only when `codeChanges` adds a new structural axis under the **diagram split rules**: a new entry point, pipeline, deployment or domain boundary, or independent state machine. For internal refactoring or test-only changes, update the existing views or skip them.
7. After the updates, rerun `changes` to confirm that the stale views are resolved. Report the views that you updated, created, and kept.

## Diagram split rules

Choose the number of diagrams to fit the project. Do not force different axes into one diagram. Split them by these units:

- **Execution sequence (`sequence`)**: one per independent entry point or core use case (for example: online lookup, write and indexing, batch processing, error and recovery flow).
- **C4 system context (`context`)**: one per independent deployment or operational boundary. A single system gets one diagram. Split only when deployment units with clearly different external actors and boundaries coexist.
- **Data flow (`dataflow`)**: one per independent data pipeline with a different combination of sources and stores (for example: ingestion and loading, real-time search, batch aggregation and cleanup).
- **Domain model (`domain`)**: one per bounded context or core aggregate whose concepts and relationships belong together.
- **State machine (`state`)**: one per entity or job that has its own lifecycle and transition rules.

## Common evidence format

Every step, node, and relationship in an interpreted diagram carries these evidence fields:

- `path`: file path from the project root. Any file in the repository is allowed, not only `.py` (for example `README.md`, `pyproject.toml`, `.yaml`, `.sql`).
- `symbol`: qualified name of a Python symbol. Use `""` or omit it for a whole module or a non-Python file.
- `hash`: **optional**. If you omit it, the CLI checks the current hash, `line`, and `doc` against `current.json` or the file and fills them in. Set it only to strictly verify a hash from a specific point in time.

When the source or file changes later, the viewer marks the item as `stale` (`modified`, `missing`, or `unparsed` when its `.py` file no longer parses). Evidence cannot point into a `.py` file that does not parse.

## Candidate JSON schemas for interpreted views

### 1. Sequence (`sequence` → `.codeviz/views/sequences/<name>.json`, `#sequence`)

Start at the entry point and follow the real calls. For a branch, state its condition in the title or the message.

```json
{
  "name": "lowercase-kebab-slug",
  "title": "Title",
  "steps": [
    {
      "source": "Participant A",
      "target": "Participant B",
      "label": "Call message",
      "path": "src/app/service.py",
      "symbol": "place_order"
    }
  ]
}
```

### 2. C4 system context (`context` → `.codeviz/views/contexts/<name>.json`, `#context`)

Define the node ID of the central system (`system`) and the `person` and external `system` nodes that interact with it directly.

```json
{
  "name": "ordering-context",
  "title": "Ordering system",
  "system": "ordering",
  "nodes": [
    {"id":"ordering","kind":"system","label":"Ordering service","description":"Accepts orders.","path":"app.py","symbol":"create_app"},
    {"id":"customer","kind":"person","label":"Customer","description":"Orders products.","path":"README.md","icon":"user"}
  ],
  "relationships": [
    {"source":"customer","target":"ordering","label":"Submits a product order","path":"checkout.py","symbol":"place_order"}
  ]
}
```

### 3. Data flow, domain model, state machine (`dataflow`, `domain`, `state`)

These use the common `nodes` and `relationships` shape, without the `system` field.

```json
{
  "name": "lowercase-kebab-slug",
  "title": "Title",
  "nodes": [
    {"id": "node-id", "kind": "<kind for the type>", "label": "Name", "description": "Description", "path": "src/mod.py", "symbol": "MyClass"}
  ],
  "relationships": [
    {"source": "src-id", "target": "dst-id", "label": "Relationship", "path": "src/mod.py", "symbol": "MyClass.run"}
  ]
}
```

- **`dataflow`** (`.codeviz/views/dataflows/<name>.json`, `#dataflow`): `kind` is `external` | `process` | `store`. The relationship `label` is the name of the data that moves.
- **`domain`** (`.codeviz/views/domains/<name>.json`, `#domain`): `kind` is `entity` | `value`. Optional node field `attributes` (array of strings). Optional relationship fields `sourceCardinality` and `targetCardinality` (only when confirmed).
- **`state`** (`.codeviz/views/states/<name>.json`, `#state`): `kind` is `initial` | `state` | `final`. The relationship `label` uses the `event [guard]` form. Self-transitions are allowed.

### Node icons (`context`, `dataflow`, `domain`, `state`)

A node may carry an optional `icon` name, drawn in its header. `initial` and `final` state nodes cannot have one.

- Set `icon` only when the node clearly is a known technology (for example `postgresql` for a PostgreSQL store, `redis`, `apachekafka`) or clearly plays a generic role (for example `user` for a person, `database`, `server`, `globe`). Leave it out otherwise.
- Check each name in the output of the `icons` command before you use it. Never invent a name. `--refresh` rejects a name that matches no icon and suggests close names.
- A custom file `<root>/.codeviz/icons/<name>.svg` or `.png` (256 KB at most) wins over a bundled icon with the same name. Add a custom file only when the user asks for one.

## What to report

Report the run mode, the `--base` revision, the generated URL (and fragment) or the `--export` path, any `viewErrors` or `stale` items, the result of the `init` rerun, and the reason for each view that was not generated.
