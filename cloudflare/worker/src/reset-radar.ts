/**
 * Public Reset Radar aggregator for TokenTracker.
 *
 * Fetches real, source-backed reset alerts and verified history from:
 * - Reset Beacon (Codex): https://resetbeacon.com/api/alerts & /api/history
 * - Claude Resets (Claude Code): https://claude-resets.com/rss.xml
 * - Antigravity Resets (Google Antigravity): https://antigravity-resets.com/api/v1/resets
 *
 * Zero user credentials, zero cookies. Clients pair active alerts with local
 * read-only quota reads to verify account arrival.
 */

export type RadarProvider = "codex" | "claude" | "antigravity";
export type RadarEventKind = "global_reset" | "banked_reset_credit" | "limit_boost";
export type RadarWindowScope = "5h" | "weekly" | "banked_credit" | "gemini_pool" | "all";
export type RadarHistoryStatus = "completed" | "recorded" | "missed" | "in_progress" | "scheduled";
export type RadarEventStage = "announced" | "rolling_out" | "confirmed";

export interface RadarSourceDefinition {
  id: string;
  provider: RadarProvider;
  label: string;
  handle: string;
  url: string;
  kind: "reset_beacon" | "rss" | "antigravity_resets";
  alertsUrl?: string;
  historyUrl?: string;
  feedUrl?: string;
}

export interface RadarSourceHealth {
  id: string;
  provider: RadarProvider;
  label: string;
  handle: string;
  url: string;
  ok: boolean;
  checked_at: string;
  error: string | null;
}

export interface RadarAnnouncement {
  id: string;
  provider: RadarProvider;
  kind: RadarEventKind;
  scope: RadarWindowScope;
  title: string;
  summary: string;
  source_id: string;
  source_handle: string;
  source_url: string;
  announced_at: string;
  effective_at: string;
  expires_at: string;
  stage: RadarEventStage;
  upstream_status?: RadarHistoryStatus | string;
}

export interface RadarHistoryEntry {
  id: string;
  provider: RadarProvider;
  kind: RadarEventKind;
  scope: RadarWindowScope;
  date: string;
  status: RadarHistoryStatus;
  title?: string;
  summary: string;
  source_handle: string;
  source_url: string;
  evidence_url: string | null;
  announced_at: string;
  target_at: string | null;
  resolved_at: string | null;
}

export interface ResetRadarPayload {
  schema_version: 1;
  fetched_at: string;
  refresh_interval_seconds: number;
  healthy_sources: number;
  total_sources: number;
  upstream_ok: boolean;
  sources: RadarSourceHealth[];
  events: RadarAnnouncement[];
  history: RadarHistoryEntry[];
}

export const RESET_BEACON_ORIGIN = "https://resetbeacon.com";
export const CLAUDE_RESETS_ORIGIN = "https://claude-resets.com";
export const ANTIGRAVITY_RESETS_ORIGIN = "https://antigravity-resets.com";

export const RADAR_SOURCES: readonly RadarSourceDefinition[] = [
  {
    id: "reset-beacon",
    provider: "codex",
    label: "Reset Beacon",
    handle: "resetbeacon.com",
    url: RESET_BEACON_ORIGIN,
    kind: "reset_beacon",
    alertsUrl: `${RESET_BEACON_ORIGIN}/api/alerts`,
    historyUrl: `${RESET_BEACON_ORIGIN}/api/history`,
  },
  {
    id: "claude-resets",
    provider: "claude",
    label: "Claude Resets",
    handle: "claude-resets.com",
    url: CLAUDE_RESETS_ORIGIN,
    kind: "rss",
    feedUrl: `${CLAUDE_RESETS_ORIGIN}/rss.xml`,
  },
  {
    id: "antigravity-resets",
    provider: "antigravity",
    label: "Antigravity Resets",
    handle: "antigravity-resets.com",
    url: ANTIGRAVITY_RESETS_ORIGIN,
    kind: "antigravity_resets",
    feedUrl: `${ANTIGRAVITY_RESETS_ORIGIN}/api/v1/resets`,
  },
];

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
};

const MAX_ACTIVE_AGE_MS = 72 * 60 * 60 * 1000;
const DEFAULT_EVENT_TTL_MS = 48 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 5_000;
const CACHE_MAX_AGE_SECONDS = 300;
const MAX_HISTORY_ITEMS = 220;

