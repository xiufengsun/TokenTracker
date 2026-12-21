-- Pure storage changes must not invalidate caches or enqueue report rebuilds.
DROP TRIGGER profile_generation_hourly_insert;
DROP TRIGGER report_owner_hourly_new;
-- Both invalidations and removal of the verified copy live in one trigger.
-- This also covers an exact reinsert by a writer that omitted hourly_restore.
CREATE TRIGGER report_owner_hourly_new AFTER INSERT ON tokentracker_hourly BEGIN
  INSERT INTO report_account_day_change SELECT substr(NEW.hour_start,1,10),NEW.user_id
    WHERE NOT EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start));
  DELETE FROM hourly_slots WHERE series=(SELECT id FROM hourly_series d WHERE (d.user_id,d.device_id,d.source,d.model)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model))
    AND t=(SELECT t FROM hourly_clock WHERE stamp=NEW.hour_start);
  DELETE FROM report_profile_generation WHERE user_id=NEW.user_id AND changes()=0;
END;

DROP TRIGGER profile_generation_hourly_delete;
CREATE TRIGGER profile_generation_hourly_delete AFTER DELETE ON tokentracker_hourly
WHEN NOT EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(OLD.user_id,OLD.device_id,OLD.source,OLD.model,OLD.hour_start)) BEGIN
  DELETE FROM report_profile_generation WHERE user_id=OLD.user_id;
END;

DROP TRIGGER report_owner_hourly_deleted;
CREATE TRIGGER report_owner_hourly_deleted AFTER DELETE ON tokentracker_hourly
WHEN NOT EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(OLD.user_id,OLD.device_id,OLD.source,OLD.model,OLD.hour_start)) BEGIN
 INSERT INTO report_account_day_change VALUES(substr(OLD.hour_start,1,10),OLD.user_id);
END;

-- A logical deletion (reset or device merge) has no matching restored row.
CREATE TRIGGER hourly_archive_deleted AFTER DELETE ON hourly_slots BEGIN
  INSERT INTO report_account_day_change
    SELECT substr(k.stamp,1,10),d.user_id FROM hourly_series d JOIN hourly_clock k
    WHERE d.id=OLD.series AND k.t=OLD.t AND NOT EXISTS (
      SELECT 1 FROM tokentracker_hourly h WHERE (h.user_id,h.device_id,h.source,h.model)=(d.user_id,d.device_id,d.source,d.model) AND h.hour_start=k.stamp);
  DELETE FROM report_profile_generation WHERE user_id=(
    SELECT d.user_id FROM hourly_series d JOIN hourly_clock k
    WHERE d.id=OLD.series AND k.t=OLD.t AND NOT EXISTS (
      SELECT 1 FROM tokentracker_hourly h WHERE (h.user_id,h.device_id,h.source,h.model)=(d.user_id,d.device_id,d.source,d.model) AND h.hour_start=k.stamp));
  DELETE FROM hourly_series WHERE id=OLD.series AND NOT EXISTS (SELECT 1 FROM hourly_slots WHERE series=OLD.series);
END;

CREATE TRIGGER hourly_require_account_cleanup BEFORE UPDATE ON tt_account_deletion_requests
WHEN EXISTS (SELECT 1 FROM hourly_series WHERE user_id=OLD.user_id)
BEGIN SELECT RAISE(ABORT,'Account deletion incomplete'); END;

DROP TRIGGER report_owner_device_revoke;
CREATE TRIGGER report_owner_device_revoke AFTER UPDATE OF revoked_at ON tokentracker_devices
WHEN OLD.revoked_at IS NOT NEW.revoked_at BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM hourly_usage WHERE user_id=NEW.user_id AND device_id=NEW.id;
END;

DROP TRIGGER report_owner_device_delete;
CREATE TRIGGER report_owner_device_delete BEFORE DELETE ON tokentracker_devices BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM hourly_usage WHERE user_id=OLD.user_id AND device_id=OLD.id;
END;

DROP TRIGGER report_owner_device_insert;
CREATE TRIGGER report_owner_device_insert AFTER INSERT ON tokentracker_devices WHEN NEW.revoked_at IS NULL BEGIN
  INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id
    FROM hourly_usage WHERE user_id=NEW.user_id AND device_id=NEW.id AND source NOT IN ('cursor','trae-cn');
