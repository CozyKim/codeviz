"""Line-level diffs between two analysed snapshots of a Python project.

The viewer only renders what this module computes.  A diff is a list of rows
``[tag, oldLine, newLine, text]`` where ``tag`` is ``" "`` (unchanged), ``"-"`` or
``"+"`` and the line numbers are ``None`` on the side that lacks the line.
"""

from __future__ import annotations

import difflib
import hashlib
from pathlib import Path
from typing import Sequence

from analysis_engine import file_lines, read_sources, symbol_lines

Line = tuple[int | None, str]
Row = list[str | int | None]


def diff_rows(old: Sequence[Line], new: Sequence[Line]) -> list[Row]:
    """Return the line diff of two numbered texts, in ``git diff`` order.

    A replaced block yields all its ``"-"`` rows before its ``"+"`` rows.  Unchanged
    rows carry the line number from both sides.
    """

    matcher = difflib.SequenceMatcher(
        None, [text for _, text in old], [text for _, text in new], autojunk=False
    )
    rows: list[Row] = []
    for tag, old_start, old_end, new_start, new_end in matcher.get_opcodes():
        if tag == "equal":
            for (old_no, text), (new_no, _) in zip(
                old[old_start:old_end], new[new_start:new_end]
            ):
                rows.append([" ", old_no, new_no, text])
            continue
        rows.extend(["-", old_no, None, text] for old_no, text in old[old_start:old_end])
        rows.extend(["+", None, new_no, text] for new_no, text in new[new_start:new_end])
    return rows


def doc_rows(old_doc: str, new_doc: str) -> list[Row] | None:
    """Return the line diff from *old_doc* to *new_doc*, or ``None`` when they are equal.

    Lines are numbered from 1 within each description.  An empty description has no
    lines, so a description that appears or disappears diffs as all ``"+"`` or all
    ``"-"`` rows.
    """

    if old_doc == new_doc:
        return None
    return diff_rows(_doc_lines(old_doc), _doc_lines(new_doc))


def unparsed(*nodes: dict[str, object] | None) -> bool:
    """Return whether any of *nodes* is a module whose source did not parse.

    The symbols and imports of such a module are unknown: its empty ``symbols`` never
    mean that its symbols were removed, and it has no outgoing edges to compare.
    """

    return any(node is not None and "parseError" in node for node in nodes)


def symbol_changes(
    current_node: dict[str, object] | None, base_node: dict[str, object] | None
) -> dict[str, str]:
    """Return ``{qualname: "added" | "removed" | "modified"}`` for one module.

    A symbol is modified when its hash differs, so a symbol that only moved is
    unchanged and absent from the result.  Either node may be ``None`` for a module
    that exists on one side only.  Names are in sorted order.  The result is empty
    when either side did not parse.
    """

    if unparsed(current_node, base_node):
        return {}
    current = _symbols(current_node)
    base = _symbols(base_node)
    changes: dict[str, str] = {}
    for name in sorted(current.keys() | base.keys()):
        if name not in base:
            changes[name] = "added"
        elif name not in current:
            changes[name] = "removed"
        elif current[name].get("hash") != base[name].get("hash"):
            changes[name] = "modified"
    return changes


