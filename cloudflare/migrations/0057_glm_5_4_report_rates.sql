-- GLM-5.4 now has an explicit curated list price (official Z.ai USD
-- $1.4 / $0.26 cached / $4.4 per MTok). Existing cached leaderboard rows for
-- glm-5.4 variants were computed through the broad glm-5 fallback
-- ($1 / $3.2 / $0.2). Clear only those cached rows so the next refresh
-- rebuilds them from the updated catalog; other cached rates are untouched.
DELETE FROM report_model_rates
 WHERE lower(model) LIKE '%glm-5.4%'
    OR lower(model) LIKE '%glm-5-4%';