END;

DROP TRIGGER report_owner_cluster_new;
CREATE TRIGGER report_owner_cluster_new AFTER INSERT ON tokentracker_device_machine BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM hourly_usage
 WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id) AND device_id=NEW.device_id;
END;

DROP TRIGGER report_owner_cluster_changed;
CREATE TRIGGER report_owner_cluster_changed AFTER UPDATE OF machine_cluster_id ON tokentracker_device_machine WHEN OLD.machine_cluster_id IS NOT NEW.machine_cluster_id BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM hourly_usage
 WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id) AND device_id=NEW.device_id;
END;

DROP TRIGGER report_owner_cluster_deleted;
CREATE TRIGGER report_owner_cluster_deleted BEFORE DELETE ON tokentracker_device_machine BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM hourly_usage
 WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=OLD.device_id) AND device_id=OLD.device_id;
END;

DROP TRIGGER report_owner_hourly_value_change;
CREATE TRIGGER report_owner_hourly_value_change AFTER UPDATE ON tokentracker_hourly
WHEN OLD.user_id IS NOT NEW.user_id OR OLD.device_id IS NOT NEW.device_id
  OR OLD.source IS NOT NEW.source OR OLD.model IS NOT NEW.model OR OLD.hour_start IS NOT NEW.hour_start
  OR OLD.total_tokens IS NOT NEW.total_tokens OR OLD.input_tokens IS NOT NEW.input_tokens
  OR OLD.output_tokens IS NOT NEW.output_tokens OR OLD.cached_input_tokens IS NOT NEW.cached_input_tokens
  OR OLD.cache_creation_input_tokens IS NOT NEW.cache_creation_input_tokens
  OR OLD.reasoning_output_tokens IS NOT NEW.reasoning_output_tokens
  OR OLD.billable_total_tokens IS NOT NEW.billable_total_tokens OR OLD.conversations IS NOT NEW.conversations
  OR OLD.cost_coverage IS NOT NEW.cost_coverage
  OR CAST(OLD.total_cost_usd AS REAL) IS NOT CAST(NEW.total_cost_usd AS REAL)
  OR NOT EXISTS (
    SELECT 1 FROM report_replay_baselines WHERE day=substr(NEW.hour_start,1,10) AND scope IN ('*','user:'||NEW.user_id)
  )
  -- A timestamp breaks ties between observations of the same source/model/hour.
  -- The two index ranges skip every model from the uploading device. Include
  -- peers from any cluster or revocation state, as a conservative tie check.
  OR (OLD.updated_at IS NOT NEW.updated_at AND EXISTS (
    SELECT 1 FROM (
      SELECT source,model,total_tokens FROM tokentracker_hourly INDEXED BY tokentracker_hourly_user_hour
      WHERE user_id=NEW.user_id AND hour_start=NEW.hour_start AND device_id<NEW.device_id
      UNION ALL
      SELECT source,model,total_tokens FROM tokentracker_hourly INDEXED BY tokentracker_hourly_user_hour
      WHERE user_id=NEW.user_id AND hour_start=NEW.hour_start AND device_id>NEW.device_id
      UNION ALL
      SELECT d.source,d.model,a.total_tokens FROM hourly_series d CROSS JOIN hourly_slots a
        ON a.series=d.id AND a.t=(SELECT t FROM hourly_clock WHERE stamp=NEW.hour_start)
      WHERE d.user_id=NEW.user_id AND d.device_id<>NEW.device_id
        AND d.source=NEW.source AND d.model=NEW.model
    ) AS peer WHERE peer.source=NEW.source AND peer.model=NEW.model AND peer.total_tokens=NEW.total_tokens
  ))
BEGIN
  INSERT INTO report_account_day_change VALUES(substr(NEW.hour_start,1,10),NEW.user_id);
  INSERT INTO report_account_day_change SELECT substr(OLD.hour_start,1,10),OLD.user_id
    WHERE OLD.user_id IS NOT NEW.user_id OR substr(OLD.hour_start,1,10) IS NOT substr(NEW.hour_start,1,10);
END;
