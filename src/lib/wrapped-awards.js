"use strict";

const { aggregateWrappedPersonas, annualThresholds: limits, nightStart, nightEnd } = require("./wrapped-aggregator");
const catalog = require("./wrapped/catalog.json");
const emblems = require("./wrapped/emblems.json");

const { awardStrings } = require("./wrapped/award-copy");

const requirements = {
  token_titan: { volume: limits.totalTokens },
  night_architect: { share: limits.nightShare, start: nightStart, end: nightEnd },
  polyglot_conductor: { tools: limits.sources },
  relentless_builder: { days: limits.streakDays },
  deep_thinker: { share: limits.reasoningShare },
  cache_whisperer: { share: limits.cacheHitRatio },
  weekend_alchemist: { share: limits.weekendShare },
  frontier_explorer: { days: limits.activeDays, models: limits.models },
  flow_crafter: {},
};

function listAnnualCatalog() {
  return Object.entries(catalog).map(([id, entry]) => {
    const rules = awardStrings("rule." + id, requirements[id]);
    return {
      id, ...entry, emblem: emblems[id], titles: awardStrings("title." + id), rules,
      rule_zh: rules["zh-CN"], rule_en: rules.en,
    };
  });
}

function listAnnualAwards(rows, { tzOffsetMinutes = 0 } = {}) {
  return aggregateWrappedPersonas(rows, { tzOffsetMinutes })
    .filter(({ tokens }) => tokens > 0)
    .map(({ year, persona, tokens, active_days, conversations }) => ({
      year,
      id: `wrapped:${year}`,
      persona,
      tokens,
      active_days,
      conversations,
    }));
}

module.exports = { listAnnualAwards, listAnnualCatalog };
