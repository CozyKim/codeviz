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

    def test_constants_hash_each_top_level_assignment_apart_from_symbols(self):
        source = (
            "import os\n"
            "from typing import TypeAlias\n"
            "RATE = 0.1\n"
            "LOW, (HIGH, *REST) = 1, (2, 3)\n"
            "LIMIT: int = 5\n"
            "LIMIT += {}\n"
            "COUNTER += 1\n"
            "Money: TypeAlias = float\n"
            "os.environ['MODE'] = 'x'\n"
            "try:\n    SPEED = 'fast'\nexcept ImportError:\n    SPEED = '{}'\n"
            "if os.name:\n    FLAG = 1\n"
            "for KEY in ():\n    pass\n"
            "class Box:\n    SIZE = 3\n\n"
            "def run():\n    local = 1\n    return local\n"
        )
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "settings.py"
            target.write_text(source.format(1, "slow"), encoding="utf-8")
            node = ae.analyze(root)["nodes"]["settings.py"]
            constants = node["constants"]

            self.assertEqual(
                set(constants), {"RATE", "LOW", "HIGH", "REST", "LIMIT", "Money", "SPEED", "FLAG"}
            )
            self.assertEqual(set(node["symbols"]), {"Box", "run"})
            self.assertEqual(constants["LOW"], constants["HIGH"])
            self.assertEqual(constants["LOW"], constants["REST"])

            target.write_text(source.format(2, "slow"), encoding="utf-8")
            limit_changed = ae.analyze(root)["nodes"]["settings.py"]["constants"]
            target.write_text(source.format(1, "slower"), encoding="utf-8")
            speed_changed = ae.analyze(root)["nodes"]["settings.py"]["constants"]

        self.assertEqual({name for name in constants if constants[name] != limit_changed[name]}, {"LIMIT"})
        self.assertEqual({name for name in constants if constants[name] != speed_changed[name]}, {"SPEED"})

    @unittest.skipIf(sys.version_info < (3, 12), "the type statement needs Python 3.12")
    def test_type_statement_is_a_constant(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "types_.py").write_text("type Pair = tuple[int, int]\n", encoding="utf-8")
            node = ae.analyze(root)["nodes"]["types_.py"]
        self.assertEqual(list(node["constants"]), ["Pair"])
        self.assertEqual(node["symbols"], {})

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
                        {key: node[key] for key in ("doc", "hash", "sizeBytes", "isTest", "symbols", "constants")},
                        {
                            "doc": "",
                            "hash": hashlib.sha256(broken).hexdigest(),
                            "sizeBytes": len(broken),
                            "isTest": False,
                            "symbols": {},
                            "constants": {},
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


def analyzed_edges(files):
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        for relpath, text in files.items():
            path = root / relpath
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        return ae.analyze(root)["edges"]


def import_edge(source, target, imports, line=1, type_only=False, reexports=None):
    edge = {"source": source, "target": target, "line": line, "typeOnly": type_only, "imports": imports}
    if reexports:
        edge["reexports"] = reexports
    return edge


class ReexportResolutionTests(unittest.TestCase):
    def test_name_a_package_reexports_points_at_its_defining_module(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .models import Order\n",
                "pkg/models.py": "class Order:\n    pass\n",
                "app.py": "from pkg import Order\n",
            }
        )
        self.assertEqual(
            edges["app.py|pkg/models.py"],
            import_edge("app.py", "pkg/models.py", ["Order"], reexports={"Order": ["pkg/__init__.py"]}),
        )
        self.assertNotIn("app.py|pkg/__init__.py", edges)
        self.assertEqual(
            edges["pkg/__init__.py|pkg/models.py"], import_edge("pkg/__init__.py", "pkg/models.py", ["Order"])
        )

    def test_nested_init_files_up_to_the_top_package_are_followed(self):
        edges = analyzed_edges(
            {
                "src/shop/__init__.py": "from .payments import refund_order\n",
                "src/shop/payments/__init__.py": "from .refund import refund_order\n",
                "src/shop/payments/refund.py": "def refund_order():\n    pass\n",
                "src/shop/api/routes.py": "import json\nfrom shop import refund_order\n",
            }
        )
        chain = ["src/shop/__init__.py", "src/shop/payments/__init__.py"]
        self.assertEqual(
            edges["src/shop/api/routes.py|src/shop/payments/refund.py"],
            import_edge(
                "src/shop/api/routes.py",
                "src/shop/payments/refund.py",
                ["refund_order"],
                line=2,
                reexports={"refund_order": chain},
            ),
        )
        self.assertEqual(
            sorted(key for key in edges if key.startswith("src/shop/api/routes.py|")),
            ["src/shop/api/routes.py|src/shop/payments/refund.py"],
        )
        self.assertIn("src/shop/__init__.py|src/shop/payments/__init__.py", edges)

    def test_star_import_of_a_package_reaches_every_module_it_reexports(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .alpha import *\nfrom .beta import Beta\n",
                "pkg/alpha.py": "def alpha():\n    pass\n",
                "pkg/beta.py": "class Beta:\n    pass\n\n\nclass Hidden:\n    pass\n",
                "app.py": "from pkg import *\n",
            }
        )
        through = ["pkg/__init__.py"]
        self.assertEqual(
            edges["app.py|pkg/alpha.py"], import_edge("app.py", "pkg/alpha.py", ["*"], reexports={"*": through})
        )
        self.assertEqual(
            edges["app.py|pkg/beta.py"], import_edge("app.py", "pkg/beta.py", ["Beta"], reexports={"Beta": through})
        )
        self.assertEqual(edges["app.py|pkg/__init__.py"], import_edge("app.py", "pkg/__init__.py", ["*"]))

    def test_name_from_one_of_several_star_reexports_finds_the_module_that_defines_it(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .alpha import *\nfrom .beta import *\n",
                "pkg/alpha.py": "def first():\n    pass\n",
                "pkg/beta.py": "def second():\n    pass\n",
                "app.py": "from pkg import second\n",
            }
        )
        self.assertEqual(
            edges["app.py|pkg/beta.py"],
            import_edge("app.py", "pkg/beta.py", ["second"], reexports={"second": ["pkg/__init__.py"]}),
        )
        self.assertEqual([key for key in edges if key.startswith("app.py|")], ["app.py|pkg/beta.py"])

    def test_names_the_init_defines_or_takes_from_outside_stay_on_the_init(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": (
                    "from json import dumps\nfrom .models import Order\n\nVERSION = '1'\n\n\n"
                    "def helper():\n    pass\n"
                ),
                "pkg/models.py": "class Order:\n    pass\n",
                "app.py": "from pkg import Order, VERSION, dumps, helper\n",
            }
        )
        self.assertEqual(
            edges["app.py|pkg/__init__.py"],
            import_edge("app.py", "pkg/__init__.py", ["VERSION", "dumps", "helper"]),
        )
        self.assertEqual(edges["app.py|pkg/models.py"]["imports"], ["Order"])

    def test_name_renamed_inside_the_init_stays_on_the_init(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .models import Order as PurchaseOrder\nfrom .models import Item as Item\n",
                "pkg/models.py": "class Order:\n    pass\n\n\nclass Item:\n    pass\n",
                "app.py": "from pkg import PurchaseOrder\nfrom pkg import Item\n",
            }
        )
        self.assertEqual(
            edges["app.py|pkg/__init__.py"], import_edge("app.py", "pkg/__init__.py", ["PurchaseOrder"])
        )
        self.assertEqual(
            edges["app.py|pkg/models.py"],
            import_edge("app.py", "pkg/models.py", ["Item"], line=2, reexports={"Item": ["pkg/__init__.py"]}),
        )

    def test_package_import_keeps_its_edge_to_the_init(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .models import Order\n",
                "pkg/models.py": "class Order:\n    pass\n",
                "app.py": "import pkg\nfrom pkg import Order\n",
            }
        )
        self.assertEqual(edges["app.py|pkg/__init__.py"], import_edge("app.py", "pkg/__init__.py", []))
        self.assertEqual(edges["app.py|pkg/models.py"]["line"], 2)

    def test_submodule_import_adds_no_edge_to_the_package_init(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "",
                "pkg/models.py": "class Order:\n    pass\n",
                "pkg/inner/__init__.py": "from pkg import models\n",
                "app.py": "from pkg import models\n",
            }
        )
        self.assertEqual(edges["app.py|pkg/models.py"], import_edge("app.py", "pkg/models.py", []))
        self.assertNotIn("app.py|pkg/__init__.py", edges)
        self.assertIn("pkg/inner/__init__.py|pkg/__init__.py", edges)

    def test_reexported_submodule_becomes_an_import_of_that_module(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .impl import helpers\n",
                "pkg/impl/__init__.py": "",
                "pkg/impl/helpers.py": "def assist():\n    pass\n",
                "app.py": "from pkg import helpers\n",
            }
        )
        self.assertEqual([key for key in edges if key.startswith("app.py|")], ["app.py|pkg/impl/helpers.py"])
        self.assertEqual(edges["app.py|pkg/impl/helpers.py"]["imports"], [])

    def test_reexported_name_merges_with_a_direct_import_of_the_same_module(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .models import Item, Order\n",
                "pkg/models.py": "class Item:\n    pass\n\n\nclass Order:\n    pass\n",
                "app.py": "from pkg.models import Item\n\nfrom pkg import Item, Order\n",
            }
        )
        self.assertEqual(
            edges["app.py|pkg/models.py"],
            import_edge("app.py", "pkg/models.py", ["Item", "Order"], reexports={"Order": ["pkg/__init__.py"]}),
        )
        self.assertNotIn("app.py|pkg/__init__.py", edges)

    def test_type_only_flag_follows_the_imports_that_reach_the_module(self):
        type_checking = "from typing import TYPE_CHECKING\n\nif TYPE_CHECKING:\n    from pkg import Order\n"
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .models import Order\n",
                "pkg/models.py": "class Order:\n    pass\n\n\nclass Item:\n    pass\n",
                "hints.py": type_checking,
                "mixed.py": f"from pkg.models import Item\n{type_checking}",
            }
        )
        self.assertTrue(edges["hints.py|pkg/models.py"]["typeOnly"])
        self.assertEqual(edges["hints.py|pkg/models.py"]["line"], 4)
        self.assertFalse(edges["mixed.py|pkg/models.py"]["typeOnly"])
        self.assertEqual(edges["mixed.py|pkg/models.py"]["imports"], ["Item", "Order"])

    def test_init_import_cycle_terminates(self):
        edges = analyzed_edges(
            {
                "pkg/__init__.py": "from .inner import *\nfrom .sub import *\n",
                "pkg/inner/__init__.py": "from pkg import *\nfrom .impl import Foo\n",
                "pkg/inner/impl.py": "class Foo:\n    pass\n",
                "pkg/sub.py": "def sub_helper():\n    pass\n",
                "app.py": "from pkg import Foo, Missing\n",
                "star.py": "from pkg import *\n",
            }
        )
        chain = ["pkg/__init__.py", "pkg/inner/__init__.py"]
        self.assertEqual(
            edges["app.py|pkg/inner/impl.py"],
            import_edge("app.py", "pkg/inner/impl.py", ["Foo"], reexports={"Foo": chain}),
        )
        self.assertEqual(edges["app.py|pkg/__init__.py"]["imports"], ["Missing"])
        self.assertEqual(
            sorted(key for key in edges if key.startswith("star.py|")),
            ["star.py|pkg/__init__.py", "star.py|pkg/inner/impl.py", "star.py|pkg/sub.py"],
        )
        self.assertEqual(edges["star.py|pkg/inner/impl.py"]["reexports"], {"Foo": chain})


