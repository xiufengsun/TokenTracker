import importlib.util
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("release", Path(__file__).parents[1] / "check-report-deployment.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseChecks(unittest.TestCase):
    def test_lost_modules_are_rejected(self):
        code = (release.OUTPUT / "bundle/index.js").read_text()
        release.check_bundle(code)
        for group, markers in release.FEATURES.items():
            with self.subTest(group=group), self.assertRaisesRegex(SystemExit, group):
                release.check_bundle(code.replace(markers[0], "missing"))

    def test_only_the_reviewed_running_predecessor_can_lack_the_new_reader(self):
        code = (release.OUTPUT / "bundle/index.js").read_text().replace("hourly_points", "absent")
        digest = release.hashlib.sha256(code.encode()).hexdigest()
        with patch.object(release, "PRE_HOURLY_STORAGE", digest), patch.object(release, "request") as query:
            with self.assertRaisesRegex(SystemExit, "hourly storage"):
                release.check_bundle(code)
            with self.assertRaisesRegex(SystemExit, "hourly storage"):
                release.check_bundle(code + " ", running_db="fixture")
            query.assert_not_called()
            query.return_value = [{"results": []}]
            release.check_bundle(code, running_db="fixture")
            query.assert_called_once_with("/d1/database/fixture/query", {"sql": "SELECT 1 FROM hourly_slots LIMIT 1"})
            query.return_value = [{"results": [{"1": 1}]}]
            with self.assertRaisesRegex(SystemExit, "cannot read"):
                release.check_bundle(code, running_db="fixture")

    def test_dropped_week_timer_is_rejected(self):
        config = {"name": release.WORKER, "domains": ["api.tokentracker.cc"],
                  "env": {"USAGE_MIRROR_SOURCE_URL": {"value": ""}},
                  "triggers": [{"type": "scheduled", "schedule": t} for t in release.TIMERS if t != "7,37 * * * *"]}
        with self.assertRaisesRegex(SystemExit, "trigger drift"):
            release.check_config(config)

    def test_an_intervening_release_is_not_overwritten(self):
        with patch.object(release, "request", return_value={"deployments": [{"versions": [{"version_id": "new", "percentage": 100}]}]}):
            with self.assertRaisesRegex(SystemExit, "Production changed"):
                release.check_head("reviewed")

    def test_v92_reconciliation_requires_exact_module_and_unchanged_pricing_sources(self):
        live = {"number": 92, "annotations": {"workers/message": release.OVERLAY_MESSAGE}}
        prior = b"fixture " + release.OVERLAY_BASE.encode()
        code = (release.OUTPUT / "bundle/index.js").read_bytes()
        digest = release.hashlib.sha256(prior).hexdigest()
        with patch.object(release, "OVERLAY_DIGEST", digest), patch.object(release, "git", return_value="") as git:
            self.assertEqual(release.check_provenance(live, prior, code), digest)
            self.assertEqual(git.call_count, 3)
            self.assertEqual(git.call_args_list[0].args, ("merge-base", "--is-ancestor", release.OVERLAY_BASE, release.OVERLAY_PRICING))
            self.assertEqual(git.call_args_list[1].args, ("merge-base", "--is-ancestor", release.OVERLAY_PRICING, "HEAD"))
            for metadata, module in ((live, prior + b" "), ({**live, "number": 93}, prior),
                                     ({**live, "annotations": {"workers/message": "other"}}, prior)):
                with self.assertRaisesRegex(SystemExit, "Untracked"):
                    release.check_provenance(metadata, module, code)
            with self.assertRaisesRegex(SystemExit, "Missing reconciled pricing"):
                release.check_provenance(live, prior, code.replace(b"spark-x2.6-1.7b", b"absent"))
            self.assertEqual(git.call_args_list[2].args[-3:], release.OVERLAY_SOURCES)
            git.return_value = "worker/src/report-usage.ts"
            with self.assertRaisesRegex(SystemExit, "Recheck changes"):
                release.check_provenance(live, prior, code)

    def test_other_versions_still_require_a_matching_git_digest_and_ancestor(self):
        digest = release.hashlib.sha256(b"candidate").hexdigest()
        tag = f"git:{release.OVERLAY_PRICING} sha256:{digest}"
        live = {"number": 86, "annotations": {"workers/message": tag}}
        with patch.object(release, "git") as git:
            self.assertEqual(release.check_provenance(live, b"candidate", b"next"), digest)
            git.assert_called_once_with("merge-base", "--is-ancestor", release.OVERLAY_PRICING, "HEAD")
            with self.assertRaisesRegex(SystemExit, "Untracked"):
                release.check_provenance(live, b"candidate modified", b"next")

    def test_session_bridge_only_moves_to_a_later_date(self):
        now = int(datetime.now(timezone.utc).timestamp())
        live = {release.LEGACY_EXPIRY: {"text": str(now - 86400)}}
        release.check_expiry_extension(live, str(now + 30 * 86400))
        for bindings, value in ((live, str(now - 86400)), (live, str(now - 90000)), (live, "soon"), ({}, str(now + 86400)),
                                ({release.LEGACY_EXPIRY: {"text": str(now + 2 * 86400)}}, str(now + 86400))):
            with self.subTest(value=value), self.assertRaises(SystemExit):
                release.check_expiry_extension(bindings, value)

    def live_check(self, current, value, extend, origin="https://legacy"):
        live = {"number": 93, "compatibility_date": "d", "compatibility_flags": [], "bindings": [
            {"name": "DB", "type": "d1", "id": "db"},
            {"name": release.LEGACY_EXPIRY, "type": "plain_text", "text": current},
            {"name": "LEGACY_AUTH_ORIGIN", "type": "plain_text", "text": "https://legacy"}]}
        config = {"compatibilityDate": "d", "compatibilityFlags": [], "env": {
            "DB": {"type": "d1", "id": "db"}, release.LEGACY_EXPIRY: {"type": "text", "value": value},
            "LEGACY_AUTH_ORIGIN": {"type": "text", "value": origin}}}
        with patch.dict(os.environ, {"TT_PRODUCTION_D1_ID": "db"}), patch.multiple(release,
                check_head=lambda *_: None, version=lambda _: (live, b""), check_provenance=lambda *_: release.BASELINE,
                check_schedules=lambda _: 8, check_config=lambda _: None, check_schema=lambda _: None):
            return release.check_live("v", b"code", config, extend)

    def test_live_check_accepts_a_new_bridge_date_only_when_requested(self):
        now = int(datetime.now(timezone.utc).timestamp())
        old, new = str(now - 60), str(now + 86400)
        self.live_check(old, new, True)
        with self.assertRaisesRegex(SystemExit, "drift: LEGACY_AUTH_EXPIRES_AT"):
            self.live_check(old, new, False)
        with self.assertRaisesRegex(SystemExit, "drift: LEGACY_AUTH_ORIGIN"):
            self.live_check(old, new, True, origin="https://other")

    def test_extension_uploads_one_changed_binding_and_inherits_the_rest(self):
        now = int(datetime.now(timezone.utc).timestamp())
        new = str(now + 86400)
        live = {"id": "00000000-0000-0000-0000-000000000001", "main_module": "index.js", "compatibility_date": "d",
                "compatibility_flags": [], "placement": {"mode": "smart"}, "annotations": {"workers/message": "old"},
                "bindings": [{"name": "DB", "type": "d1", "id": "db"},
                             {"name": release.LEGACY_EXPIRY, "type": "plain_text", "text": str(now - 60)}]}
        for tampered in (False, True):
            posts = []

            def request(path, data=None, content_type="application/json"):
                posts.append((path, data))
                return {"id": "00000000-0000-0000-0000-000000000002"}

            def uploaded(_):
                body = posts[0][1].decode()
                meta = json.loads(body.split("\r\n\r\n", 1)[1].split("\r\n--", 1)[0])
                self.assertEqual(meta["bindings"], [{"name": "DB", "type": "inherit"},
                    {"name": release.LEGACY_EXPIRY, "type": "plain_text", "text": new}])
                bindings = [{**live["bindings"][0], "id": "other" if tampered else "db"}, {**live["bindings"][1], "text": new}]
                return {**live, "annotations": meta["annotations"], "bindings": bindings}, b"code"

            with patch.multiple(release, request=request, version=uploaded, check_head=lambda *_: None, probe=lambda *_: None,
                    check_schedules=lambda _: 8, check_schema=lambda _: None, main_head=lambda: "a" * 40):
                if tampered:
                    with self.assertRaisesRegex(SystemExit, "Uploaded settings changed: bindings"):
                        release.deploy("a" * 40, live, b"code", legacy_expiry=new)
                    self.assertEqual(len(posts), 1)
                else:
                    release.deploy("a" * 40, live, b"code", legacy_expiry=new)
                    self.assertTrue(posts[-1][0].endswith("/deployments"))

    def test_missing_database_objects_block_release(self):
        with patch.object(release, "request", return_value=[{"results": []}] * 5):
            with self.assertRaisesRegex(SystemExit, "tt_account_deletion_requests"):
                release.check_schema("test")

    def test_live_migrations_never_drop_a_large_hourly_index(self):
        with closing(sqlite3.connect(":memory:")) as db:
            approved = None

            def block_hourly_drop(action, name, table, database, source):
                if action == sqlite3.SQLITE_DROP_INDEX and table == "tokentracker_hourly" and name != approved:
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            db.set_authorizer(block_hourly_drop)
            for path in sorted((release.ROOT / "migrations").glob("*.sql")):
                approved = None
                with self.subTest(migration=path.name):
                    if path.name == "0084_retire_deepseek_lookup.sql":
                        approved = "tokentracker_hourly_deepseek_hour"
                        row = db.execute("SELECT sql FROM sqlite_master WHERE type='index' AND name=?", (approved,)).fetchone()
                        self.assertIsNotNone(row)
                        self.assertEqual(" ".join(row[0].split()),
                            "CREATE INDEX tokentracker_hourly_deepseek_hour ON tokentracker_hourly(hour_start,user_id,device_id,source,model) "
                            "WHERE instr(lower(model),'deepseek-v4-flash') > 0 OR instr(lower(model),'deepseek-v4-pro') > 0")
                    db.executescript(path.read_text())
            approved = None
            with self.assertRaises(sqlite3.DatabaseError):
                db.execute("DROP INDEX tokentracker_hourly_total")

    def test_live_indexes_must_match_the_reviewed_schema(self):
        with closing(sqlite3.connect(":memory:")) as db:
            for path in sorted((release.ROOT / "migrations").glob("*.sql")):
                db.executescript(path.read_text())
            rows = [dict(name=k, sql=v) for k,v in db.execute(
                "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL")]
        with patch.object(release, "request", return_value=[{"results": rows}]):
            release.check_schema("test")
            index = next(r for r in rows if r["name"] == "tokentracker_hourly_total")
            for name in ("snapshot_user", "tokentracker_hourly_deepseek_hour"):
                self.assertFalse(any(row["name"] == name for row in rows), name)
                rows.append(dict(name=name, sql="CREATE INDEX stale ON t(c)"))
                with self.subTest(name=name), self.assertRaisesRegex(SystemExit, name):
                    release.check_schema("test")
                rows.pop()
            index["sql"] = index["sql"].replace("total_tokens", "input_tokens")
            with self.assertRaisesRegex(SystemExit, "tokentracker_hourly_total"):
                release.check_schema("test")

    def test_nonempty_stale_or_future_boards_fail_validation(self):
        now = datetime(2026, 12, 21, 12, tzinfo=timezone.utc)
        for period, minutes in (("week", 60), ("month", 60), ("total", 420)):
            data = {"entries": [{}], "tools": [], "total_entries": 1,
                    "generated_at": (now - timedelta(minutes=minutes)).isoformat()}
            release.check_board(period, data, now)
            for stamp in [None, "bad", "2026-12-21", (now + timedelta(minutes=2)).isoformat(),
                          (now - timedelta(minutes=minutes+1)).isoformat()]:
                with self.subTest(period=period, stamp=stamp), self.assertRaisesRegex(SystemExit, period):
                    release.check_board(period, {**data, "generated_at": stamp}, now)

    def test_route_propagation_only_retries_the_reviewed_previous_build(self):
        now = datetime.now(timezone.utc).isoformat()
        body = json.dumps({"entries": [{}], "tools": [], "generated_at": now, "total_entries": 1}).encode()
        old, new = "a" * 40, "b" * 40
        def response(commit):
            return body + b"\n" + commit.encode()
        with patch("time.sleep") as sleep, patch("builtins.print"), patch.object(
                release.subprocess, "check_output", side_effect=[response(old), *([response(new)] * 3)]) as curl:
            release.probe(new, old)
            self.assertEqual(curl.call_count, 4)
            sleep.assert_called_once()
        for unexpected in ("", "c" * 40):
            with self.subTest(unexpected=unexpected), patch("time.sleep") as sleep, patch.object(
                    release.subprocess, "check_output", return_value=response(unexpected)) as curl:
                with self.assertRaisesRegex(SystemExit, "verified Git commit"):
                    release.probe(new, old)
                curl.assert_called_once()
                sleep.assert_not_called()
        with patch("time.sleep"), patch.object(release.subprocess, "check_output", return_value=response(old)) as curl:
            with self.assertRaisesRegex(SystemExit, "verified Git commit"):
                release.probe(new, old)
            self.assertLessEqual(curl.call_count, 5)

    def test_schedule_drift_after_upload_blocks_traffic(self):
        live = {"id": "reviewed", "bindings": [{"name": "DB", "id": "db"},
                {"name": "USAGE_MIRROR_SOURCE_URL", "text": ""}],
                "main_module": "index.js", "compatibility_date": "2026-11-19", "compatibility_flags": []}
        code = b"candidate"
        tag = f"git:sha sha256:{release.hashlib.sha256(code).hexdigest()}"
        uploaded = {**live, "annotations": {"workers/message": tag}}
        calls = []
        def mock_request(path, *args):
            calls.append(path)
            if path.endswith("/versions"):
                return {"id": "candidate"}
            if path.endswith("/schedules"):
                return {"schedules": []}
            raise AssertionError("Unexpected call: " + path)
        with patch.object(release, "request", side_effect=mock_request), \
             patch.object(release, "version", return_value=(uploaded, code)), \
             patch.object(release, "main_head", return_value="sha"), \
             patch.object(release, "check_head"), self.assertRaisesRegex(SystemExit, "schedules"):
            release.deploy("sha", live, code)
        self.assertNotIn(release.SCRIPT + "/deployments", calls)

    def test_dirty_or_outdated_sources_are_rejected(self):
        for responses in [["old", "main"], ["main", "main", " M cloudflare/worker/src/index.ts"]]:
            with patch.object(release, "git", side_effect=responses), self.assertRaises(SystemExit):
                release.main_head()


class PlacementChecks(unittest.TestCase):
    def setUp(self):
        self.code = b"verified build"
        self.live = {
            "id": "reviewed", "bindings": [{"name": "DB", "id": "db"}],
            "main_module": "index.js", "compatibility_date": "2026-11-19", "compatibility_flags": [],
            "annotations": {"workers/message": f"git:sha sha256:{release.hashlib.sha256(self.code).hexdigest()}"},
        }

    def run_deployment(self, requested, actual):
        uploaded = {**self.live, "placement": actual}
        with patch.object(release, "request") as submit, \
             patch.object(release, "version", return_value=(uploaded, self.code)), \
             patch.object(release, "main_head", return_value="sha"), \
             patch.object(release, "check_head"), patch.object(release, "check_schedules"), \
             patch.object(release, "check_schema"), patch.object(release, "probe"), patch("builtins.print"):
            self.submit = submit
            submit.return_value = {"id": "candidate"}
            release.deploy("sha", self.live, self.code, requested)
            self.assertEqual([c.args[0] for c in submit.call_args_list],
                             [release.SCRIPT + "/versions", release.SCRIPT + "/deployments"])
            body = submit.call_args_list[0].args[1]
            return json.loads(body.split(b"\r\n\r\n", 1)[1].split(b"\r\n", 1)[0])

    def test_placement_changes_require_the_active_artifact(self):
        self.live["annotations"]["workers/message"] = "another build"
        with self.assertRaisesRegex(SystemExit, "same build"):
            self.run_deployment("smart", {"mode": "smart"})
        self.submit.assert_not_called()

    def test_activation_preservation_and_reversal(self):
        smart = {"mode": "smart"}
        self.assertNotIn("placement", self.run_deployment(None, None))
        self.assertEqual(self.run_deployment("smart", smart)["placement"], smart)
        self.live["placement"] = smart
        self.assertEqual(self.run_deployment(None, smart)["placement"], smart)
        self.assertNotIn("placement", self.run_deployment("off", None))

    def test_unexpected_or_unconfirmed_placement_never_shifts_traffic(self):
        with self.assertRaisesRegex(SystemExit, "placement"):
            self.run_deployment("smart", None)
        self.assertEqual(self.submit.call_count, 1)
        self.live["placement"] = {"mode": "targeted", "region": "unknown"}
        with self.assertRaisesRegex(SystemExit, "placement"):
            self.run_deployment(None, None)
        self.submit.assert_not_called()


class ControlPlaneChecks(unittest.TestCase):
    def setUp(self):
        self.end = datetime(2026, 12, 21, 13, tzinfo=timezone.utc)
        self.now = self.end + timedelta(minutes=7)
        self.rows = [{
            "dimensions": {"datetimeHour": (self.end - timedelta(hours=i)).strftime("%Y-%m-%dT%H:00:00Z")},
            "sum": {"rowsRead": 500, "rowsWritten": 100}, "max": {"databaseSizeBytes": 65536},
        } for i in range(1, 25)]
        self.jobs = [{"cron": timer, "status": "success"}
                     for timer, n in release.DAILY_RUNS.items() for _ in range(n)]

        self.sizes = [{"dimensions": {"databaseId": "fixture"}, "max": {"databaseSizeBytes": 4096}}]
        self.cost = {"rowsRead": 12000, "rowsWritten": 2400}
        self.workers = {"requests": 500, "cpuTimeUs": 30000}
        self.http = [{"sum": {"requests": 498, "errors": 0}, "quantiles": {"requestDurationP95": 405317}}]
        self.failures = []
        self.db_errors = []

    def check(self):
        response = {"viewer": {"accounts": [{"usage": self.rows, "storage": self.rows, "jobs": self.jobs,
            "http": self.http, "failures": self.failures, "dbErrors": self.db_errors,
            "sizes": self.sizes, "cost": [{"sum": self.cost}], "workers": [{"sum": self.workers}]}]}}
        with patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="test", TT_PRODUCTION_D1_ID="fixture"), \
             patch.object(release, "request", return_value=response) as request, patch("builtins.print"):
            try:
                release.check_health(self.now)
            finally:
                self.assertEqual(request.call_count, 1)
                self.assertEqual(request.call_args.args[0], "/graphql")
                self.assertEqual(request.call_args.args[1]["variables"]["to"], "2026-12-21T13:00:00Z")
                self.assertEqual(request.call_args.args[1]["variables"]["last"], "2026-12-21T12:00:00Z")
                self.assertIn('eventType:"fetch"', request.call_args.args[1]["query"])

    def test_complete_hour_window_avoids_sql(self):
        self.check()
        self.rows.pop()
        with self.assertRaisesRegex(SystemExit, "Incomplete"):
            self.check()

    def test_other_databases_and_invocations_share_the_allowance(self):
        self.sizes.append({"dimensions": {"databaseId": "other"}, "max": {"databaseSizeBytes": 4_750_000_000-4097}})
        self.check()
        self.sizes[-1]["max"]["databaseSizeBytes"] += 1
        with self.assertRaisesRegex(SystemExit, "included 5 GB"):
            self.check()
        self.sizes.pop()
        for values, key, limit, message in [
            (self.cost, "rowsWritten", 50_000_000, "write pace"),
            (self.cost, "rowsRead", 25_000_000_000, "read pace"),
            (self.workers, "requests", 10_000_000, "Worker request"),
            (self.workers, "cpuTimeUs", 30_000_000_000, "CPU pace"),
        ]:
            values[key] = limit // 31
            self.check()
            values[key] += 1
            with self.assertRaisesRegex(SystemExit, message):
                self.check()
            values[key] = 10
        self.sizes.clear()
        with self.assertRaisesRegex(SystemExit, "Incomplete"):
            self.check()

    def test_missing_truncated_or_invalid_metrics_are_never_zero(self):
        original = self.sizes
        for self.sizes in [original * 2, [{"dimensions": {"databaseId": "other"}, "max": {"databaseSizeBytes": 1}}],
                           original + [{"dimensions": {"databaseId": str(i)}, "max": {"databaseSizeBytes": 1}}
                                       for i in range(100)]]:
            with self.assertRaisesRegex(SystemExit, "Incomplete"):
                self.check()
        self.sizes = original
        for value in [None, -1, float("nan"), True]:
            self.workers["cpuTimeUs"] = value
            with self.assertRaisesRegex(SystemExit, "Incomplete"):
                self.check()

    def test_http_and_d1_failures_are_independent_of_cron(self):
        self.failures.append({"sum": {"requests": 2}})
        with self.assertRaisesRegex(SystemExit, "HTTP or database errors"):
            self.check()
        self.failures.clear()
        self.db_errors.append({"count": 1})
        with self.assertRaisesRegex(SystemExit, "HTTP or database errors"):
            self.check()
        self.db_errors.clear()
        self.http.clear()
        with self.assertRaisesRegex(SystemExit, "Incomplete HTTP"):
            self.check()

    def test_cycle_respects_renewal_day_and_short_months(self):
        for date, day, start, end in [
            ("2026-12-21", 21, "2026-12-21", "2027-01-21"),
            ("2027-01-20", 21, "2026-12-21", "2027-01-21"),
            ("2027-02-28", 31, "2027-02-28", "2027-03-31"),
            ("2028-02-28", 31, "2028-01-31", "2028-02-29"),
        ]:
            now = datetime.fromisoformat(date).replace(tzinfo=timezone.utc)
            actual = release.billing_window(now, day)
            self.assertEqual([d.date().isoformat() for d in actual], [start, end])
        with patch.object(release, "request") as request, patch("builtins.print"):
            self.assertEqual(release.cycle_budget(self.now.replace(hour=0, minute=3), 21), [])
            request.assert_not_called()

    def test_cycle_reports_consumed_allowance_without_a_production_query(self):
        self.cost["rowsWritten"] = 50_000_000
        response = {"viewer": {"accounts": [{"cost": [{"sum": self.cost}], "workers": [{"sum": self.workers}]}]}}
        with patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="test"), patch.object(
                release, "request", return_value=response) as req, patch("builtins.print") as log:
            self.assertEqual(release.cycle_budget(self.now, 21), ["D1 writes allowance exhausted this cycle"])
            self.assertEqual(req.call_args.args[0], "/graphql")
            self.assertEqual(req.call_args.args[1]["variables"], {
                "account": "test", "from": "2026-12-21T00:00:00Z", "to": "2026-12-21T13:02:00Z"})
            self.assertIn("Worker CPU ms used 30 of 30,000,000", str(log.call_args_list))

    def test_only_outstanding_migration_writes_are_reserved(self):
        self.cost["rowsWritten"] = 6_200_000
        response = {"viewer": {"accounts": [{"cost": [{"sum": self.cost}], "workers": [{"sum": self.workers}]}]}}
        with patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="test"), patch.object(
                release, "request", return_value=response), patch("builtins.print") as log:
            # Metered usage already contains 2M of a planned 24.9M migration.
            self.assertEqual(release.cycle_budget(self.now, 21, 22_900_000), [])
            self.assertIn("available 20,900,000", str(log.call_args_list))
            self.assertIn("no allowance", release.cycle_budget(self.now, 21, 43_800_000)[0])

    def test_missing_and_failing_jobs_are_visible(self):
        self.jobs[0]["status"] = "scriptThrewException"
        with self.assertRaisesRegex(SystemExit, "unsuccessful"):
            self.check()
        self.jobs.pop(0)
        with self.assertRaisesRegex(SystemExit, "missing"):
            self.check()

    def test_capacity_and_write_pace_are_independent(self):
        self.rows[0]["max"]["databaseSizeBytes"] = 9_950_000_000
        with self.assertRaisesRegex(SystemExit, "allocated storage"):
            self.check()
        self.rows[0]["max"]["databaseSizeBytes"] = 512
        self.rows[0]["sum"]["rowsWritten"] = 2_000_000
        with self.assertRaisesRegex(SystemExit, "write pace"):
            self.check()
