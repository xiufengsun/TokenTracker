-- This UTC boundary only affects report aggregation. A cluster remains a
-- single sync slot, and earlier imported history keeps its original dedup key.
ALTER TABLE tokentracker_device_machine ADD COLUMN usage_separate_from TEXT
  CHECK (usage_separate_from IS NULL OR (
    strftime('%Y-%m-%dT%H:%M:00.000000Z',usage_separate_from) IS usage_separate_from
    AND substr(usage_separate_from,15,2) IN ('00','30')
  ));
