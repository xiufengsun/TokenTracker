// Account-level sources report usage that is NOT scoped to this machine:
// Cursor and Capy read the signed-in account/org (any member), and TRAE CN
// reads the signed-in account. They are excluded from "personal" usage scope
// and transferred as account sources instead of device rows.
const ACCOUNT_LEVEL_SOURCES = new Set(["cursor", "trae-cn", "capy"]);

function normalizeSource(value) {
  return String(value || "").trim().toLowerCase();
}

function getSourceScope(source) {
  return ACCOUNT_LEVEL_SOURCES.has(normalizeSource(source)) ? "account" : "local";
}

function isAccountLevelSource(source) {
  return getSourceScope(source) === "account";
}

function normalizeUsageScope(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw || raw === "all" || raw === "raw") return "all";
  if (raw === "personal" || raw === "local") return "personal";
  return "all";
}

function filterRowsByUsageScope(rows, scope = "all") {
  const normalizedScope = normalizeUsageScope(scope);
  if (normalizedScope === "all") return Array.isArray(rows) ? rows : [];
  return (Array.isArray(rows) ? rows : []).filter((row) => !isAccountLevelSource(row?.source));
}

function listExcludedSources(rows, scope = "all") {
  const normalizedScope = normalizeUsageScope(scope);
  if (normalizedScope === "all") return [];
  const seen = new Set();
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const source = normalizeSource(row?.source);
    if (!source || seen.has(source) || !isAccountLevelSource(source)) continue;
    seen.add(source);
    out.push({ source, source_scope: getSourceScope(source), reason: "account_level_source" });
  }
  return out.sort((a, b) => a.source.localeCompare(b.source));
}

module.exports = {
  getSourceScope,
  isAccountLevelSource,
  normalizeUsageScope,
  filterRowsByUsageScope,
  listExcludedSources,
};
