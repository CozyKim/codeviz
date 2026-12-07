"""Which interpreted-view items the change between two analysed graphs reaches."""

from __future__ import annotations

from pathlib import PurePosixPath

from code_diff import symbol_changes, unparsed

Change = dict[str, str]
Impact = dict[str, object]

_VIEW_LINKS = ("direct", "indirect", "referenced")


class ChangeIndex:
    """Module and symbol changes from *base_graph* to *current_graph*, looked up by evidence.

    Direct evidence changes compare raw source hashes; indirect impacts compare AST
    ``codeHash`` unless *raw_impacts* is true.
    """

    def __init__(
        self,
        current_graph: dict[str, object],
        base_graph: dict[str, object],
        *,
        raw_impacts: bool = False,
    ):
        self._current: dict[str, dict] = current_graph["nodes"]
        self._base: dict[str, dict] = base_graph["nodes"]
        self._raw_impacts = raw_impacts
        self._status: dict[str, str] = {}
        for path in self._current.keys() | self._base.keys():
            if path not in self._base:
                self._status[path] = "added"
            elif path not in self._current:
                self._status[path] = "removed"
            elif self._current[path].get("hash") != self._base[path].get("hash"):
                self._status[path] = "modified"
        self.changed_modules: list[str] = sorted(self._status)
        self._impact_status: dict[str, str] = {}
        for path, status in self._status.items():
            if (
                raw_impacts
                or status != "modified"
                or unparsed(self._current[path], self._base[path])
                or _node_changed(self._current[path], self._base[path], code_only=True)
            ):
                self._impact_status[path] = status
        self._outgoing: dict[str, list[dict]] = {}
        for import_edge in current_graph["edges"].values():
            if not import_edge["typeOnly"]:
                self._outgoing.setdefault(import_edge["source"], []).append(import_edge)
        self._symbol_changes: dict[str, dict[str, str]] = {}

    def evidence_change(self, path: str, symbol: str) -> Change | None:
        """Return ``{"status", "scope"}`` for evidence the change touches, else ``None``.

        A path outside both graphs, such as a non-Python file, never changes.  A symbol
        in a module that did not parse on either side takes the module status and scope.
        """

        if symbol and not unparsed(self._current.get(path), self._base.get(path)):
            status = self._changed_symbols(path).get(symbol)
            return {"status": status, "scope": "symbol"} if status else None
        status = self._status.get(path)
        return {"status": status, "scope": "module"} if status else None

    def evidence_impacts(self, path: str) -> list[Impact]:
        """Return one ``{"via", "through", "names", "scope"}`` per changed module that the
        non-``typeOnly`` imports of *path* reach, sorted by ``via``.

        A name's ``through`` is its edge's ``reexports`` chain.  An import that still ends at
        an ``__init__.py`` continues along that package's own edges; an unmatched name stops.
        A changed module that did not parse on either side is reached at module scope.
        """

        found: dict[str, Impact] = {}
        for import_edge in self._outgoing.get(path, ()):
            for through, names in _names_by_chain(import_edge).items():
                self._reach(import_edge["target"], names, list(through), found)
        return [found[via] for via in sorted(found)]

    def _reach(self, target: str, names: set[str], through: list[str], found: dict[str, Impact]) -> None:
        edges = self._outgoing.get(target, ())
        if target in self._impact_status and unparsed(self._current.get(target), self._base.get(target)):
            _merge(found, target, through, set(), "module")
        elif target in self._impact_status:
            changed = self._impact_top_names(target)
            node = self._current[target]
            defined = {name for name in node["symbols"] if "." not in name} | set(node["constants"])
            reexported = {name for name in names if any(_carries(e, name) for e in edges)}
            if not names:
                _merge(found, target, through, set(), "module")
            if "*" in names:
                _merge(found, target, through, changed, "symbol" if changed else "module")
            if names & changed:
                _merge(found, target, through, names & changed, "symbol")
            if names - {"*"} - changed - defined - reexported:
                _merge(found, target, through, set(), "module")
        if PurePosixPath(target).name != "__init__.py" or target in through:
            return
        for import_edge in edges:
            passed = _passed_names(names, import_edge)
            if passed is not None:
                self._reach(import_edge["target"], passed, [*through, target], found)

    def _impact_top_names(self, path: str) -> set[str]:
        if self._raw_impacts:
            return self._changed_top_names(path)
        cur_node = self._current.get(path) or {}
        base_node = self._base.get(path)
        cur_syms = cur_node.get("symbols") or {}
        base_syms = (base_node.get("symbols") or {}) if base_node is not None else {}
        changed_syms = {
            qualname.split(".")[0]
            for qualname in cur_syms.keys() | base_syms.keys()
            if qualname not in cur_syms
            or qualname not in base_syms
            or _node_changed(cur_syms[qualname], base_syms[qualname], code_only=True)
        }
        if "constantCodeHashes" in cur_node and (base_node is None or "constantCodeHashes" in base_node):
            cur_consts = cur_node["constantCodeHashes"]
            base_consts = base_node["constantCodeHashes"] if base_node is not None else {}
        else:
            cur_consts = cur_node.get("constants") or {}
            base_consts = (base_node.get("constants") or {}) if base_node is not None else {}
        changed_consts = {
            name
            for name in cur_consts.keys() | base_consts.keys()
            if cur_consts.get(name) != base_consts.get(name)
        }
        return changed_syms | changed_consts

    def _changed_top_names(self, path: str) -> set[str]:
        current = self._current[path]["constants"]
        base = self._base[path]["constants"] if path in self._base else {}
        constants = {name for name in current.keys() | base.keys() if current.get(name) != base.get(name)}
        return {qualname.split(".")[0] for qualname in self._changed_symbols(path)} | constants

    def _changed_symbols(self, path: str) -> dict[str, str]:
        if path not in self._status:
            return {}
        if path not in self._symbol_changes:
            self._symbol_changes[path] = symbol_changes(self._current.get(path), self._base.get(path))
        return self._symbol_changes[path]


