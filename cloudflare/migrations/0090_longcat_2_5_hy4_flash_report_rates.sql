-- Apply after the LongCat-2.5 and Hy4.1 flash pricing Worker.
-- report_model_rates only inserts missing (source, model, pricing_tier) rows,
-- so any row cached before this release fell back to longcat-2.0 or hy4-preview
-- rates. Deleting those narrow entries triggers total-build invalidation and
-- lets ensureModelRates recompute exact source-aware rates on the next refresh.
-- Verified official rates (2026-12-30 UTC+8):
--   longcat-2.5: 0.3 / 1.2 / 0.006 / 0.3 USD/M (https://longcat.chat/platform/docs/pricing/longcat-2.5)
--   hy4-flash:   0.069 / 0.278 / 0.00278 / 0.069 USD/M (0.5 / 2 / 0.02 RMB/M at 7.2 RMB/USD; https://cloud.tencent.com/document/product/1823/130055)
DELETE FROM report_model_rates
WHERE lower(trim(model)) LIKE '%longcat-2.5%'
   OR lower(trim(model)) LIKE '%hy4-flash%';
