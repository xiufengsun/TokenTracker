-- Apply after the Grok 5 Beta pricing Worker.
-- report_model_rates only inserts missing (source, model, pricing_tier) rows,
-- so any row cached before this release stayed at zero cost. Deleting those
-- narrow entries triggers total-build invalidation and lets ensureModelRates
-- recompute exact source-aware rates on the next refresh.
-- Verified official rates (2027-01-01 UTC+8, 50% off list during beta):
--   grok-5-beta:      1 / 3 / 0.1 / 0 USD/M (<256k prompt tokens)
--   grok-5-beta-576k: 2 / 6 / 0.2 / 0 USD/M (>=256k prompt tokens)
-- Sources:
--   https://docs.grok.com/developers/models/grok-5-beta.md
--   https://docs.grok.com/developers/pricing.md
--   https://cursor.com/docs/models-and-pricing
DELETE FROM report_model_rates
WHERE lower(trim(model)) = 'grok-5-beta'
   OR lower(trim(model)) LIKE '%/grok-5-beta'
   OR lower(trim(model)) LIKE '%grok-5-beta-%'
   OR lower(trim(model)) = 'grok 5 beta'
   OR lower(trim(model)) LIKE '%grok 5 beta %';
