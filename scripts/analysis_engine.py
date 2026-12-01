"""Build a conservative, static local-import graph for Python projects.

The module never imports project code.  Revision mode reads Git blobs directly, so
it can analyse a commit without checking it out.
"""

from __future__ import annotations

import ast
import hashlib
import io
import os
import subprocess
import tokenize
from collections import OrderedDict, defaultdict
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Iterator

_IGNORED_DIRECTORY_NAMES = frozenset(
    {
        ".codeviz",
        ".eggs",
        ".git",
        ".hg",
        ".mypy_cache",
        ".nox",
        ".pytest_cache",
        ".ruff_cache",
        ".svn",
        ".tox",
        ".venv",
        ".venvs",
        "__pycache__",
        "build",
        "dist",
        "node_modules",
        "site-packages",
        "venv",
    }
)
_SOURCE_ROOT_NAMES = frozenset({"src", "lib", "app", "backend", "python"})
_PARSE_CACHE: OrderedDict[str, "_ParsedSource"] = OrderedDict()
_PARSE_CACHE_SIZE = 4_096


@dataclass(frozen=True)
class _SourceFile:
    relpath: str
    content: bytes


@dataclass(frozen=True)
class _ParsedSource:
    doc: str
    source_hash: str
    symbols: tuple[tuple[str, str, str, int], ...]
    imports: tuple[tuple[int, int, str | None, tuple[str, ...], bool], ...]


def analyze(root: Path, revision: str | None = None) -> dict[str, object]:
    """Return a static import graph rooted at *root*.

    ``revision`` accepts a Git revision such as ``HEAD`` or a commit SHA.  Imports
    which are dynamic, external, or map to more than one local file are omitted.
    """

    root = root.expanduser()
    errors: list[str] = []
    if root.is_symlink():
        return _result({}, {}, [f"root is a symlink: {root}"])
    if not root.is_dir():
        return _result({}, {}, [f"root is not a directory: {root}"])
    root = root.resolve()

    sources = (
        list(_working_source_files(root, errors))
        if revision is None
        else list(_revision_source_files(root, revision, errors))
    )
    parsed: dict[str, _ParsedSource] = {}
    for source_file in sources:
        try:
            parsed[source_file.relpath] = _parse_source(
                source_file.content,
                source_file.relpath,
            )
        except (SyntaxError, UnicodeError, ValueError) as error:
            errors.append(_format_parse_error(source_file.relpath, error))

    source_roots, paths_by_root, paths_by_name = _module_index(parsed)
    sizes_by_path = {
        source_file.relpath: len(source_file.content) for source_file in sources
    }
    nodes: dict[str, dict[str, object]] = {}
    for relpath in sorted(parsed):
        item = parsed[relpath]
        nodes[relpath] = {
            "doc": item.doc,
            "hash": item.source_hash,
            "sizeBytes": sizes_by_path[relpath],
            "isTest": _is_test_path(relpath),
            "symbols": {
                name: {"doc": doc, "hash": source_hash, "line": line}
                for name, doc, source_hash, line in item.symbols
            },
        }

    first_lines: dict[tuple[str, str], int] = {}
    edge_type_only: dict[tuple[str, str], bool] = {}
    edge_imports: dict[tuple[str, str], set[str]] = defaultdict(set)
    for source, item in parsed.items():
        for level, line, module, aliases, type_only in item.imports:
            targets = _resolve_import_targets(
                source,
                level,
                module,
                aliases,
                parsed,
                source_roots,
                paths_by_root,
                paths_by_name,
            )
            for target, names in targets.items():
                if target != source:
                    key = (source, target)
                    first_lines[key] = min(first_lines.get(key, line), line)
                    edge_type_only[key] = edge_type_only.get(key, True) and type_only
                    edge_imports[key].update(names)

    edges: dict[str, dict[str, object]] = {}
    for (source, target), line in sorted(first_lines.items()):
        key = (source, target)
        edges[f"{source}|{target}"] = {
            "source": source,
            "target": target,
            "line": line,
            "typeOnly": edge_type_only[key],
            "imports": sorted(edge_imports[key]),
        }
    return _result(nodes, edges, errors)


