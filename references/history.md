# View history and diagram diff

Part of the [codeviz technical design](design.md).

## Storage format (.codeviz/history/)

- **View history (`history/`)**: `store_sequence()` and `store_interpreted_view()` both write the view file through `write_view()`, which then calls `view_history.record()`. A view that fails validation is neither saved nor recorded. The record keeps the exact bytes of the view file in `history/objects/<sha256>.json`, named by the SHA-256 of those bytes. An object that already exists is not written again, and a new object is written atomically through a temporary file. The record then appends one line per entry to `history/index.jsonl`, so the file order is the time order. When the view file already held other content and `objects/` lacks it, a `previous` entry for that content comes before the `saved` entry. No `previous` entry is written when the old content equals the new content or its object already exists. A view saved before the history existed, or edited by hand, therefore keeps its last version. Nothing is recorded outside a Git work tree or before the first commit. When `history/` does not resolve to itself, for example through a symlink, or the write fails, the CLI prints `Warning: view history not recorded: <reason>` to standard error, and the refresh still succeeds. The history has no size limit. Identical content shares one object, and each refresh adds one index line, or two with a `previous` entry. History records no deletion. A reader skips an index line that is not a JSON object or has a field of the wrong type or format. `viewHash` must be 64 lowercase hex characters, and `head` must be `null` or a 40- or 64-character lowercase hex SHA.

```text
index.jsonl line = {
  "ts": "2026-12-07T01:02:03Z",          # UTC time of the refresh, to the second
  "viewType": "sequence" | "context" | "dataflow" | "domain" | "state",
  "name": "<view name>",
  "viewHash": "<sha256>",                 # the object that holds this version
  "head": "<full commit SHA>" | null,     # HEAD at the refresh. null for previous
  "clean": bool,                          # no Git-tracked .py file that the analysis reads differs from HEAD in the working tree. false for previous
  "existedBefore": bool,                  # the view file existed before this refresh. true for previous
  "kind": "saved" | "previous"            # saved is the version that the refresh wrote. previous is the content that it replaced
}
```

`clean` comes from `git diff --name-only --no-renames --relative -z HEAD -- '*.py'` in the project root, with the paths under folders that the analyzer ignores left out. When that command fails, `clean` is false. Untracked files are not part of it. A snapshot that cites an untracked file fails the evidence check below anyway.

## Payload schema (history, removedViews, historyNote)

- **View history in the payload (`history`, `removedViews`, `historyNote`, `--diff` only)**: with `--diff`, `view_history.attach()` adds `history` to every view of the five lists and returns the removed views and a note reason. `Project.payload()` stores them as `removedViews` and `historyNote`. The note text comes from `_HISTORY_NOTES` in `codeviz.py`. Without `--diff`, the payload has none of these fields and is unchanged. An `--export` file carries the same fields.

```text
<view> += {                              # every view in sequences, contexts, dataflows, domains, states
  "history":
      {"status": "matched", "before": View, "viewFields": ["title"] | [], "pairs": Pairs}
    | {"status": "new", "viewFields": [], "pairs": Pairs}                 # every row is added
    | {"status": "unavailable", "reason": "no-snapshot" | "no-base-commit"}
}
removedViews = {"sequences": [Removed], "contexts": [...], "dataflows": [...], "domains": [...], "states": [...]}
                                         # all five keys, always
Removed = {"name": str, "title": str,    # title comes from before
           "history": {"status": "removed", "viewFields": [], "before": View, "pairs": Pairs}}
                                         # every row is removed
Versions = {"versions": [Version],       # added to every history above, removed views included
            "selected": str | null,      # hash of the version the rules below picked, or null
            "currentHash": str | null}   # SHA-256 of the current view file, null for a removed view
Version = {"hash": str, "ts": str, "head": str | null, "clean": bool, "kind": "saved" | "previous"}
                                         # one per distinct content, newest first, metadata only
historyNote = ""                         # unless no view has a usable history:
  | "No saved diagram matches this base. Snapshots are recorded on every --refresh."   # no-snapshot
  | "There is no diagram history before the first commit."                             # no-base-commit
Pairs = {"steps": [Pair]}                                   # sequence
      | {"nodes": [Pair], "relationships": [Pair]}          # context, dataflow, domain, state
Pair  = {"before": int | null,           # index into the item array of before
         "after": int | null,            # index into the item array of the current view
         "status": "same" | "modified" | "added" | "removed",
         "fields": [str],                # the compared fields that differ. Empty unless modified
         "moved": bool}                  # step rows only
View  = the view file exactly as saved. It has no read-time fields such as stale, and its line numbers are from the save
```

- **Version list (`versions`, `selected`, `currentHash`)**: `versions` lists each distinct content that `index.jsonl` records for the view, newest save first, with the metadata of that save. A view of any status carries it, and before the first commit it is empty. When a version holds the same content as the current file, its `hash` equals `currentHash`.
- **Usable history**: a history is usable when its status is not `unavailable`. Each removed view also counts as a usable history.

## Base version selection and removed views

