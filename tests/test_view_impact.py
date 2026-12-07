import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import analysis_engine as ae
import view_impact


def module(file_hash, symbols=None, constants=None):
    return {
        "hash": file_hash,
        "symbols": {name: {"hash": digest} for name, digest in (symbols or {}).items()},
        "constants": dict(constants or {}),
    }


def unparsed(file_hash):
    return {"hash": file_hash, "symbols": {}, "constants": {}, "parseError": "m.py:9: invalid syntax"}


def analyzed_index(base_files, current_files, *, raw_impacts=False):
    with tempfile.TemporaryDirectory() as base_dir, tempfile.TemporaryDirectory() as current_dir:
        for root, files in ((base_dir, base_files), (current_dir, current_files)):
            for relpath, text in files.items():
                target = Path(root) / relpath
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text, encoding="utf-8")
        return view_impact.ChangeIndex(
            ae.analyze(Path(current_dir)), ae.analyze(Path(base_dir)), raw_impacts=raw_impacts
        )

def edge(source, target, names=(), type_only=False, reexports=None):
    result = {"source": source, "target": target, "imports": list(names), "typeOnly": type_only}
    if reexports:
        result["reexports"] = reexports
    return result


def graph(nodes, edges=()):
    return {"nodes": nodes, "edges": {f"{e['source']}|{e['target']}": e for e in edges}}


def change_index(base_nodes, current_nodes, edges=()):
    return view_impact.ChangeIndex(graph(current_nodes, edges), graph(base_nodes))


class EvidenceChangeTests(unittest.TestCase):
    def test_symbol_evidence_takes_the_symbol_status(self):
        index = change_index(
            {"a.py": module("1", {"f": "x", "g": "y"})},
            {"a.py": module("2", {"f": "x2", "h": "z"})},
        )
        self.assertEqual(index.evidence_change("a.py", "f"), {"status": "modified", "scope": "symbol"})
        self.assertEqual(index.evidence_change("a.py", "g"), {"status": "removed", "scope": "symbol"})
        self.assertEqual(index.evidence_change("a.py", "h"), {"status": "added", "scope": "symbol"})

    def test_unchanged_symbol_in_a_changed_module_has_no_change(self):
        index = change_index(
            {"a.py": module("1", {"f": "x", "g": "y"})},
            {"a.py": module("2", {"f": "x", "g": "y2"})},
        )
        self.assertIsNone(index.evidence_change("a.py", "f"))
        self.assertEqual(index.evidence_change("a.py", "g"), {"status": "modified", "scope": "symbol"})

    def test_path_only_evidence_uses_the_module_status_with_module_scope(self):
        index = change_index(
            {"a.py": module("1"), "old.py": module("3"), "same.py": module("s")},
            {"a.py": module("2"), "new.py": module("4"), "same.py": module("s")},
        )
        self.assertEqual(index.evidence_change("a.py", ""), {"status": "modified", "scope": "module"})
        self.assertEqual(index.evidence_change("new.py", ""), {"status": "added", "scope": "module"})
        self.assertEqual(index.evidence_change("old.py", ""), {"status": "removed", "scope": "module"})
        self.assertIsNone(index.evidence_change("same.py", ""))

    def test_non_python_evidence_has_no_change(self):
        index = change_index({"a.py": module("1")}, {"a.py": module("2")})
        self.assertIsNone(index.evidence_change("README.md", ""))
        self.assertIsNone(index.evidence_change("README.md", "Intro"))

    def test_removed_module_marks_its_symbols_removed(self):
        index = change_index({"old.py": module("1", {"f": "x"})}, {})
        self.assertEqual(index.evidence_change("old.py", "f"), {"status": "removed", "scope": "symbol"})

    def test_symbol_evidence_in_a_module_that_did_not_parse_takes_the_module_status(self):
        parsed = module("1", {"Order": "x"})
        broken_now = change_index({"m.py": parsed}, {"m.py": unparsed("2")})
        broken_before = change_index({"m.py": unparsed("2")}, {"m.py": parsed})
        removed = change_index({"m.py": unparsed("2")}, {})
        unchanged = change_index({"m.py": unparsed("2")}, {"m.py": unparsed("2")})

        modified = {"status": "modified", "scope": "module"}
        self.assertEqual(broken_now.evidence_change("m.py", "Order"), modified)
        self.assertEqual(broken_before.evidence_change("m.py", "Order"), modified)
        self.assertEqual(removed.evidence_change("m.py", "Order"), {"status": "removed", "scope": "module"})
        self.assertIsNone(unchanged.evidence_change("m.py", "Order"))

    def test_method_change_marks_its_class_modified(self):
        with tempfile.TemporaryDirectory() as base_dir, tempfile.TemporaryDirectory() as current_dir:
            source = "class Foo:\n    def bar(self):\n        return {}\n\n\ndef other():\n    return 0\n"
            (Path(base_dir) / "mod.py").write_text(source.format(1), encoding="utf-8")
            (Path(current_dir) / "mod.py").write_text(source.format(2), encoding="utf-8")
            index = view_impact.ChangeIndex(ae.analyze(Path(current_dir)), ae.analyze(Path(base_dir)))
        self.assertEqual(index.evidence_change("mod.py", "Foo"), {"status": "modified", "scope": "symbol"})
        self.assertEqual(index.evidence_change("mod.py", "Foo.bar"), {"status": "modified", "scope": "symbol"})
        self.assertIsNone(index.evidence_change("mod.py", "other"))

    def test_changed_modules_lists_hash_or_presence_differences(self):
        index = change_index(
            {"a.py": module("1"), "old.py": module("3"), "same.py": module("s")},
            {"a.py": module("2"), "new.py": module("4"), "same.py": module("s")},
        )
        self.assertEqual(index.changed_modules, ["a.py", "new.py", "old.py"])


