import hashlib
import http.client
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import analysis_engine
import codeviz
import view_history

FILES = {
    "README.md": "# App\n",
    "src/app/__init__.py": "",
    "src/app/orders.py": "def place():\n    return 1\n\n\ndef cancel():\n    return 0\n",
    "src/app/billing.py": "def charge():\n    return 2\n",
}
PLACE = ("Client", "Orders", "place", "src/app/orders.py", "place")
CHARGE = ("Orders", "Billing", "charge", "src/app/billing.py", "charge")
DOCS = ("Client", "Docs", "read", "README.md", "")
NO_SNAPSHOT_NOTE = "No saved diagram matches this base. Snapshots are recorded on every --refresh."
NO_BASE_COMMIT_NOTE = "There is no diagram history before the first commit."


def orders_domain(icon):
    return {
        "name": "orders",
        "title": "Orders",
        "nodes": [
            {
                "id": "order",
                "kind": "entity",
                "label": "Order",
                "description": "An order.",
                "path": "src/app/orders.py",
                "icon": icon,
            }
        ],
        "relationships": [],
    }


def flow(title, *steps, name="flow"):
    return {
        "name": name,
        "title": title,
        "steps": [
            {"source": s, "target": t, "label": label, "path": path, "symbol": symbol}
            for s, t, label, path, symbol in steps
        ],
    }


class Repo:
    def __init__(self, root):
        self.root = root
        self.write(FILES)

    def write(self, files):
        for relpath, content in files.items():
            target = self.root / relpath
            if content is None:
                target.unlink()
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")

    def edit(self, relpath, old, new):
        target = self.root / relpath
        text = target.read_text(encoding="utf-8")
        assert old in text, (relpath, old)
        target.write_text(text.replace(old, new), encoding="utf-8")

    def git(self, *args):
        return subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
            cwd=self.root,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def init(self):
        self.git("init", "-q", "-b", "main")

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def save(self, view_type, candidate):
        project = codeviz.Project(self.root)
        graph = project.scan()
        if view_type == "sequence":
            return codeviz.store_sequence(self.root, project.state, graph, candidate)
        return codeviz.store_interpreted_view(
            self.root, project.state, graph, candidate, view_type
        )

    def delete_view(self, folder, name):
        (self.root / ".codeviz" / "views" / folder / f"{name}.json").unlink()

    def index(self):
        path = self.root / ".codeviz" / "history" / "index.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    def objects(self):
        folder = self.root / ".codeviz" / "history" / "objects"
        return sorted(folder.iterdir()) if folder.exists() else []

    def payload(self, base=None):
        return codeviz.Project(self.root, diff=True, base=base).payload()


def history_of(payload, name, folder="sequences"):
    return next(view["history"] for view in payload[folder] if view["name"] == name)


def content_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def versions_of(history):
    return [(version["hash"], version["head"], version["clean"], version["kind"]) for version in history["versions"]]


def run_cli(*args, input_bytes=None):
    return subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), *args],
        input=input_bytes,
        capture_output=True,
        check=False,
    )


