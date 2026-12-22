-- Retire the partial model lookup only. The pricing tier is computed after
-- the time-range seek, which remains supported by tokentracker_hourly_hour.
-- Check the stored predicate and rehearse on an isolated D1 before applying.
DROP INDEX IF EXISTS tokentracker_hourly_deepseek_hour;
