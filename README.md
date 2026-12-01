# codeviz

**See a Python codebase in seven code-backed diagrams, and share them all as one offline HTML file.**

codeviz is an agent skill (for Claude Code and other agents that read `SKILL.md`) plus a dependency-free Python CLI. It draws a module dependency graph and a size treemap from static analysis. Your coding agent then adds execution sequences, a C4 system context, data flow, domain model, and state machine diagrams, and every box and arrow links back to the code it came from.

![Dependency graph of psf/requests, focused on adapters.py](docs/images/graph.png)

## One file. Opens anywhere.

```sh
python3 scripts/codeviz.py --project path/to/your/repo --export codeviz.html
```

`--export` writes **a single self-contained HTML file**. The viewer, styles, the ELK layout engine, and all analysis data are inlined into it.

- **No server, no install, no network.** Double-click the file and it opens in any modern browser, even offline.
- **Easy to share.** Attach it to a pull request, an issue, a chat thread, or an email, or drop it on any static host.
- **Same viewer as the live mode.** Search, zoom, drill-down, focus mode, and the evidence inspector all work in the exported file.
- **Diffs too.** `--export` combines with `--diff [--base <rev>]`, so you can share how a change moved the architecture.

👉 Try it: download [`examples/requests.html`](examples/requests.html) (generated from [psf/requests](https://github.com/psf/requests) at commit `3c7baaa`) and open it in your browser. Every screenshot on this page was taken from that file with all network access blocked.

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

### Dependency graph

Packages start collapsed on large projects, with weighted aggregate edges. Expand a package in place, drill into it, hide tests or `TYPE_CHECKING` imports, show only import cycles, or focus on one module's dependencies and dependents.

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

## Diagrams that stay honest

The agent-made diagrams are not free-form drawings. Each step, node, and relationship carries evidence: a file `path` and an optional Python `symbol`.

- `--refresh <type>` validates every path and symbol before it saves a view, and records a SHA-256 hash of the code it points to.
- When that code changes or disappears later, the viewer marks the item `stale` (`modified` or `missing`) and shows the saved and current docstrings side by side.
- The agent skips a diagram type when the project has no evidence for it, instead of inventing one.

## Install

Requirements: Python 3.10 or later and a browser. There are no third-party Python packages.

**As a Claude Code skill**

```sh
git clone https://github.com/CozyKim/codeviz.git ~/.claude/skills/codeviz
```

Then ask your agent for `codeviz init` in a Python project. It runs the static analysis, reads the code, writes the interpreted diagrams with evidence, and opens the viewer. The agent-facing procedure and JSON schemas are in [SKILL.md](SKILL.md).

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
python3 scripts/codeviz.py --project <root> --diff [--base <rev>]     # compare the working tree with HEAD (or <rev>)
python3 scripts/codeviz.py --project <root> --refresh <type> --input view.json   # validate and save a diagram
python3 scripts/codeviz.py inspect --project <root> --symbols          # light listing of files and symbols
```

`<type>` is one of `sequence`, `context`, `dataflow`, `domain`, `state`. Output is stored in `<root>/.codeviz/`, which ignores itself in Git.

## How it works

- **Never runs your code.** `analysis_engine.py` parses the source with `ast` and `tokenize`. It does not import or execute the target project. `--diff` reads Git blobs directly and does not touch your working tree.
- **Local only.** The live viewer listens on `127.0.0.1` and accepts only loopback `Host` headers. The graph layout runs in the browser with a bundled copy of [elkjs](https://github.com/kieler/elkjs), so nothing loads from a CDN.
- **No daemon, no hidden LLM calls.** The static views come from the CLI. The interpreted views come from your coding agent, through `--refresh`.

The full design is in [references/design.md](references/design.md).

## Tests

```sh
python3 -m unittest discover -s tests
```

## License

[Apache-2.0](LICENSE). The bundled `assets/vendor/elk.bundled.js` ([elkjs](https://github.com/kieler/elkjs)) is under [EPL-2.0](assets/vendor/LICENSE-elkjs.md). The example in `examples/` is generated from [psf/requests](https://github.com/psf/requests) (Apache-2.0).
