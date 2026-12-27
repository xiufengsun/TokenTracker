// A local display preference. Never use it to rewrite stored UTC logs.
export const DISPLAY_TIMEZONE_KEY = "tokentracker.display_timezone";
export const SYSTEM_TIMEZONE = "system";
export const FIXED_PREFIX = "fixed:";
export const MIN_OFFSET_MINUTES = -720; // UTC-12
export const MAX_OFFSET_MINUTES = 840;  // UTC+14
export const OFFSET_STEP_MINUTES = 15;
export const DISPLAY_TIMEZONE_CHANGED = "tt:display-timezone-changed";

export function normalizeFixedOffsetMinutes(raw: string | null | undefined): number | null {
  if (typeof raw !== "string" || !raw.startsWith(FIXED_PREFIX)) return null;
  const digits = raw.slice(FIXED_PREFIX.length);
  if (!/^-?\d{1,4}$/.test(digits)) return null;
  const minutes = Number(digits);
  if (!Number.isInteger(minutes) || minutes < MIN_OFFSET_MINUTES || minutes > MAX_OFFSET_MINUTES ||
      minutes % OFFSET_STEP_MINUTES !== 0) return null;
  return minutes;
}

export function formatFixedPreference(offsetMinutes: number): string {
  return `${FIXED_PREFIX}${Math.trunc(offsetMinutes)}`;
}

export function formatUtcOffset(offsetMinutes: any): string {
  if (!Number.isFinite(offsetMinutes) || offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60));
  const mm = String(abs % 60).padStart(2, "0");
  return mm === "00" ? `UTC${sign}${hh}` : `UTC${sign}${hh}:${mm}`;
}

// Curated representative countries/regions for a fixed UTC offset on the given
// instant. Country names come from Intl.DisplayNames and the specific regional
// time-zone name from Intl/CLDR, so multi-zone countries (US, Canada,
// Australia) are shown per region, never as one country-wide offset.
const REGION_CATALOG: Array<{ zone: string; region: string | null }> = [
  { zone: "UTC", region: null },
  { zone: "Europe/London", region: "GB" },
  { zone: "Atlantic/Reykjavik", region: "IS" },
  { zone: "America/New_York", region: "US" },
  { zone: "America/Chicago", region: "US" },
  { zone: "America/Denver", region: "US" },
  { zone: "America/Los_Angeles", region: "US" },
  { zone: "America/Anchorage", region: "US" },
  { zone: "Pacific/Honolulu", region: "US" },
  { zone: "America/Toronto", region: "CA" },
  { zone: "America/Vancouver", region: "CA" },
  { zone: "America/Sao_Paulo", region: "BR" },
  { zone: "Europe/Paris", region: "FR" },
  { zone: "Europe/Berlin", region: "DE" },
  { zone: "Europe/Athens", region: "GR" },
  { zone: "Europe/Moscow", region: "RU" },
  { zone: "Asia/Dubai", region: "AE" },
  { zone: "Asia/Karachi", region: "PK" },
  { zone: "Asia/Kolkata", region: "IN" },
  { zone: "Asia/Kathmandu", region: "NP" },
  { zone: "Asia/Dhaka", region: "BD" },
  { zone: "Asia/Bangkok", region: "TH" },
  { zone: "Asia/Shanghai", region: "CN" },
  { zone: "Asia/Singapore", region: "SG" },
  { zone: "Asia/Tokyo", region: "JP" },
  { zone: "Asia/Seoul", region: "KR" },
  { zone: "Australia/Perth", region: "AU" },
  { zone: "Australia/Adelaide", region: "AU" },
  { zone: "Australia/Sydney", region: "AU" },
  { zone: "Australia/Lord_Howe", region: "AU" },
  { zone: "Pacific/Auckland", region: "NZ" },
  { zone: "Pacific/Chatham", region: "NZ" },
  { zone: "Pacific/Kiritimati", region: "KI" },
];

export type OffsetRegionExample = { country: string; area: string; zone: string; label: string };

