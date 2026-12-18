"use strict";

const {
  annualThresholds, nightStart, nightEnd, formatCompact, safeInt, summarizeWrappedYear,
} = require("./wrapped-core");

const isFiniteNumber = Number.isFinite;

/**
 * Wrapped aggregator — turns a list of queue.jsonl rows into a year-end
 * summary suitable for the `tracker wrapped` CLI command and the
 * /wrapped dashboard page.
 *
 * Input rows: { source, model, hour_start, input_tokens, cached_input_tokens,
 *               cache_creation_input_tokens, output_tokens,
 *               reasoning_output_tokens, total_tokens, conversation_count, ... }
 *
 * Output is a plain object (JSON-serializable) — no UI or stringification
 * concerns leak in here so the same aggregator powers the CLI and the
 * React Wrapped page.
 */

// Lazy require to avoid loading the full local-api module (and its pricing
// tables) until rows are actually aggregated. local-api.js itself requires
// this module lazily inside a handler, so there is no top-level cycle either
// way — but keeping this lazy preserves wrapped-aggregator as a light import.
function normalizeQueueRow(row) {
  return require("./local-api").normalizeQueueRow(row);
}

function getPricingModule() {
  return require("./pricing");
}

function shiftedDateParts(hourStart, tzOffsetMinutes) {
  if (typeof hourStart !== "string" || hourStart.length < 13) return null;
  if (!tzOffsetMinutes) {
    const day = hourStart.slice(0, 10);
    const year = Number(day.slice(0, 4));
    const month = Number(day.slice(5, 7));
    const m = /T(\d{2}):/.exec(hourStart);
    const hour = m ? Number(m[1]) : null;
    if (!Number.isInteger(year) || !Number.isInteger(month) || hour == null) return null;
    const dt = new Date(day + "T00:00:00Z");
    const weekday = Number.isNaN(dt.getTime()) ? null : dt.getUTCDay();
    return { year, month, day, hour, weekday };
  }
  const ms = Date.parse(hourStart);
  if (!Number.isFinite(ms)) return null;
  const shifted = new Date(ms + tzOffsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const mo = String(month).padStart(2, "0");
  return {
    year,
    month,
    day: `${year}-${mo}-${d}`,
    hour: shifted.getUTCHours(),
    weekday: shifted.getUTCDay(),
  };
}

function estimateCacheSavedUsd(row, pricingMod) {
  const cached = safeInt(row.cached_input_tokens);
  if (cached <= 0) return 0;
  try {
    const p = pricingMod.getRowPricing(row);
    if (!p) return 0;
    const inputRate = isFiniteNumber(p.input) ? p.input : 0;
    const cacheReadRate = isFiniteNumber(p.cache_read) ? p.cache_read : 0;
    const diff = inputRate - cacheReadRate;
    if (diff <= 0) return 0;
    return (cached * diff) / 1_000_000;
  } catch {
    return 0;
  }
}

function groupWrappedYears(rows, opts) {
  const tzOffsetMinutes = isFiniteNumber(opts.tzOffsetMinutes)
    ? Math.max(-720, Math.min(840, Math.trunc(opts.tzOffsetMinutes)))
    : 0;

  // queue.jsonl is append-only: each sync re-emits the cumulative totals for
  // every touched (source, model, hour_start). Keep only the latest entry
  // per tuple — same dedup rule that local-api.js readQueueData enforces for
  // the dashboard.
  const dedup = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const key = `${row.source || ""}|${row.model || ""}|${row.hour_start || ""}`;
    dedup.set(key, normalizeQueueRow(row));
  }
  const byYear = new Map();
  for (const row of dedup.values()) {
    const parts = shiftedDateParts(row.hour_start, tzOffsetMinutes);
    if (!parts) continue;
    if (!byYear.has(parts.year)) byYear.set(parts.year, []);
    byYear.get(parts.year).push({ row, parts });
  }
  const availableYears = Array.from(byYear.keys()).sort((a, b) => b - a);
  return { byYear, availableYears, tzOffsetMinutes };
}

/**
 * Compute a year-end Wrapped summary from queue rows.
 *
 * @param {Array} rows — Array of queue.jsonl objects.
 * @param {Object} [opts]
 * @param {number} [opts.year] — Restrict to a single calendar year.
 *                               Defaults to the most-recent year present.
 * @param {number} [opts.tzOffsetMinutes] — Minutes east of UTC (e.g. 480 for UTC+8).
 *                                          Defaults to 0 (UTC) for deterministic CLI/API output.
 * @returns {Object} Wrapped summary.
 */
function aggregateWrapped(rows, opts = {}) {
  const grouped = groupWrappedYears(rows, opts);
  const year = isFiniteNumber(opts.year)
    ? Math.floor(opts.year)
    : grouped.availableYears[0] ?? new Date().getUTCFullYear();
  return aggregateWrappedYear(grouped, year);
}

// Process the queue once across years and reuse the film's exact classification.
// Achievement listings need neither per-row prices nor chart/ranking payloads.
function aggregateWrappedPersonas(rows, opts = {}) {
  const grouped = groupWrappedYears(rows, opts);
  return grouped.availableYears.map((year) => aggregateWrappedYear(grouped, year, { personaOnly: true }));
}

function aggregateWrappedYear({ byYear, availableYears, tzOffsetMinutes }, year, { personaOnly = false } = {}) {
  const filtered = byYear.get(year) || [];
  const pricingMod = personaOnly || !filtered.length ? null : getPricingModule();
  return summarizeWrappedYear({
    year, availableYears, tzOffsetMinutes, personaOnly, usageRows: filtered,
    costOf(row) {
      try {
        return safeInt(pricingMod?.computeRowCost(row));
      } catch {
        return 0;
      }
    },
    savingsOf: (row, cost) => cost > 0 ? estimateCacheSavedUsd(row, pricingMod) : 0,
  });
}

module.exports = { aggregateWrapped, aggregateWrappedPersonas, annualThresholds, nightStart, nightEnd, formatCompact };
