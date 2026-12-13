-- Apply after the GPT-6.3 Astra pricing Worker. report_model_rates only inserts
-- missing (source, model, pricing_tier) rows, so cached zero rates for GPT-6.3
-- Astra usage stay at zero until repaired. Only the observed all-zero cache
-- entries for confirmed GPT-6.3 Astra aliases are updated; a newer nonzero rate
-- is never overwritten. Unknown suffixes (-effort, -pro, dated snapshots) and
-- Healthcare configurations stay unpriced on the public leaderboard, as for GPT-6.2.
-- Official Standard short-context USD/MTok: input 8, cached 0.4, 30m cache write
-- 10, output 40 (https://developers.openai.com/api/docs/pricing, 2026-12-13).
-- reasoning is the output rate, except sources whose reasoning is already folded
-- into output_tokens (codex, acode, every-code, cline, omo).
UPDATE report_model_rates
SET input = 8,
    output = 40,
    cached = 0.4,
    creation = 10,
    reasoning = CASE WHEN source IN ('codex', 'acode', 'every-code', 'cline', 'omo') THEN 0 ELSE 40 END
WHERE input = 0 AND output = 0 AND cached = 0 AND creation = 0 AND reasoning = 0
  AND (
    lower(model) LIKE '%gpt-6.3-astra' OR lower(model) LIKE '%gpt-6-3-astra'
    OR lower(model) LIKE '%gpt-6.3-astrahigh' OR lower(model) LIKE '%gpt-6-3-astrahigh'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-*'
  )
  AND (
    lower(model) LIKE '%gpt-6.3-astra' OR lower(model) LIKE '%gpt-6-3-astra'
    OR lower(model) LIKE '%gpt-6.3-astrahigh' OR lower(model) LIKE '%gpt-6-3-astrahigh'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-*low' OR lower(model) GLOB '*gpt-6[.-]3-astra-*medium'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-*high' OR lower(model) GLOB '*gpt-6[.-]3-astra-*xhigh'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-*max' OR lower(model) GLOB '*gpt-6[.-]3-astra-*fast'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-low' OR lower(model) GLOB '*gpt-6[.-]3-astra-medium'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-high' OR lower(model) GLOB '*gpt-6[.-]3-astra-xhigh'
    OR lower(model) GLOB '*gpt-6[.-]3-astra-max' OR lower(model) GLOB '*gpt-6[.-]3-astra-fast'
  )
  AND lower(model) NOT LIKE '%healthcare%'
  AND lower(model) NOT LIKE '%effort%'
  AND lower(model) NOT LIKE '%batch%'
  AND lower(model) NOT LIKE '%flex%'
  AND lower(model) NOT LIKE '%-free';
