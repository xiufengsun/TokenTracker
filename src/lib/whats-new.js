const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomicSync } = require("./atomic-json");

const REPO_OWNER = "xiufengsun";
const REPO_NAME = "TokenTracker";
const RELEASES_PAGE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
const RELEASES_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=50`;
const COMPARE_API_BASE_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/compare`;

const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MISSING_VERSION_REFRESH_COOLDOWN_MS = 60 * 1000; // 1 minute
const FETCH_TIMEOUT_MS = 8000;
const MAX_ITEMS_PER_RELEASE = 4;
const DEFAULT_MAX_COMPARE_LOOKUPS = 5;

function buildSafeCompareTag(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  const match = /^(v?)(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return "";
  const prefix = match[1] === "v" ? "v" : "";
  const major = Number.parseInt(match[2], 10);
  const minor = Number.parseInt(match[3], 10);
  const patch = Number.parseInt(match[4], 10);
  const extra = match[5] !== undefined ? `.${Number.parseInt(match[5], 10)}` : "";
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return "";
  return `${prefix}${major}.${minor}.${patch}${extra}`;
}

/**
 * Normalize a version string into dotted numeric parts (e.g. "v1.5.56+abc" -> "1.5.56").
 * Returns "" for invalid / non-numeric version inputs.
 */
function normalizeVersion(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/^v/i, "").split(/[+-]/)[0].trim();
  if (!/^\d+(?:\.\d+)*$/.test(trimmed)) return "";
  return trimmed;
}

/**
 * Compare two dotted numeric versions.
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
function compareVersions(a, b) {
  const normA = normalizeVersion(a);
  const normB = normalizeVersion(b);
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

/**
 * True when `current` is strictly newer than `seen` (or `seen` has never been recorded).
 */
function isNewerVersion(current, seen) {
  const normCurrent = normalizeVersion(current);
  if (!normCurrent) return false;
  const normSeen = normalizeVersion(seen);
  if (!normSeen) return true;
  return compareVersions(normCurrent, normSeen) > 0;
}

/**
 * Advance the stored seen version monotonically: downgrading never lowers the watermark,
 * so re-upgrading later will not re-display already-seen releases.
 */
function markSeenVersion(seen, current) {
  const normSeen = normalizeVersion(seen);
  const normCurrent = normalizeVersion(current);
  if (!normCurrent) return normSeen || "";
  if (normSeen && compareVersions(normSeen, normCurrent) > 0) return normSeen;
  return normCurrent;
}

function stripInlineMarkdown(text) {
  return String(text || "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function isNoiseBullet(rawLine) {
  const lower = rawLine.toLowerCase();
  if (lower.includes("dependabot[bot]")) return true;
  if (/^(?:test|ci)(?:\([^)]*\))?:/i.test(rawLine)) return true;
  if (/^chore(?:\([^)]*\))?:\s*bump\b/i.test(rawLine)) return true;
  return false;
}

function isNonUserFacingCommit(subject) {
  if (!subject) return true;
  if (/^Merge\b/i.test(subject)) return true;
  if (/^chore\(release\):/i.test(subject)) return true;
  if (/^v?\d+\.\d+\.\d+(?:[+-].*)?$/i.test(subject)) return true;
  if (/^bump\s+version\b/i.test(subject)) return true;
  if (isNoiseBullet(subject)) return true;
  return false;
}

