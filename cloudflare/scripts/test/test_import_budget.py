"""Exercise the snapshot budget with offline SQLite fixtures and a write recorder."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).resolve().parents[1] / "import-verified-sqlite.py"
mod = runpy.run_path(str(SCRIPT))


class SnapshotBudget(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.source = Path(folder.name) / "fixture.sqlite"
        self.db = sqlite3.connect(self.source)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT UNIQUE);
            CREATE INDEX paid ON users(name) WHERE name IS NOT NULL;
            CREATE TABLE usage(id INTEGER PRIMARY KEY, n INTEGER);
            CREATE TABLE rollups(a TEXT, b TEXT, PRIMARY KEY(a,b)) WITHOUT ROWID;
            CREATE INDEX by_b ON rollups(b);
            INSERT INTO users VALUES('a', 'private-fixture'),('b', NULL);
            INSERT INTO usage VALUES(1,3);
            INSERT INTO rollups VALUES('a','b');
        """)
        self.objects = mod["schema"](self.db)

    def test_rowid_unique_partial_and_without_rowid_indexes(self):
        parts = {label: writes for label, _, writes in mod["chunks"](self.db, self.objects, 1024)}
        # One checkpoint per file. Reserve partial indexes even for a nonmatching row.
        self.assertEqual(parts["users"], 2 * 4 + 1)
        self.assertEqual(parts["usage"], 1 + 1)
        self.assertEqual(parts["rollups"], 2 + 1)

    def test_estimate_is_offline_and_excludes_payloads(self):
        result = subprocess.run([sys.executable, str(SCRIPT), "--source", str(self.source),
                                 "--estimate-only"], capture_output=True, text=True, check=True)
        self.assertNotIn("private-fixture", result.stdout + result.stderr)
        plan = json.loads(result.stdout)
        self.assertGreaterEqual(plan["estimated_written_rows"], 14)
        self.assertEqual(plan["source_bytes"], self.source.stat().st_size)

    def test_wide_cell_scratch_writes_and_resume(self):
        self.db.execute("INSERT INTO users VALUES('wide',?)", ("Z" * 110000,))
        self.db.commit()
        chunks = list(mod["chunks"](self.db, self.objects, 1024))
        wide = next((sql, cost) for label, sql, cost in chunks if b"tt_migration_large_cells" in sql)
        self.assertGreaterEqual(wide[1], 4 + 4 + 1)
        remaining = mod["write_plan"](self.db, self.objects, 1024, 2, None)
        self.assertEqual(remaining["estimated_written_rows"], sum(cost for _,_,cost in chunks[2:]))
        first = mod["write_plan"](self.db, self.objects, 1024, 0, 1)
        self.assertEqual(first["estimated_written_rows"], chunks[0][2])

    def test_over_budget_rejected_before_bootstrap(self):
        remote = Mock()
        remote.api.return_value = {"name": "fixture", "uuid": "test-only"}
        remote.query.return_value = []
        args = SimpleNamespace(source=self.source, receipt=None, fixture=True,
                               page_rows=20, chunk_mib=1, readers=1, verify_only=False,
                               estimate_only=False, account="1" * 32, database="test-only",
                               expect_name="fixture", cf_oauth_file=None, stop_after=None, write_budget=1)
        with patch.dict(mod["transfer"].__globals__, Remote=Mock(return_value=remote),
                        cloudflare_token_provider=Mock()), redirect_stdout(StringIO()):
            with self.assertRaisesRegex(ValueError, "budget"):
                mod["transfer"](args)
        remote.upload.assert_not_called()

    def test_ambiguous_attempt_and_excess_actual_rows_consume_budget(self):
        for failure in (True, False):
            remote = Mock(meter={"written_rows": 0})
            budget = mod["WriteBudget"](10)
            if failure:
                remote.upload.side_effect = mod["TransientTransferError"]("timeout")
                with self.assertRaises(mod["TransientTransferError"]):
                    budget.upload(remote, b"fixture", 7)
            else:
                remote.upload.side_effect = lambda _: remote.meter.update(written_rows=9)
                budget.upload(remote, b"fixture", 3)
            with self.assertRaisesRegex(mod["TransferError"], "budget"):
                budget.upload(remote, b"again", 4)
            remote.upload.assert_called_once()

    def test_resume_exact_budget_does_not_resend_prefix_and_never_counts_remote_table(self):
        dest = sqlite3.connect(":memory:", check_same_thread=False)
        self.addCleanup(dest.close)
        dest.row_factory = sqlite3.Row
        remote = Mock(meter={"written_rows": 0})
        remote.api.return_value = {"name": "fixture", "uuid": "test-only"}

        def query(sql, params=None):
            self.assertNotIn("count(", sql.lower())
            return [dict(row) for row in dest.execute(sql, params or [])]

        remote.query.side_effect = query
        remote.upload.side_effect = lambda payload: dest.executescript(payload.decode())
        args = SimpleNamespace(source=self.source, receipt=None, fixture=True,
                               page_rows=1, chunk_mib=1, readers=1, verify_only=False,
                               estimate_only=False, account="1" * 32, database="test-only",
                               expect_name="fixture", cf_oauth_file=None, stop_after=1,
                               write_budget=mod["write_plan"](self.db, self.objects, 1024**2, -1, 1)["estimated_written_rows"])
        with patch.dict(mod["transfer"].__globals__, Remote=Mock(return_value=remote),
                        cloudflare_token_provider=Mock()), redirect_stdout(StringIO()):
            mod["transfer"](args)
            self.assertEqual(remote.upload.call_count, 2)
            self.assertIn("tt_migration_import_parts", remote.query.call_args.args[0])
            args.stop_after = None
            plan = mod["write_plan"](self.db, self.objects, 1024**2, 1, None)
            args.write_budget = plan["estimated_written_rows"]
            mod["transfer"](args)
            self.assertEqual(remote.upload.call_count, 2 + plan["files"])
            args.verify_only = True
            args.write_budget = None
            mod["transfer"](args)
            self.assertEqual(remote.upload.call_count, 2 + plan["files"])
            for key in ("0", "aa", "z"):
                dest.execute("INSERT INTO users VALUES(?,NULL)", (key,))
                with self.subTest(key=key), self.assertRaises(mod["TransferError"]):
                    mod["transfer"](args)
                dest.execute("DELETE FROM users WHERE id=?", (key,))

    def test_missing_budget_never_opens_a_connection(self):
        args = SimpleNamespace(source=self.source, page_rows=1, chunk_mib=1,
                               estimate_only=False, verify_only=False, stop_after=None, write_budget=None)
        remote = Mock()
        with patch.dict(mod["transfer"].__globals__, Remote=remote):
            with self.assertRaisesRegex(ValueError, "write-budget"):
                mod["transfer"](args)
        remote.assert_not_called()
