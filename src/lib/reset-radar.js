"use strict";

/**
 * Local Reset Radar client + Two-Stage Read-Only Verification Engine.
 *
 * Fetches real, source-backed reset alerts and history via the TokenTracker
 * edge endpoint, automatically falling back to direct public sources:
 * - Reset Beacon (Codex): https://resetbeacon.com/api/alerts & /api/history
 * - Claude Resets (Claude Code): https://claude-resets.com/rss.xml
 *
 * Strictly read-only: never consumes any reset credit or uploads local credentials.
 */

const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomicSync } = require("./atomic-json");

const DEFAULT_RADAR_URL = "https://api.tokentracker.cc/functions/tokentracker-reset-radar";
const RESET_BEACON_ORIGIN = "https://resetbeacon.com";
const RESET_BEACON_ALERTS_URL = `${RESET_BEACON_ORIGIN}/api/alerts`;
const RESET_BEACON_HISTORY_URL = `${RESET_BEACON_ORIGIN}/api/history`;
const CLAUDE_RESETS_ORIGIN = "https://claude-resets.com";
const CLAUDE_RESETS_RSS_URL = `${CLAUDE_RESETS_ORIGIN}/rss.xml`;
const ANTIGRAVITY_RESETS_ORIGIN = "https://antigravity-resets.com";
const ANTIGRAVITY_RESETS_URL = `${ANTIGRAVITY_RESETS_ORIGIN}/api/v1/resets`;

const DISK_CACHE_VERSION = 3;
const RADAR_CACHE_TTL_MS = 5 * 60 * 1000;
const WORKER_404_BACKOFF_MS = 30 * 60 * 1000;
const WORKER_TIMEOUT_MS = 3_500;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_ACTIVE_AGE_MS = 72 * 60 * 60 * 1000;
const DEFAULT_EVENT_TTL_MS = 48 * 60 * 60 * 1000;
const MAX_HISTORY_ITEMS = 220;
const MIN_QUOTA_DROP_PERCENT = 5;
const RESET_ADVANCE_TOLERANCE_MS = 60 * 1000;

const BANKED_CREDIT_REGEX =
  /\b(banked(?:\s+\w+)?\s+resets?|reset credits?|reset cards?|credit(?:s)? to reset|redeem(?:able)? resets?)\b/i;
const LIMIT_BOOST_REGEX = /\b(limit change|2x|double|boost|raised usage|extra usage)\b/i;

const PUBLIC_SOURCES_FALLBACK = [
  {
    id: "reset-beacon",
    provider: "codex",
    label: "Reset Beacon",
    handle: "resetbeacon.com",
    url: RESET_BEACON_ORIGIN,
  },
  {
    id: "claude-resets",
    provider: "claude",
    label: "Claude Resets",
    handle: "claude-resets.com",
    url: CLAUDE_RESETS_ORIGIN,
  },
  {
    id: "antigravity-resets",
    provider: "antigravity",
    label: "Antigravity Resets",
    handle: "antigravity-resets.com",
    url: ANTIGRAVITY_RESETS_ORIGIN,
  },
];

let cachedFeed = { data: null, expiresAtMs: 0, url: "" };
let workerBackoffByUrl = new Map();
let inFlightByUrl = new Map();
let inFlightForceByUrl = new Map();
let fetchSeq = 0;
let lastAppliedSeqByUrl = new Map();
let cacheEpoch = 0;

const XML_NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

