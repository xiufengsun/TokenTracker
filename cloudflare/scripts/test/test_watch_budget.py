import importlib.util
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("watch", Path(__file__).parents[1] / "watch-budget.py")
watch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watch)
now = datetime(2026, 12, 22, 12, tzinfo=timezone.utc)


def account(at=now):
    dates = [(at.date() - timedelta(days=i)).isoformat() for i in range(14, 0, -1)]
    sizes = [{"dimensions": {"databaseId": db}, "max": {"databaseSizeBytes": 2_000_000_000}}
             for db in ("first", "second")]
    return {
        "sizes": sizes,
        "storage": [{"dimensions": {**r["dimensions"], "date": day}, "max": dict(r["max"])}
                    for day in dates[-7:] for r in sizes],
        "dailyD1": [{"dimensions": {"date": day}, "sum": {"rowsRead": 1_000, "rowsWritten": 10}} for day in dates],
        "dailyWorkers": [{"dimensions": {"date": day}, "sum": {"requests": 2_000, "cpuTimeUs": 50_000}}
                         for day in dates],
        "cost": [{"sum": {"rowsRead": 20_000, "rowsWritten": 25_000_000}}],
        "workers": [{"sum": {"requests": 3_000, "cpuTimeUs": 60_000}}],
        "service": [{"sum": {"requests": 2000, "errors": 0}, "quantiles": {"requestDurationP95": 320_000}}],
        "bad": [],
        "cron": [{"sum": {"requests": 30, "errors": 0}}],
    }


def maintenance():
    return {
        "version": 1, "observed_at": now.isoformat(), "cutoff": "2026-12-20",
        "primary_bytes": 4_100_000_000, "daily_limit": 153600,
        "page": {"active": 1, "paused": 0, "scanned": 160, "eligible": 100,
                 "oldest_eligible_at": "2026-12-19T01:00:00.000000Z"},
        "daily": [{"day": "2026-12-22", "checked_at": now.isoformat(),
                   "packed": 384, "batches": 4, "full_batches": 4, "ticks": 1}],
        "reports": {"community_at": now.isoformat(), "requested_at": None, "pending_capped": 0,
                    "badges_started_at": now.isoformat(), "badges_completed_at": now.isoformat(),
                    "range_high_water": 312},
    }