export function getOffsetRegionExamples(offsetMinutes: number, date: Date = new Date(), locale?: string): { examples: OffsetRegionExample[]; additional: number } {
  if (!Number.isInteger(offsetMinutes) || offsetMinutes < MIN_OFFSET_MINUTES || offsetMinutes > MAX_OFFSET_MINUTES) {
    return { examples: [], additional: 0 };
  }
  let displayNames: Intl.DisplayNames | null = null;
  try {
    if (typeof Intl.DisplayNames === "function") displayNames = new Intl.DisplayNames(locale, { type: "region" });
  } catch { /* older engine: fall back to region codes */ }
  const matching: Array<{ zone: string; region: string | null }> = [];
  for (const entry of REGION_CATALOG) {
    try {
      if (getZoneOffsetMinutes(date, entry.zone) === offsetMinutes) matching.push(entry);
    } catch { /* zone unavailable in this ICU build */ }
  }
  // Prefer country variety first (one region per country), then fill remaining
  // slots with additional regions of multi-zone countries.
  const ordered = [
    ...matching.filter((entry, index) => matching.findIndex((other) => other.region === entry.region) === index),
    ...matching.filter((entry, index) => matching.findIndex((other) => other.region === entry.region) !== index),
  ];
  const examples: OffsetRegionExample[] = [];
  for (const entry of ordered) {
    if (examples.length >= 4) break;
    let area = entry.zone;
    try {
      const parts = new Intl.DateTimeFormat(locale, { timeZone: entry.zone, timeZoneName: "long" }).formatToParts(date);
      area = parts.find((p) => p.type === "timeZoneName")?.value || entry.zone;
    } catch { /* keep zone id */ }
    let country = "";
    if (entry.region) {
      try { country = displayNames?.of(entry.region) || entry.region; } catch { country = entry.region; }
    }
    const label = country ? `${country} · ${area}` : area;
    if (examples.some((item) => item.label === label)) continue;
    examples.push({ country, area, zone: entry.zone, label });
  }
  return { examples, additional: Math.max(0, matching.length - examples.length) };
}

export function normalizeTimeZonePreference(value: string | null | undefined): string {
  const raw = (value ?? "").trim();
  if (!raw || raw === SYSTEM_TIMEZONE) return SYSTEM_TIMEZONE;
  if (raw.startsWith(FIXED_PREFIX)) {
    return normalizeFixedOffsetMinutes(raw) === null ? SYSTEM_TIMEZONE : raw;
  }
  try {
    return new Intl.DateTimeFormat("en", { timeZone: raw }).resolvedOptions().timeZone;
  } catch { return SYSTEM_TIMEZONE; }
}

export function getSystemTimeZone() {
  if (typeof Intl === "undefined" || !Intl.DateTimeFormat) return null;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz || null;
  } catch (_e) {
    return null;
  }
}

export function getDisplayTimeZonePreference(): string {
  try {
    const value = globalThis.window?.localStorage?.getItem(DISPLAY_TIMEZONE_KEY);
    if (value) return normalizeTimeZonePreference(value);
  } catch { /* invalid or unavailable local storage */ }
  return SYSTEM_TIMEZONE;
}

export function setDisplayTimeZonePreference(value: string): boolean {
  const raw = (value ?? "").trim();
  let normalized: string;
  if (!raw || raw === SYSTEM_TIMEZONE) normalized = SYSTEM_TIMEZONE;
  else if (raw.startsWith(FIXED_PREFIX)) {
    if (normalizeFixedOffsetMinutes(raw) === null) return false;
    normalized = raw;
  } else {
    try {
      normalized = new Intl.DateTimeFormat("en", { timeZone: raw }).resolvedOptions().timeZone;
    } catch { return false; }
  }
  try {
    if (!globalThis.window?.localStorage) return false;
    globalThis.window.localStorage.setItem(DISPLAY_TIMEZONE_KEY, normalized);
    globalThis.window.dispatchEvent(new Event(DISPLAY_TIMEZONE_CHANGED));
    return true;
  } catch { return false; }
}

// Fixed offsets have no IANA id: return null so callers never pass a fixed
// preference into Intl DateTimeFormat's timeZone option.
export function getBrowserTimeZone(): string | null {
  const preference = getDisplayTimeZonePreference();
  if (preference.startsWith(FIXED_PREFIX)) return null;
  return preference === SYSTEM_TIMEZONE ? getSystemTimeZone() : preference;
}

export function getDisplayTimeZoneContext(date: Date = new Date()) {
  const preference = getDisplayTimeZonePreference();
  const fixed = normalizeFixedOffsetMinutes(preference);
  if (fixed !== null) {
    return {
      mode: "fixed" as const,
      preference,
      timeZone: null as string | null,
      offsetMinutes: fixed,
      label: formatUtcOffset(fixed),
    };
  }
  const timeZone = preference === SYSTEM_TIMEZONE ? getSystemTimeZone() : preference;
  return {
    mode: (preference === SYSTEM_TIMEZONE ? "system" : "iana") as "system" | "iana",
    preference,
    timeZone,
    offsetMinutes: timeZone ? getZoneOffsetMinutes(date, timeZone) : null,
    label: formatUtcOffset(timeZone ? getZoneOffsetMinutes(date, timeZone) : 0),
  };
}