const BANKED_CREDIT_REGEX =
  /\b(banked(?:\s+\w+)?\s+resets?|reset credits?|reset cards?|credit(?:s)? to reset|redeem(?:able)? resets?)\b/i;
const LIMIT_BOOST_REGEX = /\b(limit change|2x|double|boost|raised usage|extra usage)\b/i;

const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function parseTimeMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  const ms = Date.parse(trimmed);
  if (Number.isFinite(ms)) return ms;
  if (/^\d{9,13}(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? num * 1000 : num;
    }
  }
  return null;
}

export function decodeXmlEntities(raw: string): string {
  return String(raw || "").replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>|&(?:(amp|lt|gt|quot|apos)|#x([0-9a-fA-F]+)|#(\d+));/g,
    (match, cdata?: string, named?: string, hex?: string, dec?: string) => {
      if (cdata !== undefined) return cdata;
      if (named) return XML_NAMED_ENTITIES[named];
      const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec || "", 10);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      return match;
    },
  );
}

export function sanitizeHttpUrl(raw: unknown, baseOrigin: string | null, fallback: string): string;
export function sanitizeHttpUrl(raw: unknown, baseOrigin: string | null, fallback: null): string | null;
export function sanitizeHttpUrl(
  raw: unknown,
  baseOrigin: string | null = null,
  fallback: string | null = null,
): string | null {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;

  let parsed: URL;
  if (trimmed.startsWith("/")) {
    if (!baseOrigin || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      return fallback;
    }
    try {
      const base = new URL(baseOrigin);
      if (base.protocol !== "http:" && base.protocol !== "https:") return fallback;
      parsed = new URL(trimmed, base);
      if (parsed.origin !== base.origin) return fallback;
    } catch {
      return fallback;
    }
  } else {
    try {
      parsed = new URL(trimmed);
    } catch {
      return fallback;
    }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return fallback;
  }
  if (parsed.username || parsed.password) {
    return fallback;
  }
  return parsed.toString();
}

export function derivePublicEventStage(
  effectiveAt: string | number | null | undefined,
  upstreamStatus: string | undefined,
  nowMs: number,
): RadarEventStage {
  const status = String(upstreamStatus || "").toLowerCase();
  if (status === "completed" || status === "confirmed") {
    return "confirmed";
  }
  if (status === "in_progress" || status === "rolling_out" || status === "active") {
    return "rolling_out";
  }
  const effectiveMs = parseTimeMs(effectiveAt);
  if (effectiveMs !== null && nowMs >= effectiveMs) {
    return "rolling_out";
  }
  return "announced";
}

function extractRssSlug(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments.length > 0 ? segments[segments.length - 1] : "";
    return last.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  } catch {
    return "";
  }
}

