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


if __name__ == "__main__":
    unittest.main()
