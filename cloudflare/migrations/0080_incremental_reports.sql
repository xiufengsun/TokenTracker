-- Bring installations without the incremental report migrations up to date.
-- Existing production tables, queues and triggers are preserved.
DROP TRIGGER IF EXISTS report_hourly_new;
DROP TRIGGER IF EXISTS report_hourly_changed;
DROP TRIGGER IF EXISTS report_hourly_deleted;
DROP TRIGGER IF EXISTS report_session_new;
DROP TRIGGER IF EXISTS report_session_changed;
DROP TRIGGER IF EXISTS report_session_deleted;
DROP TRIGGER IF EXISTS report_device_revoke;
DROP TRIGGER IF EXISTS report_device_delete;
DROP TRIGGER IF EXISTS report_cluster_new;
DROP TRIGGER IF EXISTS report_cluster_changed;
DROP TRIGGER IF EXISTS report_cluster_deleted;
CREATE TABLE IF NOT EXISTS report_day_repair (
  day TEXT PRIMARY KEY REFERENCES report_dirty_days(day) ON DELETE CASCADE,
  initialized INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS report_day_accounts (
  day TEXT NOT NULL REFERENCES report_day_repair(day) ON DELETE CASCADE,
  user_id TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0 CHECK(verified IN (0,1)),
  PRIMARY KEY (day,user_id)
) STRICT;

CREATE TABLE IF NOT EXISTS report_day_stage (
  user_id TEXT NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
  day TEXT NOT NULL REFERENCES report_day_repair(day) ON DELETE CASCADE, pricing_tier TEXT NOT NULL,
  total_tokens INTEGER NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL, cache_creation_input_tokens INTEGER NOT NULL,
  reasoning_output_tokens INTEGER NOT NULL, cost_provenance TEXT,
  PRIMARY KEY(day,user_id,source,model,pricing_tier)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS report_changed_accounts (
  day TEXT NOT NULL REFERENCES report_dirty_days(day) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  user_id TEXT NOT NULL,
  PRIMARY KEY(day,user_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS report_replay_baselines (
  day TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(day,scope)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS report_total_parts(part INTEGER PRIMARY KEY, build TEXT NOT NULL, payload TEXT NOT NULL) STRICT;

CREATE INDEX IF NOT EXISTS report_trae_session_day
ON tokentracker_account_session_states(bucket_start) WHERE source='trae-cn';

CREATE INDEX IF NOT EXISTS report_day_accounts_fifo ON report_day_accounts(day);

CREATE INDEX IF NOT EXISTS report_day_pending_fifo ON report_day_accounts(day) WHERE verified=0;

CREATE VIEW IF NOT EXISTS report_account_day_change(day,user_id) AS SELECT day,user_id FROM report_changed_accounts;

CREATE TRIGGER IF NOT EXISTS report_cap_changed_accounts AFTER INSERT ON report_changed_accounts
WHEN EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=NEW.day LIMIT 1 OFFSET 16) BEGIN
  DELETE FROM report_changed_accounts WHERE day=NEW.day;
END;

CREATE TRIGGER IF NOT EXISTS report_track_account_day INSTEAD OF INSERT ON report_account_day_change BEGIN
  -- Start tracking only on a clean day, or extend an already complete owner list.
  INSERT INTO report_changed_accounts(day,user_id)
    SELECT NEW.day,NEW.user_id WHERE NOT EXISTS (SELECT 1 FROM report_dirty_days WHERE day=NEW.day)
      OR EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=NEW.day)
    ON CONFLICT DO NOTHING;
  INSERT INTO report_dirty_days(day) SELECT NEW.day
    WHERE NOT EXISTS (SELECT 1 FROM report_dirty_days WHERE day=NEW.day);
END;

CREATE TRIGGER IF NOT EXISTS report_request_full_day BEFORE INSERT ON report_dirty_days
WHEN EXISTS (SELECT 1 FROM report_dirty_days WHERE day=NEW.day) BEGIN
  DELETE FROM report_changed_accounts WHERE day=NEW.day;
END;

CREATE TRIGGER IF NOT EXISTS report_owner_hourly_new AFTER INSERT ON tokentracker_hourly BEGIN
 INSERT INTO report_account_day_change VALUES(substr(NEW.hour_start,1,10),NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_owner_hourly_deleted AFTER DELETE ON tokentracker_hourly BEGIN
 INSERT INTO report_account_day_change VALUES(substr(OLD.hour_start,1,10),OLD.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_owner_session_new AFTER INSERT ON tokentracker_account_session_states BEGIN
 INSERT INTO report_account_day_change VALUES(substr(NEW.bucket_start,1,10),NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_owner_session_changed AFTER UPDATE ON tokentracker_account_session_states BEGIN
 INSERT INTO report_account_day_change VALUES(substr(NEW.bucket_start,1,10),NEW.user_id);
 INSERT INTO report_account_day_change SELECT substr(OLD.bucket_start,1,10),OLD.user_id
 WHERE OLD.user_id IS NOT NEW.user_id OR substr(OLD.bucket_start,1,10) IS NOT substr(NEW.bucket_start,1,10);
END;

CREATE TRIGGER IF NOT EXISTS report_owner_session_deleted AFTER DELETE ON tokentracker_account_session_states BEGIN
 INSERT INTO report_account_day_change VALUES(substr(OLD.bucket_start,1,10),OLD.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_owner_device_revoke AFTER UPDATE OF revoked_at ON tokentracker_devices
WHEN OLD.revoked_at IS NOT NEW.revoked_at BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM tokentracker_hourly WHERE user_id=NEW.user_id AND device_id=NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS report_owner_device_delete BEFORE DELETE ON tokentracker_devices BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM tokentracker_hourly WHERE user_id=OLD.user_id AND device_id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS report_owner_cluster_new AFTER INSERT ON tokentracker_device_machine BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM tokentracker_hourly
 WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id) AND device_id=NEW.device_id;
END;

CREATE TRIGGER IF NOT EXISTS report_owner_cluster_changed AFTER UPDATE OF machine_cluster_id ON tokentracker_device_machine WHEN OLD.machine_cluster_id IS NOT NEW.machine_cluster_id BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM tokentracker_hourly
 WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=NEW.device_id) AND device_id=NEW.device_id;
END;

CREATE TRIGGER IF NOT EXISTS report_owner_cluster_deleted BEFORE DELETE ON tokentracker_device_machine BEGIN
 INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id FROM tokentracker_hourly
 WHERE user_id=(SELECT user_id FROM tokentracker_devices WHERE id=OLD.device_id) AND device_id=OLD.device_id;
END;

CREATE TRIGGER IF NOT EXISTS report_restaging_owner INSTEAD OF INSERT ON report_account_day_change BEGIN
  INSERT INTO report_day_accounts(day,user_id) SELECT day,NEW.user_id FROM report_day_repair
    WHERE day=NEW.day ON CONFLICT(day,user_id) DO UPDATE SET verified=0 WHERE verified=1;
END;

CREATE TRIGGER IF NOT EXISTS report_owner_device_insert AFTER INSERT ON tokentracker_devices WHEN NEW.revoked_at IS NULL BEGIN
  INSERT INTO report_account_day_change SELECT DISTINCT substr(hour_start,1,10),user_id
    FROM tokentracker_hourly WHERE user_id=NEW.user_id AND device_id=NEW.id AND source NOT IN ('cursor','trae-cn');
END;

CREATE TRIGGER IF NOT EXISTS report_recheck_published_insert AFTER INSERT ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  UPDATE report_day_accounts SET verified=0 WHERE day=NEW.day AND user_id=NEW.user_id AND verified=1;
END;

CREATE TRIGGER IF NOT EXISTS report_recheck_published_delete AFTER DELETE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  UPDATE report_day_accounts SET verified=0 WHERE day=OLD.day AND user_id=OLD.user_id AND verified=1;
END;

CREATE TRIGGER IF NOT EXISTS report_recheck_published_update AFTER UPDATE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  UPDATE report_day_accounts SET verified=0 WHERE day=NEW.day AND user_id=NEW.user_id AND verified=1;
  UPDATE report_day_accounts SET verified=0 WHERE day=OLD.day AND user_id=OLD.user_id AND verified=1
    AND (OLD.day IS NOT NEW.day OR OLD.user_id IS NOT NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_recheck_explicit_day BEFORE INSERT ON report_dirty_days BEGIN
  UPDATE report_day_accounts SET verified=0 WHERE day=NEW.day AND verified=1;
END;

CREATE TRIGGER IF NOT EXISTS report_remember_rebuilt_day BEFORE DELETE ON report_dirty_days BEGIN
  INSERT INTO report_replay_baselines(day,scope) SELECT OLD.day,'*'
    WHERE NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=OLD.day)
       OR EXISTS (SELECT 1 FROM report_day_repair WHERE day=OLD.day AND initialized=1)
    ON CONFLICT DO NOTHING;
  INSERT INTO report_replay_baselines(day,scope) SELECT day,'user:'||user_id FROM report_changed_accounts
    WHERE day=OLD.day AND NOT EXISTS (SELECT 1 FROM report_replay_baselines WHERE day=OLD.day AND scope='*')
    ON CONFLICT DO NOTHING;
  DELETE FROM report_replay_baselines WHERE day=OLD.day AND scope<>'*'
    AND EXISTS (SELECT 1 FROM report_replay_baselines WHERE day=OLD.day AND scope='*');
END;

CREATE TRIGGER IF NOT EXISTS report_forget_published_insert AFTER INSERT ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM report_replay_baselines WHERE day=NEW.day AND scope IN ('*','user:'||NEW.user_id)
    AND NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=NEW.day AND user_id=NEW.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_forget_published_delete AFTER DELETE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM report_replay_baselines WHERE day=OLD.day AND scope IN ('*','user:'||OLD.user_id)
    AND NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=OLD.day AND user_id=OLD.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_forget_published_update AFTER UPDATE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM report_replay_baselines WHERE day=NEW.day AND scope IN ('*','user:'||NEW.user_id)
    AND NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=NEW.day AND user_id=NEW.user_id);
  DELETE FROM report_replay_baselines WHERE day=OLD.day AND scope IN ('*','user:'||OLD.user_id)
    AND (OLD.day IS NOT NEW.day OR OLD.user_id IS NOT NEW.user_id)
    AND NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=OLD.day AND user_id=OLD.user_id);
END;

CREATE TRIGGER IF NOT EXISTS report_owner_hourly_value_change AFTER UPDATE ON tokentracker_hourly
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
    ) AS peer WHERE peer.source=NEW.source AND peer.model=NEW.model AND peer.total_tokens=NEW.total_tokens
  ))
