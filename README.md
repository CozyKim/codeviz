# codeviz

**See a Python codebase in seven code-backed diagrams, and share them all as one offline HTML file.**

codeviz is an agent skill (for Claude Code and other agents that read `SKILL.md`) plus a dependency-free Python CLI. It draws a module dependency graph and a size treemap from static analysis. Your coding agent then adds execution sequences, a C4 system context, data flow, domain model, and state machine diagrams, and every box and arrow links back to the code it came from.

![Dependency graph of psf/requests, focused on adapters.py](docs/images/graph.png)

## One file. Opens anywhere.

```sh
python3 scripts/codeviz.py --project path/to/your/repo --export codeviz.html
```

`--export` writes **a single self-contained HTML file**. The viewer, styles, the ELK layout engine, the node icons, and all analysis data are inlined into it.

- **No server, no install, no network.** Double-click the file and it opens in any modern browser, even offline.
- **Easy to share.** Attach it to a pull request, an issue, a chat thread, or an email, or drop it on any static host.
- **Same viewer as the live mode.** Search, zoom, drill-down, focus mode, and the evidence inspector all work in the exported file.
- **One diagram at a time, too.** Each diagram tab's **Export** button saves that diagram on its own as PNG, SVG, or a standalone HTML page, with its title and legend. It works in the exported file as well.
- **Diffs too.** `--export` combines with `--diff [--base <rev>]`, so you can share how a change moved the architecture. The file opens on the **Changes** tab, with the review popup and whole-module diffs. It also carries each diagram's version at the base, so **Diff** and **Base** work in the shared file.