function parseBulletItem(rawLine) {
  let line = String(rawLine || "").trim();
  if (!line) return null;

  let prNumber = null;
  const prMatch = line.match(/\s+by\s+@[\w\-[\]]+\s+in\s+https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\s*$/i);
  if (prMatch) {
    prNumber = prMatch[1];
    line = line.slice(0, prMatch.index).trim();
  } else {
    line = line
      .replace(/\s+in\s+https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\s*$/i, (_, num) => {
        prNumber = num;
        return "";
      })
      .trim();
  }

  // Also extract trailing "(#1234)" from commit subjects when present.
  if (!prNumber) {
    const trailingPr = line.match(/\s*\(#(\d+)\)\s*$/);
    if (trailingPr) {
      prNumber = trailingPr[1];
      line = line.slice(0, trailingPr.index).trim();
    }
  }

  let type = "improve";
  const commitMatch = line.match(/^([a-zA-Z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/);
  if (commitMatch) {
    const kind = commitMatch[1].toLowerCase();
    const scope = commitMatch[2] ? commitMatch[2].trim() : "";
    const subject = commitMatch[3].trim();
    if (kind === "feat") type = "new";
    else if (kind === "fix") type = "fix";
    else type = "improve";

    const cleanSubject = stripInlineMarkdown(subject);
    if (!cleanSubject) return null;
    const displayText = scope ? `${scope}: ${cleanSubject}` : cleanSubject;
    return { type, text: displayText, ...(prNumber ? { prNumber } : {}) };
  }

  const cleanText = stripInlineMarkdown(line);
  if (!cleanText) return null;
  if (/^fix(?:ed|es)?\b/i.test(cleanText)) type = "fix";
  else if (/^(?:add(?:ed|s)?|support(?:ed|s)?|introduce(?:d|s)?)\b/i.test(cleanText)) type = "new";
  return { type, text: cleanText, ...(prNumber ? { prNumber } : {}) };
}

/**
 * Extract a validated `base...head` tag comparison range from a GitHub Release body
 * (typically emitted as `**Full Changelog**: https://github.com/.../compare/v1.5.50...v1.5.51`).
 */
function extractCompareRange(rawBody) {
  if (typeof rawBody !== "string" || !rawBody) return null;
  const match = rawBody.match(
    /https?:\/\/github\.com\/xiufengsun\/TokenTracker\/compare\/([A-Za-z0-9._-]+)\.\.\.([A-Za-z0-9._-]+)/i,
  );
  if (!match) return null;
  const base = buildSafeCompareTag(match[1]);
  const head = buildSafeCompareTag(match[2]);
  if (!base || !head || base === head) return null;
  return { base, head, key: `${base}...${head}` };
}

/**
 * Convert GitHub Compare API `commits` into concise, deduplicated release items.
 */
function parseCompareCommits(commits) {
  if (!Array.isArray(commits) || commits.length === 0) {
    return { items: [], moreItemsCount: 0, hasNotes: false };
  }

  const subjects = [];
  const seenSubjects = new Set();
  // Walk newest commit first so user-facing headline changes appear at the top.
  for (let i = commits.length - 1; i >= 0; i -= 1) {
    const rawMsg = commits[i]?.commit?.message || commits[i]?.message || "";
    const firstLine = String(rawMsg).split(/\r?\n/)[0].trim();
    if (!firstLine || isNonUserFacingCommit(firstLine)) continue;
    const dedupKey = firstLine.toLowerCase();
    if (seenSubjects.has(dedupKey)) continue;
    seenSubjects.add(dedupKey);
    subjects.push(firstLine);
  }

  const parsed = subjects.map(parseBulletItem).filter(Boolean);
  const items = parsed.slice(0, MAX_ITEMS_PER_RELEASE);
  return {
    items,
    moreItemsCount: Math.max(0, parsed.length - items.length),
    hasNotes: items.length > 0,
  };
}

/**
 * Clean a TokenTracker GitHub Release body:
 * - strip `<!-- sha256sums -->` / `### SHA-256 checksums` blocks
 * - strip `## New Contributors` section
 * - strip `**Full Changelog**: ...` and inline `[Full changelog](...)` links
 * - extract a clean human-written summary when present, or fall back to parsed
 *   `## What's Changed` items (up to MAX_ITEMS_PER_RELEASE)
 * - capture `compareRange` so empty compare-only releases can be enriched on demand
 */
function parseReleaseBody(rawBody) {
  const compareRange = extractCompareRange(rawBody);
  if (typeof rawBody !== "string" || !rawBody.trim()) {
    return { summary: "", items: [], moreItemsCount: 0, hasNotes: false, compareRange };
  }

  let text = rawBody.replace(/\r\n/g, "\n");
  text = text.split(/<!--\s*sha256sums\s*-->/i)[0];
  text = text.split(/^###\s+SHA-256\s+checksums\b/im)[0];
  text = text.split(/^##\s+New\s+Contributors\b/im)[0];

  const whatsChangedMatch = text.match(/^##\s+What'?s\s+Changed\b/im);
  const leadRaw = whatsChangedMatch ? text.slice(0, whatsChangedMatch.index) : text;
  const changedRaw = whatsChangedMatch ? text.slice(whatsChangedMatch.index + whatsChangedMatch[0].length) : "";

  const cleanSectionLines = (section) =>
    section
      .split("\n")
      .map((line) =>
        line
          .replace(/^\s*\*\*Full Changelog\*\*:\s*\S+.*$/i, "")
          .replace(/\s*\[Full changelog\]\(https?:\/\/[^)\s]+\)\s*$/i, "")
          .trim(),
      )
      .filter(Boolean);

  const leadLines = cleanSectionLines(leadRaw);
  const summaryLines = [];
  const leadBullets = [];

  for (const line of leadLines) {
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      leadBullets.push(bulletMatch[1].trim());
    } else if (!/^#{1,6}\s+/.test(line)) {
      summaryLines.push(stripInlineMarkdown(line));
    }
  }

  const summary = summaryLines.filter(Boolean).join(" ").trim();

  // When a release carries a concise author-written summary, show that cleanly
  // instead of flooding the modal with every generated PR commit below it.
  if (summary) {
    return {
      summary,
      items: [],
      moreItemsCount: 0,
      hasNotes: true,
      compareRange,
    };
  }

  const changedLines = cleanSectionLines(changedRaw);
  const rawBullets = [...leadBullets];
  for (const line of changedLines) {
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) rawBullets.push(bulletMatch[1].trim());
  }

  if (!rawBullets.length) {
    return { summary: "", items: [], moreItemsCount: 0, hasNotes: false, compareRange };
  }

  const userFacing = rawBullets.filter((b) => !isNoiseBullet(b));
  const parsed = userFacing.map(parseBulletItem).filter(Boolean);

  const items = parsed.slice(0, MAX_ITEMS_PER_RELEASE);
  const moreItemsCount = Math.max(0, parsed.length - items.length);

  return {
    summary: "",
    items,
    moreItemsCount,
    hasNotes: items.length > 0,
    compareRange,
  };
}

/**
 * Normalize a single GitHub release payload into the compact shape sent to the dashboard.
 */
function normalizeGitHubRelease(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.draft === true || raw.prerelease === true) return null;

  const tagName = typeof raw.tag_name === "string" ? raw.tag_name.trim() : "";
  const version = normalizeVersion(tagName || raw.name || "");
  if (!version) return null;

  const htmlUrl =
    typeof raw.html_url === "string" && /^https:\/\/github\.com\//.test(raw.html_url)
      ? raw.html_url
      : `${RELEASES_PAGE_URL}/tag/${tagName || `v${version}`}`;

  const publishedAt = typeof raw.published_at === "string" ? raw.published_at : null;
  const parsed = parseReleaseBody(raw.body || "");

  return {
    version,
    tagName: tagName || `v${version}`,
    publishedAt,
    htmlUrl,
    summary: parsed.summary,
    items: parsed.items,
    moreItemsCount: parsed.moreItemsCount,
    hasNotes: parsed.hasNotes,
    ...(parsed.compareRange ? { compareRange: parsed.compareRange } : {}),
  };
}

/**
 * Filter normalized releases by version range without discarding empty entries yet
 * (used before on-demand Compare API enrichment).
 */
function filterReleasesInRange(releases, seenVersion, currentVersion, { mode = "since" } = {}) {
  const normCurrent = normalizeVersion(currentVersion);
  const normSeen = normalizeVersion(seenVersion);
  if (!Array.isArray(releases)) return [];
  if (mode === "since" && !normCurrent) return [];

  return releases
    .filter((entry) => {
      if (!entry) return false;
      const v = normalizeVersion(entry.version);
      if (!v) return false;
      if (mode === "all") {
        return !normCurrent || compareVersions(v, normCurrent) <= 0;
      }
      if (!normSeen) return compareVersions(v, normCurrent) === 0;
      return compareVersions(v, normSeen) > 0 && compareVersions(v, normCurrent) <= 0;
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Filter normalized releases for post-update display: `(seenVersion, currentVersion]`,
 * newest to oldest, keeping only releases with human-readable notes.
 * When `seenVersion` is absent (upgraded from a version predating this feature),
 * only the current release is selected so the user isn't flooded with old history.
 */
function selectReleasesSince(releases, seenVersion, currentVersion) {
  return filterReleasesInRange(releases, seenVersion, currentVersion, { mode: "since" })
    .filter((entry) => entry.hasNotes);
}

/**
 * Filter normalized releases for manual "Recent updates" viewing:
 * all releases `<= currentVersion` with notes, newest to oldest.
 */
function selectReleasesUpTo(releases, currentVersion) {
  return filterReleasesInRange(releases, null, currentVersion, { mode: "all" })
    .filter((entry) => entry.hasNotes);
}

function readDiskCache(cachePath) {
  if (!cachePath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.releases)) return null;
    const compareCache =
      raw.compareCache && typeof raw.compareCache === "object" && !Array.isArray(raw.compareCache)
        ? raw.compareCache
        : {};
    return {
      fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
      releases: raw.releases,
      compareCache,
    };
  } catch {
    return null;
  }
}

function writeDiskCache(cachePath, snapshot) {
  if (!cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    writeJsonAtomicSync(cachePath, snapshot);
  } catch {
    // Non-fatal: cache persistence must never break the local API.
  }
}

/**
 * Stateful GitHub Releases fetcher with in-memory + disk cache, single-flight coalescing,
 * and persistent Compare API enrichment for compare-only ("Full Changelog") releases.
 */
function createWhatsNewService({
  cachePath = null,
  apiUrl = RELEASES_API_URL,
  compareApiBaseUrl = COMPARE_API_BASE_URL,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  maxCompareLookups = DEFAULT_MAX_COMPARE_LOOKUPS,
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  let memoryCache = null;
  let lastAttemptAt = 0;
  let inFlight = null;

  function loadCache() {
    if (memoryCache) return memoryCache;
    const disk = readDiskCache(cachePath);
    if (disk) memoryCache = disk;
    return memoryCache;
  }

  function hasVersion(releases, targetVersion) {
    const norm = normalizeVersion(targetVersion);
    if (!norm || !Array.isArray(releases)) return true;
    return releases.some((r) => compareVersions(r?.version, norm) === 0);
  }

  async function fetchFromGitHub() {
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable");
    }
    const response = await doFetch(apiUrl, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "TokenTracker-CLI",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const error = new Error(`GitHub releases request failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const payload = await response.json();
    if (!Array.isArray(payload)) {
      throw new Error("Unexpected GitHub releases response");
    }
    return payload
      .map(normalizeGitHubRelease)
      .filter(Boolean)
      .sort((a, b) => compareVersions(b.version, a.version));
  }

  async function getReleases({ currentVersion = "", forceRefresh = false } = {}) {
    const ts = now();
    const cached = loadCache();
    const cacheFresh = Boolean(cached && ts - cached.fetchedAt < cacheTtlMs);
    const missingCurrent = Boolean(
      cached &&
      normalizeVersion(currentVersion) &&
      !hasVersion(cached.releases, currentVersion) &&
      ts - lastAttemptAt >= MISSING_VERSION_REFRESH_COOLDOWN_MS,
    );

    if (!forceRefresh && cacheFresh && !missingCurrent) {
      return { releases: cached.releases, fetchError: false, stale: false };
    }

    if (!inFlight) {
      lastAttemptAt = ts;
      inFlight = (async () => {
        try {
          const releases = await fetchFromGitHub();
          const latest = loadCache();
          const snapshot = {
            fetchedAt: now(),
            releases,
            compareCache: {
              ...(latest?.compareCache && typeof latest.compareCache === "object"
                ? latest.compareCache
                : {}),
            },
          };
          memoryCache = snapshot;
          writeDiskCache(cachePath, snapshot);
          return { releases, fetchError: false, stale: false };
        } catch {
          if (cached) {
            return { releases: cached.releases, fetchError: false, stale: true };
          }
          return { releases: [], fetchError: true, stale: false };
        } finally {
          inFlight = null;
        }
      })();
    }

    return inFlight;
  }

  /**
   * Enrich compare-only releases (e.g. `**Full Changelog**: .../compare/vA...vB` with no
   * written summary or PR bullets) by fetching the compare commit range once and caching
   * the distilled items permanently in `releases-cache.json`.
   */
  async function enrichEmptyReleases(
    entries,
    { skipVersions = new Set(), maxLookups = maxCompareLookups } = {},
  ) {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const doFetch = fetchImpl || globalThis.fetch;
    const initialCache = loadCache();
    const existingCompareCache =
      initialCache?.compareCache && typeof initialCache.compareCache === "object"
        ? initialCache.compareCache
        : {};

    let lookups = 0;
    let rateLimited = false;
    let cacheDirty = false;
    const newCompareEntries = {};
    const enriched = [];

    for (const entry of entries) {
      if (!entry || entry.hasNotes || !entry.compareRange) {
        enriched.push(entry);
        continue;
      }

      const normVer = normalizeVersion(entry.version);
      if (normVer && skipVersions.has(normVer)) {
        enriched.push(entry);
        continue;
      }

      const safeBase = buildSafeCompareTag(entry.compareRange.base);
      const safeHead = buildSafeCompareTag(entry.compareRange.head);
      if (!safeBase || !safeHead || safeBase === safeHead) {
        enriched.push(entry);
        continue;
      }

      const safeKey = `${safeBase}...${safeHead}`;
      const cachedResult = newCompareEntries[safeKey] || existingCompareCache[safeKey];
      if (cachedResult && Array.isArray(cachedResult.items)) {
        enriched.push({
          ...entry,
          items: cachedResult.items,
          moreItemsCount: Number(cachedResult.moreItemsCount) || 0,
          hasNotes: Boolean(cachedResult.hasNotes && cachedResult.items.length > 0),
        });
        continue;
      }

      if (rateLimited || lookups >= maxLookups || typeof doFetch !== "function") {
        enriched.push({ ...entry, compareIncomplete: true });
        continue;
      }

      lookups += 1;
      try {
        const compareUrl = `${compareApiBaseUrl}/${safeBase}...${safeHead}`;
        const response = await doFetch(compareUrl, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "TokenTracker-CLI",
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (response.status === 403 || response.status === 429) {
          rateLimited = true;
          enriched.push({ ...entry, compareIncomplete: true });
          continue;
        }
        if (!response.ok) {
          enriched.push({ ...entry, compareIncomplete: true });
          continue;
        }
        const payload = await response.json();
        const parsed = parseCompareCommits(payload?.commits);
        newCompareEntries[safeKey] = parsed;
        cacheDirty = true;
        enriched.push({
          ...entry,
          items: parsed.items,
          moreItemsCount: parsed.moreItemsCount,
          hasNotes: parsed.hasNotes,
        });
      } catch {
        enriched.push({ ...entry, compareIncomplete: true });
      }
    }

    if (cacheDirty) {
      const latest = loadCache() || { fetchedAt: 0, releases: [], compareCache: {} };
      const mergedSnapshot = {
        fetchedAt: Number.isFinite(latest.fetchedAt) ? latest.fetchedAt : 0,
        releases: Array.isArray(latest.releases) ? latest.releases : [],
        compareCache: {
          ...(latest.compareCache && typeof latest.compareCache === "object"
            ? latest.compareCache
            : {}),
          ...newCompareEntries,
        },
      };
      memoryCache = mergedSnapshot;
      writeDiskCache(cachePath, mergedSnapshot);
    }

    return enriched;
  }

  return {
    getReleases,
    enrichEmptyReleases,
    resetForTests() {
      memoryCache = null;
      lastAttemptAt = 0;
      inFlight = null;
    },
  };
}

module.exports = {
  RELEASES_API_URL,
  RELEASES_PAGE_URL,
  COMPARE_API_BASE_URL,
  MAX_ITEMS_PER_RELEASE,
  DEFAULT_MAX_COMPARE_LOOKUPS,
  normalizeVersion,
  compareVersions,
  isNewerVersion,
  markSeenVersion,
  extractCompareRange,
  parseCompareCommits,
  parseReleaseBody,
  normalizeGitHubRelease,
  filterReleasesInRange,
  selectReleasesSince,
  selectReleasesUpTo,
  createWhatsNewService,
};