def working_signature(root: Path) -> str:
    """Return a SHA-256 fingerprint of included working-tree path metadata.

    The digest covers every file that working-tree analysis would include, in path
    order, using its relative path, inode, nanosecond mtime, and size.  Callers can
    cache an ``analyze(root)`` result while this value is unchanged.
    """

    root = root.expanduser()
    if root.is_symlink():
        raise ValueError(f"root is a symlink: {root}")
    if not root.is_dir():
        raise ValueError(f"root is not a directory: {root}")
    root = root.resolve()
    digest = hashlib.sha256()
    errors: list[str] = []
    for relpath, path in _working_paths(root, errors):
        try:
            stat = path.stat()
        except OSError as error:
            digest.update(f"{relpath}\0unreadable:{error.errno}\0".encode())
            continue
        digest.update(
            f"{relpath}\0{stat.st_ino}\0{stat.st_mtime_ns}\0{stat.st_size}\0".encode()
        )
    for error in errors:
        digest.update(f"error\0{error}\0".encode())
    return digest.hexdigest()


def _result(
    nodes: dict[str, dict[str, object]],
    edges: dict[str, dict[str, object]],
    errors: list[str],
) -> dict[str, object]:
    return {"nodes": nodes, "edges": edges, "errors": errors}


def _is_test_path(relpath: str) -> bool:
    path = PurePosixPath(relpath)
    if any(part in {"tests", "test"} for part in path.parts[:-1]):
        return True
    name = path.name
    return name == "conftest.py" or name.startswith("test_") or name.endswith("_test.py")


def _working_source_files(root: Path, errors: list[str]) -> Iterator[_SourceFile]:
    for relpath, path in _working_paths(root, errors):
        try:
            yield _SourceFile(relpath, path.read_bytes())
        except OSError as error:
            errors.append(f"{relpath}: cannot read source: {error}")


def _working_paths(root: Path, errors: list[str]) -> Iterator[tuple[str, Path]]:
    ignored = _ignored_untracked_paths(root)
    try:
        for directory, directory_names, file_names in os.walk(root, followlinks=False):
            current = Path(directory)
            directory_names[:] = sorted(
                name
                for name in directory_names
                if not _skip_directory(current / name, root, ignored)
            )
            for file_name in sorted(file_names):
                path = current / file_name
                if path.suffix != ".py" or path.is_symlink():
                    continue
                relpath = path.relative_to(root).as_posix()
                if not _is_ignored_by_git(relpath, ignored):
                    yield relpath, path
    except OSError as error:
        errors.append(f"cannot walk {root}: {error}")


def _skip_directory(path: Path, root: Path, ignored: frozenset[str]) -> bool:
    if path.is_symlink() or path.name in _IGNORED_DIRECTORY_NAMES:
        return True
    return _is_ignored_by_git(path.relative_to(root).as_posix(), ignored)


