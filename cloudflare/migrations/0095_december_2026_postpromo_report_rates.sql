-- Apply after the December 2026 post-promotion pricing Worker.
-- report_model_rates is a lazy cache keyed by (source, model, pricing_tier).
-- Discard any previously cached December rates. updateReportRates populates
-- missing december_2026 rates from the current Worker resolver, including
-- source-specific reasoning and free/unpriced behavior.
-- Preserve historical peak rates and usage data.
DELETE FROM report_model_rates WHERE pricing_tier='december_2026';
