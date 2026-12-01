import http.client
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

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
            self.assertEqual(data["edgeCount"], 2)  # test_service -> app/__init__.py and app/service.py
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


if __name__ == "__main__":
    unittest.main()