function compactSummary(raw: unknown, maxLen = 220): string {
  const clean = String(raw || "")
    .replace(/https?:\/\/t\.co\/\S+/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function extractHandleFromUrl(url: string | null | undefined, fallback: string): string {
  if (!url) return fallback;
  const match = /^https?:\/\/(?:x|twitter)\.com\/([^/?#]+)/i.exec(url);
  if (match && match[1] && !["i", "intent", "search"].includes(match[1].toLowerCase())) {
    return `@${match[1]}`;
  }
  return fallback;
}

function normalizeProvider(raw: string | undefined, fallback: RadarProvider): RadarProvider {
  const text = (raw || "").toLowerCase();
  if (/\bclaude\b|\banthropic\b/.test(text)) return "claude";
  if (/\bantigravity\b|\bgemini\b/.test(text)) return "antigravity";
  if (/\bcodex\b|\bchatgpt\b|\bopenai\b/.test(text)) return "codex";
  return fallback;
}

function detectKind(text: string, rawKind?: string): RadarEventKind {
  const combined = `${rawKind || ""} ${text}`;
  if (BANKED_CREDIT_REGEX.test(combined) || /credit/i.test(rawKind || "")) return "banked_reset_credit";
  if (LIMIT_BOOST_REGEX.test(combined)) return "limit_boost";
  return "global_reset";
}

function detectScope(text: string, rawScope: string | undefined, kind: RadarEventKind): RadarWindowScope {
  if (kind === "banked_reset_credit") return "banked_credit";
  const combined = `${rawScope || ""} ${text}`;
  if (/\bweekly\b|\b7[- ]?day\b/i.test(combined) && !/\b5[- ]?h(?:our)?\b/i.test(combined)) return "weekly";
  if (/\b5[- ]?h(?:our)?\b/i.test(combined) && !/\bweekly\b|\b7[- ]?day\b/i.test(combined)) return "5h";
  return "all";
}

function normalizeHistoryStatus(raw: unknown): RadarHistoryStatus {
  const status = String(raw || "").toLowerCase();
  if (status === "completed") return "completed";
  if (status === "recorded") return "recorded";
  if (status === "missed" || status === "expired" || status === "superseded") return "missed";
  if (status === "active" || status === "in_progress" || status === "rolling_out") return "in_progress";
  return "scheduled";
}

export function normalizeResetBeaconHistory(body: unknown, limit = MAX_HISTORY_ITEMS): {
  entries: RadarHistoryEntry[];
  statusByPostId: Map<string, RadarHistoryStatus>;
} {
  const root = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const rawList = Array.isArray(root?.items) ? root.items : Array.isArray(body) ? body : [];

  const statusByPostId = new Map<string, RadarHistoryStatus>();
  const parsed: RadarHistoryEntry[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = String(obj.id || "").trim();
    if (!id) continue;

    const status = normalizeHistoryStatus(obj.status || obj.eventKind);
    statusByPostId.set(id, status);

    const quote = compactSummary(
      obj.operativeSentence || obj.classificationQuote || obj.summary || obj.summaryFull || "",
    );
    if (!quote) continue;

    const sources = Array.isArray(obj.sources) ? obj.sources : [];
    const firstSource =
      sources.find((s) => s && typeof s === "object" && typeof (s as Record<string, unknown>).url === "string") as
        | Record<string, unknown>
        | undefined;
    const sourceUrl = sanitizeHttpUrl(firstSource?.url, RESET_BEACON_ORIGIN, RESET_BEACON_ORIGIN);
    const evidenceRaw = typeof obj.evidenceUrl === "string" ? obj.evidenceUrl : null;
    const evidenceUrl = evidenceRaw ? sanitizeHttpUrl(evidenceRaw, RESET_BEACON_ORIGIN, null) : null;

    const announcedMs = parseTimeMs(obj.announcedAt) ?? parseTimeMs(obj.date) ?? 0;
    const kind = detectKind(quote, typeof obj.kind === "string" ? obj.kind : undefined);
    const provider = normalizeProvider(quote, "codex");
    const scope = detectScope(quote, typeof obj.scope === "string" ? obj.scope : undefined, kind);

    parsed.push({
      id: `codex:${id}`,
      provider,
      kind,
      scope,
      date:
        typeof obj.date === "string" && obj.date
          ? obj.date
          : announcedMs
            ? new Date(announcedMs).toISOString().slice(0, 10)
            : "",
      status,
      summary: quote,
      source_handle: extractHandleFromUrl(sourceUrl, "resetbeacon.com"),
      source_url: sourceUrl,
      evidence_url: evidenceUrl,
      announced_at: announcedMs ? new Date(announcedMs).toISOString() : "",
      target_at: parseTimeMs(obj.targetAt) ? new Date(parseTimeMs(obj.targetAt)!).toISOString() : null,
      resolved_at: parseTimeMs(obj.resolvedAt) ? new Date(parseTimeMs(obj.resolvedAt)!).toISOString() : null,
    });
  }

  parsed.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  return {
    entries: parsed.slice(0, limit),
    statusByPostId,
  };
}

export function normalizeResetBeaconAlerts(
  body: unknown,
  options: {
    nowMs: number;
    sourceId: string;
    sourceHandle: string;
    sourceUrl: string;
    statusByPostId?: Map<string, RadarHistoryStatus>;
  },
): RadarAnnouncement[] {
  const root = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const rawList = Array.isArray(root?.items) ? root.items : Array.isArray(body) ? body : [];
  const byEventKey = new Map<string, { event: RadarAnnouncement; sortMs: number }>();

  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    if (obj.withdrawn === true) continue;

    const postId = String(obj.postId || "").trim();
    const historyStatus = postId ? options.statusByPostId?.get(postId) : undefined;
    if (historyStatus === "missed" || historyStatus === "completed") continue;

    const announcedMs =
      parseTimeMs(obj.sourcePublishedAt) ?? parseTimeMs(obj.publishedAt) ?? parseTimeMs(obj.targetAt);
    if (announcedMs === null || options.nowMs - announcedMs > MAX_ACTIVE_AGE_MS) continue;

    const effectiveMs = parseTimeMs(obj.targetAt) ?? announcedMs;
    const expiresMs = Math.max(effectiveMs, announcedMs) + DEFAULT_EVENT_TTL_MS;
    if (options.nowMs > expiresMs) continue;

    const summary = compactSummary(obj.classificationQuote || obj.summary || obj.title || "");
    if (!summary) continue;

    const rawTitle = compactSummary(obj.title || "", 90);
    const kind = detectKind(`${rawTitle} ${summary}`);
    const provider = normalizeProvider(`${rawTitle} ${summary}`, "codex");
    const scope = detectScope(summary, undefined, kind);
    const fallbackSourceUrl = sanitizeHttpUrl(options.sourceUrl, null, RESET_BEACON_ORIGIN);
    const sourceUrl = sanitizeHttpUrl(obj.sourceUrl, fallbackSourceUrl, fallbackSourceUrl);
    const eventKey = String(obj.eventId || postId || obj.id || "").trim();
    if (!eventKey) continue;

    const title =
      kind === "banked_reset_credit"
        ? "Codex Banked Reset Credit"
        : rawTitle || "Codex Quota Reset";
    const upstreamStatus = historyStatus || (typeof obj.state === "string" ? obj.state : undefined);
    const effectiveIso = new Date(effectiveMs).toISOString();

    const announcement: RadarAnnouncement = {
      id: `${options.sourceId}:${eventKey}`,
      provider,
      kind,
      scope,
      title,
      summary,
      source_id: options.sourceId,
      source_handle: extractHandleFromUrl(sourceUrl, options.sourceHandle),
      source_url: sourceUrl,
      announced_at: new Date(announcedMs).toISOString(),
      effective_at: effectiveIso,
      expires_at: new Date(expiresMs).toISOString(),
      stage: derivePublicEventStage(effectiveMs, upstreamStatus, options.nowMs),
      upstream_status: upstreamStatus,
    };

    const existing = byEventKey.get(eventKey);
    if (!existing || announcedMs >= existing.sortMs) {
      byEventKey.set(eventKey, { event: announcement, sortMs: announcedMs });
    }
  }

  return Array.from(byEventKey.values())
    .map((entry) => entry.event)
    .sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
}

function extractXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]).trim() : "";
}

