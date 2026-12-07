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
from typing import Iterable, Iterator, NamedTuple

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
_PROPERTY_DECORATOR_NAMES = frozenset({"property", "cached_property"})
_PROPERTY_DECORATOR_ATTRS = frozenset({"setter", "getter", "deleter", "cached_property"})
_PARSE_CACHE: OrderedDict[str, "_ParsedSource"] = OrderedDict()
_PARSE_CACHE_SIZE = 4_096
_FILE_STAT_CACHE: OrderedDict[tuple[str, int, int, int], tuple[int, "_ParsedSource"]] = OrderedDict()
_FILE_STAT_CACHE_SIZE = 8_192
_IGNORED_CACHE: OrderedDict[str, tuple[tuple[tuple[str, int, int, int], ...], frozenset[str]]] = OrderedDict()
_IGNORED_CACHE_SIZE = 128


@dataclass(frozen=True)
class _SourceFile:
    relpath: str
    content: bytes


@dataclass(frozen=True)
class _ParsedSource:
    doc: str
    source_hash: str
    code_hash: str
    symbols: tuple[tuple[str, str, str, str, str, int], ...]
    constants: tuple[tuple[str, str], ...]
    constant_code_hashes: tuple[tuple[str, str], ...]
    imports: tuple[tuple[int, int, str | None, tuple[tuple[str, str | None], ...], bool], ...]
    parse_error: str = ""


class _Binding(NamedTuple):
    target: str
    name: str = ""
    module_alias: str = ""


@dataclass(frozen=True)
class _Use:
    source: str
    target: str
    line: int
    type_only: bool
    name: str
    imports_module: bool
    through: tuple[str, ...] = ()


