import { attachCloudCostProvenance, coveredRowCost, type CloudCostProvenance } from "./cloud/cost-provenance.ts";
/**
 * InsForge Edge: account-wide usage summary (cross-device, aggregated by user_id).
 * Mirrors local-api.js `tokentracker-usage-summary` response schema.
 *
 * Auth: HS256 JWT_SECRET signature verification (same template as
 * tokentracker-device-token-issue). InsForge does NOT validate JWTs at the
 * gateway, so edge functions that expose per-user data MUST verify the
 * signature themselves — otherwise any caller can forge {"sub":"<victim>"}
 * and read another user's full token history.
 *
 * Cross-device aggregation lives server-side in the account_usage_grouped RPC
 * (this function just buckets/sums what the RPC returns). The RPC splits by
 * source class — see its header + test/account-source-parity.test.js:
 *   * MACHINE-LEVEL sources (claude/codex/gemini/...): real independent
 *     per-machine work → SUM across the user's ACTIVE devices (revoked_at IS
 *     NULL). The active-device filter + machine-stable device_name (the
 *     dashboard derives it from /functions/tokentracker-machine-id, see
 *     cloud-sync.ts resolveDeviceNameSuffix) drop historic device_id churn so
 *     SUM doesn't double-count one machine opened in multiple browsers.
 *   * ACCOUNT-LEVEL sources (cursor): data comes from a per-ACCOUNT cloud API,
 *     NOT machine logs, so every device that synced it stores an IDENTICAL
 *     copy. These are DEDUPED across ALL devices (one canonical whole row per
 *     hour/source/model), NOT summed. Summing multiplied a user's Cursor total
 *     by their device count — the v0.42–0.43 double-count bug (a 2-machine
 *     user's Cursor was ~2x; ~5% of their grand total).
 *
 *   Cross-device = additive (GitHub Discussion #101) still holds for the
 *   machine-level sources that motivated it. The dashboard total and the
 *   leaderboard rank now use the SAME two-class semantic
 *   (leaderboard-refresh.ts / leaderboard-profile.ts), so they agree.
 */
import { createClient } from "npm:@insforge/sdk";
import { cloudReadAccess, cloudFailure, cloudHistoryFailure } from "./cloud/access.ts";

const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline"]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/**
 * Convert UTC timestamp to local YYYY-MM-DD (see local-api.js#getZonedParts).
 * Positive offsetMinutes = east of UTC.
 */
function zonedDayKey(hourStart: string, tz: string | null, offsetMinutes: number | null): string {
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(new Date(hourStart));
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      const d = parts.find((p) => p.type === "day")?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch { /* fall through */ }
  }
  if (offsetMinutes != null && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(new Date(hourStart).getTime() + offsetMinutes * 60000);
    return shifted.toISOString().slice(0, 10);
  }
  return hourStart.slice(0, 10);
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (b64.length % 4)) % 4;
  const raw = atob(b64 + "=".repeat(pad));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * Verify HS256 JWT against JWT_SECRET and return its sub. Mirrors the helper
 * in tokentracker-device-token-issue.ts. Returns null on any failure (bad
 * shape, bad signature, expired) — caller surfaces that as 401.
 */
async function verifiedUserIdFromJwt(authHeader: string | null): Promise<string | null> {
  if (!authHeader) return null;
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0]))) as Record<string, unknown>;
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = b64urlToBytes(parts[2]);
    let ok = false;
    if (header.alg === "HS256") {
      const secret = Deno.env.get("JWT_SECRET");
      if (!secret) return null;
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify("HMAC", key, sig, data);
    } else if (header.alg === "RS256") {
      const publicKeyPem = Deno.env.get("JWT_PUBLIC_KEY");
      if (!publicKeyPem) return null;
      const publicKeyDer = Uint8Array.from(atob(publicKeyPem.replace(/-----[^-]+-----|\s/g, "")), (char) => char.charCodeAt(0));
      const key = await crypto.subtle.importKey("spki", publicKeyDer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, data);
    } else return null;
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1]))) as Record<string, unknown>;
    if (typeof payload.exp === "number" && Date.now() / 1000 > payload.exp) return null;
    const sub = payload.sub;
    if (typeof sub === "string" && sub.length > 0) return sub;
    const uid = payload.user_id;
    if (typeof uid === "string" && uid.length > 0) return uid;
  } catch { /* ignore */ }
  return null;
}

/** Per-model pricing (USD per million tokens). Synced from src/lib/local-api.js. */