function parseTimeMs(value) {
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

function decodeXmlEntities(raw) {
  return String(raw || "").replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>|&(?:(amp|lt|gt|quot|apos)|#x([0-9a-fA-F]+)|#(\d+));/g,
    (match, cdata, named, hex, dec) => {
      if (cdata !== undefined) return cdata;
      if (named) return XML_NAMED_ENTITIES[named];
      const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      return match;
    },
  );
}

function compactSummary(raw, maxLen = 220) {
  const clean = String(raw || "")
    .replace(/https?:\/\/t\.co\/\S+/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function sanitizeHttpUrl(raw, baseOrigin = null, fallback = null) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return fallback;

  let parsed;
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

function extractRssSlug(url) {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments.length > 0 ? segments[segments.length - 1] : "";
    return last.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  } catch {
    return "";
  }
}

function defaultOriginForProvider(provider) {
  if (provider === "claude") return CLAUDE_RESETS_ORIGIN;
  if (provider === "antigravity") return ANTIGRAVITY_RESETS_ORIGIN;
  return RESET_BEACON_ORIGIN;
}

function extractHandleFromUrl(url, fallback) {
  if (!url) return fallback;
  const match = /^https?:\/\/(?:x|twitter)\.com\/([^/?#]+)/i.exec(url);
  if (match && match[1] && !["i", "intent", "search"].includes(match[1].toLowerCase())) {
    return `@${match[1]}`;
  }
  return fallback;
}

function normalizeProvider(raw, fallback = "codex") {
  const text = String(raw || "").toLowerCase();
  if (/\bclaude\b|\banthropic\b/.test(text)) return "claude";
  if (/\bantigravity\b|\bgemini\b/.test(text)) return "antigravity";
  if (/\bcodex\b|\bchatgpt\b|\bopenai\b/.test(text)) return "codex";
  return fallback;
}

function detectKind(text, rawKind = "") {
  const combined = `${rawKind} ${text}`;
  if (BANKED_CREDIT_REGEX.test(combined) || /credit/i.test(rawKind)) return "banked_reset_credit";
  if (LIMIT_BOOST_REGEX.test(combined)) return "limit_boost";
  return "global_reset";
}

function detectScope(text, rawScope, kind) {
  if (kind === "banked_reset_credit") return "banked_credit";
  const combined = `${rawScope || ""} ${text}`;
  if (/\bweekly\b|\b7[- ]?day\b/i.test(combined) && !/\b5[- ]?h(?:our)?\b/i.test(combined)) return "weekly";
  if (/\b5[- ]?h(?:our)?\b/i.test(combined) && !/\bweekly\b|\b7[- ]?day\b/i.test(combined)) return "5h";
  return "all";
}

function normalizeHistoryStatus(raw) {
  const status = String(raw || "").toLowerCase();
  if (status === "completed") return "completed";
  if (status === "recorded") return "recorded";
  if (status === "missed" || status === "expired" || status === "superseded") return "missed";
  if (status === "active" || status === "in_progress" || status === "rolling_out") return "in_progress";
  return "scheduled";
}

function normalizeResetBeaconHistory(body, limit = MAX_HISTORY_ITEMS) {
  const rawList = Array.isArray(body?.items) ? body.items : Array.isArray(body) ? body : [];
  const statusByPostId = new Map();
  const entries = [];

  for (const obj of rawList) {
    if (!obj || typeof obj !== "object") continue;
    const id = String(obj.id || "").trim();
    if (!id) continue;

    const status = normalizeHistoryStatus(obj.status || obj.eventKind);
    statusByPostId.set(id, status);

    const summary = compactSummary(
      obj.operativeSentence || obj.classificationQuote || obj.summary || obj.summaryFull || "",
    );
    if (!summary) continue;

    const sources = Array.isArray(obj.sources) ? obj.sources : [];
    const firstSource = sources.find((s) => s && typeof s.url === "string");
    const sourceUrl = sanitizeHttpUrl(firstSource?.url, RESET_BEACON_ORIGIN, RESET_BEACON_ORIGIN);
    const evidenceRaw = typeof obj.evidenceUrl === "string" ? obj.evidenceUrl : null;
    const evidenceUrl = evidenceRaw ? sanitizeHttpUrl(evidenceRaw, RESET_BEACON_ORIGIN, null) : null;

    const announcedMs = parseTimeMs(obj.announcedAt) ?? parseTimeMs(obj.date) ?? 0;
    const kind = detectKind(summary, typeof obj.kind === "string" ? obj.kind : "");
    const provider = normalizeProvider(summary, "codex");
    const scope = detectScope(summary, obj.scope, kind);
    const targetMs = parseTimeMs(obj.targetAt);
    const resolvedMs = parseTimeMs(obj.resolvedAt);

    entries.push({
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
      summary,
      source_handle: extractHandleFromUrl(sourceUrl, "resetbeacon.com"),
      source_url: sourceUrl,
      evidence_url: evidenceUrl,
      announced_at: announcedMs ? new Date(announcedMs).toISOString() : "",
      target_at: targetMs ? new Date(targetMs).toISOString() : null,
      resolved_at: resolvedMs ? new Date(resolvedMs).toISOString() : null,
    });
  }

  entries.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  return {
    entries: entries.slice(0, limit),
    statusByPostId,
  };
}

function normalizeResetBeaconAlerts(body, { nowMs, statusByPostId }) {
  const rawList = Array.isArray(body?.items) ? body.items : Array.isArray(body) ? body : [];
  const byEventKey = new Map();

  for (const obj of rawList) {
    if (!obj || typeof obj !== "object" || obj.withdrawn === true) continue;

    const postId = String(obj.postId || "").trim();
    const historyStatus = postId ? statusByPostId?.get(postId) : undefined;
    if (historyStatus === "missed" || historyStatus === "completed") continue;

    const announcedMs =
      parseTimeMs(obj.sourcePublishedAt) ?? parseTimeMs(obj.publishedAt) ?? parseTimeMs(obj.targetAt);
    if (announcedMs === null || nowMs - announcedMs > MAX_ACTIVE_AGE_MS) continue;

    const effectiveMs = parseTimeMs(obj.targetAt) ?? announcedMs;
    const expiresMs = Math.max(effectiveMs, announcedMs) + DEFAULT_EVENT_TTL_MS;
    if (nowMs > expiresMs) continue;

    const summary = compactSummary(obj.classificationQuote || obj.summary || obj.title || "");
    if (!summary) continue;

    const rawTitle = compactSummary(obj.title || "", 90);
    const kind = detectKind(`${rawTitle} ${summary}`);
    const provider = normalizeProvider(`${rawTitle} ${summary}`, "codex");
    const scope = detectScope(summary, undefined, kind);
    const sourceUrl = sanitizeHttpUrl(obj.sourceUrl, RESET_BEACON_ORIGIN, RESET_BEACON_ORIGIN);
    const eventKey = String(obj.eventId || postId || obj.id || "").trim();
    if (!eventKey) continue;

    const title = kind === "banked_reset_credit" ? "Codex Banked Reset Credit" : rawTitle || "Codex Quota Reset";
    const announcement = {
      id: `reset-beacon:${eventKey}`,
      provider,
      kind,
      scope,
      title,
      summary,
      source_id: "reset-beacon",
      source_handle: extractHandleFromUrl(sourceUrl, "resetbeacon.com"),
      source_url: sourceUrl,
      announced_at: new Date(announcedMs).toISOString(),
      effective_at: new Date(effectiveMs).toISOString(),
      expires_at: new Date(expiresMs).toISOString(),
      upstream_status: historyStatus || (typeof obj.state === "string" ? obj.state : undefined),
    };

    const existing = byEventKey.get(eventKey);
    if (!existing || announcedMs >= existing.sortMs) {
      byEventKey.set(eventKey, { event: announcement, sortMs: announcedMs });
    }
  }

  return Array.from(byEventKey.values())
    .map((e) => e.event)
    .sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
}

function extractXmlTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]).trim() : "";
}

function parseClaudeResetsRss(xmlText, { nowMs }) {
  const events = [];
  const history = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(String(xmlText || ""))) !== null) {
    const block = match[1];
    const title = compactSummary(extractXmlTag(block, "title"), 100);
    const description = compactSummary(extractXmlTag(block, "description"), 220);
    const category = compactSummary(extractXmlTag(block, "category"), 60);
    const rawLink = extractXmlTag(block, "link") || extractXmlTag(block, "guid");
    const link = sanitizeHttpUrl(rawLink, CLAUDE_RESETS_ORIGIN, CLAUDE_RESETS_ORIGIN);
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
      evidence_url: CLAUDE_RESETS_ORIGIN,
      announced_at: announcedIso,
      target_at: null,
      resolved_at: announcedIso,
    });

    if (nowMs <= announcedMs + DEFAULT_EVENT_TTL_MS && nowMs >= announcedMs - 60_000) {
      events.push({
        id: `claude-resets:${itemKey}`,
        provider: "claude",
        kind,
        scope,
        title: title || "Claude Code Quota Reset",
        summary,
        source_id: "claude-resets",
        source_handle: handle,
        source_url: link,
        announced_at: announcedIso,
        effective_at: announcedIso,
        expires_at: new Date(announcedMs + DEFAULT_EVENT_TTL_MS).toISOString(),
        upstream_status: "completed",
      });
    }
  }

  history.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  events.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  return { events, history };
}

