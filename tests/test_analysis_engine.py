import hashlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import analysis_engine as ae


class AnalysisEngineTests(unittest.TestCase):
    def test_hyphenated_directory_relative_import(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            pkg = root / "my-service" / "pkg"
            pkg.mkdir(parents=True)
            (pkg / "__init__.py").write_text("", encoding="utf-8")
            (pkg / "a.py").write_text("from . import b\nfrom ..pkg import c\n", encoding="utf-8")
            (pkg / "b.py").write_text("x = 1\n", encoding="utf-8")
            (pkg / "c.py").write_text("y = 2\n", encoding="utf-8")

            graph = ae.analyze(root)
            self.assertIn("my-service/pkg/a.py|my-service/pkg/b.py", graph["edges"])
            self.assertIn("my-service/pkg/a.py|my-service/pkg/c.py", graph["edges"])

    def test_non_src_source_root_discovered(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            app = root / "backend" / "app"
            app.mkdir(parents=True)
            (app / "__init__.py").write_text("", encoding="utf-8")
            (app / "main.py").write_text("from app import helper\n", encoding="utf-8")
            (app / "helper.py").write_text("def run():\n    pass\n", encoding="utf-8")

            graph = ae.analyze(root)
            self.assertIn("backend/app/main.py|backend/app/helper.py", graph["edges"])

    def test_duplicate_module_disambiguated_by_enclosing_root(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "utils.py").write_text("z = 0\n", encoding="utf-8")
            (root / "consumer_root.py").write_text("import utils\n", encoding="utf-8")

            src = root / "src"
            src.mkdir()
            (src / "utils.py").write_text("x = 1\n", encoding="utf-8")
            (src / "consumer_src.py").write_text("import utils\n", encoding="utf-8")

            graph = ae.analyze(root)
            self.assertIn("src/consumer_src.py|src/utils.py", graph["edges"])
            self.assertNotIn("src/consumer_src.py|utils.py", graph["edges"])
            # Root consumer outside src/ sees unique root utils.py vs src/utils.py ambiguity
            # unless root is preferred, wait: root consumer_root has enclosing [""] where root utils.py is unique!
            self.assertIn("consumer_root.py|utils.py", graph["edges"])

    def test_property_setter_preserves_doc_and_detects_both_edits(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "order.py"
            target.write_text(
                '''class Order:
    @property
    def status(self):
        """Getter doc"""
        return self._status

    @status.setter
    def status(self, value):
        self._status = value
''',
                encoding="utf-8",
            )
            g1 = ae.analyze(root)
            sym1 = g1["nodes"]["order.py"]["symbols"]["Order.status"]
            self.assertEqual(sym1["doc"], "Getter doc")
            self.assertEqual(sym1["line"], 3)

            target.write_text(
                '''class Order:
    @property
    def status(self):
        """Getter doc"""
        return self._status

    @status.setter
    def status(self, value):
        self._status = str(value)
''',
                encoding="utf-8",
            )
            g2 = ae.analyze(root)
            sym2 = g2["nodes"]["order.py"]["symbols"]["Order.status"]
            self.assertNotEqual(sym1["hash"], sym2["hash"])

    def test_symbol_kind_follows_the_definition_and_its_enclosing_scope(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "kinds.py").write_text(
                '''import functools


def top():
    def inner():
        pass
    return inner


async def fetch():
    pass


class Order:
    class Line:
        pass

    def total(self):
        pass

    @staticmethod
    def build():
        pass

    async def reload(self):
        pass

    @property
    def status(self):
        """Getter doc"""
        return self._status

    @status.setter
    def status(self, value):
        self._status = value

    @functools.cached_property
    def summary(self):
        return ""
''',
                encoding="utf-8",
            )
            symbols = ae.analyze(root)["nodes"]["kinds.py"]["symbols"]
            self.assertEqual(
                {name: info["kind"] for name, info in symbols.items()},
                {
                    "top": "function",
                    "top.inner": "function",
                    "fetch": "async function",
                    "Order": "class",
                    "Order.Line": "class",
                    "Order.total": "method",
                    "Order.build": "method",
                    "Order.reload": "async method",
                    "Order.status": "property",
                    "Order.summary": "property",
                },
            )
            self.assertEqual(symbols["Order.status"]["doc"], "Getter doc")

    def test_single_line_indented_symbol_hash_excludes_trailing_comment(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "one_liner.py"
            target.write_text(
                "class Box:\n    def quick(self): return 1  # comment A\n",
                encoding="utf-8",
            )
            h1 = ae.analyze(root)["nodes"]["one_liner.py"]["symbols"]["Box.quick"]["hash"]

            target.write_text(
                "class Box:\n    def quick(self): return 1  # comment B changed\n",
                encoding="utf-8",
            )
            h2 = ae.analyze(root)["nodes"]["one_liner.py"]["symbols"]["Box.quick"]["hash"]
            self.assertEqual(h1, h2)

            target.write_text(
                "class Box:\n    def quick(self): return 2  # comment B changed\n",
                encoding="utf-8",
            )
            h3 = ae.analyze(root)["nodes"]["one_liner.py"]["symbols"]["Box.quick"]["hash"]
            self.assertNotEqual(h1, h3)

    def test_type_checking_flag_and_mixed_import(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "types_mod.py").write_text("class T: pass\n", encoding="utf-8")
            (root / "mixed_mod.py").write_text("class M: pass\n", encoding="utf-8")
            (root / "runtime_mod.py").write_text("class R: pass\n", encoding="utf-8")
            (root / "user.py").write_text(
                """from typing import TYPE_CHECKING
import runtime_mod

if TYPE_CHECKING:
    import types_mod
    import mixed_mod
else:
    import mixed_mod
""",
                encoding="utf-8",
            )

            edges = ae.analyze(root)["edges"]
            self.assertTrue(edges["user.py|types_mod.py"]["typeOnly"])
            self.assertFalse(edges["user.py|runtime_mod.py"]["typeOnly"])
            self.assertFalse(edges["user.py|mixed_mod.py"]["typeOnly"])

    def test_is_test_and_tracked_generated_dir(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "generated").mkdir()
            (root / "generated" / "schema.py").write_text("X = 1\n", encoding="utf-8")
            (root / "tests").mkdir()
            (root / "tests" / "test_schema.py").write_text("import generated.schema\n", encoding="utf-8")
            (root / "conftest.py").write_text("", encoding="utf-8")
            (root / "app.py").write_text("import generated.schema\n", encoding="utf-8")

            nodes = ae.analyze(root)["nodes"]
            self.assertIn("generated/schema.py", nodes)
            self.assertFalse(nodes["generated/schema.py"]["isTest"])
            self.assertFalse(nodes["app.py"]["isTest"])
            self.assertTrue(nodes["tests/test_schema.py"]["isTest"])
            self.assertTrue(nodes["conftest.py"]["isTest"])

    def test_git_revision_mode(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            (root / "a.py").write_text("import b\n", encoding="utf-8")
            (root / "b.py").write_text("VAL = 1\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)

            (root / "a.py").write_text("import c\n", encoding="utf-8")
            (root / "c.py").write_text("VAL = 2\n", encoding="utf-8")

            base = ae.analyze(root, "HEAD")
            curr = ae.analyze(root)
            self.assertIn("a.py|b.py", base["edges"])
            self.assertNotIn("a.py|c.py", base["edges"])
            self.assertIn("a.py|c.py", curr["edges"])

    def test_edge_imports_and_clean_docstrings(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            pkg = root / "pkg"
            pkg.mkdir()
            (pkg / "__init__.py").write_text(
                '"""Package summary.\n\n        Indented details.\n    """\n',
                encoding="utf-8",
            )
            (pkg / "models.py").write_text(
                '''class Item:
    """Item model.

        Indented body line.
    """

    pass


def Helper():
    pass
''',
                encoding="utf-8",
            )
            (pkg / "sub.py").write_text("VAL = 1\n", encoding="utf-8")
            (root / "app.py").write_text(
                "from pkg.models import Item, Helper\nfrom pkg import sub\n",
                encoding="utf-8",
            )

            graph = ae.analyze(root)
            edges = graph["edges"]
            self.assertEqual(edges["app.py|pkg/models.py"]["imports"], ["Helper", "Item"])
            self.assertEqual(edges["app.py|pkg/sub.py"]["imports"], [])
            item_doc = graph["nodes"]["pkg/models.py"]["symbols"]["Item"]["doc"]
            self.assertEqual(item_doc, "Item model.\n\nIndented body line.")
            init_doc = graph["nodes"]["pkg/__init__.py"]["doc"]
            self.assertEqual(init_doc, "Package summary.\n\nIndented details.")

    def test_symbol_lines_covers_decorators_nested_methods_and_property_pairs(self):
        content = (
            b"import functools\n"  # 1
            b"\n"  # 2
            b"@functools.cache\n"  # 3
            b"def cached(x):\n"  # 4
            b"    return x\n"  # 5
            b"\n"  # 6
            b"\n"  # 7
            b"class Order:\n"  # 8
            b"    @property\n"  # 9
            b"    def status(self):\n"  # 10
            b"        return self._status\n"  # 11
            b"\n"  # 12
            b"    @status.setter\n"  # 13
            b"    def status(self, value):\n"  # 14
            b"        self._status = value\n"  # 15
            b"\n"  # 16
            b"    def ship(self):\n"  # 17
            b"        pass\n"  # 18
        )
        lines = ae.symbol_lines(content, "order.py")

        self.assertEqual(
            list(lines),
            ["cached", "Order", "Order.status", "Order.ship"],
        )
        self.assertEqual(
            lines["cached"],
            [(3, "@functools.cache"), (4, "def cached(x):"), (5, "    return x")],
        )
        self.assertEqual(lines["Order"][0], (8, "class Order:"))
        self.assertEqual(lines["Order"][-1], (18, "        pass"))
        self.assertEqual(
            lines["Order.status"],
            [
                (9, "    @property"),
                (10, "    def status(self):"),
                (11, "        return self._status"),
                (13, "    @status.setter"),
                (14, "    def status(self, value):"),
                (15, "        self._status = value"),
            ],
        )
        self.assertEqual(
            lines["Order.ship"], [(17, "    def ship(self):"), (18, "        pass")]
        )

    def test_symbol_lines_numbers_follow_ast_not_form_feeds(self):
        content = b"X = 1\n\x0c\ndef f():\n    return 1\n"
        self.assertEqual(
            ae.symbol_lines(content, "ff.py"),
            {"f": [(3, "def f():"), (4, "    return 1")]},
        )

    def test_symbol_lines_rejects_unparsable_source(self):
        with self.assertRaises(SyntaxError):
            ae.symbol_lines(b"def broken(:\n", "bad.py")

    def test_unparsable_module_keeps_a_node_without_imports_and_its_importers_edges(self):
        broken = b"from pkg import helpers\n\n\nclass Order:\n    pass\n\ndef broken(:\n"
        undecodable = b"NAME = '\xff'\n"
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            package = root / "pkg"
            package.mkdir()
            (package / "__init__.py").write_text("", encoding="utf-8")
            (package / "helpers.py").write_text("def assist():\n    return 1\n", encoding="utf-8")
            (package / "models.py").write_bytes(broken)
            (package / "raw.py").write_bytes(undecodable)
            (package / "routes.py").write_text(
                "from pkg.models import Order\nfrom pkg import raw\n", encoding="utf-8"
            )
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)

            for revision in (None, "HEAD"):
                with self.subTest(revision=revision):
                    graph = ae.analyze(root, revision)

                    node = graph["nodes"]["pkg/models.py"]
                    self.assertEqual(
                        {key: node[key] for key in ("doc", "hash", "sizeBytes", "isTest", "symbols")},
                        {
                            "doc": "",
                            "hash": hashlib.sha256(broken).hexdigest(),
                            "sizeBytes": len(broken),
                            "isTest": False,
                            "symbols": {},
                        },
                    )
                    self.assertTrue(node["parseError"].startswith("pkg/models.py:7: "))
                    self.assertIn(node["parseError"], graph["errors"])
                    self.assertIn(graph["nodes"]["pkg/raw.py"]["parseError"], graph["errors"])
                    self.assertNotIn("parseError", graph["nodes"]["pkg/routes.py"])
                    self.assertEqual(graph["edges"]["pkg/routes.py|pkg/models.py"]["imports"], ["Order"])
                    self.assertIn("pkg/routes.py|pkg/raw.py", graph["edges"])
                    self.assertEqual(
                        [key for key in graph["edges"] if key.startswith(("pkg/models.py|", "pkg/raw.py|"))],
                        [],
                    )

    def test_read_sources_reads_working_tree_and_git_blobs_below_repo_root(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td).resolve()
            project = repo / "service"
            project.mkdir()
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=repo, check=True)
            (project / "a.py").write_text("VAL = 1\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
            (project / "a.py").write_text("VAL = 2\n", encoding="utf-8")

            wanted = ["a.py", "missing.py"]
            self.assertEqual(ae.read_sources(project, None, wanted), {"a.py": b"VAL = 2\n"})
            self.assertEqual(ae.read_sources(project, "HEAD", wanted), {"a.py": b"VAL = 1\n"})
            self.assertEqual(ae.read_sources(project, "no-such-revision", wanted), {})
            self.assertEqual(ae.read_sources(project, "HEAD", []), {})

    def test_gitignore_modification_invalidates_ignored_cache(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            (root / ".gitignore").write_text("ignored_pkg/\n", encoding="utf-8")
            (root / "kept.py").write_text("X = 1\n", encoding="utf-8")
            ignored_pkg = root / "ignored_pkg"
            ignored_pkg.mkdir()
            (ignored_pkg / "secret.py").write_text("Y = 2\n", encoding="utf-8")

            g1 = ae.analyze(root)
            self.assertIn("kept.py", g1["nodes"])
            self.assertNotIn("ignored_pkg/secret.py", g1["nodes"])

            (root / ".gitignore").write_text("", encoding="utf-8")
            g2 = ae.analyze(root)
            self.assertIn("ignored_pkg/secret.py", g2["nodes"])


if __name__ == "__main__":
    unittest.main()
