import {
  fetchAccountDevices,
  fetchCloudUsageDaily,
  fetchCloudUsageModelBreakdown,
  fetchCloudUsageWrapped,
  getCommunityModels,
  getLeaderboard,
} from "./api";
import { resolveAuthAccessToken } from "./auth-token";
import { SUPPORTED_TOOL_SOURCES } from "./leaderboard-columns";
import { isMockEnabled } from "./mock-mode";

const tools = new Set(SUPPORTED_TOOL_SOURCES);

function validRange(report) {
  const day = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  return day(report?.from) && day(report?.to) && report.from <= report.to;
}

function sameRange(a, b) {
  return a.from === b?.from && a.to === b?.to;
}

function mismatch() {
  throw Object.assign(new Error("Inconsistent annual account reports"), { code: "aggregate_mismatch" });
}

async function accountYear(year, tzOffsetMinutes, accessToken) {
  const from = year + "-01-01";
  const to = year + "-12-31";
  let report;
  try {
    report = await fetchCloudUsageWrapped({ year, tzOffsetMinutes, accessToken });
  } catch (error) {
    // Older deployments expose only separate account reports. A denial,
    // expired session or outage must never switch the film to local usage.
    if (![404, 405, 501].includes(error.status)) throw error;
    const options = { from, to, tzOffsetMinutes, accessToken };
    const [days, breakdown, devices] = await Promise.all([
      fetchCloudUsageDaily(options),
      fetchCloudUsageModelBreakdown(options),
      fetchAccountDevices(options).catch(err => {
        if ([401, 402, 403, 409].includes(err.status)) throw err;
        return null;
      }),
    ]);
    if (!validRange(days) || !sameRange(days, breakdown)) mismatch();
    report = {
      year, from: days.from, to: days.to, daily: days.data, sources: breakdown.sources,
      hourly: null, ...(sameRange(days, devices) && {
        devices: devices.devices, account_sources: devices.account_sources,
      }),
    };
  }
  // Membership may shorten the readable window. Keep the actual bounds.
  if (!validRange(report) || report.from < from || report.to > to || report.year !== year ||
      !Array.isArray(report.daily) || !Array.isArray(report.sources)) mismatch();
  return {
    year, from: report.from, to: report.to, daily: report.daily, sources: report.sources,
    hourly: report.hourly ?? null,
    devices: Array.isArray(report.devices) ? report.devices.filter(Boolean)
      .map(({ platform, total_tokens }) => ({ platform, total_tokens })) : [],
    account_sources: Array.isArray(report.account_sources) ? report.account_sources.filter(Boolean)
      .map(({ source, total_tokens }) => ({ source, total_tokens })) : [],
  };
}

function positive(value) {
  return (typeof value === "number" || typeof value === "string") &&
    Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function topTools(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter(r => tools.has(r?.source) && positive(r.tokens) && positive(r.users))
    .map(r => ({ source: r.source, tokens: Number(r.tokens), users: Number(r.users) }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 3);
}

// Only the cumulative leaderboard has a corresponding community tool
// snapshot. Its dates and scores are independent of the selected film year.
async function communitySnapshot(userId) {
  const board = await getLeaderboard({
    period: "total", includeTools: true, limit: 5, offset: 0, userId,
  }).catch(() => null);
  const ranked = validRange(board) && (!board.period || board.period === "total") &&
    positive(board.total_entries) && Array.isArray(board.entries);
  let popular = ranked ? topTools(board.tools) : [];
  let range = ranked ? board : null;
  if (!popular.length) {
    const stats = await getCommunityModels().catch(() => null);
    if (stats?.period === "total" && validRange(stats) && (!range || sameRange(range, stats)) &&
        Array.isArray(stats.providers)) {
      popular = topTools(stats.providers.map(r => ({
        source: r?.name, tokens: r?.tokens, users: r?.developers,
      })));
      if (popular.length) range = stats;
    }
  }
  if (!range) return null;

  const total = ranked ? Number(board.total_entries) : null;
  const validRow = row => positive(row?.rank) && Number(row.rank) <= total && positive(row.total_tokens) &&
    row.is_public !== false && row.is_public !== 0 && (!row.period || row.period === "total") &&
    (!row.from_day || row.from_day === range.from) && (!row.to_day || row.to_day === range.to);
  const entries = ranked ? board.entries.filter(validRow) : [];
  // Public leaderboard rows can be redacted. Neither is_me nor a similar
  // token count is evidence of identity, including for unlisted accounts.
  const me = ranked && userId && [board.me, ...entries].find(row =>
    validRow(row) && !row.is_anonymous && row.user_id === userId);
  return {
    period: "total", from: range.from, to: range.to, total_entries: total,
    rank: me ? Number(me.rank) : null, my_tokens: me ? Number(me.total_tokens) : null,
    peers: entries.filter(row => !userId || row.user_id !== userId).slice(0, 3)
      .map(row => ({ rank: Number(row.rank), total_tokens: Number(row.total_tokens) })),
    tools: popular,
  };
}

export async function fetchWrappedCloud({ auth, year, tzOffsetMinutes, includeCommunity = true }) {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) mismatch();
  const userId = auth?.userId || auth?.user?.id;
  // Resolve once, within the account client's instance checks, so a fallback
  // cannot combine reports from separate sessions during a sign-in change.
  let session;
  const report = await accountYear(year, tzOffsetMinutes, () => (session ??= resolveAuthAccessToken(auth)));
  const community = includeCommunity && !isMockEnabled()
    ? await communitySnapshot(userId).catch(() => null)
    : null;
  return { ...report, community };
}
