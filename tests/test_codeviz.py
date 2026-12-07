import gzip
import http.client
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

SKILL_DIR = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = SKILL_DIR / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import analysis_engine as ae
import codeviz


def run_cli(*args, input_bytes=None):
    return subprocess.run(
        [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), *args],
        input=input_bytes,
        capture_output=True,
        check=False,
    )


class CodevizTests(unittest.TestCase):
    def _make_sample_project(self, root: Path):
        (root / "README.md").write_text("# Sample App\nKorean docs: 한국어\n", encoding="utf-8")
        src = root / "src" / "app"
        src.mkdir(parents=True)
        (src / "__init__.py").write_text('"""Sample app"""\n', encoding="utf-8")
        (src / "service.py").write_text(
            '"""주문 서비스"""\n\ndef place_order(item: str) -> str:\n    """주문을 접수한다."""\n    return item\n',
            encoding="utf-8",
        )
        (root / "tests").mkdir()
        (root / "tests" / "test_service.py").write_text(
            "from app import service\n\ndef test_ok():\n    assert service.place_order('a') == 'a'\n",
            encoding="utf-8",
        )

    def test_init_does_not_create_sources_and_reports_summary(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            proc = run_cli("init", "--project", str(root))
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
            data = json.loads(proc.stdout.decode("utf-8"))
            self.assertEqual(data["moduleCount"], 3)
            self.assertEqual(data["edgeCount"], 1)
            self.assertIn("src", data["packageSummary"])
            self.assertIn("tests", data["packageSummary"])
            self.assertFalse((root / ".codeviz" / "analysis" / "sources").exists())

    def test_inspect_filtering_symbols_and_limit(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            proc = run_cli(
                "inspect", "--project", str(root), "--path", "src/app", "--symbols", "--limit", "1"
            )
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
            data = json.loads(proc.stdout.decode("utf-8"))
            self.assertEqual(data["moduleCount"], 3)
            self.assertEqual(len(data["files"]), 1)
            proc_all = run_cli("inspect", "--project", str(root), "--path", "src/app", "--symbols")
            all_data = json.loads(proc_all.stdout.decode("utf-8"))
            service = next(f for f in all_data["files"] if f["path"].endswith("service.py"))
            self.assertEqual(service["doc"], "주문 서비스")
            self.assertEqual(service["symbols"][0]["name"], "place_order")
            self.assertEqual(service["symbols"][0]["kind"], "function")

    def test_refresh_auto_hash_stdin_utf8_and_non_python_evidence(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            candidate = {
                "name": "order-context",
                "title": "주문 시스템 컨텍스트",
                "system": "ordering",
                "nodes": [
                    {
                        "id": "ordering",
                        "kind": "system",
                        "label": "주문 서비스",
                        "description": "주문을 처리한다.",
                        "path": "src/app/service.py",
                        "symbol": "place_order",
                    },
                    {
                        "id": "docs",
                        "kind": "person",
                        "label": "운영자",
                        "description": "README를 참고해 주문을 관리한다.",
                        "path": "README.md",
                        "symbol": "",
                    },
                ],
                "relationships": [
                    {
                        "source": "docs",
                        "target": "ordering",
                        "label": "주문 요청",
                        "path": "src/app/service.py",
                        "symbol": "place_order",
                    }
                ],
            }
            proc = run_cli(
                "--project",
                str(root),
                "--refresh",
                "context",
                "--input",
                "-",
                input_bytes=json.dumps(candidate, ensure_ascii=False).encode("utf-8"),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
            saved_path = root / ".codeviz" / "views" / "contexts" / "order-context.json"
            raw_text = saved_path.read_text(encoding="utf-8")
            self.assertIn("주문 시스템 컨텍스트", raw_text)
            self.assertNotIn("\\uc8fc\\ubb38", raw_text)
            saved = json.loads(raw_text)
            self.assertNotIn("file_hash", saved["nodes"][0])
            self.assertTrue(saved["nodes"][0]["hash"])
            self.assertTrue(saved["nodes"][1]["hash"])

            # Verify fresh status, then modify README.md -> modified stale, then delete -> missing stale
            project = codeviz.Project(root)
            p1 = project.payload()
            self.assertFalse(p1["contexts"][0]["nodes"][1]["stale"])
            self.assertEqual(p1["contexts"][0]["nodes"][1]["staleReason"], "")

            (root / "README.md").write_text("# Updated\n", encoding="utf-8")
            p2 = project.payload()
            self.assertTrue(p2["contexts"][0]["nodes"][1]["stale"])
            self.assertEqual(p2["contexts"][0]["nodes"][1]["staleReason"], "modified")

            (root / "README.md").unlink()
            p3 = project.payload()
            self.assertTrue(p3["contexts"][0]["nodes"][1]["stale"])
            self.assertEqual(p3["contexts"][0]["nodes"][1]["staleReason"], "missing")

    def test_refresh_explicit_hash_and_batch_errors(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            graph = ae.analyze(root)
            good_hash = graph["nodes"]["src/app/service.py"]["symbols"]["place_order"]["hash"]

            bad = {
                "name": "BadName",
                "title": "",
                "steps": [
                    {
                        "source": "a",
                        "target": "b",
                        "label": "call",
                        "path": "src/app/service.py",
                        "symbol": "missing_sym",
                    },
                    {
                        "source": "a",
                        "target": "b",
                        "label": "call2",
                        "path": "src/app/service.py",
                        "symbol": "place_order",
                        "hash": "0000",
                    },
                ],
            }
            proc = run_cli(
                "--project",
                str(root),
                "--refresh",
                "sequence",
                "--input",
                "-",
                input_bytes=json.dumps(bad).encode("utf-8"),
            )
            self.assertNotEqual(proc.returncode, 0)
            err = proc.stderr.decode("utf-8")
            self.assertIn("kebab-case", err)
            self.assertIn("missing_sym", err)
            self.assertIn("hash mismatch", err)

            good = {
                "name": "good-seq",
                "title": "Good",
                "steps": [
                    {
                        "source": "Client",
                        "target": "Service",
                        "label": "place",
                        "path": "src/app/service.py",
                        "symbol": "place_order",
                        "hash": good_hash,
                    }
                ],
            }
            proc_ok = run_cli(
                "--project",
                str(root),
                "--refresh",
                "sequence",
                "--input",
                "-",
                input_bytes=json.dumps(good).encode("utf-8"),
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr.decode())

    def test_corrupted_view_isolated_in_view_errors(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            project = codeviz.Project(root)
            project.initialize()
            (root / ".codeviz" / "views" / "domains" / "broken.json").write_text(
                "{not valid json", encoding="utf-8"
            )
            payload = project.payload()
            self.assertEqual(payload["domains"], [])
            self.assertTrue(any("domains/broken.json" in e for e in payload["viewErrors"]))

    def test_export_and_http_server(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            # Only run export/server checks if viewer assets are present (Unit 4 creates viewer.css/js)
            assets_dir = SKILL_DIR / "assets"
            has_split_assets = (assets_dir / "viewer.css").exists() and (assets_dir / "viewer.js").exists()
            if has_split_assets:
                out_html = root / "report.html"
                proc = run_cli("--project", str(root), "--export", str(out_html))
                self.assertEqual(proc.returncode, 0, proc.stderr.decode())
                exported = out_html.read_text(encoding="utf-8")
                self.assertIn("__CODEVIZ_STATIC_PAYLOAD__", exported)
                self.assertIn("ELK", exported)

            project = codeviz.Project(root)
            proc = subprocess.Popen(
                [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), "--project", str(root), "--no-open"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                url = proc.stdout.readline().strip()
                self.assertTrue(url.startswith("http://127.0.0.1:"))
                port = int(url.rsplit(":", 1)[1].rstrip("/"))

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("GET", "/data.json", headers={"Host": f"127.0.0.1:{port}"})
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                etag = resp.getheader("ETag")
                resp.read()

                conn.request(
                    "GET",
                    "/data.json",
                    headers={"Host": f"localhost:{port}", "If-None-Match": etag},
                )
                resp304 = conn.getresponse()
                self.assertEqual(resp304.status, 304)
                resp304.read()

                conn.request("GET", "/vendor/elk.bundled.js", headers={"Host": f"127.0.0.1:{port}"})
                resp_elk = conn.getresponse()
                self.assertEqual(resp_elk.status, 200)
                resp_elk.read()

                conn.request("GET", "/data.json", headers={"Host": "evil.com"})
                resp403 = conn.getresponse()
                self.assertEqual(resp403.status, 403)
                resp403.read()
                conn.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()

    def test_symbol_endpoint_serves_only_scanned_symbols(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            proc = subprocess.Popen(
                [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), "--project", str(root), "--no-open"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                port = int(proc.stdout.readline().strip().rsplit(":", 1)[1].rstrip("/"))
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)

                def get(query, host=f"127.0.0.1:{port}"):
                    conn.request("GET", f"/symbol.json?{query}", headers={"Host": host})
                    resp = conn.getresponse()
                    return resp, resp.read()

                resp, body = get("path=src/app/service.py&symbol=place_order")
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                data = json.loads(body)
                self.assertEqual(
                    data["rows"],
                    [
                        [" ", 3, 3, "def place_order(item: str) -> str:"],
                        [" ", 4, 4, '    """주문을 접수한다."""'],
                        [" ", 5, 5, "    return item"],
                    ],
                )
                self.assertEqual((data["path"], data["symbol"]), ("src/app/service.py", "place_order"))

                for query in (
                    "path=README.md&symbol=place_order",
                    "path=../x.py&symbol=place_order",
                    "path=src/app/../app/service.py&symbol=place_order",
                    "path=src/app/service.py&symbol=missing",
                    "path=src/app/service.py",
                ):
                    resp, _ = get(query)
                    self.assertEqual(resp.status, 404, query)

                resp, _ = get("path=src/app/service.py&symbol=place_order", host="evil.com")
                self.assertEqual(resp.status, 403)
                conn.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                proc.stdout.close()
                proc.stderr.close()

    def test_changes_reports_stale_views_and_git_code_diff(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)

            seq = {
                "name": "order-flow",
                "title": "주문 흐름",
                "steps": [
                    {
                        "source": "Client",
                        "target": "Service",
                        "label": "주문 접수",
                        "path": "src/app/service.py",
                        "symbol": "place_order",
                    }
                ],
            }
            ctx = {
                "name": "app-context",
                "title": "앱 컨텍스트",
                "system": "app",
                "nodes": [
                    {
                        "id": "app",
                        "kind": "system",
                        "label": "App",
                        "description": "앱 개요",
                        "path": "README.md",
                    },
                    {
                        "id": "user",
                        "kind": "person",
                        "label": "User",
                        "description": "사용자",
                        "path": "README.md",
                    },
                ],
                "relationships": [
                    {
                        "source": "user",
                        "target": "app",
                        "label": "요청",
                        "path": "README.md",
                    }
                ],
            }
            p_seq = run_cli(
                "--project", str(root), "--refresh", "sequence", "--input", "-",
                input_bytes=json.dumps(seq, ensure_ascii=False).encode("utf-8"),
            )
            self.assertEqual(p_seq.returncode, 0, p_seq.stderr.decode())
            p_ctx = run_cli(
                "--project", str(root), "--refresh", "context", "--input", "-",
                input_bytes=json.dumps(ctx, ensure_ascii=False).encode("utf-8"),
            )
            self.assertEqual(p_ctx.returncode, 0, p_ctx.stderr.decode())

            p_clean = run_cli("changes", "--project", str(root))
            self.assertEqual(p_clean.returncode, 0, p_clean.stderr.decode())
            clean_data = json.loads(p_clean.stdout.decode("utf-8"))
            self.assertEqual(clean_data["freshViewCount"], 2)
            self.assertEqual(clean_data["staleViews"], [])
            self.assertTrue(clean_data["codeChanges"]["available"])
            self.assertEqual(clean_data["codeChanges"]["addedModules"], [])
            self.assertEqual(clean_data["codeChanges"]["modifiedModules"], [])
            self.assertEqual(clean_data["codeChanges"]["removedModules"], [])

            (root / "src" / "app" / "service.py").write_text(
                '"""주문 서비스"""\n\n'
                'def place_order(item: str) -> str:\n'
                '    """수정된 주문 접수"""\n'
                '    return item.strip()\n\n'
                'def cancel_order(order_id: str) -> bool:\n'
                '    return True\n',
                encoding="utf-8",
            )
            (root / "src" / "app" / "billing.py").write_text(
                '"""결제 모듈"""\n\ndef charge():\n    pass\n',
                encoding="utf-8",
            )

            p_dirty = run_cli("changes", "--project", str(root))
            self.assertEqual(p_dirty.returncode, 0, p_dirty.stderr.decode())
            dirty = json.loads(p_dirty.stdout.decode("utf-8"))
            self.assertEqual(dirty["freshViewCount"], 1)
            self.assertEqual(len(dirty["staleViews"]), 1)
            stale = dirty["staleViews"][0]
            self.assertEqual(stale["type"], "sequence")
            self.assertEqual(stale["name"], "order-flow")
            self.assertEqual(stale["staleItems"][0]["staleReason"], "modified")
            self.assertEqual(stale["staleItems"][0]["symbol"], "place_order")

            added_paths = [m["path"] for m in dirty["codeChanges"]["addedModules"]]
            self.assertIn("src/app/billing.py", added_paths)
            modified = dirty["codeChanges"]["modifiedModules"]
            self.assertEqual([m["path"] for m in modified], ["src/app/service.py"])
            self.assertEqual(modified[0]["modifiedSymbols"], ["place_order"])
            self.assertEqual(modified[0]["addedSymbols"], ["cancel_order"])

            p_bad_base = run_cli("changes", "--project", str(root), "--base", "nonexistent-rev")
            self.assertNotEqual(p_bad_base.returncode, 0)

        with tempfile.TemporaryDirectory() as td_nogit:
            root2 = Path(td_nogit).resolve()
            self._make_sample_project(root2)
            p_nogit = run_cli("changes", "--project", str(root2))
            self.assertEqual(p_nogit.returncode, 0, p_nogit.stderr.decode())
            nogit_data = json.loads(p_nogit.stdout.decode("utf-8"))
            self.assertFalse(nogit_data["codeChanges"]["available"])
            self.assertEqual(nogit_data["staleViews"], [])

    def test_stale_evidence_carries_doc_rows_only_when_its_description_changed(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            module = root / "flow.py"
            module.write_text(
                'def doc_edit():\n    """Old doc."""\n    return 1\n\n\n'
                'def code_edit():\n    """Same doc."""\n    return 1\n\n\n'
                'def deleted():\n    """Saved doc.\n\n    Second line."""\n    return 1\n\n\n'
                'def fresh():\n    """Fresh doc."""\n    return 1\n',
                encoding="utf-8",
            )
            names = ("doc_edit", "code_edit", "deleted", "fresh")
            seq = {
                "name": "flow",
                "title": "흐름",
                "steps": [
                    {"source": "A", "target": "B", "label": name, "path": "flow.py", "symbol": name}
                    for name in names
                ],
            }
            proc = run_cli(
                "--project", str(root), "--refresh", "sequence", "--input", "-",
                input_bytes=json.dumps(seq, ensure_ascii=False).encode("utf-8"),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
            module.write_text(
                'def doc_edit():\n    """New doc."""\n    return 1\n\n\n'
                'def code_edit():\n    """Same doc."""\n    return 2\n\n\n'
                'def fresh():\n    """Fresh doc."""\n    return 1\n',
                encoding="utf-8",
            )
            view_file = root / ".codeviz" / "views" / "sequences" / "flow.json"
            saved_bytes = view_file.read_bytes()

            steps = {
                step["symbol"]: step
                for step in codeviz.Project(root).payload()["sequences"][0]["steps"]
            }

            self.assertEqual(
                steps["doc_edit"]["docRows"],
                [["-", 1, None, "Old doc."], ["+", None, 1, "New doc."]],
            )
            self.assertTrue(steps["code_edit"]["stale"])
            self.assertNotIn("docRows", steps["code_edit"])
            self.assertFalse(steps["fresh"]["stale"])
            self.assertNotIn("docRows", steps["fresh"])
            self.assertEqual(steps["deleted"]["staleReason"], "missing")
            self.assertEqual(
                steps["deleted"]["docRows"],
                [["-", 1, None, "Saved doc."], ["-", 2, None, ""], ["-", 3, None, "Second line."]],
            )
            self.assertEqual(view_file.read_bytes(), saved_bytes)

    def test_payload_carries_module_diffs_only_in_diff_mode(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
            (root / "src" / "app" / "service.py").write_text(
                '"""주문 서비스"""\n\ndef place_order(item: str) -> str:\n'
                '    """주문을 접수한다."""\n    return item.strip()\n',
                encoding="utf-8",
            )

            diff_payload = codeviz.Project(root, diff=True).payload()
            self.assertEqual(list(diff_payload["moduleDiffs"]), ["src/app/service.py"])
            symbol = diff_payload["moduleDiffs"]["src/app/service.py"]["symbols"]["place_order"]
            self.assertEqual(symbol["status"], "modified")
            self.assertIn(["+", None, 5, "    return item.strip()"], symbol["rows"])
            json.dumps(diff_payload)

            self.assertNotIn("moduleDiffs", codeviz.Project(root).payload())

    def test_payload_before_first_commit_diffs_every_module_as_added(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)

            payload = codeviz.Project(root, diff=True).payload()

            self.assertEqual(payload["baseLabel"], "before first commit")
            service = payload["moduleDiffs"]["src/app/service.py"]
            self.assertEqual(service["symbols"]["place_order"]["status"], "added")
            self.assertEqual({row[0] for row in service["symbols"]["place_order"]["rows"]}, {"+"})

    def test_payload_names_the_base_commit_only_when_diffing_a_revision(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            self.assertNotIn("baseCommit", codeviz.Project(root, diff=True).payload())

            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
            head = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=root, check=True, capture_output=True, text=True
            ).stdout.strip()

            self.assertEqual(codeviz.Project(root, diff=True).payload()["baseCommit"], head[:8])
            self.assertNotIn("baseCommit", codeviz.Project(root).payload())

    def test_base_label_names_a_commit_sha_once(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "tag", "v1"], cwd=root, check=True)
            head = subprocess.run(
                ["git", "rev-parse", "HEAD"], cwd=root, check=True, capture_output=True, text=True
            ).stdout.strip()

            labels = {
                base: codeviz.Project(root, diff=True, base=base).payload()["baseLabel"]
                for base in (head, head[:12], head[:6].upper(), "HEAD", "v1")
            }

        self.assertEqual(
            labels,
            {
                head: head[:8],
                head[:12]: head[:8],
                head[:6].upper(): head[:8],
                "HEAD": f"HEAD · {head[:8]}",
                "v1": f"v1 · {head[:8]}",
            },
        )

    def _make_changed_order_flow(self, root: Path):
        self._make_sample_project(root)
        subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
        seq = {
            "name": "order-flow",
            "title": "Order flow",
            "steps": [
                {
                    "source": "Client",
                    "target": "Service",
                    "label": "place",
                    "path": "src/app/service.py",
                    "symbol": "place_order",
                },
                {"source": "Service", "target": "Docs", "label": "read", "path": "README.md"},
            ],
        }
        proc = run_cli(
            "--project", str(root), "--refresh", "sequence", "--input", "-",
            input_bytes=json.dumps(seq).encode("utf-8"),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        service = root / "src" / "app" / "service.py"
        service.write_text(
            service.read_text(encoding="utf-8").replace("return item\n", "return item.strip()\n"),
            encoding="utf-8",
        )

    def test_diff_payload_marks_view_items_and_module_views(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_changed_order_flow(root)

            payload = codeviz.Project(root, diff=True).payload()

            steps = payload["sequences"][0]["steps"]
            self.assertEqual(steps[0]["change"], {"status": "modified", "scope": "symbol"})
            self.assertNotIn("impacts", steps[0])
            self.assertNotIn("change", steps[1])
            self.assertNotIn("impacts", steps[1])
            self.assertEqual(
                payload["moduleViews"],
                {"src/app/service.py": {"direct": ["sequence:order-flow"], "indirect": [], "referenced": []}},
            )
            json.dumps(payload)

    def test_plain_payload_has_no_change_fields(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_changed_order_flow(root)

            payload = codeviz.Project(root).payload()

            self.assertNotIn("moduleViews", payload)
            for step in payload["sequences"][0]["steps"]:
                self.assertNotIn("change", step)
                self.assertNotIn("impacts", step)

    def _make_broken_models_project(self, root: Path):
        files = {
            "src/shop/__init__.py": "",
            "src/shop/orders/__init__.py": "",
            "src/shop/orders/money.py": "def round_cents(value):\n    return value\n",
            "src/shop/orders/models.py": (
                "from shop.orders.money import round_cents\n"
                "TAX_RATE = 0.1\n\n\n"
                'class Order:\n    """A placed order."""\n'
            ),
            "src/shop/api/routes.py": (
                "from shop.orders.models import TAX_RATE\n\n\n"
                "def create_order(item):\n    return item * (1 + TAX_RATE)\n"
            ),
        }
        for relpath, text in files.items():
            path = root / relpath
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)
        views = {
            "domain": {
                "name": "orders",
                "title": "Orders",
                "nodes": [
                    {
                        "id": "order",
                        "kind": "entity",
                        "label": "Order",
                        "description": "A placed order.",
                        "path": "src/shop/orders/models.py",
                        "symbol": "Order",
                    }
                ],
                "relationships": [],
            },
            "sequence": {
                "name": "place-order",
                "title": "Place order",
                "steps": [
                    {
                        "source": "Client",
                        "target": "API",
                        "label": "POST /orders",
                        "path": "src/shop/api/routes.py",
                        "symbol": "create_order",
                    }
                ],
            },
        }
        for view_type, view in views.items():
            proc = run_cli(
                "--project", str(root), "--refresh", view_type, "--input", "-",
                input_bytes=json.dumps(view).encode("utf-8"),
            )
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        models = root / "src" / "shop" / "orders" / "models.py"
        models.write_text(
            models.read_text(encoding="utf-8").replace("0.1", "0.2") + "\ndef broken(:\n",
            encoding="utf-8",
        )
        return "src/shop/orders/models.py"

    def test_module_that_stops_parsing_stays_a_modified_module_with_unknown_symbols(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            models = self._make_broken_models_project(root)
            routes = "src/shop/api/routes.py"

            payload = codeviz.Project(root, diff=True).payload()

            parse_error = payload["current"]["nodes"][models]["parseError"]
            self.assertTrue(parse_error.startswith(f"{models}:8: "))
            self.assertIn(f"{routes}|{models}", payload["current"]["edges"])
            entry = payload["moduleDiffs"][models]
            self.assertEqual(entry["lines"], {"added": 3, "removed": 1})
            self.assertEqual(entry["symbols"], {})
            self.assertIsNone(entry["interface"])
            order = payload["domains"][0]["nodes"][0]
            self.assertEqual(order["change"], {"status": "modified", "scope": "module"})
            self.assertEqual((order["stale"], order["staleReason"]), (True, "unparsed"))
            self.assertEqual(order["doc"], "A placed order.")
            self.assertNotIn("docRows", order)
            self.assertEqual(
                payload["sequences"][0]["steps"][0]["impacts"],
                [{"via": models, "through": [], "names": [], "scope": "module"}],
            )

            proc = run_cli("changes", "--project", str(root))
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
            changes = json.loads(proc.stdout.decode("utf-8"))
            code = changes["codeChanges"]
            self.assertEqual(code["removedModules"], [])
            self.assertEqual(
                code["modifiedModules"],
                [
                    {
                        "path": models,
                        "isTest": False,
                        "doc": "",
                        "addedSymbols": [],
                        "removedSymbols": [],
                        "modifiedSymbols": [],
                        "parseError": parse_error,
                    }
                ],
            )
            self.assertEqual((code["addedEdgeCount"], code["removedEdgeCount"]), (0, 0))
            self.assertEqual(
                [item["staleReason"] for view in changes["staleViews"] for item in view["staleItems"]],
                ["unparsed"],
            )

            proc = run_cli("inspect", "--project", str(root), "--path", "src/shop/orders")
            self.assertEqual(proc.returncode, 0, proc.stderr.decode())
            files = {item["path"]: item for item in json.loads(proc.stdout.decode("utf-8"))["files"]}
            self.assertEqual(files[models]["parseError"], parse_error)
            self.assertNotIn("parseError", files["src/shop/orders/money.py"])

    def test_refresh_rejects_evidence_in_a_module_that_does_not_parse(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            models = self._make_broken_models_project(root)
            view = {
                "name": "broken",
                "title": "Broken",
                "nodes": [
                    {"id": "order", "kind": "entity", "label": "Order", "description": "An order.", "path": models}
                ],
                "relationships": [],
            }

            proc = run_cli(
                "--project", str(root), "--refresh", "domain", "--input", "-",
                input_bytes=json.dumps(view).encode("utf-8"),
            )

            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("does not parse", proc.stderr.decode())

    def test_export_marks_the_payload_script(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)

            out = codeviz.export_html(codeviz.Project(root).payload(), root / "report.html")

            html = out.read_text(encoding="utf-8")
            self.assertEqual(
                html.count('<script id="codeviz-payload">\nwindow.__CODEVIZ_STATIC_PAYLOAD__ = '), 1
            )

    def test_payload_names_a_plain_folder_by_its_folder_name(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve() / "plain-app"
            root.mkdir()
            self._make_sample_project(root)

            payload = codeviz.Project(root).payload()

            self.assertEqual(payload["projectName"], "plain-app")
            self.assertEqual(payload["projectWorktree"], "")

    def test_payload_names_a_subfolder_project_after_its_repository(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td).resolve() / "shop"
            root = repo / "services" / "api"
            root.mkdir(parents=True)
            self._make_sample_project(root)
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)

            payload = codeviz.Project(root).payload()

            self.assertEqual(payload["projectName"], "shop/services/api")
            self.assertEqual(payload["projectWorktree"], "")

    def test_payload_names_a_linked_worktree_and_its_repository(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td).resolve() / "shop"
            repo.mkdir()
            self._make_sample_project(repo)
            subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=repo, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=repo, check=True)
            subprocess.run(["git", "add", "."], cwd=repo, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)
            worktree = Path(td).resolve() / "shop-feat"
            subprocess.run(
                ["git", "worktree", "add", str(worktree), "-b", "feat"],
                cwd=repo,
                check=True,
                capture_output=True,
            )

            linked = codeviz.Project(worktree).payload()
            main = codeviz.Project(repo).payload()

            self.assertEqual(linked["projectName"], "shop")
            self.assertEqual(linked["projectWorktree"], "shop-feat")
            self.assertEqual(main["projectName"], "shop")
            self.assertEqual(main["projectWorktree"], "")

    def test_scan_cache_reuses_current_json_and_invalidates_on_edit(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            p1 = codeviz.Project(root)
            g1 = p1.scan()
            self.assertTrue((root / ".codeviz" / "analysis" / "scan-cache.json").is_file())

            p2 = codeviz.Project(root)
            with mock.patch("codeviz.analyze", side_effect=AssertionError("should load from scan-cache")):
                g2 = p2.scan()
            self.assertEqual(g2, g1)

            (root / "src" / "app" / "service.py").write_text(
                '"""주문 서비스"""\n\ndef place_order(item: str) -> str:\n    return item\n\ndef extra():\n    return 1\n',
                encoding="utf-8",
            )
            g3 = p2.scan()
            self.assertIn("extra", g3["nodes"]["src/app/service.py"]["symbols"])

    def test_http_data_gzip_and_symbol_hot_reload(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            self._make_sample_project(root)
            proc = subprocess.Popen(
                [sys.executable, str(SCRIPTS_DIR / "codeviz.py"), "--project", str(root), "--no-open"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                port = int(proc.stdout.readline().strip().rsplit(":", 1)[1].rstrip("/"))
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request(
                    "GET",
                    "/data.json",
                    headers={"Host": f"127.0.0.1:{port}", "Accept-Encoding": "gzip, deflate"},
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Content-Encoding"), "gzip")
                etag = resp.getheader("ETag")
                payload = json.loads(gzip.decompress(resp.read()).decode("utf-8"))
                self.assertIn("src/app/service.py", payload["current"]["nodes"])

                conn.request(
                    "GET",
                    "/data.json",
                    headers={"Host": f"127.0.0.1:{port}", "If-None-Match": etag, "Accept-Encoding": "gzip"},
                )
                resp304 = conn.getresponse()
                self.assertEqual(resp304.status, 304)
                resp304.read()

                conn.request(
                    "GET",
                    "/symbol.json?path=src/app/service.py&symbol=place_order",
                    headers={"Host": f"127.0.0.1:{port}"},
                )
                s1 = conn.getresponse()
                self.assertEqual(s1.status, 200)
                s1.read()

                (root / "src" / "app" / "service.py").write_text(
                    '"""주문 서비스"""\n\ndef place_order(item: str) -> str:\n    return item\n\ndef refund_order() -> bool:\n    return True\n',
                    encoding="utf-8",
                )
                conn.request(
                    "GET",
                    "/symbol.json?path=src/app/service.py&symbol=refund_order",
                    headers={"Host": f"127.0.0.1:{port}"},
                )
                s2 = conn.getresponse()
                self.assertEqual(s2.status, 200)
                s2_data = json.loads(s2.read())
                self.assertEqual(s2_data["symbol"], "refund_order")

                conn.request(
                    "GET",
                    "/symbol.json?path=src/app/service.py&symbol=nonexistent",
                    headers={"Host": f"127.0.0.1:{port}"},
                )
                s404 = conn.getresponse()
                self.assertEqual(s404.status, 404)
                s404.read()
                conn.close()
            finally:
                proc.terminate()
                proc.wait(timeout=5)
                proc.stdout.close()
                proc.stderr.close()

    def test_diff_raw_impacts_flag_and_validation(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            (root / "src" / "app").mkdir(parents=True)
            (root / "src" / "app" / "__init__.py").write_text("", encoding="utf-8")
            target = root / "src" / "app" / "target.py"
            target.write_text('def run():\n    """v1"""\n    return 1\n', encoding="utf-8")
            (root / "src" / "app" / "caller.py").write_text(
                "from app.target import run\n\ndef entry():\n    return run()\n",
                encoding="utf-8",
            )
            subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "t@example.com"], cwd=root, check=True)
            subprocess.run(["git", "config", "user.name", "Tester"], cwd=root, check=True)
            subprocess.run(["git", "add", "."], cwd=root, check=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)

            seq = {
                "name": "call-flow",
                "title": "Call flow",
                "steps": [
                    {
                        "source": "Client",
                        "target": "Caller",
                        "label": "Call run",
                        "path": "src/app/caller.py",
                        "symbol": "entry",
                    }
                ],
            }
            refresh = run_cli(
                "--project",
                str(root),
                "--refresh",
                "sequence",
                "--input",
                "-",
                input_bytes=json.dumps(seq).encode("utf-8"),
            )
            self.assertEqual(refresh.returncode, 0, refresh.stderr.decode())

            target.write_text('def run():\n    """v2 docstring only"""\n    return 1\n', encoding="utf-8")

            default_proc = run_cli("--project", str(root), "--diff", "--once")
            self.assertEqual(default_proc.returncode, 0, default_proc.stderr.decode())
            default_payload = json.loads(default_proc.stdout.decode("utf-8"))
            self.assertNotIn("rawImpacts", default_payload)
            self.assertIn("src/app/target.py", default_payload["moduleDiffs"])
            self.assertNotIn("impacts", default_payload["sequences"][0]["steps"][0])

            raw_proc = run_cli("--project", str(root), "--diff", "--raw-impacts", "--once")
            self.assertEqual(raw_proc.returncode, 0, raw_proc.stderr.decode())
            raw_payload = json.loads(raw_proc.stdout.decode("utf-8"))
            self.assertIs(raw_payload["rawImpacts"], True)
            self.assertEqual(
                raw_payload["sequences"][0]["steps"][0]["impacts"],
                [{"via": "src/app/target.py", "through": [], "names": ["run"], "scope": "symbol"}],
            )

            for bad_args in (
                ("--project", str(root), "--raw-impacts"),
                ("init", "--project", str(root), "--raw-impacts"),
                ("inspect", "--project", str(root), "--raw-impacts"),
                ("changes", "--project", str(root), "--raw-impacts"),
                ("--project", str(root), "--refresh", "sequence", "--raw-impacts"),
            ):
                bad_proc = run_cli(*bad_args)
                self.assertNotEqual(bad_proc.returncode, 0, bad_args)


if __name__ == "__main__":
    unittest.main()
