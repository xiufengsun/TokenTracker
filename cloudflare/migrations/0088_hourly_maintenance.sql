-- Aggregate receipts only. No account or device identifiers, keys, or usage
-- values. Insert the receipt and its verified moves in one D1 transaction.
CREATE TABLE hourly_maintenance_daily (
  day TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL,
  last_moved_at TEXT,
  ticks INTEGER NOT NULL CHECK(ticks>=0),
  batches INTEGER NOT NULL CHECK(batches>=ticks),
  packed INTEGER NOT NULL CHECK(packed>=0),
  full_batches INTEGER NOT NULL CHECK(full_batches>=0 AND full_batches<=batches),
  last_scanned INTEGER NOT NULL CHECK(last_scanned BETWEEN 0 AND 160),
  last_eligible INTEGER NOT NULL CHECK(last_eligible BETWEEN 0 AND last_scanned),
  last_packed INTEGER NOT NULL CHECK(last_packed BETWEEN 0 AND min(last_eligible,96)),
  oldest_eligible_at TEXT
) STRICT, WITHOUT ROWID;
