-- Aggregate counters only. No share keys, account keys, sessions or IPs.
CREATE TABLE tt_wrapped_events (
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  shell TEXT NOT NULL,
  action TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(day, source, shell, action)
) STRICT, WITHOUT ROWID;
