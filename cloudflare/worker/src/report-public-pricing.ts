import {coveredRowCost,isFreeGrok} from "./report-cost-provenance";
import {
  MODEL_PRICING,
  getEffectivePricing,
  IFLYTEK_MAAS_MODEL_PRICING,
  ZERO_PRICING,
  normalizeIFlytekMaasModel,
} from "./report-pricing";
import type { UsageRow } from "./report-usage";

// Production public leaderboard and profile share this pricing version. The
// account reports use newer rates. Keep historical public cost calculations stable.
const PUBLIC_MODEL_PRICING = { ...MODEL_PRICING };
for (const model of [
  "claude-fable-5-2",
  "claude-fable-5.2",
  "anthropic/claude-fable-5.2",
  "anthropic/claude-fable-5.2-20261109",
  "anthropic/claude-fable-5-2",
  "claude-fable-5-2-fast",
  "claude-fable-5.2-fast",
  "claude-opus-4-5",
  "claude-haiku-5-5",
  "claude-haiku-5.5",
  "gpt-5.3-codex-spark",
  "gpt-6.1-terra",
  "gpt-6.2-astra-healthcare",
  "gpt-6.3-astra-healthcare",
  "gpt-6.2-sol-healthcare",
  "gpt-6.1-terra-healthcare",
  "gpt-6-luna-healthcare",
  "grok-4.7-latest",
  "qwen4-max-preview",
  "gpt-6-luna",
  "gemini-3.5-flash",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "kimi-k3.1-pro",
  "kimi-k3.1-pro-highspeed",
  "k3.1-pro",
  "k3.1pro",
  "k3.1-pro-highspeed",
  "k3.1pro-highspeed",
  "grok-4.7",
  "grok-4.7-build-fast",
  "qwen3.8-max",
  "qwen3.8-max-0902",
  "qwen3.8-max-2026-09-02",
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
  "muse-spark-1.2-contributor",
  "muse-spark-1.3-contributor",
])
  delete PUBLIC_MODEL_PRICING[model];