function detectAntigravityScope(models, text) {
  const modelList = Array.isArray(models) ? models.map((m) => String(m || "").trim()).filter(Boolean) : [];
  if (modelList.some((m) => /^all\b/i.test(m) || /\bclaude\b/i.test(m))) return "all";
  if (modelList.length > 0 || /\bgemini\b|\bneon\b|\bhelium\b|\bcarbon\b|\bhydrogen\b|\bargon\b/i.test(text)) {
    return "gemini_pool";
  }
  return "all";
}

function formatAntigravityTitle(models) {
  const clean = (Array.isArray(models) ? models : [])
    .map((m) => String(m || "").trim())
    .filter((m) => m && !/^all models$/i.test(m));
  if (clean.length === 0) return "Antigravity Quota Reset";
  return `Antigravity Quota Reset (${clean.slice(0, 3).join(", ")})`;
}

function normalizeAntigravityResets(body, { nowMs }) {
  const rawList = Array.isArray(body?.resets) ? body.resets : Array.isArray(body) ? body : [];
  const events = [];
  const history = [];

  for (const obj of rawList) {
    if (!obj || typeof obj !== "object") continue;
    const rawId = String(obj.id || obj.tweetId || "").trim();
    const announcedMs = parseTimeMs(obj.timestamp);
    if (!rawId || announcedMs === null) continue;

    const quote = compactSummary(obj.quoteText || obj.summary?.en || "");
    if (!quote) continue;

    const announcedIso = new Date(announcedMs).toISOString();
    const date = announcedIso.slice(0, 10);
    const models = Array.isArray(obj.models) ? obj.models : [];
    const kind = detectKind(quote, typeof obj.type === "string" ? obj.type : "");
    const scope = detectAntigravityScope(models, quote);
    const sourceUrl = sanitizeHttpUrl(obj.url, ANTIGRAVITY_RESETS_ORIGIN, ANTIGRAVITY_RESETS_ORIGIN);
    const rawHandle = typeof obj.authorHandle === "string" && obj.authorHandle.trim() ? obj.authorHandle.trim() : "";
    const handle = rawHandle
      ? rawHandle.startsWith("@")
        ? rawHandle
        : `@${rawHandle}`
      : extractHandleFromUrl(sourceUrl, "antigravity-resets.com");
    const title = formatAntigravityTitle(models);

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
      evidence_url: ANTIGRAVITY_RESETS_ORIGIN,
      announced_at: announcedIso,
      target_at: null,
      resolved_at: announcedIso,
    });

    if (nowMs <= announcedMs + DEFAULT_EVENT_TTL_MS && nowMs >= announcedMs - 60_000) {
      events.push({
        id: `antigravity-resets:${rawId}`,
        provider: "antigravity",
        kind,
        scope,
        title,
        summary: quote,
        source_id: "antigravity-resets",
        source_handle: handle,
        source_url: sourceUrl,
        announced_at: announcedIso,
        effective_at: announcedIso,
        expires_at: new Date(announcedMs + DEFAULT_EVENT_TTL_MS).toISOString(),
        upstream_status: "completed",
      });
    }
  }

  history.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  events.sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0));
  return { events, history };
}

