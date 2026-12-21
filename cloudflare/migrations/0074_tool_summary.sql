CREATE TABLE IF NOT EXISTS report_board_totals (
  period TEXT PRIMARY KEY CHECK(period IN ('week','month','total')),
  from_day TEXT NOT NULL, to_day TEXT NOT NULL, generated_at TEXT NOT NULL,
  audience TEXT NOT NULL, entries INTEGER NOT NULL CHECK(entries>=0),
  tools TEXT NOT NULL CHECK(json_valid(tools) AND json_type(tools)='array')
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS board_totals_invalidate_insert AFTER INSERT ON tokentracker_leaderboard_snapshots BEGIN
  DELETE FROM report_board_totals WHERE period=NEW.period;
END;

CREATE TRIGGER IF NOT EXISTS board_totals_invalidate_change AFTER UPDATE OF period,from_day,to_day,user_id,tool_tokens,generated_at
ON tokentracker_leaderboard_snapshots BEGIN
  DELETE FROM report_board_totals WHERE period IN (OLD.period,NEW.period);
END;

CREATE TRIGGER IF NOT EXISTS board_totals_invalidate_delete AFTER DELETE ON tokentracker_leaderboard_snapshots BEGIN
  DELETE FROM report_board_totals WHERE period=OLD.period AND from_day=OLD.from_day AND to_day=OLD.to_day;
END;
