-- Apply after the GPT-6.3 Astra pricing Worker. report_model_rates only inserts
-- missing (source, model, pricing_tier) rows, so cached zero rates for GPT-6.3
-- Astra usage stay at zero until repaired. Only all-zero cache entries whose
-- model id is exactly a confirmed GPT-6.3 Astra alias (provider prefix ending in
-- '/' or '-', plus published reasoning-effort / -fast decorations) are updated; a newer
-- nonzero rate is never overwritten. Unknown suffixes (-effort, -pro, dated
-- snapshots), Healthcare configurations, Batch/Flex and free gateway ids stay as
-- they are, and sources the public Worker or local pricing treat as free
-- (lmstudio, pi copilot, ollama, mlx) and Unsloth local routes are skipped.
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
  AND source NOT IN ('lmstudio', 'pi-github-copilot', 'pi-copilot', 'ollama', 'mlx')
  AND NOT (source = 'unsloth' AND (lower(model) LIKE 'local/%' OR lower(model) LIKE 'unpriced/%'))
  AND lower(model) NOT LIKE 'batch/%' AND lower(model) NOT LIKE 'flex/%'
  AND lower(model) NOT LIKE '%/batch/%' AND lower(model) NOT LIKE '%/flex/%'
  AND lower(model) NOT LIKE '%-batch%' AND lower(model) NOT LIKE '%-flex%'
  AND lower(model) NOT LIKE 'batch-%' AND lower(model) NOT LIKE 'flex-%'
  AND lower(model) NOT LIKE '%/batch-%' AND lower(model) NOT LIKE '%/flex-%'
  AND lower(model) NOT LIKE '%batch.%' AND lower(model) NOT LIKE '%flex.%'
  AND lower(model) NOT LIKE '%free-tier%' AND lower(model) NOT LIKE '%build-free%'
  AND lower(model) NOT LIKE '%:free'
  AND lower(model) NOT LIKE '%cline-free/%'
  AND lower(model) NOT LIKE '%cline-pass/%'
  AND (
    lower(model) = 'gpt-6.3-astra' OR lower(model) LIKE '%/gpt-6.3-astra' OR lower(model) LIKE '%-gpt-6.3-astra'
    OR lower(model) = 'gpt-6.3-astralow' OR lower(model) LIKE '%/gpt-6.3-astralow' OR lower(model) LIKE '%-gpt-6.3-astralow'
    OR lower(model) = 'gpt-6.3-astra-low' OR lower(model) LIKE '%/gpt-6.3-astra-low' OR lower(model) LIKE '%-gpt-6.3-astra-low'
    OR lower(model) = 'gpt-6.3-astralow-fast' OR lower(model) LIKE '%/gpt-6.3-astralow-fast' OR lower(model) LIKE '%-gpt-6.3-astralow-fast'
    OR lower(model) = 'gpt-6.3-astra-low-fast' OR lower(model) LIKE '%/gpt-6.3-astra-low-fast' OR lower(model) LIKE '%-gpt-6.3-astra-low-fast'
    OR lower(model) = 'gpt-6.3-astramedium' OR lower(model) LIKE '%/gpt-6.3-astramedium' OR lower(model) LIKE '%-gpt-6.3-astramedium'
    OR lower(model) = 'gpt-6.3-astra-medium' OR lower(model) LIKE '%/gpt-6.3-astra-medium' OR lower(model) LIKE '%-gpt-6.3-astra-medium'
    OR lower(model) = 'gpt-6.3-astramedium-fast' OR lower(model) LIKE '%/gpt-6.3-astramedium-fast' OR lower(model) LIKE '%-gpt-6.3-astramedium-fast'
    OR lower(model) = 'gpt-6.3-astra-medium-fast' OR lower(model) LIKE '%/gpt-6.3-astra-medium-fast' OR lower(model) LIKE '%-gpt-6.3-astra-medium-fast'
    OR lower(model) = 'gpt-6.3-astrahigh' OR lower(model) LIKE '%/gpt-6.3-astrahigh' OR lower(model) LIKE '%-gpt-6.3-astrahigh'
    OR lower(model) = 'gpt-6.3-astra-high' OR lower(model) LIKE '%/gpt-6.3-astra-high' OR lower(model) LIKE '%-gpt-6.3-astra-high'
    OR lower(model) = 'gpt-6.3-astrahigh-fast' OR lower(model) LIKE '%/gpt-6.3-astrahigh-fast' OR lower(model) LIKE '%-gpt-6.3-astrahigh-fast'
    OR lower(model) = 'gpt-6.3-astra-high-fast' OR lower(model) LIKE '%/gpt-6.3-astra-high-fast' OR lower(model) LIKE '%-gpt-6.3-astra-high-fast'
    OR lower(model) = 'gpt-6.3-astraxhigh' OR lower(model) LIKE '%/gpt-6.3-astraxhigh' OR lower(model) LIKE '%-gpt-6.3-astraxhigh'
    OR lower(model) = 'gpt-6.3-astra-xhigh' OR lower(model) LIKE '%/gpt-6.3-astra-xhigh' OR lower(model) LIKE '%-gpt-6.3-astra-xhigh'
    OR lower(model) = 'gpt-6.3-astraxhigh-fast' OR lower(model) LIKE '%/gpt-6.3-astraxhigh-fast' OR lower(model) LIKE '%-gpt-6.3-astraxhigh-fast'
    OR lower(model) = 'gpt-6.3-astra-xhigh-fast' OR lower(model) LIKE '%/gpt-6.3-astra-xhigh-fast' OR lower(model) LIKE '%-gpt-6.3-astra-xhigh-fast'
    OR lower(model) = 'gpt-6.3-astramax' OR lower(model) LIKE '%/gpt-6.3-astramax' OR lower(model) LIKE '%-gpt-6.3-astramax'
    OR lower(model) = 'gpt-6.3-astra-max' OR lower(model) LIKE '%/gpt-6.3-astra-max' OR lower(model) LIKE '%-gpt-6.3-astra-max'
    OR lower(model) = 'gpt-6.3-astramax-fast' OR lower(model) LIKE '%/gpt-6.3-astramax-fast' OR lower(model) LIKE '%-gpt-6.3-astramax-fast'
    OR lower(model) = 'gpt-6.3-astra-max-fast' OR lower(model) LIKE '%/gpt-6.3-astra-max-fast' OR lower(model) LIKE '%-gpt-6.3-astra-max-fast'
    OR lower(model) = 'gpt-6.3-astra-fast' OR lower(model) LIKE '%/gpt-6.3-astra-fast' OR lower(model) LIKE '%-gpt-6.3-astra-fast'
    OR lower(model) = 'gpt-6-3-astra' OR lower(model) LIKE '%/gpt-6-3-astra' OR lower(model) LIKE '%-gpt-6-3-astra'
    OR lower(model) = 'gpt-6-3-astralow' OR lower(model) LIKE '%/gpt-6-3-astralow' OR lower(model) LIKE '%-gpt-6-3-astralow'
    OR lower(model) = 'gpt-6-3-astra-low' OR lower(model) LIKE '%/gpt-6-3-astra-low' OR lower(model) LIKE '%-gpt-6-3-astra-low'
    OR lower(model) = 'gpt-6-3-astralow-fast' OR lower(model) LIKE '%/gpt-6-3-astralow-fast' OR lower(model) LIKE '%-gpt-6-3-astralow-fast'
    OR lower(model) = 'gpt-6-3-astra-low-fast' OR lower(model) LIKE '%/gpt-6-3-astra-low-fast' OR lower(model) LIKE '%-gpt-6-3-astra-low-fast'
    OR lower(model) = 'gpt-6-3-astramedium' OR lower(model) LIKE '%/gpt-6-3-astramedium' OR lower(model) LIKE '%-gpt-6-3-astramedium'
    OR lower(model) = 'gpt-6-3-astra-medium' OR lower(model) LIKE '%/gpt-6-3-astra-medium' OR lower(model) LIKE '%-gpt-6-3-astra-medium'
    OR lower(model) = 'gpt-6-3-astramedium-fast' OR lower(model) LIKE '%/gpt-6-3-astramedium-fast' OR lower(model) LIKE '%-gpt-6-3-astramedium-fast'
    OR lower(model) = 'gpt-6-3-astra-medium-fast' OR lower(model) LIKE '%/gpt-6-3-astra-medium-fast' OR lower(model) LIKE '%-gpt-6-3-astra-medium-fast'
    OR lower(model) = 'gpt-6-3-astrahigh' OR lower(model) LIKE '%/gpt-6-3-astrahigh' OR lower(model) LIKE '%-gpt-6-3-astrahigh'
    OR lower(model) = 'gpt-6-3-astra-high' OR lower(model) LIKE '%/gpt-6-3-astra-high' OR lower(model) LIKE '%-gpt-6-3-astra-high'
    OR lower(model) = 'gpt-6-3-astrahigh-fast' OR lower(model) LIKE '%/gpt-6-3-astrahigh-fast' OR lower(model) LIKE '%-gpt-6-3-astrahigh-fast'
    OR lower(model) = 'gpt-6-3-astra-high-fast' OR lower(model) LIKE '%/gpt-6-3-astra-high-fast' OR lower(model) LIKE '%-gpt-6-3-astra-high-fast'
    OR lower(model) = 'gpt-6-3-astraxhigh' OR lower(model) LIKE '%/gpt-6-3-astraxhigh' OR lower(model) LIKE '%-gpt-6-3-astraxhigh'
    OR lower(model) = 'gpt-6-3-astra-xhigh' OR lower(model) LIKE '%/gpt-6-3-astra-xhigh' OR lower(model) LIKE '%-gpt-6-3-astra-xhigh'
    OR lower(model) = 'gpt-6-3-astraxhigh-fast' OR lower(model) LIKE '%/gpt-6-3-astraxhigh-fast' OR lower(model) LIKE '%-gpt-6-3-astraxhigh-fast'
    OR lower(model) = 'gpt-6-3-astra-xhigh-fast' OR lower(model) LIKE '%/gpt-6-3-astra-xhigh-fast' OR lower(model) LIKE '%-gpt-6-3-astra-xhigh-fast'
    OR lower(model) = 'gpt-6-3-astramax' OR lower(model) LIKE '%/gpt-6-3-astramax' OR lower(model) LIKE '%-gpt-6-3-astramax'
    OR lower(model) = 'gpt-6-3-astra-max' OR lower(model) LIKE '%/gpt-6-3-astra-max' OR lower(model) LIKE '%-gpt-6-3-astra-max'
    OR lower(model) = 'gpt-6-3-astramax-fast' OR lower(model) LIKE '%/gpt-6-3-astramax-fast' OR lower(model) LIKE '%-gpt-6-3-astramax-fast'
    OR lower(model) = 'gpt-6-3-astra-max-fast' OR lower(model) LIKE '%/gpt-6-3-astra-max-fast' OR lower(model) LIKE '%-gpt-6-3-astra-max-fast'
    OR lower(model) = 'gpt-6-3-astra-fast' OR lower(model) LIKE '%/gpt-6-3-astra-fast' OR lower(model) LIKE '%-gpt-6-3-astra-fast'
  );
