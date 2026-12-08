"""Serve the local Python code graph and manage agent-authored views."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import webbrowser
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from urllib.parse import parse_qs, urlsplit

from analysis_engine import analyze, working_signature
from code_diff import doc_rows, module_diffs, symbol_changes, symbol_source_rows, unparsed
import node_icons
import view_history
from view_impact import ChangeIndex, annotate_views

_INTERPRETED_VIEW_FOLDERS = {
    "sequence": "sequences",
    "context": "contexts",
    "dataflow": "dataflows",
    "domain": "domains",
    "state": "states",
}
_NETWORK_NODE_KINDS = {
    "context": frozenset({"system", "person"}),
    "dataflow": frozenset({"external", "process", "store"}),
    "domain": frozenset({"entity", "value"}),
    "state": frozenset({"state", "initial", "final"}),
}
_ICON_LESS_KINDS = frozenset({"initial", "final"})
_VIEW_NAME_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_HEX_RE = re.compile(r"[0-9a-fA-F]+")
_SCAN_CACHE_VERSION = 5
_HISTORY_NOTES = {
    "": "",
    "no-snapshot": "No saved diagram matches this base. Snapshots are recorded on every --refresh.",
    "no-base-commit": "There is no diagram history before the first commit.",
}


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def write_atomic(path, data):
    if path.resolve() != path:
        raise ValueError(f"Expected a local state path: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(data)
            out.flush()
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def ensure_local_directory(path):
    if path.resolve() != path:
        raise ValueError(f"Expected a local state directory: {path}")
    path.mkdir(parents=True, exist_ok=True)
    if not path.is_dir():
        raise ValueError(f"Expected a directory: {path}")


def record(graph, path, symbol):
    module = graph["nodes"].get(path, {})
    return module.get("symbols", {}).get(symbol, {}) if symbol else module


def normalize_evidence_path(raw_path):
    if not isinstance(raw_path, str):
        raise ValueError("Expected non-empty path string")
    cleaned = raw_path.replace("\\", "/").strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("/") or "\0" in cleaned:
        raise ValueError(f"Invalid repo-relative path: {raw_path!r}")
    parts = PurePosixPath(cleaned).parts
    if not parts or ".." in parts or "." in parts:
        raise ValueError(f"Invalid repo-relative path: {raw_path!r}")
    return "/".join(parts)


def resolve_repo_file(root, relpath):
    target = root / relpath
    try:
        resolved = target.resolve(strict=True)
    except OSError:
        return None
    if not resolved.is_relative_to(root) or not resolved.is_file():
        return None
    return resolved


def required_text(obj, key):
    value = obj.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Expected non-empty text in {key}")
    return value


def optional_text(obj, key):
    if key not in obj or obj[key] is None:
        return None
    return required_text(obj, key)


def optional_text_list(obj, key):
    if key not in obj or obj[key] is None:
        return None
    value = obj[key]
    if not isinstance(value, list) or not all(
        isinstance(item, str) and item.strip() for item in value
    ):
        raise TypeError(f"Expected a list of non-empty strings in {key}")
    return value


def check_view_name(candidate, errors):
    if not isinstance(candidate, dict):
        raise TypeError("Expected a JSON object")
    try:
        name = required_text(candidate, "name")
        if not _VIEW_NAME_RE.fullmatch(name):
            raise ValueError("name must be lowercase kebab-case")
        return name
    except ValueError as exc:
        errors.append(str(exc))
        return ""


def extract_evidence(root, graph, item, label, errors):
    raw_path = item.get("path")
    try:
        path = normalize_evidence_path(raw_path)
    except ValueError as exc:
        errors.append(f"{label}: {exc}")
        return None

    symbol = item.get("symbol", "")
    if symbol is None:
        symbol = ""
    if not isinstance(symbol, str):
        errors.append(f"{label}: symbol must be a string")
        return None

    supplied_hash = item.get("hash")
    if supplied_hash is not None:
        if not isinstance(supplied_hash, str):
            errors.append(f"{label}: hash must be a string when provided")
            return None
        supplied_hash = supplied_hash.strip()

    if path in graph["nodes"]:
        if unparsed(graph["nodes"][path]):
            errors.append(
                f"{label}: evidence file does not parse: {graph['nodes'][path]['parseError']}"
            )
            return None
        node = record(graph, path, symbol)
        if not node:
            detail = f"unknown symbol '{symbol}' in {path}" if symbol else f"unknown path {path}"
            errors.append(f"{label}: {detail}")
            return None
        resolved = resolve_repo_file(root, path)
        if resolved is None:
            errors.append(f"{label}: source missing on disk: {path}")
            return None
        disk_hash = hashlib.sha256(resolved.read_bytes()).hexdigest()
        if disk_hash != graph["nodes"][path]["hash"]:
            errors.append(f"{label}: source changed during refresh: {path}. Re-run scan.")
            return None
        if supplied_hash and supplied_hash != node["hash"]:
            errors.append(
                f"{label}: hash mismatch for {path} {symbol or '(module)'}. Review source or omit hash to auto-fill."
            )
            return None
        return {
            "path": path,
            "symbol": symbol,
            "hash": node["hash"],
            "line": node.get("line", 1),
            "doc": node.get("doc", ""),
        }

    if symbol:
        errors.append(
            f"{label}: non-Python evidence '{path}' cannot specify symbol '{symbol}'"
        )
        return None
    resolved = resolve_repo_file(root, path)
    if resolved is None:
        errors.append(f"{label}: unknown file {path}")
        return None
    digest = hashlib.sha256(resolved.read_bytes()).hexdigest()
    if supplied_hash and supplied_hash != digest:
        errors.append(
            f"{label}: hash mismatch for {path}. Review file or omit hash to auto-fill."
        )
        return None
    return {
        "path": path,
        "symbol": "",
        "hash": digest,
        "line": 1,
        "doc": "",
    }


def raise_validation_errors(errors):
    if not errors:
        return
    shown = errors[:25]
    suffix = f"\n- ... and {len(errors) - 25} more errors" if len(errors) > 25 else ""
    raise ValueError("Validation failed:\n- " + "\n- ".join(shown) + suffix)


def write_view(root, state, view_type, view):
    target = state / "views" / _INTERPRETED_VIEW_FOLDERS[view_type] / f"{view['name']}.json"
    data = encode(view)
    try:
        previous = target.read_bytes()
    except FileNotFoundError:
        previous = None
    write_atomic(target, data)
    try:
        view_history.record(root, state / "history", view_type, view["name"], data, previous)
    except (OSError, ValueError) as exc:
        print(f"Warning: view history not recorded: {exc}", file=sys.stderr)
    return target


def store_sequence(root, state, graph, candidate):
    errors = []
    name = check_view_name(candidate, errors)
    try:
        title = required_text(candidate, "title")
    except ValueError as exc:
        errors.append(str(exc))
        title = ""

    raw_steps = candidate.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        errors.append("Expected at least one step in steps")
        raw_steps = []

    steps = []
    for index, item in enumerate(raw_steps):
        label = f"steps[{index}]"
        if not isinstance(item, dict):
            errors.append(f"{label}: expected a step object")
            continue
        step = {}
        ok = True
        for field in ("source", "target", "label"):
            try:
                step[field] = required_text(item, field)
            except ValueError as exc:
                errors.append(f"{label}: {exc}")
                ok = False
        evidence = extract_evidence(root, graph, item, label, errors)
        if ok and evidence is not None:
            step.update(evidence)
            steps.append(step)

    raise_validation_errors(errors)
    return write_view(root, state, "sequence", {"name": name, "title": title, "steps": steps})


def store_interpreted_view(root, state, graph, candidate, view_type):
    node_kinds = _NETWORK_NODE_KINDS.get(view_type)
    if node_kinds is None:
        raise ValueError(f"Expected an interpreted view type: {view_type}")

    errors = []
    name = check_view_name(candidate, errors)
    try:
        title = required_text(candidate, "title")
    except ValueError as exc:
        errors.append(str(exc))
        title = ""

    raw_nodes = candidate.get("nodes")
    raw_relationships = candidate.get("relationships")
    if not isinstance(raw_nodes, list) or not raw_nodes:
        errors.append(f"Expected at least one {view_type} node")
        raw_nodes = []
    if not isinstance(raw_relationships, list):
        errors.append("Expected a relationships list")
        raw_relationships = []

    focal_system = ""
    if view_type == "context":
        try:
            focal_system = required_text(candidate, "system")
        except ValueError as exc:
            errors.append(str(exc))
    elif "system" in candidate:
        errors.append(f"{view_type} views cannot identify a focal system")

    nodes = []
    node_ids = set()
    node_kind_by_id = {}
    for index, item in enumerate(raw_nodes):
        label = f"nodes[{index}]"
        if not isinstance(item, dict):
            errors.append(f"{label}: expected a {view_type} node object")
            continue
        node_id = None
        try:
            node_id = required_text(item, "id")
            if node_id in node_ids:
                errors.append(f"{label}: duplicate {view_type} node ID '{node_id}'")
            else:
                node_ids.add(node_id)
        except ValueError as exc:
            errors.append(f"{label}: {exc}")

        kind = item.get("kind")
        if kind not in node_kinds:
            kinds = " or ".join(sorted(node_kinds))
            errors.append(f"{label}: expected node kind {kinds}")
        if node_id and kind in node_kinds:
            node_kind_by_id[node_id] = kind

        node_label = None
        node_desc = None
        try:
            node_label = required_text(item, "label")
        except ValueError as exc:
            errors.append(f"{label}: {exc}")
        try:
            node_desc = required_text(item, "description")
        except ValueError as exc:
            errors.append(f"{label}: {exc}")

        icon = None
        try:
            icon = optional_text(item, "icon")
        except ValueError as exc:
            errors.append(f"{label}: {exc}")
        if icon is not None:
            if not node_icons.ICON_NAME_RE.fullmatch(icon):
                errors.append(f"{label}: icon must be lowercase letters, digits and hyphens")
            elif kind in _ICON_LESS_KINDS:
                errors.append(f"{label}: {kind} nodes cannot have an icon")
            else:
                try:
                    node_icons.load(state / "icons", icon)
                except node_icons.IconError as exc:
                    errors.append(f"{label}: {exc}")

        attributes = None
        try:
            attributes = optional_text_list(item, "attributes")
            if attributes is not None and view_type != "domain":
                errors.append(f"{label}: {view_type} nodes cannot have attributes")
        except TypeError as exc:
            errors.append(f"{label}: {exc}")

        evidence = extract_evidence(root, graph, item, label, errors)
        if node_id and kind in node_kinds and node_label and node_desc and evidence is not None:
            node = {
                "id": node_id,
                "kind": kind,
                "label": node_label,
                "description": node_desc,
            }
            if icon is not None:
                node["icon"] = icon
            if attributes is not None:
                node["attributes"] = attributes
            node.update(evidence)
            nodes.append(node)

    if view_type == "context" and focal_system:
        if node_kind_by_id.get(focal_system) != "system":
            errors.append("system must identify a context node of kind system")

    relationships = []
    for index, item in enumerate(raw_relationships):
        label = f"relationships[{index}]"
        if not isinstance(item, dict):
            errors.append(f"{label}: expected a {view_type} relationship object")
            continue
        source_id = None
        target_id = None
        rel_label = None
        try:
            source_id = required_text(item, "source")
        except ValueError as exc:
            errors.append(f"{label}: {exc}")
        try:
            target_id = required_text(item, "target")
        except ValueError as exc:
            errors.append(f"{label}: {exc}")
        try:
            rel_label = required_text(item, "label")
        except ValueError as exc:
            errors.append(f"{label}: {exc}")

        if source_id and source_id not in node_ids:
            errors.append(f"{label}: unknown source node '{source_id}'")
        if target_id and target_id not in node_ids:
            errors.append(f"{label}: unknown target node '{target_id}'")
        if (
            source_id
            and target_id
            and source_id == target_id
            and view_type not in {"domain", "state"}
        ):
            errors.append(f"{label}: {view_type} relationships cannot point to themselves")

        cardinalities = {}
        for cardinality in ("sourceCardinality", "targetCardinality"):
            try:
                value = optional_text(item, cardinality)
            except ValueError as exc:
                errors.append(f"{label}: {exc}")
                continue
            if value is not None:
                if view_type != "domain":
                    errors.append(
                        f"{label}: {view_type} relationships cannot have {cardinality}"
                    )
                else:
                    cardinalities[cardinality] = value

        evidence = extract_evidence(root, graph, item, label, errors)
        if (
            source_id in node_ids
            and target_id in node_ids
            and rel_label
            and evidence is not None
        ):
            relationship = {
                "source": source_id,
                "target": target_id,
                "label": rel_label,
                **cardinalities,
                **evidence,
            }
            relationships.append(relationship)

    raise_validation_errors(errors)
    view = {
        "name": name,
        "title": title,
        "nodes": nodes,
        "relationships": relationships,
    }
    if view_type == "context":
        view["system"] = focal_system
    return write_view(root, state, view_type, view)


def store_context(root, state, graph, candidate):
    return store_interpreted_view(root, state, graph, candidate, "context")


def _file_sha256(root, relpath, file_hash_cache):
    if relpath in file_hash_cache:
        return file_hash_cache[relpath]
    try:
        normalized = normalize_evidence_path(relpath)
    except ValueError:
        file_hash_cache[relpath] = None
        return None
    resolved = resolve_repo_file(root, normalized)
    if resolved is None:
        file_hash_cache[relpath] = None
        return None
    digest = hashlib.sha256(resolved.read_bytes()).hexdigest()
    file_hash_cache[relpath] = digest
    return digest


def _view_file_hash(path):
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def load_view(root, graph, path, folder, fields, file_hash_cache):
    if path.resolve() != path:
        raise ValueError(f"Expected a local {folder} view: {path}")
    view = json.loads(path.read_bytes())
    if not isinstance(view, dict):
        raise TypeError("Expected a JSON object")
    for field in fields:
        items = view.get(field)
        if not isinstance(items, list):
            raise TypeError(f"Expected list in {field}")
        for item in items:
            if not isinstance(item, dict):
                raise TypeError(f"Expected object inside {field}")
            ev_path = item.get("path", "")
            ev_symbol = item.get("symbol", "")
            ev_hash = item.get("hash", "")
            saved_doc = item.get("doc", "")
            if unparsed(graph["nodes"].get(ev_path)):
                item["stale"] = True
                item["staleReason"] = "unparsed"
                item["savedDoc"] = saved_doc
                item["doc"] = saved_doc
            elif ev_path in graph["nodes"]:
                now = record(graph, ev_path, ev_symbol)
                if now:
                    stale = ev_hash != now.get("hash")
                    item["stale"] = stale
                    item["staleReason"] = "modified" if stale else ""
                    item["savedDoc"] = saved_doc
                    item["doc"] = now.get("doc", "")
                    item["line"] = now.get("line", 1)
                else:
                    item["stale"] = True
                    item["staleReason"] = "missing"
                    item["savedDoc"] = saved_doc
                    item["doc"] = ""
            else:
                digest = _file_sha256(root, ev_path, file_hash_cache)
                if digest is not None:
                    stale = ev_hash != digest
                    item["stale"] = stale
                    item["staleReason"] = "modified" if stale else ""
                    item["savedDoc"] = saved_doc
                    item["doc"] = ""
                else:
                    item["stale"] = True
                    item["staleReason"] = "missing"
                    item["savedDoc"] = saved_doc
                    item["doc"] = ""
            # The saved description is the base: evidence is compared with the
            # snapshot taken when the view was stored, not with a Git revision.
            if item["stale"]:
                rows = doc_rows(saved_doc, item["doc"])
                if rows is not None:
                    item["docRows"] = rows
    return view


def load_views(root, state, graph, folder, fields, file_hash_cache=None):
    if file_hash_cache is None:
        file_hash_cache = {}
    views = []
    view_errors = []
    folder_path = state / "views" / folder
    if not folder_path.exists():
        return views, view_errors
    for path in sorted(folder_path.glob("*.json")):
        try:
            views.append(load_view(root, graph, path, folder, fields, file_hash_cache))
        except (OSError, ValueError, TypeError, KeyError) as exc:
            view_errors.append(f"{folder}/{path.name}: {exc}")
    return views, view_errors


def sequences(root, state, graph, file_hash_cache=None):
    return load_views(root, state, graph, "sequences", ("steps",), file_hash_cache)


def contexts(root, state, graph, file_hash_cache=None):
    return interpreted_views(root, state, graph, "context", file_hash_cache)


def interpreted_views(root, state, graph, view_type, file_hash_cache=None):
    if view_type not in _NETWORK_NODE_KINDS:
        raise ValueError(f"Expected an interpreted view type: {view_type}")
    return load_views(
        root,
        state,
        graph,
        _INTERPRETED_VIEW_FOLDERS[view_type],
        ("nodes", "relationships"),
        file_hash_cache,
    )


def git(root, *args):
    try:
        result = subprocess.run(
            ["git", "-C", str(root), *args], capture_output=True, check=False
        )
    except FileNotFoundError:
        return ""
    return result.stdout.decode().strip() if result.returncode == 0 else ""


def project_identity(root):
    """Return (name, worktree) labels for root that never contain an absolute path.

    name is the repository folder name, plus "/<subpath>" when root lies below the
    checkout's top level; outside Git it is root's own folder name. worktree is the
    folder name of a linked worktree, or "" for the main checkout and when it
    repeats the repository name.
    """
    out = git(root, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir")
    if not out:
        return root.name, ""
    toplevel, git_dir, common_dir = ((root / line).resolve() for line in out.splitlines())
    worktree = ""
    if git_dir == common_dir:
        repo = toplevel.name
    else:
        repo = (
            common_dir.parent.name
            if common_dir.name == ".git"
            else common_dir.name.removesuffix(".git")
        )
        if toplevel.name != repo:
            worktree = toplevel.name
    sub = root.relative_to(toplevel).as_posix()
    return (repo if sub == "." else f"{repo}/{sub}"), worktree


def _package_summary(nodes):
    counts = Counter()
    for relpath in nodes:
        parts = PurePosixPath(relpath).parts
        key = parts[0] if len(parts) > 1 else "(root)"
        counts[key] += 1
    return dict(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))


def _first_doc_line(doc):
    for line in (doc or "").splitlines():
        stripped = line.strip()
        if stripped:
            return stripped
    return ""


def _symbols_with_status(symbol_status, status):
    return sorted(name for name, value in symbol_status.items() if value == status)


def _parse_error_field(node):
    return {"parseError": node["parseError"]} if unparsed(node) else {}


def _views_signature(root, state, non_python_paths):
    digest = hashlib.sha256()
    views_dir = state / "views"
    if views_dir.exists():
        for folder in sorted(_INTERPRETED_VIEW_FOLDERS.values()):
            folder_path = views_dir / folder
            if not folder_path.is_dir():
                continue
            for path in sorted(folder_path.glob("*.json")):
                try:
                    stat = path.stat()
                    digest.update(
                        f"{folder}/{path.name}\0{stat.st_mtime_ns}\0{stat.st_size}\0".encode()
                    )
                except OSError:
                    digest.update(f"{folder}/{path.name}\0missing\0".encode())
    for path in node_icons.custom_files(state / "icons").values():
        try:
            stat = path.stat()
            digest.update(f"icons/{path.name}\0{stat.st_mtime_ns}\0{stat.st_size}\0".encode())
        except OSError:
            digest.update(f"icons/{path.name}\0missing\0".encode())
    for relpath in sorted(non_python_paths):
        resolved = resolve_repo_file(root, relpath)
        if resolved is None:
            digest.update(f"np:{relpath}\0missing\0".encode())
        else:
            try:
                stat = resolved.stat()
                digest.update(
                    f"np:{relpath}\0{stat.st_mtime_ns}\0{stat.st_size}\0".encode()
                )
            except OSError:
                digest.update(f"np:{relpath}\0unreadable\0".encode())
    return digest.hexdigest()


def _icon_names(views):
    for view in views:
        history = view.get("history") or {}
        for version in (view, history.get("before") or {}):
            for node in version.get("nodes", ()):
                if node.get("icon"):
                    yield node["icon"]


def _stat_signature(path):
    try:
        stat = path.stat()
    except OSError:
        return None
    return (stat.st_ino, stat.st_mtime_ns, stat.st_size)


def _collect_non_python_paths(payload, graph):
    paths = set()
    nodes = graph["nodes"]
    for seq in payload.get("sequences", ()):
        for step in seq.get("steps", ()):
            p = step.get("path", "")
            if p and p not in nodes:
                paths.add(p)
    for folder in _INTERPRETED_VIEW_FOLDERS.values():
        if folder == "sequences":
            continue
        for view in payload.get(folder, ()):
            for field in ("nodes", "relationships"):
                for item in view.get(field, ()):
                    p = item.get("path", "")
                    if p and p not in nodes:
                        paths.add(p)
    return paths


class Project:
    def __init__(self, root, diff=False, base=None, raw_impacts=False):
        self.root = root
        self.state = root / ".codeviz"
        if not self.state.exists():
            write_atomic(self.state / ".gitignore", b"*\n")
        self.diff = diff
        self.base = base
        self.raw_impacts = raw_impacts
        self.signature = None
        self.current = None
        self.base_key = None
        self.baseline = None
        self.current_path = self.state / "analysis" / "current.json"
        self.scan_cache_path = self.state / "analysis" / "scan-cache.json"
        self._head_rev_cache = None
        self._payload_cache_key = None
        self._payload_cache = None
        self._non_python_paths = set()

    def initialize(self):
        directories = (
            self.state,
            self.state / "analysis",
            self.state / "views",
            *(
                self.state / "views" / folder
                for folder in _INTERPRETED_VIEW_FOLDERS.values()
            ),
        )
        for directory in directories:
            if directory.resolve() != directory:
                raise ValueError(f"Expected a local state directory: {directory}")
        for directory in directories:
            ensure_local_directory(directory)
        gitignore = self.state / ".gitignore"
        if not gitignore.exists():
            write_atomic(gitignore, b"*\n")
        graph = self.scan()
        view_counts = {
            folder: len(list((self.state / "views" / folder).glob("*.json")))
            for folder in _INTERPRETED_VIEW_FOLDERS.values()
        }
        missing_view_types = [
            view_type
            for view_type, folder in _INTERPRETED_VIEW_FOLDERS.items()
            if view_counts[folder] == 0
        ]
        return {
            "project": str(self.root),
            "analysis": str(self.current_path),
            "moduleCount": len(graph["nodes"]),
            "edgeCount": len(graph["edges"]),
            "packageSummary": _package_summary(graph["nodes"]),
            "viewCounts": view_counts,
            "missingViewTypes": missing_view_types,
        }

    def inspect(self, path_prefix="", include_symbols=False, limit=100):
        graph = self.scan()
        prefix = path_prefix.replace("\\", "/").strip()
        while prefix.startswith("./"):
            prefix = prefix[2:]
        prefix = prefix.rstrip("/")

        files = []
        for relpath, node in graph["nodes"].items():
            if prefix and not (
                relpath == prefix
                or relpath == f"{prefix}.py"
                or relpath.startswith(f"{prefix}/")
            ):
                continue
            entry = {
                "path": relpath,
                "sizeBytes": node.get("sizeBytes", 0),
                "isTest": node.get("isTest", False),
                "doc": _first_doc_line(node.get("doc", "")),
                "symbolCount": len(node.get("symbols", {})),
                **_parse_error_field(node),
            }
            if include_symbols:
                entry["symbols"] = [
                    {"name": sym_name, "kind": sym_info.get("kind", ""), "line": sym_info.get("line", 1)}
                    for sym_name, sym_info in node.get("symbols", {}).items()
                ]
            files.append(entry)
            if len(files) >= limit:
                break

        return {
            "project": str(self.root),
            "moduleCount": len(graph["nodes"]),
            "edgeCount": len(graph["edges"]),
            "packages": _package_summary(graph["nodes"]),
            "files": files,
        }

    def changes(self, base=None):
        graph = self.scan()
        file_hash_cache = {}
        stale_views = []
        fresh_view_count = 0
        all_view_errors = []

        for view_type, folder in _INTERPRETED_VIEW_FOLDERS.items():
            if view_type == "sequence":
                view_list, errs = sequences(self.root, self.state, graph, file_hash_cache)
                fields = ("steps",)
            else:
                view_list, errs = interpreted_views(
                    self.root, self.state, graph, view_type, file_hash_cache
                )
                fields = ("nodes", "relationships")
            all_view_errors.extend(errs)

            for view in view_list:
                stale_items = []
                for field_name in fields:
                    for item in view.get(field_name, ()):
                        if item.get("stale"):
                            stale_items.append(
                                {
                                    "section": field_name,
                                    "id": item.get("id", ""),
                                    "label": item.get("label", ""),
                                    "path": item.get("path", ""),
                                    "symbol": item.get("symbol", ""),
                                    "staleReason": item.get("staleReason", ""),
                                    "line": item.get("line", 1),
                                }
                            )
                if stale_items:
                    stale_views.append(
                        {
                            "type": view_type,
                            "name": view.get("name", ""),
                            "title": view.get("title", ""),
                            "viewPath": f".codeviz/views/{folder}/{view.get('name', '')}.json",
                            "staleCount": len(stale_items),
                            "staleItems": stale_items,
                        }
                    )
                else:
                    fresh_view_count += 1

        ref = base or "HEAD"
        if ref.startswith("-"):
            raise ValueError("Expected a Git revision")
        revision = git(
            self.root,
            "rev-parse",
            "--verify",
            "--end-of-options",
            ref + "^{commit}",
        )
        if not revision:
            if base:
                raise ValueError(f"Unknown Git revision: {ref}")
            code_changes = {"available": False, "reason": "no git baseline commit"}
        else:
            baseline = analyze(self.root, revision)
            cur_nodes = graph["nodes"]
            base_nodes = baseline["nodes"]
            added_modules = [
                {
                    "path": p,
                    "isTest": cur_nodes[p].get("isTest", False),
                    "doc": _first_doc_line(cur_nodes[p].get("doc", "")),
                    "symbolCount": len(cur_nodes[p].get("symbols", {})),
                    **_parse_error_field(cur_nodes[p]),
                }
                for p in sorted(cur_nodes.keys() - base_nodes.keys())
            ]
            removed_modules = sorted(base_nodes.keys() - cur_nodes.keys())
            modified_modules = []
            for p in sorted(cur_nodes.keys() & base_nodes.keys()):
                if cur_nodes[p].get("hash") == base_nodes[p].get("hash"):
                    continue
                symbol_status = symbol_changes(cur_nodes[p], base_nodes[p])
                modified_modules.append(
                    {
                        "path": p,
                        "isTest": cur_nodes[p].get("isTest", False),
                        "doc": _first_doc_line(cur_nodes[p].get("doc", "")),
                        "addedSymbols": _symbols_with_status(symbol_status, "added"),
                        "removedSymbols": _symbols_with_status(symbol_status, "removed"),
                        "modifiedSymbols": _symbols_with_status(symbol_status, "modified"),
                        **_parse_error_field(cur_nodes[p]),
                    }
                )

            def comparable_edges(edges):
                return {
                    key
                    for key, edge in edges.items()
                    if not unparsed(cur_nodes.get(edge["source"]), base_nodes.get(edge["source"]))
                }

            cur_edges = comparable_edges(graph["edges"])
            base_edges = comparable_edges(baseline["edges"])
            code_changes = {
                "available": True,
                "base": ref,
                "baseCommit": revision[:8],
                "addedModules": added_modules,
                "removedModules": removed_modules,
                "modifiedModules": modified_modules,
                "addedEdgeCount": len(cur_edges - base_edges),
                "removedEdgeCount": len(base_edges - cur_edges),
            }

        return {
            "project": str(self.root),
            "moduleCount": len(graph["nodes"]),
            "edgeCount": len(graph["edges"]),
            "freshViewCount": fresh_view_count,
            "staleViews": stale_views,
            "viewErrors": all_view_errors,
            "codeChanges": code_changes,
        }

    def scan(self):
        signature = working_signature(self.root)
        if signature == self.signature and self.current is not None:
            return self.current
        if (
            self.current is None
            and self.current_path.is_file()
            and self.scan_cache_path.is_file()
        ):
            try:
                meta = json.loads(self.scan_cache_path.read_bytes())
                if (
                    isinstance(meta, dict)
                    and meta.get("version") == _SCAN_CACHE_VERSION
                    and meta.get("python") == list(sys.version_info[:2])
                    and meta.get("signature") == signature
                ):
                    cached = json.loads(self.current_path.read_bytes())
                    if (
                        isinstance(cached, dict)
                        and isinstance(cached.get("nodes"), dict)
                        and isinstance(cached.get("edges"), dict)
                        and isinstance(cached.get("errors"), list)
                    ):
                        self.current, self.signature = cached, signature
                        return self.current
            except (OSError, ValueError, TypeError):
                pass
        graph = analyze(self.root)
        write_atomic(self.current_path, encode(graph))
        write_atomic(
            self.scan_cache_path,
            encode(
                {
                    "version": _SCAN_CACHE_VERSION,
                    "python": list(sys.version_info[:2]),
                    "signature": signature,
                }
            ),
        )
        self.current, self.signature = graph, signature
        return self.current

    def _head_watch_stats(self):
        git_dir = None
        for candidate in (self.root, *self.root.parents):
            dot_git = candidate / ".git"
            if dot_git.is_dir():
                git_dir = dot_git
                break
            if dot_git.exists():
                return None
        if git_dir is None:
            return None
        head_path = git_dir / "HEAD"
        paths = [head_path, git_dir / "packed-refs"]
        try:
            head_text = head_path.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            return None
        if head_text.startswith("ref: "):
            ref_rel = head_text[5:].strip()
            ref_path = (git_dir / ref_rel).resolve()
            if not ref_path.is_relative_to(git_dir.resolve()):
                return None
            paths.append(ref_path)
        stats = []
        for p in paths:
            try:
                st = p.stat()
                stats.append((os.fspath(p), st.st_ino, st.st_mtime_ns, st.st_size))
            except OSError:
                stats.append((os.fspath(p), -1, -1, -1))
        return tuple(stats)

    def _resolve_diff_revision(self, ref):
        if ref == "HEAD":
            watch_stats = self._head_watch_stats()
            if (
                watch_stats is not None
                and self._head_rev_cache is not None
                and self._head_rev_cache[0] == watch_stats
            ):
                return self._head_rev_cache[1]
            revision = git(
                self.root,
                "rev-parse",
                "--verify",
                "--end-of-options",
                "HEAD^{commit}",
            )
            if watch_stats is not None:
                self._head_rev_cache = (watch_stats, revision)
            return revision
        return git(
            self.root,
            "rev-parse",
            "--verify",
            "--end-of-options",
            ref + "^{commit}",
        )

    def payload(self):
        graph = self.scan()
        label = ""
        revision_key = ""
        if self.diff:
            ref = self.base or "HEAD"
            if ref.startswith("-"):
                raise ValueError("Expected a Git revision")
            revision = self._resolve_diff_revision(ref)
            if revision:
                if revision != self.base_key:
                    self.baseline = analyze(self.root, revision)
                    self.base_key = revision
                revision_key = revision
                if _HEX_RE.fullmatch(ref) and revision.startswith(ref.lower()):
                    label = revision[:8]
                else:
                    label = f"{ref} · {revision[:8]}"
            elif self.base:
                raise ValueError(f"Unknown Git revision: {ref}")
            elif git(self.root, "rev-parse", "--is-inside-work-tree") == "true":
                self.baseline = {"nodes": {}, "edges": {}, "errors": []}
                self.base_key = None
                revision_key = "pre-commit"
                label = "before first commit"
            else:
                raise ValueError("--diff requires a Git repository")

        prev_non_python_paths = self._non_python_paths
        views_sig = _views_signature(self.root, self.state, prev_non_python_paths)
        history_sig = _stat_signature(self.state / "history" / "index.jsonl") if self.diff else None
        cache_key = (
            self.signature,
            self.diff,
            revision_key,
            self.raw_impacts,
            views_sig,
            history_sig,
        )
        if cache_key == self._payload_cache_key and self._payload_cache is not None:
            return self._payload_cache

        file_hash_cache = {}
        all_view_errors = []
        seq_list, seq_errors = sequences(self.root, self.state, graph, file_hash_cache)
        all_view_errors.extend(seq_errors)
        project_name, project_worktree = project_identity(self.root)
        payload = {
            "projectName": project_name,
            "projectWorktree": project_worktree,
            "current": graph,
            "base": self.baseline,
            "baseLabel": label,
            "diff": self.diff,
            "sequences": seq_list,
        }
        for view_type, folder in _INTERPRETED_VIEW_FOLDERS.items():
            if view_type == "sequence":
                continue
            view_list, errs = interpreted_views(
                self.root, self.state, graph, view_type, file_hash_cache
            )
            payload[folder] = view_list
            all_view_errors.extend(errs)
        payload["viewErrors"] = all_view_errors
        if self.diff:
            payload["moduleDiffs"] = module_diffs(
                self.root, self.base_key, graph, self.baseline
            )
            views_by_mode = {
                mode: payload[folder] for mode, folder in _INTERPRETED_VIEW_FOLDERS.items()
            }
            payload["moduleViews"] = annotate_views(
                ChangeIndex(graph, self.baseline, raw_impacts=self.raw_impacts),
                views_by_mode,
            )
            saved_files = {
                mode: {
                    path.stem: _view_file_hash(path)
                    for path in (self.state / "views" / folder).glob("*.json")
                }
                for mode, folder in _INTERPRETED_VIEW_FOLDERS.items()
            }
            removed_views, history_note = view_history.attach(
                self.root,
                self.state / "history",
                self.base_key,
                self.baseline,
                views_by_mode,
                saved_files,
            )
            payload["removedViews"] = {
                _INTERPRETED_VIEW_FOLDERS[mode]: views for mode, views in removed_views.items()
            }
            payload["historyNote"] = _HISTORY_NOTES[history_note]
            if self.raw_impacts:
                payload["rawImpacts"] = True
            if self.base_key:
                payload["baseCommit"] = self.base_key[:8]
        shown_views = [
            view
            for folder in _INTERPRETED_VIEW_FOLDERS.values()
            for view in (*payload[folder], *payload.get("removedViews", {}).get(folder, ()))
        ]
        payload["icons"] = node_icons.table(self.state / "icons", _icon_names(shown_views))

        self._non_python_paths = _collect_non_python_paths(payload, graph)
        updated_sig = (
            views_sig
            if self._non_python_paths == prev_non_python_paths
            else _views_signature(self.root, self.state, self._non_python_paths)
        )
        self._payload_cache_key = (
            self.signature,
            self.diff,
            revision_key,
            self.raw_impacts,
            updated_sig,
            history_sig,
        )
        self._payload_cache = payload
        return payload

    def view_version(self, view_type, name, version):
        if version != "current":
            return view_history.version(self.state / "history", view_type, name, version)
        folder = _INTERPRETED_VIEW_FOLDERS[view_type]
        fields = ("steps",) if view_type == "sequence" else ("nodes", "relationships")
        graph = self.scan()
        try:
            return load_view(self.root, graph, self.state / "views" / folder / f"{name}.json", folder, fields, {})
        except (OSError, ValueError, TypeError, KeyError):
            return None


def _safe_inline_script(text):
    return text.replace("</script", "<\\/script").replace("</SCRIPT", "<\\/SCRIPT")


def _safe_inline_json(value):
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return (
        raw.replace("</", "<\\/")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def export_html(payload, out_path):
    assets_dir = Path(__file__).resolve().parents[1] / "assets"
    html = (assets_dir / "viewer.html").read_text(encoding="utf-8")
    css = (assets_dir / "viewer.css").read_text(encoding="utf-8")
    elk_js = (assets_dir / "vendor" / "elk.bundled.js").read_text(encoding="utf-8")
    viewer_js = (assets_dir / "viewer.js").read_text(encoding="utf-8")

    html = html.replace(
        '<link rel="stylesheet" href="./viewer.css">',
        f"<style>\n{css}\n</style>",
    )
    html = html.replace(
        '<script src="./vendor/elk.bundled.js"></script>',
        f'<script id="codeviz-payload">\nwindow.__CODEVIZ_STATIC_PAYLOAD__ = {_safe_inline_json(payload)};\n</script>\n<script>\n{_safe_inline_script(elk_js)}\n</script>',
    )
    html = html.replace(
        '<script src="./viewer.js"></script>',
        f"<script>\n{_safe_inline_script(viewer_js)}\n</script>",
    )

    resolved = out_path.expanduser().resolve()
    write_atomic(resolved, html.encode("utf-8"))
    return resolved


def serve(project, no_open, port=0):
    assets_dir = Path(__file__).resolve().parents[1] / "assets"
    static_files = {
        "/": (assets_dir / "viewer.html", "text/html; charset=utf-8", "no-store"),
        "/viewer.css": (assets_dir / "viewer.css", "text/css; charset=utf-8", "no-store"),
        "/viewer.js": (
            assets_dir / "viewer.js",
            "application/javascript; charset=utf-8",
            "no-store",
        ),
        "/vendor/elk.bundled.js": (
            assets_dir / "vendor" / "elk.bundled.js",
            "application/javascript; charset=utf-8",
            "public, max-age=3600",
        ),
    }

    last_state = None
    last_body = b""
    last_body_gzip = b""
    etag = ""
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            nonlocal last_state, last_body, last_body_gzip, etag
            bound_port = self.server.server_port
            host = self.headers.get("Host")
            if host not in {f"127.0.0.1:{bound_port}", f"localhost:{bound_port}"}:
                self.send_error(403)
                return
            path = urlsplit(self.path).path
            response_encoding = None
            vary_accept_encoding = False
            if path in static_files:
                file_path, mime, cache_control = static_files[path]
                try:
                    content = file_path.read_bytes()
                except OSError:
                    self.send_error(404)
                    return
                response_etag = None
            elif path == "/data.json":
                cache_control = "no-store"
                vary_accept_encoding = True
                try:
                    with lock:
                        state = project.payload()
                        if state is not last_state:
                            last_body = encode(state)
                            last_body_gzip = gzip.compress(last_body, compresslevel=4)
                            etag = '"' + hashlib.sha256(last_body).hexdigest() + '"'
                            last_state = state
                        body_plain, body_gz, mime, response_etag = (
                            last_body,
                            last_body_gzip,
                            "application/json; charset=utf-8",
                            etag,
                        )
                    if_none_match = self.headers.get("If-None-Match", "")
                    if if_none_match == response_etag or if_none_match == f"W/{response_etag}":
                        self.send_response(304)
                        self.send_header("ETag", response_etag)
                        self.end_headers()
                        return
                    accept_enc = self.headers.get("Accept-Encoding", "")
                    if "gzip" in accept_enc.lower():
                        content = body_gz
                        response_encoding = "gzip"
                    else:
                        content = body_plain
                except (OSError, TypeError, ValueError) as exc:
                    self.send_error(503, "Local scan unavailable")
                    print(exc, file=sys.stderr, flush=True)
                    return
            elif path == "/symbol.json":
                query = parse_qs(urlsplit(self.path).query)
                module = query.get("path", [""])[0]
                symbol = query.get("symbol", [""])[0]
                def _lookup_symbol_rows(graph_obj):
                    target = graph_obj["nodes"].get(module) if graph_obj is not None else None
                    if target is None or symbol not in target.get("symbols", {}):
                        return None, False, None
                    return (
                        target,
                        True,
                        symbol_source_rows(project.root, graph_obj, module, symbol),
                    )

                try:
                    with lock:
                        node, known, rows = _lookup_symbol_rows(project.current)
                        if rows is None:
                            node, known, rows = _lookup_symbol_rows(project.scan())
                except (OSError, TypeError, ValueError) as exc:
                    self.send_error(503, "Local scan unavailable")
                    print(exc, file=sys.stderr, flush=True)
                    return
                # Only symbols the scan found are served, so a query cannot name another file.
                if not known:
                    self.send_error(404)
                    return
                if rows is None:
                    self.send_error(409, "Source changed after the scan")
                    return
                # The hash names the file content the rows were read from, so the viewer can
                # tell rows of an edited file from the ones it already holds.
                content = encode(
                    {"path": module, "symbol": symbol, "hash": node["hash"], "rows": rows}
                )
                mime, cache_control, response_etag = (
                    "application/json; charset=utf-8",
                    "no-store",
                    None,
                )
            elif path == "/view-compare.json":
                query = parse_qs(urlsplit(self.path).query)
                values = [query.get(key, []) for key in ("type", "name", "a", "b")]
                if any(len(value) != 1 for value in values):
                    self.send_error(400)
                    return
                view_type, name, *versions = (value[0] for value in values)
                if not (
                    view_type in _INTERPRETED_VIEW_FOLDERS
                    and _VIEW_NAME_RE.fullmatch(name)
                    and all(
                        version == "current" or view_history.SHA256_RE.fullmatch(version)
                        for version in versions
                    )
                ):
                    self.send_error(400)
                    return
                try:
                    with lock:
                        before, after = (
                            project.view_version(view_type, name, version) for version in versions
                        )
                except (OSError, TypeError, ValueError) as exc:
                    self.send_error(503, "Local scan unavailable")
                    print(exc, file=sys.stderr, flush=True)
                    return
                if before is None or after is None:
                    self.send_error(404)
                    return
                icons = node_icons.table(project.state / "icons", _icon_names((before, after)))
                content = encode(
                    {
                        "a": before,
                        "b": after,
                        **view_history.compare(view_type, before, after),
                        "icons": icons,
                    }
                )
                mime, cache_control, response_etag = (
                    "application/json; charset=utf-8",
                    "no-store",
                    None,
                )
            else:
                self.send_error(404)
                return

            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", cache_control)
            if vary_accept_encoding:
                self.send_header("Vary", "Accept-Encoding")
            if response_encoding is not None:
                self.send_header("Content-Encoding", response_encoding)
            if response_etag is not None:
                self.send_header("ETag", response_etag)
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            try:
                self.wfile.write(content)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", port), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}/"
        print(url, flush=True)
        if not no_open:
            webbrowser.open(url)
        server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", nargs="?", choices=["init", "inspect", "changes", "icons"])
    parser.add_argument("--project", type=Path, default=Path.cwd())
    parser.add_argument("--diff", action="store_true")
    parser.add_argument("--base", metavar="GIT_REV")
    parser.add_argument(
        "--raw-impacts",
        action="store_true",
        help="Compare indirect impacts and graph edge changes by raw source instead of AST code",
    )
    parser.add_argument(
        "--refresh", choices=["sequence", "context", "dataflow", "domain", "state"]
    )
    parser.add_argument("--input", metavar="CANDIDATE_JSON_OR_DASH")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--export", type=Path, metavar="HTML_FILE")
    parser.add_argument("--path", default="", help="Prefix filter for inspect")
    parser.add_argument("--symbols", action="store_true", help="Include symbols in inspect")
    parser.add_argument("--limit", type=int, default=100, help="Max files in inspect")
    args = parser.parse_args()

    if args.command in {"init", "icons"}:
        if (
            args.diff
            or args.base
            or args.raw_impacts
            or args.refresh
            or args.input
            or args.once
            or args.no_open
            or args.port
            or args.export
            or args.path
            or args.symbols
        ):
            parser.error(f"{args.command} accepts only --project")
    elif args.command == "inspect":
        if (
            args.diff
            or args.base
            or args.raw_impacts
            or args.refresh
            or args.input
            or args.once
            or args.no_open
            or args.port
            or args.export
        ):
            parser.error("inspect accepts only --project, --path, --symbols, --limit")
    elif args.command == "changes":
        if (
            args.diff
            or args.raw_impacts
            or args.refresh
            or args.input
            or args.once
            or args.no_open
            or args.port
            or args.export
            or args.path
            or args.symbols
        ):
            parser.error("changes accepts only --project and --base")
    else:
        if args.path or args.symbols:
            parser.error("--path and --symbols require inspect")
        if args.raw_impacts and not args.diff:
            parser.error("--raw-impacts requires --diff")
        if (
            args.base
            and not args.diff
            or args.input
            and not args.refresh
            or args.diff
            and args.refresh
            or args.export
            and args.refresh
        ):
            parser.error(
                "--base requires --diff; --input requires --refresh; --refresh cannot combine with --diff or --export"
            )

    root = args.project.resolve(strict=True)
    if not root.is_dir():
        parser.error("--project must be a directory")
    project = Project(root, args.diff, args.base, raw_impacts=args.raw_impacts)

    if args.command == "init":
        print(encode(project.initialize()).decode("utf-8"))
    elif args.command == "inspect":
        print(
            encode(
                project.inspect(
                    path_prefix=args.path,
                    include_symbols=args.symbols,
                    limit=max(1, args.limit),
                )
            ).decode("utf-8")
        )
    elif args.command == "changes":
        print(encode(project.changes(base=args.base)).decode("utf-8"))
    elif args.command == "icons":
        print(
            encode(
                {"project": str(root), **node_icons.catalog(project.state / "icons")}
            ).decode("utf-8")
        )
    elif args.refresh:
        graph = project.scan()
        if args.input:
            raw_bytes = (
                sys.stdin.buffer.read()
                if args.input == "-"
                else Path(args.input).read_bytes()
            )
            candidate = json.loads(raw_bytes)
            if args.refresh == "sequence":
                target = store_sequence(root, project.state, graph, candidate)
            else:
                target = store_interpreted_view(
                    root, project.state, graph, candidate, args.refresh
                )
            print(target)
        else:
            print(project.current_path)
            print(
                "Read the relevant source. Supply the candidate with --input <file|-> (hash is auto-filled if omitted)."
            )
    elif args.export:
        payload = project.payload()
        out = export_html(payload, args.export)
        print(out)
    elif args.once:
        payload = project.payload()
        if args.diff:
            print(encode(payload).decode("utf-8"))
        else:
            print(project.current_path)
    else:
        project.payload()
        serve(project, args.no_open, port=args.port)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, TypeError, ValueError) as error:
        sys.exit(str(error))
