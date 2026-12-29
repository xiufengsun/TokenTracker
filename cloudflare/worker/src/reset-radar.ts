/**
 * Public Reset Radar aggregator for TokenTracker.
 *
 * Polls public reset announcement sources (zero user credentials, zero cookies)
 * and normalizes active quota-reset / banked-reset-credit announcements for
 * OpenAI Codex, Anthropic Claude Code, and Google Antigravity.
 *
 * Clients pair these announcements with their own local read-only quota reads
 * to verify real account arrival (two-stage verification: announced -> rolling_out -> confirmed).
 */

export type RadarProvider = "codex" | "claude" | "antigravity";
export type RadarEventKind = "global_reset" | "banked_reset_credit";
export type RadarWindowScope = "5h" | "weekly" | "banked_credit" | "gemini_pool" | "all";

export interface RadarSourceDefinition {
  id: string;
  provider: RadarProvider | "multi";
  label: string;
  handle: string;
  url: string;
  probeUrl: string;
  kind: "fxtwitter" | "reset_beacon";
}

export interface RadarSourceHealth {
  id: string;
  provider: RadarProvider | "multi";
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
}

export interface ResetRadarPayload {
  schema_version: 1;
  fetched_at: string;
  refresh_interval_seconds: number;
  healthy_sources: number;
  total_sources: number;
  sources: RadarSourceHealth[];
  events: RadarAnnouncement[];
}

export const RADAR_SOURCES: readonly RadarSourceDefinition[] = [
  {
    id: "codex-tibo",
    provider: "codex",
    label: "OpenAI Codex",
    handle: "@thsottiaux",
    url: "https://x.com/thsottiaux",
    probeUrl: "https://api.fxtwitter.com/thsottiaux",
    kind: "fxtwitter",
  },
  {
    id: "claude-devs",
    provider: "claude",
    label: "Claude Code",
    handle: "@ClaudeDevs",
    url: "https://x.com/ClaudeDevs",
    probeUrl: "https://api.fxtwitter.com/ClaudeDevs",
    kind: "fxtwitter",
  },
  {
    id: "claude-lydia",
    provider: "claude",
    label: "Claude Code",
    handle: "@lydiahallie",
    url: "https://x.com/lydiahallie",
    probeUrl: "https://api.fxtwitter.com/lydiahallie",
    kind: "fxtwitter",
  },
  {
    id: "antigravity-mohan",
    provider: "antigravity",
    label: "Google Antigravity",
    handle: "@_mohansolo",
    url: "https://x.com/_mohansolo",
    probeUrl: "https://api.fxtwitter.com/_mohansolo",
    kind: "fxtwitter",
  },
  {
    id: "reset-beacon",
    provider: "multi",
    label: "Reset Beacon",
    handle: "resetbeacon.com",
    url: "https://resetbeacon.com",
    probeUrl: "https://resetbeacon.com/api/resets",
    kind: "reset_beacon",
  },
];

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
};

const MAX_EVENT_AGE_MS = 72 * 60 * 60 * 1000;
const DEFAULT_EVENT_TTL_MS = 48 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 4_500;
const CACHE_MAX_AGE_SECONDS = 300;

const RESET_INTENT_REGEX =
  /\b(rate[- ]?limits?|usage[- ]?limits?|quotas?|weekly limits?|5[- ]?hours?|banked resets?|reset credits?|limit[- ]?resets?|free resets?)\b/i;
const RESET_ACTION_REGEX =
  /\b(reset(?:ting|s|ted)?|refresh(?:ing|ed)?|grant(?:ing|ed)?|credit(?:s|ed)?|restor(?:e|ing|ed)|clear(?:ing|ed)|bonus|roll(?:ing)? out|top(?:ped)? up|for free)\b/i;
const BANKED_CREDIT_REGEX =
  /\b(banked resets?|reset credits?|reset cards?|credit(?:s)? to reset|redeem(?:able)? resets?)\b/i;