def analyze(root: Path, revision: str | None = None) -> dict[str, object]:
    """Return a static import graph rooted at *root*.

    ``revision`` accepts a Git revision such as ``HEAD`` or a commit SHA.  Dynamic, external,
    and ambiguous imports are omitted, and a name a package re-exports points at its defining
    module.  A file that does not parse keeps a node with ``parseError`` but no edges out.
    """

    root = root.expanduser()
    errors: list[str] = []
    if root.is_symlink():
        return _result({}, {}, [f"root is a symlink: {root}"])
    if not root.is_dir():
        return _result({}, {}, [f"root is not a directory: {root}"])
    root = root.resolve()

    parsed: dict[str, _ParsedSource] = {}
    sizes_by_path: dict[str, int] = {}
    if revision is None:
        for relpath, path, stat_res in _working_entries(root, errors):
            try:
                if stat_res is None:
                    stat_res = path.stat()
                stat_key = (os.fspath(path), stat_res.st_ino, stat_res.st_mtime_ns, stat_res.st_size)
                cached = _FILE_STAT_CACHE.get(stat_key)
                if cached is not None:
                    _FILE_STAT_CACHE.move_to_end(stat_key)
                    sizes_by_path[relpath], parsed[relpath] = cached
                    continue
                content = path.read_bytes()
            except OSError as error:
                errors.append(f"{relpath}: cannot read source: {error}")
                continue
            item = _parse_or_unparsed(content, relpath, errors)
            size = len(content)
            parsed[relpath] = item
            sizes_by_path[relpath] = size
            if not item.parse_error:
                _FILE_STAT_CACHE[stat_key] = (size, item)
                if len(_FILE_STAT_CACHE) > _FILE_STAT_CACHE_SIZE:
                    _FILE_STAT_CACHE.popitem(last=False)
    else:
        sources = list(_revision_source_files(root, revision, errors))
        for source_file in sources:
            parsed[source_file.relpath] = _parse_or_unparsed(
                source_file.content, source_file.relpath, errors
            )
            sizes_by_path[source_file.relpath] = len(source_file.content)

    source_roots, paths_by_root, paths_by_name = _module_index(parsed)
    nodes: dict[str, dict[str, object]] = {}
    for relpath in sorted(parsed):
        item = parsed[relpath]
        node_dict: dict[str, object] = {
            "doc": item.doc,
            "hash": item.source_hash,
            "sizeBytes": sizes_by_path[relpath],
            "isTest": _is_test_path(relpath),
            "symbols": {
                name: {
                    "kind": kind,
                    "doc": doc,
                    "hash": source_hash,
                    "codeHash": code_hash,
                    "line": line,
                }
                for name, kind, doc, source_hash, code_hash, line in item.symbols
            },
            "constants": dict(item.constants),
            "constantCodeHashes": dict(item.constant_code_hashes),
        }
        if item.code_hash:
            node_dict["codeHash"] = item.code_hash
        if item.parse_error:
            node_dict["parseError"] = item.parse_error
        nodes[relpath] = node_dict

    uses: list[_Use] = []
    reexports = _PackageReexports(parsed)
    for source, item in parsed.items():
        for level, line, module, aliases, type_only in item.imports:
            bindings = _resolve_import_targets(
                source,
                level,
                module,
                tuple(name for name, _ in aliases),
                parsed,
                source_roots,
                paths_by_root,
                paths_by_name,
            )
            unrenamed = {name for name, asname in aliases if asname in (None, name)}
            for binding in bindings:
                if binding.target == source:
                    continue
                uses.append(
                    _Use(source, binding.target, line, type_only, binding.name, bool(binding.module_alias))
                )
                if _is_init(source) and (level > 0 or module is not None):
                    reexports.record(source, binding, unrenamed)

    grouped: dict[tuple[str, str], list[_Use]] = defaultdict(list)
    for use in uses:
        for resolved in reexports.attribute(use):
            grouped[(resolved.source, resolved.target)].append(resolved)

    edges: dict[str, dict[str, object]] = {}
    for (source, target), group in sorted(grouped.items()):
        edge: dict[str, object] = {
            "source": source,
            "target": target,
            "line": min(use.line for use in group),
            "typeOnly": all(use.type_only for use in group),
            "imports": sorted({use.name for use in group if use.name}),
        }
        chains = _reexport_chains(group)
        if chains:
            edge["reexports"] = chains
        edges[f"{source}|{target}"] = edge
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
    for relpath, path, stat in _working_entries(root, errors):
        try:
            if stat is None:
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


def symbol_lines(content: bytes, relpath: str) -> dict[str, list[tuple[int, str]]]:
    """Return the numbered source lines of every symbol in *content*.

    Keys are the qualified names ``analyze()`` reports.  Each value holds whole file
    lines, with indentation kept and line terminators removed, from the symbol's
    first decorator to its last line, as ``(line_number, text)`` pairs.  Chunks that
    share a qualname, such as a property getter and its setter, are concatenated in
    source order.  Parse failures raise ``SyntaxError``, ``UnicodeError`` or
    ``ValueError``.
    """

    source, _, collector = _visit_source(content, relpath)
    lines = _split_lines(source)
    result: dict[str, list[tuple[int, str]]] = {}
    for qualname, start_line, end_line in collector.spans:
        result.setdefault(qualname, []).extend(
            (number, lines[number - 1]) for number in range(start_line, end_line + 1)
        )
    return result


def file_lines(content: bytes, relpath: str) -> list[tuple[int, str]]:
    """Return every line of *content* as ``(line_number, text)`` pairs.

    Lines split on ``\\n``, ``\\r\\n`` and ``\\r`` only, matching ``ast`` line numbers,
    and a final line terminator adds no empty line.  The source is decoded but not
    parsed; decoding failures raise ``SyntaxError`` or ``UnicodeError``.
    """

    return list(enumerate(_split_lines(_decode_source(content)), 1))


