---
name: codeviz
description: Initialize (`codeviz init`), update for code changes only (`codeviz update`), and show in a local browser a Python project's module dependency graph, treemap, execution sequences, C4 system context, data flow (DFD), domain model, and state machine diagrams. Also exports everything as one self-contained offline HTML file. Use it to compare code changes, read docstrings, find system boundaries, and create or update code-backed diagrams.
---

# codeviz

Replace `<root>` with the path of the project to analyze, and `<skill-dir>` with the directory that contains this file. Run the commands with Python 3.10 or later. For the architecture and detailed contracts, see [references/design.md](references/design.md).

## Run modes

- **Viewer**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--port <N>] [--no-open]`
  - Report the loopback URL that the CLI prints to the user. If a browser was opened, keep the session running.
- **Single HTML export**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>] [--raw-impacts]] --export <out.html>`
  - Writes one standalone offline HTML file with no server; with `--diff`, includes diff data and view history.
- **Initialize (`init`)**: `python3 <skill-dir>/scripts/codeviz.py init --project <root>`
  - Runs the static analysis (updates `current.json`) and prints JSON with `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, and `missingViewTypes`.
- **Lightweight lookup (`inspect`)**: `python3 <skill-dir>/scripts/codeviz.py inspect --project <root> [--path <dir>] [--symbols] [--limit 100]`
  - Lists the package summary, files, and symbol names, kinds (`kind`), and line numbers without reading all of `current.json`.
- **List changes (`changes`)**: `python3 <skill-dir>/scripts/codeviz.py changes --project <root> [--base <rev>]`
  - Prints JSON with `staleViews` (items with `path`, `symbol`, `staleReason`) and `codeChanges` (added, modified, and removed modules and symbols since `--base`, default `HEAD`; unparseable modules carry `parseError` with empty symbol lists).
- **List node icons (`icons`)**: `python3 <skill-dir>/scripts/codeviz.py icons --project <root>`
  - Prints JSON with available `generic`, `brands`, and `custom` icon names.
- **Compare changes (`--diff`)**: by default, `--diff` compares `HEAD` with the working tree. For a merge commit, use `--diff --base HEAD^1`. For a fast-forward merge, pass the commit just before the merge as `--base`. By default, `#graph` edges ignore import line shifts and `Indirect (via imports)` ignores docstring, comment, and formatting-only changes (checking AST `codeHash`); pass `--raw-impacts` to include raw source edits and line shifts in edges and indirect impacts.
  - Opens on the **Changes** tab (`#changes`) showing affected views, changed modules, and a review popup, and compares each saved interpreted view against its `--base` snapshot (**Current**, **Diff**, **Base**) recorded automatically in `.codeviz/history/` on every `--refresh`.
  - For viewer UI details (change and diagram marks, `A → B` version pickers, diff popups, line-reference copy, and `--export` limits), see [references/viewer.md](references/viewer.md).
- **Create or update an interpreted view (`--refresh`)**: `python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate|->]`. `<TYPE>` is one of `sequence`, `context`, `dataflow`, `domain`, `state`. Use `--input -` to pipe the candidate through standard input.

## Static diagrams (`#graph`, `#treemap`)

- `#graph` (module dependency graph, resolving package re-exports to defining modules) and `#treemap` (file byte size; includes deleted files with `--diff`) are generated automatically from static analysis.
- Every diagram tab has an **Export** button (**PNG**, **SVG**, **HTML**) to save a single diagram as currently shown; point the user to it when they want to share one diagram rather than the whole viewer. For package clustering, focus depth, cycle filtering, and other viewer interactions, see [references/viewer.md](references/viewer.md).

## `codeviz init` procedure

When the user asks for `codeviz init` (first run or a rerun), follow these steps in order.

1. Run `python3 <skill-dir>/scripts/codeviz.py init --project <root>`.
2. `missingViewTypes` is only a minimum checklist of types that have zero files yet. It is not a limit of one file per type. First, use the `inspect` command and read the project docs and source to find the entry points, data pipelines, domain boundaries, and state machines.
3. On a rerun of `init`, do not overwrite views that already exist, even when they are `stale`. Update an existing view under the same name only when the user explicitly asks for it.
4. Skip a type when the project has no matching structure or evidence (or is only a small helper script). Do not invent one.
5. For each type with confirmed evidence, write a separate `<name>.json` candidate for each distinct structural axis (see the split rules and writing guidelines below). Validate and save each one with `--refresh <TYPE> --input -` (or a file path).
6. After you handle the missing types, rerun `init`. Report the list of generated views and the reason for each type you skipped, then open the viewer as the request requires.