const NEGATION_REGEX =
  /\b(no reset|not resetting|won't reset|will not reset|fake reset|rumor|rumour)\b/i;

function normalizeProvider(raw: string | undefined, fallback: RadarProvider | "multi"): RadarProvider | null {
  const text = (raw || "").toLowerCase();
  if (/\bcodex\b|\bchatgpt\b|\bopenai\b/.test(text)) return "codex";
  if (/\bclaude\b|\banthropic\b/.test(text)) return "claude";
  if (/\bantigravity\b|\bgemini\b/.test(text)) return "antigravity";
  return fallback === "multi" ? null : fallback;
}

function detectScope(text: string, provider: RadarProvider, kind: RadarEventKind): RadarWindowScope {
  if (kind === "banked_reset_credit") return "banked_credit";
  if (provider === "antigravity" && /\bgemini\b/i.test(text)) return "gemini_pool";
  if (/\bweekly\b|\b7[- ]?day\b/i.test(text) && !/\b5[- ]?h(?:our)?\b/i.test(text)) return "weekly";
  if (/\b5[- ]?h(?:our)?\b/i.test(text) && !/\bweekly\b|\b7[- ]?day\b/i.test(text)) return "5h";
  return "all";
}

/**
 * Classifies a public post/item into a normalized RadarAnnouncement, or returns
 * null when the text is unrelated, negated, or stale (> 72h old).
 */
export function classifyAnnouncementText(input: {
  id: string;
  text: string;
  createdAt?: string | number | null;
  effectiveAt?: string | number | null;
  url?: string | null;
  providerHint: RadarProvider | "multi";
  sourceId: string;
  sourceHandle: string;
  nowMs?: number;
}): RadarAnnouncement | null {
  const nowMs = input.nowMs ?? Date.now();
  const text = String(input.text || "").trim();
  if (!text || NEGATION_REGEX.test(text)) return null;
  if (!RESET_INTENT_REGEX.test(text) || !RESET_ACTION_REGEX.test(text)) return null;

  const provider = normalizeProvider(text, input.providerHint);
  if (!provider) return null;

  const announcedMs =
    typeof input.createdAt === "number"
      ? input.createdAt
      : input.createdAt
        ? Date.parse(input.createdAt)
        : nowMs;
  if (!Number.isFinite(announcedMs) || nowMs - announcedMs > MAX_EVENT_AGE_MS) {
    return null;
  }

  const effectiveMsRaw =
    typeof input.effectiveAt === "number"
      ? input.effectiveAt
      : input.effectiveAt
        ? Date.parse(input.effectiveAt)
        : announcedMs;
  const effectiveMs = Number.isFinite(effectiveMsRaw) ? effectiveMsRaw : announcedMs;

  const kind: RadarEventKind =
    provider === "codex" && BANKED_CREDIT_REGEX.test(text)
      ? "banked_reset_credit"
      : "global_reset";
  const scope = detectScope(text, provider, kind);
  const compact = text.replace(/\s+/g, " ").trim();
  const summary = compact.length > 220 ? `${compact.slice(0, 217)}...` : compact;
  const title =
    kind === "banked_reset_credit"
      ? "Codex Banked Reset Credit"
      : provider === "codex"
        ? "Codex Quota Reset"
        : provider === "claude"
          ? "Claude Code Quota Reset"
          : "Antigravity Quota Reset";

  return {
    id: input.id,
    provider,
    kind,
    scope,
    title,
    summary,
    source_id: input.sourceId,
    source_handle: input.sourceHandle,
    source_url: input.url || "",
    announced_at: new Date(announcedMs).toISOString(),
    effective_at: new Date(effectiveMs).toISOString(),
    expires_at: new Date(Math.max(effectiveMs, announcedMs) + DEFAULT_EVENT_TTL_MS).toISOString(),
  };
}

function extractFxTwitterPosts(body: unknown): Array<{ id: string; text: string; createdAt?: string; url?: string }> {
  if (!body || typeof body !== "object") return [];
  const root = body as Record<string, unknown>;
  const candidates: unknown[] = [];
  if (Array.isArray(root.tweets)) candidates.push(...root.tweets);
  if (Array.isArray(root.posts)) candidates.push(...root.posts);
  if (root.tweet && typeof root.tweet === "object") candidates.push(root.tweet);
  if (root.user && typeof root.user === "object") {
    const user = root.user as Record<string, unknown>;
    if (user.pinned_tweet && typeof user.pinned_tweet === "object") candidates.push(user.pinned_tweet);
    if (Array.isArray(user.tweets)) candidates.push(...user.tweets);
  }
  const posts: Array<{ id: string; text: string; createdAt?: string; url?: string }> = [];
  for (const item of candidates) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const text = typeof obj.text === "string" ? obj.text : "";
    const id = String(obj.id || obj.rest_id || "");
    if (!text || !id) continue;
    posts.push({
      id,
      text,
      createdAt:
        typeof obj.created_at === "string"
          ? obj.created_at
          : typeof obj.created_timestamp === "number"
            ? new Date(obj.created_timestamp * 1000).toISOString()
            : undefined,
      url: typeof obj.url === "string" ? obj.url : undefined,
    });
  }
  return posts;
}