class CodeHashTests(unittest.TestCase):
    def test_code_hash_ignores_docstrings_comments_and_formatting_but_hash_tracks_them(self):
        v1 = (
            '"""Module doc v1"""\n\n'
            "RATE = 1 + 2\n\n"
            "class Box:\n"
            '    """Class doc v1"""\n'
            "    def run(self, x):\n"
            '        """Method doc v1"""\n'
            "        return x + 1\n\n"
            "    def stub(self):\n"
            '        """Stub doc v1"""\n\n'
            "def helper(n):\n"
            '    """Helper doc v1"""\n'
            "    return n * 2\n"
        )
        v2 = (
            '"""Module doc v2\nmultiline"""\n'
            "# leading comment\n"
            "RATE = (1 + 2)  # inline comment\n\n\n"
            "class Box:\n"
            '    """Class doc v2"""\n'
            "    def run(self, x):  # comment\n"
            '        """Method doc v2"""\n'
            "        return (x + 1)\n\n"
            "    def stub(self):\n"
            "        pass\n\n"
            "def helper(n):\n"
            "    return n * 2\n"
        )
        v3 = v1.replace("return n * 2", "return n * 3").replace("RATE = 1 + 2", "RATE = 1 + 3")

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            mod = root / "mod.py"
            mod.write_text(v1, encoding="utf-8")
            n1 = ae.analyze(root)["nodes"]["mod.py"]
            mod.write_text(v2, encoding="utf-8")
            n2 = ae.analyze(root)["nodes"]["mod.py"]
            mod.write_text(v3, encoding="utf-8")
            n3 = ae.analyze(root)["nodes"]["mod.py"]

        self.assertNotEqual(n1["hash"], n2["hash"])
        self.assertEqual(n1["codeHash"], n2["codeHash"])
        self.assertNotEqual(n1["codeHash"], n3["codeHash"])
        self.assertEqual(n1["constantCodeHashes"]["RATE"], n2["constantCodeHashes"]["RATE"])
        self.assertNotEqual(n1["constantCodeHashes"]["RATE"], n3["constantCodeHashes"]["RATE"])

        for sym in ("Box", "Box.run", "Box.stub", "helper"):
            self.assertNotEqual(n1["symbols"][sym]["hash"], n2["symbols"][sym]["hash"])
            self.assertEqual(n1["symbols"][sym]["codeHash"], n2["symbols"][sym]["codeHash"])

        self.assertEqual(n1["symbols"]["Box"]["codeHash"], n3["symbols"]["Box"]["codeHash"])
        self.assertNotEqual(n1["symbols"]["helper"]["codeHash"], n3["symbols"]["helper"]["codeHash"])

    def test_unparsable_module_omits_code_hash(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "broken.py").write_text("def oops(:\n", encoding="utf-8")
            node = ae.analyze(root)["nodes"]["broken.py"]

        self.assertNotIn("codeHash", node)
        self.assertEqual(node["constantCodeHashes"], {})


if __name__ == "__main__":
    unittest.main()