## `codeviz update` procedure

When the user asks to update the diagrams for the code changes only (for example "update only what changed" or `codeviz update`), do not read the whole codebase again. Follow these steps in order.

1. Run `python3 <skill-dir>/scripts/codeviz.py changes --project <root> [--base <rev>]`. `--base` defaults to `HEAD`.
2. If `staleViews` is empty and `codeChanges` has no added or modified non-test modules, do not touch the interpreted views. Report that they are up to date.
3. Do not explore the whole repository again. Read only the `.codeviz/views/<type>/<name>.json` files that `staleViews` lists, the changed source that their `staleItems` point to, and the files in `codeChanges.addedModules` and `codeChanges.modifiedModules`.
4. An item with `staleReason` `unparsed` points into a file that does not parse. Do not rewrite its view, because `--refresh` rejects evidence in such a file. Report the module's `parseError` from `codeChanges` and ask the user to fix the code first, then rerun `changes`.
5. Update each other view in `staleViews` in place with `--refresh <TYPE> --input -`. Keep its `<name>`, node `id`s, and unchanged text intact; change only the evidence, flows, labels, or descriptions whose code or behavior actually changed (see **Writing labels and descriptions** below). If the code at the center of a view was deleted entirely, do not delete the view yourself. Ask the user first. Each `--refresh` records a history snapshot automatically.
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

### Writing labels and descriptions

Write node, relationship, and step text for someone reading the diagram and its `--diff` view, not as a restatement of the code.

- **Intent over code**: Describe architectural or domain responsibility (what a node is responsible for, transforms, represents, or waits on), not function signatures, variable names, or step-by-step code—evidence already links to the code. (`domain` `entity` cards render `attributes` on the canvas and show `description` in the inspector.)
- **Single-line, canvas-fit lengths**: Use plain single-line text (no line breaks, Markdown, or bullets) sized to fit the canvas and leave room for struck-through old labels in **Diff**:
  - Node `label`: short noun phrase, ~24 characters max.
  - Node `description`: one concise sentence, ~80–90 Latin characters (~45–55 CJK characters).
  - Relationship `label`: short phrase, ~35 characters max (`context` and `domain`: verb phrase).
  - Sequence participant (`source`, `target`): ~22 characters max; step `label`: ~38 characters (30 for self-calls).
- **Consistent language and terms**: Use one language consistently across a project's views (matching the project's docs or the user's request) and reuse the same term for the same concept across views.
- **Diff-friendly updates**: Never rephrase an unchanged item's `label` or `description`—wording-only edits create noisy `~` marks or break relationship/step pairing into `−` and `+`. Keep a node's `id` unchanged when renaming its `label` for the same concept. When behavior or a contract genuinely changes, update `label` or `description` so the shift reads clearly in `old → new` (for example, `Sends confirmation synchronously` → `Queues confirmation for async delivery`).

### Node icons (`context`, `dataflow`, `domain`, `state`)

A node may carry an optional `icon` name, drawn in its header. `initial` and `final` state nodes cannot have one.

- Set `icon` only when the node clearly is a known technology (for example `postgresql` for a PostgreSQL store, `redis`, `apachekafka`) or clearly plays a generic role (for example `user` for a person, `database`, `server`, `globe`). Leave it out otherwise.
- Check each name in the output of the `icons` command before you use it. Never invent a name. `--refresh` rejects a name that matches no icon and suggests close names.
- A custom file `<root>/.codeviz/icons/<name>.svg` or `.png` (256 KB at most) wins over a bundled icon with the same name. Add a custom file only when the user asks for one.

## What to report

Report the run mode, the `--base` revision, the generated URL (and fragment) or the `--export` path, any `viewErrors` or `stale` items, the result of the `init` rerun, and the reason for each view that was not generated.