function extractResetBeaconItems(body: unknown): Array<{
  id: string;
  text: string;
  provider?: string;
  kind?: string;
  createdAt?: string;
  effectiveAt?: string;
  url?: string;
}> {
  if (!body || typeof body !== "object") return [];
  const root = body as Record<string, unknown>;
  const list = Array.isArray(root.events)
    ? root.events
    : Array.isArray(root.resets)
      ? root.resets
      : Array.isArray(body)
        ? body
        : [];
  const items: Array<{
    id: string;
    text: string;
    provider?: string;
    kind?: string;
    createdAt?: string;
    effectiveAt?: string;
    url?: string;
  }> = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const text = String(obj.summary || obj.title || obj.text || obj.message || "").trim();
    const id = String(obj.id || obj.slug || "");
    if (!text || !id) continue;
    items.push({
      id,
      text,
      provider: typeof obj.provider === "string" ? obj.provider : undefined,
      kind: typeof obj.kind === "string" ? obj.kind : undefined,
      createdAt: typeof obj.announced_at === "string" ? obj.announced_at : typeof obj.created_at === "string" ? obj.created_at : undefined,
      effectiveAt: typeof obj.effective_at === "string" ? obj.effective_at : undefined,
      url: typeof obj.source_url === "string" ? obj.source_url : typeof obj.url === "string" ? obj.url : undefined,
    });
  }
  return items;
}

async function fetchJsonWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: unknown; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "TokenTracker-ResetRadar/1.0 (+https://www.tokentracker.cc)",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, status: response.status, body: null, error: `HTTP ${response.status}` };
    }
    const body = await response.json();
    return { ok: true, status: response.status, body, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network error";
    return { ok: false, status: 0, body: null, error: msg };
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
      const result = await fetchJsonWithTimeout(source.probeUrl, fetchImpl, PROBE_TIMEOUT_MS);
      const health: RadarSourceHealth = {
        id: source.id,
        provider: source.provider,
        label: source.label,
        handle: source.handle,
        url: source.url,
        ok: result.ok,
        checked_at: checkedAt,
        error: result.error,
      };
      const events: RadarAnnouncement[] = [];
      if (result.ok && result.body) {
        if (source.kind === "fxtwitter") {
          for (const post of extractFxTwitterPosts(result.body)) {
            const event = classifyAnnouncementText({
              id: `${source.id}:${post.id}`,
              text: post.text,
              createdAt: post.createdAt,
              url: post.url || source.url,
              providerHint: source.provider,
              sourceId: source.id,
              sourceHandle: source.handle,
              nowMs,
            });
            if (event) events.push(event);
          }
        } else {
          for (const item of extractResetBeaconItems(result.body)) {
            const providerHint = normalizeProvider(item.provider, "multi") ?? "multi";
            const event = classifyAnnouncementText({
              id: `${source.id}:${item.id}`,
              text: `${item.provider || ""} ${item.text}`,
              createdAt: item.createdAt,
              effectiveAt: item.effectiveAt,
              url: item.url || source.url,
              providerHint,
              sourceId: source.id,
              sourceHandle: source.handle,
              nowMs,
            });
            if (event) events.push(event);
          }
        }
      }
      return { health, events };
    }),
  );

  const deduped = new Map<string, RadarAnnouncement>();
  for (const row of settled) {
    for (const event of row.events) {
      if (!deduped.has(event.id)) {
        deduped.set(event.id, event);
      }
    }
  }
  const events = Array.from(deduped.values()).sort(
    (a, b) => Date.parse(b.announced_at) - Date.parse(a.announced_at),
  );
  const sourceHealthList = settled.map((row) => row.health);
  const healthyCount = sourceHealthList.filter((s) => s.ok).length;

  return {
    schema_version: 1,
    fetched_at: checkedAt,
    refresh_interval_seconds: CACHE_MAX_AGE_SECONDS,
    healthy_sources: healthyCount,
    total_sources: sourceHealthList.length,
    sources: sourceHealthList,
    events,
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
  const cacheKey = new Request(new URL("/.tt-cache/reset-radar-v1", url));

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
      // Ignore cache match errors and fall through to live collection.
    }
  }

  const payload = await collectResetRadarPayload(options);
  const body = JSON.stringify(payload);

  if (cache && ctx) {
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
      "Cache-Control": `public, max-age=${CACHE_MAX_AGE_SECONDS}, stale-while-revalidate=900`,
      "X-Reset-Radar-Cache": "miss",
    },
  });
}
