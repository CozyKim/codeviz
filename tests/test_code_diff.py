import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import analysis_engine as ae
import code_diff

BASE_MODULE = '''"""Order helpers.

Old details."""


def body_changed(item):
    return item


def removed_fn():
    return "gone"


def moves():
    return "same text"


def doc_changed():
    """Old doc."""
    return 1


def stays():
    return "unchanged"
'''

CURRENT_MODULE = '''"""Order helpers.

New details."""


def added_fn():
    value = "new"
    return value


def body_changed(item):
    return item.strip()


def moves():
    return "same text"


def doc_changed():
    """New doc."""
    return 1


def stays():
    return "unchanged"
'''


def git(root, *args):
    return subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True
    ).stdout.strip()


def init_repo(root):
    git(root, "init")
    git(root, "config", "user.email", "t@example.com")
    git(root, "config", "user.name", "Tester")


def commit_all(root):
    git(root, "add", ".")
    git(root, "commit", "-m", "snapshot")
    return git(root, "rev-parse", "HEAD")


class FileLinesTests(unittest.TestCase):
    def test_trailing_newline_adds_no_empty_line(self):
        self.assertEqual(ae.file_lines(b"a\nb\n", "m.py"), [(1, "a"), (2, "b")])
        self.assertEqual(ae.file_lines(b"a\r\nb", "m.py"), [(1, "a"), (2, "b")])

    def test_empty_file_has_no_lines(self):
        self.assertEqual(ae.file_lines(b"", "m.py"), [])

    def test_lines_split_like_ast_numbering_not_on_form_feeds(self):
        self.assertEqual(ae.file_lines(b"a\x0cb\rc\n", "m.py"), [(1, "a\x0cb"), (2, "c")])


class DiffRowsTests(unittest.TestCase):
    def test_replace_emits_all_removals_before_all_additions(self):
        old = [(1, "keep"), (2, "a"), (3, "b"), (4, "tail")]
        new = [(1, "keep"), (2, "x"), (3, "y"), (4, "z"), (5, "tail")]

        self.assertEqual(
            code_diff.diff_rows(old, new),
            [
                [" ", 1, 1, "keep"],
                ["-", 2, None, "a"],
                ["-", 3, None, "b"],
                ["+", None, 2, "x"],
                ["+", None, 3, "y"],
                ["+", None, 4, "z"],
                [" ", 4, 5, "tail"],
            ],
        )

    def test_equal_rows_carry_both_line_numbers_after_a_shift(self):
        old = [(10, "a"), (11, "b")]
        new = [(20, "inserted"), (21, "a"), (22, "b")]

        self.assertEqual(
            code_diff.diff_rows(old, new),
            [["+", None, 20, "inserted"], [" ", 10, 21, "a"], [" ", 11, 22, "b"]],
        )

    def test_one_empty_side_yields_only_additions_or_only_removals(self):
        lines = [(1, "a"), (2, "b")]
        self.assertEqual(
            code_diff.diff_rows([], lines),
            [["+", None, 1, "a"], ["+", None, 2, "b"]],
        )
        self.assertEqual(
            code_diff.diff_rows(lines, []),
            [["-", 1, None, "a"], ["-", 2, None, "b"]],
        )
        self.assertEqual(code_diff.diff_rows([], []), [])

    def test_repeated_lines_are_not_treated_as_junk(self):
        old = [(i, "pass") for i in range(1, 300)]
        new = old + [(300, "return")]
        rows = code_diff.diff_rows(old, new)
        self.assertEqual(rows[-1], ["+", None, 300, "return"])
        self.assertEqual({row[0] for row in rows[:-1]}, {" "})


class DocRowsTests(unittest.TestCase):
    def test_equal_descriptions_have_no_diff(self):
        self.assertIsNone(code_diff.doc_rows("Same.\nTwo lines.", "Same.\nTwo lines."))
        self.assertIsNone(code_diff.doc_rows("", ""))

    def test_changed_description_is_a_line_diff_from_old_to_new(self):
        self.assertEqual(
            code_diff.doc_rows("Keep.\nOld.", "Keep.\nNew."),
            [[" ", 1, 1, "Keep."], ["-", 2, None, "Old."], ["+", None, 2, "New."]],
        )

    def test_removed_description_is_all_minus(self):
        self.assertEqual(
            code_diff.doc_rows("Gone.\nToo.", ""),
            [["-", 1, None, "Gone."], ["-", 2, None, "Too."]],
        )


