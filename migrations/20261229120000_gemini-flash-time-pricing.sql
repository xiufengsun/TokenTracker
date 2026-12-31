-- Preserve the UTC price period before account/leaderboard aggregation erases
-- hour_start. Existing peak rows retain their historical rates. Deploy with the
-- five edge pricing copies before the boundary; no usage data is rewritten.
-- Google publishes a date without a timezone; UTC midnight is our assumption.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE
AS $f$
  SELECT CASE
    WHEN lower(p_model) ~ 'gemini-3[.-][678]-flash'
      AND p_hour_start >= timestamptz '2027-01-01T00:00:00Z' THEN 'gemini_2027'
    WHEN lower(p_model) LIKE '%deepseek-v4-flash%' OR lower(p_model) LIKE '%deepseek-v4.1-flash%'
      OR lower(p_model) LIKE '%deepseek-flash%' OR lower(p_model) LIKE '%deepseek-v4-pro%' THEN CASE
      WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
        AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC')+interval '8 hours')) IN (0,6) THEN 'off_peak'
      WHEN extract(hour FROM p_hour_start AT TIME ZONE 'UTC')>=1 AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC')<4
        OR extract(hour FROM p_hour_start AT TIME ZONE 'UTC')>=6 AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC')<10
      THEN 'peak' ELSE 'off_peak' END
    ELSE 'peak'
  END
$f$;
REVOKE ALL ON FUNCTION public.leaderboard_pricing_tier(text,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_tier(text,timestamptz) TO project_admin;

-- Hosted aggregation already calls the shared calendar. Older self-host installs
-- inline the DeepSeek calendar; update that one inspected expression while
-- retaining the function OID, ACLs and the checksums of prior install steps.
DO $wire$
DECLARE v_def text; v_pricing text;
BEGIN
  v_def := pg_get_functiondef('public.account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)'::regprocedure);
  IF position('public.leaderboard_pricing_tier(model,hour_start)' IN v_def) = 0 THEN
    v_pricing := substring(v_def FROM E'CASE\\s+WHEN lower\\(model\\) LIKE [\\s\\S]+?END AS pricing_tier,');
    IF v_pricing IS NULL OR position('deepseek-v4-pro' IN v_pricing) = 0 THEN
      RAISE EXCEPTION 'Account pricing SQL shape drift';
    END IF;
    EXECUTE replace(v_def, v_pricing, 'public.leaderboard_pricing_tier(model,hour_start) AS pricing_tier,');
  END IF;
END $wire$;