async function fetchRemote(url, fetchImpl, accept = "application/json", timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: accept,
        "User-Agent": "TokenTracker-ResetRadar/1.0 (+https://www.tokentracker.cc)",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      response.body?.cancel?.().catch(() => {});
      return { ok: false, status: response.status, body: null, text: "", error: `HTTP ${response.status}` };
    }
    if (accept.includes("json")) {
      const body = typeof response.json === "function" ? await response.json() : JSON.parse(await response.text());
      return { ok: true, status: response.status, body, text: "", error: null };
    }
    const text = typeof response.text === "function" ? await response.text() : "";
    return { ok: true, status: response.status, body: null, text, error: null };
  } catch (err) {
    return { ok: false, status: 0, body: null, text: "", error: err?.message || "Unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDirectPublicFeeds({ fetchImpl = fetch, nowMs = Date.now() }) {
  const checkedAt = new Date(nowMs).toISOString();
  const [alertsRes, historyRes, claudeRssRes, antigravityRes] = await Promise.all([
    fetchRemote(RESET_BEACON_ALERTS_URL, fetchImpl, "application/json"),
    fetchRemote(RESET_BEACON_HISTORY_URL, fetchImpl, "application/json"),
    fetchRemote(CLAUDE_RESETS_RSS_URL, fetchImpl, "application/rss+xml, application/xml, text/xml"),
    fetchRemote(ANTIGRAVITY_RESETS_URL, fetchImpl, "application/json"),
  ]);

  let historyOk = historyRes.ok;
  let alertsOk = alertsRes.ok;
  let claudeOk = claudeRssRes.ok;
  let antigravityOk = antigravityRes.ok;
  let codexParseError = null;
  let claudeParseError = null;
  let antigravityParseError = null;

  let codexHistory = { entries: [], statusByPostId: new Map() };
  if (historyOk && historyRes.body) {
    try {
      codexHistory = normalizeResetBeaconHistory(historyRes.body, MAX_HISTORY_ITEMS);
    } catch (err) {
      historyOk = false;
      codexParseError = err?.message || "Parse error";
    }
  }

  let codexEvents = [];
  if (alertsOk && alertsRes.body) {
    try {
      codexEvents = normalizeResetBeaconAlerts(alertsRes.body, {
        nowMs,
        statusByPostId: codexHistory.statusByPostId,
      });
    } catch (err) {
      alertsOk = false;
      codexParseError = codexParseError || err?.message || "Parse error";
    }
  }

  let claudeParsed = { events: [], history: [] };
  if (claudeOk && claudeRssRes.text) {
    try {
      claudeParsed = parseClaudeResetsRss(claudeRssRes.text, { nowMs });
    } catch (err) {
      claudeOk = false;
      claudeParseError = err?.message || "Parse error";
    }
  }

  let antigravityParsed = { events: [], history: [] };
  if (antigravityOk && antigravityRes.body) {
    try {
      antigravityParsed = normalizeAntigravityResets(antigravityRes.body, { nowMs });
    } catch (err) {
      antigravityOk = false;
      antigravityParseError = err?.message || "Parse error";
    }
  }

  const codexOk = alertsOk || historyOk;
  if (!codexOk && !claudeOk && !antigravityOk) {
    return {
      ok: false,
      error:
        alertsRes.error ||
        historyRes.error ||
        codexParseError ||
        claudeRssRes.error ||
        claudeParseError ||
        antigravityRes.error ||
        antigravityParseError ||
        "Unavailable",
      data: null,
    };
  }

  const dedupedEvents = new Map();
  for (const ev of [...codexEvents, ...claudeParsed.events, ...antigravityParsed.events]) {
    if (ev?.id && !dedupedEvents.has(ev.id)) dedupedEvents.set(ev.id, ev);
  }
  const dedupedHistory = new Map();
  for (const item of [...codexHistory.entries, ...claudeParsed.history, ...antigravityParsed.history]) {
    if (item?.id && !dedupedHistory.has(item.id)) dedupedHistory.set(item.id, item);
  }

  const events = Array.from(dedupedEvents.values()).sort(
    (a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0),
  );
  const history = Array.from(dedupedHistory.values())
    .sort((a, b) => (parseTimeMs(b.announced_at) ?? 0) - (parseTimeMs(a.announced_at) ?? 0))
    .slice(0, MAX_HISTORY_ITEMS);

  const sources = [
    {
      ...PUBLIC_SOURCES_FALLBACK[0],
      ok: codexOk,
      checked_at: checkedAt,
      error: codexOk ? null : alertsRes.error || historyRes.error || codexParseError || "Unavailable",
    },
    {
      ...PUBLIC_SOURCES_FALLBACK[1],
      ok: claudeOk,
      checked_at: checkedAt,
      error: claudeOk ? null : claudeRssRes.error || claudeParseError || "Unavailable",
    },
    {
      ...PUBLIC_SOURCES_FALLBACK[2],
      ok: antigravityOk,
      checked_at: checkedAt,
      error: antigravityOk ? null : antigravityRes.error || antigravityParseError || "Unavailable",
    },
  ];

  return {
    ok: true,
    error: null,
    data: {
      schema_version: 1,
      fetched_at: checkedAt,
      refresh_interval_seconds: 300,
      healthy_sources: sources.filter((s) => s.ok).length,
      total_sources: sources.length,
      sources,
      events,
      history,
      upstream_ok: true,
      upstream_error: null,
      source_mode: "direct",
    },
  };
}

/**
 * Extracts a normalized, credential-free snapshot of the local account windows
 * and Codex banked reset-credit count for read-only two-stage verification.
 */
function extractLocalVerificationSnapshot(limits) {
  const snapshot = {
    windows: {},
    codexResetCreditCount: null,
    codexResetCreditIds: [],
  };
  if (!limits || typeof limits !== "object") return snapshot;

  const pushWindow = (key, usedPercent, resetAt) => {
    const pct = Number(usedPercent);
    if (!Number.isFinite(pct)) return;
    snapshot.windows[key] = {
      usedPercent: pct,
      resetAtMs: parseTimeMs(resetAt),
    };
  };

  if (limits.codex?.configured && !limits.codex?.error) {
    if (limits.codex.primary_window) {
      pushWindow("codex.primary", limits.codex.primary_window.used_percent, limits.codex.primary_window.reset_at);
    }
    if (limits.codex.secondary_window) {
      pushWindow("codex.secondary", limits.codex.secondary_window.used_percent, limits.codex.secondary_window.reset_at);
    }
    const rc = limits.codex.reset_credits;
    if (rc && typeof rc === "object") {
      if (Number.isInteger(rc.available_count) && rc.available_count >= 0) {
        snapshot.codexResetCreditCount = rc.available_count;
      } else if (Array.isArray(rc.credits)) {
        snapshot.codexResetCreditCount = rc.credits.length;
      }
      if (Array.isArray(rc.credits)) {
        snapshot.codexResetCreditIds = rc.credits
          .map((c) => (typeof c?.id === "string" && c.id ? c.id : typeof c?.expires_at === "string" ? c.expires_at : null))
          .filter(Boolean);
      }
    }
  }

  if (limits.claude?.configured && !limits.claude?.error) {
    if (limits.claude.five_hour) {
      pushWindow("claude.five_hour", limits.claude.five_hour.utilization, limits.claude.five_hour.resets_at);
    }
    if (limits.claude.seven_day) {
      pushWindow("claude.seven_day", limits.claude.seven_day.utilization, limits.claude.seven_day.resets_at);
    }
  }

  if (limits.antigravity?.configured && !limits.antigravity?.error) {
    if (limits.antigravity.primary_window) {
      pushWindow("antigravity.claude_weekly", limits.antigravity.primary_window.used_percent, limits.antigravity.primary_window.reset_at);
    }
    if (limits.antigravity.secondary_window) {
      pushWindow("antigravity.claude_5h", limits.antigravity.secondary_window.used_percent, limits.antigravity.secondary_window.reset_at);
    }
    if (limits.antigravity.tertiary_window) {
      pushWindow("antigravity.gemini_weekly", limits.antigravity.tertiary_window.used_percent, limits.antigravity.tertiary_window.reset_at);
    }
    if (limits.antigravity.quaternary_window) {
      pushWindow("antigravity.gemini_5h", limits.antigravity.quaternary_window.used_percent, limits.antigravity.quaternary_window.reset_at);
    }
  }

  return snapshot;
}

function windowKeysForEvent(event) {
  if (event.provider === "codex") {
    if (event.scope === "5h") return ["codex.primary"];
    if (event.scope === "weekly") return ["codex.secondary"];
    return ["codex.primary", "codex.secondary"];
  }
  if (event.provider === "claude") {
    if (event.scope === "5h") return ["claude.five_hour"];
    if (event.scope === "weekly") return ["claude.seven_day"];
    return ["claude.five_hour", "claude.seven_day"];
  }
  if (event.provider === "antigravity") {
    if (event.scope === "gemini_pool") return ["antigravity.gemini_weekly", "antigravity.gemini_5h"];
    return [
      "antigravity.gemini_weekly",
      "antigravity.gemini_5h",
      "antigravity.claude_weekly",
      "antigravity.claude_5h",
    ];
  }
  return [];
}

function cloneTrackedRecord(rec) {
  const baselineWindows = {};
  if (isPlainObject(rec?.baselineWindows)) {
    for (const [k, win] of Object.entries(rec.baselineWindows)) {
      if (!isPlainObject(win)) continue;
      const usedPercent = Number(win.usedPercent);
      if (!Number.isFinite(usedPercent)) continue;
      baselineWindows[k] = {
        usedPercent,
        resetAtMs: parseTimeMs(win.resetAtMs),
      };
    }
  }
  return {
    firstSeenAt: typeof rec?.firstSeenAt === "string" ? rec.firstSeenAt : null,
    baselineWindows,
    baselineCreditCount:
      Number.isInteger(rec?.baselineCreditCount) && rec.baselineCreditCount >= 0
        ? rec.baselineCreditCount
        : null,
    baselineCreditIds: Array.isArray(rec?.baselineCreditIds)
      ? rec.baselineCreditIds.filter((id) => typeof id === "string" && id.length > 0)
      : [],
    confirmedAt: typeof rec?.confirmedAt === "string" ? rec.confirmedAt : null,
    verificationReason: typeof rec?.verificationReason === "string" ? rec.verificationReason : null,
  };
}

function updateWindowBaselineWithoutConfirm(record, k, cur, nowMs) {
  const base = record.baselineWindows[k];
  if (!base || !cur) return;
  const naturalRollover =
    base.resetAtMs !== null && nowMs >= base.resetAtMs - RESET_ADVANCE_TOLERANCE_MS;
  if (naturalRollover) {
    if (cur.resetAtMs !== base.resetAtMs || cur.usedPercent <= base.usedPercent) {
      record.baselineWindows[k] = { ...cur };
    } else {
      record.baselineWindows[k] = { ...base, usedPercent: cur.usedPercent };
    }
    return;
  }
  const sameCycle =
    base.resetAtMs === null ||
    cur.resetAtMs === null ||
    Math.abs(cur.resetAtMs - base.resetAtMs) <= RESET_ADVANCE_TOLERANCE_MS;
  if (sameCycle) {
    if (cur.usedPercent > base.usedPercent) {
      record.baselineWindows[k] = {
        usedPercent: cur.usedPercent,
        resetAtMs: cur.resetAtMs ?? base.resetAtMs,
      };
    } else if (base.resetAtMs === null && cur.resetAtMs !== null) {
      record.baselineWindows[k] = {
        ...base,
        resetAtMs: cur.resetAtMs,
      };
    }
  }
}

/**
 * Pure two-stage Reset Radar evaluator.
 */
function evaluateResetRadarEvents({ announcements, currentLimits, state, nowMs = Date.now() }) {
  const prevState = isPlainObject(state) ? state : { tracked: {} };
  const rawTracked = isPlainObject(prevState.tracked) ? prevState.tracked : {};
  const nextTracked = {};
  for (const [id, rec] of Object.entries(rawTracked)) {
    if (!isPlainObject(rec) || parseTimeMs(rec.firstSeenAt) === null) continue;
    nextTracked[id] = cloneTrackedRecord(rec);
  }

  const current = extractLocalVerificationSnapshot(currentLimits);
  const events = [];

  for (const raw of Array.isArray(announcements) ? announcements : []) {
    if (!raw || typeof raw !== "object" || !raw.id) continue;
    const expiresMs = parseTimeMs(raw.expires_at);
    if (expiresMs !== null && nowMs > expiresMs) continue;

    const effectiveMs = parseTimeMs(raw.effective_at) ?? parseTimeMs(raw.announced_at) ?? nowMs;
    const keys = windowKeysForEvent(raw);
    const isCodexBankedCredit = raw.provider === "codex" && raw.kind === "banked_reset_credit";
    const hasLocalProvider = isCodexBankedCredit
      ? current.codexResetCreditCount !== null || keys.some((k) => Boolean(current.windows[k]))
      : keys.some((k) => Boolean(current.windows[k]));

    let record = nextTracked[raw.id];
    if (!record) {
      record = {
        firstSeenAt: new Date(nowMs).toISOString(),
        baselineWindows: {},
        baselineCreditCount: isCodexBankedCredit ? current.codexResetCreditCount : null,
        baselineCreditIds: isCodexBankedCredit ? [...current.codexResetCreditIds] : [],
        confirmedAt: null,
        verificationReason: null,
      };
      for (const k of keys) {
        if (current.windows[k]) record.baselineWindows[k] = { ...current.windows[k] };
      }
      nextTracked[raw.id] = record;
    } else {
      for (const k of keys) {
        if (!record.baselineWindows[k] && current.windows[k]) {
          record.baselineWindows[k] = { ...current.windows[k] };
        }
      }
      if (isCodexBankedCredit) {
        if (record.baselineCreditCount === null && current.codexResetCreditCount !== null) {
          record.baselineCreditCount = current.codexResetCreditCount;
          record.baselineCreditIds = [...current.codexResetCreditIds];
        } else if (
          record.baselineCreditIds.length === 0 &&
          record.baselineCreditCount !== null &&
          record.baselineCreditCount > 0 &&
          current.codexResetCreditCount === record.baselineCreditCount &&
          current.codexResetCreditIds.length > 0
        ) {
          record.baselineCreditIds = [...current.codexResetCreditIds];
        }
      }
    }

    let stage = "announced";
    let verificationReason = "before_effective_time";
    let newlyConfirmed = false;

    if (record.confirmedAt) {
      stage = "confirmed";
      verificationReason = record.verificationReason || "quota_recovered";
    } else if (nowMs < effectiveMs) {
      if (raw.kind !== "banked_reset_credit") {
        for (const k of keys) {
          if (record.baselineWindows[k] && current.windows[k]) {
            updateWindowBaselineWithoutConfirm(record, k, current.windows[k], nowMs);
          }
        }
      }
    } else {
      stage = "rolling_out";
      verificationReason = "awaiting_local_change";

      if (isCodexBankedCredit) {
        const curCount = current.codexResetCreditCount;
        const curIds = current.codexResetCreditIds;
        if (
          record.baselineCreditIds.length === 0 &&
          record.baselineCreditCount !== null &&
          record.baselineCreditCount > 0 &&
          curCount === record.baselineCreditCount &&
          curIds.length > 0
        ) {
          record.baselineCreditIds = [...curIds];
        } else {
          const countIncreased =
            record.baselineCreditCount !== null &&
            curCount !== null &&
            curCount > record.baselineCreditCount;
          const baselineIdSet = new Set(record.baselineCreditIds || []);
          const newCreditId =
            (record.baselineCreditIds.length > 0 || record.baselineCreditCount === 0) &&
            curIds.some((id) => !baselineIdSet.has(id));
          if (countIncreased || newCreditId) {
            stage = "confirmed";
            verificationReason = "credit_added";
            record.confirmedAt = new Date(nowMs).toISOString();
            record.verificationReason = verificationReason;
            newlyConfirmed = true;
          }
        }
      } else if (raw.kind !== "banked_reset_credit") {
        for (const k of keys) {
          const base = record.baselineWindows[k];
          const cur = current.windows[k];
          if (!base || !cur) continue;
          const naturalRollover =
            base.resetAtMs !== null && nowMs >= base.resetAtMs - RESET_ADVANCE_TOLERANCE_MS;
          if (naturalRollover) {
            updateWindowBaselineWithoutConfirm(record, k, cur, nowMs);
            continue;
          }
          const dropped = base.usedPercent - cur.usedPercent >= MIN_QUOTA_DROP_PERCENT;
          const resetAdvanced =
            base.resetAtMs !== null &&
            cur.resetAtMs !== null &&
            cur.resetAtMs > base.resetAtMs + RESET_ADVANCE_TOLERANCE_MS &&
            cur.usedPercent <= base.usedPercent;
          if (dropped || resetAdvanced) {
            stage = "confirmed";
            verificationReason = "quota_recovered";
            record.confirmedAt = new Date(nowMs).toISOString();
            record.verificationReason = verificationReason;
            newlyConfirmed = true;
            break;
          }
          updateWindowBaselineWithoutConfirm(record, k, cur, nowMs);
        }
      }
    }

    events.push({
      ...raw,
      stage,
      verified_at: record.confirmedAt,
      verification_reason: verificationReason,
      local_account_detected: hasLocalProvider,
      newly_confirmed: newlyConfirmed,
    });
  }

  const pruneCutoff = nowMs - 14 * 24 * 60 * 60 * 1000;
  for (const [id, rec] of Object.entries(nextTracked)) {
    const firstMs = parseTimeMs(rec?.firstSeenAt);
    if (firstMs !== null && firstMs < pruneCutoff) {
      delete nextTracked[id];
    }
  }

  return {
    events,
    state: { tracked: nextTracked, updatedAt: new Date(nowMs).toISOString() },
  };
}

function readRadarState(trackerDir) {
  if (!trackerDir) return { tracked: {}, _dirty: false };
  try {
    const raw = fs.readFileSync(path.join(trackerDir, "reset-radar-state.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || !isPlainObject(parsed.tracked)) {
      return { tracked: {}, _dirty: true };
    }
    const cleanedTracked = {};
    let hadDirty = false;
    for (const [id, rec] of Object.entries(parsed.tracked)) {
      if (!isPlainObject(rec) || parseTimeMs(rec.firstSeenAt) === null) {
        hadDirty = true;
        continue;
      }
      cleanedTracked[id] = rec;
    }
    return {
      ...parsed,
      tracked: cleanedTracked,
      _dirty: hadDirty,
    };
  } catch {
    return { tracked: {}, _dirty: false };
  }
}

function writeRadarState(trackerDir, state) {
  if (!trackerDir) return;
  try {
    writeJsonAtomicSync(path.join(trackerDir, "reset-radar-state.json"), state);
  } catch {
    // Non-fatal: radar remains functional in-memory.
  }
}

function sanitizeRadarFeedData(data) {
  const fallbackSourceById = new Map(PUBLIC_SOURCES_FALLBACK.map((s) => [s.id, s]));
  const rawSources = Array.isArray(data.sources) ? data.sources : [];
  const sources = rawSources
    .filter((s) => isPlainObject(s))
    .map((s) => {
      const known = fallbackSourceById.get(s.id);
      const fallbackUrl = known ? known.url : "";
      const baseOrigin = known ? known.url : null;
      return {
        ...s,
        url: sanitizeHttpUrl(s.url, baseOrigin, fallbackUrl),
      };
    });

  const dedupedEvents = new Map();
  for (const ev of Array.isArray(data.events) ? data.events : []) {
    if (!isPlainObject(ev) || typeof ev.id !== "string" || !ev.id.trim()) continue;
    if (dedupedEvents.has(ev.id)) continue;
    const origin = defaultOriginForProvider(ev.provider);
    const cleaned = {
      ...ev,
      source_url: sanitizeHttpUrl(ev.source_url, origin, origin),
    };
    if ("evidence_url" in ev) {
      cleaned.evidence_url = ev.evidence_url ? sanitizeHttpUrl(ev.evidence_url, origin, null) : null;
    }
    dedupedEvents.set(ev.id, cleaned);
  }

  const dedupedHistory = new Map();
  for (const item of Array.isArray(data.history) ? data.history : []) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    if (dedupedHistory.has(item.id)) continue;
    const origin = defaultOriginForProvider(item.provider);
    dedupedHistory.set(item.id, {
      ...item,
      source_url: sanitizeHttpUrl(item.source_url, origin, origin),
      evidence_url: item.evidence_url ? sanitizeHttpUrl(item.evidence_url, origin, null) : null,
    });
  }

  return {
    ...data,
    sources,
    events: Array.from(dedupedEvents.values()),
    history: Array.from(dedupedHistory.values()),
  };
}

function isValidRadarFeedData(data) {
  return (
    isPlainObject(data) &&
    data.upstream_ok === true &&
    Number.isFinite(Number(data.healthy_sources)) &&
    Number(data.healthy_sources) > 0 &&
    Array.isArray(data.sources) &&
    Array.isArray(data.events) &&
    Array.isArray(data.history)
  );
}

function readRadarDiskCache(trackerDir, radarUrl) {
  if (!trackerDir || typeof radarUrl !== "string" || !radarUrl) return null;
  try {
    const raw = fs.readFileSync(path.join(trackerDir, "reset-radar-cache.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    if (parsed.cacheVersion !== DISK_CACHE_VERSION) return null;
    if (typeof parsed.url !== "string" || parsed.url !== radarUrl) return null;
    if (!Number.isFinite(Number(parsed.expiresAtMs))) return null;
    if (!isValidRadarFeedData(parsed.data)) return null;
    return {
      ...parsed,
      data: sanitizeRadarFeedData(parsed.data),
    };
  } catch {
    return null;
  }
}

function writeRadarDiskCache(trackerDir, radarUrl, data, nowMs) {
  if (!trackerDir || !data?.upstream_ok) return;
  try {
    writeJsonAtomicSync(path.join(trackerDir, "reset-radar-cache.json"), {
      cacheVersion: DISK_CACHE_VERSION,
      url: radarUrl,
      savedAtMs: nowMs,
      expiresAtMs: nowMs + RADAR_CACHE_TTL_MS,
      data,
    });
  } catch {
    // Non-fatal: radar remains functional in-memory.
  }
}

function commitCachedFeed(radarUrl, normalized, { seq, epoch, nowMs, trackerDir }) {
  if (epoch !== cacheEpoch) {
    return normalized;
  }
  const appliedSeq = lastAppliedSeqByUrl.get(radarUrl) || 0;
  if (seq < appliedSeq) {
    return cachedFeed.data && cachedFeed.url === radarUrl ? cachedFeed.data : normalized;
  }
  lastAppliedSeqByUrl.set(radarUrl, seq);
  cachedFeed = { data: normalized, expiresAtMs: nowMs + RADAR_CACHE_TTL_MS, url: radarUrl };
  writeRadarDiskCache(trackerDir, radarUrl, normalized, nowMs);
  return normalized;
}

async function fetchLiveResetRadarFeed({
  radarUrl,
  forceRefresh,
  fetchImpl,
  nowMs,
  trackerDir,
  seq,
  epoch,
}) {
  const backoffUntil = workerBackoffByUrl.get(radarUrl) || 0;
  const skipWorker = backoffUntil > nowMs;
  let workerRes = { ok: false, status: 0, body: null, error: null };

  if (!skipWorker) {
    const target = forceRefresh ? `${radarUrl}${radarUrl.includes("?") ? "&" : "?"}refresh=1` : radarUrl;
    workerRes = await fetchRemote(target, fetchImpl, "application/json", WORKER_TIMEOUT_MS);
    if (workerRes.status === 404) {
      workerBackoffByUrl.set(radarUrl, nowMs + WORKER_404_BACKOFF_MS);
    }
  }

  if (workerRes.ok && isPlainObject(workerRes.body)) {
    const data = workerRes.body;
    const healthySources = Number(data.healthy_sources);
    if (data.upstream_ok !== false && Number.isFinite(healthySources) && healthySources > 0) {
      const normalized = sanitizeRadarFeedData({
        schema_version: 1,
        fetched_at: data.fetched_at || new Date(nowMs).toISOString(),
        refresh_interval_seconds: Number(data.refresh_interval_seconds) || 300,
        healthy_sources: healthySources,
        total_sources: Number(data.total_sources) || PUBLIC_SOURCES_FALLBACK.length,
        sources: Array.isArray(data.sources)
          ? data.sources
          : PUBLIC_SOURCES_FALLBACK.map((s) => ({
              ...s,
              ok: false,
              checked_at: new Date(nowMs).toISOString(),
              error: null,
            })),
        events: Array.isArray(data.events) ? data.events : [],
        history: Array.isArray(data.history) ? data.history : [],
        upstream_ok: true,
        upstream_error: null,
        source_mode: "worker",
      });
      return commitCachedFeed(radarUrl, normalized, { seq, epoch, nowMs, trackerDir });
    }
  }

  // Fallback directly to real public feeds (Reset Beacon + Claude Resets + Antigravity Resets).
  const direct = await fetchDirectPublicFeeds({ fetchImpl, nowMs });
  if (direct.ok && direct.data) {
    return commitCachedFeed(radarUrl, direct.data, { seq, epoch, nowMs, trackerDir });
  }

  const checkedAt = new Date(nowMs).toISOString();
  const errorMsg = direct.error || workerRes.error || "Unavailable";
  return {
    schema_version: 1,
    fetched_at: checkedAt,
    refresh_interval_seconds: 300,
    healthy_sources: 0,
    total_sources: PUBLIC_SOURCES_FALLBACK.length,
    sources: PUBLIC_SOURCES_FALLBACK.map((s) => ({
      ...s,
      ok: false,
      checked_at: checkedAt,
      error: errorMsg,
    })),
    events: [],
    history: [],
    upstream_ok: false,
    upstream_error: errorMsg,
    source_mode: "offline",
  };
}

async function fetchPublicResetRadarFeed({
  radarUrl = process.env.TOKENTRACKER_RESET_RADAR_URL || DEFAULT_RADAR_URL,
  forceRefresh = false,
  fetchImpl = fetch,
  nowMs = Date.now(),
  trackerDir = null,
} = {}) {
  if (forceRefresh) {
    if (inFlightForceByUrl.has(radarUrl)) {
      return inFlightForceByUrl.get(radarUrl);
    }
    const seq = ++fetchSeq;
    const epoch = cacheEpoch;
    const pendingForce = fetchLiveResetRadarFeed({
      radarUrl,
      forceRefresh: true,
      fetchImpl,
      nowMs,
      trackerDir,
      seq,
      epoch,
    }).finally(() => {
      if (inFlightForceByUrl.get(radarUrl) === pendingForce) {
        inFlightForceByUrl.delete(radarUrl);
      }
    });
    inFlightForceByUrl.set(radarUrl, pendingForce);
    return pendingForce;
  }

  if (cachedFeed.data && cachedFeed.url === radarUrl && nowMs < cachedFeed.expiresAtMs) {
    return cachedFeed.data;
  }

  if (trackerDir) {
    const disk = readRadarDiskCache(trackerDir, radarUrl);
    if (disk?.data) {
      if (nowMs < Number(disk.expiresAtMs || 0)) {
        cachedFeed = { data: disk.data, expiresAtMs: Number(disk.expiresAtMs), url: radarUrl };
        return disk.data;
      }
      if (!inFlightByUrl.has(radarUrl) && !inFlightForceByUrl.has(radarUrl)) {
        const seq = ++fetchSeq;
        const epoch = cacheEpoch;
        const bg = fetchLiveResetRadarFeed({
          radarUrl,
          forceRefresh: false,
          fetchImpl,
          nowMs,
          trackerDir,
          seq,
          epoch,
        }).finally(() => {
          if (inFlightByUrl.get(radarUrl) === bg) {
            inFlightByUrl.delete(radarUrl);
          }
        });
        inFlightByUrl.set(radarUrl, bg);
        bg.catch(() => {});
      }
      return { ...disk.data, stale: true };
    }
  }

  if (inFlightByUrl.has(radarUrl)) {
    return inFlightByUrl.get(radarUrl);
  }

  const seq = ++fetchSeq;
  const epoch = cacheEpoch;
  const pending = fetchLiveResetRadarFeed({
    radarUrl,
    forceRefresh: false,
    fetchImpl,
    nowMs,
    trackerDir,
    seq,
    epoch,
  }).finally(() => {
    if (inFlightByUrl.get(radarUrl) === pending) {
      inFlightByUrl.delete(radarUrl);
    }
  });
  inFlightByUrl.set(radarUrl, pending);
  return pending;
}

function resetRadarMemoryCache() {
  cacheEpoch += 1;
  cachedFeed = { data: null, expiresAtMs: 0, url: "" };
  workerBackoffByUrl = new Map();
  inFlightByUrl = new Map();
  inFlightForceByUrl = new Map();
  lastAppliedSeqByUrl = new Map();
}

async function getLocalResetRadar({
  trackerDir,
  currentLimits = null,
  forceRefresh = false,
  radarUrl,
  fetchImpl,
  nowMs = Date.now(),
} = {}) {
  const feed = await fetchPublicResetRadarFeed({
    radarUrl,
    forceRefresh,
    fetchImpl,
    nowMs,
    trackerDir,
  });
  const priorState = readRadarState(trackerDir);
  const { events, state } = evaluateResetRadarEvents({
    announcements: feed.events,
    currentLimits,
    state: priorState,
    nowMs,
  });
  const trackedChanged =
    priorState._dirty ||
    stableStringify(priorState.tracked || {}) !== stableStringify(state.tracked || {});
  if (trackedChanged) {
    writeRadarState(trackerDir, state);
  }
  return {
    ...feed,
    events,
    local_verification_enabled: true,
    read_only_credit_guard: true,
  };
}

module.exports = {
  DEFAULT_RADAR_URL,
  PUBLIC_SOURCES_FALLBACK,
  decodeXmlEntities,
  extractLocalVerificationSnapshot,
  evaluateResetRadarEvents,
  fetchPublicResetRadarFeed,
  getLocalResetRadar,
  normalizeAntigravityResets,
  parseClaudeResetsRss,
  parseTimeMs,
  resetRadarMemoryCache,
  sanitizeHttpUrl,
};
