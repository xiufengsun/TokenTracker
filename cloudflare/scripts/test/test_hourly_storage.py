"""Exercise the shipped SQL, including the same bounded page used against D1."""

import importlib.util
from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("hourly_storage", ROOT / "scripts/hourly_storage.py")
storage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storage)

HOUR = "2026-10-01T01:30:00.654321Z"
CUTOFF = "2026-12-01T00:00:00.000000Z"


class HourlyStorage(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("PRAGMA foreign_keys=ON")
        for f in sorted((ROOT / "migrations").glob("*.sql")):
            self.db.executescript(f.read_text())

    def seed(self, owner, hour=HOUR, modified=HOUR):
        self.db.execute("""INSERT INTO tokentracker_hourly VALUES(
            ?, 'device', 'grok', 'model', ?, 9223372036854775806, 3, 4, 5, 6, 7, NULL, 9,
            '2026-10-01T00:00:00.123456Z', ?, '0.00123000', '{"version":1,"note":"cost"}'
        )""", (owner, hour, modified))

    def page(self, size=10, after=None):
        return storage.result(self.batch(storage.page(size, CUTOFF, after)))

    def batch(self, requests):
        self.db.commit()
        with self.db:
            self.db.execute("BEGIN")
            response = []
            for request in requests:
                cur = self.db.execute(request["sql"], request["params"])
                rows = [dict(zip([c[0] for c in cur.description], row)) for row in cur]
                response.append({"success": True, "results": rows})
        return response

    def rows(self, table):
        return self.db.execute("SELECT * FROM " + table + " ORDER BY " + storage.KEY).fetchall()

    def test_roundtrip_and_logical_delete(self):
        self.seed("a")
        self.seed("b", modified="2026-10-01T00:00:00Z")
        self.db.execute("INSERT INTO report_profile_generation VALUES('a','held')")
        self.db.execute("DELETE FROM report_dirty_days")
        original = self.rows("tokentracker_hourly")
        self.assertEqual(self.page()[1:], (2, 2))
        self.assertEqual(self.rows("tokentracker_hourly"), [])
        self.assertEqual(self.rows("hourly_usage"), original)
        self.assertEqual(self.page(), (None, 0, 0))
        self.assertEqual(self.db.execute("SELECT count(*) FROM hourly_clock").fetchone(), (1,))
        self.assertEqual(self.db.execute("SELECT count(*) FROM report_dirty_days").fetchone(), (0,))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "Restore archived usage"):
            self.db.execute("""INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,created_at,updated_at)
                VALUES ('a','device','grok','model',?,'different','different')""", (HOUR,))
        self.db.execute("INSERT INTO hourly_restore SELECT * FROM hourly_restore WHERE user_id='a'")
        self.assertEqual(self.rows("hourly_usage"), original)
        self.assertEqual(self.db.execute("SELECT * FROM report_profile_generation").fetchall(), [("a", "held")])
        self.assertEqual(self.db.execute("SELECT count(*) FROM report_dirty_days").fetchone(), (0,))
        self.db.execute("DELETE FROM hourly_slots")
        self.assertEqual(self.rows("hourly_usage"), original[:1])
        self.assertEqual(self.db.execute("SELECT * FROM report_changed_accounts").fetchall(), [("2026-10-01", "b")])
        self.assertIsNone(self.db.execute("SELECT 1 FROM hourly_series").fetchone())
        self.assertIsNone(self.db.execute("PRAGMA foreign_key_check").fetchone())

    def test_corruption_aborts_the_whole_page(self):
        self.seed("a")
        self.seed("b")
        self.db.execute("""CREATE TRIGGER corrupt AFTER INSERT ON hourly_slots WHEN NEW.series=2 BEGIN
            UPDATE hourly_slots SET billable_total_tokens=0 WHERE series=NEW.series;
        END""")
        self.db.commit()
        original = self.rows("tokentracker_hourly")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "round trip failed"):
            self.page()
        self.assertEqual(self.rows("tokentracker_hourly"), original)
        self.assertEqual(self.rows("hourly_archive"), [])
        self.assertIsNone(self.db.execute("SELECT 1 FROM hourly_clock").fetchone())

    def test_hot_and_noncanonical_keys_do_not_block_the_cursor(self):
        self.seed("a", modified=CUTOFF)
        self.seed("b", hour="2026-10-01T01:30:00Z")
        self.seed("c")
        self.seed("d")
        original = self.rows("hourly_usage")
        after, scanned, moved = self.page(2)
        self.assertEqual((scanned, moved), (2, 0))
        self.assertEqual(self.page(1, after)[1:], (1, 1))
        self.assertEqual(self.page()[1:], (3, 1))
        self.assertEqual(self.rows("hourly_usage"), original)
        self.assertEqual(self.rows("tokentracker_hourly"), original[:2])
        for limit in (0, -1, storage.MAX_PAGE + 1):
            with self.assertRaises(ValueError):
                storage.page(limit, CUTOFF)

    def test_group_skips_neither_hot_keys_nor_a_partial_last_page(self):
        for i in range(5301):
            self.seed(f"u{i:04}", modified=CUTOFF if i < 1000 or i % 3 == 0 else HOUR)
        self.db.execute("DELETE FROM report_dirty_days")
        self.db.commit()
        original = self.rows("hourly_usage")
        after = ("",) * 5
        moved = seen = 0
        for size, expected in [(1001, 1001), (4000, 4000), (3100, 300), (1500, 0)]:
            stmts = storage.grouped_page(size, CUTOFF, after)
            self.assertTrue(all(x["params"][1] <= 1000 for x in stmts))
            for request in stmts:
                paths = [r[3] for r in self.db.execute("EXPLAIN QUERY PLAN " + request["sql"], request["params"])]
                self.assertTrue(any("SEARCH tokentracker_hourly USING PRIMARY KEY" in p for p in paths), paths)
                self.assertFalse(any("SCAN tokentracker_hourly" in p for p in paths))
            key, scanned, packed = storage.grouped_result(self.batch(stmts))
            self.assertEqual(scanned, expected)
            seen += scanned
            moved += packed
            if scanned:
                self.assertGreater(key, after)
            after = key
        self.assertIsNone(after)
        self.assertEqual(seen, 5301)
        self.assertEqual(moved, sum(i % 3 != 0 for i in range(1000, 5301)))
        self.assertEqual(self.rows("hourly_usage"), original)
        self.assertIsNone(self.db.execute("SELECT 1 FROM report_dirty_days LIMIT 1").fetchone())
        # A fresh pass over the remaining hot prefix still advances.
        key, scanned, packed = storage.grouped_result(self.batch(storage.grouped_page(4000, CUTOFF, ("",) * 5)))
        self.assertEqual((scanned, packed), (seen - moved, 0))
        self.assertIsNotNone(key)

    def test_group_rolls_back_the_upper_page_on_lower_page_corruption(self):
        for i in range(3002):
            self.seed(f"u{i:04}")
        self.db.execute("""CREATE TRIGGER inject AFTER INSERT ON hourly_slots
            WHEN (SELECT user_id FROM hourly_series WHERE id=NEW.series)='u0000'
            BEGIN UPDATE hourly_slots SET total_cost_usd='0' WHERE series=NEW.series AND t=NEW.t; END""")
        self.db.commit()
        original = self.rows("hourly_usage")
        batch = storage.grouped_page(4000, CUTOFF, ("",) * 5)
        self.assertIn("OFFSET 3000", batch[0]["sql"])
        with self.assertRaisesRegex(sqlite3.IntegrityError, "round trip failed"):
            self.batch(batch)
        self.assertEqual(self.rows("tokentracker_hourly"), original)
        for table in ("hourly_series", "hourly_clock", "hourly_slots"):
            self.assertIsNone(self.db.execute("SELECT 1 FROM " + table + " LIMIT 1").fetchone())

    def test_group_rejects_invalid_sizes_and_incomplete_or_reversed_responses(self):
        for limit in (True, 0, -1, 1.25, 4001):
            with self.assertRaises(ValueError):
                storage.grouped_page(limit, CUTOFF, ("",) * 5)
        for cursor in (None, "abcde", ("",) * 4, [""] * 4 + [23]):
            with self.assertRaises(ValueError):
                storage.grouped_page(1000, CUTOFF, cursor)
        for n in (0, 1, 3, 5, 7, 10):
            with self.assertRaisesRegex(RuntimeError, "Incomplete"):
                storage.grouped_result([{}] * n)
        row = {k: "key" for k in storage.KEYS}
        with self.assertRaisesRegex(RuntimeError, "Unordered"):
            storage.grouped_result([{"success": True, "results": [dict(row, scanned=1000, packed=0)]},
                                    {"success": True, "results": []}] * 2)

    def test_archive_prevents_premature_account_closure(self):
        self.seed("a")
        self.page()
        self.db.execute("""INSERT INTO tt_account_deletion_requests(request_id,user_id,session_digest)
            VALUES('case','a','digest')""")
        close = """UPDATE tt_account_deletion_requests SET status='completed',session_digest=NULL,
            user_id=NULL,completed_at='2026-12-21',confirmation_ref='done' WHERE request_id='case'"""
        with self.assertRaisesRegex(sqlite3.IntegrityError, "deletion incomplete"):
            self.db.execute(close)
