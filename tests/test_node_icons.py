import base64
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = SKILL_DIR / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import codeviz

SVG = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>'


def run_cli(*args, input_bytes=None):
    return subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), *args],
        input=input_bytes,
        capture_output=True,
        check=False,
    )


def node(node_id, kind, **extra):
    return {
        "id": node_id,
        "kind": kind,
        "label": node_id.title(),
        "description": f"The {node_id}.",
        "path": "src/app/service.py",
        "symbol": "place_order",
        **extra,
    }


def view(name, nodes, **extra):
    return {"name": name, "title": name.title(), "nodes": nodes, "relationships": [], **extra}


class NodeIconTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        app = self.root / "src" / "app"
        app.mkdir(parents=True)
        (app / "service.py").write_text("def place_order(item):\n    return item\n", encoding="utf-8")
        self.icons = self.root / ".codeviz" / "icons"
        self.icons.mkdir(parents=True)

    def refresh(self, view_type, candidate):
        return run_cli(
            "--project",
            str(self.root),
            "--refresh",
            view_type,
            "--input",
            "-",
            input_bytes=json.dumps(candidate).encode("utf-8"),
        )

    def saved_nodes(self, folder, name):
        path = self.root / ".codeviz" / "views" / folder / f"{name}.json"
        return json.loads(path.read_bytes())["nodes"]

    def test_refresh_keeps_a_bundled_and_a_custom_icon(self):
        (self.icons / "billing-api.svg").write_bytes(SVG)
        candidate = view(
            "shop",
            [node("db", "store", icon="postgresql"), node("billing", "external", icon="billing-api"), node("work", "process")],
        )

        proc = self.refresh("dataflow", candidate)

        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        nodes = self.saved_nodes("dataflows", "shop")
        self.assertEqual([n.get("icon") for n in nodes], ["postgresql", "billing-api", None])

    def test_refresh_rejects_unknown_names_capsule_icons_and_oversized_files(self):
        (self.icons / "huge.png").write_bytes(b"\0" * (256 * 1024 + 1))
        candidate = view(
            "order-states",
            [
                node("start", "initial", icon="clock"),
                node("open", "state", icon="postgres"),
                node("paid", "state", icon="huge"),
                node("bad", "state", icon="Not A Name"),
            ],
        )

        proc = self.refresh("state", candidate)

        self.assertNotEqual(proc.returncode, 0)
        message = proc.stderr.decode()
        self.assertIn("nodes[0]: initial nodes cannot have an icon", message)
        self.assertIn("nodes[1]: unknown icon 'postgres'; close matches: postgresql", message)
        self.assertIn("icons command", message)
        self.assertIn("nodes[2]: icon file huge.png is 262145 bytes", message)
        self.assertIn("nodes[3]: icon must be lowercase", message)
        self.assertFalse((self.root / ".codeviz" / "views" / "states" / "order-states.json").exists())

    def test_payload_carries_only_used_icons_and_a_custom_file_overrides_a_bundled_name(self):
        for view_type, candidate in (
            ("context", view("shop", [node("shop", "system", icon="redis"), node("buyer", "person", icon="user")], system="shop")),
            ("domain", view("orders", [node("order", "entity", icon="box")])),
        ):
            proc = self.refresh(view_type, candidate)
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        project = codeviz.Project(self.root)

        icons = project.payload()["icons"]

        self.assertEqual(sorted(icons), ["box", "redis", "user"])
        self.assertEqual(icons["redis"]["paint"], "fill")
        self.assertEqual(icons["user"]["paint"], "stroke")
        self.assertEqual(set(icons["redis"]), {"source", "paint", "shapes"})

        (self.icons / "redis.svg").write_bytes(SVG)
        icons = project.payload()["icons"]

        self.assertEqual(icons["redis"], {"href": "data:image/svg+xml;base64," + base64.b64encode(SVG).decode()})
        self.assertEqual(icons["user"]["source"], "lucide")

    def test_icons_command_lists_generic_brand_and_custom_names(self):
        (self.icons / "billing-api.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        (self.icons / "Bad Name.svg").write_bytes(SVG)

        proc = run_cli("icons", "--project", str(self.root))

        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        listing = json.loads(proc.stdout)
        self.assertIn("database", listing["generic"])
        self.assertIn("postgresql", listing["brands"])
        self.assertNotIn("postgresql", listing["generic"])
        self.assertEqual(listing["custom"], ["billing-api"])
        self.assertNotEqual(run_cli("icons", "--project", str(self.root), "--diff").returncode, 0)


if __name__ == "__main__":
    unittest.main()