BEGIN
  INSERT INTO report_account_day_change VALUES(substr(NEW.hour_start,1,10),NEW.user_id);
  INSERT INTO report_account_day_change SELECT substr(OLD.hour_start,1,10),OLD.user_id
    WHERE OLD.user_id IS NOT NEW.user_id OR substr(OLD.hour_start,1,10) IS NOT substr(NEW.hour_start,1,10);
END;

-- Aggregate cache and publication guard.
CREATE TABLE IF NOT EXISTS community_refresh_guard (
  slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL, started_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS community_aggregate_cache (
  lower_owner TEXT PRIMARY KEY,
  upper_owner TEXT,
  through_day TEXT NOT NULL,
  format INTEGER NOT NULL,
  payload TEXT CHECK(payload IS NULL OR json_valid(payload)),
  CHECK(upper_owner IS NULL OR lower_owner < upper_owner)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS community_guard_rollup_insert AFTER INSERT ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM community_refresh_guard WHERE slot=1;
END;

CREATE TRIGGER IF NOT EXISTS community_guard_rollup_delete AFTER DELETE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM community_refresh_guard WHERE slot=1;
END;

CREATE TRIGGER IF NOT EXISTS community_guard_rollup_update AFTER UPDATE OF user_id,source,model,day,total_tokens,input_tokens,
  output_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM community_refresh_guard WHERE slot=1;
END;

CREATE TRIGGER IF NOT EXISTS community_guard_exclusion_insert AFTER INSERT ON tokentracker_leaderboard_anomaly_flags
  WHEN NEW.status IN ('auto_excluded','banned') BEGIN
  DELETE FROM community_refresh_guard WHERE slot=1;
END;

CREATE TRIGGER IF NOT EXISTS community_guard_exclusion_delete AFTER DELETE ON tokentracker_leaderboard_anomaly_flags
  WHEN OLD.status IN ('auto_excluded','banned') BEGIN
  DELETE FROM community_refresh_guard WHERE slot=1;
END;

CREATE TRIGGER IF NOT EXISTS community_guard_exclusion_update AFTER UPDATE OF user_id,status ON tokentracker_leaderboard_anomaly_flags
  WHEN OLD.user_id IS NOT NEW.user_id OR
    (OLD.status IN ('auto_excluded','banned')) IS NOT (NEW.status IN ('auto_excluded','banned')) BEGIN
  DELETE FROM community_refresh_guard WHERE slot=1;
END;

CREATE TRIGGER IF NOT EXISTS community_cache_rollup_insert AFTER INSERT ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  UPDATE community_aggregate_cache SET payload=NULL WHERE payload IS NOT NULL AND lower_owner IN (
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < NEW.user_id ORDER BY lower_owner DESC LIMIT 1),'')
  );
