# Changelog

All notable changes to codeviz are recorded in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.5.2] - 2026-12-08

### Changed

- Split `references/design.md` into `design.md`, `contracts.md`, `history.md`, and `viewer.md` for progressive loading, and updated `SKILL.md` viewer-UI links to point directly to `references/viewer.md`.

## [0.5.1] - 2026-12-08

### Added

- Added `Writing labels and descriptions` and diff-friendly update rules to `SKILL.md` for `--refresh` and `codeviz update` (covering abstraction level, canvas-fit length limits, consistent terminology, and preserving unchanged `id`, `label`, and `description` text so `--diff` highlights real behavioral changes).

### Changed

- Streamlined `SKILL.md` by removing duplicated rules and delegating detailed viewer UI behavior to `references/design.md`.

## [0.5.0] - 2026-12-08

### Added

- Each diagram tab has an **Export** button that saves the diagram on its own as **PNG**, **SVG**, or a standalone **HTML** page. The file holds the whole diagram as it is drawn now, whatever part the viewport shows, with a title, a subtitle naming the project and the diagram (and the **Diff** or **Base** line when it shows), and the same legend as the screen. The export runs in the browser, so it also works in an `--export` file with no network. PNG is drawn at 2x, and a diagram too large for the browser canvas is drawn smaller, with a toast that suggests SVG.
- Nodes of the system context, data flow, domain model, and state machine views can carry an optional `icon`, drawn in the node header in place of the built-in person and data store glyphs. A name picks a bundled generic icon from Lucide (40 icons such as `database`, `server`, `user`), a bundled brand logo from Simple Icons (44 logos such as `postgresql`, `redis`, `apachekafka`), or a custom `.svg` or `.png` file in `.codeviz/icons/`, which wins over a bundled icon of the same name. Bundled icons take the color of the node's kind label in every mode. Nodes without an icon look as before.
- `--refresh` rejects an icon name that resolves to nothing, with close names, an icon on an `initial` or `final` state node, and a custom icon file over 256 KB.
- A new `icons` command (`codeviz.py icons --project <root>`) prints the generic, brand, and custom icon names as JSON.
- The payload has a new `icons` field with only the icons that its nodes use, so an `--export` file draws them offline. `/view-compare.json` also returns the icons of the two versions it compares, and the live viewer picks up a new or changed custom icon file.
- With `--diff`, a changed `icon` marks the node `~` in **Diff**, and the inspector shows the old and new names.
- `tools/build_icons.py` regenerates `assets/vendor/icons.json` from the `lucide-static` and `simple-icons` npm packages. The licenses are in `assets/vendor/LICENSE-lucide.md` and `assets/vendor/LICENSE-simple-icons.md`.

## [0.4.0] - 2026-12-07

### Added

- Every `--refresh` keeps the view that it saves in `.codeviz/history/`. `objects/` holds each version once, named by its SHA-256, and `index.jsonl` gets one line per save with the commit and whether the Python code matched that commit. Nothing is recorded outside Git or before the first commit, and a failed record prints a warning without failing the refresh.
- With `--diff`, each saved interpreted view gets its version at the `--base` revision. A **Current**, **Diff**, and **Base** control in the **BUSINESS VIEWS** header and in each interpreted view's toolbar picks what each diagram draws. **Current** draws the diagram as it is now with the code change marks. **Diff** draws the base version and the current one as one diagram. Cyan `+`, yellow `~`, and coral `−` mark items added to, changed in, and removed from the diagram, and removed items stay as faded ghosts. A violet `↕` marks a step that moved in the call order. The inspector shows the old and new value of each changed field, and the canvas shows a changed label's old text, struck through, next to the new one. An edit to evidence alone marks nothing.
- **Base** draws the version at the base on its own, as it was saved, with no marks. Its inspector shows the saved fields and `saved L<n>`, without the **This change** block. A view that is gone now draws its saved version, and a new view or a view with no saved version shows a short message in place of the diagram.
- A view created after the base shows as new, and a view that existed at the base and is gone joins its list as removed. A view with no version at the base draws unmarked under a banner. When no view has one, the control is disabled and a note says why.
- In **Diff** and **Base**, the **Changes** tab has a card for each changed diagram with `+N ~N −N` counts, the tab dots follow diagram changes, and the review popup queues those cards. The URL keeps the mode as `b=1` for **Diff** and `b=base` for **Base** on the **Changes** tab and the interpreted views.
- In **Diff** and **Base**, a served viewer has **A** and **B** lists in each interpreted view's toolbar to compare any two saved versions of that diagram, or a saved version with the current one. The defaults are the base version and **Current**. The URL keeps a non-default pair as `va` and `vb`, and the **Changes** tab keeps comparing the base version with the current one.
- The `--diff` payload has a new `history` field on each interpreted view, plus `removedViews` and `historyNote`. Each `history` lists the saved `versions` with `selected` and `currentHash`. An `--export` file carries them, so **Diff** and **Base** work offline. The local server compares two versions of a view at `/view-compare.json`.

### Changed

- Change and `⟳ STALE` tags on interpreted views no longer cover labels or card text. A relationship carries its tags on its edge line beside the label box, a node in the top-right corner of its header, and a state capsule above the card. Sequence steps leave room for their tag and stale glyph.

## [0.3.0] - 2026-12-07

### Added

