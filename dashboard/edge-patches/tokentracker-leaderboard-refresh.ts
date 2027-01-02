/**
 * InsForge Edge：排行榜快照刷新。
 * 从 tokentracker_hourly 聚合数据，按 period 写入 tokentracker_leaderboard_snapshots。
 * 接受 POST，可选 body: { period: "week"|"month"|"total" }，不传则刷新全部三个。
 */
import { createClient } from "npm:@insforge/sdk";

const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline"]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function logRefreshEvent(event: Record<string, unknown>) {
  console.log(JSON.stringify({ scope: "leaderboard-refresh", ...event }));
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Constant-time compare so a secret/key check can't be probed byte-by-byte via timing.
function timingSafeEqualStr(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

// Verify legacy HS256 and current RS256 InsForge JWTs; return claims or null.
// NOTE: the PUBLIC anon key is itself a validly-signed JWT (role="anon"), so
// callers must reject role==="anon" to require a real user.
async function verifiedClaimsFromJwt(
  authHeader: string | null,
): Promise<{ sub: string; role: string } | null> {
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
    const sub = typeof payload.sub === "string" && payload.sub
      ? payload.sub
      : (typeof payload.user_id === "string" ? payload.user_id : "");
    const role = typeof payload.role === "string" ? payload.role : "";
    if (!sub) return null;
    return { sub, role };
  } catch {
    return null;
  }
}

// Refresh is a heavy write path. Until 2026-07-04 it was unauthenticated —
// anyone could POST and trigger a full snapshot rebuild, the lever behind the
// 2026-06-21 meltdown. Accept only: the cron/ops shared secret
// (LEADERBOARD_REFRESH_SECRET, sent by the pg_cron schedule), the service-role
// key (manual ops), or a SIGNED-IN user (the dashboard's per-sync week refresh).
// The public anon key is a validly-signed JWT with role="anon" and must NOT pass.
// "public" covers only the read-only anomaly-queue summary, which exposes
// counts and no identities; it must never reach a code path that writes.
type RefreshAuthorization = "privileged" | "signed-in" | "public";

async function authorizeRefresh(req: Request): Promise<RefreshAuthorization | null> {
  const secret = Deno.env.get("LEADERBOARD_REFRESH_SECRET");
  const provided = req.headers.get("x-refresh-secret");
  if (secret && provided && timingSafeEqualStr(provided, secret)) return "privileged";

  const auth = req.headers.get("Authorization");
  const bearer = auth ? auth.replace(/^Bearer\s+/i, "").trim() : "";
  const serviceKey = Deno.env.get("INSFORGE_SERVICE_ROLE_KEY");
  if (bearer && serviceKey && timingSafeEqualStr(bearer, serviceKey)) return "privileged";

  const claims = await verifiedClaimsFromJwt(auth);
  if (claims && claims.role !== "anon" && claims.sub) return "signed-in";

  return null;
}

type Period = "week" | "month" | "total";
const ALL_PERIODS: Period[] = ["week", "month", "total"];
const TOTAL_USER_SHARDS = [
  { from: "00000000-0000-0000-0000-000000000000", to: "20000000-0000-0000-0000-000000000000" },
  { from: "20000000-0000-0000-0000-000000000000", to: "40000000-0000-0000-0000-000000000000" },
  { from: "40000000-0000-0000-0000-000000000000", to: "60000000-0000-0000-0000-000000000000" },
  { from: "60000000-0000-0000-0000-000000000000", to: "80000000-0000-0000-0000-000000000000" },
  { from: "80000000-0000-0000-0000-000000000000", to: "a0000000-0000-0000-0000-000000000000" },
  { from: "a0000000-0000-0000-0000-000000000000", to: "c0000000-0000-0000-0000-000000000000" },
  { from: "c0000000-0000-0000-0000-000000000000", to: "e0000000-0000-0000-0000-000000000000" },
  { from: "e0000000-0000-0000-0000-000000000000", to: null },
] as const;
const RAW_BLOCKED_LEADERBOARD_USER_IDS = Deno.env.get("LEADERBOARD_BLOCKED_USER_IDS");
/**
 * Whether the block list was configured at all. An unset secret and a
 * deliberately emptied one are the same empty Set here, but they mean opposite
 * things to the quarantine audit: with no list, every quarantined account looks
 * like an orphan and the audit would open a public issue claiming a mass
 * false-ban. Keep the distinction so that failure reports as degraded instead.
 */