def annotate_views(
    index: ChangeIndex, views_by_mode: dict[str, list[dict]]
) -> dict[str, dict[str, list[str]]]:
    """Add ``change`` or ``impacts`` to each view item the change reaches, and return the
    views linked to each changed module.

    An item never gets both keys, and an unreached item gets neither.  Every changed module
    maps each ``"<mode>:<name>"`` view into at most one of direct, indirect, referenced.
    A changed ``__init__.py`` on an impact's ``through`` chain is indirect like its ``via``.
    """

    ranks: dict[str, dict[str, int]] = {path: {} for path in index.changed_modules}

    def link(module_path: str, view_key: str, kind: str) -> None:
        views = ranks.get(module_path)
        rank = _VIEW_LINKS.index(kind)
        if views is not None and rank < views.get(view_key, len(_VIEW_LINKS)):
            views[view_key] = rank

    for mode, views in views_by_mode.items():
        fields = ("steps",) if mode == "sequence" else ("nodes", "relationships")
        for view in views:
            view_key = f"{mode}:{view['name']}"
            for field in fields:
                for item in view[field]:
                    path = item.get("path", "")
                    change = index.evidence_change(path, item.get("symbol", ""))
                    if change:
                        item["change"] = change
                        link(path, view_key, "direct")
                        continue
                    impacts = index.evidence_impacts(path)
                    if impacts:
                        item["impacts"] = impacts
                    for found in impacts:
                        for module_path in (found["via"], *found["through"]):
                            link(module_path, view_key, "indirect")
                    link(path, view_key, "referenced")

    return {
        path: {
            name: sorted(key for key, rank in views.items() if rank == position)
            for position, name in enumerate(_VIEW_LINKS)
        }
        for path, views in ranks.items()
    }


def _merge(found: dict[str, Impact], via: str, through: list[str], names: set[str], scope: str) -> None:
    impact = found.get(via)
    if impact is None:
        found[via] = {"via": via, "through": list(through), "names": sorted(names), "scope": scope}
        return
    impact["names"] = sorted(set(impact["names"]) | names)
    if scope == "module":
        impact["scope"] = "module"
    if len(through) < len(impact["through"]):
        impact["through"] = list(through)


def _names_by_chain(import_edge: dict) -> dict[tuple[str, ...], set[str]]:
    chains = import_edge.get("reexports", {})
    routes: dict[tuple[str, ...], set[str]] = {}
    for name in import_edge["imports"]:
        routes.setdefault(tuple(chains.get(name, ())), set()).add(name)
    return routes or {(): set()}


def _carries(import_edge: dict, name: str) -> bool:
    imports = import_edge["imports"]
    if "*" in imports or name in imports:
        return True
    return not imports and name == _module_name(import_edge["target"])


def _passed_names(names: set[str], import_edge: dict) -> set[str] | None:
    if not names:
        return set()
    if "*" in names:
        return set(import_edge["imports"])
    carried = {name for name in names if _carries(import_edge, name)}
    if not carried:
        return None
    return carried if import_edge["imports"] else set()


def _node_changed(current: dict, base: dict, *, code_only: bool) -> bool:
    if code_only and "codeHash" in current and "codeHash" in base:
        return current["codeHash"] != base["codeHash"]
    return current.get("hash") != base.get("hash")


def _module_name(path: str) -> str:
    posix = PurePosixPath(path)
    return posix.parent.name if posix.name == "__init__.py" else posix.stem
