const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname,"../..");
const read = name => fs.readFileSync(path.join(root,name),"utf8");
function stripTransaction(sql) {
  return sql.replace(/^[ \t]*BEGIN;[ \t]*\n/im, "").replace(/\n[ \t]*COMMIT;[ \t]*\n?$/i, "\n");
}
function functionSql(source,name) {
  const matchName = source.match(new RegExp(`CREATE(?: OR REPLACE)? FUNCTION public\\.${name}\\(`));
  const start = matchName?.index ?? -1;
  if (start < 0) throw Error(`Missing reviewed function ${name}`);
  const match = source.slice(start).match(/AS (\$\w*\$)/);
  if (!match) throw Error(`Missing function delimiter ${name}`);
  const body = source.indexOf(match[1],start)+match[1].length;
  const end = source.indexOf(match[1]+";",body);
  if (end < 0) throw Error(`Missing function end ${name}`);
  return source.slice(start,end+match[1].length+1).replace(/^CREATE FUNCTION/,"CREATE OR REPLACE FUNCTION");
}
const privateFunctions = [
  "tokentracker-device-flow-authorize","tokentracker-device-flow-grant","tokentracker-device-flow-poll",
  "tokentracker-device-token-issue","tokentracker-device-rename","tokentracker-ingest",
  "tokentracker-account-summary","tokentracker-account-daily","tokentracker-account-hourly",
  "tokentracker-account-monthly","tokentracker-account-heatmap","tokentracker-account-model-breakdown",
  "tokentracker-account-devices","tokentracker-billing",
];
function steps() {
  const sessions=read("migrations/20260817120000_account-session-states.sql");
  const concurrent=read("migrations/20260719152022_harden-backend-concurrency.sql");
  return [
    {id:"01-private-baseline",sql:read("scripts/self-host/baseline.sql")},
    {id:"02-account-sessions",sql:sessions.slice(0,sessions.indexOf("-- Leaderboard: account-level sources")) + `
CREATE TRIGGER self_host_sessions_insert_cache AFTER INSERT ON public.tokentracker_account_session_states
  REFERENCING NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();
CREATE TRIGGER self_host_sessions_update_cache AFTER UPDATE ON public.tokentracker_account_session_states
  REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();
CREATE TRIGGER self_host_sessions_delete_cache AFTER DELETE ON public.tokentracker_account_session_states
  REFERENCING OLD TABLE AS changed_old FOR EACH STATEMENT EXECUTE FUNCTION public.self_host_invalidate_usage_cache();` },
    {id:"03-device-identity",sql:functionSql(concurrent,"refresh_tokentracker_device_identity")},
    {id:"04-private-aggregation",sql:[
      read("scripts/self-host/aggregation.sql"),
      functionSql(read("migrations/20260904090000_promote-single-scan-account-usage.sql"),"account_usage_grouped_v2"),
      functionSql(concurrent,"account_usage_grouped_cached"),
      read("migrations/20260918041500_fold-account-summary-and-heatmap-aggregation.sql"),
      read("migrations/20260918043000_fold-account-model-breakdown-aggregation.sql"),
      read("migrations/20260918050000_fold-account-daily-aggregation.sql"),
      read("migrations/20261002090000_compact-account-model-wire.sql"),
      read("migrations/20261003093000_compact-account-summary-model-wire.sql"),
      read("scripts/self-host/private-rpc-access.sql"),
    ].join("\n\n")},
    ...["20261003120000_cloud-subscriptions.sql","20261004120000_cloud-machine-access.sql",
      "20261007120000_cloud-waffo.sql","20261007130000_cloud-waffo-retry.sql","20261007140000_cloud-waffo-attempts.sql",
      "20261007150000_cloud-waffo-authorizations.sql","20261007160000_cloud-waffo-sandbox-periods.sql"]
      .map(name=>({id:name.slice(0,-4),sql:read("migrations/"+name)})),
    {id:"10-self-hosted-policy",sql:read("migrations/20261008120000_self-hosted-access.sql")},
    {id:"11-token-environment-validation",sql:read("migrations/20261008120001_validate-cloud-token-environment.sql")},
    {id:"12-pro-gifts",sql:read("migrations/20261009120000_cloud-gifts.sql")},
    {id:"13-machine-alias-cascade",sql:read("migrations/20261012120000_cloud-machine-alias-cascade.sql")},
    {id:"14-usage-cost-provenance",sql:[
      // usage_cost_provenance_v1 calls this peak/off-peak calendar; the hosted
      // leaderboard migrations that create it are not part of the self-host set.
      `CREATE OR REPLACE FUNCTION public.leaderboard_pricing_tier(p_model text,p_hour_start timestamptz)
  RETURNS text LANGUAGE sql IMMUTABLE AS $f$ SELECT CASE
    WHEN lower(p_model) LIKE '%deepseek-v4-flash%' OR lower(p_model) LIKE '%deepseek-v4.1-flash%'
      OR lower(p_model) LIKE '%deepseek-flash%' OR lower(p_model) LIKE '%deepseek-v4-pro%' THEN CASE
      WHEN p_hour_start >= timestamptz '2026-08-22T16:00:00Z'
        AND extract(dow FROM ((p_hour_start AT TIME ZONE 'UTC')+interval '8 hours')) IN (0,6) THEN 'off_peak'
      WHEN extract(hour FROM p_hour_start AT TIME ZONE 'UTC')>=1 AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC')<4
        OR extract(hour FROM p_hour_start AT TIME ZONE 'UTC')>=6 AND extract(hour FROM p_hour_start AT TIME ZONE 'UTC')<10
      THEN 'peak' ELSE 'off_peak' END ELSE 'peak' END $f$;
REVOKE ALL ON FUNCTION public.leaderboard_pricing_tier(text,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.leaderboard_pricing_tier(text,timestamptz) TO project_admin;`,
      stripTransaction(read("migrations/20261124022850_usage-cost-provenance.sql")),
    ].join("\n")},
    {id:"15-gemini-flash-time-pricing",sql:read("migrations/20261229120000_gemini-flash-time-pricing.sql")},
    {id:"16-hy4-discount-time-pricing",sql:read("migrations/20261231070000_hy4-discount-time-pricing.sql")},
    {id:"17-december-2026-postpromo-time-pricing",sql:read("migrations/20270101090000_december-2026-postpromo-time-pricing.sql")},
  ];
}
module.exports={root,read,functionSql,privateFunctions,steps};