const BLOCKLIST_CONFIGURED = typeof RAW_BLOCKED_LEADERBOARD_USER_IDS === "string";
const BLOCKED_LEADERBOARD_USER_IDS = new Set(
  (RAW_BLOCKED_LEADERBOARD_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);

/** Per-model pricing (USD per million tokens), synced from local-api.js */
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

function computeRowCost(row: HourlyRow): number {
  if (row.source === "grok") {
    const free = String(row.model || "").toLowerCase();
    if (free.includes("build-free") || free.includes("free-tier") || free.endsWith("-free")) return 0;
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
  // For Codex-family rollouts, `output_tokens` already includes any reasoning
  // tokens (OpenAI API convention), so `reasoning_output_tokens * output_rate`
  // would double-charge the reasoning slice. Kept explicit for other sources
  // where reasoning is NOT guaranteed to be folded into output_tokens.
  // Must stay in lockstep with src/lib/pricing/index.js:computeRowCost.
  const reasoningIncludedInOutput =
    row.source === "codex" || row.source === "acode" || row.source === "every-code" ||
    row.source === "cline" || row.source === "omo" || row.source === "muse" ||
    row.source === "free-pi";
  const reasoningCost = reasoningIncludedInOutput
    ? 0
    : (row.reasoning_output_tokens || 0) * (p.output || 0);
  return (
    ((row.input_tokens || 0) * (p.input || 0) +
      (row.output_tokens || 0) * (p.output || 0) +
      (row.cached_input_tokens || 0) * (p.cache_read || 0) +
      (row.cache_creation_input_tokens || 0) * (p.cache_write || 0) +
      reasoningCost) /
    1_000_000
  );
}

/** source -> snapshot column name */
const SOURCE_COLUMN_MAP: Record<string, string> = {
  codex: "gpt_tokens",
  claude: "claude_tokens",
  gemini: "gemini_tokens",
  cursor: "cursor_tokens",
  opencode: "opencode_tokens",
  openclaw: "openclaw_tokens",
  hermes: "hermes_tokens",
  kiro: "kiro_tokens",
  copilot: "copilot_tokens",
  "pi-github-copilot": "copilot_tokens",
  "pi-copilot": "copilot_tokens",
  "pi-anthropic": "claude_tokens",
  kimi: "kimi_tokens",
};

interface DateRange {
  from_day: string;
  to_day: string;
}

function computeDateRange(period: Period): DateRange {
  const now = new Date();
  if (period === "week") {
    // ISO 8601 Monday-start week (matches dashboard/src/lib/date-range.ts:67
    // `period === "week"` branch, so cloud leaderboard rank and the
    // dashboard's own "Week" tab cover the same 7 days. Previously this used
    // Sunday-start which made leaderboard's week off-by-one vs the dashboard
    // and confused users comparing the two numbers.
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const offset = (d.getUTCDay() + 6) % 7; // days since Monday (Mon=0..Sun=6)
    d.setUTCDate(d.getUTCDate() - offset); // Monday
    const from_day = d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 6); // Sunday
    const to_day = d.toISOString().slice(0, 10);
    return { from_day, to_day };
  }
  if (period === "month") {
    const from_day = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const to_day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
      .toISOString()
      .slice(0, 10);
    return { from_day, to_day };
  }
  // total — full lifetime. `from_day` is a static epoch sentinel so snapshot
  // rows always have identical (period, from_day, to_day) and upsert cleanly.
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { from_day: "1970-01-01", to_day: end.toISOString().slice(0, 10) };
}

interface HourlyRow {
  user_id: string;
  source: string;
  model: string;
  hour_start?: string;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  reasoning_output_tokens: number;
  total_cost_usd?: number | null;
  pricing_tier?: string;
}

interface CompactLeaderboardUsage {
  format: string;
  user_ids: string[];
  sources: string[];
  model_names: string[];
  pricing_tiers: (string | null)[];
  rows: [number, number, number, number, number, number, number, number, number, number, number | null][];
}

// The database keeps every original token column and pricing dimension. Expand
// the internal wire format before the existing aggregation and pricing loop.
function decodeCompactLeaderboardUsage(payload: CompactLeaderboardUsage): HourlyRow[] {
  if (payload?.format !== "leaderboard-usage-v1"
    || !Array.isArray(payload.user_ids) || !Array.isArray(payload.sources)
    || !Array.isArray(payload.model_names) || !Array.isArray(payload.pricing_tiers)
    || !Array.isArray(payload.rows)) {
    throw new Error("Invalid compact leaderboard payload");
  }
  const dimensions = [payload.user_ids, payload.sources, payload.model_names, payload.pricing_tiers];
  return payload.rows.map((row) => {
    if (!Array.isArray(row) || row.length !== 11
      || [row[0], row[1], row[2], row[3]].some((index, dim) => !Number.isInteger(index)
        || index < 0 || index >= dimensions[dim].length)) {
      throw new Error("Invalid compact leaderboard row");
    }
    const pricingTier = payload.pricing_tiers[row[3]];
    return {
      user_id: payload.user_ids[row[0]],
      source: payload.sources[row[1]],
      model: payload.model_names[row[2]],
      total_tokens: row[4],
      input_tokens: row[5],
      output_tokens: row[6],
      cached_input_tokens: row[7],
      cache_creation_input_tokens: row[8],
      reasoning_output_tokens: row[9],
      ...(pricingTier != null ? { pricing_tier: pricingTier } : {}),
      ...(row[10] != null ? { total_cost_usd: row[10] } : {}),
    };
  });
}

interface UserAgg {
  gpt_tokens: number;
  claude_tokens: number;
  gemini_tokens: number;
  cursor_tokens: number;
  opencode_tokens: number;
  openclaw_tokens: number;
  hermes_tokens: number;
  kiro_tokens: number;
  copilot_tokens: number;
  kimi_tokens: number;
  other_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
}

function newUserAgg(): UserAgg {
  return {
    gpt_tokens: 0,
    claude_tokens: 0,
    gemini_tokens: 0,
    cursor_tokens: 0,
    opencode_tokens: 0,
    openclaw_tokens: 0,
    hermes_tokens: 0,
    kiro_tokens: 0,
    copilot_tokens: 0,
    kimi_tokens: 0,
    other_tokens: 0,
    total_tokens: 0,
    estimated_cost_usd: 0,
  };
}

/**
 * GET ?anomalies=1 — counts-only anti-cheat queue health and independent
 * read-back for the GitHub Actions scanner.
 *
 * Returns COUNTS ONLY, never user_ids. Naming a flagged account in a public CI
 * log before human review would accuse users the detector may yet clear. The
 * operator pulls identities from the private flags table directly.
 */
async function anomalyQueueSummaryData(
  client: ReturnType<typeof createClient>,
): Promise<{
  ok: true;
  auto_excluded: number;
  review: number;
  max_peak_tokens: number;
  latest_detected_at: string | null;
  last_scan_completed_at: string | null;
  last_queue_changed_at: string | null;
  last_response_completed_at: string | null;
}> {
  const { data, error } = await client.database
    .from("tokentracker_leaderboard_anomaly_flags")
    .select("status,peak_tokens,detected_at")
    .in("status", ["auto_excluded", "review"]);
  if (error) throw new Error(error.message);
  const rows = (Array.isArray(data) ? data : []) as Array<{
    status: string;
    peak_tokens: number;
    detected_at: string;
  }>;
  const { data: runStateData, error: runStateError } = await client.database
    .from("tokentracker_anticheat_run_state")
    .select("last_completed_at,last_queue_changed_at,last_response_completed_at")
    .eq("id", true)
    .limit(1);
  if (runStateError) throw new Error(runStateError.message);
  const runState = Array.isArray(runStateData) && runStateData.length > 0
    ? runStateData[0] as Record<string, unknown>
    : {};
  const pick = (s: string) => rows.filter((r) => r.status === s);
  return {
    ok: true,
    auto_excluded: pick("auto_excluded").length,
    review: pick("review").length,
    max_peak_tokens: rows.reduce(
      (m, r) => Math.max(m, Number(r.peak_tokens) || 0),
      0,
    ),
    latest_detected_at:
      rows.map((r) => r.detected_at).sort().at(-1) ?? null,
    last_scan_completed_at:
      typeof runState.last_completed_at === "string"
        ? runState.last_completed_at
        : null,
    last_queue_changed_at:
      typeof runState.last_queue_changed_at === "string"
        ? runState.last_queue_changed_at
        : null,
    last_response_completed_at:
      typeof runState.last_response_completed_at === "string"
        ? runState.last_response_completed_at
        : null,
  };
}

async function anomalyQueueSummary(
  client: ReturnType<typeof createClient>,
): Promise<Response> {
  try {
    return json(await anomalyQueueSummaryData(client));
  } catch {
    return json({ error: "Failed to fetch anomaly queue summary" }, 500);
  }
}

/**
 * GET ?quarantine_audit=1 — counts-only moderation self-audit.
 *
 * Answers the question the anomaly detector never asks: "does the data we
 * withheld still match the accounts we actually banned?" On 2026-07-21 a batch
 * quarantine moved rows for 40 users while only 8 reached the block list; the
 * other 32 had 51.1B tokens withheld for five weeks and it surfaced only when
 * one of them opened issue #534. A ban is a decision someone made on purpose,
 * but data quarantined for an account nobody banned is a plain contradiction,
 * so it can be detected without any judgement call.
 *
 * Returns COUNTS ONLY, never user_ids — same reason as the anomaly summary:
 * the caller is a public CI log.
 */
async function quarantineAuditData(
  client: ReturnType<typeof createClient>,
): Promise<{
  ok: true;
  blocklist_configured: boolean;
  orphan_users: number;
  orphan_rows: number;
  orphan_tokens: number;
  oldest_orphan_quarantined_at: string | null;
  blocked_total: number;
  blocked_without_flags: number;
}> {
  // Without a block list every quarantined account is trivially an "orphan".
  // Report the degraded state rather than a fabricated mass-false-ban.
  if (!BLOCKLIST_CONFIGURED) {
    return {
      ok: true,
      blocklist_configured: false,
      orphan_users: 0,
      orphan_rows: 0,
      orphan_tokens: 0,
      oldest_orphan_quarantined_at: null,
      blocked_total: 0,
      blocked_without_flags: 0,
    };
  }
  const { data, error } = await client.database.rpc(
    "leaderboard_quarantine_audit",
    { p_blocked: [...BLOCKED_LEADERBOARD_USER_IDS] },
  );
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) && data.length > 0
    ? data[0]
    : {}) as Record<string, unknown>;
  const num = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    ok: true,
    blocklist_configured: true,
    orphan_users: num(row.orphan_users),
    orphan_rows: num(row.orphan_rows),
    orphan_tokens: num(row.orphan_tokens),
    oldest_orphan_quarantined_at:
      typeof row.oldest_orphan_quarantined_at === "string"
        ? row.oldest_orphan_quarantined_at
        : null,
    blocked_total: num(row.blocked_total),
    blocked_without_flags: num(row.blocked_without_flags),
  };
}

