import { RELEASES_LIST_URL } from "./config";
import { isLocalDashboardHost } from "./host-mode";
import { isBridgeAvailable, postNativeMessage } from "./native-bridge";
import {
  BUNDLED_WHATS_NEW_VERSIONS,
  mergeWhatsNewEntries,
  relocalizeWhatsNewEntries,
  selectBundledSince,
  selectBundledUpTo,
} from "./whats-new-entries.js";

export {
  BUNDLED_WHATS_NEW_VERSIONS,
  mergeWhatsNewEntries,
  relocalizeWhatsNewEntries,
  selectBundledSince,
  selectBundledUpTo,
};

export const RELEASES_PAGE_URL = RELEASES_LIST_URL;
export const GITHUB_RELEASES_API_URL =
  "https://api.github.com/repos/xiufengsun/TokenTracker/releases?per_page=50";
export const WHATS_NEW_API_PATH = "/functions/tokentracker-whats-new";
export const WHATS_NEW_ACK_PATH = "/functions/tokentracker-whats-new/ack";
export const SEEN_VERSION_STORAGE_KEY = "tokentracker-whats-new-seen-version";

/**
 * Maximum number of versions rendered inline inside the modal (scrollable once
 * taller than the modal viewport). Older versions beyond this cap collapse to
 * a direct hyperlink pointing to GitHub Releases.
 */
export const MAX_INLINE_VERSIONS = 8;
export const MAX_ITEMS_PER_RELEASE = 4;

/**
 * Normalize a version string into dotted numeric parts (e.g. "v1.5.56+abc" -> "1.5.56").
 */
export function normalizeVersion(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/^v/i, "").split(/[+-]/)[0].trim();
  if (!/^\d+(?:\.\d+)*$/.test(trimmed)) return "";
  return trimmed;
}

/**
 * Compare two dotted numeric versions. Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareVersions(a, b) {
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

export function isNewerVersion(current, seen) {
  const normCurrent = normalizeVersion(current);
  if (!normCurrent) return false;
  const normSeen = normalizeVersion(seen);
  if (!normSeen) return true;
  return compareVersions(normCurrent, normSeen) > 0;
}

export function markSeenVersion(seen, current) {
  const normSeen = normalizeVersion(seen);
  const normCurrent = normalizeVersion(current);
  if (!normCurrent) return normSeen || "";
  if (normSeen && compareVersions(normSeen, normCurrent) > 0) return normSeen;
  return normCurrent;
}

export function formatVersionTag(version) {
  const normalized = normalizeVersion(version);
  return normalized ? `v${normalized}` : "";
}

export function buildReleaseTagUrl(version) {
  const tag = formatVersionTag(version);
  return tag ? `${RELEASES_PAGE_URL}/tag/${tag}` : RELEASES_PAGE_URL;
}

export function formatReleaseDate(isoDate, locale = "en") {
  if (!isoDate || typeof isoDate !== "string") return "";
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return "";
  try {
    const nowYear = new Date().getFullYear();
    const sameYear = parsed.getFullYear() === nowYear;
    const options = sameYear
      ? { month: "short", day: "numeric" }
      : { year: "numeric", month: "short", day: "numeric" };
    return new Intl.DateTimeFormat(locale || "en", options).format(parsed);
  } catch {
    return isoDate.slice(0, 10);
  }
}

/**
 * Split entries into the inline scrollable slice (up to `maxInline`) and the
 * count of older versions that should link out to GitHub Releases.
 */
