import { afterEach, describe, expect, it } from "vitest";
import { DISPLAY_TIMEZONE_KEY, FIXED_PREFIX, formatDisplayInstant, formatUtcOffset, getDisplayTimeZoneContext, getOffsetRegionExamples, normalizeTimeZonePreference, getDisplayTimeZonePreference, setDisplayTimeZonePreference, getBrowserTimeZone, getBrowserTimeZoneOffsetMinutes, getSystemTimeZone, getLocalDayKey, getTimeZoneCacheKey, shiftDayKey, zonedDayStartMs, displayDayKey, displayWallTime, parseDisplayWallTime } from "./timezone";
import { getRangeForPeriod } from "./date-range";
import { getHeatmapRangeLocal, buildActivityHeatmap } from "./activity-heatmap";
import { sessionDayKey, overlapsSessionDates } from "./sessions-insights";
afterEach(()=>localStorage.removeItem(DISPLAY_TIMEZONE_KEY));
describe("display timezone preference",()=>{
  it("defaults to system, validates and persists IANA zones",()=>{
    expect(getBrowserTimeZone()).toBe(getSystemTimeZone());
    expect(setDisplayTimeZonePreference("Asia/Kolkata")).toBe(true);
    expect(getDisplayTimeZonePreference()).toMatch(/^Asia\/(Kolkata|Calcutta)$/);
    expect(getBrowserTimeZoneOffsetMinutes(new Date("2026-12-26T00:00:00Z"))).toBe(330);
    expect(setDisplayTimeZonePreference("invalid/zone")).toBe(false);
    expect(getBrowserTimeZoneOffsetMinutes(new Date("2026-12-26T00:00:00Z"))).toBe(330);
    expect(setDisplayTimeZonePreference("system")).toBe(true);
    expect(getBrowserTimeZone()).toBe(getSystemTimeZone());
  });
  it("honors historical DST and short/long local days",()=>{
    setDisplayTimeZonePreference("America/New_York");
    expect(getBrowserTimeZoneOffsetMinutes(new Date("2026-01-01T00:00:00Z"))).toBe(-300);
    expect(getBrowserTimeZoneOffsetMinutes(new Date("2026-07-01T00:00:00Z"))).toBe(-240);
    const day="2026-03-08";
    expect(zonedDayStartMs(shiftDayKey(day,1))-zonedDayStartMs(day)).toBe(23*3600000);
    expect(zonedDayStartMs("2026-11-02")-zonedDayStartMs("2026-11-01")).toBe(25*3600000);
  });
  it("subscription wall times reject DST gaps and preserve stored fold instants",()=>{
    const zone="America/New_York";
    expect(parseDisplayWallTime("2026-03-08T02:30",zone)).toBeNaN();
    const earlier=Date.parse("2026-11-01T05:30:00Z"),later=Date.parse("2026-11-01T06:30:00Z");
    expect(displayWallTime(new Date(earlier),zone)).toBe("2026-11-01T01:30");
    expect(displayWallTime(new Date(later),zone)).toBe("2026-11-01T01:30");
    expect(parseDisplayWallTime("2026-11-01T01:30",zone)).toBe(earlier);
    expect(parseDisplayWallTime("2026-11-01T01:30",zone,later)).toBe(later);
  });
  it("uses chosen dates for dashboard period and session grouping without altering timestamps",()=>{
    setDisplayTimeZonePreference("Asia/Singapore");
    const date=new Date("2026-12-25T20:00:00Z");
    expect(displayDayKey(date)).toBe("2026-12-26");
    expect(getRangeForPeriod("day", { timeZone: getBrowserTimeZone()!, now: date })).toEqual({from:"2026-12-26",to:"2026-12-26"});
    expect(getHeatmapRangeLocal({timeZone:"Asia/Singapore",now:date,weeks:1}).to).toBe("2026-12-26");
    expect(buildActivityHeatmap({weeks:1,to:"2026-12-26",dailyRows:[]}).to).toBe("2026-12-26");
    expect(sessionDayKey({ended_at:date.toISOString()})).toBe("2026-12-26");
    expect(overlapsSessionDates({started_at:date.toISOString(),ended_at:date.toISOString()},"2026-12-26","2026-12-26")).toBe(true);
    expect(overlapsSessionDates({started_at:date.toISOString(),ended_at:date.toISOString()},"2026-12-25","2026-12-25")).toBe(false);
    expect(date.toISOString()).toBe("2026-12-25T20:00:00.000Z");
  });
});