def module_diffs(
    root: Path,
    revision: str | None,
    current_graph: dict[str, object],
    base_graph: dict[str, object],
) -> dict[str, dict[str, object]]:
    """Return line diffs for every module whose content differs between the graphs.

    ``revision`` names the Git revision of *base_graph*, or is ``None`` for an empty base.
    Modules that cannot be read or decoded, or no longer match their graph hash, are left
    out.  A side that did not parse leaves ``symbols`` empty, ``doc`` and ``interface`` None.
    """

    current_nodes = current_graph["nodes"]
    base_nodes = base_graph["nodes"]
    changed = [
        path
        for path in sorted(current_nodes.keys() | base_nodes.keys())
        if current_nodes.get(path, {}).get("hash") != base_nodes.get(path, {}).get("hash")
    ]
    current_sources = read_sources(root, None, [p for p in changed if p in current_nodes])
    base_sources = (
        read_sources(root, revision, [p for p in changed if p in base_nodes])
        if revision is not None
        else {}
    )

    current_edges = _outgoing_edges(current_graph)
    base_edges = _outgoing_edges(base_graph)

    diffs: dict[str, dict[str, object]] = {}
    for path in changed:
        current_node = current_nodes.get(path)
        base_node = base_nodes.get(path)
        current_side = _side_lines(path, current_node, current_sources)
        base_side = _side_lines(path, base_node, base_sources)
        if current_side is None or base_side is None:
            continue
        current_file, current_lines = current_side
        base_file, base_lines = base_side
        rows = diff_rows(base_file, current_file)
        symbols = _symbol_diffs(current_node, base_node, current_lines, base_lines)
        unknown = unparsed(current_node, base_node)
        diffs[path] = {
            "rows": rows,
            "lines": {
                "added": sum(row[0] == "+" for row in rows),
                "removed": sum(row[0] == "-" for row in rows),
            },
            "interface": (
                None
                if unknown
                else (
                    current_node is None
                    or base_node is None
                    or any(entry["status"] != "modified" for entry in symbols.values())
                    or current_edges.get(path, set()) != base_edges.get(path, set())
                )
            ),
            "doc": (
                doc_rows(str(base_node.get("doc") or ""), str(current_node.get("doc") or ""))
                if current_node is not None and base_node is not None and not unknown
                else None
            ),
            "symbols": symbols,
        }
    return diffs


def symbol_source_rows(
    root: Path, graph: dict[str, object], path: str, symbol: str
) -> list[Row] | None:
    """Return one symbol's working-tree source as unchanged rows ``[" ", n, n, text]``.

    The result is ``None`` when *path* is not a module of *graph*, *symbol* is not one
    of its symbols, or the file no longer matches the hash *graph* recorded for it.
    Only modules named in *graph* are read, so no other file is reachable.
    """

    node = graph["nodes"].get(path)
    if node is None or symbol not in _symbols(node):
        return None
    side = _side_lines(path, node, read_sources(root, None, [path]))
    if side is None:
        return None
    _, lines = side
    if symbol not in lines:
        return None
    return [[" ", number, number, text] for number, text in lines[symbol]]


def _symbols(node: dict[str, object] | None) -> dict[str, dict[str, object]]:
    return (node or {}).get("symbols", {})


def _outgoing_edges(graph: dict[str, object]) -> dict[str, set[str]]:
    outgoing: dict[str, set[str]] = {}
    for key, edge in graph["edges"].items():
        outgoing.setdefault(edge["source"], set()).add(key)
    return outgoing


def _side_lines(
    path: str, node: dict[str, object] | None, sources: dict[str, bytes]
) -> tuple[list[tuple[int, str]], dict[str, list[tuple[int, str]]]] | None:
    if node is None:
        return [], {}
    content = sources.get(path)
    if content is None or hashlib.sha256(content).hexdigest() != node.get("hash"):
        return None
    try:
        return file_lines(content, path), {} if unparsed(node) else symbol_lines(content, path)
    except (SyntaxError, UnicodeError, ValueError):
        return None


def _doc_lines(doc: str) -> list[Line]:
    return list(enumerate(doc.split("\n"), 1)) if doc else []


def _symbol_diffs(
    current_node: dict[str, object] | None,
    base_node: dict[str, object] | None,
    current_lines: dict[str, list[tuple[int, str]]],
    base_lines: dict[str, list[tuple[int, str]]],
) -> dict[str, dict[str, object]]:
    current_symbols = _symbols(current_node)
    base_symbols = _symbols(base_node)
    symbols: dict[str, dict[str, object]] = {}
    for name, status in symbol_changes(current_node, base_node).items():
        entry: dict[str, object] = {
            "status": status,
            "rows": diff_rows(base_lines.get(name, []), current_lines.get(name, [])),
        }
        if status == "modified":
            rows = doc_rows(
                str(base_symbols[name].get("doc") or ""),
                str(current_symbols[name].get("doc") or ""),
            )
            if rows is not None:
                entry["docRows"] = rows
        symbols[name] = entry
    return symbols
