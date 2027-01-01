-- Apply after the BuildItOmi Arka pricing Worker.
-- report_model_rates is a lazy cache keyed by (source, model, pricing_tier).
-- Invalidate only previously cached Arka entries so the next refresh recomputes
-- source-aware rates. New entries are populated when usage is reported.
-- Verified official rates (2027-01-01 UTC+8), USD/M:
--   arka-1.3-max, arka-1.2-max, arka: 0.1 / 0.4 / 0.1 / 0.1
--   (input / output / cache read / cache write)
-- Sources: https://arka.builditomi.com/billing, https://arka.builditomi.com/docs
WITH RECURSIVE arka_candidates(source, model, pricing_tier, rest) AS (
  SELECT source, model, pricing_tier, model
  FROM report_model_rates
  WHERE lower(model) LIKE '%arka%'
  UNION ALL
  SELECT source, model, pricing_tier, substr(rest, instr(rest, '/') + 1)
  FROM arka_candidates
  WHERE instr(rest, '/') > 0
),
arka_normalized(source, model, pricing_tier, remaining, name) AS (
  SELECT source, model, pricing_tier, rest, ''
  FROM arka_candidates
  WHERE instr(rest, '/') = 0
  UNION ALL
  SELECT source, model, pricing_tier, substr(remaining, 2),
         name || CASE
           WHEN unicode(substr(remaining, 1, 1)) IN (9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279) THEN ' '
           ELSE substr(remaining, 1, 1)
         END
  FROM arka_normalized
  WHERE length(remaining) > 0
),
arka_final(source, model, pricing_tier, name) AS (
  SELECT source, model, pricing_tier, lower(trim(name))
  FROM arka_normalized
  WHERE length(remaining) = 0
)
DELETE FROM report_model_rates
WHERE (source, model, pricing_tier) IN (
  SELECT source, model, pricing_tier
  FROM arka_final
  WHERE name = 'arka'
     OR substr(name, 1, 5) IN ('arka-', 'arka ', 'arka:', 'arka_')
     OR (
       lower(source) = 'antigravity'
       AND (
         name = 'antigravity-arka'
         OR substr(name, 1, 17) IN ('antigravity-arka-', 'antigravity-arka_', 'antigravity-arka:', 'antigravity-arka ')
       )
     )
     OR (
       (' ' || replace(replace(replace(replace(replace(replace(replace(replace(name,
         '(', ' '), ')', ' '), '[', ' '), ']', ' '), '-', ' '), '_', ' '), ':', ' '), '.', ' ') || ' ') LIKE '% arka %'
       AND
       (' ' || replace(replace(replace(replace(replace(replace(replace(replace(name,
         '(', ' '), ')', ' '), '[', ' '), ']', ' '), '-', ' '), '_', ' '), ':', ' '), '.', ' ') || ' ') LIKE '% free %'
     )
);
