-- Apply after the Spark-X2.6 pricing Worker. report_model_rates only inserts
-- missing (source, model, pricing_tier) rows, so any cached all-zero rate
-- written while spark-x2.6 was unpriced stays at zero until repaired.
-- Rates: https://maas.xfyun.cn/modelSquare (verified 2026-12-26; limited-time
-- 60% rate through 2026-12-31 10:00 Beijing time: 0.9 / 3.6 / 0.08 RMB/M
-- converted at 7.2 RMB/USD and rounded to 2 decimals -> 0.13 / 0.5 / 0.01 /
-- 0.13 USD/M). AStudio (acode) reasoning tokens are already included in
-- output_tokens, so reasoning stays 0. spark-x2.6-4b and spark-x2.6-1.7b are
-- free (0/0/0/0/0).
UPDATE report_model_rates
SET input = 0.13,
    output = 0.5,
    cached = 0.01,
    creation = 0.13,
    reasoning = 0
WHERE lower(source) = 'acode'
  AND lower(trim(model)) = 'spark-x2.6'
  AND input = 0
  AND output = 0
  AND cached = 0
  AND creation = 0
  AND reasoning = 0;