class SymbolChangesTests(unittest.TestCase):
    def test_status_follows_hash_only(self):
        current = {
            "symbols": {
                "same": {"hash": "1", "line": 30},
                "edited": {"hash": "2b", "line": 1},
                "fresh": {"hash": "3", "line": 5},
            }
        }
        base = {
            "symbols": {
                "same": {"hash": "1", "line": 3},
                "edited": {"hash": "2a", "line": 1},
                "dropped": {"hash": "4", "line": 9},
            }
        }

        self.assertEqual(
            code_diff.symbol_changes(current, base),
            {"dropped": "removed", "edited": "modified", "fresh": "added"},
        )

    def test_a_module_on_one_side_only_adds_or_removes_every_symbol(self):
        node = {"symbols": {"a": {"hash": "1"}, "b": {"hash": "2"}}}
        self.assertEqual(
            code_diff.symbol_changes(node, None), {"a": "added", "b": "added"}
        )
        self.assertEqual(
            code_diff.symbol_changes(None, node), {"a": "removed", "b": "removed"}
        )

    def test_either_side_that_did_not_parse_has_no_symbol_changes(self):
        parsed = {"symbols": {"Order": {"hash": "1"}}}
        unparsed = {"symbols": {}, "parseError": "m.py:7: invalid syntax"}
        self.assertEqual(code_diff.symbol_changes(unparsed, parsed), {})
        self.assertEqual(code_diff.symbol_changes(parsed, unparsed), {})
        self.assertEqual(code_diff.symbol_changes(None, unparsed), {})