def _ignored_untracked_paths(root: Path) -> frozenset[str]:
    result = _git(
        root,
        [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
    )
    if result is None or result.returncode != 0:
        return frozenset()
    return frozenset(
        entry.rstrip("/")
        for entry in result.stdout.decode("utf-8", errors="surrogateescape").split("\0")
        if entry
    )


def _is_ignored_by_git(relpath: str, ignored: frozenset[str]) -> bool:
    if not ignored:
        return False
    parts = relpath.split("/")
    prefix = ""
    for part in parts:
        prefix = f"{prefix}/{part}" if prefix else part
        if prefix in ignored:
            return True
    return False


def _revision_source_files(
    root: Path, revision: str, errors: list[str]
) -> Iterator[_SourceFile]:
    top_level = _git(root, ["rev-parse", "--show-toplevel"])
    if top_level is None or top_level.returncode != 0:
        errors.append(
            f"cannot read Git revision {revision!r}: {_git_message(top_level)}"
        )
        return
    repository_root = Path(top_level.stdout.decode().strip()).resolve()
    try:
        prefix = root.relative_to(repository_root).as_posix()
    except ValueError:
        errors.append(f"root is outside its Git repository: {root}")
        return
    tree = _git(repository_root, ["ls-tree", "-r", "-z", revision])
    if tree is None or tree.returncode != 0:
        errors.append(f"cannot read Git revision {revision!r}: {_git_message(tree)}")
        return

    prefix = "" if prefix == "." else f"{prefix}/"
    requests: list[tuple[str, str]] = []
    for record in tree.stdout.split(b"\0"):
        if not record:
            continue
        header, separator, raw_name = record.partition(b"\t")
        fields = header.split()
        if (
            not separator
            or len(fields) != 3
            or fields[1] != b"blob"
            or fields[0] == b"120000"
        ):
            continue
        name = raw_name.decode("utf-8", errors="surrogateescape")
        if prefix:
            if not name.startswith(prefix):
                continue
            relpath = name[len(prefix) :]
        else:
            relpath = name
        if not relpath.endswith(".py") or _ignored_source_path(relpath):
            continue
        requests.append((relpath, f"{revision}:{name}"))
    blobs, blob_errors = _git_blobs(repository_root, requests)
    for relpath, error in blob_errors.items():
        errors.append(f"{relpath}: cannot read Git blob: {error}")
    for relpath, _ in requests:
        content = blobs.get(relpath)
        if content is not None:
            yield _SourceFile(relpath, content)


def _ignored_source_path(relpath: str) -> bool:
    return any(
        part in _IGNORED_DIRECTORY_NAMES for part in PurePosixPath(relpath).parts[:-1]
    )


def _git(root: Path, arguments: list[str]) -> subprocess.CompletedProcess[bytes] | None:
    try:
        return subprocess.run(
            ["git", "-C", os.fspath(root), *arguments],
            check=False,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError:
        return None


def _git_message(result: subprocess.CompletedProcess[bytes] | None) -> str:
    if result is None:
        return "git is unavailable"
    message = result.stderr.decode("utf-8", errors="replace").strip()
    return message or f"git exited with status {result.returncode}"


def _git_blobs(
    root: Path, requests: list[tuple[str, str]]
) -> tuple[dict[str, bytes], dict[str, str]]:
    if not requests:
        return {}, {}
    if any("\n" in spec for _, spec in requests):
        return {}, {
            relpath: "Git object specification contains a newline"
            for relpath, _ in requests
        }
    request_data = b"".join(
        spec.encode("utf-8", errors="surrogateescape") + b"\n" for _, spec in requests
    )
    try:
        result = subprocess.run(
            ["git", "-C", os.fspath(root), "cat-file", "--batch"],
            check=False,
            input=request_data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError:
        return {}, {relpath: "git is unavailable" for relpath, _ in requests}

    blobs: dict[str, bytes] = {}
    errors: dict[str, str] = {}
    offset = 0
    output = result.stdout
    for relpath, _ in requests:
        header_end = output.find(b"\n", offset)
        if header_end < 0:
            errors[relpath] = _git_message(result)
            continue
        header = output[offset:header_end]
        offset = header_end + 1
        fields = header.split()
        if len(fields) != 3 or fields[1] != b"blob" or not fields[2].isdigit():
            errors[relpath] = header.decode("utf-8", errors="replace")
            continue
        size = int(fields[2])
        content_end = offset + size
        if content_end >= len(output) or output[content_end : content_end + 1] != b"\n":
            errors[relpath] = "truncated cat-file output"
            offset = len(output)
            continue
        blobs[relpath] = output[offset:content_end]
        offset = content_end + 1
    if result.returncode != 0:
        message = _git_message(result)
        for relpath, _ in requests:
            if relpath not in blobs:
                errors.setdefault(relpath, message)
    return blobs, errors


def _parse_source(content: bytes, relpath: str) -> _ParsedSource:
    key = hashlib.sha256(content).hexdigest()
    cached = _PARSE_CACHE.get(key)
    if cached is not None:
        _PARSE_CACHE.move_to_end(key)
        return cached
    parsed = _parse_bytes(content, relpath, key)
    _PARSE_CACHE[key] = parsed
    if len(_PARSE_CACHE) > _PARSE_CACHE_SIZE:
        _PARSE_CACHE.popitem(last=False)
    return parsed


def _parse_bytes(content: bytes, relpath: str, digest: str) -> _ParsedSource:
    encoding, _ = tokenize.detect_encoding(io.BytesIO(content).readline)
    source = content.decode(encoding)
    tree = ast.parse(source, filename=relpath)
    collector = _SymbolAndImportCollector(source)
    collector.visit(tree)

    grouped: dict[str, dict[str, object]] = {}
    for qualname, doc, source_bytes, lineno in collector.symbols:
        entry = grouped.get(qualname)
        if entry is None:
            grouped[qualname] = {
                "doc": doc,
                "chunks": [source_bytes],
                "line": lineno,
            }
        else:
            if not entry["doc"] and doc:
                entry["doc"] = doc
            chunks = entry["chunks"]
            assert isinstance(chunks, list)
            chunks.append(source_bytes)

    symbols = tuple(
        (
            qualname,
            str(entry["doc"]),
            hashlib.sha256(b"\n".join(entry["chunks"])).hexdigest(),  # type: ignore[arg-type]
            int(entry["line"]),  # type: ignore[arg-type]
        )
        for qualname, entry in grouped.items()
    )

    return _ParsedSource(
        doc=ast.get_docstring(tree, clean=True) or "",
        source_hash=digest,
        symbols=symbols,
        imports=tuple(collector.imports),
    )


def _is_type_checking_test(expr: ast.expr) -> bool:
    if isinstance(expr, ast.Name):
        return expr.id == "TYPE_CHECKING"
    if isinstance(expr, ast.Attribute):
        return expr.attr == "TYPE_CHECKING"
    if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.And):
        return any(_is_type_checking_test(value) for value in expr.values)
    return False


class _SymbolAndImportCollector(ast.NodeVisitor):
    def __init__(self, source: str) -> None:
        self._line_bytes = tuple(
            line.encode("utf-8") for line in source.splitlines(keepends=True)
        )
        self._scope: list[str] = []
        self._in_type_checking = False
        self.symbols: list[tuple[str, str, bytes, int]] = []
        self.imports: list[tuple[int, int, str | None, tuple[str, ...], bool]] = []

    def visit_If(self, node: ast.If) -> None:
        self.visit(node.test)
        previous = self._in_type_checking
        if _is_type_checking_test(node.test):
            self._in_type_checking = True
        for statement in node.body:
            self.visit(statement)
        self._in_type_checking = previous
        for statement in node.orelse:
            self.visit(statement)

    def visit_Import(self, node: ast.Import) -> None:
        self.imports.append(
            (
                0,
                node.lineno,
                None,
                tuple(item.name for item in node.names),
                self._in_type_checking,
            )
        )

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        self.imports.append(
            (
                node.level,
                node.lineno,
                node.module,
                tuple(item.name for item in node.names),
                self._in_type_checking,
            )
        )

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self._visit_symbol(node, node.name)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._visit_symbol(node, node.name)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._visit_symbol(node, node.name)

    def _visit_symbol(
        self, node: ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef, name: str
    ) -> None:
        qualname = ".".join([*self._scope, name])
        self.symbols.append(
            (
                qualname,
                ast.get_docstring(node, clean=True) or "",
                self._symbol_source(node),
                node.lineno,
            )
        )
        self._scope.append(name)
        self.generic_visit(node)
        self._scope.pop()

    def _symbol_source(
        self, node: ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef
    ) -> bytes:
        start_line = node.lineno
        start_column = node.col_offset
        if node.decorator_list:
            start_line = min(decorator.lineno for decorator in node.decorator_list)
            start_column = 0
        end_line = node.end_lineno or node.lineno
        end_column = node.end_col_offset
        if start_line == end_line:
            return self._line_bytes[start_line - 1][start_column:end_column]
        source: list[bytes] = []
        for line_number in range(start_line, end_line + 1):
            line = self._line_bytes[line_number - 1]
            if line_number == start_line:
                line = line[start_column:]
            elif line_number == end_line and end_column is not None:
                line = line[:end_column]
            source.append(line)
        return b"".join(source)


def _discover_source_roots(parsed: dict[str, _ParsedSource]) -> tuple[str, ...]:
    roots = {""}
    for relpath in parsed:
        parts = PurePosixPath(relpath).parts
        for index, part in enumerate(parts[:-1]):
            if part in _SOURCE_ROOT_NAMES:
                candidate = PurePosixPath(*parts[: index + 1]).as_posix()
                if f"{candidate}/__init__.py" not in parsed:
                    roots.add(candidate)
        if parts[-1] == "__init__.py" and len(parts) >= 2:
            parent_parts = parts[:-2]
            parent_init = (
                f"{PurePosixPath(*parent_parts).as_posix()}/__init__.py"
                if parent_parts
                else "__init__.py"
            )
            if parent_init not in parsed:
                roots.add(PurePosixPath(*parent_parts).as_posix() if parent_parts else "")
    return tuple(sorted(roots, key=lambda r: (-len(r), r)))


def _module_index(
    parsed: dict[str, _ParsedSource],
) -> tuple[
    tuple[str, ...],
    dict[str, dict[str, tuple[str, ...]]],
    dict[str, tuple[str, ...]],
]:
    source_roots = _discover_source_roots(parsed)
    by_root: dict[str, dict[str, list[str]]] = {root: defaultdict(list) for root in source_roots}
    global_by_name: dict[str, set[str]] = defaultdict(set)
    for relpath in parsed:
        for source_root in source_roots:
            name = _module_name(relpath, source_root)
            if name is not None:
                by_root[source_root][name].append(relpath)
                global_by_name[name].add(relpath)
    paths_by_root = {
        source_root: {
            name: tuple(sorted(set(paths))) for name, paths in mapping.items()
        }
        for source_root, mapping in by_root.items()
    }
    paths_by_name = {
        name: tuple(sorted(paths)) for name, paths in global_by_name.items()
    }
    return source_roots, paths_by_root, paths_by_name


def _module_name(relpath: str, source_root: str) -> str | None:
    path = PurePosixPath(relpath)
    if source_root:
        try:
            path = path.relative_to(PurePosixPath(source_root))
        except ValueError:
            return None
    parts = list(path.with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    if not parts or not all(part.isidentifier() for part in parts):
        return None
    return ".".join(parts)


def _lookup_posix_module(parts: list[str], parsed: dict[str, _ParsedSource]) -> set[str]:
    if not parts:
        return set()
    stem = "/".join(parts)
    file_path = f"{stem}.py"
    if file_path in parsed:
        return {file_path}
    init_path = f"{stem}/__init__.py"
    if init_path in parsed:
        return {init_path}
    return set()


def _enclosing_roots(source: str, source_roots: tuple[str, ...]) -> list[str]:
    enclosing: list[str] = []
    for root in source_roots:
        if root == "":
            continue
        if source.startswith(f"{root}/"):
            enclosing.append(root)
    enclosing.append("")
    return enclosing


def _resolve_absolute_module(
    module: str,
    enclosing_roots: list[str],
    paths_by_root: dict[str, dict[str, tuple[str, ...]]],
    paths_by_name: dict[str, tuple[str, ...]],
) -> set[str]:
    for root in enclosing_roots:
        paths = paths_by_root.get(root, {}).get(module, ())
        if len(paths) == 1:
            return {paths[0]}
        if len(paths) > 1:
            return set()
    return _unique_module_paths(module, paths_by_name)


def _resolve_import_targets(
    source: str,
    level: int,
    module: str | None,
    aliases: tuple[str, ...],
    parsed: dict[str, _ParsedSource],
    source_roots: tuple[str, ...],
    paths_by_root: dict[str, dict[str, tuple[str, ...]]],
    paths_by_name: dict[str, tuple[str, ...]],
) -> dict[str, set[str]]:
    resolved: dict[str, set[str]] = {}
    if level > 0:
        base_parts = list(PurePosixPath(source).parts[:-1])
        climb = level - 1
        if climb > len(base_parts):
            return resolved
        target_parts = base_parts[: len(base_parts) - climb]
        if module:
            target_parts.extend(module.split("."))
        base_targets = _lookup_posix_module(target_parts, parsed)
        for target in base_targets:
            resolved.setdefault(target, set())
        for alias in aliases:
            if alias == "*":
                for target in base_targets:
                    resolved[target].add("*")
            else:
                sub_targets = _lookup_posix_module([*target_parts, alias], parsed)
                if sub_targets:
                    for sub_target in sub_targets:
                        resolved.setdefault(sub_target, set())
                else:
                    for target in base_targets:
                        resolved[target].add(alias)
        return resolved

    enclosing = _enclosing_roots(source, source_roots)
    if module is None:
        for alias in aliases:
            for target in _resolve_absolute_module(
                alias, enclosing, paths_by_root, paths_by_name
            ):
                resolved.setdefault(target, set())
        return resolved

    base_targets = _resolve_absolute_module(
        module, enclosing, paths_by_root, paths_by_name
    )
    for target in base_targets:
        resolved.setdefault(target, set())
    for alias in aliases:
        if alias == "*":
            for target in base_targets:
                resolved[target].add("*")
        else:
            sub_targets = _resolve_absolute_module(
                f"{module}.{alias}", enclosing, paths_by_root, paths_by_name
            )
            if sub_targets:
                for sub_target in sub_targets:
                    resolved.setdefault(sub_target, set())
            else:
                for target in base_targets:
                    resolved[target].add(alias)
    return resolved


def _unique_module_paths(
    module: str, paths_by_name: dict[str, tuple[str, ...]]
) -> set[str]:
    paths = paths_by_name.get(module, ())
    return {paths[0]} if len(paths) == 1 else set()


def _format_parse_error(relpath: str, error: Exception) -> str:
    if isinstance(error, SyntaxError):
        location = f":{error.lineno}" if error.lineno is not None else ""
        return f"{relpath}{location}: {error.msg}"
    return f"{relpath}: cannot parse source: {error}"