END;

CREATE TRIGGER IF NOT EXISTS community_cache_rollup_delete AFTER DELETE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  UPDATE community_aggregate_cache SET payload=NULL WHERE payload IS NOT NULL AND lower_owner IN (
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < OLD.user_id ORDER BY lower_owner DESC LIMIT 1),'')
  );
END;

CREATE TRIGGER IF NOT EXISTS community_cache_rollup_update AFTER UPDATE OF user_id,source,model,day,total_tokens,input_tokens,
  output_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  UPDATE community_aggregate_cache SET payload=NULL WHERE payload IS NOT NULL AND lower_owner IN (
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < OLD.user_id ORDER BY lower_owner DESC LIMIT 1),''),
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < NEW.user_id ORDER BY lower_owner DESC LIMIT 1),'')
  );
END;

CREATE TRIGGER IF NOT EXISTS community_cache_exclusion_insert AFTER INSERT ON tokentracker_leaderboard_anomaly_flags
  WHEN NEW.status IN ('auto_excluded','banned') BEGIN
  UPDATE community_aggregate_cache SET payload=NULL WHERE payload IS NOT NULL AND lower_owner IN (
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < NEW.user_id ORDER BY lower_owner DESC LIMIT 1),'')
  );
END;

CREATE TRIGGER IF NOT EXISTS community_cache_exclusion_delete AFTER DELETE ON tokentracker_leaderboard_anomaly_flags
  WHEN OLD.status IN ('auto_excluded','banned') BEGIN
  UPDATE community_aggregate_cache SET payload=NULL WHERE payload IS NOT NULL AND lower_owner IN (
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < OLD.user_id ORDER BY lower_owner DESC LIMIT 1),'')
  );
