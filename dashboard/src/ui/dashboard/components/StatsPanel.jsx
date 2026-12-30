import React from "react";
import { copy } from "../../../lib/copy";
import { formatCompactNumber } from "../../../lib/format";
import { useTokenFormat } from "../../../hooks/useTokenFormat.js";
import { Card, Badge } from "../../components";

// Two columns until xl, then four. Only cells with a left neighbour get a rule.
const STAT_RULE = "border-l border-oai-gray-200 pl-3 xl:pl-2 2xl:pl-3 dark:border-oai-gray-800";
const STAT_DIVIDERS = [
  "pr-1",
  `pr-1 ${STAT_RULE}`,
  "pr-1 xl:border-l xl:border-oai-gray-200 xl:pl-2 2xl:pl-3 xl:dark:border-oai-gray-800",
  STAT_RULE,
];

function normalizeBadgePart(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function toTitleWords(value) {
  const normalized = normalizeBadgePart(value);
  if (!normalized) return "";
  return normalized
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((token) => token.slice(0, 1).toUpperCase() + token.slice(1).toLowerCase())
    .join(" ");
}

function buildSubscriptionItems(subscriptions) {
  if (!Array.isArray(subscriptions)) return [];
  const deduped = new Map();
  for (const entry of subscriptions) {
    if (!entry || typeof entry !== "object") continue;
    const toolRaw = normalizeBadgePart(entry.tool);
    const planRaw = normalizeBadgePart(entry.planType) || normalizeBadgePart(entry.plan_type);
    if (!toolRaw || !planRaw) continue;
    const tool = toTitleWords(toolRaw) || toolRaw;
    const plan = toTitleWords(planRaw) || planRaw;
    deduped.set(`${toolRaw.toLowerCase()}::${planRaw.toLowerCase()}`, { tool, plan });
  }
  return Array.from(deduped.values());
}

export function StatsPanel({
  startDate,
  streakDays,
  subscriptions = [],
  periodConversations,
  rolling,
  topModels = [],
  className = "",
}) {
  const { formatTokensTooltip } = useTokenFormat();
  const placeholder = copy("shared.placeholder.short");
  const percentSymbol = copy("shared.unit.percent");

  const startDateValue = startDate ?? copy("identity_card.rank_placeholder");
  const streakDaysNum = Number.isFinite(Number(streakDays)) ? Number(streakDays) : 0;
  const streakValue = streakDaysNum
    ? copy("identity_card.streak_value", { days: streakDaysNum })
    : copy("identity_card.rank_placeholder");
  const subscriptionItems = buildSubscriptionItems(subscriptions);

  const compactConfig = {
    thousandSuffix: copy("shared.unit.thousand_abbrev"),
    millionSuffix: copy("shared.unit.million_abbrev"),
    billionSuffix: copy("shared.unit.billion_abbrev"),
    trillionSuffix: copy("shared.unit.trillion_abbrev"),
  };
  const formatCountValue = (value) => {
    if (value == null) return placeholder;
    const formatted = formatCompactNumber(value, compactConfig);
    return formatted === "-" ? placeholder : formatted;
  };
  const last7d = rolling?.last_7d?.totals?.billable_total_tokens;
  const last30d = rolling?.last_30d?.totals?.billable_total_tokens;
  const dailyAverage = rolling?.last_30d?.avg_per_active_day;
  const stats = [
    { label: copy("stats.period.last_7d"), value: last7d, title: formatTokensTooltip(last7d) },
    { label: copy("stats.period.last_30d"), value: last30d, title: formatTokensTooltip(last30d) },
    { label: copy("stats.period.avg"), value: dailyAverage, title: formatTokensTooltip(dailyAverage) },
    { label: copy("stats.period.convs"), value: periodConversations },
  ];

  const displayModels = topModels.slice(0, 3);

  return (
    <Card className={`h-full ${className}`}>
        {/* Rolling Stats: hairlines separate the figures, no box inside a box. */}
        <div className="grid grid-cols-2 gap-y-3 lg:grid-cols-2 xl:grid-cols-4">
          {stats.map((stat, index) => (
            <div
              key={stat.label}
              className={`min-w-0 ${STAT_DIVIDERS[index]}`}
            >
              <div className="truncate text-[11px] text-oai-gray-500 dark:text-oai-gray-400">{stat.label}</div>
              <div
                title={stat.title}
                className="mt-0.5 truncate text-base font-semibold xl:text-sm 2xl:text-base text-oai-black dark:text-oai-white tabular-nums"
              >
                {formatCountValue(stat.value)}
              </div>
            </div>
          ))}
        </div>

        {/* Top Models */}
        {displayModels.length > 0 && (
          <div className="mt-4 space-y-3 border-t border-oai-gray-100 pt-4 dark:border-oai-gray-800">
            {displayModels.map((row) => {
              const name = row?.name ? String(row.name) : placeholder;
              const percent = row?.percent ? String(row.percent) : "";
              const share = Math.min(100, Math.max(0, Number(percent) || 0));

              return (
                <div key={row.id || name}>
                  <div className="flex items-baseline justify-between gap-3 text-sm">
                    <span className="min-w-0 truncate text-oai-gray-700 dark:text-oai-gray-300" title={name}>
                      {name}
                    </span>
                    <span className="shrink-0 font-semibold text-oai-black dark:text-oai-white tabular-nums">
                      {percent}{percentSymbol}
                    </span>
                  </div>
                  <div aria-hidden="true" className="mt-1.5 h-1 overflow-hidden rounded-full bg-oai-gray-100 dark:bg-oai-gray-800">
                    <div className="h-full rounded-full bg-oai-brand" style={{ width: `${share}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Subscriptions */}
        {subscriptionItems.length > 0 && (
          <div className="mt-3 pt-3 border-t border-oai-gray-100 dark:border-oai-gray-800 flex flex-wrap gap-1.5">
            {subscriptionItems.map((entry, index) => (
              <Badge
                key={`${entry.tool}:${entry.plan}:${index}`}
                variant="secondary"
                size="sm"
              >
                {entry.tool} {entry.plan}
              </Badge>
            ))}
          </div>
        )}

        {/* Footer */}
        <div className="mt-4 pt-3 border-t border-oai-gray-100 dark:border-oai-gray-800 flex items-center justify-between text-xs text-oai-gray-500 dark:text-oai-gray-400">
          <div className="flex items-center gap-1.5">
            <span>{copy("identity_card.rank_label")}</span>
            <span className="text-oai-gray-500 dark:text-oai-gray-300 tabular-nums">{startDateValue}</span>
          </div>
          <div className="flex items-center gap-1">
            <span>{copy("identity_card.streak_label")}</span>
            <span className="text-oai-gray-500 dark:text-oai-gray-300 tabular-nums">{streakValue}</span>
          </div>
        </div>
      </Card>
  );
}
