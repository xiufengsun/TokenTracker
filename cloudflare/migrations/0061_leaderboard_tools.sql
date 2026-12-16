-- NULL marks a snapshot written before per-tool usage was recorded.
ALTER TABLE tokentracker_leaderboard_snapshots ADD COLUMN tool_tokens TEXT
  CHECK (tool_tokens IS NULL OR json_valid(tool_tokens));