export function parseClaudeResetsRss(
  xmlText: string,
  options: { nowMs: number; sourceId?: string; sourceUrl?: string },
): { events: RadarAnnouncement[]; history: RadarHistoryEntry[] } {
  const sourceId = options.sourceId || "claude-resets";
  const fallbackUrl = sanitizeHttpUrl(options.sourceUrl, null, CLAUDE_RESETS_ORIGIN);
  const events: RadarAnnouncement[] = [];
  const history: RadarHistoryEntry[] = [];

  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const title = compactSummary(extractXmlTag(block, "title"), 100);
    const description = compactSummary(extractXmlTag(block, "description"), 220);
    const category = compactSummary(extractXmlTag(block, "category"), 60);
    const rawLink = extractXmlTag(block, "link") || extractXmlTag(block, "guid");
    const link = sanitizeHttpUrl(rawLink, fallbackUrl, fallbackUrl);
    const pubDate = extractXmlTag(block, "pubDate");
    const announcedMs = parseTimeMs(pubDate);
    if (!title && !description) continue;
    if (announcedMs === null) continue;

    const announcedIso = new Date(announcedMs).toISOString();
    const date = announcedIso.slice(0, 10);
    const kind = detectKind(`${title} ${description}`, category);
    const scope = detectScope(`${title} ${description}`, category, kind);
    const handle = extractHandleFromUrl(link, "claude-resets.com");
    const slug = extractRssSlug(link);
    const itemKey = slug ? `${slug}:${announcedMs}` : `item:${announcedMs}`;
    const summary = description || title;

    history.push({
      id: `claude:${itemKey}`,
      provider: "claude",
      kind,
      scope,
      date,
      status: "completed",
      title,
      summary,
      source_handle: handle,
      source_url: link,
      evidence_url: fallbackUrl,
      announced_at: announcedIso,
      target_at: null,
      resolved_at: announcedIso,
    });

    if (options.nowMs <= announcedMs + DEFAULT_EVENT_TTL_MS && options.nowMs >= announcedMs - 60_000) {
      events.push({
        id: `${sourceId}:${itemKey}`,
        provider: "claude",
        kind,
        scope,
        title: title || "Claude Code Quota Reset",
        summary,
        source_id: sourceId,
        source_handle: handle,
        source_url: link,
        announced_at: announcedIso,
        effective_at: announcedIso,
        expires_at: new Date(announcedMs + DEFAULT_EVENT_TTL_MS).toISOString(),
        stage: derivePublicEventStage(announcedMs, "completed", options.nowMs),
        upstream_status: "completed",
      });
    }
  }

  history.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  events.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  return { events, history };
}

