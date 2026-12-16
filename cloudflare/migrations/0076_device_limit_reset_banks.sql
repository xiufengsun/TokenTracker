-- Unused provider reset credits (count + expiry instants) beside the newest quota reading.
-- NULL means the device reported none; each upload replaces the previous value.
ALTER TABLE tokentracker_device_limits ADD COLUMN reset_banks_json TEXT
  CHECK (reset_banks_json IS NULL OR (json_valid(reset_banks_json) AND json_type(reset_banks_json)='array'));
