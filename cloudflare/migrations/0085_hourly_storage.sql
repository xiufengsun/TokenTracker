-- Metadata and empty tables only. Moving data is a separate, bounded operation.
-- Each stream stores its long identifiers once. The clock preserves the original
-- hour string and gives global range scans a narrow index. latest is a conservative
-- upper bound for late uploads, never the source of a report timestamp.
CREATE TABLE hourly_series (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL, device_id TEXT NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL,
  UNIQUE(user_id,device_id,source,model)
) STRICT;

CREATE TABLE hourly_clock (
  t INTEGER PRIMARY KEY, stamp TEXT NOT NULL UNIQUE, latest TEXT NOT NULL,
  CHECK(t>=0 AND stamp IS strftime('%Y-%m-%dT%H:%M:%S',t/1000000,'unixepoch')||printf('.%06dZ',t%1000000))
) STRICT;

CREATE INDEX hourly_clock_updated ON hourly_clock(latest);

CREATE TABLE hourly_slots (
  series INTEGER NOT NULL REFERENCES hourly_series(id),
  t INTEGER NOT NULL REFERENCES hourly_clock(t),
  input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL,
  cache_creation_input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  reasoning_output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL,
  billable_total_tokens INTEGER, conversations INTEGER NOT NULL,
  created_us ANY NOT NULL, updated_us ANY NOT NULL,
  total_cost_usd TEXT NOT NULL, cost_coverage TEXT,
  PRIMARY KEY(series,t)
) STRICT, WITHOUT ROWID;

CREATE INDEX hourly_slots_time ON hourly_slots(t);

CREATE VIEW hourly_points AS
SELECT d.user_id,d.device_id,d.source,d.model,k.stamp AS hour_start,
  a.input_tokens,a.cached_input_tokens,a.cache_creation_input_tokens,a.output_tokens,
  a.reasoning_output_tokens,a.total_tokens,a.billable_total_tokens,a.conversations,
  CASE typeof(a.created_us) WHEN 'integer' THEN
    strftime('%Y-%m-%dT%H:%M:%S',a.created_us/1000000,'unixepoch')||printf('.%06dZ',a.created_us%1000000) ELSE a.created_us END AS created_at,
  CASE typeof(a.updated_us) WHEN 'integer' THEN
    strftime('%Y-%m-%dT%H:%M:%S',a.updated_us/1000000,'unixepoch')||printf('.%06dZ',a.updated_us%1000000) ELSE a.updated_us END AS updated_at,
  a.total_cost_usd,a.cost_coverage,a.t AS hour_us
FROM hourly_series d JOIN hourly_slots a ON a.series=d.id JOIN hourly_clock k ON k.t=a.t;

CREATE VIEW hourly_archive AS
SELECT user_id,device_id,source,model,hour_start,input_tokens,cached_input_tokens,
  cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,
  billable_total_tokens,conversations,created_at,updated_at,total_cost_usd,cost_coverage
FROM hourly_points;

CREATE VIEW hourly_sources AS
SELECT user_id,device_id,source FROM tokentracker_hourly
UNION ALL SELECT user_id,device_id,source FROM hourly_series;

CREATE VIEW hourly_usage AS
SELECT * FROM tokentracker_hourly UNION ALL SELECT * FROM hourly_archive;

-- This view accepts only keys. Values are read inside the transaction, never
-- serialized through JSON or JavaScript. The source is removed only after every
-- decoded field compares exactly, including nullable counters and price strings.
CREATE VIEW hourly_pack AS SELECT user_id,device_id,source,model,hour_start FROM tokentracker_hourly;

