"""Snapshot history of saved interpreted views, and how each view changed since a Git base."""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import subprocess
import tempfile
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import cached_property
from pathlib import Path
from typing import Callable, Literal

from analysis_engine import _ignored_source_path
from code_diff import unparsed

Relation = Literal["base", "ancestor", "descendant", "unrelated"]
Check = Literal["match", "mismatch", "unverifiable"]
PairStatus = Literal["same", "modified", "added", "removed"]

_ITEM_FIELDS = {
    "sequence": ("steps",),
    "context": ("nodes", "relationships"),
    "dataflow": ("nodes", "relationships"),
    "domain": ("nodes", "relationships"),
    "state": ("nodes", "relationships"),
}
_COMPARED_FIELDS = {
    "nodes": ("label", "kind", "description", "icon", "attributes", "focal"),
    "relationships": ("label", "sourceCardinality", "targetCardinality"),
    "steps": ("label",),
}
_SAME_FILE_FALLBACK = frozenset({"sequence", "state"})
SHA256_RE = re.compile(r"[0-9a-f]{64}")
_COMMIT_RE = re.compile(r"[0-9a-f]{40}(?:[0-9a-f]{24})?")


@dataclass(frozen=True)
class Entry:
    """One ``index.jsonl`` line: the hash of a view file's content and the Git state it was saved in.

    ``clean`` means every tracked ``.py`` file the analysis reads matched ``head``.
    """

    ts: str
    view_type: str
    name: str
    view_hash: str
    head: str | None
    clean: bool
    existed_before: bool
    kind: Literal["saved", "previous"]

    def to_json(self) -> dict[str, object]:
        return {
            "ts": self.ts,
            "viewType": self.view_type,
            "name": self.name,
            "viewHash": self.view_hash,
            "head": self.head,
            "clean": self.clean,
            "existedBefore": self.existed_before,
            "kind": self.kind,
        }


@dataclass(frozen=True)
class Selection:
    status: Literal["matched", "new", "unavailable"]
    entry: Entry | None = None
    reason: Literal["", "no-snapshot", "no-base-commit"] = ""


@dataclass(frozen=True)
class Pair:
    before: int | None
    after: int | None
    status: PairStatus
    fields: tuple[str, ...] = ()
    moved: bool | None = None

    def to_json(self) -> dict[str, object]:
        row: dict[str, object] = {
            "before": self.before,
            "after": self.after,
            "status": self.status,
            "fields": list(self.fields),
        }
        if self.moved is not None:
            row["moved"] = self.moved
        return row