export function getSupportedDisplayTimeZones() {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
  const available = intl.supportedValuesOf?.("timeZone") || ["America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin", "Asia/Singapore", "Asia/Shanghai", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney"];
  const preference = getDisplayTimeZonePreference();
  return [...new Set(["UTC", getSystemTimeZone(), preference.startsWith(FIXED_PREFIX) ? null : preference, ...available]
    .filter((z): z is string => Boolean(z) && z !== SYSTEM_TIMEZONE))].sort();
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const dayStarts = new Map<string, number>();
function dayFormatter(timeZone: string) {
  let formatter = dateFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    if (dateFormatters.size >= 32) dateFormatters.delete(dateFormatters.keys().next().value!);
    dateFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function zonedClockParts(date: Date, timeZone: string | undefined, fixedOffsetMinutes?: number | null) {
  if (!timeZone && Number.isFinite(fixedOffsetMinutes)) {
    const shifted = new Date(date.getTime() + Number(fixedOffsetMinutes) * 60000);
    return {
      year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), second: shifted.getUTCSeconds(),
    };
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, Number(part.value)]));
}

export function getZoneOffsetMinutes(date: Date, timeZone: string, fixedOffsetMinutes?: number | null) {
  if (!timeZone && Number.isFinite(fixedOffsetMinutes)) return Number(fixedOffsetMinutes);
  const p = zonedClockParts(date, timeZone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

export function shiftDayKey(day: string, days: number) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Get the beginning of a local calendar day in epoch milliseconds. A fixed
// offset is constant; searching day keys handles DST gap/fold days for IANA.
export function zonedDayStartMs(day: string, timeZone?: string | null, fixedOffsetMinutes?: number | null) {
  const nominal = Date.parse(day + "T00:00:00Z");
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 10) !== day) return NaN;
  if ((timeZone === undefined || timeZone === null) && fixedOffsetMinutes === undefined) {
    const implicit = resolveImplicitZone(new Date(nominal));
    timeZone = implicit.timeZone;
    fixedOffsetMinutes = implicit.offsetMinutes;
  }
  const fixed = !timeZone && Number.isFinite(fixedOffsetMinutes) ? Number(fixedOffsetMinutes) : null;
  if (fixed !== null) return nominal - fixed * 60000;
  const zone = timeZone || "UTC";
  const cacheKey = `${zone}|${day}`;
  const cached = dayStarts.get(cacheKey);
  if (cached !== undefined) return cached;
  let lo = nominal - 36 * 3600000;
  let hi = nominal + 36 * 3600000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (getLocalDayKey({ date: new Date(mid), timeZone: zone }) < day) lo = mid + 1;
    else hi = mid;
  }
  if (dayStarts.size >= 512) dayStarts.delete(dayStarts.keys().next().value!);
  dayStarts.set(cacheKey, lo);
  return lo;
}

// Form fields are local wall-clock values. Convert using historical offsets;
// reject nonexistent DST-gap times, use the earlier instant for a repeated
// wall time unless a previously stored matching instant is supplied.
export function displayWallTime(date: Date, timeZone?: string | null, fixedOffsetMinutes?: number | null) {
  if (!Number.isFinite(date.getTime())) return "";
  if (fixedOffsetMinutes !== null) {
    ({ timeZone, offsetMinutes: fixedOffsetMinutes } = resolveImplicitZone(date, timeZone || undefined, fixedOffsetMinutes));
  }
  const p = zonedClockParts(date, timeZone || undefined, fixedOffsetMinutes);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

export function parseDisplayWallTime(value: string, timeZone?: string | null, previousMs?: number, fixedOffsetMinutes?: number | null) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return NaN;
  const nominal = Date.parse(value + ":00Z");
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0,16) !== value) return NaN;
  if (fixedOffsetMinutes !== null) {
    ({ timeZone, offsetMinutes: fixedOffsetMinutes } = resolveImplicitZone(new Date(nominal), timeZone || undefined, fixedOffsetMinutes));
  }
  if (Number.isFinite(previousMs) && displayWallTime(new Date(previousMs!), timeZone, fixedOffsetMinutes) === value) return previousMs!;
  if (!timeZone && Number.isFinite(fixedOffsetMinutes)) return nominal - Number(fixedOffsetMinutes) * 60000;
  const zone = timeZone || "UTC";
  const offsets = new Set([-36, -12, 0, 12, 36].map(h => getZoneOffsetMinutes(new Date(nominal + h * 3600000), zone)));
  const candidates = [...offsets].map(offset => nominal - offset * 60000)
    .filter(ms => displayWallTime(new Date(ms), zone) === value).sort((a,b) => a-b);
  return candidates[0] ?? NaN;
}

export function displayDayKey(date = new Date()) {
  const context = getDisplayTimeZoneContext(date);
  return getLocalDayKey({
    date,
    timeZone: context.timeZone || undefined,
    offsetMinutes: context.mode === "fixed" ? context.offsetMinutes : undefined,
  });
}

