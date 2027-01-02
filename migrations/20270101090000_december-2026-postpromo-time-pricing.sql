-- Gemini 4 Carbon/Argon and GPT-5.6 Sol promotions ended 2026-11-30.
-- Neither provider publishes a timezone; assume 2026-12-01T00:00:00Z.
-- Preserve existing calendars. Legacy peak values remain historical rates.
-- No usage or rollup data is rewritten.
CREATE OR REPLACE FUNCTION public.leaderboard_pricing_tier(p_model text, p_hour_start timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE
AS $f$
  SELECT CASE
    WHEN lower(p_model) ~ 'gemini-3[.-][678]-flash'
      AND p_hour_start >= timestamptz '2027-01-01T00:00:00Z' THEN 'gemini_2027'
    WHEN lower(btrim(p_model, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')) ~ '(^|/)hy4(-agent)?$'
      AND p_hour_start >= timestamptz '2027-03-31T16:00:00Z' THEN 'hy4_list'
    WHEN lower(p_model) LIKE '%deepseek-v4-flash%' OR lower(p_model) LIKE '%deepseek-v4.1-flash%'
      OR lower(p_model) LIKE '%deepseek-flash%' OR lower(p_model) LIKE '%deepseek-v4-pro%' THEN CASE
      WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
        AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC')+interval '8 hours')) IN (0,6) THEN 'off_peak'
      WHEN extract(hour FROM p_hour_start AT TIME ZONE 'UTC')>=1 AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC')<4
        OR extract(hour FROM p_hour_start AT TIME ZONE 'UTC')>=6 AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC')<10
      THEN 'peak' ELSE 'off_peak' END
    WHEN lower(p_model) ~ 'gpt-5\.6|gemini-4[.-](carbon|argon)'
      AND p_hour_start >= timestamptz '2026-12-01T00:00:00Z' THEN 'december_2026'
    ELSE 'peak'
  END
$f$;
REVOKE ALL ON FUNCTION public.leaderboard_pricing_tier(text,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_tier(text,timestamptz) TO project_admin;

