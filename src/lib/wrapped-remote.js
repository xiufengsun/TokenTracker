"use strict";

const { aggregateAccountWrapped } = require("./wrapped-account");
const { dataBaseUrlFor } = require("./runtime-config");
const { functionUrlFor } = require("./function-url");

// The public cumulative board is a separate snapshot, not a ranking by
// calendar year. Never return profile fields, even to the CLI JSON caller.
async function publicBoard({ baseUrl, userId, fetchImpl = fetch }) {
  if (!userId) return null;
  const url = new URL(functionUrlFor(dataBaseUrlFor(baseUrl), "tokentracker-leaderboard"));
  url.search = new URLSearchParams({ period: "total", tools: "1", limit: "5", offset: "0", user_id: userId });
  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) return null;
  const board = await response.json();
  if ((board.period && board.period !== "total") || !Array.isArray(board.entries)) return null;
  const visible = row => row && row.rank > 0 && row.rank <= board.total_entries &&
    row.is_public !== false && row.is_public !== 0 && (!row.period || row.period === "total") &&
    (!row.from_day || row.from_day === board.from) && (!row.to_day || row.to_day === board.to);
  const me = [board.me, ...board.entries].find(row => visible(row) && !row.is_anonymous && row.user_id === userId);
  return {
    period: "total", from: board.from, to: board.to, total_entries: Number(board.total_entries),
    rank: me ? Number(me.rank) : null, my_tokens: me ? Number(me.total_tokens) : null,
    peers: board.entries.filter(row => visible(row) && row.user_id !== userId).slice(0, 3)
      .map(row => ({ rank: Number(row.rank), total_tokens: Number(row.total_tokens) })),
    tools: (board.tools || []).filter(t => /^[a-z0-9_-]+$/.test(t.source) && t.tokens > 0 && t.users > 0)
      .map(t => ({ source: t.source, tokens: Number(t.tokens), users: Number(t.users) }))
      .sort((a, b) => b.tokens - a.tokens).slice(0, 3),
  };
}

async function readAccountYear({ year, tzOffsetMinutes, read, publicIdentity }) {
  const timezone = { tz_offset_minutes: String(tzOffsetMinutes) };
  let report;
  try {
    report = await read("wrapped", { year, ...timezone });
  } catch (error) {
    if (![404, 405, 501].includes(error.status)) throw error;
    const params = { from: year + "-01-01", to: year + "-12-31", ...timezone };
    const [days, breakdown, devices] = await Promise.all([
      read("daily", params), read("model-breakdown", params), read("devices", params).catch(err => {
        if ([404, 405, 501].includes(err.status)) return null;
        throw err;
      }),
    ]);
    if ([breakdown, devices].some(r => r && (r.from !== days.from || r.to !== days.to))) {
      throw new Error("Cloud report periods do not match.");
    }
    report = {
      year, from: days.from, to: days.to, daily: days.data, sources: breakdown.sources,
      devices: devices?.devices, account_sources: devices?.account_sources,
    };
  }
  if (report.year !== year || !report.from || !report.to || report.from > report.to ||
      report.from < year + "-01-01" || report.to > year + "-12-31") throw new Error("Invalid cloud report period.");
  const wrapped = aggregateAccountWrapped(report, { tzOffsetMinutes });
  wrapped.community = await publicBoard(publicIdentity).catch(() => null);
  return wrapped;
}

module.exports = { readAccountYear };