👉 Try it: download [`examples/requests.html`](examples/requests.html) (generated from [psf/requests](https://github.com/psf/requests) at commit `3c7baaa`) and open it in your browser. The diagram screenshots on this page were taken from that file with all network access blocked.

## The seven diagrams

| Diagram | Made by | Question it answers |
| --- | --- | --- |
| Dependency graph | Static analysis | Which packages and modules import what? What changed? |
| Size treemap | Static analysis | Which files and folders hold the most code? |
| Execution sequence | Agent, with code evidence | In what call order does a key scenario run? |
| System context (C4) | Agent, with code evidence | What is the system, and what are its external boundaries? |
| Data flow (DFD) | Agent, with code evidence | Where does data come in, get processed, and get stored? |
| Domain model | Agent, with code evidence | What are the core entities and values, and how do they relate? |
| State machine | Agent, with code evidence | Which events and conditions change an object's state? |

Every diagram except the size treemap has a **Legend** button that names the colors, lines, and tags it uses. Every diagram has an **Export** button that saves the whole diagram, as it is drawn now, as PNG, SVG, or HTML, with a title and the same legend below it.

A node in a system context, data flow, domain model, or state machine can show an icon in its header: a bundled generic icon such as `database`, `server`, or `user`, a bundled technology logo such as `postgresql`, `redis`, or `apachekafka`, or your own `.svg` or `.png` file in `.codeviz/icons/`. Your own file wins over a bundled icon of the same name. `codeviz.py icons` lists every name you can use.

### Dependency graph

Packages start collapsed on large projects, with weighted aggregate edges. Expand a package in place, drill into it, hide tests or `TYPE_CHECKING` imports, show only import cycles, or focus on one module's dependencies and dependents.

An import of a name that a package re-exports points straight at the module that defines the name. The modules that use a module therefore sit one hop from it, even when they import through `__init__.py` files.

Click an edge to list the imports behind it and the `__init__.py` files that each re-exported name came through. Click a module path there to jump to that module in the graph. Click an imported class or function to read its source in a popup.

### Size treemap

Area is the byte size of each `.py` file. Select a file to read its module docstring or jump to it in the graph.

![Size treemap of src/requests](docs/images/treemap.png)

### Execution sequence

`requests.get()` from the call to the loaded body, in 14 steps. Select a step to see its evidence location and the docstring of the code behind it.

![Execution sequence of requests.get()](docs/images/sequence.png)

### System context (C4)

`requests` as the focal system, with the application, urllib3, proxies, the CA bundle, and the environment around it.

![C4 system context of requests](docs/images/context.png)

### Data flow

How kwargs, session defaults, cookies, and environment settings become one prepared request (zoomed in).

![Data flow of request preparation in requests](docs/images/dataflow.png)

### Domain model

`Session`, `Request`, `PreparedRequest`, `Response`, adapters, and auth classes, with their attributes and confirmed cardinalities.

![Domain model of the requests HTTP objects](docs/images/domain.png)

### State machine

The `Response` body lifecycle, including the errors raised when a consumed stream is read again.

![State machine of the Response body lifecycle](docs/images/state.png)

## Review a change, symbol by symbol

```sh
python3 scripts/codeviz.py --project path/to/your/repo --diff --base main
```

`--diff` compares the working tree with a Git revision, and the viewer opens on a **Changes** tab with two lists.

- **BUSINESS VIEWS** has a card for each agent-made view that the change reaches. The card has one cell per step, node, or relationship. A cell takes the status color when the code that its evidence points to changed, with diagonal stripes when that evidence is a whole file rather than one symbol. It gets a dotted outline when that code imports a changed symbol or module, directly or through `__init__.py` re-exports. A legend under the summary names each kind of cell.
- **CODE CHANGES** lists the added, modified, and removed modules by folder, with tests folded away. Each row counts the changed symbols and lines and names the views that cite the module. An **Interface** badge means that the module, one of its symbols, or one of its imported modules was added or removed. Any other change is **Internal**. A module with a syntax error stays in the list with a **Parse error** badge. **Unreached** marks a module whose change reaches no view. **Diff** opens the diff of the whole file.

Click a card or a row to review the changes one at a time. A popup shows the module in the dependency graph, focused on its neighbors, or the view with its first changed item selected. Move through the items with the arrows or the queue at the side. The tabs behind the popup stay as you left them. The browser's Back button steps back through what you did in the popup, and then closes it. `✕` or Esc closes it at once. The page URL links to the item and the view on screen.

The views carry the same marks, and a dot on a tab shows that its views changed. Cyan, yellow, and coral mean only added, modified, and removed, each with a `+`, `~`, or `−` tag, and unchanged items fade until you hover over or select them. Select a marked item to see what changed, or which imports reach it, and open the diff from there. These marks compare with the `--base` revision. The `stale` marks still compare with the code at the time the view was saved. A docstring, comment, or formatting edit still marks its own module and symbols as changed, but it reaches no importer, and a moved import line does not mark a graph edge as changed. Pass `--raw-impacts` to count those edits too.

In the dependency graph, the module inspector marks each symbol as added, modified, or removed, and shows its kind (`class`, `function`, `method`, or `property`) above the name. Click a changed symbol to see its source diff with Python syntax colors, either in full or as hunks only, in an inline or split layout.

![Source diff of RequestEncodingMixin._encode_files with a copied line reference](docs/images/diff.png)

Drag across lines in the popup, and **Copy ref** copies a line reference such as `@src/requests/models.py#L238-240`. Paste it into Claude Code, started in the project root, to ask about exactly those lines. Base-side lines copy as `<commit>:<path>#L<start>-<end>`.

In the live viewer, every symbol opens, changed or not. An exported file opens only the changed symbols, because it does not carry the rest of your source.

The screenshot compares [psf/requests](https://github.com/psf/requests) `v2.34.2` with commit `3c7baaa`.

### See how each diagram changed since the base

The marks above show whether the code behind a diagram changed. The **Current**, **Diff**, and **Base** control shows whether the diagram itself changed.

In a Git repository with at least one commit, every `--refresh` keeps a copy of the view that it saves in `.codeviz/history/`. You do nothing extra. With `--diff`, codeviz finds the version of each saved view at the `--base` revision and pairs its steps, nodes, and relationships with the current ones. The control sits in the **BUSINESS VIEWS** header and in the toolbar of each agent-made diagram, and all copies share one setting. **Current** draws the diagram as it is now, with the code change marks. **Diff** draws both versions as one diagram with the marks below. **Base** draws the version at the base on its own, as it was saved, with no marks.

- Cyan `+` marks an item that was added to the diagram.
- Yellow `~` marks an item whose label, kind, description, icon, attributes, cardinality, or focal system changed. The inspector shows the old and new value of each changed field. A changed label also shows on the canvas: the old label, struck through and faded, sits next to the new one.
- Coral `−` marks an item that was removed from the diagram. It stays on the canvas as a faded, dashed ghost. A removed step has no number.
- Violet `↕` marks a step that moved in the call order. A step that only shifted because another step was added or removed before it does not count as moved.
- Unchanged items fade. An edit to evidence alone, such as a new path or symbol, marks nothing.

In **Diff**, a line under the toolbar names the base and says that code change marks are hidden. On the **Changes** tab, the line sits next to the control. The agent-made diagrams show these marks instead of the code marks. The inspector still shows the **This change** block, and the dependency graph keeps its code marks. The **Changes** tab shows a card for each diagram that changed, with its `+`, `~`, and `−` counts, and the tab dots follow diagram changes. The URL of the **Changes** tab and of each agent-made diagram keeps the setting as `b=1` for **Diff** and `b=base` for **Base**, so a link reopens it.

In **Base**, a line under the toolbar names the base. The inspector shows the saved fields, and its evidence line reads `saved L<n>`. It has no **This change** block, because that block describes the current code. A diagram that is gone now draws in **Base** with its removed banner. A diagram created after the base shows `This view did not exist at the base.` in place of the canvas, and a diagram with no saved version shows `No saved version at the base.` The **Changes** tab shows the same cards in **Base** as in **Diff**, and a card opens its diagram in **Base**.

To compare any two saved versions of one diagram, use the **A** and **B** lists in its toolbar. They show in **Diff** and **Base** while codeviz serves the viewer, and an `--export` file does not have them. Each list has **Current** and every saved version, labeled with its local time, its commit, and whether the Python code was clean. `(base)` marks the base version, and `(= current)` marks the version with the same content as the current file. By default A is the base version and B is **Current**, which is the comparison described above. **Diff** then draws A → B with the same marks, and **Base** draws A on its own. The line under the toolbar names both versions, and the URL keeps them as `va` and `vb`, so a link, Back, and the review popup reopen them. The **Changes** tab still compares the base version with the current one.

A diagram created after the base gets a banner that marks it as new, and all of its items are added. A diagram that existed at the base and is gone now joins its list as `<title> (removed)`, drawn as ghosts. A changed title shows in a banner.

Some views have no version at the base, for example a view saved before codeviz kept history. Such a view draws as it is now, with a banner and no marks. When no view has a version at the base, the control is disabled and a note next to it says why.

When copies were saved at the base commit with no uncommitted Python changes, the last of them is the base version. Suppose that you edit only a diagram while your tree matches the base commit, and you save it again. That copy then becomes the base version, so `--base` at that commit shows no change for the edit.

## Diagrams that stay honest

The agent-made diagrams are not free-form drawings. Each step, node, and relationship carries evidence: a file `path` and an optional Python `symbol`.

- `--refresh <type>` validates every path and symbol before it saves a view, and records a SHA-256 hash of the code it points to. It also rejects a node icon whose name matches no bundled icon and no file in `.codeviz/icons/`, and suggests close names.
- When that code changes or disappears later, the viewer marks the item `stale` (`modified`, `missing`, or `unparsed` when the file no longer parses). When its description changed too, a **Changed** button opens a diff of the saved and current text.
- The agent skips a diagram type when the project has no evidence for it, instead of inventing one.

## Install

Requirements: Python 3.10 or later and a browser. There are no third-party Python packages.

**As a Claude Code skill**

```sh
git clone https://github.com/CozyKim/codeviz.git ~/.claude/skills/codeviz
```

Then ask your agent for `codeviz init` in a Python project. It runs the static analysis, reads the code, writes the interpreted diagrams with evidence, and opens the viewer. After later code changes, ask for `codeviz update`. The agent then reads only the changed code and the stale views, and updates those views in place. The agent-facing procedure, JSON schemas, and writing guidelines are in [SKILL.md](SKILL.md).

**As a plain CLI**

```sh
git clone https://github.com/CozyKim/codeviz.git
python3 codeviz/scripts/codeviz.py --project path/to/your/repo
```

## Usage

```sh
python3 scripts/codeviz.py init --project <root>                      # static analysis + checklist of missing views
python3 scripts/codeviz.py --project <root>                           # live local viewer (127.0.0.1)
python3 scripts/codeviz.py --project <root> --export out.html         # single offline HTML file
python3 scripts/codeviz.py --project <root> --diff [--base <rev>]     # compare the working tree with HEAD (or <rev>), starting on the Changes tab
python3 scripts/codeviz.py --project <root> --diff --raw-impacts      # also count docstring, comment, and formatting edits as impacts
python3 scripts/codeviz.py --project <root> --refresh <type> --input view.json   # validate and save a diagram
python3 scripts/codeviz.py inspect --project <root> --symbols          # light listing of files and symbols
python3 scripts/codeviz.py changes --project <root> [--base <rev>]      # stale views + code changes since HEAD (or <rev>), as JSON
python3 scripts/codeviz.py icons --project <root>                       # node icon names: bundled generic, bundled brand, and custom, as JSON
```

`<type>` is one of `sequence`, `context`, `dataflow`, `domain`, `state`. Output is stored in `<root>/.codeviz/`, which ignores itself in Git.

Each viewer shows its project name in the top bar and the browser tab title, so several open viewers are easy to tell apart. For a linked Git worktree, the worktree folder name follows the repository name.

## How it works

- **Never runs your code.** `analysis_engine.py` parses the source with `ast` and `tokenize`. It does not import or execute the target project. `--diff` reads Git blobs directly and does not touch your working tree.
- **Local only.** The live viewer listens on `127.0.0.1` and accepts only loopback `Host` headers. Its source endpoint answers only for modules and symbols in the scanned graph, so it cannot read other files. The graph layout runs in the browser with a bundled copy of [elkjs](https://github.com/kieler/elkjs), so nothing loads from a CDN. The node icons are bundled in the same way.
- **No daemon, no hidden LLM calls.** The static views come from the CLI. The interpreted views come from your coding agent, through `--refresh`.

The full design is in [references/design.md](references/design.md).

## Tests

```sh
python3 -m unittest discover -s tests
```

## License

[Apache-2.0](LICENSE). The bundled `assets/vendor/elk.bundled.js` ([elkjs](https://github.com/kieler/elkjs)) is under [EPL-2.0](assets/vendor/LICENSE-elkjs.md). The node icons in `assets/vendor/icons.json` come from [Lucide](https://lucide.dev) under [ISC, and MIT for the icons derived from Feather](assets/vendor/LICENSE-lucide.md), and from [Simple Icons](https://simpleicons.org) under [CC0-1.0, with the exceptions listed in its notice](assets/vendor/LICENSE-simple-icons.md). Brand icons are trademarks of their owners. The example in `examples/` is generated from [psf/requests](https://github.com/psf/requests) (Apache-2.0).
