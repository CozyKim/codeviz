"""Resolve node icon names to bundled icon shapes or to custom image files in one flat namespace."""

from __future__ import annotations

import base64
import difflib
import json
import re
from functools import cache
from pathlib import Path

ICON_NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]*")
MAX_CUSTOM_BYTES = 256 * 1024
_BUNDLED_FILE = Path(__file__).resolve().parents[1] / "assets" / "vendor" / "icons.json"
_CUSTOM_TYPES = {".svg": "image/svg+xml", ".png": "image/png"}
_DRAWN_FIELDS = ("source", "paint", "shapes")


class IconError(ValueError):
    pass


@cache
def bundled() -> dict[str, dict]:
    return json.loads(_BUNDLED_FILE.read_bytes())["icons"]


def custom_files(icons_dir: Path) -> dict[str, Path]:
    """Map each custom icon name in *icons_dir* to its file; ``.svg`` wins over ``.png`` of the same name.

    Symbolic links and names outside the icon name pattern are ignored.
    """

    if not icons_dir.is_dir():
        return {}
    files = {}
    for suffix in _CUSTOM_TYPES:
        for path in sorted(icons_dir.glob(f"*{suffix}")):
            if ICON_NAME_RE.fullmatch(path.stem) and not path.is_symlink() and path.is_file():
                files.setdefault(path.stem, path)
    return files


def catalog(icons_dir: Path) -> dict[str, list[str]]:
    icons = bundled()
    return {
        "generic": sorted(name for name, icon in icons.items() if icon["source"] == "lucide"),
        "brands": sorted(name for name, icon in icons.items() if icon["source"] == "simple-icons"),
        "custom": sorted(custom_files(icons_dir)),
    }


def load(icons_dir: Path, name: str) -> dict:
    """Return the drawable form of icon *name*: a custom file as a data URI, else the bundled shapes.

    Raises IconError when *name* resolves to nothing or its custom file exceeds MAX_CUSTOM_BYTES.
    """

    custom = custom_files(icons_dir)
    path = custom.get(name)
    if path is not None:
        data = path.read_bytes()
        if len(data) > MAX_CUSTOM_BYTES:
            raise IconError(
                f"icon file {path.name} is {len(data)} bytes; the limit is {MAX_CUSTOM_BYTES} bytes"
            )
        encoded = base64.b64encode(data).decode("ascii")
        return {"href": f"data:{_CUSTOM_TYPES[path.suffix]};base64,{encoded}"}
    icon = bundled().get(name)
    if icon is None:
        close = difflib.get_close_matches(name, [*custom, *bundled()], n=3)
        hint = f"; close matches: {', '.join(close)}" if close else ""
        raise IconError(f"unknown icon '{name}'{hint}; list the names with the icons command")
    return {field: icon[field] for field in _DRAWN_FIELDS}


def table(icons_dir: Path, names) -> dict[str, dict]:
    """Return the drawable form of each name in *names* that resolves, skipping the rest."""

    resolved = {}
    for name in sorted(set(names)):
        try:
            resolved[name] = load(icons_dir, name)
        except (IconError, OSError):
            continue
    return resolved
