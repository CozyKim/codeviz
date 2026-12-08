"""Generate assets/vendor/icons.json from unpacked lucide-static and simple-icons npm packages."""

from __future__ import annotations

import argparse
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

GENERIC = (
    "activity",
    "archive",
    "bell",
    "bot",
    "box",
    "brain",
    "calendar",
    "clock",
    "cloud",
    "code",
    "cpu",
    "credit-card",
    "database",
    "file",
    "file-text",
    "folder",
    "git-branch",
    "globe",
    "hard-drive",
    "inbox",
    "key",
    "layers",
    "lock",
    "mail",
    "message-square",
    "monitor",
    "network",
    "package",
    "search",
    "server",
    "settings",
    "shield",
    "shopping-cart",
    "smartphone",
    "terminal",
    "user",
    "users",
    "webhook",
    "workflow",
    "zap",
)
BRANDS = (
    "python",
    "django",
    "flask",
    "fastapi",
    "celery",
    "jupyter",
    "postgresql",
    "mysql",
    "sqlite",
    "mongodb",
    "redis",
    "elasticsearch",
    "opensearch",
    "apachecassandra",
    "neo4j",
    "clickhouse",
    "duckdb",
    "snowflake",
    "googlebigquery",
    "apachekafka",
    "rabbitmq",
    "docker",
    "kubernetes",
    "nginx",
    "terraform",
    "github",
    "gitlab",
    "githubactions",
    "apacheairflow",
    "prometheus",
    "grafana",
    "sentry",
    "datadog",
    "googlecloud",
    "cloudflare",
    "anthropic",
    "huggingface",
    "langchain",
    "stripe",
    "auth0",
    "okta",
    "firebase",
    "discord",
    "telegram",
)
SHAPE_ATTRS = {
    "path": ("d",),
    "circle": ("cx", "cy", "r"),
    "ellipse": ("cx", "cy", "rx", "ry"),
    "line": ("x1", "y1", "x2", "y2"),
    "polyline": ("points",),
    "polygon": ("points",),
    "rect": ("x", "y", "width", "height", "rx", "ry"),
}
OUTPUT = Path(__file__).resolve().parents[1] / "assets" / "vendor" / "icons.json"
SVG_NS = "{http://www.w3.org/2000/svg}"


def package_version(package_dir: Path, expected_name: str) -> str:
    meta = json.loads((package_dir / "package.json").read_bytes())
    if meta.get("name") != expected_name:
        raise SystemExit(f"{package_dir} holds {meta.get('name')!r}, expected {expected_name!r}")
    return meta["version"]


def lucide_icons(package_dir: Path, problems: list[str]) -> dict[str, dict]:
    nodes = json.loads((package_dir / "icon-nodes.json").read_bytes())
    icons = {}
    for name in GENERIC:
        if name not in nodes:
            problems.append(f"lucide-static has no icon {name!r}")
            continue
        shapes = []
        for tag, attrs in nodes[name]:
            extra = set(attrs) - set(SHAPE_ATTRS.get(tag, ()))
            if tag not in SHAPE_ATTRS or extra:
                problems.append(f"lucide icon {name!r} uses <{tag}> {sorted(extra)} outside the allowed shapes")
            shapes.append([tag, attrs])
        icons[name] = {"source": "lucide", "paint": "stroke", "shapes": shapes}
    return icons


def simple_icon_path(svg_file: Path) -> str | None:
    root = ET.fromstring(svg_file.read_bytes())
    if root.get("viewBox") != "0 0 24 24":
        return None
    paths = [child for child in root if child.tag != f"{SVG_NS}title"]
    if len(paths) != 1 or paths[0].tag != f"{SVG_NS}path" or set(paths[0].attrib) != {"d"}:
        return None
    return paths[0].get("d")


def simple_icons(package_dir: Path, problems: list[str]) -> dict[str, dict]:
    entries = json.loads((package_dir / "data" / "simple-icons.json").read_bytes())
    by_slug = {entry["slug"]: entry for entry in entries}
    icons = {}
    for slug in BRANDS:
        entry = by_slug.get(slug)
        if entry is None:
            problems.append(f"simple-icons has no slug {slug!r}")
            continue
        license_ = entry.get("license")
        if license_ and license_.get("type") == "custom":
            problems.append(f"simple-icons {slug!r} carries a custom license")
            continue
        d = simple_icon_path(package_dir / "icons" / f"{slug}.svg")
        if d is None:
            problems.append(f"simple-icons {slug!r} is not one path on a 24x24 box")
            continue
        icon = {"source": "simple-icons", "paint": "fill", "shapes": [["path", {"d": d}]], "title": entry["title"]}
        if license_:
            icon["license"] = license_
        if entry.get("guidelines"):
            icon["guidelines"] = entry["guidelines"]
        icons[slug] = icon
    return icons


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lucide_static", type=Path, help="unpacked lucide-static package folder")
    parser.add_argument("simple_icons", type=Path, help="unpacked simple-icons package folder")
    args = parser.parse_args()

    packages = {
        "lucide-static": package_version(args.lucide_static, "lucide-static"),
        "simple-icons": package_version(args.simple_icons, "simple-icons"),
    }
    problems: list[str] = []
    generic = lucide_icons(args.lucide_static, problems)
    brands = simple_icons(args.simple_icons, problems)
    problems.extend(f"name {name!r} is both a generic and a brand icon" for name in sorted(generic.keys() & brands.keys()))
    if problems:
        sys.exit("\n".join(problems))

    icons = {**generic, **brands}
    lines = [f"{json.dumps(name)}:{json.dumps(icons[name], sort_keys=True, separators=(',', ':'))}" for name in sorted(icons)]
    text = '{"packages":' + json.dumps(packages, sort_keys=True, separators=(",", ":")) + ',"icons":{\n' + ",\n".join(lines) + "\n}}\n"
    OUTPUT.write_text(text, encoding="utf-8")
    print(f"{OUTPUT.name}: {len(generic)} generic, {len(brands)} brand icons")


if __name__ == "__main__":
    main()