// Unified absolute-instant formatter for product display. Fixed offsets shift
// the instant to UTC wall time and label it with the real UTC offset (never
// mislabelling it as UTC); system/IANA use their historical DST rules.
export function formatDisplayInstant(date: Date | number | string, options: Intl.DateTimeFormatOptions = {}, locale?: string): string {
  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return "";
  const context = getDisplayTimeZoneContext(dt);
  if (context.mode === "fixed") {
    const shifted = new Date(dt.getTime() + context.offsetMinutes! * 60000);
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(shifted)
      + " " + formatUtcOffset(context.offsetMinutes);
  }
  return new Intl.DateTimeFormat(locale, {
    ...options,
    ...(context.timeZone ? { timeZone: context.timeZone } : {}),
  }).format(dt);
}

export function getBrowserTimeZoneOffsetMinutes(date: any = new Date()) {
  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return 0;
  const context = getDisplayTimeZoneContext(dt);
  if (context.offsetMinutes !== null) return context.offsetMinutes;
  const offset = dt.getTimezoneOffset();
  if (!Number.isFinite(offset)) return 0;
  return -offset;
}

type TimeZoneOptions = {
  timeZone?: string;
  offsetMinutes?: number;
  date?: Date;
};

export function formatTimeZoneLabel({ timeZone, offsetMinutes }: TimeZoneOptions = {}) {
  const offsetLabel = formatUtcOffset(offsetMinutes);
  if (timeZone && timeZone !== "UTC") return `${timeZone} (${offsetLabel})`;
  return offsetLabel;
}

export function formatTimeZoneShortLabel({ timeZone, offsetMinutes }: TimeZoneOptions = {}) {
  if (Number.isFinite(offsetMinutes)) return formatUtcOffset(offsetMinutes);
  if (timeZone) return timeZone;
  return "UTC";
}

// When neither zone nor offset is given, honor the active display preference
// (including fixed offsets) so every date grouping consumes the same setting.
function resolveImplicitZone(date: Date, timeZone?: string, offsetMinutes?: number) {
  if (timeZone !== undefined || offsetMinutes !== undefined) return { timeZone, offsetMinutes };
  const context = getDisplayTimeZoneContext(date);
  return context.mode === "fixed"
    ? { timeZone: undefined, offsetMinutes: context.offsetMinutes }
    : { timeZone: context.timeZone || undefined, offsetMinutes: undefined };
}

export function getLocalDayKey({
  timeZone,
  offsetMinutes,
  date = new Date(),
}: TimeZoneOptions = {}) {
  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return "";
  ({ timeZone, offsetMinutes } = resolveImplicitZone(dt, timeZone, offsetMinutes));

  if (timeZone && typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function") {
    try {
      const formatter = dayFormatter(timeZone);
      const parts = formatter.formatToParts(dt);
      const values = parts.reduce(
        (acc: Record<string, string>, part) => {
          if (part.type && part.value) acc[part.type] = part.value;
          return acc;
        },
        {} as Record<string, string>,
      );
      const year = values.year;
      const month = values.month;
      const day = values.day;
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch (_e) {
      // fallback below
    }
  }

  if (typeof offsetMinutes === "number" && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(dt.getTime() + offsetMinutes * 60000);
    return formatUtcDateKey(shifted);
  }

  return formatLocalDateKey(dt);
}

export function getLocalDateParts({
  timeZone,
  offsetMinutes,
  date = new Date(),
}: TimeZoneOptions = {}) {
  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return null;
  ({ timeZone, offsetMinutes } = resolveImplicitZone(dt, timeZone, offsetMinutes));

  if (timeZone && typeof Intl !== "undefined" && typeof Intl.DateTimeFormat === "function") {
    try {
      const formatter = dayFormatter(timeZone);
      const parts = formatter.formatToParts(dt);
      const values = parts.reduce(
        (acc: Record<string, string>, part) => {
          if (part.type && part.value) acc[part.type] = part.value;
          return acc;
        },
        {} as Record<string, string>,
      );
      const year = Number(values.year);
      const month = Number(values.month);
      const day = Number(values.day);
      if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
        return { year, month, day };
      }
    } catch (_e) {
      // fallback below
    }
  }

  if (typeof offsetMinutes === "number" && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(dt.getTime() + offsetMinutes * 60000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
    };
  }

  return { year: dt.getFullYear(), month: dt.getMonth() + 1, day: dt.getDate() };
}

export function getTimeZoneCacheKey({ timeZone, offsetMinutes, date = new Date() }: TimeZoneOptions = {}) {
  if (timeZone === undefined && offsetMinutes === undefined) {
    ({ timeZone, offsetMinutes } = resolveImplicitZone(date));
  }
  if (timeZone) return `tz:${timeZone}`;
  if (typeof offsetMinutes === "number" && Number.isFinite(offsetMinutes)) {
    return `offset:${Math.trunc(offsetMinutes)}`;
  }
  return "utc";
}

function formatUtcDateKey(date: Date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatLocalDateKey(date: Date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