function detectAntigravityScope(models: unknown, text: string): RadarWindowScope {
  const modelList = Array.isArray(models)
    ? models.map((m) => String(m || "").trim()).filter(Boolean)
    : [];
  if (modelList.some((m) => /^all\b/i.test(m) || /\bclaude\b/i.test(m))) return "all";
  if (modelList.length > 0 || /\bgemini\b|\bneon\b|\bhelium\b|\bcarbon\b|\bhydrogen\b|\bargon\b/i.test(text)) {
    return "gemini_pool";
  }
  return "all";
}

function formatAntigravityTitle(models: unknown): string {
  const clean = (Array.isArray(models) ? models : [])
    .map((m) => String(m || "").trim())
    .filter((m) => m && !/^all models$/i.test(m));
  if (clean.length === 0) return "Antigravity Quota Reset";
  return `Antigravity Quota Reset (${clean.slice(0, 3).join(", ")})`;
}

export function normalizeAntigravityResets(
  body: unknown,
  options: { nowMs: number; sourceId?: string; sourceUrl?: string },
): { events: RadarAnnouncement[]; history: RadarHistoryEntry[] } {
  const sourceId = options.sourceId || "antigravity-resets";
  const fallbackUrl = sanitizeHttpUrl(options.sourceUrl, null, ANTIGRAVITY_RESETS_ORIGIN);
  const rawList = Array.isArray((body as { resets?: unknown[] } | null)?.resets)
    ? ((body as { resets: unknown[] }).resets)
    : Array.isArray(body)
      ? body
      : [];
  const events: RadarAnnouncement[] = [];
  const history: RadarHistoryEntry[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawId = String(obj.id || obj.tweetId || "").trim();
    const announcedMs = parseTimeMs(obj.timestamp);
    if (!rawId || announcedMs === null) continue;

    const summaryObj = obj.summary && typeof obj.summary === "object" ? (obj.summary as Record<string, unknown>) : null;
    const quote = compactSummary(String(obj.quoteText || summaryObj?.en || ""));
    if (!quote) continue;

    const announcedIso = new Date(announcedMs).toISOString();
    const date = announcedIso.slice(0, 10);
    const kind = detectKind(quote, typeof obj.type === "string" ? obj.type : "");
    const scope = detectAntigravityScope(obj.models, quote);
    const sourceUrl = sanitizeHttpUrl(obj.url, fallbackUrl, fallbackUrl);
    const rawHandle = typeof obj.authorHandle === "string" && obj.authorHandle.trim() ? obj.authorHandle.trim() : "";
    const handle = rawHandle
      ? rawHandle.startsWith("@")
        ? rawHandle
        : `@${rawHandle}`
      : extractHandleFromUrl(sourceUrl, "antigravity-resets.com");
    const title = formatAntigravityTitle(obj.models);

    history.push({
      id: `antigravity:${rawId}`,
      provider: "antigravity",
      kind,
      scope,
      date,
      status: "completed",
      title,
      summary: quote,
      source_handle: handle,
      source_url: sourceUrl,
      evidence_url: fallbackUrl,
      announced_at: announcedIso,
      target_at: null,
      resolved_at: announcedIso,
    });

    if (options.nowMs <= announcedMs + DEFAULT_EVENT_TTL_MS && options.nowMs >= announcedMs - 60_000) {
      events.push({
        id: `${sourceId}:${rawId}`,
        provider: "antigravity",
        kind,
        scope,
        title,
        summary: quote,
        source_id: sourceId,
        source_handle: handle,
        source_url: sourceUrl,
        announced_at: announcedIso,
        effective_at: announcedIso,
        expires_at: new Date(announcedMs + DEFAULT_EVENT_TTL_MS).toISOString(),
        stage: derivePublicEventStage(announcedMs, "completed", options.nowMs),
        upstream_status: "completed",
      });
    }
  }

  history.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  events.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  return { events, history };
}