// NOTE: MODEL_PRICING + getModelPricing synced from tokentracker-leaderboard-refresh.ts
// to fix dashboard cost under-reporting (e.g. mimo-v2.5-pro → $0, gpt-5.5 → fallback gpt-5).
// TODO: extract to a shared edge-pricing module; tracked in feedback_model_pricing_sync.
const MODEL_PRICING: Record<string, { input: number; output: number; cache_read: number; cache_write?: number }> = {
  // ── Anthropic Claude ──
  // Fable 5.2 standard tier ($8/$40, cache hit $0.20, 5-minute cache write $10),
  // verified 2026-11-10. Exact keys only: edge has no Claude normalizer, so the
  // dotted id and the OpenRouter-qualified ids never reach claude-fable-5-2.
  // The 1-hour cache write ($16) cannot fit cache_write. Fast mode is the
  // separate $16/$80 SKU below; floating -latest aliases stay unmatched.
  // Fable 5.1, official id claude-fable-5-1, verified 2026-12-21: $10/$50,
  // cache hit $0.25 (0.025x), 5-minute cache write $12.50. Same pricing as
  // Mythos 5.1. Must precede the broad fable matcher (Fable 5 cache hit $1).
  "claude-fable-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-fable-5.1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "anthropic/claude-fable-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "anthropic/claude-fable-5.1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-fable-5.2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "anthropic/claude-fable-5.2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "anthropic/claude-fable-5.2-20261109": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "anthropic/claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  // Fast mode is 2x input/output. Cache dollars are not published; the pricing
  // page says caching multipliers stack on fast pricing, so 0.025x and the
  // 5-minute 1.25x are applied to the $16 fast input ($0.40 / $20).
  "claude-fable-5-2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-fable-5.2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-fable-5": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  // Mythos family, official rates verified 2026-11-18. Same $8/$40/0.20/10
  // standard and $16/$80 fast rates as Fable 5.2; Mythos 5.1 is $10/$50
  // with cache hit $0.25; Mythos 5 is $10/$50 with cache hit $1. Exact
  // dotted and provider-qualified keys are required: edge has no Claude
  // normalizer. No broad mythos fallback and no -latest / -preview pin.
  "claude-mythos-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-mythos-5.2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "anthropic/claude-mythos-5.2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "anthropic/claude-mythos-5-2": { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  "claude-mythos-5-2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-mythos-5.2-fast": { input: 16, output: 80, cache_read: 0.4, cache_write: 20 },
  "claude-mythos-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-mythos-5.1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "anthropic/claude-mythos-5.1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "anthropic/claude-mythos-5-1": { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  "claude-mythos-5": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "claude-opus-5": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-5-fast": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  "claude-opus-4-6": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-opus-4-5-20250414": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  // Bare undated alias (LiteLLM key "claude-opus-4-5", standard Opus tier).
  // Promoted from LiteLLM-only coverage so cloud account views price the
  // bare id exactly like local (#929).
  "claude-opus-4-5": { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  "claude-sonnet-5": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  // Opus 5.5 fast mode, official id claude-opus-5-5-fast, verified 2026-12-21:
  // $8/$40. Fast cache dollars are not published separately; caching
  // multipliers stack on fast prices, so 0.05x -> $0.40 and 5-minute
  // 1.25x -> $10. Exact dotted and provider-qualified keys: edge has no
  // Claude normalizer.
  // Opus 5.6 ($4/$20; fast mode $8/$40) and Sonnet 5.6 ($2/$10), official ids
  // claude-opus-5-6 / claude-sonnet-5-6, verified 2026-12-22. Fast cache dollars
  // follow the caching multipliers on fast prices (0.05x -> $0.40, 1.25x -> $10).
  // Exact dotted and provider-qualified keys: edge has no Claude normalizer.
  "claude-opus-5-6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-opus-5.6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "anthropic/claude-opus-5-6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "anthropic/claude-opus-5.6": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-opus-5-6-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-opus-5.6-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "anthropic/claude-opus-5-6-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "anthropic/claude-opus-5.6-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-sonnet-5-6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-sonnet-5.6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "anthropic/claude-sonnet-5-6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "anthropic/claude-sonnet-5.6": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "claude-opus-5-5-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-opus-5.5-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "anthropic/claude-opus-5-5-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "anthropic/claude-opus-5.5-fast": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "k3-256k": { input: 3, output: 15, cache_read: 0.3 },
  "claude-sonnet-4-6": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4-5-20250514": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-sonnet-4-20250514": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "claude-haiku-5.5": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  "claude-3-5-sonnet-20241022": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "claude-3-5-haiku-20241022": { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  // ── OpenAI GPT / Codex ──
  "gpt-5": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-high": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-high-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-codex": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5-codex-high-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-mini": { input: 0.25, output: 2, cache_read: 0.025 },
  "gpt-5.1-codex-max": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-max-high-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-max-xhigh-fast": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-high": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.1-codex-max-high": { input: 1.25, output: 10, cache_read: 0.125 },
  "gpt-5.2": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-high": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-high-fast": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-codex": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.2-codex-high": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.3-codex": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.3-codex-high": { input: 1.75, output: 14, cache_read: 0.175 },
  // Codex spark capacity tier — not a separate LiteLLM key; local
  // (reverse-substring) and the gpt-5.3 matcher below both bill the base
  // gpt-5.3-codex rate. Exact entry pins that on the cloud side too (#929).
  "gpt-5.3-codex-spark": { input: 1.75, output: 14, cache_read: 0.175 },
  "gpt-5.4": { input: 2.5, output: 15, cache_read: 0.25 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cache_read: 0.075 },
  // gpt-5.4-pro per developers.openai.com/api/docs/pricing; cache_read 3
  // mirrors the local LiteLLM entry. There is NO "-medium" SKU —
  // medium/high/xhigh are reasoning-effort levels billed at the base rate;
  // a stale "gpt-5.4-medium" 1.5/10 entry here undercut the local engine
  // (suffix-strip → gpt-5.4 at 2.5/15) by 40% until 2026-06.
  "gpt-5.4-pro": { input: 30, output: 180, cache_read: 3 },
  "gpt-5.5": { input: 5, output: 30, cache_read: 0.5 },
  // GPT-5.6 family (public 2026-07-09), developers.openai.com/api/docs/pricing.
  // Three durable capability tiers: sol (flagship and public alias) / terra (balanced) /
  // luna (lightweight). Codex reports the tier in the model id (gpt-5.6-sol,
  // + reasoning-effort variants like gpt-5.6-solhigh). Not yet in LiteLLM.
  "gpt-5.6-sol": { input: 4, output: 20, cache_read: 0.4, cache_write: 5 },
  "gpt-5.6-terra": { input: 2, output: 12, cache_read: 0.2, cache_write: 2.5 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cache_read: 0.02, cache_write: 0.25 },
  // GPT-6 Astra Standard USD/MTok, verified 2026-09-07:
  // https://developers.openai.com/api/docs/models/gpt-6-astra
  // Cloud buckets do not retain per-request context/service tier. Use the
  // standard short-context estimate; never infer long context from totals.
  // Official GPT-6.3 Astra Standard short-context USD/MTok, verified 2026-12-13:
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra and
  // https://developers.openai.com/api/docs/pricing (cloud has no request tier/retention).
  // Official Healthcare configurations for GPT-6.1 Terra and GPT-6 Luna,
  // Standard short-context USD/MTok, verified 2026-12-13:
  // https://developers.openai.com/api/docs/pricing#healthcare-model-configurations
  "gpt-6.1-terra-healthcare": { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
  "gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  // Kimi K3.2 Flash, verified 2026-12-22: https://www.kimi.com/en/resources/kimi-k3-2-flash-pricing
  "kimi-k3.2-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "kimi-k3-2-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "k3.2-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "k3-2-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  // OpenAI Cyber models, verified 2026-12-22: https://developers.openai.com/api/docs/pricing (Cyber models)
  "gpt-6.2-cyber": { input: 40, output: 200, cache_read: 2, cache_write: 50 },
  "gpt-6-2-cyber": { input: 40, output: 200, cache_read: 2, cache_write: 50 },
  "gpt-6-cyber": { input: 20, output: 100, cache_read: 2, cache_write: 25 },
  "gpt-5.6-cyber": { input: 12.5, output: 75, cache_read: 1.25, cache_write: 15.625 },
  "gpt-5-6-cyber": { input: 12.5, output: 75, cache_read: 1.25, cache_write: 15.625 },
  "gpt-6.3-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.3-astra-law": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.3-astra-healthcare": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  // Official GPT-6.2 Standard short-context USD/MTok, verified 2026-11-18:
  // https://developers.openai.com/api/docs/pricing (cloud has no request tier/retention).
  "gpt-6.2-astra-law": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-astra-healthcare": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-sol-healthcare": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "gpt-6.2-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
  "gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  "gpt-6-astra": { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  // GPT-6 Sol Standard USD/MTok, verified 2026-09-24:
  // https://developers.openai.com/api/docs/models/gpt-6-sol
  "gpt-6-sol": { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  // GPT-6.1 Sol Standard pricing (issue #737), verified 2026-10-02.
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  "gpt-6.1-sol": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  // GPT-6.1 Terra Standard USD/MTok, verified 2026-10-27.
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // Cache write uses 30-minute retention ($1.25). Fast is 2x; Ultrafast not published.
  "gpt-6.1-terra": { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
  // GPT-6 Luna lightweight tier, Standard USD/MTok (LiteLLM entry sourced
  // from developers.openai.com/api/docs/pricing, cached 2026-10-31):
  // $0.10/$0.50, cache_read $0.01, cache_write $0.125. Distinct from
  // gpt-5.6-luna. Promoted from LiteLLM-only coverage (#929).
  "gpt-6-luna": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  "gpt-5-mini": { input: 0.25, output: 2, cache_read: 0.025 },
  "o3": { input: 2, output: 8, cache_read: 0.5 },
  // ── Google Gemini ──
  "gemini-2.5-pro": { input: 1.25, output: 10, cache_read: 0.125 },
  "gemini-2.5-pro-preview-06-05": { input: 1.25, output: 10, cache_read: 0.125 },
  "gemini-2.5-pro-preview-05-06": { input: 1.25, output: 10, cache_read: 0.125 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cache_read: 0.03 },
  "gemini-3-flash-preview": { input: 0.5, output: 3, cache_read: 0.05 },
  // Gemini 3.8/3.7/3.6 Flash Global Standard introductory list rate through
  // 2026-12-31 (issue #1063). Verified from cloud.google.com/model-garden/pricing
  // and aistudio.google.com/docs/pricing. No published per-token cache-write rate.
  "gemini-3.5-flash": { input: 1.5, output: 9, cache_read: 0.15 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
  "gemini-3.7-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
  "gemini-3.6-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
  "gemini-3-pro-preview": { input: 2, output: 12, cache_read: 0.2 },
  "gemini-3.1-pro-preview": { input: 2, output: 12, cache_read: 0.2 },
  // ── Cursor Composer ──
  "composer-1": { input: 1.25, output: 10, cache_read: 0.125 },
  "composer-1.5": { input: 3.5, output: 17.5, cache_read: 0.35 },
  "composer-2": { input: 0.5, output: 2.5, cache_read: 0.2 },
  "composer-2-fast": { input: 1.5, output: 7.5, cache_read: 0.15 },
  "composer-2.5": { input: 0.5, output: 2.5, cache_read: 0.2 },
  "composer-2.5-fast": { input: 3, output: 15, cache_read: 0.5 },
  // Google Gemini 4 Argon (Cursor Other Models / Google introductory list rate)
  "gemini-4-argon": { input: 2, output: 10, cache_read: 0.1, cache_write: 0 },
  "gemini-4-carbon": { input: 2, output: 10, cache_read: 0.1, cache_write: 0 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "gemini-4-neon": { input: 3, output: 15, cache_read: 0.15, cache_write: 0 },
  "gemini-helium": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  "muse-wonder-1.0": { input: 4, output: 20, cache_read: 0.2, cache_write: 0 },
  // ── Moonshot Kimi ──
  "kimi-for-coding": { input: 0.6, output: 2, cache_read: 0.15 },
  "kimi-k2.5": { input: 0.6, output: 2, cache_read: 0.15 },
  "kimi-k2.5-free": { input: 0, output: 0, cache_read: 0 },
  "kimi-k2.6": { input: 0.95, output: 4, cache_read: 0.16 },
  "kimi-k2.7-code": { input: 0.95, output: 4, cache_read: 0.19 },
  // Kimi K3.1 Pro / Highspeed (official USD list https://platform.kimi.ai/ 2026-10-25).
  // Must precede kimi-k3: substring "kimi-k3" would otherwise bill k3.1 at k3 rates.
  "kimi-k3.1-pro": { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
  "kimi-k3.1-pro-highspeed": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  "k3.1-pro": { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
  "k3.1pro": { input: 2, output: 10, cache_read: 0.2, cache_write: 2 },
  "k3.1-pro-highspeed": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  "k3.1pro-highspeed": { input: 4, output: 20, cache_read: 0.2, cache_write: 4 },
  // Kimi K3 (released 2026-07-16; reported rates $3/M in, $15/M out, $0.30/M
  // cached). Kimi Code records the alias as bare "k3" (kimi-code/k3), hence
  // the separate "k3" exact key below. Not yet in LiteLLM.
  "kimi-k3": { input: 3, output: 15, cache_read: 0.3 },
  "k3": { input: 3, output: 15, cache_read: 0.3 },
  // ── Z.ai GLM (mirrored from src/lib/pricing/curated-overrides.json).
  //    LiteLLM only keys these under provider prefixes like `zai/glm-5`,
  //    `openrouter/z-ai/glm-4.6`, etc. The reverse-substring fallback in the
  //    matcher requires the user-supplied model name to CONTAIN the LiteLLM
  //    key, so the bare `glm-5.1` / `glm-4.6` strings reported by Claude
  //    Code-compatible GLM endpoints never match. Curate them here. ──
  // GLM-5.3: flagship keeps the 5.2 list rate; Flash is a distinct cheap SKU
  // (LiteLLM `zai/glm-5.3-flash`: $0.15/$0.50/$0.03 per MTok in/out/cache-read).
  // GLM-5.4 & GLM-5.3-FlashX/FlashX-Legal (official Z.AI USD pay-as-you-go rates,
  // verified 2026-12-19: https://docs.z.ai/guides/overview/pricing).
  "glm-5.4": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5.3-flashx": { input: 0.37, output: 1.25, cache_read: 0.075 },
  "glm-5.3-flashx-legal": { input: 0.37, output: 1.25, cache_read: 0.075 },
  "glm-5.3": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5.3-flash": { input: 0.15, output: 0.5, cache_read: 0.03 },
  "glm-5.2": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5.1": { input: 1.4, output: 4.4, cache_read: 0.26 },
  "glm-5": { input: 1.0, output: 3.2, cache_read: 0.2 },
  "glm-5-turbo": { input: 1.2, output: 4.0, cache_read: 0.24 },
  "glm-4.7": { input: 0.6, output: 2.2, cache_read: 0.11 },
  "glm-4.7-flashx": { input: 0.07, output: 0.4, cache_read: 0.01 },
  "glm-4.7-flash": { input: 0, output: 0, cache_read: 0 },
  "glm-4.6": { input: 0.6, output: 2.2, cache_read: 0.11 },
  "glm-4.5": { input: 0.6, output: 2.2, cache_read: 0.11 },
  "glm-4.5-x": { input: 2.2, output: 8.9, cache_read: 0.45 },
  "glm-4.5-air": { input: 0.2, output: 1.1, cache_read: 0.03 },
  "glm-4.5-airx": { input: 1.1, output: 4.5, cache_read: 0.22 },
  "glm-4.5-flash": { input: 0, output: 0, cache_read: 0 },
  // ── MiniMax / DeepSeek ──
  "MiniMax-M2.7": { input: 0.3, output: 1.2, cache_read: 0.06, cache_write: 0.375 },
  "MiniMax-M2.7-highspeed": { input: 0.6, output: 2.4, cache_read: 0.06, cache_write: 0.375 },
  "minimax-m3": { input: 0.3, output: 1.2, cache_read: 0.06, cache_write: 0 },
  "MiniMax-M4": { input: 0.8, output: 3.1, cache_read: 0.05, cache_write: 0.8 },
  // MiniMax-M4-Highspeed (official id, ~2-3x output speed, pay-as-you-go only):
  // $1.60 input / $6.20 output / $0.10 cache read per MTok; cache creation bills
  // at the input rate (official MiniMax cost formula). Must precede the broad
  // minimax-m4 matcher. https://platform.minimax.io/docs/guides/pricing
  "MiniMax-M4-Highspeed": { input: 1.6, output: 6.2, cache_read: 0.1, cache_write: 1.6 },
  "MiniMax-M3.1-Flash": { input: 0.15, output: 0.6, cache_read: 0.015, cache_write: 0.15 },
  "deepseek-v4-flash": { input: 0.44, output: 1.32, cache_read: 0.014, cache_write: 0.44 },
  "deepseek-v4-pro": { input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 1.32 },
  "deepseek-v4-flash-vision-exp": { input: 0.44, output: 1.32, cache_read: 0.014, cache_write: 0.44 },
  // DeepSeek V4.1 Flash (official id deepseek-flash, released 2026-09-10):
  // $0.30 / $1.20 / $0.006 cache read per MTok peak; getRowPricing halves it
  // off-peak. deepseek-v4.1-flash is the OpenRouter / Command Code / WorkBuddy id.
  "deepseek-v4.1-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "deepseek-flash": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  "deepseek-chat": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
  "deepseek-reasoner": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
  // ── xAI Grok (mirrored from src/lib/pricing/curated-overrides.json;
  //    Grok parser emits cache_creation_input_tokens = 0, so cache_write is
  //    omitted — same as the canonical table). ──
  "grok-build": { input: 1.25, output: 2.50, cache_read: 0.20 },
  "cursor-grok-4.5": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "cursor-grok-4.5-fast": { input: 4, output: 18, cache_read: 1, cache_write: 0 },
  "cursor-grok-4.6": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "cursor-grok-4.6-fast": { input: 4, output: 12, cache_read: 1, cache_write: 0 },
  "cursor-grok-4.7": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "cursor-grok-4.7-fast": { input: 4, output: 12, cache_read: 1, cache_write: 0 },
  // Bare ids for the same SKUs (ZCode / Grok Build record grok-4.7 and
  // grok-4.7-build-fast). Explicit keys so they do not ride on the
  // "grok-4.7" / "grok-4.7"+fast fuzzy matchers below.
  "grok-4.7": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "grok-4.7-latest": { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  "grok-4.7-build-fast": { input: 4, output: 12, cache_read: 1, cache_write: 0 },
  // BuildItOmi Arka (verified 2027-01-01): https://arka.builditomi.com/billing.
  // No separate cache price; cached input tokens use the input rate.
  "arka-1.3-max": { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 },
  "arka-1.2-max": { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 },
  // xAI / Grok Build Grok 5 Beta (50% off list during beta, verified 2027-01-01):
  // standard (<256k) $1/$0.10/$3, long-context 576k (>=256k) $2/$0.20/$6; no cache-write rate.
  "grok-5-beta": { input: 1, output: 3, cache_read: 0.1, cache_write: 0 },
  "grok-5-beta-576k": { input: 2, output: 6, cache_read: 0.2, cache_write: 0 },
  "grok-4-0709": { input: 3.00, output: 15.00, cache_read: 0.75 },
  "grok-4": { input: 3.00, output: 15.00, cache_read: 0.75 },
  "grok-4-latest": { input: 3.00, output: 15.00, cache_read: 0.75 },
  "grok-4-fast": { input: 0.20, output: 0.50, cache_read: 0.05 },
  "grok-4-fast-reasoning": { input: 0.20, output: 0.50, cache_read: 0.05 },
  "grok-4-fast-non-reasoning": { input: 0.20, output: 0.50, cache_read: 0.05 },
  "grok-4-1-fast-non-reasoning": { input: 0.20, output: 0.50, cache_read: 0.05 },
  // ── AWS Kiro (mirrored byte-for-byte from src/lib/local-api.js to
  //    prevent cloud/local cost drift — Kiro routes through Bedrock,
  //    most commonly claude-sonnet-4). ──
  "kiro-agent": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  "kiro-cli-agent": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  // ── Tencent CodeBuddy / WorkBuddy (hy3-preview family). Tencent TokenHub
  //    official rate: 1.2 / 0.4 (cache hit) / 4.0 RMB per MTok in/read/out,
  //    converted at ~7.2 RMB/USD. DeepSeek-style cache: cache_write = input. ──
  "hy3-preview-agent": { input: 0.167, output: 0.556, cache_read: 0.056, cache_write: 0.167 },
  "hy3-preview": { input: 0.167, output: 0.556, cache_read: 0.056, cache_write: 0.167 },
  // Hy4 preview: 6 / 0.3 (cache hit) / 18 RMB per MTok at ~7.2 RMB/USD (#633).
  // Alibaba Model Studio Singapore reference rates; see curated-overrides.json (#715).
  "qwen3.8-flash": { input: 0.15, output: 0.47, cache_read: 0.016, cache_write: 0.2 },
  "qwen3.8-max": { input: 2, output: 6, cache_read: 0.17, cache_write: 2.5 },
  "qwen3.8-max-0902": { input: 2, output: 6, cache_read: 0.17, cache_write: 2.5 },
  "qwen3.8-max-2026-09-02": { input: 2, output: 6, cache_read: 0.17, cache_write: 2.5 },
  // Singapore International pay-as-you-go for official API id qwen4-max,
  // verified 2026-11-18. cache_write is the 5-minute cache-creation rate;
  // 1-hour creation ($3) cannot fit this field. Official docs retrieved
  // 2026-11-25 17:11 Asia/Singapore: qwen4-max-preview retired at 10:00 on
  // November 25, 2026 (UTC+8) and is billed at this same standard rate.
  // Dated preview snapshots stay unpriced (strict lookup below).
  "qwen4-max": { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 },
  "qwen4-max-preview": { input: 1.5, output: 4.5, cache_read: 0.075, cache_write: 1.875 },
  // Official Hy4 discount ends at midnight Beijing time on 2027-04-01.
  "hy4": { input: 0.4167, output: 1.25, cache_read: 0.020833, cache_write: 0.4167 },
  "hy4-agent": { input: 0.4167, output: 1.25, cache_read: 0.020833, cache_write: 0.4167 },
  "hy4-preview": { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  "hy4-preview-agent": { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
  // Hy4.1 flash: 0.5 / 0.02 (cache hit) / 2 RMB per MTok at ~7.2 RMB/USD (TokenHub, 2026-12-30).
  "hy4-flash": { input: 0.069, output: 0.278, cache_read: 0.00278, cache_write: 0.069 },
  "hy4-flash-agent": { input: 0.069, output: 0.278, cache_read: 0.00278, cache_write: 0.069 },
  // ── Misc / Free ──
  "glm-4.7-free": { input: 0, output: 0, cache_read: 0 },
  "nemotron-3-super-free": { input: 0, output: 0, cache_read: 0 },
  "mimo-v2-pro-free": { input: 0, output: 0, cache_read: 0 },
  "muse-spark-1.2-contributor-free": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  "muse-spark-1.3-contributor-free": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  // Paid Muse contributor SKUs — LiteLLM provider-qualified entries agree on
  // $0.10/$0.20 per MTok, $0.002 cache read (meta and opencode_go). Promoted
  // from LiteLLM prefix-strip coverage so cloud account views price them (#929).
  "muse-spark-1.2-contributor": { input: 0.1, output: 0.2, cache_read: 0.002 },
  "muse-spark-1.3-contributor": { input: 0.1, output: 0.2, cache_read: 0.002 },
  "minimax-m2.1-free": { input: 0, output: 0, cache_read: 0 },
  "MiniMax-M2.1": { input: 0.5, output: 3, cache_read: 0.05 },
  // ── Xiaomi MiMo (mirrored from src/lib/pricing/seed-snapshot.json LiteLLM
  //    entries openrouter/xiaomi/mimo-*; queue rows report the bare names.
  //    Kept in lockstep with the matcher's litellm:prefix-strip resolution —
  //    cache_read for mimo-v2-flash uses novita's 0.02 (the lexicographically
  //    smallest provider key the matcher deterministically picks). ──
  "mimo-v2.6-pro-ultraspeed": { input: 4.35, output: 8.7, cache_read: 0.036, cache_write: 0 },
  "mimo-v2.6-pro": { input: 0.435, output: 0.87, cache_read: 0.0036, cache_write: 0 },
  "mimo-v2.6-flash": { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0 },
  "mimo-v2.5-pro": { input: 1, output: 3, cache_read: 0.2 },
  "mimo-v2.5": { input: 0.4, output: 2, cache_read: 0.08 },
  "mimo-v2-flash": { input: 0.1, output: 0.3, cache_read: 0.02 },
  // ── Sakana Fugu (OpenAI-compatible API via sakana.ai PAYG / OpenRouter,
  //    used through Codex/Cursor/Cline/ZCode etc.; mirrored from
  //    src/lib/pricing/curated-overrides.json). OpenRouter rate: $5/$30 per
  //    MTok in/out, cache_read $0.5/M; no cache-write surcharge so
  //    cache_write = input. ──
  "sakana/fugu-ultra": { input: 5, output: 30, cache_read: 0.5, cache_write: 5 },
  // ── Meituan LongCat-2.0, seen via ZCode custom-provider routing (#276;
  //    mirrored from src/lib/pricing/curated-overrides.json). Official
  //    longcat.chat launch-promo rate: RMB 2/0.04(cache hit)/8 per MTok
  //    in/read/out, converted at ~7.2 RMB/USD; standard list price is
  //    RMB 5/0.10/20 once the promo ends — re-verify before changing. No
  //    cache-write surcharge published, so cache_write = input. ──
  "longcat-2.0": { input: 0.278, output: 1.111, cache_read: 0.00556, cache_write: 0.278 },
  // Meituan LongCat-2.5 official PAYG USD limited-time rate ($0.30/$0.006/$1.20, no cache-write surcharge; 2026-12-30).
  "longcat-2.5": { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
  // ── StepFun Step 3.5/3.7 Flash (#283; mirrored from
  //    src/lib/pricing/curated-overrides.json). Official platform.stepfun.ai
  //    rates: 3.7-flash $0.20/$0.04(cache hit)/$1.15 per MTok in/read/out,
  //    3.5-flash $0.10/$0.02/$0.30. No cache-write surcharge published, so
  //    cache_write = input. ──
  "step-5": { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 },
  "step-5-preview": { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 },
  "step-3.7-flash": { input: 0.2, output: 1.15, cache_read: 0.04, cache_write: 0.2 },
  "step-3.5-flash": { input: 0.1, output: 0.3, cache_read: 0.02, cache_write: 0.1 },
  // ── Antigravity GPT-OSS bridge alias (source-scoped to source === "antigravity";
  //    mirrored from src/lib/pricing/curated-overrides.json). ──
  "antigravity-gpt-oss-120b": { input: 2.5, output: 10, cache_read: 0 },
};
const ZERO_PRICING = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
// iFlytek MaaS prices used by the AStudio source: RMB per million tokens,
// converted at 7.2 RMB/USD and rounded to two decimal places. Models without a cache-hit
// price use the regular input price; cache writes use the regular input price as well.
// AStudio homepage: https://agent.xfyun.cn/
// Official pricing source: https://maas.xfyun.cn/modelSquare
const IFLYTEK_MAAS_MODEL_PRICING: Record<string, { input: number; output: number; cache_read: number; cache_write?: number }> = {
  "spark-x2.6": { input: 0.13, output: 0.50, cache_read: 0.01, cache_write: 0.13 },
  "spark-x2.6-4b": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "spark-x2.6-1.7b": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "spark-x2.5": { input: 0.13, output: 0.50, cache_read: 0.02, cache_write: 0.13 },
  "spark-x2.5-4b": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "spark-x2.5-1.7b": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xopglm53": { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 },
  "xopdeepseekv4pro0813": { input: 1.25, output: 3.75, cache_read: 0.04, cache_write: 1.25 },
  "xopdeepseekv4flash0731": { input: 0.14, output: 0.28, cache_read: 0.03, cache_write: 0.14 },
  "xopkimik27code": { input: 0.90, output: 3.75, cache_read: 0.90, cache_write: 0.90 },
  "xopglm52": { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 },
  "xopdeepseekv4flash": { input: 0.14, output: 0.28, cache_read: 0.03, cache_write: 0.14 },
  "xopkimik26": { input: 0.90, output: 3.75, cache_read: 0.18, cache_write: 0.90 },
  "xopdeepseekv4pro": { input: 1.67, output: 3.33, cache_read: 0.14, cache_write: 1.67 },
  "xopqwen36v35b": { input: 0.15, output: 0.90, cache_read: 0.15, cache_write: 0.15 },
  "xophunyuan7bmt": { input: 0.07, output: 0.28, cache_read: 0.07, cache_write: 0.07 },
  "xoppaddleocrv16": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xsparkx2flash": { input: 0.14, output: 0.28, cache_read: 0.14, cache_write: 0.14 },
  "xopglm51": { input: 1.11, output: 3.89, cache_read: 0.22, cache_write: 1.11 },
  "xsparkx2": { input: 0.42, output: 0.42, cache_read: 0.42, cache_write: 0.42 },
  "xop35qwen2b": { input: 0.03, output: 0.06, cache_read: 0.03, cache_write: 0.03 },
  "xopqwen35397b": { input: 0.17, output: 1.00, cache_read: 0.17, cache_write: 0.17 },
  "xminimaxm25": { input: 0.29, output: 1.17, cache_read: 0.29, cache_write: 0.29 },
  "xopglm5": { input: 0.83, output: 3.06, cache_read: 0.17, cache_write: 0.83 },
  "xopkimik25": { input: 0.56, output: 2.92, cache_read: 0.56, cache_write: 0.56 },
  "xopdeepseekv32": { input: 0.14, output: 0.21, cache_read: 0.14, cache_write: 0.14 },
  "xop3qwencodernext": { input: 0.35, output: 1.39, cache_read: 0.35, cache_write: 0.35 },
  "xopglmv47flash": { input: 0.14, output: 0.21, cache_read: 0.14, cache_write: 0.14 },
  "xopglm47blth2": { input: 0.56, output: 2.22, cache_read: 0.56, cache_write: 0.56 },
  "xop3qwen32bvl": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "xopdeepseekocr": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xophunyuanocr": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xop3qwen80bnext": { input: 0.08, output: 0.33, cache_read: 0.08, cache_write: 0.08 },
  "xop3qwen235b2507": { input: 0.17, output: 1.67, cache_read: 0.17, cache_write: 0.17 },
  "xop3qwen30b2507": { input: 0.06, output: 0.63, cache_read: 0.06, cache_write: 0.06 },
  "xop3qwen235b": { input: 0.17, output: 1.67, cache_read: 0.17, cache_write: 0.17 },
  "xop3qwen30b": { input: 0.06, output: 0.63, cache_read: 0.06, cache_write: 0.06 },
  "xop3qwen32b": { input: 0.17, output: 1.67, cache_read: 0.17, cache_write: 0.17 },
  "xdeepseekv3": { input: 0.22, output: 0.89, cache_read: 0.22, cache_write: 0.22 },
  "xdeepseekr1": { input: 0.44, output: 1.78, cache_read: 0.44, cache_write: 0.44 },
  "xdeepseekr1qwen32b": { input: 0.22, output: 0.67, cache_read: 0.22, cache_write: 0.22 },
  "xopkimik2blth": { input: 0.56, output: 2.22, cache_read: 0.56, cache_write: 0.56 },
  "xopkimik2blins": { input: 0.56, output: 2.22, cache_read: 0.56, cache_write: 0.56 },
  "xop3qwen8breranker": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xop3qwen8bembedding": { input: 0.00, output: 0.00, cache_read: 0.00, cache_write: 0.00 },
  "xop3qwen0b6": { input: 0.04, output: 0.42, cache_read: 0.04, cache_write: 0.04 },
  "xop3qwen4b": { input: 0.04, output: 0.42, cache_read: 0.04, cache_write: 0.04 },
  "xqwen257bchat": { input: 0.07, output: 0.14, cache_read: 0.07, cache_write: 0.07 },
  "xop3qwen14b": { input: 0.14, output: 1.39, cache_read: 0.14, cache_write: 0.14 },
  "xop3qwen8b": { input: 0.07, output: 0.69, cache_read: 0.07, cache_write: 0.07 },
  "xsparkprox": { input: 1.11, output: 5.56, cache_read: 1.11, cache_write: 1.11 },
  "xspark13b6k": { input: 0.28, output: 0.83, cache_read: 0.28, cache_write: 0.28 },
  "spark mini": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "spark mini instruct": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "spark tiny": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "internlm2.5_7b_chat": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "internlm2.5_1.8b_chat": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_7b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "xsqwen2d53b": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_3b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_1.5b_instruct": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_1.5b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_0.5b_instruct": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "qwen_v2.5_0.5b_base": { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 },
  "xsqwenv2s1b5c": { input: 0.14, output: 0.28, cache_read: 0.14, cache_write: 0.14 },
  "xsqwenv2s0b5c": { input: 0.28, output: 0.56, cache_read: 0.28, cache_write: 0.28 },
  "xqwen14bchat": { input: 0.28, output: 0.83, cache_read: 0.28, cache_write: 0.28 },
};
function normalizeIFlytekMaasModel(model: string) {
  const lower = model.trim().toLowerCase();
  if (lower === "xsparkx2agent") return "xsparkx2";
  return lower;
}

// Schedule eligibility is separate from lookup: older cloud matchers can resolve
// a free, gateway or delivery route to a paid table entry.
function isDecemberStandardRoute(model = "", source = "") {
  const raw = model.trim().toLowerCase();
  const providerPath = raw.slice(0, Math.max(0, raw.lastIndexOf("/")));
  return !["ollama", "mlx", "lmstudio", "pi-github-copilot", "pi-copilot",
    "prime-agent-github-copilot", "prime-agent-copilot"].includes(source.trim().toLowerCase()) &&
    !/(?:^|[^a-z0-9])(?:local|unpriced|custom|reseller|ollama|mlx|lmstudio)(?:$|[^a-z0-9])/.test(providerPath) &&
    !/(?:^|[^a-z0-9])(?:free|cline-pass|batch|flex|priority)(?:$|[^a-z0-9])/.test(raw);
}

function isDecemberSolAlias(model = "", source = "") {
  const raw = model.trim().toLowerCase();
  const name = raw.slice(raw.lastIndexOf("/") + 1).trim()
    .replace(/\(\s*(thinking|minimal|low|medium|high|xhigh|max)\s*\)/g, " $1")
    .replace(/[\s_()]+/g, "-");
  const sol = /^(?:cursor-|gemini-)?gpt-5[.-]6(?:-?sol(?:thinking|minimal|low|medium|high|xhigh|max)?)?(?:-\d{4}-\d{2}-\d{2}|-\d{8})?(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/;
  if (sol.test(name)) return true;
  // Apply the same lookup decorations as the local source normalizers, only
  // after the cloud lookup has resolved the entry to Sol.
  const origin = source.toLowerCase();
  if (!["cursor", "antigravity", "zed", "claude", "pi-anthropic", "prime-agent-anthropic"].includes(origin)) return false;
  let normalized = (origin === "cursor" || origin === "antigravity" ? raw : raw.slice(raw.lastIndexOf("/") + 1))
    .replace(/\([^)]*\)/g, " ");
  if (origin === "antigravity") normalized = normalized.replace(/\b(thinking|minimal|xhigh|high|medium|low|fast)\b/g, " ");
  normalized = normalized.replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
  if (origin === "cursor") normalized = normalized.split("-").filter((part) =>
    !["thinking", "minimal", "xhigh", "high", "medium", "low"].includes(part)).join("-");
  return sol.test(normalized);
}

// Select the usage-time rate, or today's rate for an undated model card.
// Match by resolved table entry so free routes and unknown variants stay zero.
function getEffectivePricing(pricing: typeof MODEL_PRICING[string], at?: string, tier?: string, model?: string, source?: string) {
  // Both promotions ended after 2026-11-30. Neither provider specifies a
  // timezone; assume 2026-12-01T00:00:00Z. Argon routes to Carbon from
  // 2026-12-15 at the same rate. Gemini 4 cache writes remain unchanged.
  if (pricing === MODEL_PRICING["gemini-4-carbon"] ||
      pricing === MODEL_PRICING["gemini-4-argon"] ||
      pricing === MODEL_PRICING["gpt-5.6-sol"]) {
    if (!isDecemberStandardRoute(model, source)) return pricing;
    if (pricing === MODEL_PRICING["gpt-5.6-sol"] && model !== undefined && !isDecemberSolAlias(model, source)) return pricing;
    const parsed = at ? Date.parse(at) : NaN;
    const regular = Number.isFinite(parsed) ? parsed >= Date.parse("2026-12-01T00:00:00Z")
      : tier ? tier === "december_2026"
      : Date.now() >= Date.parse("2026-12-01T00:00:00Z");
    if (!regular) return pricing;
    return pricing === MODEL_PRICING["gpt-5.6-sol"]
      ? { ...pricing, input: 5, output: 30, cache_read: 0.5, cache_write: 6.25 }
      : { ...pricing, input: 4, output: 20, cache_read: 0.2 };
  }
  if (pricing === MODEL_PRICING.hy4 || pricing === MODEL_PRICING["hy4-agent"]) {
    const parsed = at ? Date.parse(at) : NaN;
    const regular = Number.isFinite(parsed) ? parsed >= Date.parse("2027-03-31T16:00:00Z")
      : tier ? tier === "hy4_list" : Date.now() >= Date.parse("2027-03-31T16:00:00Z");
    return regular ? { ...pricing, input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 } : pricing;
  }
  // Google specifies the date but no timezone: assume 2027-01-01T00:00:00Z.
  if (pricing !== MODEL_PRICING["gemini-3.6-flash"] &&
      pricing !== MODEL_PRICING["gemini-3.7-flash"] &&
      pricing !== MODEL_PRICING["gemini-3.8-flash"]) return pricing;
  const parsed = at ? Date.parse(at) : NaN;
  // Aggregation preserves the UTC price period in pricing_tier. Legacy peak
  // rows are introductory usage; undated model cards show today's list price.
  const regular = Number.isFinite(parsed) ? parsed >= Date.parse("2027-01-01T00:00:00Z")
    : tier ? tier === "gemini_2027"
    : Date.now() >= Date.parse("2027-01-01T00:00:00Z");
  return regular ? { ...pricing, input: 1.5, output: 7.5, cache_read: 0.15 } : pricing;
}

function getModelPricing(model: string, source = "") {
  if (!model) return ZERO_PRICING;
  if (source.toLowerCase() === "workbuddy-ai" && model.trim().toLowerCase() === "auto") return ZERO_PRICING;
  if (source.toLowerCase() === "acode") {
    const normalized = normalizeIFlytekMaasModel(model);
    // Undisclosed routing must not inherit generic aliases or fuzzy prices.
    if (normalized === "auto" || normalized.endsWith("-auto")) return ZERO_PRICING;
    const iFlytekMaasPricing = IFLYTEK_MAAS_MODEL_PRICING[normalized];
    if (iFlytekMaasPricing) return iFlytekMaasPricing;
  }
  // BuildItOmi Arka, verified 2027-01-01: https://arka.builditomi.com/billing
  // and https://arka.builditomi.com/docs. "arka" names the newest version.
  if (typeof model === "string" && model.toLowerCase().includes("arka")) {
    const rawArka = model.toLowerCase().trim();
    const arkaParts = rawArka.split("/");
    let arkaBase = arkaParts[arkaParts.length - 1].trim().replace(/\s+/g, "-");
    if (typeof source === "string" && source.toLowerCase() === "antigravity" && /^antigravity-arka(?:$|[-_: ])/.test(arkaBase)) {
      arkaBase = arkaBase.slice("antigravity-".length);
    }
    if (/^arka(?:$|[-_: ])/.test(arkaBase)) {
      const arkaAlias = /^(arka(?:-1[.-]3-max|-1[.-]2(?:-max)?|-1[.-]1)?)(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/.exec(arkaBase);
      const arkaName = arkaAlias ? arkaAlias[1].replace(/^arka-1[-.]([123])/, "arka-1.$1") : "";
      const arkaKey = arkaName === "arka" || arkaName === "arka-1.3-max" ? "arka-1.3-max"
        : arkaName === "arka-1.1" || arkaName === "arka-1.2" || arkaName === "arka-1.2-max" ? "arka-1.2-max" : "";
      const arkaFree =
        /(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/.test(rawArka) ||
        /cline-(?:free|pass)[-/]/.test(rawArka) ||
        (typeof source === "string" && ["ollama", "mlx", "lmstudio", "pi-github-copilot", "pi-copilot", "prime-agent-github-copilot", "prime-agent-copilot"].includes(source.toLowerCase()));
      const arkaBlocked =
        arkaFree ||
        /(?:^|\/)(?:local|unpriced|custom|ollama|mlx|lmstudio)\//.test(arkaParts.map((part) => part.trim()).join("/")) ||
        /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawArka) ||
        arkaParts.some((part) => !part.trim());
      if (!arkaBlocked && arkaKey) return MODEL_PRICING[arkaKey];
      if (arkaFree) return { input: 0, output: 0, cache_read: 0, cache_write: 0 };
      return ZERO_PRICING;
    } else if (
      /(?:^|[^a-z0-9])arka(?:$|[^a-z0-9])/.test(arkaBase) &&
      /(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/.test(rawArka)
    ) {
      return { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    }
  }
  const exact = MODEL_PRICING[model];
  if (exact) return exact;
  const lower = model.toLowerCase();
  // Apply the schedule only to official aliases. All other Hy4 names keep
  // the existing free/delivery guards and Preview-rate family fallback below.
  const rawHy4 = model.trim().toLowerCase();
  if (/(?:^|\/)hy4(?:-agent)?$/.test(rawHy4) &&
      !/(?:^|\/)(?:local|unpriced|custom|cline-free|cline-pass|free)\//.test(rawHy4) &&
      !lower.includes("cline-free/") && !lower.includes("cline-pass/") &&
      !/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawHy4)) {
    return MODEL_PRICING.hy4;
  }
  // Kimi K3.2 Flash (kimi-k3.2-flash / Kimi Code k3.2-flash) and the OpenAI
  // Cyber models (gpt-6.2-cyber, gpt-6-cyber, gpt-5.6-cyber), official rates
  // verified 2026-12-22. Same raw-id rule as the local matcher. Without it
  // kimi-k3.2-flash bills at the kimi-k3 rate, kimi/k3.2-flash at kimi-k2.5,
  // and gpt-5.6-cyber at the generic gpt-5.6 rate. Channel prefixes do not
  // change the rate; reasoning-effort decorations keep it. -fast / -priority,
  // -latest / -preview, dated snapshots, other suffixes, Batch/Flex, -free,
  // Cline free/pass gateways and local routes stay at zero.
  {
    const rawNewId = model.toLowerCase().trim();
    const foldedNewId = rawNewId.replace(/[^a-z0-9.]+/g, "-");
    const kimiFlashSku = foldedNewId.match(
      /(?:^|[^a-z0-9])(?:kimi-)?k3[.-]2-flash(?![0-9])(-.*)?$/,
    );
    const cyberSku = kimiFlashSku
      ? null
      : foldedNewId.match(/(?:^|[^a-z0-9])(gpt-6[.-]2-cyber|gpt-6-cyber|gpt-5[.-]6-cyber)(?![0-9])(-.*)?$/);
    if (kimiFlashSku || cyberSku) {
      const key = kimiFlashSku
        ? "kimi-k3.2-flash"
        : cyberSku![1].startsWith("gpt-6.2") || cyberSku![1].startsWith("gpt-6-2")
          ? "gpt-6.2-cyber"
          : cyberSku![1] === "gpt-6-cyber"
            ? "gpt-6-cyber"
            : "gpt-5.6-cyber";
      const suffix = ((kimiFlashSku ? kimiFlashSku[1] : cyberSku![2]) || "").replace(/-+$/, "");
      const allowed = /^(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/;
      const blockedRoute =
        /^(?:local|unpriced)\//.test(rawNewId) ||
        /(?:^|\/)cline-(?:free|pass)\//.test(rawNewId) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
        /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawNewId) ||
        rawNewId.endsWith("-free") ||
        rawNewId.endsWith(":free");
      if (blockedRoute || !allowed.test(suffix)) return ZERO_PRICING;
      return MODEL_PRICING[key];
    }
  }
  // xAI / Grok Build Grok 5 Beta (50% off list during beta, verified 2027-01-01):
  // standard (<256k) $1/$0.10/$3, long-context 576k (>=256k) $2/$0.20/$6.
  // Strict raw-id check mirrors matcher.js: allows provider prefixes, display
  // names ("Grok 5 Beta" / "Grok 5 Beta 576k"), and effort suffixes while
  // keeping unpublished SKUs (-fast, -preview, grok-5-betamax), -free,
  // Batch/Flex, Cline free/pass gateways, and local routes at zero.
  {
    const rawGrok5Id = model.toLowerCase().trim();
    const foldedGrok5Id = rawGrok5Id.replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
    const grok5Sku = foldedGrok5Id.match(
      /(?:^|[^a-z0-9])grok-5-beta(-576k)?(.*)$/,
    );
    if (grok5Sku) {
      const key = grok5Sku[1] ? "grok-5-beta-576k" : "grok-5-beta";
      const suffix = (grok5Sku[2] || "").replace(/-+$/, "");
      const allowed = /^(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/;
      const blockedRoute =
        /^(?:local|unpriced)\//.test(rawGrok5Id) ||
        /(?:^|\/)cline-(?:free|pass)\//.test(rawGrok5Id) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
        /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawGrok5Id) ||
        /(?:^|-)free(?:-|$)/.test(suffix) ||
        rawGrok5Id.endsWith("-free") ||
        rawGrok5Id.endsWith(":free");
      if (blockedRoute || !allowed.test(suffix)) return ZERO_PRICING;
      return MODEL_PRICING[key];
    }
  }
  // Claude Opus 5.5 fast mode and Claude Fable 5.1 (verified 2026-12-21).
  // Mirrors the local matcher's raw-id rule: channel prefixes do not change
  // the rate; thinking / effort decorations, Bedrock -vN:0 revisions, Vertex
  // @default / @dates, and -YYYYMMDD snapshots keep the rate. Floating
  // -latest / -preview ids, other suffixes, fable-5-1-fast, cline free/pass
  // gateways, Batch/Flex, -free, and local/ routes stay at zero instead of
  // inheriting Opus 5.5 standard, Opus 5, or Fable 5 rates.
  {
    const rawClaudeId = model.toLowerCase().trim();
    const foldedClaudeId = rawClaudeId.replace(/[^a-z0-9.]+/g, "-");
    // Opus 5.5 fast is recognised when the id carries a `fast` token anywhere
    // after the version (opus-5-5-fast, opus-5-5-thinking-fast,
    // opus-5-5-20261201-thinking-fast, version-first 5.5-opus-fast).
    const opusSku = foldedClaudeId.match(
      /(?:^|[^a-z0-9])(?:claude-)?(?:opus-5[.-]5|5[.-]5-opus)(-.*)?$/,
    );
    const opusFast = !!opusSku && /(?:^|-)fast(?:-|$)/.test(opusSku[1] || "");
    // `faster` / `fastx` are not the fast SKU; stop before contained exact
    // matching can treat them as claude-opus-5.5-fast.
    if (opusSku && !opusFast && /(?:^|-)fast/.test(opusSku[1] || "")) {
      return ZERO_PRICING;
    }
    const fableSku = opusFast
      ? null
      : foldedClaudeId.match(/(?:^|[^a-z0-9])(?:claude-)?fable-5[.-]1(.*)$/);
    if (opusFast || fableSku) {
      const fastSku = opusFast;
      const decoration = "(?:thinking|minimal|low|medium|high|xhigh|max)";
      const allowed = new RegExp(
        `^(?:-(?:${decoration}|${fastSku ? "fast|" : ""}default|\\d{8}|v\\d+-\\d+))*$`,
      );
      const suffix = ((fastSku ? opusSku?.[1] : fableSku?.[1]) || "").replace(/-+$/, "");
      const blockedClaudeRoute =
        /^(?:local|unpriced)\//.test(rawClaudeId) ||
        /(?:^|\/)cline-(?:free|pass)\//.test(rawClaudeId) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
        /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawClaudeId) ||
        rawClaudeId.endsWith("-free") ||
        rawClaudeId.endsWith(":free");
      if (blockedClaudeRoute || !allowed.test(suffix)) return ZERO_PRICING;
      return MODEL_PRICING[fastSku ? "claude-opus-5-5-fast" : "claude-fable-5-1"];
    }
    // Claude Opus 5.6 (standard $4/$20, fast mode $8/$40) and Claude Sonnet
    // 5.6 ($2/$10), official rates verified 2026-12-22. Without this, opus-5-6
    // ids fall to the broad `opus-5` fallback ($5/$25). Same decoration and
    // route rules as the Opus 5.5 fast / Fable 5.1 block above. Sonnet 5.6 has
    // no published fast SKU, so a `fast` marker leaves it at zero. The minor
    // must end or be followed by a non-digit so claude-opus-5-60 keeps its
    // existing fallback.
    {
      const opus56Sku = foldedClaudeId.match(
        /(?:^|[^a-z0-9])(?:claude-)?(?:opus-5[.-]6(?![0-9])|5[.-]6-opus)(-.*)?$/,
      );
      const sonnet56Sku = opus56Sku
        ? null
        : foldedClaudeId.match(
            /(?:^|[^a-z0-9])(?:claude-)?(?:sonnet-5[.-]6(?![0-9])|5[.-]6-sonnet)(-.*)?$/,
          );
      const sku56 = opus56Sku || sonnet56Sku;
      if (sku56) {
        const suffix56 = (sku56[1] || "").replace(/-+$/, "");
        const fast56 = /(?:^|-)fast(?:-|$)/.test(suffix56);
        const key56 = opus56Sku
          ? fast56
            ? "claude-opus-5-6-fast"
            : "claude-opus-5-6"
          : "claude-sonnet-5-6";
        const decoration56 = "(?:thinking|minimal|low|medium|high|xhigh|max)";
        const allowed56 = new RegExp(
          `^(?:-(?:${decoration56}|${opus56Sku && fast56 ? "fast|" : ""}default|\\d{8}|v\\d+-\\d+))*$`,
        );
        const blockedClaudeRoute56 =
          /^(?:local|unpriced)\//.test(rawClaudeId) ||
          /(?:^|\/)cline-(?:free|pass)\//.test(rawClaudeId) ||
          /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
          /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawClaudeId) ||
          rawClaudeId.endsWith("-free") ||
          rawClaudeId.endsWith(":free");
        if (blockedClaudeRoute56 || !allowed56.test(suffix56)) return ZERO_PRICING;
        return MODEL_PRICING[key56];
      }
    }
  }
  // Unknown delivery SKUs must not inherit a standard synchronous rate.
  // An explicitly curated exact Batch/Flex key above remains authoritative.
  if (/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(lower)) return ZERO_PRICING;
  if (source === "cline" && lower.endsWith(":free")) return ZERO_PRICING;
  // Free gateway SKUs append `-free` to the paid id (deepseek-v4.1-flash-free,
  // minimax-m2.5-free, Muse *-contributor-free). Exact MODEL_PRICING hits above
  // still win; this only blocks fuzzy/base-name inheritance (issue #744).
  if (lower.endsWith("-free")) return ZERO_PRICING;
  // Cline's own gateway namespaces (`cline-free/*` free tier, `cline-pass/*`
  // flat-rate Cline Pass) bill nothing per token, and the model id after the
  // slash must not inherit a public rate — cline-pass/glm-5.3 is not GLM-5.3
  // list price. Matched before every model-name matcher, mirroring the
  // curated-overrides.json `cline-gateway-models` fuzzy entries; a turn that
  // reports its own positive cost still wins earlier via
  // SOURCES_WITH_AUTHORITATIVE_COST.
  if (lower.includes("cline-free/") || lower.includes("cline-pass/")) return ZERO_PRICING;
  // Antigravity bridge alias is strictly source-scoped so openrouter/other
  // gpt-oss-120b rows stay unpriced unless an explicit key matches.
  if (source.toLowerCase() === "antigravity" && /^(?:gemini-)?gpt-oss-120b(?:-(?:control|tiered)(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))?|-(?:thinking|minimal|low|medium|high|xhigh|fast)(?:-(?:control|tiered))?)?$/.test(lower.trim())) {
    return MODEL_PRICING["antigravity-gpt-oss-120b"];
  }
  // Do not guess prices for unannounced GPT-6.3 SKUs or dated snapshots.
  const gpt63 = lower.trim().match(/gpt-6[.-]3(?:-(.*))?$/);
  if (gpt63) {
    const known = /^(astra-law|astra-healthcare|astra)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.exec(gpt63[1] || "");
    return known ? MODEL_PRICING[`gpt-6.3-${known[1]}`] : ZERO_PRICING;
  }
  // Do not guess prices for unannounced GPT-6.2 SKUs or dated snapshots.
  const gpt62 = lower.trim().match(/gpt-6[.-]2(?:-(.*))?$/);
  if (gpt62) {
    const known = /^(astra-law|astra-healthcare|sol-healthcare|astra|sol)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.exec(gpt62[1] || "");
    return known ? MODEL_PRICING[`gpt-6.2-${known[1]}`] : ZERO_PRICING;
  }
  // Official GPT-6.1 Terra / GPT-6 Luna Healthcare configurations. Same strict
  // alias set as GPT-6.2/6.3 Healthcare. Must precede the broad
  // includes("gpt-6.1-terra") matcher so unknown Healthcare suffixes (-pro,
  // -preview, -latest, dated snapshots) do not inherit the base Terra rate.
  const terraLunaHealthcare = lower
    .trim()
    .match(/(?:^|[^a-z0-9])(gpt-6[.-]1-terra-healthcare|gpt-6-luna-healthcare)(.*)$/);
  if (terraLunaHealthcare) {
    // Flattened Cline gateway ids (cline-free-..., cline-pass-...) bill nothing.
    if (/(?:^|[^a-z0-9])cline-(?:free|pass)-/.test(lower.trim())) return ZERO_PRICING;
    const suffix = terraLunaHealthcare[2];
    const known = suffix === "" || /^-?(?:low|medium|high|xhigh|max)(?:-fast)?$|^-fast$/.test(suffix);
    if (!known) return ZERO_PRICING;
    return MODEL_PRICING[terraLunaHealthcare[1].includes("luna") ? "gpt-6-luna-healthcare" : "gpt-6.1-terra-healthcare"];
  }
  // Fable 5.2 before the broad fable matcher, or claude-fable-5-2 bills at the
  // Fable 5 $10/$50 rate. Fast before 5.2 (the "fable-5.2" needle is a prefix
  // of "fable-5.2-fast"), and -latest never matches: it is a floating alias
  // the Anthropic docs did not pin to 5.2 on 2026-11-10.
  if (/(?:^|\/)claude-fable-latest(?:$|[^a-z0-9])/.test(lower)) return ZERO_PRICING;
  if (/(?:^|\/)claude-mythos-(?:latest|preview)(?:$|[^a-z0-9])/.test(lower)) return ZERO_PRICING;
  const fableKey = lower.replace(/[^a-z0-9./]+/g, "-");
  // The minor must end or be followed by a non-digit. Without that boundary
  // the dated Fable 5 ids (claude-fable-5-20250901) and fable-5-20 contain
  // "fable-5-2" / "fable-5.2" and bill at the 5.2 rate.
  if (/fable-5[.-]2-fast(?:$|[^0-9])/.test(fableKey)) return MODEL_PRICING["claude-fable-5-2-fast"];
  if (/fable-5[.-]2(?:$|[^0-9])/.test(fableKey)) return MODEL_PRICING["claude-fable-5-2"];
  if (lower.includes("fable")) return MODEL_PRICING["claude-fable-5"];
  // Mythos family is version-bounded the same way. No broad mythos fallback:
  // a generic includes("mythos") would bill Mythos 5 / 5.1 / unknown SKUs
  // at the 5.2 rate. Bare mythos-5 uses a tighter end class so 5-1 / 5.2
  // / 5-20 cannot inherit Mythos 5 ($10/$50, cache hit $1).
  if (/mythos-5[.-]2-fast(?:$|[^0-9])/.test(fableKey)) return MODEL_PRICING["claude-mythos-5-2-fast"];
  if (/mythos-5[.-]2(?:$|[^0-9])/.test(fableKey)) return MODEL_PRICING["claude-mythos-5-2"];
  if (/mythos-5[.-]1(?:$|[^0-9])/.test(fableKey)) return MODEL_PRICING["claude-mythos-5-1"];
  if (/mythos-5(?:$|[^0-9.-])/.test(fableKey)) return MODEL_PRICING["claude-mythos-5"];
  // Opus 5 fast mode bills at 2x the standard Opus tier ($10/$50), so the
  // -fast matcher must precede both the opus-5 and the generic opus fallback.
  if (/opus-5[.-]5(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-opus-5-5"];
  if (/sonnet-5[.-]5(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-sonnet-5-5"];
  if (/sonnet-5(?:$|[^0-9.-])/.test(lower)) return MODEL_PRICING["claude-sonnet-5"];
  if (lower.includes("opus-5-fast")) return MODEL_PRICING["claude-opus-5-fast"];
  if (lower.includes("opus-5")) return MODEL_PRICING["claude-opus-5"];
  if (lower.includes("opus")) return MODEL_PRICING["claude-opus-4-6"];
  if (/haiku-5[.-]5(?:$|[^0-9.])/.test(lower)) return MODEL_PRICING["claude-haiku-5-5"];
  if (lower.includes("haiku")) return MODEL_PRICING["claude-haiku-4-5-20251001"];
  if (lower.includes("sonnet")) return MODEL_PRICING["claude-sonnet-4-6"];
  if (lower.includes("gpt-6-astra") && !lower.includes("healthcare")) return MODEL_PRICING["gpt-6-astra"];
  if (lower.includes("gpt-6-sol") && !lower.includes("healthcare")) return MODEL_PRICING["gpt-6-sol"];
  if (lower.includes("gpt-6.1-sol") && !lower.includes("healthcare")) return MODEL_PRICING["gpt-6.1-sol"];
  if (lower.includes("gpt-6.1-terra")) return MODEL_PRICING["gpt-6.1-terra"];
  // gpt-5.6 tiers: sol/terra/luna carry reasoning-effort suffixes (solhigh,
  // etc.), so match by substring. Specific tiers precede the generic gpt-5.6
  // fallback (the public gpt-5.6 alias points to the flagship sol tier).
  if (lower.includes("gpt-5.6-sol")) return MODEL_PRICING["gpt-5.6-sol"];
  if (lower.includes("gpt-5.6-terra")) return MODEL_PRICING["gpt-5.6-terra"];
  if (lower.includes("gpt-5.6-luna")) return MODEL_PRICING["gpt-5.6-luna"];
  if (lower.includes("gpt-5.6")) return MODEL_PRICING["gpt-5.6-sol"];
  if (lower.includes("gpt-5.4-pro")) return MODEL_PRICING["gpt-5.4-pro"];
  if (lower.includes("gpt-5.4")) return MODEL_PRICING["gpt-5.4"];
  if (lower.includes("gpt-5.5")) return MODEL_PRICING["gpt-5.5"];
  if (lower.includes("gpt-5-mini")) return MODEL_PRICING["gpt-5-mini"];
  if (lower.includes("gpt-5.3")) return MODEL_PRICING["gpt-5.3-codex"];
  if (lower.includes("gpt-5.2")) return MODEL_PRICING["gpt-5.2"];
  // -codex-mini variants (e.g. gpt-5.1-codex-mini-high) must resolve before
  // the broader gpt-5.1 matcher — the base codex rate is 5x the mini rate.
  if (lower.includes("gpt-5.1-codex-mini")) return MODEL_PRICING["gpt-5.1-codex-mini"];
  if (lower.includes("gpt-5.1")) return MODEL_PRICING["gpt-5.1-codex"];
  if (lower.includes("gpt-5")) return MODEL_PRICING["gpt-5"];
  // Standard Gemini 4 SKUs, their effort levels, and verified Antigravity
  // backend serving-arm suffixes (-control, -tiered); other variants have
  // independent prices, including Carbon Cyber Permissive.
  if (lower.includes("gemini-4-argon") || lower.includes("gemini-4.argon")) return MODEL_PRICING["gemini-4-argon"];
  const gemini4 = lower.trim().match(/(?:^|\/)gemini-4[.-](carbon|hydrogen|neon)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/);
  if (gemini4) return MODEL_PRICING[`gemini-4-${gemini4[1]}`];
  if (/(?:^|\/)(?:gemini-helium|gemini-?4-?helium)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(lower.trim())) return MODEL_PRICING["gemini-helium"];
  if (/(?:^|\/)muse-wonder-1[.-]0(?:-(?:minimal|low|medium|high|xhigh|extra-high|max))?$/.test(lower)) return MODEL_PRICING["muse-wonder-1.0"];
  // Gemini 3.8/3.7/3.6 Flash introductory Standard rates must precede the
  // gemini-3 catch-all (which bills at gemini-3-flash-preview). Alternate
  // SKUs (cyber, tts, lite, image, live) and unknown suffixes such as -n have
  // no published rate here — return zero rather than inventing a rate or
  // inheriting preview (#1063). Reasoning-effort suffixes and Antigravity
  // serving-arm suffixes (-control, -tiered) keep the published Flash rate.
  const gemini3Flash = lower.trim().match(/(?:^|[^a-z0-9])gemini-3[.-]([678])-flash(.*)$/);
  if (gemini3Flash) {
    if (!/^(?:-(?:control|tiered)(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))*|(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))+(?:-(?:control|tiered))?)?$/.test(gemini3Flash[2])) {
      return ZERO_PRICING;
    }
    return MODEL_PRICING[`gemini-3.${gemini3Flash[1]}-flash`];
  }
  if (/gemini-3\.5-flash(?!-(?:cyber|tts|lite|image|live))/.test(lower)) return MODEL_PRICING["gemini-3.5-flash"];
  // gemini-3 pro tiers (gemini-3-pro, gemini-3.1-pro, -high, -customtools…)
  // must not fall through to the flash rate (4x undercount).
  if (lower.includes("gemini-3") && lower.includes("pro")) return MODEL_PRICING["gemini-3-pro-preview"];
  if (lower.includes("gemini-3")) return MODEL_PRICING["gemini-3-flash-preview"];
  if (lower.includes("gemini-2.5")) return MODEL_PRICING["gemini-2.5-pro"];
  if (lower.includes("minimax-m3.1-flash") || lower.includes("minimax-m3-1-flash")) return MODEL_PRICING["MiniMax-M3.1-Flash"];
  if (lower.includes("minimax-m4-highspeed")) return MODEL_PRICING["MiniMax-M4-Highspeed"];
  if (lower.includes("minimax-m4")) return MODEL_PRICING["MiniMax-M4"];
  if (lower.includes("minimax-m3")) return MODEL_PRICING["minimax-m3"];
  if (lower.includes("minimax-m2.7-highspeed")) return MODEL_PRICING["MiniMax-M2.7-highspeed"];
  if (lower.includes("minimax-m2.7")) return MODEL_PRICING["MiniMax-M2.7"];
  if (lower.includes("deepseek-v4.1-flash")) return MODEL_PRICING["deepseek-v4.1-flash"];
  if (lower.includes("deepseek-flash")) return MODEL_PRICING["deepseek-flash"];
  if (lower.includes("deepseek-v4-flash")) return MODEL_PRICING["deepseek-v4-flash"];
  if (lower.includes("deepseek-v4-pro")) return MODEL_PRICING["deepseek-v4-pro"];
  if (lower.includes("deepseek-reasoner")) return MODEL_PRICING["deepseek-reasoner"];
  if (lower.includes("deepseek-chat")) return MODEL_PRICING["deepseek-chat"];
  // Cursor Grok 4.7/4.6/4.5 Fast SKUs must precede the generic grok-4 matcher
  // (substring "grok-4" would otherwise bill Cursor Fast rows at xAI grok-4 rates).
  if (lower.includes("grok-4.7") && lower.includes("fast")) return MODEL_PRICING["cursor-grok-4.7-fast"];
  if (lower.includes("grok-4.7")) return MODEL_PRICING["cursor-grok-4.7"];
  if (lower.includes("grok-4.6") && lower.includes("fast")) return MODEL_PRICING["cursor-grok-4.6-fast"];
  if (lower.includes("grok-4.6")) return MODEL_PRICING["cursor-grok-4.6"];
  if (lower.includes("grok-4.5") && lower.includes("fast")) return MODEL_PRICING["cursor-grok-4.5-fast"];
  if (lower.includes("grok-4.5")) return MODEL_PRICING["cursor-grok-4.5"];
  if (lower.includes("grok-build")) return MODEL_PRICING["grok-build"];
  if (lower.includes("grok-4-fast")) return MODEL_PRICING["grok-4-fast"];
  // grok-4-1-fast-* must precede the generic grok-4 matcher. Cloud rows may
  // carry a provider prefix or `-latest` suffix (e.g. xai/grok-4-1-fast-
  // non-reasoning-latest), and the substring "grok-4-fast" does NOT match
  // "grok-4-1-fast" (the "-1-" separates them). Without this specific match
  // these rows fall through to grok-4 and get billed at $3/$15 MTok instead
  // of the $0.20/$0.50 MTok fast-tier rate (15x / 30x overestimate).
  if (lower.includes("grok-4-1-fast")) return MODEL_PRICING["grok-4-1-fast-non-reasoning"];
  if (lower.includes("grok-4")) return MODEL_PRICING["grok-4"];
  // k3.1-pro-highspeed before k3.1-pro before kimi-k3 (substring trap).
  if (lower.includes("kimi-k3.1-pro-highspeed") || lower.includes("k3.1-pro-highspeed") || lower.includes("k3.1pro-highspeed")) {
    return MODEL_PRICING["kimi-k3.1-pro-highspeed"];
  }
  if (lower.includes("kimi-k3.1-pro") || lower.includes("k3.1-pro") || lower.includes("k3.1pro")) {
    return MODEL_PRICING["kimi-k3.1-pro"];
  }
  if (lower.includes("kimi-k3")) return MODEL_PRICING["kimi-k3"];
  // Bare "k3" alias from Kimi Code (or provider-prefixed "*/k3"); the exact
  // key above only catches the unprefixed form. Do not treat k3.1* as bare k3.
  if (lower === "k3" || lower.endsWith("/k3")) return MODEL_PRICING["kimi-k3"];
  if (lower.includes("kimi-k2.7-code")) return MODEL_PRICING["kimi-k2.7-code"];
  if (lower.includes("kimi-k2.6")) return MODEL_PRICING["kimi-k2.6"];
  // K2.8 Preview aliases must not inherit kimi-k2.5 (#766). Stay unpriced
  // until an official per-token public rate exists (Kimi Code is mostly quota).
  if (
    lower.includes("kimicoding") ||
    lower.includes("kimi-k2.8") ||
    lower === "k2.8" ||
    lower.endsWith("/k2.8")
  ) {
    return ZERO_PRICING;
  }
  if (lower.includes("kimi")) return MODEL_PRICING["kimi-k2.5"];
  // MiMo ordering: more specific suffixes first (mimo-v2.5-pro before
  // mimo-v2.5 which is a substring; the free tier is a distinct name).
  if (lower.includes("mimo-v2-pro-free")) return MODEL_PRICING["mimo-v2-pro-free"];
  if (!/(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower)) {
    if (/(?:^|\/)mimo-v2\.6-pro-ultraspeed$/.test(lower.trim()))
      return MODEL_PRICING["mimo-v2.6-pro-ultraspeed"];
    if (/(?:^|\/)mimo-v2\.6-pro$/.test(lower.trim()))
      return MODEL_PRICING["mimo-v2.6-pro"];
    if (/(?:^|\/)mimo-v2\.6-flash$/.test(lower.trim()))
      return MODEL_PRICING["mimo-v2.6-flash"];
  }
  if (lower.includes("mimo-v2.5-pro")) return MODEL_PRICING["mimo-v2.5-pro"];
  if (lower.includes("mimo-v2.5")) return MODEL_PRICING["mimo-v2.5"];
  if (lower.includes("mimo-v2-flash")) return MODEL_PRICING["mimo-v2-flash"];
  // GLM ordering: more specific suffixes (-airx/-air/-x/-flash/-flashx/-turbo)
  // must precede the base matchers. glm-5.1 must precede glm-5 (substring).
  if (lower.includes("glm-4.5-airx")) return MODEL_PRICING["glm-4.5-airx"];
  if (lower.includes("glm-4.5-air")) return MODEL_PRICING["glm-4.5-air"];
  if (lower.includes("glm-4.5-x")) return MODEL_PRICING["glm-4.5-x"];
  if (lower.includes("glm-4.5-flash")) return MODEL_PRICING["glm-4.5-flash"];
  if (lower.includes("glm-4.5")) return MODEL_PRICING["glm-4.5"];
  if (lower.includes("glm-4.7-flashx")) return MODEL_PRICING["glm-4.7-flashx"];
  if (lower.includes("glm-4.7-flash")) return MODEL_PRICING["glm-4.7-flash"];
  if (lower.includes("glm-4.7")) return MODEL_PRICING["glm-4.7"];
  if (lower.includes("glm-4.6")) return MODEL_PRICING["glm-4.6"];
  if (lower.includes("glm-5.4")) return MODEL_PRICING["glm-5.4"];
  if (lower.includes("glm-5.3-flashx-legal")) return MODEL_PRICING["glm-5.3-flashx-legal"];
  if (lower.includes("glm-5.3-flashx")) return MODEL_PRICING["glm-5.3-flashx"];
  if (lower.includes("glm-5.3-flash")) return MODEL_PRICING["glm-5.3-flash"];
  if (lower.includes("glm-5.3")) return MODEL_PRICING["glm-5.3"];
  if (lower.includes("glm-5-turbo")) return MODEL_PRICING["glm-5-turbo"];
  if (lower.includes("glm-5.2")) return MODEL_PRICING["glm-5.2"];
  if (lower.includes("glm-5.1")) return MODEL_PRICING["glm-5.1"];
  if (lower.includes("glm-5")) return MODEL_PRICING["glm-5"];
  if (lower.includes("kiro")) return MODEL_PRICING["kiro-cli-agent"];
  if (lower.includes("hy3")) return MODEL_PRICING["hy3-preview-agent"];
  if (/(?:^|\/)qwen3[.-]8-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim())) return MODEL_PRICING["qwen3.8-flash"];
  if (/(?:^|\/)qwen3[.-]8-max(?:-0902|-\d{4}-\d{2}-\d{2})?$/.test(lower.trim())) return MODEL_PRICING["qwen3.8-max"];
  if (/(?:^|\/)qwen4-max-preview$/.test(lower.trim())) return MODEL_PRICING["qwen4-max-preview"];
  if (/(?:^|\/)qwen4-max(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim())) return MODEL_PRICING["qwen4-max"];
  if (lower.includes("hy4-flash")) return MODEL_PRICING["hy4-flash"];
  if (lower.includes("hy4")) return MODEL_PRICING["hy4-preview"];
  if (lower.includes("composer-2.5") && lower.includes("fast")) return MODEL_PRICING["composer-2.5-fast"];
  if (lower.includes("composer-2.5")) return MODEL_PRICING["composer-2.5"];
  if (lower.includes("composer-2-fast")) return MODEL_PRICING["composer-2-fast"];
  if (lower.includes("composer-2")) return MODEL_PRICING["composer-2"];
  if (lower.includes("composer-1.5")) return MODEL_PRICING["composer-1.5"];
  if (lower.includes("composer")) return MODEL_PRICING["composer-1"];
  if (lower.includes("fugu")) return MODEL_PRICING["sakana/fugu-ultra"];
  if (lower.includes("longcat-2.5")) return MODEL_PRICING["longcat-2.5"];
  if (lower.includes("longcat")) return MODEL_PRICING["longcat-2.0"];
  // StepFun ordering: dated snapshots (step-3.5-flash-2603) hit the specific
  // matchers; bare "stepfun" (e.g. openrouter stepfun/…) falls back to 3.7.
  if (/(?:^|\/)step-5-preview$/.test(lower.trim())) return MODEL_PRICING["step-5-preview"];
  if (/(?:^|\/)step-5$/.test(lower.trim())) return MODEL_PRICING["step-5"];
  if (lower.includes("step-3.7-flash")) return MODEL_PRICING["step-3.7-flash"];
  if (lower.includes("step-3.5-flash")) return MODEL_PRICING["step-3.5-flash"];
  if (lower.includes("stepfun")) return MODEL_PRICING["step-3.7-flash"];
  if (lower === "auto") return MODEL_PRICING["composer-1"];
  return ZERO_PRICING;
}

function getRowPricing(row: { model?: string; source?: string; hour_start?: string; timestamp?: string; pricing_tier?: string }) {
  // Undated usage is legacy history, even after the wall clock crosses 2027.
  const pricing = getEffectivePricing(getModelPricing(row.model || "", row.source), row.hour_start || row.timestamp, row.pricing_tier || "peak", row.model || "", row.source);
  if ((row.source || "").toLowerCase() === "acode") return pricing;
  const lower = String(row.model || "").toLowerCase();
  if (
    !lower.includes("deepseek-v4-flash") &&
    !lower.includes("deepseek-v4.1-flash") &&
    !lower.includes("deepseek-flash") &&
    !lower.includes("deepseek-v4-pro")
  ) return pricing;
  let offPeak = row.pricing_tier === "off_peak";
  if (!row.pricing_tier && row.hour_start) {
    const timestamp = Date.parse(row.hour_start);
    if (Number.isFinite(timestamp)) {
      const hour = new Date(timestamp).getUTCHours();
      offPeak = !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
      // From 00:00 Beijing time on 2026-08-23 (2026-08-22T16:00Z) DeepSeek bills
      // whole Beijing weekends off-peak, peak hours included. That weekend runs
      // 16:00Z Friday to 16:00Z Sunday, so the +08:00 shift before getUTCDay()
      // is what puts both edges in the right place; reading the weekday off the
      // raw instant marks a different 48 hours. China has had no daylight saving
      // since 1991. https://api-docs.deepseek.com/quick_start/pricing/
      if (timestamp >= Date.UTC(2026, 7, 22, 16, 0, 0)) {
        const beijingDay = new Date(timestamp + 8 * 60 * 60 * 1000).getUTCDay();
        if (beijingDay === 0 || beijingDay === 6) offPeak = true;
      }
    }
  }
  if (!offPeak) return pricing;
  return { input: pricing.input * 0.5, output: pricing.output * 0.5, cache_read: pricing.cache_read * 0.5, cache_write: (pricing.cache_write || 0) * 0.5 };
}


interface HourlyRow {
  hour_start: string;
  source: string;
  model: string;
  total_tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  conversations: number | null;
}

interface GroupedRow {
  bucket: string;
  source: string;
  model: string;
  total_tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_cost_usd?: number | null;
  cost_provenance?: CloudCostProvenance;
  conversations: number | null;
  pricing_tier?: string;
}

/**
 * What account_summary_compact() returns. Everything this endpoint actually
 * emits, and nothing more:
 *
 *  - cost_dims:    [source, model, pricing_tier, input, output, cache_read,
 *                  cache_write, reasoning] summed over the requested [from, to]
 *                  with the day dimension dropped. Pricing depends only on
 *                  (source, model, pricing_tier) and computeRowCost is linear in
 *                  every token column, so folding the days away before pricing is
 *                  exact. Checked against the per-day path on 12 real heavy
 *                  accounts: worst relative difference 8.5e-16 (double epsilon),
 *                  zero differences at the emitted toFixed(6).
 *  - day_rollup:   [local day, total_tokens, conversations] over the whole
 *                  rolling window, which is all last_7d / last_30d need.
 *  - range_totals: token columns + conversation_count + active_days over
 *                  [from, to].
 */
interface CompactSummary {
  cost_dims: [string | null, string | null, string | null, number | string, number | string, number | string, number | string, number | string, CloudCostProvenance?][];
  day_rollup: [string, number | string, number | string][];
  range_totals: Record<string, number | string>;
}

interface SummaryWire {
  source_names: (string | null)[];
  model_names: (string | null)[];
  pricing_tiers: (string | null)[];
  cost_dims: [number, number, number, ...(number | string)[]][];
  day_start: string | null;
  day_rollup: [number, number | string, number | string][];
  range_totals: (number | string)[];
}

const SUMMARY_TOTAL_KEYS = [
  "total_tokens", "input_tokens", "output_tokens", "cached_input_tokens",
  "cache_creation_input_tokens", "reasoning_output_tokens", "conversation_count", "active_days",
];

function decodeSummaryWire(data: unknown): CompactSummary {
  const payload = (data ?? {}) as Partial<CompactSummary> | SummaryWire;
  // The SQL wrapper returns the legacy object when dictionary metadata would
  // increase transfer size. Positional totals distinguish the smaller format.
  if (!Array.isArray(payload.range_totals)) {
    const compact = payload as Partial<CompactSummary>;
    return {
      cost_dims: Array.isArray(compact.cost_dims) ? compact.cost_dims : [],
      day_rollup: Array.isArray(compact.day_rollup) ? compact.day_rollup : [],
      range_totals: compact.range_totals ?? {},
    };
  }
  const wire = payload as SummaryWire;
  // Missing trailing slots mean numeric zero. Keep explicit values, including
  // numeric strings, unchanged before the existing price calculation.
  const token = (row: SummaryWire["cost_dims"][number], index: number): number | string =>
    index < row.length ? row[index] : 0;
  const startMs = Date.parse(`${wire.day_start}T00:00:00Z`);
  return {
    cost_dims: wire.cost_dims.map((row): CompactSummary["cost_dims"][number] => [
      wire.source_names[row[0]], wire.model_names[row[1]], wire.pricing_tiers[row[2]],
      token(row, 3), token(row, 4), token(row, 5), token(row, 6), token(row, 7),
    ]),
    day_rollup: wire.day_rollup.map((row) => [
      new Date(startMs + row[0] * 86_400_000).toISOString().slice(0, 10), row[1], row[2],
    ]),
    range_totals: Object.fromEntries(SUMMARY_TOTAL_KEYS.map((key, index) => [key, wire.range_totals[index]])),
  };
}

const COMPACT_TTL_MS = 30_000;
const COMPACT_STALE_IF_ERROR_MS = 5 * 60_000;
const compactCache = new Map<string, { fetchedAt: number; value: CompactSummary }>();
const compactInFlight = new Map<string, Promise<CompactSummary>>();

/**
 * Server-side aggregation, folded down to what this endpoint emits.
 *
 * account_summary_compact() runs the very same account_usage_grouped_cached()
 * scan underneath — same 30s shared Postgres cache, same cross-device dedup —
 * but does the day/model rollup in Postgres instead of shipping every
 * (bucket, source, model, pricing_tier) row to the edge to be summed and then
 * dropped. This endpoint never emitted per-day rows at all: it emits totals, a
 * day count and two rolling windows. A 30-day window for a heavy account goes
 * from ~99 KB to ~4.8 KB, and the common `from=today&to=today` poll to ~1.6 KB
 * (~98% less). Measured p90 also drops from ~7.3s to ~1.1s, because the tail was
 * large-payload transfer jitter rather than query time.
 */
async function fetchCompactSummary(
  client: ReturnType<typeof createClient>,
  userId: string,
  requestedDeviceId: string | null,
  fromIso: string,
  toIso: string,
  rangeFrom: string,
  rangeTo: string,
  tz: string | null,
  tzOffsetMinutes: number | null,
): Promise<CompactSummary> {
  const cacheKey = JSON.stringify([userId, requestedDeviceId, fromIso, toIso, rangeFrom, rangeTo, tz, tzOffsetMinutes]);
  const cached = compactCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < COMPACT_TTL_MS) return cached.value;
  const existing = compactInFlight.get(cacheKey);
  if (existing) return existing;

  const pending = (async () => {
    try {
      const { data, error } = await client.database.rpc("account_summary_wire", {
        p_user_id: userId,
        p_device_id: requestedDeviceId,
        p_from: fromIso,
        p_to: toIso,
        p_tz: tz,
        p_offset_min: tzOffsetMinutes,
        p_range_from: rangeFrom,
        p_range_to: rangeTo,
      });
      if (error) throw new Error(error.message);
      const value = decodeSummaryWire(data);
      const proven = await attachCloudCostProvenance(client, value.cost_dims.map(dim => ({
        source: dim[0] || "", model: dim[1] || "unknown", pricing_tier: dim[2] || "peak",
        input_tokens: dim[3], output_tokens: dim[4], cached_input_tokens: dim[5],
        cache_creation_input_tokens: dim[6], reasoning_output_tokens: dim[7],
      })), { p_user_id: userId, p_device_id: requestedDeviceId, p_from: fromIso, p_to: toIso,
        p_tz: tz, p_offset_min: tzOffsetMinutes, p_range_from: rangeFrom, p_range_to: rangeTo }, true);
      proven.forEach((row, index) => { if (row.cost_provenance) value.cost_dims[index][8] = row.cost_provenance; });
      compactCache.set(cacheKey, { fetchedAt: Date.now(), value });
      if (compactCache.size > 64) {
        const oldest = compactCache.keys().next().value;
        if (oldest) compactCache.delete(oldest);
      }
      return value;
    } catch (error) {
      const stale = compactCache.get(cacheKey);
      if (stale && Date.now() - stale.fetchedAt < COMPACT_STALE_IF_ERROR_MS) return stale.value;
      throw error;
    }
  })().finally(() => compactInFlight.delete(cacheKey));
  compactInFlight.set(cacheKey, pending);
  return pending;
}

function computeRowCost(row: GroupedRow): number {
  if (row.source === "grok") {
    const free = String(row.model || "").toLowerCase();
    if (free.includes("build-free") || free.includes("free-tier") || free.endsWith("-free")) return 0;
  }
  if (row.cost_provenance && (row.source === "grok" || row.source === "cursor")) {
    const cost = coveredRowCost(row, computeRowCost);
    if (cost !== undefined) return cost;
  }
  if (row.source === "cursor" && /^grok-bot-/i.test(String(row.model || ""))) return 0;

  // LM Studio developer-server and LM Link traffic is local inference. Its
  // logs do not represent Bionic Secure Cloud billing.
  if (row.source === "lmstudio") return 0;
  // Pi's GitHub Copilot provider is subscription-backed. Keep its token
  // counts, but do not reprice the recorded Claude model as Anthropic API use.
  if (row.source === "pi-github-copilot" || row.source === "pi-copilot") return 0;
  const reportedCost = Number(row.total_cost_usd);
  if (
    SOURCES_WITH_AUTHORITATIVE_COST.has(row.source) &&
    Number.isFinite(reportedCost) &&
    reportedCost > 0
  ) return reportedCost;
  // WorkBuddy's auto-router logs model="auto"; price it as its default Hunyuan
  // model (hy3-preview-agent) so it isn't billed as Cursor's composer-1. Mirrors
  // normalizeWorkbuddyModel in src/lib/pricing/matcher.js.
  // Local runtimes (Ollama, MLX) run on the user's machine: never priced per
  // token. Mirrors the local-runtime rule in src/lib/pricing/matcher.js.
  if (row.source === "ollama" || row.source === "mlx") return 0;
  const rawModel = String(row.model || "").trim();
  const unslothUnpriced =
    row.source === "unsloth" && /^(local|unpriced)\//i.test(rawModel);
  const modelForPricing = unslothUnpriced
    ? "__tokentracker_unpriced_unsloth_model__"
    : row.source === "workbuddy" && rawModel.toLowerCase() === "auto"
      ? "hy3-preview-agent"
      : rawModel;
  const p = getRowPricing({ ...row, model: modelForPricing });
  // Codex / every-code fold reasoning into output_tokens (OpenAI convention),
  // so charging reasoning_output_tokens again at the output rate double-counts.
  // Must stay in lockstep with src/lib/pricing/index.js:computeRowCost and
  // tokentracker-leaderboard-refresh.ts (both guard on source).
  const reasoningCost =
    row.source === "codex" || row.source === "acode" || row.source === "every-code" ||
      row.source === "cline" || row.source === "omo" || row.source === "muse" ||
      row.source === "free-pi"
      ? 0
      : (Number(row.reasoning_output_tokens) || 0) * (p.output || 0);
  return (
    ((Number(row.input_tokens) || 0) * (p.input || 0) +
      (Number(row.output_tokens) || 0) * (p.output || 0) +
      (Number(row.cached_input_tokens) || 0) * (p.cache_read || 0) +
      (Number(row.cache_creation_input_tokens) || 0) * ((p.cache_write ?? 0)) +
      reasoningCost) /
    1_000_000
  );
}

interface DayRoll {
  billable_total_tokens: number;
  conversation_count: number;
}

// Prices one already-day-folded cost_dims tuple. computeRowCost only reads
// source / model / pricing_tier and the five priced token columns, so the
// remaining GroupedRow fields are filled with the neutral values the per-day
// rows would have contributed.
function costOfDim(dim: CompactSummary["cost_dims"][number]): number {
  return computeRowCost({
    bucket: "",
    cost_provenance: dim[8],
    source: dim[0] ?? "",
    model: dim[1] ?? "unknown",
    pricing_tier: dim[2] ?? undefined,
    input_tokens: Number(dim[3]) || 0,
    output_tokens: Number(dim[4]) || 0,
    cached_input_tokens: Number(dim[5]) || 0,
    cache_creation_input_tokens: Number(dim[6]) || 0,
    reasoning_output_tokens: Number(dim[7]) || 0,
    total_tokens: 0,
    conversations: 0,
  });
}


export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const url = new URL(req.url);
  let from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  if (!from || !to) return json({ error: "Missing from/to" }, 400);
  // Bound the span: every distinct range is a cold fill for the shared PG
  // cache and a full-history scan, so arbitrary from/to must not be accepted
  // verbatim. 3 years covers every real "total" view for years to come.
  const MAX_RANGE_DAYS = 1095;
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
    const maxFromMs = toMs - MAX_RANGE_DAYS * 86_400_000;
    if (fromMs < maxFromMs) from = new Date(maxFromMs).toISOString().slice(0, 10);
  }
  const tz = url.searchParams.get("tz") || null;
  const tzOffsetRaw = url.searchParams.get("tz_offset_minutes");
  const tzOffsetMinutes = tzOffsetRaw != null && tzOffsetRaw !== "" ? Number(tzOffsetRaw) : null;

  const baseUrl = Deno.env.get("INSFORGE_BASE_URL")!;
  const incomingApiKey =
    req.headers.get("apikey") ?? req.headers.get("Apikey") ?? req.headers.get("x-api-key") ?? undefined;
  const anonKey =
    Deno.env.get("INSFORGE_ANON_KEY") ?? Deno.env.get("ANON_KEY") ?? incomingApiKey ?? undefined;
  const serviceRoleKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) return json({ error: "server misconfigured" }, 500);

  const client = createClient({
    baseUrl,
    edgeFunctionToken: serviceRoleKey,
    anonKey,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  const userId = await verifiedUserIdFromJwt(req.headers.get("Authorization"));
  if (!userId) return json({ error: "Unauthorized" }, 401);

  let cloudAccess;
  try { cloudAccess = await cloudReadAccess(client, userId, "daily"); }
  catch { return json({ error: "Cloud access unavailable", code: "cloud_access_unavailable" }, 503); }
  if (!cloudAccess.ok) return cloudFailure(cloudAccess, corsHeaders);
  const historyFailure = cloudHistoryFailure(cloudAccess, to);
  if (historyFailure) return cloudFailure(historyFailure, corsHeaders);
  if (cloudAccess.available_from && from < cloudAccess.available_from) from = cloudAccess.available_from;

  // The v2 RPC resolves and validates device ownership in the same database
  // statement as aggregation, avoiding a second PostgREST connection.
  const rawDeviceId = url.searchParams.get("device_id");
  const requestedDeviceId = rawDeviceId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawDeviceId)
    ? rawDeviceId
    : null;

  // Range for requested [from, to]; widen ±1 day to capture TZ-shifted
  // edge hours for non-UTC callers.
  const startDate = new Date(`${from}T00:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - 1);
  const nextDay = new Date(`${to}T00:00:00Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 2);
  const rangeStart = startDate.toISOString();
  const rangeEnd = nextDay.toISOString();

  // Anchor rolling windows to the caller's local "today" (matches daily
  // buckets which are keyed by local day via zonedDayKey).
  const todayStr = zonedDayKey(new Date().toISOString(), tz, tzOffsetMinutes);
  const todayUtcMidnight = new Date(`${todayStr}T00:00:00Z`);
  const thirtyAgo = new Date(todayUtcMidnight);
  thirtyAgo.setUTCDate(thirtyAgo.getUTCDate() - 29);
  const thirtyAgoStr = thirtyAgo.toISOString().slice(0, 10);
  // Widen ±1 UTC day around the local-day boundary for query safety.
  const rollingStartDate = new Date(`${(thirtyAgoStr < from ? thirtyAgoStr : from)}T00:00:00Z`);
  rollingStartDate.setUTCDate(rollingStartDate.getUTCDate() - 1);
  const rollingEndDate = new Date(todayUtcMidnight);
  rollingEndDate.setUTCDate(rollingEndDate.getUTCDate() + 2);
  const rollingStart = rollingStartDate.toISOString();
  const rollingEndNext = rollingEndDate;

  let compact: CompactSummary;
  try {
    compact = await fetchCompactSummary(client, userId, requestedDeviceId, rollingStart, rollingEndNext.toISOString(), from, to, tz, tzOffsetMinutes);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }

  // Postgres already summed [from, to]; only the pricing stays here, because the
  // model price table lives in this file (and its four siblings) and must not be
  // duplicated into SQL as a sixth copy.
  const rt = compact.range_totals;
  const num = (key: string) => Number(rt[key]) || 0;
  let totalCost = 0;
  for (const dim of compact.cost_dims) totalCost += costOfDim(dim);

  const totals = {
    total_tokens: num("total_tokens"),
    billable_total_tokens: num("total_tokens"),
    total_cost_usd: totalCost,
    input_tokens: num("input_tokens"),
    output_tokens: num("output_tokens"),
    cached_input_tokens: num("cached_input_tokens"),
    cache_creation_input_tokens: num("cache_creation_input_tokens"),
    reasoning_output_tokens: num("reasoning_output_tokens"),
    conversation_count: num("conversation_count"),
  };

  const byDay = new Map<string, DayRoll>();
  for (const [day, tokens, conversations] of compact.day_rollup) {
    byDay.set(day, {
      billable_total_tokens: Number(tokens) || 0,
      conversation_count: Number(conversations) || 0,
    });
  }

  const collectDays = (n: number) => {
    const out: DayRoll[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(todayUtcMidnight);
      d.setUTCDate(d.getUTCDate() - i);
      const dd = byDay.get(d.toISOString().slice(0, 10));
      if (dd) out.push(dd);
    }
    return out;
  };
  const sumDays = (days: DayRoll[]) =>
    days.reduce(
      (a, r) => {
        a.billable_total_tokens += r.billable_total_tokens;
        a.conversation_count += r.conversation_count;
        return a;
      },
      { billable_total_tokens: 0, conversation_count: 0 },
    );

  const l7 = collectDays(7);
  const l30 = collectDays(30);
  const l7t = sumDays(l7);
  const l30t = sumDays(l30);
  const l7from = new Date(todayUtcMidnight);
  l7from.setUTCDate(l7from.getUTCDate() - 6);
  const l30from = new Date(todayUtcMidnight);
  l30from.setUTCDate(l30from.getUTCDate() - 29);

  return json({
    from,
    to,
    days: num("active_days"),
    totals: { ...totals, total_cost_usd: totalCost.toFixed(6) },
    rolling: {
      last_7d: {
        from: l7from.toISOString().slice(0, 10),
        to: todayStr,
        active_days: l7.length,
        totals: l7t,
      },
      last_30d: {
        from: l30from.toISOString().slice(0, 10),
        to: todayStr,
        active_days: l30.length,
        totals: l30t,
        avg_per_active_day:
          l30.length > 0 ? Math.round(l30t.billable_total_tokens / l30.length) : 0,
      },
    },
  });
}
