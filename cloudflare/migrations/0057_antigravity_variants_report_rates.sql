-- Antigravity serving-arm variants (-control, -tiered) for Gemini 4 and
-- source-scoped antigravity gpt-oss-120b now have curated rates; clear cached
-- leaderboard rates so the next refresh rebuilds from the updated catalog.
DELETE FROM report_model_rates;