def read_sources(
    root: Path, revision: str | None, relpaths: Iterable[str]
) -> dict[str, bytes]:
    """Return the raw bytes of the project-relative *relpaths*.

    ``revision=None`` reads the working tree.  Otherwise the Git blobs at that
    revision are read without checking anything out.  A path that cannot be read, or
    every path when the repository cannot be located, is left out of the result.
    """

    paths = list(relpaths)
    if not paths:
        return {}
    root = root.expanduser().resolve()
    if revision is None:
        sources: dict[str, bytes] = {}
        for relpath in paths:
            try:
                sources[relpath] = (root / relpath).read_bytes()
            except OSError:
                continue
        return sources
    location = _repository_location(root, revision, [])
    if location is None:
        return {}
    repository_root, prefix = location
    blobs, _ = _git_blobs(
        repository_root,
        [(relpath, f"{revision}:{prefix}{relpath}") for relpath in paths],
    )
    return blobs


def _result(
    nodes: dict[str, dict[str, object]],
    edges: dict[str, dict[str, object]],
    errors: list[str],
) -> dict[str, object]:
    return {"nodes": nodes, "edges": edges, "errors": errors}


def _is_test_path(relpath: str) -> bool:
    parts = relpath.split("/")
    if any(part in {"tests", "test"} for part in parts[:-1]):
        return True
    name = parts[-1]
    return name == "conftest.py" or name.startswith("test_") or name.endswith("_test.py")


def _working_source_files(root: Path, errors: list[str]) -> Iterator[_SourceFile]:
    for relpath, path in _working_paths(root, errors):
        try:
            yield _SourceFile(relpath, path.read_bytes())
        except OSError as error:
            errors.append(f"{relpath}: cannot read source: {error}")


