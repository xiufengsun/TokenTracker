"use strict";
const { isTraeCnUsageEnabled, readTraeCnAuthFromStorage, extractTraeCnToken } = require("./trae-cn-config");

const endpoints = [
  "https://api.trae.cn/trae/api/v2/pay/user_current_entitlement_list",
  "https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage",
];

function amount(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeEntitlements(data, nowMs) {
  const packs = data?.user_entitlement_pack_list;
  if (!Array.isArray(packs)) return null;
  const groups = new Map();
  let total = 0;
  let used = 0;
  for (const pack of packs) {
    const info = pack?.entitlement_base_info;
    if (info?.quota?.credits_limit == null) continue;
    const limit = amount(info.quota.credits_limit);
    const consumed = amount(pack.usage?.credits_amount);
    const expires = amount(pack.expire_time) || amount(info.end_time);
    if (expires && expires * 1000 <= nowMs) continue;
    if (limit == null || consumed == null || expires > 8640000000000) return null;
    total += limit;
    used += Math.min(limit, consumed);
    const remaining = limit - consumed;
    if (remaining <= 0) continue;
    const name = info.product_extra?.package_extra?.package_name;
    const title = typeof name === "string" ? name.trim().slice(0, 80) : "";
    const key = JSON.stringify([expires, title, pack.group_name]);
    if (!groups.has(key)) groups.set(key, { title, expires_at: expires ? new Date(expires * 1000).toISOString() : null,
      remaining_credits: 0 });
    groups.get(key).remaining_credits += remaining;
  }
  if (!(total > 0) || !Number.isFinite(total)) return null;
  return {
    primary_window: { used_percent: 100 * used / total, limit_credits: total, used_credits: used,
      remaining_credits: total - used, unit: "credits" },
    grants: [...groups.values()].sort((a, b) => (a.expires_at || "~").localeCompare(b.expires_at || "~")),
  };
}

async function fetchTraeCnLimits({ env = process.env, home, fetchImpl = fetch, readAuth = readTraeCnAuthFromStorage,
  nowMs = Date.now() } = {}) {
  if (!isTraeCnUsageEnabled(env)) return { status: "disabled" };
  let jwt;
  try { jwt = extractTraeCnToken(readAuth({ home, env })); }
  catch { return { status: "signin" }; }
  let invalid = false;
  for (const url of endpoints) {
    try {
      const response = await fetchImpl(url, {
        method: "POST", redirect: "error", body: "{}", signal: AbortSignal.timeout(5000),
        headers: { "Content-Type": "application/json", Authorization: "Cloud-IDE-JWT " + jwt },
      });
      if (response.status === 401 || response.status === 403) return { status: "signin" };
      if (response.status === 429) break;
      if (response.status !== 200) continue;
      invalid = true;
      const data = normalizeEntitlements(await response.json(), nowMs);
      if (data) return { status: "ok", fetched_at: new Date(nowMs).toISOString(), ...data };
    } catch { /* Try the other read endpoint on the same trusted host. */ }
  }
  return { status: invalid ? "invalid_response" : "unavailable" };
}

module.exports = { fetchTraeCnLimits, normalizeEntitlements };
