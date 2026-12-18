import catalog from "./wrapped/catalog.json" with { type: "json" };

const languages = new Set(["en", "zh-CN", "zh-TW", "fr", "de", "ko", "ja"]);
const fields = ["v", "year", "lang", "badge", "totals", "daily", "hourly", "flows"];
const counts = ["tokens", "conversations", "sources", "models", "output_tokens", "reasoning_output_tokens"];
const sourceId = /^[a-zA-Z0-9][\w-]{0,63}$/;
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,119}$/;

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const count = value => Number.isSafeInteger(value) && value >= 0;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

function series(values, length, total) {
  if (!Array.isArray(values) || values.length !== length) return false;
  let sum = 0;
  for (const value of values) {
    if (!count(value)) return false;
    sum += value;
  }
  return sum === total;
}

// Shared by the publisher, the Worker and the public viewer. A share is a
// closed set of data fields, never an HTML document or a full account report.
export function parseWrappedSnapshot(value) {
  if (!value || value.v !== 1) return null;
  const hasCommunity = Object.hasOwn(value, "community");
  if (!exactKeys(value, hasCommunity ? [...fields, "community"] : fields)) return null;
  const { year, lang, badge, totals, daily, hourly, flows, community } = value;
  if (!Number.isInteger(year) || year < 2000 || year > 2100 || !languages.has(lang) ||
      typeof badge !== "string" || !Object.hasOwn(catalog, badge)) return null;

  if (!exactKeys(totals, [...counts, "cache_hit_ratio"]) ||
      !counts.every(key => count(totals[key])) || !totals.tokens ||
      !Number.isFinite(totals.cache_hit_ratio) || totals.cache_hit_ratio < 0 || totals.cache_hit_ratio > 1) return null;
  const days = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86400000;
  if (!series(daily, days, totals.tokens) || !Array.isArray(hourly) ||
      (hourly.length && !series(hourly, 24, totals.tokens))) return null;

  if (!Array.isArray(flows) || flows.length > 512) return null;
  const paths = [];
  for (const row of flows) {
    if (!exactKeys(row, ["source", "model", "tokens"]) ||
        (row.source !== null && !matches(row.source, sourceId)) ||
        (row.model !== null && !matches(row.model, modelId)) || !count(row.tokens)) return null;
    paths.push({ source: row.source, model: row.model, tokens: row.tokens });
  }
  const snapshot = {
    v: 1, year, lang, badge, totals: { ...totals },
    daily: [...daily], hourly: [...hourly], flows: paths,
  };
  if (hasCommunity) {
    if (!exactKeys(community, ["to", "tools"]) || !matches(community.to, /^\d{4}-\d{2}-\d{2}$/) ||
        !Array.isArray(community.tools) || community.tools.length > 3) return null;
    const date = new Date(community.to + "T00:00:00Z");
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== community.to) return null;
    const tools = [];
    for (const row of community.tools) {
      if (!exactKeys(row, ["source", "tokens", "users"]) || !matches(row.source, sourceId) ||
          !count(row.tokens) || !count(row.users)) return null;
      tools.push({ source: row.source, tokens: row.tokens, users: row.users });
    }
    snapshot.community = { to: community.to, tools };
  }
  return snapshot;
}
