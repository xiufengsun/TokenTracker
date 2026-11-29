-- Numbered 0055 so this filename stays unique on production D1, which already
-- applied a different 0045_report_session_day.sql plus 0046-0054.
-- Snapshot writes after a device reset were blocked for the whole time
-- status stayed 'reset'. Clients only complete after a fully acknowledged
-- re-upload, so a dropped session left the user off every public board.
-- In-flight rows from before the reset are still dropped by timestamp.
DROP TRIGGER IF EXISTS tt_device_reset_guard_insert;
DROP TRIGGER IF EXISTS tt_device_reset_guard_update;
CREATE TRIGGER tt_device_reset_guard_insert BEFORE INSERT ON tokentracker_leaderboard_snapshots
WHEN EXISTS(SELECT 1 FROM tokentracker_cloud_usage_resets r WHERE r.user_id=NEW.user_id AND
  julianday(NEW.generated_at) < julianday(COALESCE(r.completed_at,r.reset_at)))
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER tt_device_reset_guard_update BEFORE UPDATE ON tokentracker_leaderboard_snapshots
WHEN EXISTS(SELECT 1 FROM tokentracker_cloud_usage_resets r WHERE r.user_id=NEW.user_id AND
  julianday(NEW.generated_at) < julianday(COALESCE(r.completed_at,r.reset_at)))
BEGIN SELECT RAISE(IGNORE); END;