class RepoTestCase(unittest.TestCase):
    def repo(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return Repo(Path(folder.name).resolve())


class RecordTests(RepoTestCase):
    def test_saving_the_same_content_twice_keeps_one_object(self):
        repo = self.repo()
        repo.init()
        head = repo.commit("base")

        first = repo.save("sequence", flow("V0", PLACE))
        repo.save("sequence", flow("V0", PLACE))

        objects = repo.objects()
        self.assertEqual(len(objects), 1)
        self.assertEqual(objects[0].read_bytes(), first.read_bytes())
        entries = repo.index()
        self.assertEqual(
            [(e["kind"], e["existedBefore"], e["head"], e["clean"]) for e in entries],
            [("saved", False, head, True), ("saved", True, head, True)],
        )
        self.assertEqual({e["viewHash"] for e in entries}, {objects[0].stem})
        self.assertEqual({(e["viewType"], e["name"]) for e in entries}, {("sequence", "flow")})

    def test_overwriting_an_unrecorded_view_keeps_its_previous_version(self):
        repo = self.repo()
        old_bytes = repo.save("sequence", flow("V0", PLACE)).read_bytes()
        repo.init()
        head = repo.commit("base")

        repo.save("sequence", flow("V1", PLACE))

        previous, saved = repo.index()
        self.assertEqual(
            (previous["kind"], previous["head"], previous["clean"], previous["existedBefore"]),
            ("previous", None, False, True),
        )
        self.assertEqual(
            (saved["kind"], saved["head"], saved["clean"], saved["existedBefore"]),
            ("saved", head, True, True),
        )
        objects = {path.stem: path.read_bytes() for path in repo.objects()}
        self.assertEqual(objects[previous["viewHash"]], old_bytes)

    def test_nothing_is_recorded_outside_git_or_before_the_first_commit(self):
        repo = self.repo()
        repo.save("sequence", flow("V0", PLACE))
        self.assertFalse((repo.root / ".codeviz" / "history").exists())

        repo.init()
        repo.save("sequence", flow("V1", PLACE))
        self.assertFalse((repo.root / ".codeviz" / "history").exists())

    def test_clean_compares_tracked_python_files_with_head(self):
        repo = self.repo()
        repo.write({"build/generated.py": "VALUE = 1\n"})
        repo.init()
        repo.commit("base")

        def clean_after_save():
            repo.save("sequence", flow("V", DOCS))
            return repo.index()[-1]["clean"]

        repo.write({"scratch.py": "print(1)\n"})
        self.assertTrue(clean_after_save(), "an untracked file is not checked")
        repo.edit("src/app/billing.py", "return 2", "return 3")
        repo.git("add", "src/app/billing.py")
        repo.edit("src/app/billing.py", "return 3", "return 2")
        self.assertTrue(clean_after_save(), "a difference left only in the index is ignored")
        repo.edit("build/generated.py", "1", "2")
        self.assertTrue(clean_after_save(), "a file in an ignored folder is outside the analysis")
        repo.edit("README.md", "App", "Shop")
        self.assertTrue(clean_after_save(), "a non-Python file is not checked")
        repo.edit("src/app/billing.py", "return 2", "return 4")
        self.assertFalse(clean_after_save(), "a modified tracked Python file")

    def test_unreadable_index_lines_are_skipped(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        index = repo.root / ".codeviz" / "history" / "index.jsonl"
        good = index.read_text(encoding="utf-8")
        index.write_text(
            'not json\n[1, 2]\n{"viewType": 3}\n' + good + '{"kind": "saved"}\n',
            encoding="utf-8",
        )
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("V1", PLACE))

        history = history_of(repo.payload(), "flow")

        self.assertEqual(history["status"], "matched")
        self.assertEqual(history["before"]["title"], "V0")

    def test_a_history_that_cannot_be_written_does_not_fail_the_refresh(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        state = repo.root / ".codeviz"
        state.mkdir()
        (state / ".gitignore").write_text("*\n", encoding="utf-8")
        (state / "history").write_text("not a folder\n", encoding="utf-8")

        proc = run_cli(
            "--project", str(repo.root), "--refresh", "sequence", "--input", "-",
            input_bytes=json.dumps(flow("V0", PLACE)).encode("utf-8"),
        )

        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        self.assertIn("history", proc.stderr.decode().lower())
        self.assertTrue((state / "views" / "sequences" / "flow.json").is_file())


class SelectTests(RepoTestCase):
    def test_editing_after_init_compares_with_the_init_snapshot(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("V1", PLACE, CHARGE))

        history = history_of(repo.payload(), "flow")

        self.assertEqual(history["status"], "matched")
        self.assertEqual(history["before"]["title"], "V0")
        self.assertEqual(history["viewFields"], ["title"])
        self.assertEqual(
            history["pairs"]["steps"],
            [
                {"before": 0, "after": 0, "status": "same", "fields": [], "moved": False},
                {"before": None, "after": 1, "status": "added", "fields": [], "moved": False},
            ],
        )

    def test_an_untracked_file_does_not_turn_init_into_new_views(self):
        repo = self.repo()
        repo.write({"scratch.py": "print(1)\n"})
        repo.init()
        repo.git("add", "README.md", "src")
        repo.git("commit", "-q", "-m", "base")
        repo.save("sequence", flow("V0", PLACE))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("V1", PLACE))

        history = history_of(repo.payload(), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V0"))

    def test_an_update_right_after_a_commit_belongs_to_that_commit(self):
        repo = self.repo()
        repo.init()
        first = repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        second = repo.commit("change place")
        repo.save("sequence", flow("V1", PLACE))

        self.assertEqual(history_of(repo.payload(second), "flow")["before"]["title"], "V1")
        self.assertEqual(history_of(repo.payload(first), "flow")["before"]["title"], "V0")

    def test_a_view_saved_before_its_commit_is_the_base_of_that_commit(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("V1", PLACE))
        head = repo.commit("change place")

        history = history_of(repo.payload(head), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V1"))
        self.assertEqual({row["status"] for row in history["pairs"]["steps"]}, {"same"})

    def test_a_clean_snapshot_on_the_base_wins_over_a_later_one_on_an_ancestor(self):
        repo = self.repo()
        repo.init()
        ancestor = repo.commit("base")
        repo.edit("README.md", "App", "Shop")
        head = repo.commit("rename app")
        repo.save("sequence", flow("on base", PLACE))
        repo.git("checkout", "-q", ancestor)
        repo.save("sequence", flow("on ancestor", PLACE))
        repo.git("checkout", "-q", "main")

        history = history_of(repo.payload(head), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "on base"))

    def test_uncommitted_work_on_another_branch_is_ignored(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        repo.git("switch", "-q", "-c", "feature")
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("feature work", PLACE))
        repo.git("checkout", "--", ".")
        repo.git("switch", "-q", "main")
        repo.edit("src/app/billing.py", "return 2", "return 3")
        head = repo.commit("change billing")

        history = history_of(repo.payload(head), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V0"))

    def test_many_recorded_commits_take_a_fixed_number_of_git_calls(self):
        repo = self.repo()
        repo.init()

        def save_at(label):
            repo.write({"README.md": f"# {label}\n"})
            head = repo.commit(label)
            repo.save("sequence", flow(label, PLACE))
            return head

        save_at("main 0")
        fork = save_at("main 1")
        save_at("main 2")
        repo.write({"README.md": "# base\n"})
        base = repo.commit("base")
        save_at("after 0")
        save_at("after 1")
        repo.git("switch", "-q", "-c", "side", fork)
        save_at("side 0")
        save_at("side 1")
        repo.git("switch", "-q", "main")
        history_dir = repo.root / ".codeviz" / "history"
        with (history_dir / "index.jsonl").open("a", encoding="utf-8") as out:
            out.write(json.dumps(repo.index()[-1] | {"head": "0" * 40}) + "\n")
        current = json.loads((repo.root / ".codeviz" / "views" / "sequences" / "flow.json").read_bytes())
        views = {"sequence": [current]}
        base_graph = analysis_engine.analyze(repo.root, base)

        with mock.patch.object(subprocess, "run", wraps=subprocess.run) as run:
            view_history.attach(repo.root, history_dir, base, base_graph, views, {"sequence": {"flow": None}})

        history = current["history"]
        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "main 2"))
        self.assertLessEqual(run.call_count, 3)

    def test_an_amended_base_matches_by_evidence_hash(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        repo.git("commit", "-q", "--amend", "-m", "base, reworded")
        reworded = repo.git("rev-parse", "HEAD")

        history = history_of(repo.payload(reworded), "flow")
        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V0"))

        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.git("commit", "-q", "-a", "--amend", "-m", "base, place changed")
        rewritten = repo.git("rev-parse", "HEAD")

        history = history_of(repo.payload(rewritten), "flow")
        self.assertEqual(
            {key: value for key, value in history.items() if key != "versions"},
            {
                "status": "unavailable",
                "reason": "no-snapshot",
                "selected": None,
                "currentHash": content_hash(repo.root / ".codeviz" / "views" / "sequences" / "flow.json"),
            },
        )
        self.assertEqual(len(history["versions"]), 1)

    def test_a_snapshot_citing_a_file_missing_from_the_base_is_not_the_base(self):
        repo = self.repo()
        repo.save("sequence", flow("V0", PLACE))
        repo.init()
        base = repo.commit("base")
        repo.write({"src/app/refunds.py": "def refund():\n    return 0\n"})
        refund = ("Orders", "Refunds", "refund", "src/app/refunds.py", "refund")
        repo.save("sequence", flow("V1", PLACE, refund))

        history = history_of(repo.payload(base), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V0"))

    def test_a_view_citing_only_non_python_files(self):
        repo = self.repo()
        repo.save("sequence", flow("D0", DOCS, name="docs"))
        repo.init()
        base = repo.commit("base")
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("D1", DOCS, name="docs"))
        repo.save("sequence", flow("N0", DOCS, name="notes"))

        payload = repo.payload(base)

        docs = history_of(payload, "docs")
        self.assertEqual(
            (docs["status"], docs["reason"], docs["selected"]), ("unavailable", "no-snapshot", None)
        )
        self.assertEqual(
            [(version["kind"], version["head"]) for version in docs["versions"]],
            [("saved", base), ("previous", None)],
        )
        self.assertEqual(history_of(payload, "notes")["status"], "new")

    def test_a_dirty_snapshot_on_the_base_is_never_the_base(self):
        repo = self.repo()
        repo.save("sequence", flow("V0", PLACE))
        repo.init()
        base = repo.commit("base")
        repo.edit("src/app/billing.py", "return 2", "return 3")
        repo.save("sequence", flow("V1", ("Client", "Orders", "place v1", *PLACE[3:])))

        history = history_of(repo.payload(base), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V0"))
        self.assertEqual(
            history["pairs"]["steps"],
            [{"before": 0, "after": 0, "status": "modified", "fields": ["label"], "moved": False}],
        )

    def test_a_snapshot_from_a_later_commit_is_never_the_base(self):
        repo = self.repo()
        repo.save("sequence", flow("V0", PLACE))
        repo.init()
        base = repo.commit("base")
        repo.edit("src/app/billing.py", "return 2", "return 3")
        repo.commit("change billing")
        repo.save("sequence", flow("V1", PLACE))

        history = history_of(repo.payload(base), "flow")

        self.assertEqual((history["status"], history["before"]["title"]), ("matched", "V0"))

    def test_a_view_recreated_under_the_same_name_after_the_base_is_new(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("foo v0", PLACE, name="foo"))
        repo.delete_view("sequences", "foo")
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.commit("change place")
        repo.edit("README.md", "App", "Shop")
        base = repo.commit("rename app")
        repo.edit("README.md", "Shop", "Store")
        repo.commit("rename again")
        foo_v1 = content_hash(repo.save("sequence", flow("foo v1", CHARGE, name="foo")))
        foo_v0 = repo.index()[0]["viewHash"]

        history = history_of(repo.payload(base), "foo")

        self.assertEqual(
            {key: value for key, value in history.items() if key != "versions"},
            {
                "status": "new",
                "viewFields": [],
                "pairs": {
                    "steps": [
                        {"before": None, "after": 0, "status": "added", "fields": [], "moved": False}
                    ]
                },
                "selected": None,
                "currentHash": foo_v1,
            },
        )
        self.assertEqual([version["hash"] for version in history["versions"]], [foo_v1, foo_v0])

    def test_a_view_deleted_on_a_branch_after_the_base_is_removed(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        old_v0 = content_hash(repo.save("sequence", flow("old v0", PLACE, CHARGE, name="old-flow")))
        repo.git("switch", "-q", "-c", "feature")
        repo.edit("src/app/billing.py", "return 2", "return 3")
        repo.commit("change billing")
        old_v1 = content_hash(repo.save("sequence", flow("old v1", PLACE, CHARGE, name="old-flow")))
        repo.delete_view("sequences", "old-flow")

        removed = repo.payload("main")["removedViews"]["sequences"]

        self.assertEqual([(view["name"], view["title"]) for view in removed], [("old-flow", "old v0")])
        history = removed[0]["history"]
        self.assertEqual((history["status"], history["viewFields"]), ("removed", []))
        self.assertEqual(
            history["pairs"],
            {
                "steps": [
                    {"before": 0, "after": None, "status": "removed", "fields": [], "moved": False},
                    {"before": 1, "after": None, "status": "removed", "fields": [], "moved": False},
                ]
            },
        )
        self.assertEqual(history["before"]["title"], "old v0")
        self.assertEqual([step["label"] for step in history["before"]["steps"]], ["place", "charge"])
        self.assertNotIn("stale", history["before"]["steps"][0])
        self.assertEqual([version["hash"] for version in history["versions"]], [old_v1, old_v0])
        self.assertEqual(history["selected"], old_v0)
        self.assertIsNone(history["currentHash"])

    def test_a_view_updated_and_deleted_in_uncommitted_work_is_removed(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.save("sequence", flow("old v0", PLACE, name="old-flow"))
        repo.edit("src/app/billing.py", "return 2", "return 3")
        repo.save("sequence", flow("old v1", PLACE, name="old-flow"))
        repo.delete_view("sequences", "old-flow")

        removed = repo.payload(base)["removedViews"]["sequences"]

        self.assertEqual([(view["name"], view["title"]) for view in removed], [("old-flow", "old v0")])

    def test_a_view_file_that_fails_to_load_is_not_removed(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.save("sequence", flow("V0", PLACE, name="broken"))
        (repo.root / ".codeviz" / "views" / "sequences" / "broken.json").write_text("{", encoding="utf-8")

        payload = repo.payload(base)

        self.assertEqual(payload["removedViews"]["sequences"], [])
        self.assertEqual([error.split(":")[0] for error in payload["viewErrors"]], ["sequences/broken.json"])

    def test_a_deleted_view_without_a_base_snapshot_is_not_listed(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("draft", PLACE, name="draft"))
        repo.delete_view("sequences", "draft")
        repo.git("checkout", "--", ".")

        payload = repo.payload(base)

        self.assertEqual(
            payload["removedViews"],
            {"sequences": [], "contexts": [], "dataflows": [], "domains": [], "states": []},
        )

    def test_a_view_citing_only_new_code_without_history_is_new(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.write({"src/app/refunds.py": "def refund():\n    return 0\n"})
        repo.save("sequence", flow("R0", ("Orders", "Refunds", "refund", "src/app/refunds.py", "refund")))
        shutil.rmtree(repo.root / ".codeviz" / "history")

        payload = repo.payload(base)

        self.assertEqual(history_of(payload, "flow")["status"], "new")
        self.assertEqual(payload["historyNote"], "")

    def test_a_view_without_history_is_unavailable(self):
        repo = self.repo()
        v0 = content_hash(repo.save("sequence", flow("V0", PLACE)))
        repo.init()
        base = repo.commit("base")

        payload = repo.payload(base)

        self.assertEqual(
            history_of(payload, "flow"),
            {"status": "unavailable", "reason": "no-snapshot", "versions": [], "selected": None, "currentHash": v0},
        )
        self.assertEqual(payload["historyNote"], NO_SNAPSHOT_NOTE)

    def test_before_the_first_commit_every_view_is_unavailable(self):
        repo = self.repo()
        repo.init()
        v0 = content_hash(repo.save("sequence", flow("V0", PLACE)))

        payload = repo.payload()

        self.assertEqual(
            history_of(payload, "flow"),
            {
                "status": "unavailable",
                "reason": "no-base-commit",
                "versions": [],
                "selected": None,
                "currentHash": v0,
            },
        )
        self.assertEqual(payload["historyNote"], NO_BASE_COMMIT_NOTE)
        self.assertEqual(set(payload["removedViews"]), {"sequences", "contexts", "dataflows", "domains", "states"})


class VersionsTests(RepoTestCase):
    def test_versions_list_each_saved_content_once_newest_first(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        v0 = content_hash(repo.save("sequence", flow("V0", PLACE)))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        v1 = content_hash(repo.save("sequence", flow("V1", PLACE)))
        v2 = content_hash(repo.save("sequence", flow("V2", PLACE)))
        later = repo.commit("change place")
        self.assertEqual(content_hash(repo.save("sequence", flow("V1", PLACE))), v1)

        history = history_of(repo.payload(base), "flow")

        self.assertEqual(
            versions_of(history),
            [(v1, later, True, "saved"), (v2, base, False, "saved"), (v0, base, True, "saved")],
        )
        self.assertEqual(set(history["versions"][0]), {"hash", "ts", "head", "clean", "kind"})
        self.assertEqual(history["selected"], v0)

    def test_the_current_hash_names_the_bytes_of_the_view_file(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        path = repo.save("sequence", flow("V0", PLACE))

        history = history_of(repo.payload(base), "flow")

        self.assertEqual(history["currentHash"], content_hash(path))
        self.assertEqual(history["currentHash"], history["versions"][0]["hash"])

        path.write_text(path.read_text(encoding="utf-8").replace('"V0"', '"Edited"'), encoding="utf-8")
        edited = history_of(repo.payload(base), "flow")

        self.assertEqual(edited["currentHash"], content_hash(path))
        self.assertNotEqual(edited["currentHash"], history["currentHash"])
        self.assertEqual(edited["versions"], history["versions"])

    def test_a_previous_version_has_no_head(self):
        repo = self.repo()
        v0 = content_hash(repo.save("sequence", flow("V0", PLACE)))
        repo.init()
        base = repo.commit("base")
        v1 = content_hash(repo.save("sequence", flow("V1", PLACE)))

        history = history_of(repo.payload(base), "flow")

        self.assertEqual(versions_of(history), [(v1, base, True, "saved"), (v0, None, False, "previous")])
        self.assertEqual(history["selected"], v1)

    def test_a_new_view_lists_its_versions_without_a_selection(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.write({"src/app/refunds.py": "def refund():\n    return 0\n"})
        refund = ("Orders", "Refunds", "refund", "src/app/refunds.py", "refund")
        r0 = content_hash(repo.save("sequence", flow("R0", refund)))

        history = history_of(repo.payload(base), "flow")

        self.assertEqual((history["status"], history["selected"]), ("new", None))
        self.assertEqual(versions_of(history), [(r0, base, True, "saved")])


class CompareEndpointTests(RepoTestCase):
    def test_view_compare_serves_two_chosen_versions_of_one_view(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        views = repo.root / ".codeviz" / "views" / "sequences"
        v0 = content_hash(repo.save("sequence", flow("V0", PLACE)))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        v1 = content_hash(repo.save("sequence", flow("V1", PLACE, CHARGE)))
        gone = content_hash(repo.save("sequence", flow("Gone", CHARGE, name="gone")))
        repo.delete_view("sequences", "gone")
        broken = content_hash(repo.save("sequence", flow("B0", PLACE, name="broken")))
        (views / "broken.json").write_text("{", encoding="utf-8")
        boxed = content_hash(repo.save("domain", orders_domain("box")))
        repo.save("domain", orders_domain("database"))
        payload_history = history_of(repo.payload(base), "flow")

        proc = subprocess.Popen(
            [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), "--project", str(repo.root), "--no-open"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(proc.stderr.close)
        self.addCleanup(proc.stdout.close)
        self.addCleanup(proc.wait, timeout=5)
        self.addCleanup(proc.terminate)
        port = int(proc.stdout.readline().strip().rsplit(":", 1)[1].rstrip("/"))
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        self.addCleanup(conn.close)

        def get(query, host=f"127.0.0.1:{port}"):
            conn.request("GET", f"/view-compare.json?{query}", headers={"Host": host})
            resp = conn.getresponse()
            body = resp.read()
            return resp, json.loads(body) if resp.status == 200 else None

        resp, body = get(f"type=sequence&name=flow&a={v0}&b={v1}")
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader("Cache-Control"), "no-store")
        self.assertEqual(resp.getheader("Content-Type"), "application/json; charset=utf-8")
        self.assertEqual(set(body), {"a", "b", "viewFields", "pairs", "icons"})
        self.assertEqual(body["icons"], {})
        self.assertEqual((body["a"]["title"], body["b"]["title"]), ("V0", "V1"))
        self.assertEqual(body["viewFields"], ["title"])
        self.assertEqual(
            body["pairs"],
            {
                "steps": [
                    {"before": 0, "after": 0, "status": "same", "fields": [], "moved": False},
                    {"before": None, "after": 1, "status": "added", "fields": [], "moved": False},
                ]
            },
        )

        resp, body = get(f"type=sequence&name=flow&a={v0}&b=current")
        self.assertEqual(resp.status, 200)
        self.assertEqual(
            (body["viewFields"], body["pairs"]), (payload_history["viewFields"], payload_history["pairs"])
        )
        self.assertEqual(body["b"]["steps"][0]["stale"], False)

        resp, body = get(f"type=sequence&name=flow&a=current&b={v0}")
        self.assertEqual(resp.status, 200)
        self.assertEqual(body["a"]["title"], "V1")
        self.assertEqual(
            [(row["before"], row["after"], row["status"]) for row in body["pairs"]["steps"]],
            [(0, 0, "same"), (1, None, "removed")],
        )

        resp, body = get(f"type=sequence&name=flow&a={v1}&b=current")
        self.assertEqual(resp.status, 200)
        self.assertEqual(body["viewFields"], [])
        self.assertEqual({row["status"] for row in body["pairs"]["steps"]}, {"same"})

        resp, body = get(f"type=domain&name=orders&a={boxed}&b=current")
        self.assertEqual(resp.status, 200)
        self.assertEqual(sorted(body["icons"]), ["box", "database"])
        self.assertEqual(body["pairs"]["nodes"][0]["fields"], ["icon"])

        resp, body = get(f"type=sequence&name=gone&a={gone}&b={gone}")
        self.assertEqual((resp.status, body["a"]["title"]), (200, "Gone"))
        resp, body = get(f"type=sequence&name=broken&a={broken}&b={broken}")
        self.assertEqual((resp.status, body["b"]["title"]), (200, "B0"))

        for query in (
            f"name=flow&a={v0}&b={v1}",
            f"type=sequences&name=flow&a={v0}&b={v1}",
            f"type=bogus&name=flow&a={v0}&b={v1}",
            f"type=sequence&a={v0}&b={v1}",
            f"type=sequence&name=../flow&a={v0}&b={v1}",
            f"type=sequence&name=Flow&a={v0}&b={v1}",
            f"type=sequence&name=flow&b={v1}",
            f"type=sequence&name=flow&a={v0.upper()}&b={v1}",
            f"type=sequence&name=flow&a={v0[:63]}&b={v1}",
            f"type=sequence&name=flow&a={v0}%0A&b={v1}",
            f"type=sequence&name=flow&a=Current&b={v1}",
            f"type=sequence&name=flow&a=current&a={v0}&b={v1}",
        ):
            resp, _ = get(query)
            self.assertEqual(resp.status, 400, query)

        for query in (
            f"type=sequence&name=flow&a={gone}&b=current",
            f"type=context&name=flow&a={v0}&b={v0}",
            f"type=sequence&name=flow&a={'0' * 64}&b=current",
            "type=sequence&name=missing&a=current&b=current",
            f"type=sequence&name=gone&a={gone}&b=current",
            f"type=sequence&name=broken&a=current&b={broken}",
        ):
            resp, _ = get(query)
            self.assertEqual(resp.status, 404, query)

        (repo.root / ".codeviz" / "history" / "objects" / f"{v0}.json").write_text("{", encoding="utf-8")
        resp, _ = get(f"type=sequence&name=flow&a={v0}&b=current")
        self.assertEqual(resp.status, 404)

        resp, _ = get(f"type=sequence&name=flow&a={v0}&b={v1}", host="evil.com")
        self.assertEqual(resp.status, 403)


def node(node_id, label="", kind="entity", description="d", path="src/app/orders.py", symbol="", **extra):
    return {
        "id": node_id,
        "kind": kind,
        "label": label or node_id.title(),
        "description": description,
        **extra,
        "path": path,
        "symbol": symbol,
        "hash": "h",
        "line": 1,
        "doc": "",
    }


def rel(source, target, label, path="src/app/orders.py", symbol="", **extra):
    return {
        "source": source,
        "target": target,
        "label": label,
        **extra,
        "path": path,
        "symbol": symbol,
        "hash": "h",
        "line": 1,
        "doc": "",
    }


def step(source, target, label, path="src/app/orders.py", symbol=""):
    return rel(source, target, label, path, symbol)


def network(nodes, relationships=(), title="T", **extra):
    return {"name": "v", "title": title, "nodes": list(nodes), "relationships": list(relationships), **extra}


def sequence(steps, title="T"):
    return {"name": "v", "title": title, "steps": list(steps)}


def rows(result, key):
    return [
        (row["before"], row["after"], row["status"], row["fields"], *([row["moved"]] if "moved" in row else []))
        for row in result["pairs"][key]
    ]


class CompareTests(unittest.TestCase):
    def test_nodes_pair_by_id_and_name_the_changed_fields(self):
        before = network([node("a"), node("b", description="x"), node("c")])
        after = network(
            [
                node("b", description="y"),
                node("d"),
                node("a", label="A2", kind="value", attributes=["id"]),
            ]
        )

        result = view_history.compare("domain", before, after)

        self.assertEqual(
            rows(result, "nodes"),
            [
                (1, 0, "modified", ["description"]),
                (None, 1, "added", []),
                (0, 2, "modified", ["label", "kind", "attributes"]),
                (2, None, "removed", []),
            ],
        )
        self.assertEqual(result["viewFields"], [])
        self.assertEqual(set(result["pairs"]), {"nodes", "relationships"})

    def test_a_new_focal_system_modifies_the_old_and_new_focal_nodes(self):
        nodes = [node("shop", kind="system"), node("store", kind="system"), node("user", kind="person")]
        before = network(nodes, system="shop")
        after = network(nodes, system="store")

        result = view_history.compare("context", before, after)

        self.assertEqual(
            rows(result, "nodes"),
            [(0, 0, "modified", ["focal"]), (1, 1, "modified", ["focal"]), (2, 2, "same", [])],
        )

    def test_a_new_icon_modifies_the_node(self):
        before = network([node("db", icon="database"), node("api")])
        after = network([node("db", icon="postgresql"), node("api", icon="")])

        result = view_history.compare("dataflow", before, after)

        self.assertEqual(rows(result, "nodes"), [(0, 0, "modified", ["icon"]), (1, 1, "same", [])])

    def test_a_cardinality_change_modifies_the_relationship(self):
        nodes = [node("order"), node("line")]
        before = network(nodes, [rel("order", "line", "contains", targetCardinality="1")])
        after = network(nodes, [rel("order", "line", "contains", targetCardinality="0..*")])

        result = view_history.compare("domain", before, after)

        self.assertEqual(rows(result, "relationships"), [(0, 0, "modified", ["targetCardinality"])])

    def test_a_missing_optional_field_equals_an_empty_one(self):
        before = network([node("a"), node("b")], [rel("a", "b", "has")])
        after = network(
            [node("a", attributes=[]), node("b")], [rel("a", "b", "has", sourceCardinality="1")]
        )

        result = view_history.compare("domain", before, after)

        self.assertEqual(rows(result, "nodes"), [(0, 0, "same", []), (1, 1, "same", [])])
        self.assertEqual(rows(result, "relationships"), [(0, 0, "modified", ["sourceCardinality"])])

    def test_relationships_pair_in_order_of_evidence_label_and_endpoints(self):
        nodes = [node(n) for n in "abcd"]
        before = network(
            nodes,
            [
                rel("a", "b", "owns", "p1.py", "s1"),
                rel("a", "c", "uses", "p1.py", "s2"),
                rel("b", "c", "reads", "p2.py"),
                rel("c", "d", "feeds", "p1.py"),
                rel("d", "a", "drops", "p2.py"),
            ],
        )
        after = network(
            nodes,
            [
                rel("a", "b", "owns", "p1.py", "s1"),
                rel("a", "c", "uses", "p2.py", "s3"),
                rel("b", "c", "reads data", "p2.py"),
                rel("c", "d", "pushes", "p3.py"),
                rel("a", "d", "new", "p1.py"),
            ],
        )

        result = view_history.compare("domain", before, after)

        self.assertEqual(
            rows(result, "relationships"),
            [
                (0, 0, "same", []),
                (1, 1, "same", []),
                (2, 2, "modified", ["label"]),
                (3, 3, "modified", ["label"]),
                (None, 4, "added", []),
                (4, None, "removed", []),
            ],
        )

    def test_duplicate_steps_pair_by_their_evidence_first(self):
        before = sequence(
            [
                step("O", "C", "get", "a.py", "f1"),
                step("O", "DB", "save", "b.py", "g"),
                step("O", "C", "get", "a.py", "f2"),
            ]
        )
        after = sequence(
            [
                step("O", "C", "get_cached", "a.py", "f1"),
                step("O", "DB", "save", "b.py", "g"),
                step("O", "C", "get", "a.py", "f2"),
            ]
        )

        result = view_history.compare("sequence", before, after)

        self.assertEqual(
            rows(result, "steps"),
            [
                (0, 0, "modified", ["label"], False),
                (1, 1, "same", [], False),
                (2, 2, "same", [], False),
            ],
        )
        self.assertEqual(set(result["pairs"]), {"steps"})

    def test_sequence_and_state_pair_lone_endpoints_only_within_one_file(self):
        before_step = step("API", "Orders", "validate", "validator.py", "validate")
        after_step = step("API", "Orders", "notify", "notifier.py", "notify")
        self.assertEqual(
            rows(view_history.compare("sequence", sequence([before_step]), sequence([after_step])), "steps"),
            [(0, None, "removed", [], False), (None, 0, "added", [], False)],
        )
        same_file = step("API", "Orders", "notify", "validator.py", "notify")
        self.assertEqual(
            rows(view_history.compare("sequence", sequence([before_step]), sequence([same_file])), "steps"),
            [(0, 0, "modified", ["label"], False)],
        )

        nodes = [node("pending", kind="state"), node("cancelled", kind="final")]
        before = network(nodes, [rel("pending", "cancelled", "timeout", "expire.py")])
        after = network(nodes, [rel("pending", "cancelled", "user_cancel", "api.py")])
        self.assertEqual(
            rows(view_history.compare("state", before, after), "relationships"),
            [(None, 0, "added", []), (0, None, "removed", [])],
        )
        self.assertEqual(
            rows(view_history.compare("dataflow", before, after), "relationships"),
            [(0, 0, "modified", ["label"])],
        )

    def test_an_item_whose_only_change_is_its_evidence_is_the_same(self):
        before = network([node("a")], [rel("a", "a", "loops")])
        after = network(
            [node("a", path="src/app/billing.py", symbol="charge") | {"hash": "new", "line": 9, "doc": "x"}],
            [rel("a", "a", "loops", "src/app/billing.py") | {"hash": "new", "line": 9}],
        )

        result = view_history.compare("domain", before, after)

        self.assertEqual(rows(result, "nodes"), [(0, 0, "same", [])])
        self.assertEqual(rows(result, "relationships"), [(0, 0, "same", [])])

    def test_a_new_title_is_a_view_field(self):
        result = view_history.compare("sequence", sequence([], "Old"), sequence([], "New"))

        self.assertEqual(result["viewFields"], ["title"])

    def test_steps_follow_the_current_order_and_only_real_moves_are_moved(self):
        a, b, c, x = (step("S", t, t.lower(), f"{t.lower()}.py") for t in ("A", "B", "C", "X"))
        b_renamed = step("S", "B", "b2", "b.py")

        def step_rows(before, after):
            return rows(view_history.compare("sequence", sequence(before), sequence(after)), "steps")

        self.assertEqual(
            step_rows([a, b, c], [a, x, b_renamed, c]),
            [
                (0, 0, "same", [], False),
                (None, 1, "added", [], False),
                (1, 2, "modified", ["label"], False),
                (2, 3, "same", [], False),
            ],
        )
        self.assertEqual(
            step_rows([a, b, c], [x, a, b, c]),
            [
                (None, 0, "added", [], False),
                (0, 1, "same", [], False),
                (1, 2, "same", [], False),
                (2, 3, "same", [], False),
            ],
        )
        self.assertEqual(
            step_rows([a, b, c], [b, c, a]),
            [(1, 0, "same", [], False), (2, 1, "same", [], False), (0, 2, "same", [], True)],
        )
        self.assertEqual(
            step_rows([a, b, c], [c, a]),
            [(2, 0, "same", [], True), (0, 1, "same", [], False), (1, None, "removed", [], False)],
        )
        self.assertEqual(
            step_rows([a, b, c], [b, c]),
            [(0, None, "removed", [], False), (1, 0, "same", [], False), (2, 1, "same", [], False)],
        )


class PayloadTests(RepoTestCase):
    def _repo_with_views(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        repo.save(
            "domain",
            {
                "name": "orders",
                "title": "Orders",
                "nodes": [
                    {"id": "order", "kind": "entity", "label": "Order", "description": "An order.", "path": "src/app/orders.py"}
                ],
                "relationships": [],
            },
        )
        repo.save("sequence", flow("Gone", CHARGE, name="gone"))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("sequence", flow("V1", PLACE, CHARGE))
        repo.delete_view("sequences", "gone")
        return repo, base

    def test_a_diff_payload_carries_history_for_every_view(self):
        repo, base = self._repo_with_views()
        orders_entry = next(entry for entry in repo.index() if entry["name"] == "orders")
        orders_hash = orders_entry["viewHash"]

        payload = repo.payload(base)

        self.assertEqual(history_of(payload, "flow")["status"], "matched")
        self.assertEqual(
            history_of(payload, "orders", "domains"),
            {
                "status": "matched",
                "viewFields": [],
                "before": json.loads(
                    (repo.root / ".codeviz" / "views" / "domains" / "orders.json").read_bytes()
                ),
                "pairs": {
                    "nodes": [{"before": 0, "after": 0, "status": "same", "fields": []}],
                    "relationships": [],
                },
                "versions": [
                    {
                        "hash": orders_hash,
                        "ts": orders_entry["ts"],
                        "head": base,
                        "clean": True,
                        "kind": "saved",
                    }
                ],
                "selected": orders_hash,
                "currentHash": orders_hash,
            },
        )
        self.assertEqual([view["name"] for view in payload["removedViews"]["sequences"]], ["gone"])
        self.assertEqual(payload["historyNote"], "")
        json.dumps(payload)

    def test_a_diff_payload_carries_the_icons_of_the_base_version(self):
        repo = self.repo()
        repo.init()
        base = repo.commit("base")
        repo.save("domain", orders_domain("database"))
        repo.edit("src/app/orders.py", "return 1", "return 5")
        repo.save("domain", orders_domain("postgresql"))

        payload = repo.payload(base)
        history = history_of(payload, "orders", "domains")

        self.assertEqual(history["pairs"]["nodes"][0]["fields"], ["icon"])
        self.assertEqual(sorted(payload["icons"]), ["database", "postgresql"])

    def test_a_plain_payload_is_unchanged_by_history(self):
        repo, _ = self._repo_with_views()

        with_history = codeviz.encode(codeviz.Project(repo.root).payload())
        shutil.rmtree(repo.root / ".codeviz" / "history")
        without_history = codeviz.encode(codeviz.Project(repo.root).payload())

        self.assertEqual(with_history, without_history)
        payload = json.loads(with_history)
        self.assertNotIn("removedViews", payload)
        self.assertNotIn("historyNote", payload)
        self.assertNotIn("history", payload["sequences"][0])

    def test_an_export_carries_the_history(self):
        repo, base = self._repo_with_views()
        out = codeviz.export_html(repo.payload(base), repo.root / "report.html")

        html = out.read_text(encoding="utf-8")
        start = html.index("window.__CODEVIZ_STATIC_PAYLOAD__ = ") + len("window.__CODEVIZ_STATIC_PAYLOAD__ = ")
        exported = json.loads(html[start : html.index(";\n</script>", start)])

        self.assertEqual(history_of(exported, "flow")["before"]["title"], "V0")
        self.assertEqual([view["name"] for view in exported["removedViews"]["sequences"]], ["gone"])
        self.assertIn("historyNote", exported)

    def test_the_payload_cache_sees_a_new_history_record(self):
        repo = self.repo()
        repo.init()
        repo.commit("base")
        repo.save("sequence", flow("V0", PLACE))
        project = codeviz.Project(repo.root, diff=True)
        self.assertEqual(project.payload()["removedViews"]["sequences"], [])

        view_history.record(
            repo.root,
            repo.root / ".codeviz" / "history",
            "sequence",
            "lost",
            codeviz.encode(flow("Lost", DOCS, name="lost")),
            None,
        )

        self.assertEqual(
            [view["name"] for view in project.payload()["removedViews"]["sequences"]], ["lost"]
        )


if __name__ == "__main__":
    unittest.main()
