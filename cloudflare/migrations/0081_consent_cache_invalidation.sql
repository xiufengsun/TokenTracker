-- Aggregate caches contain counts, never identities. Invalidate all periods on
-- membership changes, including an account disappearing from the live join.
CREATE TRIGGER IF NOT EXISTS board_consent_tokentracker_user_settings_insert
AFTER INSERT ON tokentracker_user_settings WHEN NEW.leaderboard_public=1 BEGIN
  DELETE FROM report_board_totals;
END;
CREATE TRIGGER IF NOT EXISTS board_consent_tokentracker_user_settings_delete
AFTER DELETE ON tokentracker_user_settings WHEN OLD.leaderboard_public=1 BEGIN
  DELETE FROM report_board_totals;
END;
CREATE TRIGGER IF NOT EXISTS board_consent_tokentracker_user_settings_update
AFTER UPDATE ON tokentracker_user_settings WHEN OLD.user_id IS NOT NEW.user_id OR OLD.leaderboard_public IS NOT NEW.leaderboard_public OR OLD.leaderboard_anonymous IS NOT NEW.leaderboard_anonymous BEGIN
  DELETE FROM report_board_totals;
END;
CREATE TRIGGER IF NOT EXISTS board_consent_tt_auth_accounts_delete
AFTER DELETE ON tt_auth_accounts WHEN EXISTS(SELECT 1 FROM tokentracker_user_settings WHERE user_id=OLD.id AND leaderboard_public=1) BEGIN
  DELETE FROM report_board_totals;
END;
CREATE TRIGGER IF NOT EXISTS board_consent_tt_auth_accounts_insert
AFTER INSERT ON tt_auth_accounts WHEN EXISTS(SELECT 1 FROM tokentracker_user_settings WHERE user_id=NEW.id AND leaderboard_public=1) BEGIN
  DELETE FROM report_board_totals;
END;
CREATE TRIGGER IF NOT EXISTS profile_generation_usage_boundary
AFTER UPDATE OF usage_separate_from ON tokentracker_device_machine
WHEN OLD.usage_separate_from IS NOT NEW.usage_separate_from BEGIN
  DELETE FROM report_profile_generation WHERE user_id IN
    (SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id);
END;