END;

CREATE TRIGGER IF NOT EXISTS community_cache_exclusion_update AFTER UPDATE OF user_id,status ON tokentracker_leaderboard_anomaly_flags
  WHEN OLD.user_id IS NOT NEW.user_id OR
    (OLD.status IN ('auto_excluded','banned')) IS NOT (NEW.status IN ('auto_excluded','banned')) BEGIN
  UPDATE community_aggregate_cache SET payload=NULL WHERE payload IS NOT NULL AND lower_owner IN (
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < OLD.user_id ORDER BY lower_owner DESC LIMIT 1),''),
    coalesce((SELECT lower_owner FROM community_aggregate_cache WHERE lower_owner < NEW.user_id ORDER BY lower_owner DESC LIMIT 1),'')
  );
END;

-- Never publish lifetime parts from different rollup generations.
CREATE TRIGGER IF NOT EXISTS total_build_rollup_i AFTER INSERT ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_rollup_d AFTER DELETE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_rollup_u AFTER UPDATE ON tokentracker_leaderboard_rollup_daily_v2 BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_rate_u AFTER UPDATE ON report_model_rates BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_rate_d AFTER DELETE ON report_model_rates BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_flag_i AFTER INSERT ON tokentracker_leaderboard_anomaly_flags
WHEN NEW.status='auto_excluded' BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_flag_d AFTER DELETE ON tokentracker_leaderboard_anomaly_flags
WHEN OLD.status='auto_excluded' BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

CREATE TRIGGER IF NOT EXISTS total_build_flag_u AFTER UPDATE OF user_id,status ON tokentracker_leaderboard_anomaly_flags
WHEN (OLD.status='auto_excluded' OR NEW.status='auto_excluded') AND (OLD.user_id IS NOT NEW.user_id OR OLD.status IS NOT NEW.status) BEGIN
  DELETE FROM report_refresh_claim WHERE kind='total-build';
END;

-- Only use the platform counts after the cursor reaches the end.
CREATE TABLE IF NOT EXISTS community_platform_build (
  slot INTEGER PRIMARY KEY CHECK(slot=1),
  after_hash TEXT,
  compatible INTEGER NOT NULL CHECK(compatible IN (0,1))
) STRICT;