CREATE TRIGGER hourly_pack_one INSTEAD OF INSERT ON hourly_pack BEGIN
  INSERT INTO hourly_series(user_id,device_id,source,model)
    VALUES(NEW.user_id,NEW.device_id,NEW.source,NEW.model) ON CONFLICT DO NOTHING;
  -- Older observations share an upper bound below the daily moderation
  -- window. Avoid rewriting the same hour for each successively newer user.
  INSERT INTO hourly_clock(t,stamp,latest)
    SELECT (unixepoch(substr(h.hour_start,1,19))*1000000+CAST(substr(h.hour_start,21,6) AS INTEGER)),h.hour_start,
      max(h.updated_at,date('now','-2 days'))
    FROM tokentracker_hourly h WHERE (h.user_id,h.device_id,h.source,h.model,h.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start)
    ON CONFLICT(stamp) DO UPDATE SET latest=excluded.latest WHERE latest<excluded.latest;
  INSERT INTO hourly_slots
    SELECT d.id,k.t,h.input_tokens,h.cached_input_tokens,h.cache_creation_input_tokens,
      h.output_tokens,h.reasoning_output_tokens,h.total_tokens,h.billable_total_tokens,h.conversations,
      CASE WHEN h.created_at GLOB '????-??-??T??:??:??.??????Z' AND h.created_at>='1970' AND
        h.created_at=strftime('%Y-%m-%dT%H:%M:%S',substr(h.created_at,1,19))||printf('.%06dZ',CAST(substr(h.created_at,21,6) AS INTEGER))
        THEN (unixepoch(substr(h.created_at,1,19))*1000000+CAST(substr(h.created_at,21,6) AS INTEGER)) ELSE h.created_at END,
      CASE WHEN h.updated_at GLOB '????-??-??T??:??:??.??????Z' AND h.updated_at>='1970' AND
        h.updated_at=strftime('%Y-%m-%dT%H:%M:%S',substr(h.updated_at,1,19))||printf('.%06dZ',CAST(substr(h.updated_at,21,6) AS INTEGER))
        THEN (unixepoch(substr(h.updated_at,1,19))*1000000+CAST(substr(h.updated_at,21,6) AS INTEGER)) ELSE h.updated_at END,
      h.total_cost_usd,h.cost_coverage
    FROM tokentracker_hourly h CROSS JOIN hourly_series d USING(user_id,device_id,source,model)
    CROSS JOIN hourly_clock k ON k.stamp=h.hour_start
    WHERE (h.user_id,h.device_id,h.source,h.model,h.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start);
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Missing hourly source') END;
  DELETE FROM tokentracker_hourly
    WHERE (user_id,device_id,source,model,hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start)
    AND EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start)
      AND a.input_tokens IS tokentracker_hourly.input_tokens
      AND a.cached_input_tokens IS tokentracker_hourly.cached_input_tokens
      AND a.cache_creation_input_tokens IS tokentracker_hourly.cache_creation_input_tokens
      AND a.output_tokens IS tokentracker_hourly.output_tokens
      AND a.reasoning_output_tokens IS tokentracker_hourly.reasoning_output_tokens
      AND a.total_tokens IS tokentracker_hourly.total_tokens
      AND a.billable_total_tokens IS tokentracker_hourly.billable_total_tokens
      AND a.conversations IS tokentracker_hourly.conversations
      AND a.created_at IS tokentracker_hourly.created_at
      AND a.updated_at IS tokentracker_hourly.updated_at
      AND a.total_cost_usd IS tokentracker_hourly.total_cost_usd
      AND a.cost_coverage IS tokentracker_hourly.cost_coverage);
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Hourly round trip failed') END;
END;

-- Restoring a key precedes any correction and runs in the same D1 batch.
-- The normal UPSERT still owns replay, timestamps and conflict resolution.
CREATE VIEW hourly_restore AS SELECT user_id,device_id,source,model,hour_start FROM hourly_archive;

CREATE TRIGGER hourly_restore_one INSTEAD OF INSERT ON hourly_restore
WHEN EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start)) BEGIN
  INSERT INTO tokentracker_hourly SELECT * FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start);
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'Missing hourly archive') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start))
    THEN RAISE(ABORT,'Hourly restore failed') END;
END;

-- Reject stale writers bypassing restoration rather than double counting.
CREATE TRIGGER hourly_check_restore BEFORE INSERT ON tokentracker_hourly
WHEN EXISTS (SELECT 1 FROM hourly_archive a WHERE (a.user_id,a.device_id,a.source,a.model,a.hour_start)=(NEW.user_id,NEW.device_id,NEW.source,NEW.model,NEW.hour_start)
    AND NOT (a.input_tokens IS NEW.input_tokens
      AND a.cached_input_tokens IS NEW.cached_input_tokens
      AND a.cache_creation_input_tokens IS NEW.cache_creation_input_tokens
      AND a.output_tokens IS NEW.output_tokens
      AND a.reasoning_output_tokens IS NEW.reasoning_output_tokens
      AND a.total_tokens IS NEW.total_tokens
      AND a.billable_total_tokens IS NEW.billable_total_tokens
      AND a.conversations IS NEW.conversations
      AND a.created_at IS NEW.created_at
      AND a.updated_at IS NEW.updated_at
      AND a.total_cost_usd IS NEW.total_cost_usd
      AND a.cost_coverage IS NEW.cost_coverage)) BEGIN
  SELECT RAISE(ABORT,'Restore archived usage before updating');
END;