- **Base version selection**: `attach()` reads `index.jsonl` and groups the entries by `viewType` and `name`, in file order. Before the first commit there is no base commit, so every view gets `unavailable` with `no-base-commit`, and `removedViews` stays empty. Otherwise each entry's `head` has one relation to the base commit `X`: `base` when `head` is `X`, `ancestor` when `head` is an ancestor of `X`, `descendant` when `X` is an ancestor of `head`, and `unrelated` for every other entry. An unrelated entry has a `null` head, a commit that the repository does not have, or a commit on a line that diverged from `X`. The evidence check compares the Python evidence of a snapshot, the items whose `path` ends in `.py`, with the base graph. It is `match` when every such item's module exists at `X` without `parseError`, and the item's `hash` equals the hash of its `symbol`, or of the module when it has no `symbol`. It is `mismatch` when any item differs, or when the object is missing or cannot be read as a view of that type. It is `unverifiable` when the snapshot has no Python evidence. The first rule that applies decides. "Latest" means last in file order.
  1. The latest entry at `X` with `clean: true` whose check is not `mismatch` is the base version (`matched`). A snapshot at `X` with `clean: false` holds work after `X`, so this rule never takes it.
  2. Else the latest entry at an ancestor of `X`, clean or not, whose check is not `mismatch` (`matched`). A view saved before its commit lands here.
  3. Else, when the latest entry with `existedBefore: false` is at `X` or at a descendant, the view is `new`. A view deleted and created again under the same name after `X` is new.
  4. Else the latest `unrelated` entry whose check is `match` (`matched`). This takes a `previous` entry, an entry whose commit the repository does not have, or an entry on a diverged line, such as a commit that an amend or a rebase replaced. An `unverifiable` snapshot never wins here.
  5. Else, when the current view has Python evidence and none of those paths is in the base graph, the view is `new`.
  6. Else the view is `unavailable` with `no-snapshot`.
- **Removed views (`removedViews`)**: a `(viewType, name)` in the index is a removal candidate when it has no current view and no `<name>.json` file in its `views/` folder. A file that fails to load still counts as present, so its view is never removed. The candidate goes through rules 1, 2, and 4 only, and the first of them that finds an entry picks it. The view goes into `removedViews` only when every later entry for that name, if any, is after `X`: at a descendant, or at `X` with `clean: false`. Otherwise it is left out. The removed views of each type are sorted by name.

## Item pairing and version comparison

- **Item pairing and status (`view_history.compare()`)**: pairing comes first, and the status follows from the pair. Nodes pair by `id`. Relationships and steps pair in passes, and each pass takes the unpaired items in item order. The first pass matches `source`, `target`, `label`, `path`, and `symbol`. The second matches `source`, `target`, and `label`. The third matches `source`, `target`, `path`, and `symbol`. A last pass pairs a `(source, target)` that has exactly one unpaired item on each side. In `sequence` and `state` views, that last pass also needs the same `path`. A pair is `modified` when a compared field differs, and `fields` names those fields. Otherwise it is `same`. The compared fields are `label`, `kind`, `description`, `icon`, `attributes`, and `focal` for nodes, `label`, `sourceCardinality`, and `targetCardinality` for relationships, and `label` for steps. `focal` is true for the node whose `id` equals the view's `system`, so a new focal system modifies both the old and the new focal node. A missing field equals an empty one (`""`, or `[]` for `attributes`). The evidence fields (`path`, `symbol`, `hash`, `line`, `doc`) only break ties in pairing and never make an item `modified`. A new `title` puts `"title"` in `viewFields`. An unpaired current item is `added`, and an unpaired base item is `removed`. Node and relationship rows follow the current order, and the removed rows come last in base order.
- **Step order and `moved`**: step rows follow the current step order. A removed step comes right after the current step that its nearest earlier paired base step became. When no earlier base step is paired, it comes first. Removed steps in one place keep their base order. `difflib.SequenceMatcher(autojunk=False)` aligns the base and the current step lists, where a pair shares one key and an unpaired step has its own key. A paired step outside the `equal` blocks gets `moved: true`. A step whose index only shifted, because a step was added or removed before it, keeps `moved: false`. Added and removed rows always have `moved: false`.

- **Version comparison (`/view-compare.json`)**: the local server answers `GET /view-compare.json?type=<sequence|context|dataflow|domain|state>&name=<name>&a=<version>&b=<version>` with `{"a": View, "b": View, "viewFields": [...], "pairs": Pairs, "icons": Icons}` (`Cache-Control: no-store`). `icons` covers the icon names of the nodes in `a` and `b`. A version is a 64-character lowercase hex hash from that view's `index.jsonl` entries, or `current` for the view file as `load_views()` reads it. `view_history.compare()` pairs the two, so `before` indices point into `a` and `after` indices into `b`. A malformed or repeated parameter gets 400, a hash outside the view's history, an unreadable object, or a missing current file gets 404, and a failed scan gets 503. The Host check is the same as on the other paths. `--export` has no server, so an export file only compares the base version with the current one.
