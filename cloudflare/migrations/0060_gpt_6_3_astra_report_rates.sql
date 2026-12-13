-- Apply after the GPT-6.3 Astra pricing Worker. report_model_rates only inserts
-- missing (source, model, pricing_tier) rows, so the cached zero rates written
-- while GPT-6.3 Astra was unpriced stay at zero until repaired. This repairs
-- exactly the observed all-zero (source, model) cache entries for confirmed
-- GPT-6.3 Astra ids in production (read 2026-12-13); no pattern matching, so no
-- delivery, free-gateway, local-runtime or unknown-suffix id can be touched.
-- A newer nonzero rate is never overwritten. antigravity gpt-6.3-astra-effort
-- and gpt-6.3-astra-effort-max stay unpriced, as the same GPT-6.2 ids do.
-- Official Standard short-context USD/MTok: input 8, cached 0.4, 30m cache write
-- 10, output 40 (https://developers.openai.com/api/docs/pricing, 2026-12-13).
-- reasoning is the output rate, except codex, whose reasoning is already folded
-- into output_tokens.
UPDATE report_model_rates
SET input = 8,
    output = 40,
    cached = 0.4,
    creation = 10,
    reasoning = CASE WHEN source IN ('codex', 'acode', 'every-code', 'cline', 'omo') THEN 0 ELSE 40 END
WHERE input = 0 AND output = 0 AND cached = 0 AND creation = 0 AND reasoning = 0
  AND (source, model) IN (
    ('antigravity', 'gpt-6.3-astra'),
    ('capy', 'openai/gpt-6.3-astra'),
    ('codex', 'aihub-s108/gpt-6.3-astra'),
    ('codex', 'gpt-6.3-astra'),
    ('dsh', 'gpt-6.3-astra'),
    ('hermes', 'gpt-6.3-astra'),
    ('omp', 'gpt-6.3-astra'),
    ('workbuddy', 'gpt-6.3-astra'),
    ('zcode', 'codex/gpt-6.3-astra')
  );