function getModelPricing(model: string, source = "", gemini2027 = false) {
  if (!model) return ZERO_PRICING;
  if (
    source.toLowerCase() === "workbuddy-ai" &&
    model.trim().toLowerCase() === "auto"
  )
    return ZERO_PRICING;
  if (source.toLowerCase() === "acode") {
    const normalized = normalizeIFlytekMaasModel(model);
    if (normalized === "auto" || normalized.endsWith("-auto"))
      return ZERO_PRICING;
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
      if (!arkaBlocked && arkaKey) return PUBLIC_MODEL_PRICING[arkaKey];
      if (arkaFree) return { input: 0, output: 0, cache_read: 0, cache_write: 0 };
      return ZERO_PRICING;
    } else if (
      /(?:^|[^a-z0-9])arka(?:$|[^a-z0-9])/.test(arkaBase) &&
      /(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/.test(rawArka)
    ) {
      return { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    }
  }
  const exact = PUBLIC_MODEL_PRICING[model];
  if (exact) return exact;
  const lower = model.toLowerCase();
  // Apply the schedule only to official aliases. All other Hy4 names keep
  // the existing free/delivery guards and Preview-rate family fallback below.
  const rawHy4 = model.trim().toLowerCase();
  if (/(?:^|\/)hy4(?:-agent)?$/.test(rawHy4) &&
      !/(?:^|\/)(?:local|unpriced|custom|cline-free|cline-pass|free)\//.test(rawHy4) &&
      !lower.includes("cline-free/") && !lower.includes("cline-pass/") &&
      !/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawHy4)) {
    return PUBLIC_MODEL_PRICING.hy4;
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
      return PUBLIC_MODEL_PRICING[key];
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
      return PUBLIC_MODEL_PRICING[key];
    }
  }
  // Claude Opus 5.5 fast mode and Claude Fable 5.1 (verified 2026-12-21).
  // Same raw-id rule as report-pricing.ts. Without it opus-5-5-fast bills at
  // the Opus 5.5 standard rate and fable-5-1 at the Fable 5 cache-hit rate.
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
      return PUBLIC_MODEL_PRICING[fastSku ? "claude-opus-5-5-fast" : "claude-fable-5-1"];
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
        return PUBLIC_MODEL_PRICING[key56];
      }
    }
  }
  if (/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(lower)) return ZERO_PRICING;
  if (source === "cline" && lower.endsWith(":free")) return ZERO_PRICING;
  // Free gateway SKUs append `-free` to the paid id (deepseek-v4.1-flash-free,
  // minimax-m2.5-free, Muse *-contributor-free). Exact PUBLIC_MODEL_PRICING hits
  // above still win; this only blocks fuzzy/base-name inheritance (issue #744).
  if (lower.endsWith("-free")) return ZERO_PRICING;
  if (lower.includes("cline-free/") || lower.includes("cline-pass/"))
    return ZERO_PRICING;
  // Antigravity bridge alias is strictly source-scoped so openrouter/other
  // gpt-oss-120b rows stay unpriced unless an explicit key matches.
  if (
    source.toLowerCase() === "antigravity" &&
    /^(?:gemini-)?gpt-oss-120b(?:-(?:control|tiered)(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))?|-(?:thinking|minimal|low|medium|high|xhigh|fast)(?:-(?:control|tiered))?)?$/.test(lower.trim())
  )
    return PUBLIC_MODEL_PRICING["antigravity-gpt-oss-120b"];
  const gpt63 = lower.trim().match(/gpt-6[.-]3(?:-(.*))?$/);
  if (gpt63) {
    const known =
      /^(astra-law|astra)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.exec(
        gpt63[1] || "",
      );
    return known ? PUBLIC_MODEL_PRICING[`gpt-6.3-${known[1]}`] : ZERO_PRICING;
  }
  const gpt62 = lower.trim().match(/gpt-6[.-]2(?:-(.*))?$/);
  if (gpt62) {
    const known =
      /^(astra-law|astra|sol)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.exec(
        gpt62[1] || "",
      );
    return known ? PUBLIC_MODEL_PRICING[`gpt-6.2-${known[1]}`] : ZERO_PRICING;
  }
  if (/(?:^|\/)claude-mythos-(?:latest|preview)(?:$|[^a-z0-9])/.test(lower))
    return ZERO_PRICING;
  const mythosKey = lower.replace(/[^a-z0-9./]+/g, "-");
  if (/mythos-5[.-]2-fast(?:$|[^0-9])/.test(mythosKey))
    return PUBLIC_MODEL_PRICING["claude-mythos-5-2-fast"];
  if (/mythos-5[.-]2(?:$|[^0-9])/.test(mythosKey))
    return PUBLIC_MODEL_PRICING["claude-mythos-5-2"];
  if (/mythos-5[.-]1(?:$|[^0-9])/.test(mythosKey))
    return PUBLIC_MODEL_PRICING["claude-mythos-5-1"];
  if (/mythos-5(?:$|[^0-9.-])/.test(mythosKey))
    return PUBLIC_MODEL_PRICING["claude-mythos-5"];
  if (lower.includes("fable")) return PUBLIC_MODEL_PRICING["claude-fable-5"];
  if (/opus-5[.-]5(?:$|[^0-9.])/.test(lower))
    return PUBLIC_MODEL_PRICING["claude-opus-5-5"];
  if (/sonnet-5[.-]5(?:$|[^0-9.])/.test(lower))
    return PUBLIC_MODEL_PRICING["claude-sonnet-5-5"];
  if (/sonnet-5(?:$|[^0-9.-])/.test(lower))
    return PUBLIC_MODEL_PRICING["claude-sonnet-5"];
  if (lower.includes("opus-5-fast"))
    return PUBLIC_MODEL_PRICING["claude-opus-5-fast"];
  if (lower.includes("opus-5")) return PUBLIC_MODEL_PRICING["claude-opus-5"];
  if (lower.includes("opus")) return PUBLIC_MODEL_PRICING["claude-opus-4-6"];
  if (lower.includes("haiku"))
    return PUBLIC_MODEL_PRICING["claude-haiku-4-5-20251001"];
  if (lower.includes("sonnet"))
    return PUBLIC_MODEL_PRICING["claude-sonnet-4-6"];
  if (lower.includes("gpt-6-astra")) return PUBLIC_MODEL_PRICING["gpt-6-astra"];
  if (lower.includes("gpt-6-sol")) return PUBLIC_MODEL_PRICING["gpt-6-sol"];
  if (lower.includes("gpt-6.1-sol")) return PUBLIC_MODEL_PRICING["gpt-6.1-sol"];
  if (lower.includes("gpt-5.6-sol")) return PUBLIC_MODEL_PRICING["gpt-5.6-sol"];
  if (lower.includes("gpt-5.6-terra"))
    return PUBLIC_MODEL_PRICING["gpt-5.6-terra"];
  if (lower.includes("gpt-5.6-luna"))
    return PUBLIC_MODEL_PRICING["gpt-5.6-luna"];
  if (lower.includes("gpt-5.6")) return PUBLIC_MODEL_PRICING["gpt-5.6-sol"];
  if (lower.includes("gpt-5.4-pro")) return PUBLIC_MODEL_PRICING["gpt-5.4-pro"];
  if (lower.includes("gpt-5.4")) return PUBLIC_MODEL_PRICING["gpt-5.4"];
  if (lower.includes("gpt-5.5")) return PUBLIC_MODEL_PRICING["gpt-5.5"];
  if (lower.includes("gpt-5-mini")) return PUBLIC_MODEL_PRICING["gpt-5-mini"];
  if (lower.includes("gpt-5.3")) return PUBLIC_MODEL_PRICING["gpt-5.3-codex"];
  if (lower.includes("gpt-5.2")) return PUBLIC_MODEL_PRICING["gpt-5.2"];
  if (lower.includes("gpt-5.1-codex-mini"))
    return PUBLIC_MODEL_PRICING["gpt-5.1-codex-mini"];
  if (lower.includes("gpt-5.1")) return PUBLIC_MODEL_PRICING["gpt-5.1-codex"];
  if (lower.includes("gpt-5")) return PUBLIC_MODEL_PRICING["gpt-5"];
  if (lower.includes("gemini-4-argon") || lower.includes("gemini-4.argon"))
    return PUBLIC_MODEL_PRICING["gemini-4-argon"];
  const gemini4 = lower
    .trim()
    .match(
      /(?:^|\/)gemini-4[.-](carbon|hydrogen|neon)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/,
    );
  if (gemini4) return PUBLIC_MODEL_PRICING[`gemini-4-${gemini4[1]}`];
  if (
    /(?:^|\/)(?:gemini-helium|gemini-?4-?helium)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(
      lower.trim(),
    )
  )
    return PUBLIC_MODEL_PRICING["gemini-helium"];
  if (
    /(?:^|\/)muse-wonder-1[.-]0(?:-(?:minimal|low|medium|high|xhigh|extra-high|max))?$/.test(
      lower,
    )
  )
    return PUBLIC_MODEL_PRICING["muse-wonder-1.0"];

  // Only eligible Standard usage from 2027 gets the new rate. Keep the
  // historical public matcher (including previously priced unknown suffixes)
  // intact for everything else. Free routes have already returned above.
  if (gemini2027) {
    const flash = lower.trim().match(/(?:^|[^a-z0-9])gemini-3[.-]([678])-flash(.*)$/);
    if (flash && /^(?:-(?:control|tiered)(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))*|(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))+(?:-(?:control|tiered))?)?$/.test(flash[2])) {
      return getEffectivePricing(MODEL_PRICING[`gemini-3.${flash[1]}-flash`], undefined, "gemini_2027");
    }
  }
  if (lower.includes("gemini-3") && lower.includes("pro"))
    return PUBLIC_MODEL_PRICING["gemini-3-pro-preview"];
  if (lower.includes("gemini-3"))
    return PUBLIC_MODEL_PRICING["gemini-3-flash-preview"];
  if (lower.includes("gemini-2.5"))
    return PUBLIC_MODEL_PRICING["gemini-2.5-pro"];
  if (lower.includes("minimax-m3.1-flash") || lower.includes("minimax-m3-1-flash")) return PUBLIC_MODEL_PRICING["MiniMax-M3.1-Flash"];
  if (lower.includes("minimax-m4-highspeed")) return PUBLIC_MODEL_PRICING["MiniMax-M4-Highspeed"];
  if (lower.includes("minimax-m4")) return PUBLIC_MODEL_PRICING["MiniMax-M4"];
  if (lower.includes("minimax-m3")) return PUBLIC_MODEL_PRICING["minimax-m3"];
  if (lower.includes("minimax-m2.7-highspeed"))
    return PUBLIC_MODEL_PRICING["MiniMax-M2.7-highspeed"];
  if (lower.includes("minimax-m2.7"))
    return PUBLIC_MODEL_PRICING["MiniMax-M2.7"];
  if (lower.includes("deepseek-v4.1-flash"))
    return PUBLIC_MODEL_PRICING["deepseek-v4.1-flash"];
  if (lower.includes("deepseek-flash"))
    return PUBLIC_MODEL_PRICING["deepseek-flash"];
  if (lower.includes("deepseek-v4-flash"))
    return PUBLIC_MODEL_PRICING["deepseek-v4-flash"];
  if (lower.includes("deepseek-v4-pro"))
    return PUBLIC_MODEL_PRICING["deepseek-v4-pro"];
  if (lower.includes("deepseek-reasoner"))
    return PUBLIC_MODEL_PRICING["deepseek-reasoner"];
  if (lower.includes("deepseek-chat"))
    return PUBLIC_MODEL_PRICING["deepseek-chat"];
  if (lower.includes("grok-4.7") && lower.includes("fast"))
    return PUBLIC_MODEL_PRICING["cursor-grok-4.7-fast"];
  if (lower.includes("grok-4.7"))
    return PUBLIC_MODEL_PRICING["cursor-grok-4.7"];
  if (lower.includes("grok-4.6") && lower.includes("fast"))
    return PUBLIC_MODEL_PRICING["cursor-grok-4.6-fast"];
  if (lower.includes("grok-4.6"))
    return PUBLIC_MODEL_PRICING["cursor-grok-4.6"];
  if (lower.includes("grok-4.5") && lower.includes("fast"))
    return PUBLIC_MODEL_PRICING["cursor-grok-4.5-fast"];
  if (lower.includes("grok-4.5"))
    return PUBLIC_MODEL_PRICING["cursor-grok-4.5"];
  if (lower.includes("grok-build")) return PUBLIC_MODEL_PRICING["grok-build"];
  if (lower.includes("grok-4-fast")) return PUBLIC_MODEL_PRICING["grok-4-fast"];
  if (lower.includes("grok-4-1-fast"))
    return PUBLIC_MODEL_PRICING["grok-4-1-fast-non-reasoning"];
  if (lower.includes("grok-4")) return PUBLIC_MODEL_PRICING["grok-4"];
  if (lower.includes("kimi-k3")) return PUBLIC_MODEL_PRICING["kimi-k3"];
  if (lower === "k3" || lower.endsWith("/k3"))
    return PUBLIC_MODEL_PRICING["kimi-k3"];
  if (lower.includes("kimi-k2.7-code"))
    return PUBLIC_MODEL_PRICING["kimi-k2.7-code"];
  if (lower.includes("kimi-k2.6")) return PUBLIC_MODEL_PRICING["kimi-k2.6"];
  if (lower.includes("kimi")) return PUBLIC_MODEL_PRICING["kimi-k2.5"];
  if (lower.includes("mimo-v2-pro-free"))
    return PUBLIC_MODEL_PRICING["mimo-v2-pro-free"];
  if (!/(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower)) {
    if (/(?:^|\/)mimo-v2\.6-pro-ultraspeed$/.test(lower.trim()))
      return PUBLIC_MODEL_PRICING["mimo-v2.6-pro-ultraspeed"];
    if (/(?:^|\/)mimo-v2\.6-pro$/.test(lower.trim()))
      return PUBLIC_MODEL_PRICING["mimo-v2.6-pro"];
    if (/(?:^|\/)mimo-v2\.6-flash$/.test(lower.trim()))
      return PUBLIC_MODEL_PRICING["mimo-v2.6-flash"];
  }
  if (lower.includes("mimo-v2.5-pro"))
    return PUBLIC_MODEL_PRICING["mimo-v2.5-pro"];
  if (lower.includes("mimo-v2.5")) return PUBLIC_MODEL_PRICING["mimo-v2.5"];
  if (lower.includes("mimo-v2-flash"))
    return PUBLIC_MODEL_PRICING["mimo-v2-flash"];
  if (lower.includes("glm-4.5-airx"))
    return PUBLIC_MODEL_PRICING["glm-4.5-airx"];
  if (lower.includes("glm-4.5-air")) return PUBLIC_MODEL_PRICING["glm-4.5-air"];
  if (lower.includes("glm-4.5-x")) return PUBLIC_MODEL_PRICING["glm-4.5-x"];
  if (lower.includes("glm-4.5-flash"))
    return PUBLIC_MODEL_PRICING["glm-4.5-flash"];
  if (lower.includes("glm-4.5")) return PUBLIC_MODEL_PRICING["glm-4.5"];
  if (lower.includes("glm-4.7-flashx"))
    return PUBLIC_MODEL_PRICING["glm-4.7-flashx"];
  if (lower.includes("glm-4.7-flash"))
    return PUBLIC_MODEL_PRICING["glm-4.7-flash"];
  if (lower.includes("glm-4.7")) return PUBLIC_MODEL_PRICING["glm-4.7"];
  if (lower.includes("glm-4.6")) return PUBLIC_MODEL_PRICING["glm-4.6"];
  if (lower.includes("glm-5.4")) return PUBLIC_MODEL_PRICING["glm-5.4"];
  if (lower.includes("glm-5.3-flashx-legal"))
    return PUBLIC_MODEL_PRICING["glm-5.3-flashx-legal"];
  if (lower.includes("glm-5.3-flashx"))
    return PUBLIC_MODEL_PRICING["glm-5.3-flashx"];
  if (lower.includes("glm-5.3-flash"))
    return PUBLIC_MODEL_PRICING["glm-5.3-flash"];
  if (lower.includes("glm-5.3")) return PUBLIC_MODEL_PRICING["glm-5.3"];
  if (lower.includes("glm-5-turbo")) return PUBLIC_MODEL_PRICING["glm-5-turbo"];
  if (lower.includes("glm-5.2")) return PUBLIC_MODEL_PRICING["glm-5.2"];
  if (lower.includes("glm-5.1")) return PUBLIC_MODEL_PRICING["glm-5.1"];
  if (lower.includes("glm-5")) return PUBLIC_MODEL_PRICING["glm-5"];
  if (lower.includes("kiro")) return PUBLIC_MODEL_PRICING["kiro-cli-agent"];
  if (lower.includes("hy3")) return PUBLIC_MODEL_PRICING["hy3-preview-agent"];
  if (/(?:^|\/)qwen3[.-]8-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()))
    return PUBLIC_MODEL_PRICING["qwen3.8-flash"];
  if (/(?:^|\/)qwen4-max(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()))
    return PUBLIC_MODEL_PRICING["qwen4-max"];
  if (lower.includes("hy4-flash")) return PUBLIC_MODEL_PRICING["hy4-flash"];
  if (lower.includes("hy4")) return PUBLIC_MODEL_PRICING["hy4-preview"];
  if (lower.includes("composer-2.5") && lower.includes("fast"))
    return PUBLIC_MODEL_PRICING["composer-2.5-fast"];
  if (lower.includes("composer-2.5"))
    return PUBLIC_MODEL_PRICING["composer-2.5"];
  if (lower.includes("composer-2-fast"))
    return PUBLIC_MODEL_PRICING["composer-2-fast"];
  if (lower.includes("composer-2")) return PUBLIC_MODEL_PRICING["composer-2"];
  if (lower.includes("composer-1.5"))
    return PUBLIC_MODEL_PRICING["composer-1.5"];
  if (lower.includes("composer")) return PUBLIC_MODEL_PRICING["composer-1"];
  if (lower.includes("fugu")) return PUBLIC_MODEL_PRICING["sakana/fugu-ultra"];
  if (lower.includes("longcat-2.5")) return PUBLIC_MODEL_PRICING["longcat-2.5"];
  if (lower.includes("longcat")) return PUBLIC_MODEL_PRICING["longcat-2.0"];
  if (/(?:^|\/)step-5-preview$/.test(lower.trim()))
    return PUBLIC_MODEL_PRICING["step-5-preview"];
  if (/(?:^|\/)step-5$/.test(lower.trim())) return PUBLIC_MODEL_PRICING["step-5"];
  if (lower.includes("step-3.7-flash"))
    return PUBLIC_MODEL_PRICING["step-3.7-flash"];
  if (lower.includes("step-3.5-flash"))
    return PUBLIC_MODEL_PRICING["step-3.5-flash"];
  if (lower.includes("stepfun")) return PUBLIC_MODEL_PRICING["step-3.7-flash"];
  if (lower === "auto") return PUBLIC_MODEL_PRICING["composer-1"];
  return ZERO_PRICING;
}
function getRowPricing(row: {
  model?: string;
  source?: string;
  pricing_tier?: string;
  hour_start?: string;
  timestamp?: string;
}) {
  // A valid usage timestamp wins over the aggregate tier. Missing/invalid
  // dates require an explicit new-period tier; never reprice legacy totals
  // from the current wall clock.
  const at = Date.parse(row.hour_start || row.timestamp || "");
  const gemini2027 = Number.isFinite(at)
    ? at >= Date.parse("2027-01-01T00:00:00Z")
    : row.pricing_tier === "gemini_2027";
  const pricing = getEffectivePricing(getModelPricing(row.model || "", row.source, gemini2027),
    row.hour_start || row.timestamp, row.pricing_tier || "peak", row.model || "", row.source);
  if ((row.source || "").toLowerCase() === "acode") return pricing;
  const lower = String(row.model || "").toLowerCase();
  if (
    !lower.includes("deepseek-v4-flash") &&
    !lower.includes("deepseek-v4.1-flash") &&
    !lower.includes("deepseek-flash") &&
    !lower.includes("deepseek-v4-pro")
  )
    return pricing;
  let offPeak = row.pricing_tier === "off_peak";
  if (!row.pricing_tier && row.hour_start) {
    const timestamp = Date.parse(row.hour_start);
    if (Number.isFinite(timestamp)) {
      const hour = new Date(timestamp).getUTCHours();
      offPeak = !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
      if (timestamp >= Date.UTC(2026, 7, 22, 16, 0, 0)) {
        const beijingDay = new Date(timestamp + 8 * 60 * 60 * 1e3).getUTCDay();
        if (beijingDay === 0 || beijingDay === 6) offPeak = true;
      }
    }
  }
  if (!offPeak) return pricing;
  return {
    input: pricing.input * 0.5,
    output: pricing.output * 0.5,
    cache_read: pricing.cache_read * 0.5,
    cache_write: (pricing.cache_write || 0) * 0.5,
  };
}
export function publicRowCost(row: UsageRow) {
  if (isFreeGrok(row)) return 0;
  if (row.cost_provenance) return coveredRowCost(row, publicRowCost)!;
  if (row.source === "cursor" && /^grok-bot-/i.test(row.model)) return 0;
  if (row.source === "lmstudio") return 0;
  if (row.source === "pi-github-copilot" || row.source === "pi-copilot")
    return 0;
  const reportedCost = Number(row.total_cost_usd);
  if (
    (row.source === "grok" || row.source === "cline") &&
    Number.isFinite(reportedCost) &&
    reportedCost > 0
  )
    return reportedCost;
  const rawModel = String(row.model || "").trim();
  const unslothUnpriced =
    row.source === "unsloth" && /^(local|unpriced)\//i.test(rawModel);
  const modelForPricing = unslothUnpriced
    ? "__tokentracker_unpriced_unsloth_model__"
    : row.source === "workbuddy" && rawModel.toLowerCase() === "auto"
      ? "hy3-preview-agent"
      : rawModel;
  const p = getRowPricing({ ...row, model: modelForPricing });
  const reasoningIncludedInOutput =
    row.source === "codex" ||
    row.source === "acode" ||
    row.source === "every-code" ||
    row.source === "cline" ||
    row.source === "omo" ||
    row.source === "free-pi" ||
    (row.source === "muse" && (p === PUBLIC_MODEL_PRICING["arka-1.3-max"] || p === PUBLIC_MODEL_PRICING["arka-1.2-max"]));
  const reasoningCost = reasoningIncludedInOutput
    ? 0
    : (row.reasoning_output_tokens || 0) * (p.output || 0);
  return (
    ((row.input_tokens || 0) * (p.input || 0) +
      (row.output_tokens || 0) * (p.output || 0) +
      (row.cached_input_tokens || 0) * (p.cache_read || 0) +
      (row.cache_creation_input_tokens || 0) * (p.cache_write || 0) +
      reasoningCost) /
    1e6
  );
}