async function fetchWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  accept: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; text: string; json: unknown; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: accept,
        "User-Agent": "TokenTracker-ResetRadar/1.0 (+https://www.tokentracker.cc)",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return { ok: false, status: response.status, text: "", json: null, error: `HTTP ${response.status}` };
    }
    const text = await response.text();
    let json: unknown = null;
    if (accept.includes("json")) {
      try {
        json = JSON.parse(text);
      } catch {
        return { ok: false, status: response.status, text, json: null, error: "Invalid JSON" };
      }
    }
    return { ok: true, status: response.status, text, json, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network error";
    return { ok: false, status: 0, text: "", json: null, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function collectResetRadarPayload(options?: {
  fetchImpl?: typeof fetch;
  nowMs?: number;
  sources?: readonly RadarSourceDefinition[];
}): Promise<ResetRadarPayload> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const nowMs = options?.nowMs ?? Date.now();
  const sources = options?.sources ?? RADAR_SOURCES;
  const checkedAt = new Date(nowMs).toISOString();

  const settled = await Promise.all(
    sources.map(async (source) => {
      const safeSourceUrl = sanitizeHttpUrl(source.url, null, RESET_BEACON_ORIGIN);
      try {
        if (source.kind === "reset_beacon") {
          const [alertsRes, historyRes] = await Promise.all([
            fetchWithTimeout(source.alertsUrl!, fetchImpl, "application/json", PROBE_TIMEOUT_MS),
            fetchWithTimeout(source.historyUrl!, fetchImpl, "application/json", PROBE_TIMEOUT_MS),
          ]);
          let historyOk = historyRes.ok;
          let alertsOk = alertsRes.ok;
          let parseError: string | null = null;
          let historyParsed: { entries: RadarHistoryEntry[]; statusByPostId: Map<string, RadarHistoryStatus> } = {
            entries: [],
            statusByPostId: new Map<string, RadarHistoryStatus>(),
          };
          if (historyOk && historyRes.json) {
            try {
              historyParsed = normalizeResetBeaconHistory(historyRes.json, MAX_HISTORY_ITEMS);
            } catch (err) {
              historyOk = false;
              parseError = err instanceof Error ? err.message : "Parse error";
            }
          }
          let events: RadarAnnouncement[] = [];
          if (alertsOk && alertsRes.json) {
            try {
              events = normalizeResetBeaconAlerts(alertsRes.json, {
                nowMs,
                sourceId: source.id,
                sourceHandle: source.handle,
                sourceUrl: safeSourceUrl,
                statusByPostId: historyParsed.statusByPostId,
              });
            } catch (err) {
              alertsOk = false;
              parseError = parseError || (err instanceof Error ? err.message : "Parse error");
            }
          }
          const ok = alertsOk || historyOk;
          const error = ok ? null : alertsRes.error || historyRes.error || parseError || "Unavailable";
          return {
            health: {
              id: source.id,
              provider: source.provider,
              label: source.label,
              handle: source.handle,
              url: safeSourceUrl,
              ok,
              checked_at: checkedAt,
              error,
            } as RadarSourceHealth,
            events,
            history: historyParsed.entries,
          };
        }

        if (source.kind === "antigravity_resets") {
          const jsonRes = await fetchWithTimeout(
            source.feedUrl!,
            fetchImpl,
            "application/json",
            PROBE_TIMEOUT_MS,
          );
          let ok = jsonRes.ok;
          let error = jsonRes.error;
          let parsed: { events: RadarAnnouncement[]; history: RadarHistoryEntry[] } = { events: [], history: [] };
          if (ok && jsonRes.json) {
            try {
              parsed = normalizeAntigravityResets(jsonRes.json, {
                nowMs,
                sourceId: source.id,
                sourceUrl: safeSourceUrl,
              });
            } catch (err) {
              ok = false;
              error = err instanceof Error ? err.message : "Parse error";
            }
          }
          return {
            health: {
              id: source.id,
              provider: source.provider,
              label: source.label,
              handle: source.handle,
              url: safeSourceUrl,
              ok,
              checked_at: checkedAt,
              error,
            } as RadarSourceHealth,
            events: parsed.events,
            history: parsed.history,
          };
        }

        const rssRes = await fetchWithTimeout(
          source.feedUrl!,
          fetchImpl,
          "application/rss+xml, application/xml, text/xml",
          PROBE_TIMEOUT_MS,
        );
        let ok = rssRes.ok;
        let error = rssRes.error;
        let parsed: { events: RadarAnnouncement[]; history: RadarHistoryEntry[] } = { events: [], history: [] };
        if (ok && rssRes.text) {
          try {
            parsed = parseClaudeResetsRss(rssRes.text, {
              nowMs,
              sourceId: source.id,
              sourceUrl: safeSourceUrl,
            });
          } catch (err) {
            ok = false;
            error = err instanceof Error ? err.message : "Parse error";
          }
        }
        return {
          health: {
            id: source.id,
            provider: source.provider,
            label: source.label,
            handle: source.handle,
            url: safeSourceUrl,
            ok,
            checked_at: checkedAt,
            error,
          } as RadarSourceHealth,
          events: parsed.events,
          history: parsed.history,
        };
      } catch (err) {
        return {
          health: {
            id: source.id,
            provider: source.provider,
            label: source.label,
            handle: source.handle,
            url: safeSourceUrl,
            ok: false,
            checked_at: checkedAt,
            error: err instanceof Error ? err.message : "Source error",
          } as RadarSourceHealth,
          events: [] as RadarAnnouncement[],
          history: [] as RadarHistoryEntry[],
        };
      }
    }),
  );

  const sourceHealthList = settled.map((row) => row.health);
  const dedupedEvents = new Map<string, RadarAnnouncement>();
  const dedupedHistory = new Map<string, RadarHistoryEntry>();

  for (const row of settled) {
    for (const ev of row.events) {
      if (!dedupedEvents.has(ev.id)) dedupedEvents.set(ev.id, ev);
    }
    for (const item of row.history) {
      if (!dedupedHistory.has(item.id)) dedupedHistory.set(item.id, item);
    }
  }

  const events = Array.from(dedupedEvents.values()).sort(
    (a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0),
  );
  const history = Array.from(dedupedHistory.values())
    .sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0))
    .slice(0, MAX_HISTORY_ITEMS);
  const healthySources = sourceHealthList.filter((s) => s.ok).length;

  return {
    schema_version: 1,
    fetched_at: checkedAt,
    refresh_interval_seconds: CACHE_MAX_AGE_SECONDS,
    healthy_sources: healthySources,
    total_sources: sourceHealthList.length,
    upstream_ok: healthySources > 0,
    sources: sourceHealthList,
    events,
    history,
  };
}

