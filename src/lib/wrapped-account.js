"use strict";

const { summarizeWrappedYear } = require("./wrapped-core");

function mismatch() {
  throw Object.assign(new Error("Account usage reports do not cover the same data"), {
    code: "aggregate_mismatch",
  });
}

function tokensOf(row) {
  const tokens = Number(row?.billable_total_tokens ?? row?.total_tokens);
  if (!Number.isSafeInteger(tokens) || tokens < 0) mismatch();
  return tokens;
}

function hasCost(row) {
  return row.total_cost_usd != null && Number.isFinite(Number(row.total_cost_usd));
}

// Dates are already in the report's requested timezone. The daily series
// supplies the calendar, never a synthetic hour or a source/model assignment.
function aggregateAccountWrapped({
  year, from, to, daily, sources, hourly, devices = [], account_sources = [],
}, { tzOffsetMinutes = 0 } = {}) {
  if (!Number.isInteger(year) || !Array.isArray(daily) || !Array.isArray(sources)) mismatch();
  const seen = new Set();
  let calendarTotal = 0;
  const usageRows = daily.map(entry => {
    const { day } = entry;
    const date = new Date(day + "T00:00:00Z");
    if (date.getUTCFullYear() !== year || date.toISOString().slice(0, 10) !== day ||
        day < from || day > to || seen.has(day)) mismatch();
    seen.add(day);
    const tokens = tokensOf(entry);
    calendarTotal += tokens;
    return {
      parts: { day, month: date.getUTCMonth() + 1, weekday: date.getUTCDay() },
      row: { ...entry, billable_total_tokens: tokens },
    };
  });

  let modelTotal = 0;
  let cached = 0;
  let savings = 0;
  let priced = true;
  const modelRows = [];
  for (const group of sources) {
    if (!Array.isArray(group.models)) mismatch();
    let subtotal = 0;
    for (const model of group.models) {
      const { totals, pricing } = model;
      const tokens = tokensOf(totals);
      subtotal += tokens;
      modelRows.push({ row: {
        ...totals, source: group.source, model: model.model || model.model_id, billable_total_tokens: tokens,
      } });
      const reads = Number(totals.cached_input_tokens) || 0;
      if (reads <= 0) continue;
      cached += reads;
      if (pricing?.status !== "priced" || !Number.isFinite(pricing.input) || !Number.isFinite(pricing.cache_read)) {
        priced = false;
      } else {
        savings += reads * Math.max(0, pricing.input - pricing.cache_read) / 1_000_000;
      }
    }
    if (group.totals && tokensOf(group.totals) !== subtotal) mismatch();
    modelTotal += subtotal;
  }
  if (calendarTotal !== modelTotal) mismatch();

  const hours = [];
  if (hourly?.length) {
    if (!Array.isArray(hourly) || hourly.length !== 24) mismatch();
    let hourTotal = 0;
    for (const [hour, tokens] of hourly.entries()) {
      if (!Number.isSafeInteger(tokens) || tokens < 0) mismatch();
      hourTotal += tokens;
      hours.push({ hour, tokens, conversations: null });
    }
    if (hourTotal !== calendarTotal) mismatch();
  }

  const summary = summarizeWrappedYear({
    year, availableYears: [year], tzOffsetMinutes,
    usageRows, modelRows, hourly: hours, costOf: row => hasCost(row) ? Number(row.total_cost_usd) : 0,
  });
  // Prefer the unrounded daily ledger. Older accounts may only report the
  // cost on models. Never fill missing cloud prices with local estimates.
  if (!daily.every(hasCost)) {
    summary.totals.estimated_cost_usd = modelRows.every(({ row }) => hasCost(row))
      ? Number(modelRows.reduce((sum, { row }) => sum + Number(row.total_cost_usd), 0).toFixed(2))
      : null;
  }
  summary.totals.cache_saved_usd = priced && cached > 0 && cached === summary.totals.cached_input_tokens
    ? Number(savings.toFixed(2)) : null;

  // Device reports describe contributors, not additive token buckets. The
  // account ledger has already deduplicated shared sources and machine aliases.
  return {
    ...summary,
    scope: "account", from, to, range: { from, to },
    devices: devices.filter(device => device.total_tokens > 0)
      .map(device => ({ platform: device.platform, tokens: Number(device.total_tokens) })),
    account_sources: account_sources.filter(item => item.total_tokens > 0)
      .map(item => ({ source: item.source, tokens: Number(item.total_tokens) })),
  };
}

module.exports = { aggregateAccountWrapped };
