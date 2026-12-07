-- MiniMax-M4 and MiniMax-M3.1-Flash now have curated list prices; clear cached
-- leaderboard rates so the next refresh rebuilds from the updated catalog.
DELETE FROM report_model_rates;
