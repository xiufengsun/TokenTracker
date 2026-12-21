CREATE TABLE IF NOT EXISTS report_profile_generation (
  user_id TEXT PRIMARY KEY, token TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS profile_generation_account_delete AFTER DELETE ON tt_auth_accounts BEGIN
  DELETE FROM report_profile_generation WHERE user_id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_hourly_insert AFTER INSERT ON tokentracker_hourly BEGIN
  DELETE FROM report_profile_generation WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_hourly_update AFTER UPDATE ON tokentracker_hourly BEGIN
  DELETE FROM report_profile_generation WHERE user_id IN (OLD.user_id,NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_hourly_delete AFTER DELETE ON tokentracker_hourly BEGIN
  DELETE FROM report_profile_generation WHERE user_id=OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_sessions_insert AFTER INSERT ON tokentracker_account_session_states BEGIN
  DELETE FROM report_profile_generation WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_sessions_update AFTER UPDATE ON tokentracker_account_session_states BEGIN
  DELETE FROM report_profile_generation WHERE user_id IN (OLD.user_id,NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_sessions_delete AFTER DELETE ON tokentracker_account_session_states BEGIN
  DELETE FROM report_profile_generation WHERE user_id=OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_devices_insert AFTER INSERT ON tokentracker_devices BEGIN
  DELETE FROM report_profile_generation WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_devices_update AFTER UPDATE OF id,user_id,revoked_at ON tokentracker_devices BEGIN
  DELETE FROM report_profile_generation WHERE user_id IN (OLD.user_id,NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_devices_delete AFTER DELETE ON tokentracker_devices BEGIN
  DELETE FROM report_profile_generation WHERE user_id=OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_settings_insert AFTER INSERT ON tokentracker_user_settings BEGIN
  DELETE FROM report_profile_generation WHERE user_id=NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_settings_update AFTER UPDATE OF user_id,leaderboard_anonymous,leaderboard_public ON tokentracker_user_settings BEGIN
  DELETE FROM report_profile_generation WHERE user_id IN (OLD.user_id,NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_settings_delete AFTER DELETE ON tokentracker_user_settings BEGIN
  DELETE FROM report_profile_generation WHERE user_id=OLD.user_id;
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_cluster_insert AFTER INSERT ON tokentracker_device_machine BEGIN
  DELETE FROM report_profile_generation WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id);
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_cluster_update AFTER UPDATE OF device_id,machine_cluster_id ON tokentracker_device_machine BEGIN
  DELETE FROM report_profile_generation WHERE user_id IN ((SELECT user_id FROM tokentracker_devices WHERE id=OLD.device_id),(SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id));
END;

CREATE TRIGGER IF NOT EXISTS profile_generation_cluster_delete AFTER DELETE ON tokentracker_device_machine BEGIN
  DELETE FROM report_profile_generation WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=OLD.device_id);
END;
