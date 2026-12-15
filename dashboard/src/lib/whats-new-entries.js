import { RELEASES_LIST_URL } from "./config";

export const WHATS_NEW_ITEM_TYPES = ["new", "fix", "improve"];
export const WHATS_NEW_REQUIRED_LOCALES = ["en", "zh"];
export const WHATS_NEW_OPTIONAL_LOCALES = ["zh-TW", "ja", "ko", "de", "fr"];
export const WHATS_NEW_ALL_LOCALES = [
  ...WHATS_NEW_REQUIRED_LOCALES,
  ...WHATS_NEW_OPTIONAL_LOCALES,
];

function normalizeVersionLocal(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/^v/i, "").split(/[+-]/)[0].trim();
  if (!/^\d+(?:\.\d+)*$/.test(trimmed)) return "";
  return trimmed;
}

function compareVersionsLocal(a, b) {
  const normA = normalizeVersionLocal(a);
  const normB = normalizeVersionLocal(b);
  if (!normA && !normB) return 0;
  if (!normA) return -1;
  if (!normB) return 1;

  const partsA = normA.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = normB.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const length = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < length; i += 1) {
    const valA = partsA[i] || 0;
    const valB = partsB[i] || 0;
    if (valA < valB) return -1;
    if (valA > valB) return 1;
  }
  return 0;
}

const rawModules = import.meta.glob("../whats-new/*.json", {
  eager: true,
  import: "default",
});

/**
 * All bundled static release summary entries, ordered newest to oldest.
 */
export const BUNDLED_WHATS_NEW_ENTRIES = Object.values(rawModules)
  .filter((entry) => entry && typeof entry === "object" && normalizeVersionLocal(entry.version))
  .sort((a, b) => compareVersionsLocal(b.version, a.version));

export const BUNDLED_WHATS_NEW_MAP = new Map(
  BUNDLED_WHATS_NEW_ENTRIES.map((entry) => [normalizeVersionLocal(entry.version), entry]),
);

export const BUNDLED_WHATS_NEW_VERSIONS = BUNDLED_WHATS_NEW_ENTRIES.map((entry) =>
  normalizeVersionLocal(entry.version),
);

/**
 * Versions explicitly declared with `"items": []` (pure build/CI releases that should
 * not pop up or be resurrected from GitHub Releases fallback).
 */
export const BUNDLED_SKIP_VERSIONS = new Set(
  BUNDLED_WHATS_NEW_ENTRIES
    .filter((entry) => Array.isArray(entry.items) && entry.items.length === 0)
    .map((entry) => normalizeVersionLocal(entry.version)),
);

/**
 * Map a resolved dashboard locale into the lookup key used in whats-new JSON items.
 */
export function resolveWhatsNewLocale(locale) {
  const raw = String(locale || "en").trim();
  const lower = raw.toLowerCase();
  if (lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo" || lower.startsWith("zh-hant")) {
    return "zh-TW";
  }
  if (lower === "zh" || lower.startsWith("zh-")) return "zh";
  const short = lower.split(/[-_]/)[0];
  if (WHATS_NEW_ALL_LOCALES.includes(short)) return short;
  return "en";
}

/**
 * Resolve localized text for a single bundled item.
 * - `en` and `zh` are required; all other locales are optional.
 * - `zh-TW` falls back to `zh`, then `en`.
 * - Other optional locales (`ja`, `ko`, `de`, `fr`) fall back to `en`.
 */
export function resolveLocalizedItemText(item, locale = "en") {
  if (!item || typeof item !== "object") return "";
  const target = resolveWhatsNewLocale(locale);
  const pick = (key) => (typeof item[key] === "string" && item[key].trim() ? item[key].trim() : "");

  if (target === "zh-TW") {
    return pick("zh-TW") || pick("zh") || pick("en");
  }
  if (target === "zh") {
    return pick("zh") || pick("en");
  }
  if (target === "en") {
    return pick("en") || pick("zh");
  }
  return pick(target) || pick("en");
}

/**
 * Materialize a bundled static JSON record into the normalized release shape
 * consumed by `WhatsNewModal`.
 */
