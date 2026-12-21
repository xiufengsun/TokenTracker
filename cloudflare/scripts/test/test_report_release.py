import importlib.util
from pathlib import Path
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

    def test_missing_database_objects_block_release(self):
        with patch.object(release, "request", return_value=[{"results": []}] * 5):
            with self.assertRaisesRegex(SystemExit, "tt_account_deletion_requests"):
                release.check_schema("test")

    def test_dirty_or_outdated_sources_are_rejected(self):
        for responses in [["old", "main"], ["main", "main", " M cloudflare/worker/src/index.ts"]]:
            with patch.object(release, "git", side_effect=responses), self.assertRaises(SystemExit):
                release.main_head()