it("changing zone changes only day attribution, not lifetime token counts", () => {
  const rows=[{time:"2026-12-25T15:30:00Z",tokens:11},{time:"2026-12-25T16:00:00Z",tokens:20},{time:"2026-12-26T01:00:00Z",tokens:3}];
  const aggregate=(zone: string)=>rows.reduce<Record<string,number>>((map,row)=>{
    const key=getLocalDayKey({date:new Date(row.time),timeZone:zone});
    map[key]=(map[key]||0)+row.tokens;return map;
  },{});
  expect(aggregate("UTC")).toEqual({"2026-12-25":31,"2026-12-26":3});
  expect(aggregate("Asia/Singapore")).toEqual({"2026-12-25":11,"2026-12-26":23});
  expect(Object.values(aggregate("UTC")).reduce((a,b)=>a+b,0)).toBe(Object.values(aggregate("Asia/Singapore")).reduce((a,b)=>a+b,0));
});

describe("fixed UTC offset and automatic DST", () => {
  it("normalizes strict fixed offsets and rejects invalid or out-of-range values", () => {
    expect(normalizeTimeZonePreference("fixed:120")).toBe("fixed:120");
    expect(normalizeTimeZonePreference("fixed:-300")).toBe("fixed:-300");
    expect(normalizeTimeZonePreference("fixed:345")).toBe("fixed:345");
    expect(setDisplayTimeZonePreference("fixed:525")).toBe(true);
    expect(getDisplayTimeZonePreference()).toBe("fixed:525");
    expect(formatUtcOffset(345)).toBe("UTC+5:45")
    expect(formatUtcOffset(525)).toBe("UTC+8:45");
    expect(formatUtcOffset(120)).toBe("UTC+2");
    expect(formatUtcOffset(-300)).toBe("UTC-5");
    expect(formatUtcOffset(0)).toBe("UTC");
    for (const bad of ["fixed:121", "fixed:-721", "fixed:841", "fixed:abc", "fixed:"]) {
      expect(normalizeTimeZonePreference(bad)).toBe("system");
    }
    expect(setDisplayTimeZonePreference("fixed:121")).toBe(false);
    expect(getDisplayTimeZonePreference()).toBe("fixed:525");
  });

  it("preserves legacy system and IANA settings, and treats fixed offsets as constant across DST", () => {
    expect(normalizeTimeZonePreference("system")).toBe("system");
    expect(normalizeTimeZonePreference("Asia/Shanghai")).toBe("Asia/Shanghai");
    setDisplayTimeZonePreference("Europe/Athens");
    const winter = new Date("2026-01-15T10:00:00Z");
    const summer = new Date("2026-07-15T10:00:00Z");
    expect(getBrowserTimeZoneOffsetMinutes(winter)).toBe(120);
    expect(getBrowserTimeZoneOffsetMinutes(summer)).toBe(180);
    expect(getDisplayTimeZoneContext(summer).mode).toBe("iana");
    setDisplayTimeZonePreference("fixed:120");
    expect(getBrowserTimeZone()).toBeNull();
    expect(getDisplayTimeZoneContext(winter).mode).toBe("fixed");
    expect(getBrowserTimeZoneOffsetMinutes(winter)).toBe(120);
    expect(getBrowserTimeZoneOffsetMinutes(summer)).toBe(120);
    expect(displayDayKey(new Date("2026-06-30T22:30:00Z"))).toBe("2026-07-01");
    expect(zonedDayStartMs("2026-07-01")).toBe(Date.parse("2026-06-30T22:00:00Z"));
    expect(getTimeZoneCacheKey()).toBe("offset:120");
    expect(displayWallTime(new Date("2026-07-01T00:30:00Z"))).toBe("2026-07-01T02:30");
    expect(parseDisplayWallTime("2026-07-01T02:30")).toBe(Date.parse("2026-07-01T00:30:00Z"));
  });

  it("handles half-hour, 45-minute, southern hemisphere and extreme offsets", () => {
    const cases = [
      ["fixed:330", 330, new Date("2026-06-30T20:00:00Z"), "2026-07-01T01:30"],
      ["fixed:345", 345, new Date("2026-06-30T19:45:00Z"), "2026-07-01T01:30"],
      ["fixed:525", 525, new Date("2026-06-30T15:15:00Z"), "2026-07-01T00:00"],
      ["fixed:-720", -720, new Date("2026-07-01T12:00:00Z"), "2026-07-01T00:00"],
      ["fixed:840", 840, new Date("2026-06-30T10:00:00Z"), "2026-07-01T00:00"],
    ] as const;
    for (const [pref, minutes, instant, wall] of cases) {
      setDisplayTimeZonePreference(pref);
      expect(getBrowserTimeZoneOffsetMinutes(instant)).toBe(minutes);
      expect(displayWallTime(instant)).toBe(wall);
      expect(zonedDayStartMs(wall.slice(0, 10))).toBe(instant.getTime() - (Number(wall.slice(11, 13)) * 60 + Number(wall.slice(14, 16))) * 60000);
    }
  });

  it("offers representative country/region examples without claiming whole multi-zone countries", () => {
    const summer = new Date("2026-07-15T10:00:00Z");
    const examples = getOffsetRegionExamples(120, summer, "en");
    expect(examples.examples.length).toBeGreaterThan(0);
    expect(examples.examples.length).toBeLessThanOrEqual(4);
    expect(examples.examples.every((item) => item.zone && item.country && item.label.includes(" · "))).toBe(true);
    expect(examples.examples.some((item) => ["Greece", "Germany", "France"].includes(item.country))).toBe(true);
    expect(getOffsetRegionExamples(999, summer, "en").examples).toEqual([]);
    const utc = getOffsetRegionExamples(0, new Date("2026-01-15T10:00:00Z"), "en");
    expect(utc.examples.some((item) => /UTC|Greenwich/i.test(item.label))).toBe(true);
    const china = getOffsetRegionExamples(480, summer, "en");
    expect(china.examples.some((item) => item.country === "China" && item.zone === "Asia/Shanghai")).toBe(true);
    expect(china.examples.some((item) => item.country === "Singapore")).toBe(true);
    const zh = getOffsetRegionExamples(480, summer, "zh");
    expect(zh.examples.some((item) => /中国|新加坡/.test(item.country))).toBe(true);
  });

  it("formats absolute instants for fixed offsets with the real offset label, never as UTC or system", () => {
    const instant = new Date("2026-07-15T10:00:00Z");
    setDisplayTimeZonePreference("fixed:120");
    expect(formatDisplayInstant(instant, { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("12:00 UTC+2");
    setDisplayTimeZonePreference("fixed:-210");
    expect(formatDisplayInstant(instant, { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("06:30 UTC-3:30");
    setDisplayTimeZonePreference("fixed:345");
    expect(formatDisplayInstant(instant, { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("15:45 UTC+5:45");
    setDisplayTimeZonePreference("Asia/Shanghai");
    expect(formatDisplayInstant(instant, { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("18:00");
    setDisplayTimeZonePreference("Europe/Athens");
    expect(formatDisplayInstant(instant, { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("13:00");
    expect(formatDisplayInstant(new Date("2026-01-15T10:00:00Z"), { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("12:00");
    setDisplayTimeZonePreference("fixed:120");
    expect(formatDisplayInstant(new Date("2026-01-15T10:00:00Z"), { hour: "2-digit", minute: "2-digit", hour12: false }, "en")).toBe("12:00 UTC+2");
  });
});