class ModuleDiffsTests(unittest.TestCase):
    def _project(self, root):
        init_repo(root)
        (root / "orders.py").write_text(BASE_MODULE, encoding="utf-8")
        (root / "gone.py").write_text("def farewell():\n    return 1\n", encoding="utf-8")
        (root / "untouched.py").write_text("def calm():\n    return 0\n", encoding="utf-8")
        revision = commit_all(root)
        (root / "orders.py").write_text(CURRENT_MODULE, encoding="utf-8")
        (root / "gone.py").unlink()
        (root / "created.py").write_text(
            '"""Fresh module."""\n\n\ndef hello():\n    return "hi"\n', encoding="utf-8"
        )
        return revision, ae.analyze(root, revision), ae.analyze(root)

    def test_reports_only_changed_modules_and_symbols(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)

            diffs = code_diff.module_diffs(root, revision, current, base)

            self.assertEqual(sorted(diffs), ["created.py", "gone.py", "orders.py"])
            self.assertEqual(
                {name: entry["status"] for name, entry in diffs["orders.py"]["symbols"].items()},
                {
                    "added_fn": "added",
                    "body_changed": "modified",
                    "doc_changed": "modified",
                    "removed_fn": "removed",
                },
            )

    def test_modified_symbol_rows_use_real_line_numbers_on_both_sides(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)

            symbol = code_diff.module_diffs(root, revision, current, base)["orders.py"][
                "symbols"
            ]["body_changed"]

            self.assertEqual(
                symbol["rows"],
                [
                    [" ", 6, 11, "def body_changed(item):"],
                    ["-", 7, None, "    return item"],
                    ["+", None, 12, "    return item.strip()"],
                ],
            )
            self.assertNotIn("docRows", symbol)

    def test_added_and_removed_symbols_are_all_plus_or_all_minus(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)

            symbols = code_diff.module_diffs(root, revision, current, base)["orders.py"]["symbols"]

            self.assertEqual(
                symbols["added_fn"]["rows"],
                [
                    ["+", None, 6, "def added_fn():"],
                    ["+", None, 7, '    value = "new"'],
                    ["+", None, 8, "    return value"],
                ],
            )
            self.assertEqual(
                symbols["removed_fn"]["rows"],
                [["-", 10, None, "def removed_fn():"], ["-", 11, None, '    return "gone"']],
            )

    def test_symbol_that_only_moved_is_absent(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)

            symbols = code_diff.module_diffs(root, revision, current, base)["orders.py"]["symbols"]

            self.assertNotEqual(
                base["nodes"]["orders.py"]["symbols"]["moves"]["line"],
                current["nodes"]["orders.py"]["symbols"]["moves"]["line"],
            )
            self.assertNotIn("moves", symbols)
            self.assertNotIn("stays", symbols)

    def test_module_and_symbol_doc_changes_are_line_diffs(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)

            entry = code_diff.module_diffs(root, revision, current, base)["orders.py"]

            self.assertEqual(
                entry["doc"],
                [
                    [" ", 1, 1, "Order helpers."],
                    [" ", 2, 2, ""],
                    ["-", 3, None, "Old details."],
                    ["+", None, 3, "New details."],
                ],
            )
            self.assertEqual(
                entry["symbols"]["doc_changed"]["docRows"],
                [["-", 1, None, "Old doc."], ["+", None, 1, "New doc."]],
            )

    def test_doc_is_null_when_docs_match_or_a_side_is_missing(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)
            (root / "orders.py").write_text(
                BASE_MODULE.replace("return item\n", "return item.strip()\n", 1),
                encoding="utf-8",
            )
            current = ae.analyze(root)

            diffs = code_diff.module_diffs(root, revision, current, base)

            self.assertIsNone(diffs["orders.py"]["doc"])
            self.assertIsNone(diffs["created.py"]["doc"])
            self.assertIsNone(diffs["gone.py"]["doc"])

    def test_added_module_is_all_plus_and_removed_module_reads_the_git_blob(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)

            diffs = code_diff.module_diffs(root, revision, current, base)

            created = diffs["created.py"]["symbols"]["hello"]
            self.assertEqual(created["status"], "added")
            self.assertEqual({row[0] for row in created["rows"]}, {"+"})
            self.assertEqual(created["rows"][0], ["+", None, 4, "def hello():"])
            gone = diffs["gone.py"]["symbols"]["farewell"]
            self.assertEqual(gone["status"], "removed")
            self.assertEqual(
                gone["rows"],
                [["-", 1, None, "def farewell():"], ["-", 2, None, "    return 1"]],
            )

    def test_pre_commit_baseline_marks_every_module_added_without_reading_git(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            (root / "only.py").write_text("def solo():\n    return 1\n", encoding="utf-8")
            empty = {"nodes": {}, "edges": {}, "errors": []}

            diffs = code_diff.module_diffs(root, None, ae.analyze(root), empty)

            self.assertEqual(
                diffs["only.py"]["symbols"]["solo"]["rows"],
                [["+", None, 1, "def solo():"], ["+", None, 2, "    return 1"]],
            )

    def test_module_changed_after_the_scan_is_skipped(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            revision, base, current = self._project(root)
            (root / "orders.py").write_text(CURRENT_MODULE + "\n# edited later\n", encoding="utf-8")

            diffs = code_diff.module_diffs(root, revision, current, base)

            self.assertNotIn("orders.py", diffs)
            self.assertIn("created.py", diffs)

    def test_unparsable_side_diffs_its_lines_but_leaves_symbols_doc_and_interface_unknown(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            init_repo(root)
            fine = '"""Orders."""\n\nTAX_RATE = 0.1\n\n\nclass Order:\n    pass\n'
            (root / "breaks.py").write_text(fine, encoding="utf-8")
            (root / "heals.py").write_text(fine + "\ndef broken(:\n", encoding="utf-8")
            revision = commit_all(root)
            (root / "breaks.py").write_text(
                fine.replace("0.1", "0.2") + "\ndef broken(:\n", encoding="utf-8"
            )
            (root / "heals.py").write_text(fine.replace("0.1", "0.2"), encoding="utf-8")

            diffs = code_diff.module_diffs(
                root, revision, ae.analyze(root), ae.analyze(root, revision)
            )

            self.assertEqual(diffs["breaks.py"]["lines"], {"added": 3, "removed": 1})
            self.assertIn(["+", None, 9, "def broken(:"], diffs["breaks.py"]["rows"])
            self.assertEqual(diffs["heals.py"]["lines"], {"added": 1, "removed": 3})
            for path in ("breaks.py", "heals.py"):
                with self.subTest(path=path):
                    self.assertEqual(diffs[path]["symbols"], {})
                    self.assertIsNone(diffs[path]["doc"])
                    self.assertIsNone(diffs[path]["interface"])

    def test_undecodable_source_is_left_out_instead_of_failing_the_payload(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            (root / "raw.py").write_bytes(b"NAME = '\xff'\n")
            empty = {"nodes": {}, "edges": {}, "errors": []}

            self.assertEqual(code_diff.module_diffs(root, None, ae.analyze(root), empty), {})

    def _package_project(self, root):
        init_repo(root)
        package = root / "pkg"
        package.mkdir()
        files = {
            "__init__.py": "",
            "mod.py": "import os\n\n\nclass Foo:\n    def bar(self):\n        return 1\n",
            "body.py": "def work():\n    return 1\n",
            "api.py": "def first():\n    return 1\n",
            "imp.py": "def use():\n    return 1\n",
            "old.py": "TAX = 1\nRATE = 2\n",
        }
        for name, text in files.items():
            (package / name).write_text(text, encoding="utf-8")
        revision = commit_all(root)
        (package / "mod.py").write_text(
            "import os, sys\n\n\nclass Foo:\n    def bar(self):\n        return 2\n",
            encoding="utf-8",
        )
        (package / "body.py").write_text("def work():\n    return 2\n", encoding="utf-8")
        (package / "api.py").write_text(
            "def first():\n    return 1\n\n\ndef second():\n    return 2\n", encoding="utf-8"
        )
        (package / "imp.py").write_text(
            "from pkg import body\n\n\ndef use():\n    return 1\n", encoding="utf-8"
        )
        (package / "old.py").unlink()
        (package / "new.py").write_text("TAX = 1\nRATE = 2\n", encoding="utf-8")
        return code_diff.module_diffs(root, revision, ae.analyze(root), ae.analyze(root, revision))

    def test_module_lines_count_each_file_line_once_with_top_level_code(self):
        with tempfile.TemporaryDirectory() as td:
            diffs = self._package_project(Path(td).resolve())

            entry = diffs["pkg/mod.py"]
            self.assertEqual(entry["lines"], {"added": 2, "removed": 2})
            self.assertIn(["-", 1, None, "import os"], entry["rows"])
            self.assertIn(["+", None, 1, "import os, sys"], entry["rows"])
            self.assertIn([" ", 4, 4, "class Foo:"], entry["rows"])
            self.assertEqual(len(entry["rows"]), 8)

    def test_interface_is_true_only_for_symbol_or_import_edge_changes(self):
        with tempfile.TemporaryDirectory() as td:
            diffs = self._package_project(Path(td).resolve())

            self.assertFalse(diffs["pkg/body.py"]["interface"])
            self.assertFalse(diffs["pkg/mod.py"]["interface"])
            self.assertTrue(diffs["pkg/api.py"]["interface"])
            self.assertTrue(diffs["pkg/imp.py"]["interface"])

    def test_added_and_removed_modules_count_all_lines_and_are_interface_changes(self):
        with tempfile.TemporaryDirectory() as td:
            diffs = self._package_project(Path(td).resolve())

            self.assertEqual(diffs["pkg/new.py"]["lines"], {"added": 2, "removed": 0})
            self.assertEqual(diffs["pkg/old.py"]["lines"], {"added": 0, "removed": 2})
            self.assertEqual(
                diffs["pkg/old.py"]["rows"],
                [["-", 1, None, "TAX = 1"], ["-", 2, None, "RATE = 2"]],
            )
            self.assertTrue(diffs["pkg/new.py"]["interface"])
            self.assertTrue(diffs["pkg/old.py"]["interface"])


SOURCE_MODULE = '''"""Shapes."""


@decorate
def wrapped():
    return 1


class Box:
    def size(self):
        return 2
'''


class SymbolSourceRowsTests(unittest.TestCase):
    def _project(self, root):
        (root / "shapes.py").write_text(SOURCE_MODULE, encoding="utf-8")
        (root / "notes.py").write_text("def hidden():\n    return 0\n", encoding="utf-8")
        graph = ae.analyze(root)
        del graph["nodes"]["notes.py"]
        return graph

    def test_rows_are_the_symbols_numbered_file_lines_from_its_decorator(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            graph = self._project(root)

            self.assertEqual(
                code_diff.symbol_source_rows(root, graph, "shapes.py", "wrapped"),
                [
                    [" ", 4, 4, "@decorate"],
                    [" ", 5, 5, "def wrapped():"],
                    [" ", 6, 6, "    return 1"],
                ],
            )
            self.assertEqual(
                code_diff.symbol_source_rows(root, graph, "shapes.py", "Box.size"),
                [[" ", 10, 10, "    def size(self):"], [" ", 11, 11, "        return 2"]],
            )

    def test_a_path_outside_the_graph_is_not_read(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            graph = self._project(root)

            self.assertIsNone(code_diff.symbol_source_rows(root, graph, "notes.py", "hidden"))
            self.assertIsNone(code_diff.symbol_source_rows(root, graph, "../shapes.py", "wrapped"))

    def test_an_unknown_symbol_has_no_rows(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            graph = self._project(root)

            self.assertIsNone(code_diff.symbol_source_rows(root, graph, "shapes.py", "missing"))

    def test_a_file_changed_after_the_scan_has_no_rows(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            graph = self._project(root)
            (root / "shapes.py").write_text("\n" + SOURCE_MODULE, encoding="utf-8")

            self.assertIsNone(code_diff.symbol_source_rows(root, graph, "shapes.py", "wrapped"))


if __name__ == "__main__":
    unittest.main()