export async function dispatchResetRadar(
  request: Request,
  _env: Env,
  ctx?: ExecutionContext,
  options?: { fetchImpl?: typeof fetch; nowMs?: number },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (
    url.pathname !== "/functions/tokentracker-reset-radar" &&
    url.pathname !== "/tokentracker-reset-radar"
  ) {
    return null;
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== "GET") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: CORS_HEADERS },
    );
  }

  const bypassCache =
    url.searchParams.get("refresh") === "1" ||
    /no-cache|no-store/i.test(request.headers.get("Cache-Control") ?? "");
  const cache = !bypassCache && typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(new URL("/.tt-cache/reset-radar-v4", url));

  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached?.status === 200) {
        return new Response(cached.body, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${CACHE_MAX_AGE_SECONDS}, stale-while-revalidate=900`,
            "X-Reset-Radar-Cache": "hit",
          },
        });
      }
    } catch {
      // Ignore cache errors and fall through to live collection.
    }
  }

  const payload = await collectResetRadarPayload(options);
  const body = JSON.stringify(payload);
  const isHealthy = payload.healthy_sources > 0;

  if (isHealthy && cache && ctx) {
    ctx.waitUntil(
      cache
        .put(
          cacheKey,
          new Response(body, {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": `public, max-age=${CACHE_MAX_AGE_SECONDS}`,
            },
          }),
        )
        .catch(() => void 0),
    );
  }

  return new Response(body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": isHealthy
        ? `public, max-age=${CACHE_MAX_AGE_SECONDS}, stale-while-revalidate=900`
        : "no-store",
      "X-Reset-Radar-Cache": isHealthy ? "miss" : "bypass",
    },
  });
}