def record(
    root: Path,
    history_dir: Path,
    view_type: str,
    name: str,
    data: bytes,
    previous: bytes | None,
) -> None:
    """Append the view file content *data* to the history in *history_dir*.

    *previous*, the content the file held before *data*, is kept as a ``previous`` entry when the
    history lacks it.  Records nothing outside a Git work tree or before its first commit.
    Raises ValueError when *history_dir* is not already a resolved path.
    """

    head = _git(root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
    if head is None:
        return
    if history_dir.resolve() != history_dir:
        raise ValueError(f"Expected a local state directory: {history_dir}")
    objects = history_dir / "objects"
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    view_hash = hashlib.sha256(data).hexdigest()
    entries = []
    if previous is not None:
        previous_hash = hashlib.sha256(previous).hexdigest()
        if previous_hash != view_hash and not (objects / f"{previous_hash}.json").exists():
            _write_object(objects, previous_hash, previous)
            entries.append(Entry(ts, view_type, name, previous_hash, None, False, True, "previous"))
    _write_object(objects, view_hash, data)
    entries.append(
        Entry(ts, view_type, name, view_hash, head.strip(), _clean(root), previous is not None, "saved")
    )
    with (history_dir / "index.jsonl").open("a", encoding="utf-8") as out:
        out.write("".join(json.dumps(entry.to_json()) + "\n" for entry in entries))


def attach(
    root: Path,
    history_dir: Path,
    base: str | None,
    base_graph: dict[str, object],
    views: dict[str, list[dict]],
    saved: dict[str, dict[str, str | None]],
) -> tuple[dict[str, list[dict]], str]:
    """Add ``history`` to every view in *views* and return ``(removed views, note reason)``.

    *views*, *saved* and the removed views are keyed by view type; *saved* maps each view file name
    on disk to the SHA-256 of its bytes, or ``None`` when unreadable, and its names are never removed.
    The note reason is ``""`` unless no view has a usable history.  *base* is the full base commit
    SHA, or ``None`` before the first commit.
    """

    removed: dict[str, list[dict]] = {view_type: [] for view_type in _ITEM_FIELDS}
    if base is None:
        for view_type, view_list in views.items():
            for view in view_list:
                view["history"] = {
                    "status": "unavailable",
                    "reason": "no-base-commit",
                    **_choices([], None, saved[view_type].get(view["name"])),
                }
        return removed, "no-base-commit"

    entries = _read_index(history_dir / "index.jsonl")
    heads = {
        entry.head for view_entries in entries.values() for entry in view_entries if entry.head not in (None, base)
    }
    lookup = _Base(root, history_dir / "objects", base, base_graph, heads)
    usable = False
    for view_type, view_list in views.items():
        for view in view_list:
            facts = _Facts(lookup, view_type, entries.get((view_type, view["name"]), []), view)
            selection = _select(facts)
            view["history"] = {
                **_history(facts, selection),
                **_choices(facts.entries, selection.entry, saved[view_type].get(view["name"])),
            }
            usable = usable or selection.status != "unavailable"

    present = {(view_type, view["name"]) for view_type, view_list in views.items() for view in view_list}
    present.update((view_type, name) for view_type, names in saved.items() for name in names)
    for (view_type, name), view_entries in sorted(entries.items(), key=lambda item: item[0][1]):
        if (view_type, name) in present:
            continue
        entry = _select_removed(_Facts(lookup, view_type, view_entries, None))
        if entry is None:
            continue
        before = lookup.snapshot(view_type, entry.view_hash)
        removed[view_type].append(
            {
                "name": name,
                "title": before.get("title", ""),
                "history": {
                    "status": "removed",
                    "viewFields": [],
                    "before": before,
                    "pairs": compare(view_type, before, {})["pairs"],
                    **_choices(view_entries, entry, None),
                },
            }
        )
        usable = True
    return removed, "" if usable else "no-snapshot"


def version(history_dir: Path, view_type: str, name: str, view_hash: str) -> dict | None:
    """Return the saved content *view_hash* of the view *name*.

    Returns ``None`` when no history entry of that view has *view_hash* or its object fails to load.
    """

    entries = _read_index(history_dir / "index.jsonl").get((view_type, name), [])
    if all(entry.view_hash != view_hash for entry in entries):
        return None
    return _load_snapshot(history_dir / "objects" / f"{view_hash}.json", view_type)


def compare(view_type: str, before: dict, after: dict) -> dict[str, object]:
    """Return ``viewFields`` and ``pairs`` that pair the items of two versions of one view.

    Pair indices point into the item arrays of *before* and *after*.  Evidence fields never make
    an item modified.
    """

    pairs = {}
    for field in _ITEM_FIELDS[view_type]:
        old = before.get(field) or []
        new = after.get(field) or []
        matches = _match_nodes(old, new) if field == "nodes" else _match_links(view_type, old, new)
        rows = _step_rows if field == "steps" else _list_rows
        pairs[field] = [row.to_json() for row in rows(field, before, after, matches)]
    return {"viewFields": ["title"] if before.get("title") != after.get("title") else [], "pairs": pairs}


class _Base:
    def __init__(self, root: Path, objects: Path, commit: str, graph: dict[str, object], heads: set[str]):
        self._root = root
        self._objects = objects
        self.commit = commit
        self.graph = graph
        self._heads = heads
        self._snapshots: dict[tuple[str, str], dict | None] = {}

    def relation(self, head: str | None) -> Relation:
        if head is None:
            return "unrelated"
        if head == self.commit:
            return "base"
        return self._relatives.get(head, "unrelated")

    @cached_property
    def _relatives(self) -> dict[str, Relation]:
        found = _git(
            self._root,
            "cat-file",
            "--batch-check=%(objectname) %(objecttype)",
            stdin="".join(f"{head}\n" for head in self._heads),
        )
        commits = [line.split()[0] for line in (found or "").splitlines() if line.endswith(" commit")]
        if not commits:
            return {}
        tips = "".join(f"{commit}\n" for commit in commits) + f"^{self.commit}\n"
        listed = _git(self._root, "rev-list", "--stdin", stdin=tips)
        on_path = _git(self._root, "rev-list", "--ancestry-path", "--stdin", stdin=tips)
        if listed is None or on_path is None:
            return {}
        not_ancestors = set(listed.split())
        descendants = set(on_path.split())
        return {
            commit: "descendant" if commit in descendants else "ancestor"
            for commit in commits
            if commit in descendants or commit not in not_ancestors
        }

    def snapshot(self, view_type: str, view_hash: str) -> dict | None:
        key = (view_type, view_hash)
        if key not in self._snapshots:
            self._snapshots[key] = _load_snapshot(self._objects / f"{view_hash}.json", view_type)
        return self._snapshots[key]

    def check(self, view_type: str, view_hash: str) -> Check:
        snapshot = self.snapshot(view_type, view_hash)
        if snapshot is None:
            return "mismatch"
        items = _python_items(view_type, snapshot)
        if not items:
            return "unverifiable"
        nodes = self.graph["nodes"]
        for item in items:
            module = nodes.get(item["path"])
            if module is None or unparsed(module):
                return "mismatch"
            symbol = item.get("symbol")
            found = module.get("symbols", {}).get(symbol) if symbol else module
            if not found or found.get("hash") != item.get("hash"):
                return "mismatch"
        return "match"


@dataclass(frozen=True)
class _Facts:
    base: _Base
    view_type: str
    entries: list[Entry]
    current: dict | None

    def relation(self, entry: Entry) -> Relation:
        return self.base.relation(entry.head)

    def check(self, entry: Entry) -> Check:
        return self.base.check(self.view_type, entry.view_hash)

    def after_base(self, entry: Entry) -> bool:
        relation = self.relation(entry)
        return relation == "descendant" or (relation == "base" and not entry.clean)

    def last(self, predicate: Callable[[_Facts, Entry], bool]) -> int | None:
        return next(
            (index for index in reversed(range(len(self.entries))) if predicate(self, self.entries[index])),
            None,
        )


def _clean_at_base(facts: _Facts, entry: Entry) -> bool:
    return entry.head == facts.base.commit and entry.clean and facts.check(entry) != "mismatch"


def _at_an_ancestor(facts: _Facts, entry: Entry) -> bool:
    return facts.relation(entry) == "ancestor" and facts.check(entry) != "mismatch"


def _off_the_base_line(facts: _Facts, entry: Entry) -> bool:
    return facts.relation(entry) == "unrelated" and facts.check(entry) == "match"


def _created_since_base(facts: _Facts) -> bool:
    created = facts.last(lambda _, entry: not entry.existed_before)
    return created is not None and facts.relation(facts.entries[created]) in ("base", "descendant")


def _cites_only_new_code(facts: _Facts) -> bool:
    items = _python_items(facts.view_type, facts.current)
    return bool(items) and all(item["path"] not in facts.base.graph["nodes"] for item in items)


_RULES: tuple[tuple[Literal["matched", "new"], Callable[..., bool]], ...] = (
    ("matched", _clean_at_base),
    ("matched", _at_an_ancestor),
    ("new", _created_since_base),
    ("matched", _off_the_base_line),
    ("new", _cites_only_new_code),
)


def _select(facts: _Facts) -> Selection:
    for status, rule in _RULES:
        if status == "matched":
            index = facts.last(rule)
            if index is not None:
                return Selection("matched", facts.entries[index])
        elif rule(facts):
            return Selection("new")
    return Selection("unavailable", reason="no-snapshot")


def _select_removed(facts: _Facts) -> Entry | None:
    for status, rule in _RULES:
        if status != "matched":
            continue
        index = facts.last(rule)
        if index is None:
            continue
        later = facts.entries[index + 1 :]
        return facts.entries[index] if all(facts.after_base(entry) for entry in later) else None
    return None


def _history(facts: _Facts, selection: Selection) -> dict[str, object]:
    if selection.status == "unavailable":
        return {"status": "unavailable", "reason": selection.reason}
    if selection.status == "new":
        return {
            "status": "new",
            "viewFields": [],
            "pairs": compare(facts.view_type, {}, facts.current)["pairs"],
        }
    before = facts.base.snapshot(facts.view_type, selection.entry.view_hash)
    return {"status": "matched", "before": before, **compare(facts.view_type, before, facts.current)}


def _choices(entries: list[Entry], selected: Entry | None, current_hash: str | None) -> dict[str, object]:
    versions: dict[str, dict[str, object]] = {}
    for entry in reversed(entries):
        versions.setdefault(
            entry.view_hash,
            {"hash": entry.view_hash, "ts": entry.ts, "head": entry.head, "clean": entry.clean, "kind": entry.kind},
        )
    return {
        "versions": list(versions.values()),
        "selected": selected.view_hash if selected else None,
        "currentHash": current_hash,
    }


def _match_nodes(old: list[dict], new: list[dict]) -> dict[int, int]:
    by_id = {item.get("id"): index for index, item in enumerate(old)}
    return {index: by_id[item.get("id")] for index, item in enumerate(new) if item.get("id") in by_id}


_LINK_KEYS: tuple[Callable[[dict], tuple], ...] = (
    lambda item: (item.get("source"), item.get("target"), item.get("label"), item.get("path"), item.get("symbol")),
    lambda item: (item.get("source"), item.get("target"), item.get("label")),
    lambda item: (item.get("source"), item.get("target"), item.get("path"), item.get("symbol")),
)


def _match_links(view_type: str, old: list[dict], new: list[dict]) -> dict[int, int]:
    matches: dict[int, int] = {}
    unpaired = list(range(len(old)))
    for key in _LINK_KEYS:
        waiting: dict[tuple, deque[int]] = defaultdict(deque)
        for index in unpaired:
            waiting[key(old[index])].append(index)
        for index, item in enumerate(new):
            queue = waiting.get(key(item))
            if index not in matches and queue:
                matches[index] = queue.popleft()
        paired = set(matches.values())
        unpaired = [index for index in unpaired if index not in paired]

    lone_old: dict[tuple, list[int]] = defaultdict(list)
    lone_new: dict[tuple, list[int]] = defaultdict(list)
    for index in unpaired:
        lone_old[(old[index].get("source"), old[index].get("target"))].append(index)
    for index, item in enumerate(new):
        if index not in matches:
            lone_new[(item.get("source"), item.get("target"))].append(index)
    for endpoints, news in lone_new.items():
        olds = lone_old.get(endpoints, [])
        if len(news) == 1 and len(olds) == 1 and (
            view_type not in _SAME_FILE_FALLBACK or old[olds[0]].get("path") == new[news[0]].get("path")
        ):
            matches[news[0]] = olds[0]
    return matches


def _list_rows(field: str, before: dict, after: dict, matches: dict[int, int]) -> list[Pair]:
    old = before.get(field) or []
    new = after.get(field) or []
    rows = [
        _paired(field, before, after, matches[index], index) if index in matches else Pair(None, index, "added")
        for index in range(len(new))
    ]
    paired = set(matches.values())
    return rows + [Pair(index, None, "removed") for index in range(len(old)) if index not in paired]


def _step_rows(field: str, before: dict, after: dict, matches: dict[int, int]) -> list[Pair]:
    old = before.get(field) or []
    new = after.get(field) or []
    partner = {old_index: new_index for new_index, old_index in matches.items()}
    old_keys = [("pair", partner[index]) if index in partner else ("old", index) for index in range(len(old))]
    new_keys = [("pair", index) if index in matches else ("new", index) for index in range(len(new))]
    in_place: set[int] = set()
    matcher = difflib.SequenceMatcher(None, old_keys, new_keys, autojunk=False)
    for tag, _, _, new_start, new_end in matcher.get_opcodes():
        if tag == "equal":
            in_place.update(range(new_start, new_end))

    after_slot: dict[int, list[int]] = defaultdict(list)
    slot_of: dict[int, int] = {}
    for index in range(len(old)):
        if index in partner:
            continue
        previous = index - 1
        slot = -1 if previous < 0 else partner[previous] if previous in partner else slot_of[previous]
        slot_of[index] = slot
        after_slot[slot].append(index)

    rows = [Pair(index, None, "removed", moved=False) for index in after_slot[-1]]
    for index in range(len(new)):
        if index in matches:
            rows.append(_paired(field, before, after, matches[index], index, moved=index not in in_place))
        else:
            rows.append(Pair(None, index, "added", moved=False))
        rows.extend(Pair(old_index, None, "removed", moved=False) for old_index in after_slot[index])
    return rows


def _paired(
    field: str, before: dict, after: dict, old_index: int, new_index: int, moved: bool | None = None
) -> Pair:
    old_item = before[field][old_index]
    new_item = after[field][new_index]
    changed = tuple(
        name
        for name in _COMPARED_FIELDS[field]
        if _compared_value(name, old_item, before) != _compared_value(name, new_item, after)
    )
    return Pair(old_index, new_index, "modified" if changed else "same", changed, moved)


def _compared_value(name: str, item: dict, view: dict) -> object:
    if name == "focal":
        return item.get("id") == view.get("system")
    value = item.get(name)
    if value is None:
        return [] if name == "attributes" else ""
    return value


def _python_items(view_type: str, view: dict) -> list[dict]:
    return [
        item
        for field in _ITEM_FIELDS[view_type]
        for item in view[field]
        if isinstance(item.get("path"), str) and item["path"].endswith(".py")
    ]


def _read_index(path: Path) -> dict[tuple[str, str], list[Entry]]:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except FileNotFoundError:
        return {}
    entries: dict[tuple[str, str], list[Entry]] = {}
    for line in text.splitlines():
        entry = _parse_entry(line)
        if entry is not None:
            entries.setdefault((entry.view_type, entry.name), []).append(entry)
    return entries


def _parse_entry(line: str) -> Entry | None:
    try:
        raw = json.loads(line)
    except ValueError:
        return None
    if not isinstance(raw, dict):
        return None
    head = raw.get("head")
    kind = raw.get("kind")
    if not (
        isinstance(raw.get("ts"), str)
        and raw.get("viewType") in _ITEM_FIELDS
        and isinstance(raw.get("name"), str)
        and isinstance(raw.get("viewHash"), str)
        and SHA256_RE.fullmatch(raw["viewHash"])
        and (head is None or isinstance(head, str) and _COMMIT_RE.fullmatch(head))
        and isinstance(raw.get("clean"), bool)
        and isinstance(raw.get("existedBefore"), bool)
        and kind in ("saved", "previous")
    ):
        return None
    return Entry(
        raw["ts"], raw["viewType"], raw["name"], raw["viewHash"], head, raw["clean"], raw["existedBefore"], kind
    )


def _load_snapshot(path: Path, view_type: str) -> dict | None:
    try:
        view = json.loads(path.read_bytes())
    except (OSError, ValueError):
        return None
    if not isinstance(view, dict):
        return None
    for field in _ITEM_FIELDS[view_type]:
        items = view.get(field)
        if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
            return None
    return view


def _write_object(objects: Path, view_hash: str, data: bytes) -> None:
    target = objects / f"{view_hash}.json"
    if target.exists():
        return
    objects.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=objects, delete=False) as out:
        temp = Path(out.name)
        try:
            out.write(data)
            out.flush()
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)


def _clean(root: Path) -> bool:
    changed = _git(root, "diff", "--name-only", "--no-renames", "--relative", "-z", "HEAD", "--", "*.py")
    if changed is None:
        return False
    return not any(path and not _ignored_source_path(path) for path in changed.split("\0"))


def _git(root: Path, *args: str, stdin: str = "") -> str | None:
    try:
        result = subprocess.run(
            ["git", "-C", os.fspath(root), *args],
            check=False,
            input=stdin.encode(),
            capture_output=True,
        )
    except OSError:
        return None
    if result.returncode != 0:
        return None
    return result.stdout.decode("utf-8", errors="surrogateescape")
