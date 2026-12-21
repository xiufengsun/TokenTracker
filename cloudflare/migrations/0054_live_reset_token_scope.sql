CREATE TABLE IF NOT EXISTS device_reset_nonlive_tokens (
  id TEXT PRIMARY KEY REFERENCES tokentracker_device_tokens(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS device_reset_scope_build (
  slot INTEGER PRIMARY KEY CHECK(slot=1),
  next_id TEXT
) STRICT;

CREATE TRIGGER IF NOT EXISTS device_reset_nonlive_insert AFTER INSERT ON tokentracker_device_tokens
WHEN NEW.cloud_environment <> 'live' BEGIN
  INSERT INTO device_reset_nonlive_tokens VALUES (NEW.id,NEW.user_id,NEW.device_id);
END;

CREATE TRIGGER IF NOT EXISTS device_reset_nonlive_update AFTER UPDATE OF id,user_id,device_id,cloud_environment ON tokentracker_device_tokens
WHEN OLD.cloud_environment <> 'live' OR NEW.cloud_environment <> 'live' BEGIN
  DELETE FROM device_reset_nonlive_tokens WHERE id IN (OLD.id,NEW.id);
  INSERT INTO device_reset_nonlive_tokens SELECT NEW.id,NEW.user_id,NEW.device_id
    WHERE NEW.cloud_environment <> 'live';
END;

CREATE TRIGGER IF NOT EXISTS device_reset_scope_page AFTER UPDATE OF next_id ON device_reset_scope_build
WHEN OLD.next_id IS NOT NULL BEGIN
  INSERT INTO device_reset_nonlive_tokens(id,user_id,device_id)
    SELECT id,user_id,device_id FROM tokentracker_device_tokens
    WHERE id BETWEEN OLD.next_id AND coalesce(NEW.next_id,(SELECT max(id) FROM tokentracker_device_tokens))
      AND cloud_environment <> 'live'
    ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,device_id=excluded.device_id;
END;

CREATE INDEX IF NOT EXISTS device_reset_nonlive_owner ON device_reset_nonlive_tokens(user_id,device_id);
INSERT OR IGNORE INTO device_reset_scope_build(slot,next_id)
 SELECT 1,min(id) FROM tokentracker_device_tokens;
