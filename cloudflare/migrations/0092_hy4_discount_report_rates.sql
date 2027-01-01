-- Apply with the Hy4 time-pricing Worker. updateReportRates regenerates the
-- discounted historical peak and future hy4_list rates, including cache writes.
-- Invalidate official aliases and conservatively refresh other Hy4 variants.
-- Non-official variants regenerate with their existing rates and route guards.
-- Preserve Preview/Flash siblings and all unrelated rates; no usage rewrite.
DELETE FROM report_model_rates
WHERE (lower(trim(model)) = 'hy4' OR lower(trim(model)) GLOB '*/hy4'
    OR lower(trim(model)) GLOB 'hy4[-:]*' OR lower(trim(model)) GLOB '*/hy4[-:]*')
  AND NOT (lower(trim(model)) IN ('hy4-preview', 'hy4-flash')
    OR lower(trim(model)) GLOB '*/hy4-preview' OR lower(trim(model)) GLOB '*/hy4-flash'
    OR lower(trim(model)) GLOB 'hy4-preview-*' OR lower(trim(model)) GLOB '*/hy4-preview-*'
    OR lower(trim(model)) GLOB 'hy4-flash-*' OR lower(trim(model)) GLOB '*/hy4-flash-*');
