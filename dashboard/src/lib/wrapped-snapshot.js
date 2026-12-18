import { parseWrappedSnapshot } from "../../../src/lib/wrapped-share-schema.mjs";

const DAY = 86_400_000;

// Never send a Dashboard response, generated HTML or the report's identity fields.
// Only the coarse tool/model labels shown on the flow chart travel with the counts.
export function createWrappedSnapshot(report, lang) {
  const { year, totals, community } = report;
  const first = Date.UTC(year, 0, 1);
  const daily = Array((Date.UTC(year + 1, 0, 1) - first) / DAY).fill(0);
  for (const { day, tokens } of report.daily) {
    const index = (Date.parse(day) - first) / DAY;
    if (Number.isInteger(index) && index >= 0 && index < daily.length) daily[index] = tokens;
  }
  const flows = report.flows.map(({ source, model, tokens }) => {
    const tool = source?.split("@")[0];
    return {
      source: tool && /^[a-z0-9][\w-]{0,63}$/i.test(tool) ? tool : null,
      model: model && /^[a-z0-9][a-z0-9._:+-]{0,119}$/i.test(model) ? model : null,
      tokens,
    };
  });
  const snapshot = parseWrappedSnapshot({
    v: 1, year, lang, badge: report.persona.id,
    totals: {
      tokens: totals.tokens, conversations: totals.conversations,
      sources: totals.sources, models: totals.models, output_tokens: totals.output_tokens,
      reasoning_output_tokens: totals.reasoning_output_tokens, cache_hit_ratio: totals.cache_hit_ratio,
    },
    daily, hourly: report.hourly?.map(hour => hour.tokens) || [], flows,
    ...(community?.tools?.length ? { community: {
      to: community.to,
      tools: community.tools.slice(0, 3).map(({ source, tokens, users }) => ({ source, tokens, users })),
    } } : {}),
  });
  if (!snapshot) throw new Error("Invalid annual summary");
  return snapshot;
}

// Rebuild the calendar from the published daily totals, using UTC solely for
// date arithmetic. Never shift an author's day into the visitor's timezone.
export function restoreWrappedSnapshot(value, annualCatalog) {
  const snapshot = parseWrappedSnapshot(value);
  if (!snapshot) throw new Error("Invalid annual summary");
  const { year, daily, hourly, totals, flows, community, badge, lang } = snapshot;
  const design = annualCatalog.find(item => item.id === badge);
  if (!design) throw new Error("Unknown annual badge");
  const monthly = Array.from({ length: 12 }, () => ({ tokens: 0 }));
  const weekday = Array.from({ length: 7 }, () => ({ tokens: 0 }));
  const entries = [];
  let streak = 0;
  let longest = { days: 0, from: null, to: null };
  daily.forEach((tokens, i) => {
    if (!tokens) { streak = 0; return; }
    const date = new Date(Date.UTC(year, 0, i + 1));
    const day = date.toISOString().slice(0, 10);
    monthly[date.getUTCMonth()].tokens += tokens;
    weekday[date.getUTCDay()].tokens += tokens;
    entries.push({ day, tokens });
    streak++;
    if (streak > longest.days) {
      longest = { days: streak, from: entries[entries.length - streak].day, to: day };
    }
  });
  return { lang, report: {
    scope: "shared", year, totals: { ...totals, active_days: entries.length },
    daily: entries, monthly, weekday, flows, longest_streak: longest,
    hourly: hourly.map(tokens => ({ tokens })),
    peak_hour: hourly.length ? { hour: hourly.indexOf(Math.max(...hourly)) } : null,
    persona: { ...design, reasons: design.rules },
    community,
  } };
}