def _stat_tuple(path: Path) -> tuple[str, int, int, int]:
    try:
        st = path.stat()
        return (os.fspath(path), st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return (os.fspath(path), -1, -1, -1)


def _find_git_repo_root(root: Path) -> Path | None:
    for candidate in (root, *root.parents):
        dot_git = candidate / ".git"
        if dot_git.is_dir():
            return candidate
        if dot_git.exists():
            return None
    return None


def _ignore_watch_stats(root: Path, watched_paths: Iterable[Path]) -> tuple[tuple[str, int, int, int], ...] | None:
    repo_root = _find_git_repo_root(root)
    if repo_root is None:
        if (root / ".git").exists():
            return None
        # Non-git directory: still watch root/.git appearance and walked dirs so git init invalidates.
        paths: list[Path] = [root / ".git", *watched_paths]
    else:
        git_dir = repo_root / ".git"
        paths = [
            git_dir / "index",
            git_dir / "info" / "exclude",
            git_dir / "HEAD",
        ]
        rel_parts = root.relative_to(repo_root).parts
        cur = repo_root
        paths.append(cur / ".gitignore")
        for part in rel_parts:
            cur = cur / part
            paths.append(cur / ".gitignore")
        paths.extend(watched_paths)
    seen: set[str] = set()
    stats: list[tuple[str, int, int, int]] = []
    for p in paths:
        key = os.fspath(p)
        if key in seen:
            continue
        seen.add(key)
        stats.append(_stat_tuple(p))
    return tuple(stats)


def _watch_stats_unchanged(stats: tuple[tuple[str, int, int, int], ...]) -> bool:
    for path_str, ino, mtime_ns, size in stats:
        try:
            st = os.stat(path_str)
            if (st.st_ino, st.st_mtime_ns, st.st_size) != (ino, mtime_ns, size):
                return False
        except OSError:
            if (ino, mtime_ns, size) != (-1, -1, -1):
                return False
    return True


def _working_paths(root: Path, errors: list[str]) -> Iterator[tuple[str, Path]]:
    for relpath, path, _ in _working_entries(root, errors):
        yield relpath, path


def _working_entries(
    root: Path, errors: list[str]
) -> Iterator[tuple[str, Path, os.stat_result | None]]:
    root_key = os.fspath(root)
    cached_entry = _IGNORED_CACHE.get(root_key)
    cache_hit = False
    if cached_entry is not None:
        watch_stats, cached_ignored = cached_entry
        if _watch_stats_unchanged(watch_stats):
            _IGNORED_CACHE.move_to_end(root_key)
            ignored = cached_ignored
            cache_hit = True
        else:
            ignored = _ignored_untracked_paths(root)
    else:
        ignored = _ignored_untracked_paths(root)

    watched_paths: list[Path] = []
    try:
        entries_to_yield: list[tuple[str, Path, os.stat_result | None]] = []

        def walk_dir(current: Path, rel_prefix: str) -> None:
            if not cache_hit:
                watched_paths.append(current)
            with os.scandir(current) as it:
                scanned = sorted(it, key=lambda e: e.name)
            subdirs: list[tuple[str, Path]] = []
            for entry in scanned:
                name = entry.name
                if name == ".gitignore" and not cache_hit:
                    watched_paths.append(Path(entry.path))
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    if name in _IGNORED_DIRECTORY_NAMES:
                        continue
                    rel_dir = f"{rel_prefix}{name}"
                    if _is_ignored_by_git(rel_dir, ignored):
                        continue
                    subdirs.append((f"{rel_dir}/", Path(entry.path)))
                elif name.endswith(".py") and entry.is_file(follow_symlinks=False):
                    rel_file = f"{rel_prefix}{name}"
                    if not _is_ignored_by_git(rel_file, ignored):
                        try:
                            stat_res = entry.stat(follow_symlinks=False)
                        except OSError:
                            stat_res = None
                        entries_to_yield.append((rel_file, Path(entry.path), stat_res))
            for sub_prefix, sub_path in subdirs:
                walk_dir(sub_path, sub_prefix)

        walk_dir(root, "")
        if not cache_hit:
            new_stats = _ignore_watch_stats(root, watched_paths)
            if new_stats is not None:
                _IGNORED_CACHE[root_key] = (new_stats, ignored)
                _IGNORED_CACHE.move_to_end(root_key)
                if len(_IGNORED_CACHE) > _IGNORED_CACHE_SIZE:
                    _IGNORED_CACHE.popitem(last=False)
        for item in entries_to_yield:
            yield item
    except OSError as error:
        errors.append(f"cannot walk {root}: {error}")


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


def _repository_location(
    root: Path, revision: str, errors: list[str]
) -> tuple[Path, str] | None:
    """Return the Git repository root and *root*'s blob-name prefix inside it.

    The prefix is empty when *root* is the repository root, otherwise it ends in
    ``/`` so it can be put in front of a project-relative path to name a blob.
    """

    top_level = _git(root, ["rev-parse", "--show-toplevel"])
    if top_level is None or top_level.returncode != 0:
        errors.append(
            f"cannot read Git revision {revision!r}: {_git_message(top_level)}"
        )
        return None
    repository_root = Path(top_level.stdout.decode().strip()).resolve()
    try:
        prefix = root.relative_to(repository_root).as_posix()
    except ValueError:
        errors.append(f"root is outside its Git repository: {root}")
        return None
    return repository_root, "" if prefix == "." else f"{prefix}/"


def _revision_source_files(
    root: Path, revision: str, errors: list[str]
) -> Iterator[_SourceFile]:
    location = _repository_location(root, revision, errors)
    if location is None:
        return
    repository_root, prefix = location
    tree = _git(repository_root, ["ls-tree", "-r", "-z", revision])
    if tree is None or tree.returncode != 0:
        errors.append(f"cannot read Git revision {revision!r}: {_git_message(tree)}")
        return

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


def _parse_or_unparsed(content: bytes, relpath: str, errors: list[str]) -> _ParsedSource:
    try:
        return _parse_source(content, relpath)
    except (SyntaxError, UnicodeError, ValueError) as error:
        message = _format_parse_error(relpath, error)
        errors.append(message)
        return _ParsedSource("", hashlib.sha256(content).hexdigest(), "", (), (), (), (), message)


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


def _decode_source(content: bytes) -> str:
    encoding, _ = tokenize.detect_encoding(io.BytesIO(content).readline)
    return content.decode(encoding)


def _split_lines(source: str) -> list[str]:
    # ``ast`` numbers lines by \n, \r\n and \r only; ``str.splitlines`` would also
    # split on form feeds and Unicode separators and shift every later line number.
    lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


def _visit_source(
    content: bytes, relpath: str
) -> tuple[str, ast.Module, "_SymbolAndImportCollector"]:
    source = _decode_source(content)
    tree = ast.parse(source, filename=relpath)
    collector = _SymbolAndImportCollector(source)
    collector.visit(tree)
    return source, tree, collector


_DOCSTRING_OWNERS = (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)


def _is_docstring_stmt(stmt: ast.stmt) -> bool:
    return (
        isinstance(stmt, ast.Expr)
        and isinstance(stmt.value, ast.Constant)
        and isinstance(stmt.value.value, str)
    )


def _strip_docstrings(node: ast.AST) -> None:
    if isinstance(node, _DOCSTRING_OWNERS) and node.body and _is_docstring_stmt(node.body[0]):
        del node.body[0]
        if not isinstance(node, ast.Module) and not node.body:
            node.body.append(ast.Pass())
    for child in ast.iter_child_nodes(node):
        _strip_docstrings(child)


def _ast_code_bytes(node: ast.AST) -> bytes:
    return ast.dump(node, include_attributes=False).encode("utf-8")


def _parse_bytes(content: bytes, relpath: str, digest: str) -> _ParsedSource:
    _, tree, collector = _visit_source(content, relpath)
    module_doc = ast.get_docstring(tree, clean=True) or ""
    _strip_docstrings(tree)
    module_code_hash = hashlib.sha256(_ast_code_bytes(tree)).hexdigest()

    grouped: dict[str, dict[str, object]] = {}
    for qualname, kind, doc, source_bytes, symbol_node, lineno in collector.symbols:
        entry = grouped.get(qualname)
        if entry is None:
            grouped[qualname] = {
                "kind": kind,
                "doc": doc,
                "chunks": [source_bytes],
                "nodes": [symbol_node],
                "line": lineno,
            }
        else:
            if not entry["doc"] and doc:
                entry["doc"] = doc
            chunks = entry["chunks"]
            assert isinstance(chunks, list)
            chunks.append(source_bytes)
            nodes = entry["nodes"]
            assert isinstance(nodes, list)
            nodes.append(symbol_node)

    symbols = tuple(
        (
            qualname,
            str(entry["kind"]),
            str(entry["doc"]),
            hashlib.sha256(b"\n".join(entry["chunks"])).hexdigest(),  # type: ignore[arg-type]
            hashlib.sha256(
                b"\n".join(_ast_code_bytes(n) for n in entry["nodes"])  # type: ignore[attr-defined]
            ).hexdigest(),
            int(entry["line"]),  # type: ignore[arg-type]
        )
        for qualname, entry in grouped.items()
    )

    return _ParsedSource(
        doc=module_doc,
        source_hash=digest,
        code_hash=module_code_hash,
        symbols=symbols,
        constants=tuple(
            (name, hashlib.sha256(b"\n".join(chunks)).hexdigest())
            for name, chunks in collector.constants.items()
        ),
        constant_code_hashes=tuple(
            (
                name,
                hashlib.sha256(b"\n".join(_ast_code_bytes(n) for n in nodes)).hexdigest(),
            )
            for name, nodes in collector.constant_nodes.items()
        ),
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


def _symbol_kind(
    node: ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef, in_class: bool
) -> str:
    """Return ``class``, ``property``, ``function`` or ``method``, the last two
    prefixed with ``async `` for coroutines.  A def nested in a function is a
    ``function``; only a def directly inside a class body is a method or property."""

    if isinstance(node, ast.ClassDef):
        return "class"
    if in_class and any(_is_property_decorator(item) for item in node.decorator_list):
        return "property"
    kind = "method" if in_class else "function"
    return f"async {kind}" if isinstance(node, ast.AsyncFunctionDef) else kind


def _is_property_decorator(decorator: ast.expr) -> bool:
    if isinstance(decorator, ast.Name):
        return decorator.id in _PROPERTY_DECORATOR_NAMES
    return isinstance(decorator, ast.Attribute) and decorator.attr in _PROPERTY_DECORATOR_ATTRS


def _alias_pairs(node: ast.Import | ast.ImportFrom) -> tuple[tuple[str, str | None], ...]:
    return tuple((item.name, item.asname) for item in node.names)


_TRY_NODES = (ast.Try, ast.TryStar) if hasattr(ast, "TryStar") else (ast.Try,)
_MATCH_NODE = getattr(ast, "Match", None)
_TYPE_ALIAS_NODE = getattr(ast, "TypeAlias", None)
_ASSIGNMENT_NODES = frozenset(
    node for node in (ast.Assign, ast.AnnAssign, ast.AugAssign, _TYPE_ALIAS_NODE) if node is not None
)


def _bound_names(target: ast.expr) -> list[str]:
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, (ast.Tuple, ast.List)):
        return [name for item in target.elts for name in _bound_names(item)]
    if isinstance(target, ast.Starred):
        return _bound_names(target.value)
    return []


class _SymbolAndImportCollector:
    def __init__(self, source: str) -> None:
        self._line_bytes = tuple(
            line.encode("utf-8") for line in source.splitlines(keepends=True)
        )
        self._scope: list[str] = []
        # Parallel to ``_scope``: whether each enclosing symbol is a class.  Only the
        # innermost entry decides whether a def is a method.
        self._scope_is_class: list[bool] = []
        self._in_type_checking = False
        self.symbols: list[
            tuple[str, str, str, bytes, ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef, int]
        ] = []
        self.constants: dict[str, list[bytes]] = {}
        self.constant_nodes: dict[str, list[ast.stmt]] = {}
        self.spans: list[tuple[str, int, int]] = []
        self.imports: list[tuple[int, int, str | None, tuple[tuple[str, str | None], ...], bool]] = []

    def visit(self, tree: ast.Module) -> None:
        self._visit_body(tree.body)

    def _visit_body(self, statements: list[ast.stmt]) -> None:
        for node in statements:
            node_type = type(node)
            if node_type is ast.FunctionDef or node_type is ast.AsyncFunctionDef or node_type is ast.ClassDef:
                self._visit_symbol(node, node.name)
            elif node_type is ast.Import:
                self.imports.append(
                    (0, node.lineno, None, _alias_pairs(node), self._in_type_checking)
                )
            elif node_type is ast.ImportFrom:
                self.imports.append(
                    (node.level, node.lineno, node.module, _alias_pairs(node), self._in_type_checking)
                )
            elif node_type in _ASSIGNMENT_NODES and not self._scope:
                self._visit_assignment(node)
            elif node_type is ast.If:
                previous = self._in_type_checking
                if _is_type_checking_test(node.test):
                    self._in_type_checking = True
                self._visit_body(node.body)
                self._in_type_checking = previous
                if node.orelse:
                    self._visit_body(node.orelse)
            elif node_type is ast.With or node_type is ast.AsyncWith:
                self._visit_body(node.body)
            elif node_type is ast.For or node_type is ast.AsyncFor or node_type is ast.While:
                self._visit_body(node.body)
                if node.orelse:
                    self._visit_body(node.orelse)
            elif isinstance(node, _TRY_NODES):
                self._visit_body(node.body)
                for handler in node.handlers:
                    self._visit_body(handler.body)
                if node.orelse:
                    self._visit_body(node.orelse)
                if node.finalbody:
                    self._visit_body(node.finalbody)
            elif _MATCH_NODE is not None and node_type is _MATCH_NODE:
                for case in node.cases:
                    self._visit_body(case.body)

    def _visit_symbol(
        self, node: ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef, name: str
    ) -> None:
        qualname = ".".join([*self._scope, name])
        self.symbols.append(
            (
                qualname,
                _symbol_kind(node, bool(self._scope_is_class and self._scope_is_class[-1])),
                ast.get_docstring(node, clean=True) or "",
                self._span_source(*self._symbol_span(node)),
                node,
                node.lineno,
            )
        )
        start_line, _, end_line, _ = self._symbol_span(node)
        self.spans.append((qualname, start_line, end_line))
        self._scope.append(name)
        self._scope_is_class.append(isinstance(node, ast.ClassDef))
        self._visit_body(node.body)
        self._scope_is_class.pop()
        self._scope.pop()

    def _visit_assignment(self, node: ast.stmt) -> None:
        if isinstance(node, ast.Assign):
            names = [name for target in node.targets for name in _bound_names(target)]
        elif isinstance(node, ast.AugAssign):
            names = [name for name in _bound_names(node.target) if name in self.constants]
        elif isinstance(node, ast.AnnAssign):
            names = _bound_names(node.target)
        else:
            names = [node.name.id]
        source = self._span_source(
            node.lineno, node.col_offset, node.end_lineno or node.lineno, node.end_col_offset
        )
        for name in names:
            self.constants.setdefault(name, []).append(source)
            self.constant_nodes.setdefault(name, []).append(node)

    @staticmethod
    def _symbol_span(
        node: ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef,
    ) -> tuple[int, int, int, int | None]:
        """Return ``(start_line, start_column, end_line, end_column)`` of a symbol.

        Decorators belong to the symbol, so a decorated symbol starts at its first
        decorator line, column 0.  Both the symbol hash and the displayed source
        lines are derived from this span.
        """

        start_line = node.lineno
        start_column = node.col_offset
        if node.decorator_list:
            start_line = min(decorator.lineno for decorator in node.decorator_list)
            start_column = 0
        return (
            start_line,
            start_column,
            node.end_lineno or node.lineno,
            node.end_col_offset,
        )

    def _span_source(
        self, start_line: int, start_column: int, end_line: int, end_column: int | None
    ) -> bytes:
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
    if source_root:
        prefix = f"{source_root}/"
        if not relpath.startswith(prefix):
            return None
        rel = relpath[len(prefix) :]
    else:
        rel = relpath
    if rel.endswith(".py"):
        rel = rel[:-3]
    else:
        slash = rel.rfind("/")
        dot = rel.rfind(".")
        if dot > slash:
            rel = rel[:dot]
    parts = rel.split("/")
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
) -> list[_Binding]:
    bindings: list[_Binding] = []
    if level > 0:
        base_parts = list(PurePosixPath(source).parts[:-1])
        climb = level - 1
        if climb > len(base_parts):
            return bindings
        target_parts = base_parts[: len(base_parts) - climb]
        if module:
            target_parts.extend(module.split("."))
        base_targets = _lookup_posix_module(target_parts, parsed)
        bindings.extend(_Binding(target) for target in base_targets)
        for alias in aliases:
            if alias == "*":
                bindings.extend(_Binding(target, "*") for target in base_targets)
            else:
                sub_targets = _lookup_posix_module([*target_parts, alias], parsed)
                if sub_targets:
                    bindings.extend(_Binding(target, module_alias=alias) for target in sub_targets)
                else:
                    bindings.extend(_Binding(target, alias) for target in base_targets)
        return bindings

    enclosing = _enclosing_roots(source, source_roots)
    if module is None:
        for alias in aliases:
            for target in _resolve_absolute_module(
                alias, enclosing, paths_by_root, paths_by_name
            ):
                bindings.append(_Binding(target, module_alias=alias))
        return bindings

    base_targets = _resolve_absolute_module(
        module, enclosing, paths_by_root, paths_by_name
    )
    bindings.extend(_Binding(target) for target in base_targets)
    for alias in aliases:
        if alias == "*":
            bindings.extend(_Binding(target, "*") for target in base_targets)
        else:
            sub_targets = _resolve_absolute_module(
                f"{module}.{alias}", enclosing, paths_by_root, paths_by_name
            )
            if sub_targets:
                bindings.extend(_Binding(target, module_alias=alias) for target in sub_targets)
            else:
                bindings.extend(_Binding(target, alias) for target in base_targets)
    return bindings