async function quarantineAudit(
  client: ReturnType<typeof createClient>,
): Promise<Response> {
  try {
    return json(await quarantineAuditData(client));
  } catch {
    return json({ error: "Failed to fetch quarantine audit" }, 500);
  }
}

export default async function (req: Request): Promise<Response> {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: corsHeaders });

  const requestParams = new URL(req.url).searchParams;
  const wantsAnomalySummary =
    req.method === "GET" && requestParams.get("anomalies") === "1";
  const wantsQuarantineAudit =
    req.method === "GET" && requestParams.get("quarantine_audit") === "1";
  const wantsPublicRead = wantsAnomalySummary || wantsQuarantineAudit;
  if (req.method !== "POST" && !wantsPublicRead)
    return json({ error: "Method not allowed" }, 405);

  // The read-only summaries are unauthenticated (they expose no identities);
  // everything else still requires the refresh secret / service role / sign-in.
  const authorization = wantsPublicRead ? "public" : await authorizeRefresh(req);
  if (!authorization) return json({ error: "unauthorized" }, 401);
  const requestStartedAt = Date.now();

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
    // The protected anomaly RPC performs a bounded multi-day aggregate and
    // can legitimately cross the SDK's older 10s default under load. Keep the
    // timeout below the edge runtime budget while leaving enough headroom for
    // the scan to complete instead of reporting a false automation failure.
    timeout: 25_000,
    ...(anonKey ? { headers: { apikey: anonKey } } : {}),
  });

  if (authorization === "public") {
    return wantsQuarantineAudit
      ? await quarantineAudit(client)
      : await anomalyQueueSummary(client);
  }

  // Parse requested periods
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  if (Object.hasOwn(body, "anti_cheat_reconcile_at")) {
    if (authorization !== "privileged")
      return json({ error: "privileged anti-cheat operation required" }, 403);
    const queueChangedAt = body.anti_cheat_reconcile_at;
    if (
      typeof queueChangedAt !== "string" ||
      !queueChangedAt ||
      !Number.isFinite(Date.parse(queueChangedAt))
    ) {
      return json({ error: "invalid anti-cheat queue timestamp" }, 400);
    }
    const { data, error } = await client.database.rpc(
      "reconcile_anticheat_snapshot_exclusions",
      { p_queue_changed_at: queueChangedAt },
    );
    if (error) return json({ error: error.message }, 500);
    const row = Array.isArray(data) && data.length > 0
      ? data[0] as Record<string, unknown>
      : {};
    if (row.applied !== true) {
      return json({ error: "anti-cheat queue changed during snapshot reconciliation" }, 409);
    }
    return json({
      ok: true,
      reconciled_snapshot_rows: Number(row.deleted_rows) || 0,
      last_response_completed_at:
        typeof row.response_completed_at === "string"
          ? row.response_completed_at
          : queueChangedAt,
    });
  }
  const scanAnomalies = body.scan_anomalies === true;
  const forceRefresh = body.force_refresh === true;
  if ((scanAnomalies || forceRefresh) && authorization !== "privileged")
    return json({ error: "privileged anti-cheat operation required" }, 403);
  if (authorization === "signed-in" && body.period !== "week")
    return json({ error: "signed-in users may only refresh week" }, 403);

  let anomalyScan: {
    inserted_excluded: number;
    inserted_review: number;
    breaker_tripped: boolean;
    queue: Awaited<ReturnType<typeof anomalyQueueSummaryData>>;
  } | null = null;
  if (scanAnomalies) {
    const { data: scanData, error: scanError } = await client.database.rpc(
      "detect_leaderboard_anomalies",
    );
    if (scanError) {
      logRefreshEvent({ event: "anomaly_scan_failed", error: scanError.message });
      return json({ error: scanError.message }, 500);
    }
    const scanRow = Array.isArray(scanData) && scanData.length > 0
      ? scanData[0] as Record<string, unknown>
      : {};
    try {
      anomalyScan = {
        inserted_excluded: Number(scanRow.inserted_excluded) || 0,
        inserted_review: Number(scanRow.inserted_review) || 0,
        breaker_tripped: scanRow.breaker_tripped === true,
        queue: await anomalyQueueSummaryData(client),
      };
    } catch {
      return json({ error: "Failed to summarize anomaly scan" }, 500);
    }
    logRefreshEvent({ event: "anomaly_scan_completed", ...anomalyScan });
  }
  const requestSource =
    typeof body.source === "string" && body.source.trim().length > 0
      ? body.source.trim().slice(0, 80)
      : "unknown";
  let periods: Period[];
  if (body.period && ALL_PERIODS.includes(body.period as Period)) {
    periods = [body.period as Period];
  } else {
    periods = [...ALL_PERIODS];
  }

  const results: Record<string, { upserted: number; skipped?: boolean }> = {};
  const requestId = crypto.randomUUID();

  for (const period of periods) {
    const periodStartedAt = Date.now();
    const { from_day, to_day } = computeDateRange(period);

    // --- Fail-closed throttle + concurrency guard ---
    // Atomic claim on last_attempt_at, which advances on EVERY attempt (success
    // OR failure). The old throttle read snapshots.generated_at, which only
    // advances on success — so once the RPC started timing out it opened
    // permanently and every cron tick re-ran the full refresh concurrently
    // (the 2026-06-21 meltdown). The single-statement claim also serializes
    // concurrent callers (only one wins each 30s window). Fail-OPEN only on a
    // claim-infra error, never on a throttle hit — a lock fault must not be
    // able to freeze refreshes (safe now that the RPC is fast, issue #263).
    try {
      const { data: claimed, error: claimErr } = await client.database.rpc(
        "leaderboard_refresh_try_claim",
        { p_period: period, p_min_interval_s: forceRefresh ? 0 : 30 },
      );
      if (!claimErr && claimed !== true) {
        results[period] = { upserted: 0, skipped: true };
        logRefreshEvent({
          event: "period_skipped",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          upserted: 0,
          skipped: true,
          reason: "throttled",
          duration_ms: Date.now() - periodStartedAt,
        });
        continue;
      }
    } catch (_e) {
      // fail-open: proceed with refresh rather than block on a lock fault
    }

    // --- Aggregate via server-side RPC ---
    // leaderboard_usage_grouped does the two-class cross-device aggregation in
    // Postgres — account-level sources (cursor) deduped to ONE canonical whole
    // row per (user, source, model, hour) across all devices; machine-level
    // sources SUMmed across each user's ACTIVE devices — returning one
    // pre-aggregated {user_id, source, model, ...tokens} object per group.
    // Moving the multi-million-row hourly scan out of the edge fixes the
    // total-period failure (the in-edge scan 500'd at ~5s on the schedule and
    // 504'd at the 30s gateway once history grew). Mirrors how the account-*
    // functions delegate to account_usage_grouped.
    const rangeStart = `${from_day}T00:00:00Z`;
    const nextDay = new Date(to_day + "T00:00:00Z");
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const rangeEnd = nextDay.toISOString();

    // Keep the cluster-aware historical rollup on a closed-day watermark.
    // This is cheap in scheduled total refreshes (normally zero or one day)
    // and avoids depending on the legacy postgres-owned nightly function,
    // whose cross-device semantics predate machine clusters (issue #412).
    if (period === "total") {
      const { error: advanceErr } = await client.database.rpc(
        "leaderboard_rollup_daily_advance_v2",
      );
      if (advanceErr) {
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          stage: "rollup_advance",
          error: advanceErr.message,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: advanceErr.message }, 500);
      }
    }

    const __t0 = Date.now();
    let groupedData: unknown;
    let rpcErr: { message: string } | null = null;
    if (period === "total") {
      // A single all-time RPC response eventually exceeded the database
      // client's fixed 10s transport budget even after the historical scan was
      // replaced by a compact rollup. Eight disjoint UUID ranges keep every
      // response bounded while retaining model/pricing-tier rows for the one
      // canonical TypeScript pricing implementation below.
      const totalRows: HourlyRow[] = [];
      for (let shardIndex = 0; shardIndex < TOTAL_USER_SHARDS.length; shardIndex += 2) {
        const shardBatch = await Promise.all(
          TOTAL_USER_SHARDS.slice(shardIndex, shardIndex + 2).map(({ from, to }) =>
            client.database.rpc("leaderboard_usage_compact_total_shard", {
              p_to: rangeEnd, p_user_from: from, p_user_to: to,
            }),
          ),
        );
        const failedShard = shardBatch.find((result) => result.error);
        if (failedShard?.error) {
          rpcErr = failedShard.error;
          break;
        }
        for (const result of shardBatch) {
          totalRows.push(...decodeCompactLeaderboardUsage(result.data as CompactLeaderboardUsage));
        }
      }
      groupedData = rpcErr ? null : totalRows;
    } else {
      const result = await client.database.rpc(
        "leaderboard_usage_compact",
        { p_from: rangeStart, p_to: rangeEnd },
      );
      rpcErr = result.error;
      groupedData = rpcErr ? null : decodeCompactLeaderboardUsage(result.data as CompactLeaderboardUsage);
    }
    const __tAfterRpc = Date.now();
    if (rpcErr) {
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        from_day,
        to_day,
        stage: "rpc_aggregate",
        error: rpcErr.message,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: rpcErr.message, stage: "rpc_aggregate" }, 500);
    }
    const grouped = (Array.isArray(groupedData) ? groupedData : []) as HourlyRow[];
    const scannedRows = grouped.length; // pre-aggregated groups (not raw rows)
    const pageCount = 1; // single RPC round-trip

    const aggMap = new Map<string, UserAgg>();
    for (const row of grouped) {
      let agg = aggMap.get(row.user_id);
      if (!agg) {
        agg = newUserAgg();
        aggMap.set(row.user_id, agg);
      }
      const tokens = Number(row.total_tokens) || 0;
      const col = SOURCE_COLUMN_MAP[row.source] ?? "other_tokens";
      (agg as unknown as Record<string, number>)[col] += tokens;
      agg.total_tokens += tokens;
      agg.estimated_cost_usd += computeRowCost(row);
    }
    for (const blockedUserId of BLOCKED_LEADERBOARD_USER_IDS) {
      aggMap.delete(blockedUserId);
    }

    // Soft exclusion from the automated anti-cheat detector
    // (scripts/ops/leaderboard-anomaly-detection.sql, hourly pg_cron). Distinct
    // from the blocklist secret above: those are human-confirmed permanent bans,
    // these are machine-flagged and reversible -- clearing the flag row puts the
    // user back on the leaderboard at the next refresh, and their own dashboard
    // never stops showing their data either way.
    //
    // Fail-OPEN on purpose. A leaderboard that briefly includes an unconfirmed
    // cheat is a smaller failure than one that silently drops real users because
    // a query errored, so a read failure logs and proceeds rather than throwing.
    //
    // Flags are per (user, day) but exclusion is whole-user across every period:
    // one fabricated day makes the user's total untrustworthy, and the detector's
    // lookback window keeps flags recent, so the queue stays short enough that
    // "excluded until a human looks" is not a long sentence.
    try {
      const { data: flagData, error: flagErr } = await client.database
        .from("tokentracker_leaderboard_anomaly_flags")
        .select("user_id")
        .eq("status", "auto_excluded");
      if (flagErr) {
        logRefreshEvent({
          event: "anomaly_flags_read_failed",
          period,
          error: flagErr.message,
        });
      } else {
        const flagged = new Set(
          (Array.isArray(flagData) ? flagData : []).map(
            (r: { user_id: string }) => r.user_id,
          ),
        );
        let removed = 0;
        for (const userId of flagged) {
          if (aggMap.delete(userId)) removed++;
        }
        if (removed > 0) {
          logRefreshEvent({
            event: "anomaly_auto_excluded",
            period,
            excluded_users: removed,
            flagged_total: flagged.size,
          });
        }
      }
    } catch (err) {
      logRefreshEvent({
        event: "anomaly_flags_read_failed",
        period,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (aggMap.size === 0) {
      // The snapshot is a materialized replacement, not an append-only log.
      // If every user disappeared (for example, all were soft-excluded), clear
      // the previous window rather than leaving an old leaderboard visible.
      const { error: deleteErr } = await client.database
        .from("tokentracker_leaderboard_snapshots")
        .delete()
        .eq("period", period)
        .eq("from_day", from_day)
        .eq("to_day", to_day);
      if (deleteErr) {
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          stage: "delete_empty_snapshot",
          error: deleteErr.message,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: deleteErr.message }, 500);
      }
      results[period] = { upserted: 0 };
      logRefreshEvent({
        event: "period_completed",
        request_id: requestId,
        source: requestSource,
        period,
        from_day,
        to_day,
        scanned_rows: scannedRows,
        pages_fetched: pageCount,
        deduped_buckets: grouped.length,
        aggregated_users: 0,
        upserted: 0,
        skipped: false,
        duration_ms: Date.now() - periodStartedAt,
      });
      continue;
    }

    // Fetch settings, profile and snapshot fallback in one database call.
    // This replaces three waves of concurrent 25-user HTTP batches that could
    // occupy nearly every PostgREST connection during a total refresh.
    const userIds = Array.from(aggMap.keys());
    type UserMetadataRow = {
      user_id: string;
      leaderboard_public: boolean;
      leaderboard_anonymous: boolean;
      github_url: string | null;
      show_github_url: boolean;
      display_name: string | null;
      avatar_url: string | null;
    };
    const { data: metadataRows, error: metadataError } = await client.database.rpc("leaderboard_user_metadata",
      { p_user_ids: userIds },
    );
    if (metadataError) {
      logRefreshEvent({
        event: "user_metadata_fetch_error",
        period,
        error: metadataError.message,
      });
      return json({ error: "Failed to fetch leaderboard user metadata" }, 500);
    }
    const metadataMap = new Map<string, UserMetadataRow>();
    for (const metadata of (Array.isArray(metadataRows) ? metadataRows : []) as UserMetadataRow[]) {
      metadataMap.set(metadata.user_id, metadata);
    }

    const __tAfterFetch = Date.now();

    // --- Rank users by total_tokens DESC ---
    const sorted = Array.from(aggMap.entries()).sort((a, b) => b[1].total_tokens - a[1].total_tokens);

    // Bind the snapshot to its read generation so a completed device reset
    // can reject a delayed writer that aggregated the previous history.
    const generatedAt = new Date(periodStartedAt).toISOString();
    const upsertRows = sorted.map(([userId, agg], idx) => {
      const metadata = metadataMap.get(userId);
      const isPublic = metadata?.leaderboard_public ?? false;
      const isAnonymous = metadata?.leaderboard_anonymous ?? false;
      const displayName = isAnonymous ? "Anonymous" : (metadata?.display_name ?? "Anonymous");
      const avatarUrl = isAnonymous ? null : (metadata?.avatar_url ?? null);
      // Only surface github_url on the public snapshot when the user opted in
      // AND isn't in anonymous mode — anonymous takes precedence over any
      // identifying link.
      const githubUrl = !isAnonymous && metadata?.show_github_url && metadata?.github_url
        ? metadata.github_url
        : null;

      return {
        user_id: userId,
        period,
        from_day,
        to_day,
        rank: idx + 1,
        gpt_tokens: agg.gpt_tokens,
        claude_tokens: agg.claude_tokens,
        gemini_tokens: agg.gemini_tokens,
        cursor_tokens: agg.cursor_tokens,
        opencode_tokens: agg.opencode_tokens,
        openclaw_tokens: agg.openclaw_tokens,
        hermes_tokens: agg.hermes_tokens,
        kiro_tokens: agg.kiro_tokens,
        copilot_tokens: agg.copilot_tokens,
        kimi_tokens: agg.kimi_tokens,
        other_tokens: agg.other_tokens,
        total_tokens: agg.total_tokens,
        estimated_cost_usd: Math.round(agg.estimated_cost_usd * 100) / 100,
        display_name: displayName,
        avatar_url: avatarUrl,
        github_url: githubUrl,
        is_public: isPublic,
        generated_at: generatedAt,
      };
    });

    // Upsert in batches of 200
    for (let i = 0; i < upsertRows.length; i += 200) {
      const batch = upsertRows.slice(i, i + 200);
      const { error: upsertErr } = await client.database
        .from("tokentracker_leaderboard_snapshots")
        .upsert(batch, { onConflict: "user_id,period,from_day,to_day" });

      if (upsertErr) {
        logRefreshEvent({
          event: "period_error",
          request_id: requestId,
          source: requestSource,
          period,
          from_day,
          to_day,
          stage: "upsert_snapshot",
          error: upsertErr.message,
          scanned_rows: scannedRows,
          pages_fetched: pageCount,
          deduped_buckets: grouped.length,
          aggregated_users: aggMap.size,
          duration_ms: Date.now() - periodStartedAt,
        });
        return json({ error: upsertErr.message }, 500);
      }
    }

    // Reconcile the materialized snapshot only after every replacement row is
    // durable. Upsert alone cannot remove users that disappeared from aggMap
    // (blocked accounts, anti-cheat exclusions, or accounts with no remaining
    // usage), which previously left stale ranks visible indefinitely. Using
    // generated_at as the generation marker avoids a delete-before-insert gap:
    // if any upsert fails, the old complete snapshot remains available.
    const { error: staleDeleteErr } = await client.database
      .from("tokentracker_leaderboard_snapshots")
      .delete()
      .eq("period", period)
      .eq("from_day", from_day)
      .eq("to_day", to_day)
      .lt("generated_at", generatedAt);
    if (staleDeleteErr) {
      logRefreshEvent({
        event: "period_error",
        request_id: requestId,
        source: requestSource,
        period,
        from_day,
        to_day,
        stage: "delete_stale_snapshot",
        error: staleDeleteErr.message,
        scanned_rows: scannedRows,
        pages_fetched: pageCount,
        deduped_buckets: grouped.length,
        aggregated_users: aggMap.size,
        duration_ms: Date.now() - periodStartedAt,
      });
      return json({ error: staleDeleteErr.message }, 500);
    }

    results[period] = { upserted: upsertRows.length };
    logRefreshEvent({
      event: "period_completed",
      request_id: requestId,
      source: requestSource,
      period,
      from_day,
      to_day,
      scanned_rows: scannedRows,
      pages_fetched: pageCount,
      deduped_buckets: grouped.length,
      aggregated_users: aggMap.size,
      upserted: upsertRows.length,
      skipped: false,
      // Stage timing — the 'total' period runs the whole-history RPC, whose
      // duration approaches the edge's 30s execution budget; track rpc_ms so a
      // creep toward the ceiling is visible before it starts failing again.
      rpc_ms: __tAfterRpc - __t0,
      fetch_ms: __tAfterFetch - __tAfterRpc,
      duration_ms: Date.now() - periodStartedAt,
    });
  }

  logRefreshEvent({
    event: "request_completed",
    request_id: requestId,
    source: requestSource,
    requested_periods: periods,
    duration_ms: Date.now() - requestStartedAt,
    results,
  });
  return json({ ok: true, results, ...(anomalyScan ? { scan: anomalyScan } : {}) });
}