CREATE TABLE IF NOT EXISTS community_platform_heads (
  machine_hash TEXT PRIMARY KEY, day TEXT NOT NULL, platform TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS community_platform_counts (
  day TEXT NOT NULL, platform TEXT NOT NULL, machines INTEGER NOT NULL CHECK(machines>=0),
  PRIMARY KEY(day,platform)
) STRICT, WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS community_platform_refresh(machine_hash) AS SELECT machine_hash FROM community_platform_heads;

CREATE TRIGGER IF NOT EXISTS community_head_add AFTER INSERT ON community_platform_heads BEGIN
  INSERT INTO community_platform_counts VALUES (NEW.day,NEW.platform,1)
    ON CONFLICT(day,platform) DO UPDATE SET machines=machines+1;
END;

CREATE TRIGGER IF NOT EXISTS community_head_remove AFTER DELETE ON community_platform_heads BEGIN
  UPDATE community_platform_counts SET machines=machines-1 WHERE day=OLD.day AND platform=OLD.platform;
  DELETE FROM community_platform_counts WHERE day=OLD.day AND platform=OLD.platform AND machines=0;
END;

CREATE TRIGGER IF NOT EXISTS community_platform_rebuild INSTEAD OF INSERT ON community_platform_refresh BEGIN
  DELETE FROM community_platform_heads WHERE machine_hash=NEW.machine_hash;
  INSERT INTO community_platform_heads
    SELECT machine_hash,day,lower(trim(platform)) FROM tokentracker_telemetry_daily
    WHERE machine_hash=NEW.machine_hash AND trim(platform)<>''
    ORDER BY day DESC LIMIT 1;
END;

CREATE TRIGGER IF NOT EXISTS community_platform_insert AFTER INSERT ON tokentracker_telemetry_daily BEGIN
  UPDATE community_platform_build SET compatible=0
    WHERE slot=1 AND compatible=1 AND NEW.day<>substr(NEW.last_seen_at,1,10);
  INSERT INTO community_platform_refresh VALUES(NEW.machine_hash);
END;

CREATE TRIGGER IF NOT EXISTS community_platform_update AFTER UPDATE OF machine_hash,day,platform,last_seen_at ON tokentracker_telemetry_daily
WHEN NEW.day<>OLD.day OR NEW.machine_hash<>OLD.machine_hash OR NEW.platform<>OLD.platform
  OR NEW.day<>substr(NEW.last_seen_at,1,10) BEGIN
  UPDATE community_platform_build SET compatible=0
    WHERE slot=1 AND compatible=1 AND NEW.day<>substr(NEW.last_seen_at,1,10);
  INSERT INTO community_platform_refresh VALUES(NEW.machine_hash);
  INSERT INTO community_platform_refresh SELECT OLD.machine_hash WHERE NEW.machine_hash<>OLD.machine_hash;
END;

CREATE TRIGGER IF NOT EXISTS community_platform_delete AFTER DELETE ON tokentracker_telemetry_daily BEGIN
  INSERT INTO community_platform_refresh VALUES(OLD.machine_hash);
END;

CREATE TRIGGER IF NOT EXISTS community_platform_seed AFTER UPDATE OF after_hash ON community_platform_build
WHEN OLD.after_hash IS NOT NULL BEGIN
  UPDATE community_platform_build SET compatible=0
    WHERE slot=1 AND compatible=1 AND EXISTS (
      SELECT 1 FROM tokentracker_telemetry_daily
      WHERE machine_hash>=OLD.after_hash
        AND machine_hash<=coalesce(NEW.after_hash,(SELECT max(machine_hash) FROM tokentracker_telemetry_daily))
        AND day<>substr(last_seen_at,1,10)
    );
  INSERT INTO community_platform_heads
    SELECT machine_hash,day,lower(trim(platform)) FROM (
      SELECT machine_hash,day,platform,row_number() OVER(PARTITION BY machine_hash ORDER BY day DESC) AS rn
      FROM tokentracker_telemetry_daily WHERE machine_hash>=OLD.after_hash
        AND machine_hash<=coalesce(NEW.after_hash,(SELECT max(machine_hash) FROM tokentracker_telemetry_daily))
        AND trim(platform)<>''
    ) WHERE rn=1
    ON CONFLICT(machine_hash) DO NOTHING;
END;

-- A new installation starts empty. Existing imports retain the live telemetry
-- query until their platform backfill is complete.
INSERT OR IGNORE INTO community_platform_build(slot,after_hash,compatible)
  SELECT 1,NULL,1 WHERE NOT EXISTS (SELECT 1 FROM tokentracker_telemetry_daily);