class WatchChecks(unittest.TestCase):
    def test_runner_bearer_and_maintenance_identity_are_never_forwarded_to_each_other(self):
        url = "https://runner.actions.githubusercontent.com/token?api-version=2.0"
        with patch.dict(os.environ, ACTIONS_ID_TOKEN_REQUEST_URL=url,
                        ACTIONS_ID_TOKEN_REQUEST_TOKEN="runner-placeholder"), \
                patch.object(watch, "read", return_value={"value": "fixture.claims.signature"}) as request:
            probe = watch.maintenance_request()
            exchange = request.call_args.args[0]
            self.assertIn("&audience=https%3A%2F%2Fapi.tokentracker.cc%2Fmaintenance", exchange.full_url)
            self.assertEqual(exchange.get_header("Authorization"), "Bearer runner-placeholder")
            self.assertNotIn("runner-placeholder", str(probe.headers))
            self.assertIsNone(probe.get_header("Authorization"))
            self.assertIsNone(probe.get_header("X-refresh-secret"))
            self.assertEqual(probe.get_header("X-tt-maintenance-identity"), "fixture.claims.signature")
            self.assertEqual(probe.host, "api.tokentracker.cc")
        for untrusted in ("http://runner.actions.githubusercontent.com", "https://not-actions.githubusercontent.com",
                          "https://runner.actions.githubusercontent.com@untrusted.invalid/"):
            with patch.dict(os.environ, ACTIONS_ID_TOKEN_REQUEST_URL=untrusted), patch.object(watch, "read") as read:
                self.assertRaises(ValueError, watch.maintenance_request)
                read.assert_not_called()

    def test_combined_storage_threshold_and_forecast(self):
        data = account()
        self.assertEqual(watch.assess_account(data, now, 21), ([], []))
        data["sizes"][0]["max"]["databaseSizeBytes"] = 2_750_000_000
        self.assertIn("4.75 GB", watch.assess_account(data, now, 21)[0][0])
        data = account()
        for i, row in enumerate(data["storage"]):
            row["max"]["databaseSizeBytes"] -= (6 - (i // 2)) * 14_000_000
        self.assertIn("30 days", watch.assess_account(data, now, 21)[1][0])

    def test_each_meter_uses_cycle_total_and_robust_pace(self):
        for key, (name, limit) in watch.release.ALLOWANCES.items():
            data = account()
            d1 = key in ("rowsRead", "rowsWritten")
            daily = data["dailyD1" if d1 else "dailyWorkers"]
            daily[0]["sum"][key] = limit
            self.assertEqual(watch.assess_account(data, now, 21), ([], []))
            for row in daily[-4:]:
                row["sum"][key] = limit / 25
            issues, warnings = watch.assess_account(data, now, 21)
            self.assertFalse(issues)
            self.assertIn("seven-day pace", warnings[0])
            for row in daily[-8:]:
                row["sum"][key] = limit / 25
            self.assertIn(name + " forecast", watch.assess_account(data, now, 21)[0][0])
            data["cost" if d1 else "workers"][0]["sum"][key] = limit
            self.assertIn(name + " allowance", watch.assess_account(data, now, 21)[0][0])

    def test_an_earlier_import_warns_while_the_usual_pace_is_sustainable(self):
        # Shape of the December 2026 cycle: 28.8M rows on two days, then about 1M a day.
        data = account(now + timedelta(days=5))
        for row, writes in zip(data["dailyD1"], [0.61, 0.55, 0.65, 0.69, 0.65, 0.63, 7.51, 8.35, 21.34, 7.45, 1.06, 1.13, 1.09, 0.94]):
            row["sum"]["rowsWritten"] = int(writes * 1_000_000)
        for used, text in ((33_756_000, "both trends"), (50_000_000, "exhausted")):
            data["cost"][0]["sum"]["rowsWritten"] = used
            issues, warnings = watch.assess_account(data, now + timedelta(days=5), 21)
            self.assertFalse(issues)
            self.assertIn(text, warnings[0])
        for row in data["dailyD1"][-8:]:
            row["sum"]["rowsWritten"] = 1_700_000
        self.assertIn("exhausted", watch.assess_account(data, now + timedelta(days=5), 21)[0][0])

    def test_a_one_day_import_fails_on_the_following_day_only(self):
        for key, (name, limit) in watch.release.ALLOWANCES.items():
            data = account()
            daily = data["dailyD1" if key in ("rowsRead", "rowsWritten") else "dailyWorkers"]
            daily[-1]["sum"][key] = limit / 10
            self.assertIn(name + " used a tenth", watch.assess_account(data, now, 21)[0][0])
            daily[-1]["sum"][key], daily[-2]["sum"][key] = daily[-2]["sum"][key], limit / 10
            self.assertEqual(watch.assess_account(data, now, 21), ([], []))

    def test_prior_burst_does_not_erase_current_improvement(self):
        data = account()
        for row in data["dailyD1"][:-4]:
            row["sum"]["rowsWritten"] = 2_000_000
        issues, warnings = watch.assess_account(data, now, 21)
        self.assertFalse(issues)
        self.assertIn("two-week pace", warnings[0])

    def test_renewal_boundary_and_ten_minute_ingestion_lag(self):
        start = now.replace(day=21, hour=0)
        data = account(start)
        data["cost"], data["workers"] = [], []
        with patch.dict(os.environ, CLOUDFLARE_ACCOUNT_ID="test", CLOUDFLARE_API_TOKEN="placeholder"), \
                patch.object(watch, "read", return_value={"data": {"viewer": {"accounts": [data]}}}) as read:
            self.assertEqual(watch.query_account(start + timedelta(minutes=10), 21), ([], []))
            variables = watch.json.loads(read.call_args.args[0].data)["variables"]
            self.assertEqual(variables["start"], variables["end"])
            self.assertEqual(variables["end"], "2026-12-21T00:00:00Z")
        self.assertRaises(ValueError, watch.assess_account, data, start + timedelta(minutes=10), 21)

    def test_rejects_missing_duplicate_invalid_and_truncated_samples(self):
        for fault in (
            lambda d: d["sizes"].clear(),
            lambda d: d["sizes"].append(d["sizes"][0]),
            lambda d: d["storage"].extend(d["storage"] * 50),
            lambda d: d["dailyWorkers"].pop(),
            lambda d: d["dailyD1"][0]["sum"].update(rowsRead=-1),
            lambda d: d["cost"][0]["sum"].update(rowsWritten=float("nan")),
            lambda d: d["workers"][0]["sum"].update(requests=True),
            lambda d: d["cron"].clear(),
        ):
            data = account()
            fault(data)
            self.assertRaises(ValueError, watch.assess_account, data, now, 21)

    def test_scheduled_errors_and_all_fetch_traffic(self):
        data = account()
        data["bad"] = [{"sum": {"requests": 1}}]
        data["service"][0]["quantiles"]["requestDurationP95"] = 1_000_000
        issues, warnings = watch.assess_account(data, now, 21)
        self.assertEqual((len(issues), len(warnings)), (0, 2))
        data["bad"][0]["sum"]["requests"] = 6
        data["cron"][0]["sum"]["errors"] = 1
        self.assertEqual(len(watch.assess_account(data, now, 21)[0]), 2)

    def test_bounded_maintenance_status(self):
        data = maintenance()
        self.assertEqual(watch.assess_maintenance(data, now), ([], []))
        data["page"].update(paused=1, oldest_eligible_at="2026-12-18T01:00:00Z")
        data["daily"][0].update(packed=data["daily_limit"], checked_at="2026-12-22T09:00:00Z")
        data["reports"].update(community_at=None, requested_at="2026-12-22T10:00:00Z", pending_capped=257)
        issues, warnings = watch.assess_maintenance(data, now)
        self.assertEqual((len(issues), len(warnings)), (5, 2))
        data["page"]["scanned"] = 161
        self.assertRaises(ValueError, watch.assess_maintenance, data, now)
        data = maintenance()
        data["observed_at"] = (now - timedelta(hours=1)).isoformat()
        self.assertRaises(ValueError, watch.assess_maintenance, data, now)

    def test_badges_must_finish_even_without_an_explicit_request(self):
        data = maintenance()
        data["reports"]["badges_completed_at"] = (now - timedelta(hours=6)).isoformat()
        self.assertEqual(watch.assess_maintenance(data, now), ([], []))
        data["reports"]["badges_started_at"] = (now - timedelta(minutes=36)).isoformat()
        self.assertIn("recovery interval", watch.assess_maintenance(data, now)[0][0])
        data["reports"]["badges_completed_at"] = (now - timedelta(hours=8)).isoformat()
        self.assertIn("seven hours", watch.assess_maintenance(data, now)[0][0])
        data["reports"]["range_high_water"] = 360
        self.assertIn("invocation limit", watch.assess_maintenance(data, now)[1][0])