export function partitionWhatsNewEntries(entries, maxInline = MAX_INLINE_VERSIONS) {
  const list = Array.isArray(entries) ? entries : [];
  const cap = Number.isFinite(maxInline) && maxInline > 0 ? Math.floor(maxInline) : MAX_INLINE_VERSIONS;
  return {
    visibleEntries: list.slice(0, cap),
    overflowCount: Math.max(0, list.length - cap),
  };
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

export function parseGitHubReleaseBody(rawBody) {
  if (typeof rawBody !== "string" || !rawBody.trim()) {
    return { summary: "", items: [], moreItemsCount: 0, hasNotes: false };
  }

  let text = rawBody.replace(/\r\n/g, "\n");
  text = text.split(/<!--\s*sha256sums\s*-->/i)[0];
  text = text.split(/^###\s+SHA-256\s+checksums\b/im)[0];
  text = text.split(/^##\s+New\s+Contributors\b/im)[0];

  const whatsChangedMatch = text.match(/^##\s+What'?s\s+Changed\b/im);
  const leadRaw = whatsChangedMatch ? text.slice(0, whatsChangedMatch.index) : text;
  const changedRaw = whatsChangedMatch ? text.slice(whatsChangedMatch.index + whatsChangedMatch[0].length) : "";

  const cleanLines = (section) =>
    section
      .split("\n")
      .map((line) =>
        line
          .replace(/^\s*\*\*Full Changelog\*\*:\s*\S+.*$/i, "")
          .replace(/\s*\[Full changelog\]\(https?:\/\/[^)\s]+\)\s*$/i, "")
          .trim(),
      )
      .filter(Boolean);

  const leadLines = cleanLines(leadRaw);
  const summaryLines = [];
  const leadBullets = [];

  for (const line of leadLines) {
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) leadBullets.push(bulletMatch[1].trim());
    else if (!/^#{1,6}\s+/.test(line)) summaryLines.push(stripInlineMarkdown(line));
  }

  const summary = summaryLines.filter(Boolean).join(" ").trim();
  if (summary) {
    return { summary, items: [], moreItemsCount: 0, hasNotes: true };
  }

  const changedLines = cleanLines(changedRaw);
  const rawBullets = [...leadBullets];
  for (const line of changedLines) {
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) rawBullets.push(bulletMatch[1].trim());
  }

  if (!rawBullets.length) {
    return { summary: "", items: [], moreItemsCount: 0, hasNotes: false };
  }

  const userFacing = rawBullets.filter((b) => !isNoiseBullet(b));
  const parsed = userFacing.map(parseBulletItem).filter(Boolean);
  const items = parsed.slice(0, MAX_ITEMS_PER_RELEASE);

  return {
    summary: "",
    items,
    moreItemsCount: Math.max(0, parsed.length - items.length),
    hasNotes: items.length > 0,
  };
}

export function normalizeGitHubRelease(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.draft === true || raw.prerelease === true) return null;

  const tagName = typeof raw.tag_name === "string" ? raw.tag_name.trim() : "";
  const version = normalizeVersion(tagName || raw.name || "");
  if (!version) return null;

  const htmlUrl =
    typeof raw.html_url === "string" && /^https:\/\/github\.com\//.test(raw.html_url)
      ? raw.html_url
      : buildReleaseTagUrl(version);
  const parsed = parseGitHubReleaseBody(raw.body || "");

  return {
    version,
    tagName: tagName || formatVersionTag(version),
    publishedAt: typeof raw.published_at === "string" ? raw.published_at : null,
    htmlUrl,
    summary: parsed.summary,
    items: parsed.items,
    moreItemsCount: parsed.moreItemsCount,
    hasNotes: parsed.hasNotes,
  };
}

export function selectReleasesUpTo(releases, currentVersion) {
  const normCurrent = normalizeVersion(currentVersion);
  if (!Array.isArray(releases)) return [];
  return releases
    .filter((entry) => {
      if (!entry || !entry.hasNotes) return false;
      const v = normalizeVersion(entry.version);
      if (!v) return false;
      if (!normCurrent) return true;
      return compareVersions(v, normCurrent) <= 0;
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

export function readLocalSeenVersion() {
  if (typeof window === "undefined") return "";
  try {
    return normalizeVersion(window.localStorage.getItem(SEEN_VERSION_STORAGE_KEY) || "");
  } catch {
    return "";
  }
}

export function writeLocalSeenVersion(version) {
  const next = markSeenVersion(readLocalSeenVersion(), version);
  if (!next || typeof window === "undefined") return next;
  try {
    window.localStorage.setItem(SEEN_VERSION_STORAGE_KEY, next);
  } catch {
    /* ignore storage errors */
  }
  return next;
}

/**
 * Open a GitHub release URL in the system browser on native hosts (macOS/Windows)
 * or in a new tab in browser/Linux environments.
 */
export function openExternalReleaseUrl(url) {
  const safeUrl =
    typeof url === "string" && /^https:\/\/github\.com\/xiufengsun\/TokenTracker\b/.test(url)
      ? url
      : RELEASES_PAGE_URL;
  if (typeof window === "undefined") return;
  if (isBridgeAvailable()) {
    const sent = postNativeMessage({ type: "action", name: "openURL", value: safeUrl });
    if (sent) return;
  }
  window.open(safeUrl, "_blank", "noopener,noreferrer");
}

async function fetchDirectGitHubReleases(currentVersion, locale, fetchImpl) {
  const bundled = selectBundledUpTo(currentVersion, locale);
  try {
    const res = await fetchImpl(GITHUB_RELEASES_API_URL, {
      method: "GET",
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (!Array.isArray(payload)) throw new Error("Invalid payload");
    const normalized = payload.map(normalizeGitHubRelease).filter(Boolean);
    const remoteEntries = selectReleasesUpTo(normalized, currentVersion);
    const entries = mergeWhatsNewEntries(bundled, remoteEntries);
    return {
      currentVersion: normalizeVersion(currentVersion),
      seenVersion: readLocalSeenVersion() || null,
      shouldPrompt: false,
      isFreshInstall: false,
      releasesUrl: RELEASES_PAGE_URL,
      entries,
      totalMatching: entries.length,
      fetchError: false,
      stale: false,
      incomplete: false,
      remoteIncomplete: false,
    };
  } catch {
    return {
      currentVersion: normalizeVersion(currentVersion),
      seenVersion: readLocalSeenVersion() || null,
      shouldPrompt: false,
      isFreshInstall: false,
      releasesUrl: RELEASES_PAGE_URL,
      entries: bundled,
      totalMatching: bundled.length,
      fetchError: bundled.length === 0,
      stale: false,
      incomplete: true,
      remoteIncomplete: true,
    };
  }
}

export async function fetchWhatsNew({
  mode = "since",
  currentVersion = "",
  locale = "en",
  force = false,
  refresh = false,
  useLocalApi = isLocalDashboardHost(),
  fetchImpl = fetch,
} = {}) {
  const normCurrent = normalizeVersion(currentVersion);
  const normalizedMode = mode === "all" ? "all" : "since";
  if (useLocalApi) {
    const params = new URLSearchParams();
    params.set("mode", normalizedMode);
    if (normCurrent) params.set("current", normCurrent);
    if (force) params.set("force", "1");
    if (refresh) params.set("refresh", "1");
    if (BUNDLED_WHATS_NEW_VERSIONS.length > 0) {
      params.set("bundled", BUNDLED_WHATS_NEW_VERSIONS.join(","));
    }

    try {
      const res = await fetchImpl(`${WHATS_NEW_API_PATH}?${params.toString()}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data === "object" && Array.isArray(data.entries)) {
          const effectiveCurrent = normalizeVersion(data.currentVersion) || normCurrent;
          const effectiveSeen = normalizeVersion(data.seenVersion) || null;
          const shouldPrompt = Boolean(data.shouldPrompt);
          const bundled =
            normalizedMode === "all"
              ? selectBundledUpTo(effectiveCurrent, locale)
              : shouldPrompt
                ? selectBundledSince(effectiveSeen, effectiveCurrent, locale)
                : [];
          const merged = mergeWhatsNewEntries(bundled, data.entries);
          const remoteIncomplete = Boolean(data.fetchError || data.incomplete);
          return {
            currentVersion: effectiveCurrent,
            seenVersion: effectiveSeen,
            shouldPrompt,
            isFreshInstall: Boolean(data.isFreshInstall),
            releasesUrl:
              typeof data.releasesUrl === "string" && data.releasesUrl.startsWith("https://github.com/")
                ? data.releasesUrl
                : RELEASES_PAGE_URL,
            entries: merged,
            totalMatching: merged.length,
            fetchError: Boolean(data.fetchError) && merged.length === 0,
            stale: Boolean(data.stale),
            incomplete: remoteIncomplete,
            remoteIncomplete,
          };
        }
      }
      if (normalizedMode !== "all") {
        return {
          currentVersion: normCurrent,
          seenVersion: readLocalSeenVersion() || null,
          shouldPrompt: false,
          isFreshInstall: false,
          releasesUrl: RELEASES_PAGE_URL,
          entries: [],
          totalMatching: 0,
          fetchError: true,
          stale: false,
          incomplete: true,
          remoteIncomplete: true,
        };
      }
    } catch {
      if (normalizedMode !== "all") {
        return {
          currentVersion: normCurrent,
          seenVersion: readLocalSeenVersion() || null,
          shouldPrompt: false,
          isFreshInstall: false,
          releasesUrl: RELEASES_PAGE_URL,
          entries: [],
          totalMatching: 0,
          fetchError: true,
          stale: false,
          incomplete: true,
          remoteIncomplete: true,
        };
      }
    }
  }

  if (normalizedMode === "all") {
    return fetchDirectGitHubReleases(normCurrent, locale, fetchImpl);
  }

  return {
    currentVersion: normCurrent,
    seenVersion: readLocalSeenVersion() || null,
    shouldPrompt: false,
    isFreshInstall: false,
    releasesUrl: RELEASES_PAGE_URL,
    entries: [],
    totalMatching: 0,
    fetchError: false,
    stale: false,
    incomplete: false,
    remoteIncomplete: false,
  };
}

export async function ackWhatsNew(
  version,
  { useLocalApi = isLocalDashboardHost(), fetchImpl = fetch } = {},
) {
  const norm = normalizeVersion(version);
  if (!norm) return { ok: false, seenVersion: readLocalSeenVersion() };

  writeLocalSeenVersion(norm);
  if (!useLocalApi) return { ok: true, seenVersion: norm };

  try {
    const { clearLocalApiAuthToken, getLocalApiAuthHeaders } = await import("./local-api-auth");
    const postOnce = async () => {
      const headers = await getLocalApiAuthHeaders(fetchImpl);
      return fetchImpl(WHATS_NEW_ACK_PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...headers,
        },
        cache: "no-store",
        body: JSON.stringify({ version: norm }),
      });
    };

    let res = await postOnce();
    if (res.status === 401) {
      clearLocalApiAuthToken();
      res = await postOnce();
    }
    if (!res.ok) return { ok: false, seenVersion: norm };
    const data = await res.json().catch(() => null);
    const serverSeen = normalizeVersion(data?.seenVersion) || norm;
    writeLocalSeenVersion(serverSeen);
    return { ok: true, seenVersion: serverSeen };
  } catch {
    return { ok: false, seenVersion: norm };
  }
}