def impact(via, names=(), scope="symbol", through=()):
    return {"via": via, "through": list(through), "names": list(names), "scope": scope}


class EvidenceImpactsTests(unittest.TestCase):
    def test_import_of_a_changed_symbol_is_symbol_scope(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"foo": "x", "bar": "y"})},
            {"m.py": module("m"), "d.py": module("2", {"foo": "x2", "bar": "y"})},
            [edge("m.py", "d.py", ["foo"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", ["foo"])])

    def test_import_of_an_unchanged_sibling_is_not_an_impact(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"foo": "x", "bar": "y"})},
            {"m.py": module("m"), "d.py": module("2", {"foo": "x", "bar": "y2"})},
            [edge("m.py", "d.py", ["foo"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_import_from_a_changed_module_that_did_not_parse_is_module_scope_without_names(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"Order": "x"})},
            {"m.py": module("m"), "d.py": unparsed("2")},
            [edge("m.py", "d.py", ["Order"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", scope="module")])

    def test_type_only_edge_is_ignored(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"foo": "x"})},
            {"m.py": module("m"), "d.py": module("2", {"foo": "x2"})},
            [edge("m.py", "d.py", ["foo"], type_only=True)],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_reexported_name_takes_its_chain_as_through(self):
        chain = ["shop/__init__.py", "shop/payments/__init__.py"]
        same = {"m.py": module("m"), chain[0]: module("s"), chain[1]: module("p")}
        index = change_index(
            {**same, "shop/payments/refund.py": module("1", {"refund_order": "x"})},
            {**same, "shop/payments/refund.py": module("2", {"refund_order": "x2"})},
            [
                edge("m.py", "shop/payments/refund.py", ["refund_order"], reexports={"refund_order": chain}),
                edge(chain[0], chain[1], ["refund_order"]),
                edge(chain[1], "shop/payments/refund.py", ["refund_order"]),
            ],
        )
        self.assertEqual(
            index.evidence_impacts("m.py"), [impact("shop/payments/refund.py", ["refund_order"], through=chain)]
        )

    def test_reexported_unchanged_symbol_of_a_changed_module_is_not_an_impact(self):
        same = {"admin.py": module("a"), "orders/__init__.py": module("o")}
        index = change_index(
            {**same, "orders/service.py": module("1", {"cancel_order": "c", "place_order": "p"})},
            {**same, "orders/service.py": module("2", {"cancel_order": "c", "place_order": "p2"})},
            [
                edge(
                    "admin.py",
                    "orders/service.py",
                    ["cancel_order"],
                    reexports={"cancel_order": ["orders/__init__.py"]},
                ),
                edge("orders/__init__.py", "orders/service.py", ["cancel_order", "place_order"]),
            ],
        )
        self.assertEqual(index.evidence_impacts("admin.py"), [])

    def test_module_import_without_names_is_module_scope(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"foo": "x"})},
            {"m.py": module("m"), "d.py": module("2", {"foo": "x2"})},
            [edge("m.py", "d.py")],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", scope="module")])

    def test_star_import_takes_the_changed_names(self):
        index = change_index(
            {
                "m.py": module("m"),
                "d.py": module("1", {"foo": "x", "gone": "g", "Cls": "c", "Cls.run": "r", "same": "s"}),
            },
            {
                "m.py": module("m"),
                "d.py": module("2", {"foo": "x2", "Cls": "c2", "Cls.run": "r2", "same": "s"}),
            },
            [edge("m.py", "d.py", ["*"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", ["Cls", "foo", "gone"])])

    def test_star_import_of_top_level_code_change_is_module_scope(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"foo": "x"})},
            {"m.py": module("m"), "d.py": module("2", {"foo": "x"})},
            [edge("m.py", "d.py", ["*"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", scope="module")])

    def test_import_of_a_name_the_module_neither_defines_nor_assigns_is_module_scope(self):
        index = change_index(
            {"m.py": module("m"), "models.py": module("1", {"Order": "o"})},
            {"m.py": module("m"), "models.py": module("2", {"Order": "o"})},
            [edge("m.py", "models.py", ["TAX_RATE"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("models.py", scope="module")])

    def test_changed_constant_import_is_symbol_scope(self):
        index = analyzed_index(
            {"models.py": "TAX_RATE = 0.1\nVERSION = 1\n", "m.py": "from models import TAX_RATE\n"},
            {"models.py": "TAX_RATE = 0.2\nVERSION = 1\n", "m.py": "from models import TAX_RATE\n"},
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("models.py", ["TAX_RATE"])])

    def test_unchanged_constant_of_a_changed_module_is_not_an_impact(self):
        importer = "from models import KST, Kind\n"
        index = analyzed_index(
            {"models.py": "KST = 9\nKind = int\n\ndef total():\n    return 1\n", "m.py": importer},
            {"models.py": "KST = 9\nKind = int\n\ndef total():\n    return 2\n", "m.py": importer},
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_added_and_removed_constant_imports_are_symbol_scope(self):
        importer = "from models import NEW, OLD\n"
        index = analyzed_index(
            {"models.py": "OLD = 1\n", "m.py": importer},
            {"models.py": "NEW = 2\n", "m.py": importer},
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("models.py", ["NEW", "OLD"])])

    def test_name_bound_another_way_stays_module_scope(self):
        importer = "from models import KEY\n"
        index = analyzed_index(
            {"models.py": "for KEY in (1,):\n    pass\n", "m.py": importer},
            {"models.py": "for KEY in (2,):\n    pass\n", "m.py": importer},
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("models.py", scope="module")])

    def test_star_import_takes_the_changed_constants(self):
        importer = "from models import *\n"
        index = analyzed_index(
            {"models.py": "RATE = 1\nSAME = 2\n", "m.py": importer},
            {"models.py": "RATE = 3\nSAME = 2\n", "m.py": importer},
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("models.py", ["RATE"])])

    def test_removed_symbol_import_stays_symbol_scope(self):
        index = change_index(
            {"m.py": module("m"), "d.py": module("1", {"foo": "x", "bar": "y"})},
            {"m.py": module("m"), "d.py": module("2", {"bar": "y"})},
            [edge("m.py", "d.py", ["foo"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", ["foo"])])

    def test_submodule_import_does_not_spread_to_siblings(self):
        same = {"m.py": module("m"), "pkg/__init__.py": module("i"), "pkg/sub.py": module("s")}
        index = change_index(
            {**same, "pkg/other.py": module("1", {"X": "x"})},
            {**same, "pkg/other.py": module("2", {"X": "x2"})},
            [edge("m.py", "pkg/sub.py"), edge("pkg/__init__.py", "pkg/other.py", ["X"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_package_import_reaches_a_changed_init_and_what_it_reexports(self):
        same = {"m.py": module("m")}
        index = change_index(
            {**same, "pkg/__init__.py": module("1"), "pkg/other.py": module("1", {"X": "x"})},
            {**same, "pkg/__init__.py": module("2"), "pkg/other.py": module("2", {"X": "x2"})},
            [edge("m.py", "pkg/__init__.py"), edge("pkg/__init__.py", "pkg/other.py", ["X"])],
        )
        self.assertEqual(
            index.evidence_impacts("m.py"),
            [
                impact("pkg/__init__.py", scope="module"),
                impact("pkg/other.py", scope="module", through=["pkg/__init__.py"]),
            ],
        )

    def test_plain_package_import_spreads_at_module_scope(self):
        same = {"m.py": module("m"), "pkg/__init__.py": module("i")}
        index = change_index(
            {**same, "pkg/other.py": module("1", {"X": "x"})},
            {**same, "pkg/other.py": module("2", {"X": "x2"})},
            [edge("m.py", "pkg/__init__.py"), edge("pkg/__init__.py", "pkg/other.py", ["X"])],
        )
        self.assertEqual(
            index.evidence_impacts("m.py"),
            [impact("pkg/other.py", scope="module", through=["pkg/__init__.py"])],
        )

    def test_reexported_submodule_spreads_at_module_scope(self):
        same = {"m.py": module("m"), "pkg/__init__.py": module("i")}
        edges = [edge("pkg/__init__.py", "pkg/impl/helpers.py")]
        base = {**same, "pkg/impl/helpers.py": module("1", {"f": "x"})}
        current = {**same, "pkg/impl/helpers.py": module("2", {"f": "x2"})}
        index = change_index(base, current, [edge("m.py", "pkg/impl/helpers.py"), *edges])
        self.assertEqual(index.evidence_impacts("m.py"), [impact("pkg/impl/helpers.py", scope="module")])
        index = change_index(base, current, [edge("m.py", "pkg/__init__.py", ["other"]), *edges])
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_alias_that_breaks_the_name_chain_has_no_impact(self):
        same = {"m.py": module("m"), "pkg/__init__.py": module("i")}
        index = change_index(
            {**same, "pkg/sub.py": module("1", {"Foo": "x"})},
            {**same, "pkg/sub.py": module("2", {"Foo": "x2"})},
            [edge("m.py", "pkg/__init__.py", ["Bar"]), edge("pkg/__init__.py", "pkg/sub.py", ["Foo"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_init_constant_import_does_not_reach_changed_siblings(self):
        same = {"m.py": module("m"), "pkg/__init__.py": module("i")}
        index = change_index(
            {**same, "pkg/sub.py": module("1", {"Foo": "x"})},
            {**same, "pkg/sub.py": module("2", {"Foo": "x2"})},
            [edge("m.py", "pkg/__init__.py", ["VERSION"]), edge("pkg/__init__.py", "pkg/sub.py", ["Foo"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])

    def test_reexported_name_whose_chain_has_a_changed_init_is_not_a_constant(self):
        same = {"m.py": module("m"), "pkg/sub.py": module("s", {"Foo": "x"})}
        edges = [
            edge("m.py", "pkg/sub.py", ["Foo"], reexports={"Foo": ["pkg/__init__.py"]}),
            edge("pkg/__init__.py", "pkg/sub.py", ["Foo"]),
        ]
        index = change_index(
            {**same, "pkg/__init__.py": module("1")}, {**same, "pkg/__init__.py": module("2")}, edges
        )
        self.assertEqual(index.evidence_impacts("m.py"), [])
        index = change_index(
            {**same, "pkg/__init__.py": module("1")},
            {**same, "pkg/__init__.py": module("2")},
            [edge("m.py", "pkg/__init__.py", ["VERSION"]), *edges],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("pkg/__init__.py", scope="module")])

    def test_init_import_cycle_terminates(self):
        same = {
            "m.py": module("m"),
            "pkg/__init__.py": module("p"),
            "pkg/inner/__init__.py": module("i"),
            "pkg/sub.py": module("s"),
        }
        index = change_index(
            {**same, "pkg/inner/impl.py": module("1", {"Foo": "x"})},
            {**same, "pkg/inner/impl.py": module("2", {"Foo": "x2"})},
            [
                edge("m.py", "pkg/__init__.py"),
                edge("pkg/__init__.py", "pkg/inner/__init__.py", ["*"]),
                edge("pkg/__init__.py", "pkg/sub.py", ["*"]),
                edge("pkg/inner/__init__.py", "pkg/__init__.py", ["*"]),
                edge("pkg/inner/__init__.py", "pkg/inner/impl.py", ["Foo"]),
            ],
        )
        self.assertEqual(
            index.evidence_impacts("m.py"),
            [impact("pkg/inner/impl.py", scope="module", through=["pkg/__init__.py", "pkg/inner/__init__.py"])],
        )

    def test_path_only_init_evidence_reaches_its_reexported_change(self):
        same = {"pkg/__init__.py": module("i")}
        index = change_index(
            {**same, "pkg/sub.py": module("1", {"Foo": "x"})},
            {**same, "pkg/sub.py": module("2", {"Foo": "x2"})},
            [edge("pkg/__init__.py", "pkg/sub.py", ["Foo"])],
        )
        self.assertIsNone(index.evidence_change("pkg/__init__.py", ""))
        self.assertEqual(index.evidence_impacts("pkg/__init__.py"), [impact("pkg/sub.py", ["Foo"])])

    def test_path_only_init_evidence_follows_nested_init_files(self):
        same = {"pkg/__init__.py": module("i"), "pkg/inner/__init__.py": module("n")}
        index = change_index(
            {**same, "pkg/inner/impl.py": module("1", {"Foo": "x", "Bar": "y"})},
            {**same, "pkg/inner/impl.py": module("2", {"Foo": "x2", "Bar": "y2"})},
            [
                edge("pkg/__init__.py", "pkg/inner/__init__.py", ["Foo"]),
                edge("pkg/inner/__init__.py", "pkg/inner/impl.py", ["Bar", "Foo"]),
            ],
        )
        self.assertEqual(
            index.evidence_impacts("pkg/__init__.py"),
            [impact("pkg/inner/impl.py", ["Foo"], through=["pkg/inner/__init__.py"])],
        )

    def test_two_routes_to_one_module_merge(self):
        same = {"m.py": module("m"), "pkg/__init__.py": module("p"), "q/__init__.py": module("q")}
        index = change_index(
            {**same, "d.py": module("1", {"foo": "f", "bar": "b"})},
            {**same, "d.py": module("2", {"foo": "f2", "bar": "b2"})},
            [
                edge("m.py", "pkg/__init__.py"),
                edge("m.py", "d.py", ["bar", "foo"], reexports={"bar": ["q/__init__.py"]}),
                edge("pkg/__init__.py", "d.py", ["bar"]),
                edge("q/__init__.py", "d.py", ["bar"]),
            ],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("d.py", ["bar", "foo"], scope="module")])

    def test_impacts_are_sorted_by_via(self):
        same = {"m.py": module("m")}
        index = change_index(
            {**same, "z.py": module("1", {"f": "x"}), "b.py": module("1", {"f": "x"})},
            {**same, "z.py": module("2", {"f": "x2"}), "b.py": module("2", {"f": "x2"})},
            [edge("m.py", "z.py", ["f"]), edge("m.py", "b.py", ["f"])],
        )
        self.assertEqual(index.evidence_impacts("m.py"), [impact("b.py", ["f"]), impact("z.py", ["f"])])

    def test_evidence_outside_the_current_graph_has_no_impacts(self):
        index = change_index(
            {"old.py": module("1"), "d.py": module("1", {"foo": "x"})},
            {"d.py": module("2", {"foo": "x2"})},
        )
        self.assertEqual(index.evidence_impacts("old.py"), [])
        self.assertEqual(index.evidence_impacts("README.md"), [])


def fixture_index():
    same = {"api/routes.py": module("r", {"create_order": "c"})}
    base = {
        **same,
        "orders/service.py": module("1", {"place_order": "p", "cancel_order": "c"}),
        "orders/models.py": module("1", {"Order": "o"}, {"TAX_RATE": "t"}),
        "inventory/reserve.py": module("1", {"reserve": "r"}),
    }
    current = {
        **same,
        "orders/service.py": module("2", {"place_order": "p2", "cancel_order": "c"}),
        "orders/models.py": module("2", {"Order": "o"}, {"TAX_RATE": "t2"}),
        "utils/retry.py": module("1", {"retry": "r"}),
    }
    edges = [
        edge("api/routes.py", "orders/service.py", ["place_order"]),
        edge("api/routes.py", "orders/models.py", ["TAX_RATE"]),
    ]
    return change_index(base, current, edges)


def fixture_views():
    return {
        "sequence": [
            {
                "name": "place-order",
                "steps": [
                    {"path": "api/routes.py", "symbol": "create_order"},
                    {"path": "orders/service.py", "symbol": "place_order"},
                    {"path": "inventory/reserve.py", "symbol": "reserve"},
                ],
            }
        ],
        "domain": [
            {
                "name": "orders",
                "nodes": [
                    {"id": "order", "path": "orders/models.py", "symbol": "Order"},
                    {"id": "service", "path": "orders/service.py"},
                ],
                "relationships": [{"path": "orders/service.py", "symbol": "place_order"}],
            }
        ],
        "state": [
            {
                "name": "lifecycle",
                "nodes": [{"id": "new", "path": "README.md"}],
                "relationships": [{"path": "api/routes.py", "symbol": "create_order"}],
            }
        ],
        "context": [],
        "dataflow": [],
    }


class AnnotateViewsTests(unittest.TestCase):
    def test_item_with_a_direct_change_gets_no_impacts(self):
        index = change_index(
            {"m.py": module("1", {"f": "x"}), "d.py": module("1", {"foo": "y"})},
            {"m.py": module("2", {"f": "x2"}), "d.py": module("2", {"foo": "y2"})},
            [edge("m.py", "d.py", ["foo"])],
        )
        views = {"sequence": [{"name": "flow", "steps": [{"path": "m.py", "symbol": "f"}]}]}
        view_impact.annotate_views(index, views)
        step = views["sequence"][0]["steps"][0]
        self.assertEqual(step["change"], {"status": "modified", "scope": "symbol"})
        self.assertNotIn("impacts", step)

    def test_items_without_change_or_impact_get_no_keys(self):
        views = fixture_views()
        view_impact.annotate_views(fixture_index(), views)
        untouched = [
            views["domain"][0]["nodes"][0],
            views["state"][0]["nodes"][0],
        ]
        for item in untouched:
            self.assertNotIn("change", item)
            self.assertNotIn("impacts", item)
        self.assertEqual(
            views["state"][0]["relationships"][0]["impacts"],
            [impact("orders/models.py", ["TAX_RATE"]), impact("orders/service.py", ["place_order"])],
        )

    def test_module_views_split_direct_indirect_and_referenced(self):
        views = fixture_views()
        module_views = view_impact.annotate_views(fixture_index(), views)
        self.assertEqual(
            module_views,
            {
                "inventory/reserve.py": {"direct": ["sequence:place-order"], "indirect": [], "referenced": []},
                "orders/models.py": {
                    "direct": [],
                    "indirect": ["sequence:place-order", "state:lifecycle"],
                    "referenced": ["domain:orders"],
                },
                "orders/service.py": {
                    "direct": ["domain:orders", "sequence:place-order"],
                    "indirect": ["state:lifecycle"],
                    "referenced": [],
                },
                "utils/retry.py": {"direct": [], "indirect": [], "referenced": []},
            },
        )
        steps = views["sequence"][0]["steps"]
        self.assertEqual(steps[1]["change"], {"status": "modified", "scope": "symbol"})
        self.assertEqual(steps[2]["change"], {"status": "removed", "scope": "symbol"})
        self.assertEqual(
            views["domain"][0]["nodes"][1]["change"], {"status": "modified", "scope": "module"}
        )

    def test_view_citing_only_unchanged_symbols_of_a_changed_module_is_referenced(self):
        index = change_index(
            {"models.py": module("1", {"Order": "o"})}, {"models.py": module("2", {"Order": "o"})}
        )
        views = {"domain": [{"name": "orders", "nodes": [{"path": "models.py", "symbol": "Order"}], "relationships": []}]}
        self.assertEqual(
            view_impact.annotate_views(index, views),
            {"models.py": {"direct": [], "indirect": [], "referenced": ["domain:orders"]}},
        )

    def test_changed_init_on_an_impact_chain_is_indirect(self):
        unchanged = {"m.py": module("m")}
        index = change_index(
            {**unchanged, "gov/__init__.py": module("1"), "gov/rules.py": module("1", {"rule": "r"})},
            {**unchanged, "gov/__init__.py": module("2"), "gov/rules.py": module("2", {"rule": "r2"})},
            [
                edge("m.py", "gov/rules.py", ["rule"], reexports={"rule": ["gov/__init__.py"]}),
                edge("gov/__init__.py", "gov/rules.py", ["rule"]),
            ],
        )
        views = {"sequence": [{"name": "flow", "steps": [{"path": "m.py"}]}]}
        indirect = {"direct": [], "indirect": ["sequence:flow"], "referenced": []}
        self.assertEqual(
            view_impact.annotate_views(index, views), {"gov/__init__.py": indirect, "gov/rules.py": indirect}
        )

    def test_unreached_module_has_empty_lists(self):
        index = change_index({}, {"retry.py": module("1", {"retry": "r"})})
        views = {"sequence": [{"name": "flow", "steps": [{"path": "README.md"}]}]}
        self.assertEqual(
            view_impact.annotate_views(index, views),
            {"retry.py": {"direct": [], "indirect": [], "referenced": []}},
        )


class AstCodeImpactsTests(unittest.TestCase):
    def test_docstring_comment_and_formatting_edits_do_not_trigger_indirect_impacts(self):
        base_target = (
            '"""Mod v1"""\n'
            "RATE = 1 + 2\n\n"
            "class Service:\n"
            '    """Svc v1"""\n'
            "    def run(self):\n"
            '        """Run v1"""\n'
            "        return 1\n\n"
            "def helper():\n"
            '    """Helper v1"""\n'
            "    return 2\n"
        )
        cur_target = (
            '"""Mod v2"""\n'
            "# edited comment\n"
            "RATE = (1 + 2)\n\n\n"
            "class Service:\n"
            '    """Svc v2"""\n'
            "    def run(self):\n"
            '        """Run v2"""\n'
            "        return 1\n\n"
            "def helper():\n"
            '    """Helper v2"""\n'
            "    return 2\n"
        )
        importers = {
            "use_fn.py": "from target import helper\n",
            "use_cls.py": "from target import Service\n",
            "use_const.py": "from target import RATE\n",
            "use_mod.py": "import target\n",
            "use_star.py": "from target import *\n",
        }
        default_index = analyzed_index(
            {"target.py": base_target, **importers},
            {"target.py": cur_target, **importers},
        )
        self.assertEqual(
            default_index.evidence_change("target.py", "helper"),
            {"status": "modified", "scope": "symbol"},
        )
        self.assertEqual(
            default_index.evidence_change("target.py", "Service"),
            {"status": "modified", "scope": "symbol"},
        )
        self.assertEqual(
            default_index.evidence_change("target.py", ""),
            {"status": "modified", "scope": "module"},
        )
        for mod in importers:
            self.assertEqual(default_index.evidence_impacts(mod), [], mod)

        raw_index = analyzed_index(
            {"target.py": base_target, **importers},
            {"target.py": cur_target, **importers},
            raw_impacts=True,
        )
        self.assertEqual(raw_index.evidence_impacts("use_fn.py"), [impact("target.py", ["helper"])])
        self.assertEqual(raw_index.evidence_impacts("use_cls.py"), [impact("target.py", ["Service"])])
        self.assertEqual(raw_index.evidence_impacts("use_const.py"), [impact("target.py", ["RATE"])])
        self.assertEqual(raw_index.evidence_impacts("use_mod.py"), [impact("target.py", scope="module")])
        self.assertEqual(
            raw_index.evidence_impacts("use_star.py"),
            [impact("target.py", ["RATE", "Service", "helper"])],
        )

    def test_mixed_docstring_and_code_edits_only_propagate_code_changes(self):
        base_target = (
            "def helper():\n"
            '    """Doc v1"""\n'
            "    return 1\n\n"
            "def other():\n"
            "    return 10\n"
        )
        cur_target = (
            "def helper():\n"
            '    """Doc v2"""\n'
            "    return 1\n\n"
            "def other():\n"
            "    return 20\n"
        )
        files_base = {
            "target.py": base_target,
            "use_helper.py": "from target import helper\n",
            "use_other.py": "from target import other\n",
            "use_star.py": "from target import *\n",
        }
        files_cur = {**files_base, "target.py": cur_target}
        index = analyzed_index(files_base, files_cur)

        self.assertEqual(index.evidence_impacts("use_helper.py"), [])
        self.assertEqual(index.evidence_impacts("use_other.py"), [impact("target.py", ["other"])])
        self.assertEqual(index.evidence_impacts("use_star.py"), [impact("target.py", ["other"])])

    def test_init_with_docstring_only_edit_still_forwards_reexported_code_change(self):
        base = {
            "pkg/__init__.py": '"""Pkg v1"""\nfrom .models import Order\n',
            "pkg/models.py": "class Order:\n    def total(self):\n        return 1\n",
            "app.py": "from pkg import Order\n",
            "pkg_user.py": "import pkg\n",
        }
        cur = {
            **base,
            "pkg/__init__.py": '"""Pkg v2"""\nfrom .models import Order\n',
            "pkg/models.py": "class Order:\n    def total(self):\n        return 2\n",
        }
        index = analyzed_index(base, cur)
        self.assertEqual(
            index.evidence_impacts("app.py"),
            [impact("pkg/models.py", ["Order"], through=["pkg/__init__.py"])],
        )
        self.assertEqual(
            index.evidence_impacts("pkg_user.py"),
            [impact("pkg/models.py", scope="module", through=["pkg/__init__.py"])],
        )


if __name__ == "__main__":
    unittest.main()
