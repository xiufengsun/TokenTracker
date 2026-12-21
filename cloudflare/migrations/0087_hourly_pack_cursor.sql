-- At most one unmovable key. This is an empty metadata table on installation.
-- Its owner can be erased normally: removing the source also clears the cursor.
CREATE TABLE hourly_pack_cursor (
  id INTEGER PRIMARY KEY CHECK(id=1),
  updated_at TEXT NOT NULL,
  user_id TEXT NOT NULL, device_id TEXT NOT NULL, source TEXT NOT NULL,
  model TEXT NOT NULL, hour_start TEXT NOT NULL,
  FOREIGN KEY (user_id,device_id,source,model,hour_start)
    REFERENCES tokentracker_hourly(user_id,device_id,source,model,hour_start)
    ON DELETE CASCADE ON UPDATE CASCADE
) STRICT;
