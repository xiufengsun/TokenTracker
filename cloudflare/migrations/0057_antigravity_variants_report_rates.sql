-- Apply after the pricing Worker. Only the four observed zero-rate cache
-- entries need repair. A newer nonzero rate must never be overwritten.
WITH rates(source,model,input,output,cached,reasoning) AS (VALUES
  ('antigravity','gemini-4-hydrogen-tiered',1.5,7.5,0.075,7.5),
  ('antigravity','gemini-4-neon-control',3,15,0.15,15),
  ('antigravity','gpt-oss-120b',2.5,10,0,10),
  ('codex','gemini-4-hydrogen-tiered-high',1.5,7.5,0.075,0)
)
UPDATE report_model_rates AS old
SET input=r.input, output=r.output, cached=r.cached, reasoning=r.reasoning
FROM rates AS r
WHERE old.source=r.source AND old.model=r.model AND old.pricing_tier='peak'
  AND old.input=0 AND old.output=0 AND old.cached=0 AND old.creation=0 AND old.reasoning=0;