export function materializeBundledEntry(rawEntry, locale = "en") {
  if (!rawEntry || typeof rawEntry !== "object") return null;
  const version = normalizeVersionLocal(rawEntry.version);
  if (!version) return null;

  const rawItems = Array.isArray(rawEntry.items) ? rawEntry.items : [];
  const items = rawItems
    .map((item) => {
      const text = resolveLocalizedItemText(item, locale);
      if (!text) return null;
      const type = WHATS_NEW_ITEM_TYPES.includes(item.type) ? item.type : "improve";
      return { type, text };
    })
    .filter(Boolean);

  const tagName = `v${version}`;
  return {
    version,
    tagName,
    publishedAt: typeof rawEntry.publishedAt === "string" ? rawEntry.publishedAt : null,
    htmlUrl: `${RELEASES_LIST_URL}/tag/${tagName}`,
    summary: "",
    items,
    moreItemsCount: 0,
    hasNotes: items.length > 0,
    source: "bundled",
  };
}

export function selectBundledSince(
  seenVersion,
  currentVersion,
  locale = "en",
  entries = BUNDLED_WHATS_NEW_ENTRIES,
) {
  const normCurrent = normalizeVersionLocal(currentVersion);
  const normSeen = normalizeVersionLocal(seenVersion);
  if (!normCurrent || !Array.isArray(entries)) return [];

  return entries
    .filter((entry) => {
      const v = normalizeVersionLocal(entry?.version);
      if (!v) return false;
      if (!normSeen) return compareVersionsLocal(v, normCurrent) === 0;
      return compareVersionsLocal(v, normSeen) > 0 && compareVersionsLocal(v, normCurrent) <= 0;
    })
    .map((entry) => materializeBundledEntry(entry, locale))
    .filter((entry) => entry && entry.hasNotes)
    .sort((a, b) => compareVersionsLocal(b.version, a.version));
}

export function selectBundledUpTo(
  currentVersion,
  locale = "en",
  entries = BUNDLED_WHATS_NEW_ENTRIES,
) {
  const normCurrent = normalizeVersionLocal(currentVersion);
  if (!Array.isArray(entries)) return [];

  return entries
    .filter((entry) => {
      const v = normalizeVersionLocal(entry?.version);
      if (!v) return false;
      return !normCurrent || compareVersionsLocal(v, normCurrent) <= 0;
    })
    .map((entry) => materializeBundledEntry(entry, locale))
    .filter((entry) => entry && entry.hasNotes)
    .sort((a, b) => compareVersionsLocal(b.version, a.version));
}

/**
 * Merge bundled localized entries with remote GitHub Releases fallback entries.
 * Bundled entries always win for matching versions; versions explicitly marked
 * with `"items": []` in bundled JSON stay suppressed.
 */
export function mergeWhatsNewEntries(
  bundledEntries,
  remoteEntries,
  { skipVersions = BUNDLED_SKIP_VERSIONS } = {},
) {
  const byVersion = new Map();

  for (const remote of Array.isArray(remoteEntries) ? remoteEntries : []) {
    if (!remote || !remote.hasNotes) continue;
    const v = normalizeVersionLocal(remote.version);
    if (!v || skipVersions.has(v)) continue;
    byVersion.set(v, remote);
  }

  for (const bundled of Array.isArray(bundledEntries) ? bundledEntries : []) {
    if (!bundled || !bundled.hasNotes) continue;
    const v = normalizeVersionLocal(bundled.version);
    if (!v) continue;
    byVersion.set(v, bundled);
  }

  return Array.from(byVersion.values()).sort((a, b) =>
    compareVersionsLocal(b.version, a.version),
  );
}

/**
 * Re-localize any bundled entries inside a merged list when the user switches UI language
 * while the modal is open, leaving remote fallback entries untouched.
 */
export function relocalizeWhatsNewEntries(entries, locale = "en") {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => {
    const v = normalizeVersionLocal(entry?.version);
    if (entry?.source === "bundled" && v && BUNDLED_WHATS_NEW_MAP.has(v)) {
      return materializeBundledEntry(BUNDLED_WHATS_NEW_MAP.get(v), locale) || entry;
    }
    return entry;
  });
}
