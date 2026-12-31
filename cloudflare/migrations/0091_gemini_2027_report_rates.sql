-- Apply with the Gemini time-pricing Worker, before 2027-01-01T00:00:00Z.
-- Only these model families changed. Let updateReportRates regenerate both
-- legacy peak (unchanged public preview fallback) and gemini_2027 rates.
-- Preserve previously priced suffixes, zero-cost routes and source-specific
-- reasoning. This does not reconcile historical public and account costs.
DELETE FROM report_model_rates
WHERE lower(model) GLOB '*gemini-3.[678]-flash*'
   OR lower(model) GLOB '*gemini-3-[678]-flash*';
