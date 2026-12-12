-- Only the newest quota reading per device. Its rate limit is independent of usage ingest.
CREATE TABLE tokentracker_device_limits (
  user_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK(environment IN ('live','sandbox')),
  device_id TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  windows_json TEXT NOT NULL CHECK(json_valid(windows_json) AND json_type(windows_json)='array'),
  PRIMARY KEY(user_id,environment,device_id),
  FOREIGN KEY(user_id,device_id) REFERENCES tokentracker_devices(user_id,id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
