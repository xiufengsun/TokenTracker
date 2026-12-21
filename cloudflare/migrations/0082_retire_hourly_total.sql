-- The upload path uses the bucket primary key. The hourly table is WITHOUT
-- ROWID, so indexing total_tokens also duplicates the entire five-column key.
-- Rehearse this standalone DDL before applying it to a populated database.
DROP INDEX IF EXISTS tokentracker_hourly_total;