- With `--diff`, the viewer opens on a new **Changes** tab. It has a card for each interpreted view that the change reaches. It also lists the changed modules by folder, with symbol and line counts, an **Interface** or **Internal** badge, and the views that cite each module. **Unreached** marks a module whose change reaches no view. Status and nature filters narrow the list, and test modules fold into `Tests (N)`. The summary line counts the unreached modules outside `Tests (N)`, or all of them when **Merge tests** is on.
- **Diff** on a changed module opens the diff of the whole file, with **Prev** and **Next** buttons for the other listed modules.
- Clicking a view card or a module row opens a review popup. It shows the module in the dependency graph, or the view at its first changed item, next to a queue of the other items. The popup leaves the other tabs as they were. The URL holds the item and the view inside the popup, so a link reopens both. Opening the popup and each move inside it, to another item or within the view, add one browser history entry. Back steps back through the moves and then closes the popup, and Forward replays them. `✕` and Esc close the popup in one step.
- Interpreted views mark each step, node, and relationship that the change reaches. A status color with a `+`, `~`, or `−` tag means that the code its evidence points to changed, and diagonal stripes with a `mod` tag mean that the evidence is a whole file rather than one symbol. An ice-slate dotted mark with an `↳` tag means that this code imports a changed symbol or module, directly or through `__init__.py` re-exports. An imported constant or type alias counts only when its own assignment changed, and a docstring, comment, or formatting edit reaches no importer. The inspector and the step detail explain the mark and open the diff, and a dot marks each tab whose views changed.
- Every diagram except the size treemap has a **Legend** toggle in its toolbar, and the **Changes** tab shows its legend under the summary. A legend lists only the marks that its screen uses, and the change marks only with `--diff`.
- The `--diff` payload has a new `moduleViews` field. Each `moduleDiffs` entry has `rows`, `lines`, and `interface`, and view items have `change` or `impacts`. An `--export` file holds its payload in `<script id="codeviz-payload">`.
- Graph nodes have a new `constants` field with a hash of each module-level assignment, kept apart from `symbols`. Parsed nodes and symbols also carry `codeHash`, and nodes `constantCodeHashes`, hashed from the syntax tree without docstrings, comments, formatting, or line numbers.
- `--raw-impacts` with `--diff` compares indirect impacts by raw source instead, and marks a graph edge whose import line moved as modified.

### Changed

- The dependency graph draws an import of a name that a package re-exports straight to the module that defines the name. The edge lists the `__init__.py` files that the name came through in a new `reexports` field, and the edge inspector shows them. `from pkg import sub` no longer adds an edge to `pkg/__init__.py`. A module's 1-hop focus and its review popup therefore show the modules that use its names, instead of everything that each `__init__.py` imports. The `1-hop (through __init__)` focus depth is gone, and a link with `fh=reexport` opens at 1-hop.
- A changed `__init__.py` on the import path of an indirect impact now reaches that view indirectly, instead of showing **Unreached**. A change to `pkg/__init__.py` no longer reaches a module that only imports `from pkg import sub`.
- With `--diff`, a graph edge whose import only moved to another line no longer shows as modified.
- In the module inspector's dependency list, the `re-export` tag marks a dependency whose names came through package re-exports, instead of every dependency on an `__init__.py`.
- Each mark now has one meaning. Cyan, yellow, and coral mean only added, modified, and removed, and removed lines are long-dashed with a hollow arrowhead. A selected or hovered item gets a white ring outside it, and the focus anchor a double ring with a `◎ Focus` tag, so a selected change keeps its color. Dependency cycles are magenta with a `↻` tag instead of coral. `stale` items get an orange `⟳ STALE` tag instead of a dashed yellow outline. `TYPE_CHECKING` imports are round-dotted with an open arrowhead. With `--diff`, unchanged items fade until hovered, selected, or connected, and the default sequence arrow and the `initial`, `final`, and process colors turn neutral.

### Fixed

- A Python file with a syntax error stays in the graph as a changed module with a **Parse error** badge and its error text. Before, the analyzer left it out, so `--diff` showed it as removed, marked its unchanged symbols as removed, dropped the import edges into it, and listed it under `removedModules` in `codeviz changes`. Its line diff is now correct, its symbols and outgoing imports show as unknown, view items that cite it compare at module scope, and its evidence becomes `stale` with the new `staleReason` `unparsed`. Graph nodes, `codeviz changes`, and `codeviz inspect` carry the error as `parseError`.
- With `--base` set to a commit SHA or a prefix of one, the base label shows the short SHA once. Before, it showed the ref and then the same SHA again.
- A link to a selected relationship in an interpreted view restores the selection. The viewer wrote such a link as `isel=relationship:<id>`, which it could not read back, and now writes `isel=edge:<id>`.

## [0.2.0] - 2026-12-02

### Added

- In the dependency graph's edge inspector, each imported class or function opens its source in the popup, or its diff when it changed. A name that a package re-exports, by name or with `*`, opens in the module that defines it. Constants and names from outside the project stay plain text.
- Each module path in the edge inspector selects that module in the graph.

### Changed

- Imported names in an aggregate edge show as tags instead of one line of text. Six show per import, and a `+N more` button shows the rest.

## [0.1.0] - 2026-12-02

This is the first versioned release. Earlier changes are in the Git history.

### Added

- The top bar and the browser tab title show the project name, so several open viewers are easy to tell apart. For a linked Git worktree, the worktree folder name follows the repository name. The payload carries this in the new `projectName` and `projectWorktree` fields, which never hold an absolute path.