def _is_init(path: str) -> bool:
    return path == "__init__.py" or path.endswith("/__init__.py")


class _PackageReexports:
    def __init__(self, parsed: dict[str, _ParsedSource]) -> None:
        self._top_symbols = {
            path: {symbol[0] for symbol in item.symbols if "." not in symbol[0]}
            for path, item in parsed.items()
        }
        self._bound: dict[str, dict[str, tuple[str, str]]] = defaultdict(dict)
        self._stars: dict[str, list[str]] = defaultdict(list)

    def record(self, init: str, binding: _Binding, unrenamed: set[str]) -> None:
        if binding.name == "*":
            self._stars[init].append(binding.target)
        elif binding.name in unrenamed:
            self._bound[init][binding.name] = (binding.target, binding.name)
        elif binding.module_alias in unrenamed:
            self._bound[init][binding.module_alias] = (binding.target, "")

    def attribute(self, use: _Use) -> list[_Use]:
        if _is_init(use.source) or not _is_init(use.target):
            return [use]
        if not use.name:
            return [use] if use.imports_module else []
        if use.name == "*":
            found = self._expand(use.target, frozenset())
            kept = [use]
        else:
            resolved = self._resolve(use.target, use.name, frozenset())
            found = [resolved] if resolved else []
            kept = [] if resolved else [use]
        return kept + [
            _Use(use.source, target, use.line, use.type_only, name, not name, through)
            for target, name, through in found
            if target != use.source
        ]

    def _resolve(
        self, init: str, name: str, seen: frozenset[str]
    ) -> tuple[str, str, tuple[str, ...]] | None:
        if init in seen:
            return None
        seen = seen | {init}
        bound = self._bound[init].get(name)
        if bound is not None:
            target, taken = bound
            if not taken or not _is_init(target):
                return target, taken, (init,)
            if target in seen:
                return None
            deeper = self._resolve(target, taken, seen)
            return (deeper[0], deeper[1], (init, *deeper[2])) if deeper else (target, taken, (init,))
        if name in self._top_symbols.get(init, ()):
            return None
        stars = self._stars[init]
        for target in stars:
            if _is_init(target):
                deeper = self._resolve(target, name, seen)
                if deeper:
                    return deeper[0], deeper[1], (init, *deeper[2])
            elif name in self._top_symbols.get(target, ()):
                return target, name, (init,)
        if len(stars) == 1 and stars[0] not in seen:
            return stars[0], name, (init,)
        return None

    def _expand(self, init: str, seen: frozenset[str]) -> list[tuple[str, str, tuple[str, ...]]]:
        if init in seen:
            return []
        found = [
            resolved for name in self._bound[init] if (resolved := self._resolve(init, name, seen))
        ]
        for target in self._stars[init]:
            if _is_init(target):
                found.extend(
                    (deep_target, name, (init, *through))
                    for deep_target, name, through in self._expand(target, seen | {init})
                )
            else:
                found.append((target, "*", (init,)))
        return found


def _reexport_chains(group: list[_Use]) -> dict[str, list[str]]:
    direct = {use.name for use in group if use.name and not use.through}
    chains: dict[str, tuple[str, ...]] = {}
    for use in group:
        if not use.name or not use.through or use.name in direct:
            continue
        current = chains.get(use.name)
        if current is None or (len(use.through), use.through) < (len(current), current):
            chains[use.name] = use.through
    return {name: list(chains[name]) for name in sorted(chains)}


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
