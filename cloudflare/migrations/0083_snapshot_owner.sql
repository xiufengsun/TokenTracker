-- Owner lookups need only user_id. Every refresh advances generated_at for
-- all members, even when their usage and ranking have stayed the same.
CREATE INDEX IF NOT EXISTS snapshot_owner ON tokentracker_leaderboard_snapshots(user_id);
DROP INDEX IF EXISTS snapshot_user;
