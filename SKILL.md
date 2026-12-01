---
name: codeviz
description: Initialize (`codeviz init`) and show in a local browser a Python project's module dependency graph, treemap, execution sequences, C4 system context, data flow (DFD), domain model, and state machine diagrams. Also exports everything as one self-contained offline HTML file. Use it to compare code changes, read docstrings, find system boundaries, and create or update code-backed diagrams.
---

# codeviz

Replace `<root>` with the path of the project to analyze, and `<skill-dir>` with the directory that contains this file. Run the commands with Python 3.10 or later. For the architecture and detailed contracts, see [references/design.md](references/design.md).

## Run modes

- **Viewer**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--port <N>] [--no-open]`
  - Report the loopback URL that the CLI prints to the user. If a browser was opened, keep the session running.
- **Single HTML export**: `python3 <skill-dir>/scripts/codeviz.py --project <root> [--diff [--base <rev>]] --export <out.html>`
  - Writes one standalone HTML file that opens offline, with no server.
- **Initialize (`init`)**: `python3 <skill-dir>/scripts/codeviz.py init --project <root>`
  - Runs the static analysis (updates `current.json`) and prints JSON with `moduleCount`, `edgeCount`, `packageSummary`, `viewCounts`, and `missingViewTypes`.
- **Lightweight lookup (`inspect`)**: `python3 <skill-dir>/scripts/codeviz.py inspect --project <root> [--path <dir>] [--symbols] [--limit 100]`
  - Lists the package summary, files, and symbol names with line numbers without reading all of `current.json`.
- **Compare changes (`--diff`)**: by default, `--diff` compares `HEAD` with the working tree. For a merge commit, use `--diff --base HEAD^1`. For a fast-forward merge, pass the commit just before the merge as `--base`.
- **Create or update an interpreted view (`--refresh`)**: `python3 <skill-dir>/scripts/codeviz.py --project <root> --refresh <TYPE> [--input <candidate|->]`. `<TYPE>` is one of `sequence`, `context`, `dataflow`, `domain`, `state`. Use `--input -` to pipe the candidate through standard input.

## Static diagrams (`#graph`, `#treemap`)

- The module dependency graph (`#graph`) and the treemap (`#treemap`) come from static analysis automatically.
- On large codebases, `#graph` starts with modules grouped by package, tests (`tests/`) hidden, and weighted aggregate edges. Double-click a package card or use `+`/`-` to expand it in place. It also supports breadcrumb drill-down, hiding `TYPE_CHECKING` imports, and a dependency cycle filter (`Cycles only`).
- In `#treemap`, area is the raw byte size of each `.py` file. With `--diff`, deleted files also appear.

## `codeviz init` procedure

When the user asks for `codeviz init` (first run or a rerun), follow these steps in order.

1. Run `python3 <skill-dir>/scripts/codeviz.py init --project <root>`.
2. `missingViewTypes` is only a minimum checklist of types that have zero files yet. It is not a limit of one file per type. First, use the `inspect` command and read the project docs and source to find the entry points, data pipelines, domain boundaries, and state machines.
3. On a rerun of `init`, do not overwrite views that already exist, even when they are `stale`. Update an existing view under the same name only when the user explicitly asks for it.
4. Skip a type when the project has no matching structure or evidence (or is only a small helper script). Do not invent one.
5. For each type with confirmed evidence, write a separate `<name>.json` candidate for each distinct structural axis (see the split rules below). Validate and save each one with `--refresh <TYPE> --input -` (or a file path).
6. After you handle the missing types, rerun `init`. Report the list of generated views and the reason for each type you skipped, then open the viewer as the request requires.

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

When the source or file changes later, the viewer marks the item as `stale` (`modified` or `missing`).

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
    {"id":"customer","kind":"person","label":"Customer","description":"Orders products.","path":"README.md"}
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

## What to report

Report the run mode, the `--base` revision, the generated URL (and fragment) or the `--export` path, any `viewErrors` or `stale` items, the result of the `init` rerun, and the reason for each view that was not generated.
