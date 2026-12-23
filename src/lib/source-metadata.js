const ACCOUNT_LEVEL_SOURCES = new Set(["cursor", "trae-cn"]);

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

function isCursorGrokBotModel(model) {
  return typeof model === "string" && /^grok-bot-/i.test(model);
}

function grokCoveredHours(rows) {
  const hours = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.source === "grok" && Number(row.total_tokens) > 0 && row.hour_start) {
      hours.add(String(row.hour_start));
    }
  }
  return hours;
}

// After the merge, Grok Build is the device ledger. Cursor coding rows only
// supplement hours that ledger has not recorded. Grok Bot stays on its own
// account path. This is hour coverage, not a request-level match.
function cursorCodingSupplementedByGrok(row, codingBillingFrom, hours) {
  if (!codingBillingFrom || !hours || row?.source !== "cursor") return false;
  if (isCursorGrokBotModel(row.model)) return false;
  const hour = String(row.hour_start || "");
  return Boolean(hour) && hour >= codingBillingFrom && hours.has(hour);
}

function filterRowsByUsageScope(rows, scope = "all", options = {}) {
  const normalizedScope = normalizeUsageScope(scope);
  if (!Array.isArray(rows)) return [];
  if (normalizedScope === "personal") return rows.filter((row) => !isAccountLevelSource(row?.source));
  const codingBillingFrom = typeof options?.codingBillingFrom === "string" ? options.codingBillingFrom : null;
  const hours = codingBillingFrom ? grokCoveredHours(rows) : null;
  const scoped = codingBillingFrom
    ? rows.filter(row => !cursorCodingSupplementedByGrok(row, codingBillingFrom, hours))
    : rows;
  if (!scoped.some(row => row?.source === "grok" && row.cursor_mirror)) return scoped;
  const { withoutAccountMirror } = require("./grok-account-overlap");
  const account = new Map();
  for (const row of scoped) {
    if (row?.source === "cursor") account.set(`${row.model}|${row.hour_start}`, row);
  }
  return scoped.map(row => {
    if (row?.source !== "grok" || !row.cursor_mirror) return row;
    const other = account.get(`${row.model}|${row.hour_start}`);
    return other?.total_tokens >= row.cursor_mirror.total_tokens ? withoutAccountMirror(row) : row;
  });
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
  isCursorGrokBotModel,
  normalizeUsageScope,
  filterRowsByUsageScope,
  grokCoveredHours,
  cursorCodingSupplementedByGrok,
  listExcludedSources,
};
