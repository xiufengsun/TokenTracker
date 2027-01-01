// Pure pricing-lookup logic. No I/O, no async. Tested in isolation.
//
// Resolve order:
//   0. CURATED source exact match (source-specific pricing)
//   1. CURATED exact match (self-defined aliases like kiro-*, hy3-*)
//   2. LiteLLM exact match (mainstream claude/gpt-5/gemini)
//   3. CURATED alias (e.g. "auto" -> "composer-1")
//   4. CURATED fuzzy substring (e.g. "kiro-future-xyz" matches via "kiro")
//   5. LiteLLM suffix-strip (gpt-5-codex-high-fast -> gpt-5-codex)
//   5b. LiteLLM provider-prefix strip (mimo-v2.5-pro -> openrouter/xiaomi/mimo-v2.5-pro)
//   6. LiteLLM reverse substring (longest-key first)
//   7. null  (caller decides what to do — typically zero-pricing + negative cache)

const SUFFIX_STRIP_PATTERNS = [
  /-xhigh-fast$/,
  /-high-fast$/,
  /-medium-fast$/,
  /-low-fast$/,
  /-xhigh$/,
  /-high$/,
  /-medium$/,
  /-low$/,
  /-fast$/,
];

function stripReasoningSuffix(model) {
  for (const re of SUFFIX_STRIP_PATTERNS) {
    if (re.test(model)) return model.replace(re, "");
  }
  return model;
}

function normalizeAntigravityModel(model) {
  if (!model || typeof model !== "string") return model;
  let lower = model
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(thinking|minimal|xhigh|high|medium|low|fast)\b/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  lower = stripReasoningSuffix(lower);

  if (lower.startsWith("gemini-claude-") || lower.startsWith("gemini-gpt-")) {
    lower = lower.substring(7);
  }

  if (/^gemini-3\.\d+-flash-lite/.test(lower)) return "gemini-2.5-flash-lite";
  // Gemini 3.x Flash models have their own published list rates (3.5 Flash
  // and 3.6/3.7/3.8 Flash are curated so cloud edge stays in parity).
  // Remapping the whole family to gemini-2.5-flash under-counted
  // API-equivalent cost (#1063).
  if (/^gemini-3\.\d+-pro/.test(lower)) return "gemini-2.5-pro";
  if (/^claude-(sonnet|opus|haiku)-4\.\d+/.test(lower)) {
    return lower.replace(/^claude-(sonnet|opus|haiku)-4\.(\d+)/, "claude-$1-4-$2");
  }
  if (/^gpt-oss-120b(?:-(?:control|tiered))?$/.test(lower)) return "antigravity-gpt-oss-120b";

  return lower;
}

// Zed stores model names inconsistently across versions and providers: a mix
// of canonical ids (`gpt-5.5`, `claude-opus-4.8`) and human display names
// (`Claude Sonnet 4`, `GPT-5 (Preview)`, `Gemini 3 Pro (Preview)`). Map both to
// the pricing engine's keys for cost lookup ONLY — the raw name is still what
// gets stored/displayed. Unlike normalizeAntigravityModel we must NOT strip the
// word "fast" (it is part of `grok-code-fast-1`) and we keep dotted GPT minors
// (`gpt-5.2`) while hyphenating Claude minors (`claude-opus-4.8` ->
// `claude-opus-4-8`) to match each family's LiteLLM/curated key style.
function normalizeZedModel(model) {
  if (!model || typeof model !== "string") return model;
  let m = model
    .trim()
    .replace(/\([^)]*\)/g, " ") // drop "(Preview)" and similar qualifiers
    .toLowerCase()
    .replace(/[^a-z0-9./]+/g, "-") // spaces/underscores -> hyphen; keep . and /
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (/^claude-(sonnet|opus|haiku)-\d+\.\d+/.test(m)) {
    m = m.replace(/^(claude-(?:sonnet|opus|haiku)-\d+)\.(\d+)/, "$1-$2");
  }
  return m;
}

// Claude desktop/CLI sometimes reports display-style names such as
// `claude-opus-4.8` or `Claude Opus 4.8`, while curated keys use Anthropic's
// historical dash style (`claude-opus-4-8`). Relay/gateway backends (OpenRouter
// and API proxies) add a provider path prefix and may invert tier/version order
// — e.g. `anthropic/claude-4.6-opus-20260205` — which previously rendered $0
// because the prefix slash got flattened to a dash and the order never matched.
function normalizeClaudeModel(model) {
  if (!model || typeof model !== "string") return model;
  // Drop the provider path prefix relays prepend ("anthropic/...",
  // "openrouter/anthropic/...") so only the bare Claude id reaches the cleanup
  // and lookups below. Without this the "/" is flattened to "-" by the regex
  // step, breaking both the exact and provider-prefix-strip matches.
  const base = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  let m = base
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");

  if (/^claude-(sonnet|opus|haiku|fable|mythos)-\d+\.\d+/.test(m)) {
    return m.replace(/^(claude-(?:sonnet|opus|haiku|fable|mythos)-\d+)\.(\d+)/, "$1-$2");
  }
  if (/^(sonnet|opus|haiku)-\d+[.-]\d+/.test(m)) {
    return m
      .replace(/^(sonnet|opus|haiku)-/, "claude-$1-")
      .replace(/^(claude-(?:sonnet|opus|haiku)-\d+)\.(\d+)/, "$1-$2");
  }
  // Some relays invert tier/version order (`claude-4.6-opus` instead of the
  // canonical `claude-opus-4-6`). Restore it ONLY for major>=4 — Claude 3.x is
  // genuinely version-first (`claude-3-5-sonnet`, `claude-3-opus`) and must stay
  // untouched.
  if (/^claude-(?:[4-9]|\d{2,})[.-]\d+-(?:sonnet|opus|haiku)/.test(m)) {
    return m.replace(/^claude-(\d+)[.-](\d+)-(sonnet|opus|haiku)/, "claude-$3-$1-$2");
  }

  return m;
}

// Cursor decorates model ids with reasoning effort and sometimes places the
// Claude version before the tier. Normalize those lookup-only aliases while
// preserving Cursor Grok Fast SKUs (4.5/4.6/4.7 Fast rates are not the base
// rates). Gemini 4 Argon effort suffixes (-high/-medium/-low/-minimal) are
// stripped with the shared decorations set below.
function normalizeCursorModel(model) {
  if (!model || typeof model !== "string") return model;
  let m = model
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const parts = m.split("-");
  const isFast = parts.includes("fast");
  // Preserve delivery SKUs before any family normalization/exact base lookup.
  if (parts.includes("batch") || parts.includes("flex")) return m;

  if (/^gemini-4[.-](argon|carbon|hydrogen|neon)(?:-(minimal|low|medium|high|xhigh))?$/.test(m)) {
    return m.replace(/^gemini-4\./, "gemini-4-").replace(/-(minimal|low|medium|high|xhigh)$/, "");
  }
  if (/^(?:gemini-helium|gemini-?4-?helium)(?:-(minimal|low|medium|high|xhigh))?$/.test(m)) {
    return "gemini-helium";
  }
  if (/^muse-wonder-1[.-]0(?:-(minimal|low|medium|high|xhigh|extra-high|max))?$/.test(m)) {
    return "muse-wonder-1.0";
  }

  if (/^(?:cursor-)?grok-5-beta-576k(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/.test(m)) {
    return "grok-5-beta-576k";
  }
  if (/^(?:cursor-)?grok-5-beta(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/.test(m)) {
    return "grok-5-beta";
  }
  if (/^(?:cursor-)?grok-4[.-]7(?:-|$)/.test(m)) {
    return isFast ? "cursor-grok-4.7-fast" : "cursor-grok-4.7";
  }
  if (/^(?:cursor-)?grok-4[.-]6(?:-|$)/.test(m)) {
    return isFast ? "cursor-grok-4.6-fast" : "cursor-grok-4.6";
  }
  if (/^(?:cursor-)?grok-4[.-]5(?:-|$)/.test(m)) {
    return isFast ? "cursor-grok-4.5-fast" : "cursor-grok-4.5";
  }

  // `fast` can be a separately priced SKU (for example composer-2-fast and
  // claude-opus-5-fast). Preserve it for the exact lookups below; when it is
  // merely a decoration, lookupPricing's later suffix-strip still falls back
  // to the base LiteLLM model. Gemini Argon uses "minimal" as an effort level.
  const decorations = new Set(["thinking", "xhigh", "high", "medium", "low", "minimal"]);
  m = parts.filter((part) => !decorations.has(part)).join("-");
  if (m.startsWith("claude-")) return normalizeClaudeModel(m);
  return m;
}

// WorkBuddy's auto-router records the model as the literal "auto" and never
// exposes the underlying model it picked. That collides with Cursor's curated
// alias ("auto" -> "composer-1"), which would misprice WorkBuddy usage as
// Cursor's Composer. Map it instead to hy3-preview-agent — WorkBuddy's default
// Tencent Hunyuan model — mirroring how Cursor's "auto" maps to its own default
// (composer-1). The auto-router can pick pricier models, so this can slightly
// under-count, but it tracks the token cost of WorkBuddy's representative model
// rather than an unrelated vendor's. (The raw "auto" string is still
// stored/displayed; only the pricing lookup is remapped.)
function normalizeWorkbuddyModel(model) {
  if (typeof model === "string" && model.trim().toLowerCase() === "auto") {
    return "hy3-preview-agent";
  }
  return model;
}

function normalizeIFlytekMaasModel(model) {
  if (!model || typeof model !== "string") return model;
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  // The default Agent slug maps to the Spark X2 service in the supplied price list.
  if (lower === "xsparkx2agent") return "xsparkx2";
  return trimmed;
}

// Unsloth Studio can mix local engines and paid API providers in one database.
// The parser qualifies metered models with their provider and marks local,
// subscription-backed, or ambiguous custom routes as unpriced. Returning a
// sentinel here prevents the generic reverse-substring matcher from mistaking
// a locally hosted model name for the similarly named cloud SKU.
function normalizeUnslothModel(model) {
  if (typeof model !== "string") return model;
  const lower = model.trim().toLowerCase();
  if (lower.startsWith("local/") || lower.startsWith("unpriced/")) {
    return "__tokentracker_unpriced_unsloth_model__";
  }
  return model;
}

// Per-source model-name normalizers, applied at pricing-lookup time only (the
// raw model name is preserved for storage/display). Add a source here when its
// model strings don't match the LiteLLM/curated keys verbatim.
const SOURCE_MODEL_NORMALIZERS = {
  acode: normalizeIFlytekMaasModel,
  antigravity: normalizeAntigravityModel,
  claude: normalizeClaudeModel,
  cursor: normalizeCursorModel,
  "pi-anthropic": normalizeClaudeModel,
  "prime-agent-anthropic": normalizeClaudeModel,
  zed: normalizeZedModel,
  unsloth: normalizeUnslothModel,
  workbuddy: normalizeWorkbuddyModel,
};

// Pre-compile curated fuzzy needles and version-bounded RegExps once per array
// instead of allocating new RegExp instances across ~80 entries on every miss.
const compiledFuzzyCache = new WeakMap();
function getCompiledFuzzyEntries(fuzzyList) {
  let cached = compiledFuzzyCache.get(fuzzyList);
  if (cached && cached.sourceLength === fuzzyList.length) return cached.entries;
  const entries = [];
  for (const item of fuzzyList) {
    if (!item || !item.match || !item.ref) continue;
    const needle = item.match.toLowerCase();
    const bounded = /^fable-5[.-]2(?:-fast)?$/.test(needle) || /^mythos-5(?:[.-][12](?:-fast)?)?$/.test(needle)
      ? new RegExp(`${needle.replaceAll(".", "\\.")}${needle === "mythos-5" ? "(?:$|[^0-9.-])" : "(?:$|[^0-9])"}`)
      : null;
    const allowsHealthcare = /healthcare/.test(needle) || /healthcare/.test(item.ref);
    entries.push({ ref: item.ref, needle, bounded, allowsHealthcare });
  }
  compiledFuzzyCache.set(fuzzyList, { sourceLength: fuzzyList.length, entries });
  return entries;
}

// Memoise a derived lookup index per LiteLLM catalog object:
// - lowerKeyMap: O(1) case-insensitive exact lookups (dot-restored fallback)
// - bareSuffixMap: O(1) provider-prefix strip candidates ("/" + bareLower)
// - sortedEntries: longest-key-first entries with precomputed lowercase,
//   provider, and healthcare flag for reverse-substring matching.
const litellmIndexCache = new WeakMap();
function getLitellmIndex(litellm) {
  let cached = litellmIndexCache.get(litellm);
  if (cached) return cached;
  const keys = Object.keys(litellm);
  const lowerKeyMap = new Map();
  const bareSuffixMap = new Map();
  for (const key of keys) {
    const keyLower = key.toLowerCase();
    if (!lowerKeyMap.has(keyLower)) {
      lowerKeyMap.set(keyLower, key);
    }
    const lastSlash = keyLower.lastIndexOf("/");
    if (lastSlash > 0) {
      const suffix = keyLower.slice(lastSlash);
      let list = bareSuffixMap.get(suffix);
      if (!list) {
        list = [];
        bareSuffixMap.set(suffix, list);
      }
      list.push({ key, explicitProvider: explicitModelProvider(key) });
    }
  }
  const sortedEntries = keys
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((key) => {
      const keyLower = key.toLowerCase();
      return {
        key,
        keyLower,
        keyProvider: explicitModelProvider(key) || canonicalModelProvider(keyLower),
        hasHealthcare: /healthcare/.test(keyLower),
      };
    });
  cached = { lowerKeyMap, bareSuffixMap, sortedEntries };
  litellmIndexCache.set(litellm, cached);
  return cached;
}

function buildDotRestoredModel(model) {
  if (typeof model !== "string") return "";
  const lower = model.toLowerCase();
  const restored = lower.replace(/(\d+)-(\d+)/g, "$1.$2");
  return restored === lower ? "" : restored;
}

function hasDeliveryTier(model) {
  return typeof model === "string" && /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/i.test(model);
}

// Keep Batch/Flex tokens, including parenthetical labels, so a later family
// remap cannot inherit a standard synchronous rate.
function deliveryPreservingForm(model) {
  return model.trim().toLowerCase()
    .replace(/\(([^)]*)\)/g, (_, inner) => (/\b(?:batch|flex)\b/i.test(inner) ? `-${inner}-` : " "))
    .replace(/[^a-z0-9./]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
}

function lookupExactCaseInsensitive(table, model) {
  if (!table || !model) return null;
  if (table[model]) return table[model];
  const lower = model.toLowerCase();
  for (const key of Object.keys(table)) {
    if (key.toLowerCase() === lower) return table[key];
  }
  return null;
}

function lookupContainedExactCaseInsensitive(table, model) {
  if (!table || !model) return null;
  const lower = model.toLowerCase();
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (key === "step-5" || key === "step-5-preview" || key === "arka-1.3-max" || key === "arka-1.2-max") continue;
    const start = lower.indexOf(key.toLowerCase());
    if (start < 0) continue;
    // A model generation must not match a later numeric version (Opus 5.5
    // is a separate SKU from Opus 5). Dated and provider suffixes still work.
    const suffix = lower.slice(start + key.length);
    if (/^[.\d]/.test(suffix)) continue;
    // Alternate SKU markers (preview/next/exp/fast/…) must not inherit the
    // base exact rate, including when they follow a date snapshot
    // (`qwen3.8-max-2026-09-02-preview`, `qwen3-8-max-0902-preview`).
    // `-fast` is a separate 2x SKU for Fable/Mythos/Opus, not a dated or
    // provider suffix. Without this, a longer provider-qualified base key
    // (`anthropic/claude-mythos-5.2`) wins contained matching over the
    // bare `claude-mythos-5.2-fast` exact key because it is longer, and
    // `anthropic/claude-mythos-5-2-fast` is billed at the standard rate.
    // Plain dated (-0902 / -YYYY-MM-DD) and provider-qualified suffixes still match.
    if (/(?:^|-)(?:preview|next|exp|experimental|beta|alpha|fast|healthcare)(?:-|$)/.test(suffix)) continue;
    return table[key];
  }
  return null;
}

// Relays may prepend multiple path segments. The nearest explicit vendor,
// not the first router segment, identifies a provider-sensitive alias.
const MODEL_VENDORS = new Set(["openai", "anthropic", "xai", "google", "gemini", "deepseek", "mistral", "cohere", "meta", "qwen", "moonshot", "xiaomi", "zai"]);
const MODEL_ROUTERS = new Set(["openrouter", "litellm", "bedrock", "vertex_ai", "azure"]);
function canonicalModelProvider(model) {
  if (/^claude-/.test(model)) return "anthropic";
  if (/^grok-(?!bot-)/.test(model)) return "xai";
  if (/^(?:gpt-|o[1-9](?:-|$))/.test(model)) return "openai";
  if (/^gemini-/.test(model)) return "google";
  return null;
}
function explicitModelProvider(model) {
  const prefixes = model.toLowerCase().split("/").slice(0, -1);
  return prefixes.findLast((part) => MODEL_VENDORS.has(part))
    || (prefixes.length && !MODEL_ROUTERS.has(prefixes.at(-1)) ? prefixes.at(-1) : null);
}

function lookupPricingInternal(model, { curated, litellm, source } = {}, arkaContext = null) {
  if (!model || typeof model !== "string") {
    return { hit: false, source: "empty", value: null };
  }
  const normalize =
    typeof source === "string" ? SOURCE_MODEL_NORMALIZERS[source.toLowerCase()] : null;
  const rawHasDelivery = hasDeliveryTier(model);
  let lookupModel = normalize ? normalize(model) : model;
  // Source family maps must not erase a delivery SKU into a priced base model.
  // Exact curated/LiteLLM keys still win below on this preserved identity.
  if (rawHasDelivery && !hasDeliveryTier(lookupModel)) lookupModel = deliveryPreservingForm(model);
  const lower = lookupModel.toLowerCase();
  const dotForm = buildDotRestoredModel(lookupModel);

  // 0. CURATED source exact. Source-specific prices apply only to their source,
  // preventing collisions with public prices for same-named models from other CLIs.
  const sourceKey = typeof source === "string" ? source.toLowerCase() : "";
  if (sourceKey === "workbuddy-ai" && lower.trim() === "auto") {
    return { hit: false, source: "miss", value: null };
  }
  // Ollama and MLX run models locally (Ollama cloud is a flat subscription), so
  // no later exact/alias/fuzzy lookup may price a same-named public model.
  if (sourceKey === "ollama" || sourceKey === "mlx") {
    return {
      hit: true,
      source: "curated:local-runtime",
      value: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    };
  }
  if (sourceKey === "cline" && lower.endsWith(":free")) {
    return {
      hit: true,
      source: "curated:cline-free-suffix",
      value: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    };
  }
  // AStudio does not disclose its routed model. Stop before generic aliases
  // and fuzzy matching can turn an unresolved router into a priced model.
  if (sourceKey === "acode" && (lower === "auto" || lower.endsWith("-auto"))) {
    return { hit: false, source: "miss", value: null };
  }
  // Opaque subscription product IDs are not public xAI SKUs, even if an
  // upstream catalog later guesses an alias.
  if (sourceKey === "cursor" && /^grok-bot-/.test(lower.trim())) {
    return { hit: false, source: "cursor_subscription", value: null };
  }
  const sourceExact = curated.source_exact?.[sourceKey];
  if (sourceExact) {
    const sourceValue = lookupExactCaseInsensitive(sourceExact, lookupModel);
    if (sourceValue) {
      return { hit: true, source: "curated:source-exact", value: sourceValue };
    }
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
      if (!arkaBlocked && arkaKey && lookupModel !== "__tokentracker_unpriced_unsloth_model__" && curated.exact?.[arkaKey]) {
        return { hit: true, source: rawArka === arkaKey ? "curated:exact" : "curated:" + arkaKey, value: curated.exact[arkaKey] };
      }
      if (arkaFree) {
        const isCline = /cline-(?:free|pass)/.test(rawArka);
        const gateway = isCline && curated.exact?.["cline-gateway-models"];
        return {
          hit: true,
          source: isCline ? "curated:cline-gateway" : "curated:free-suffix",
          value: gateway || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        };
      }
      return { hit: false, source: "miss", value: null };
    }
  }
  // Source normalizers can strip decorations such as "(Free)" or a trailing
  // slash. Only the raw-id check above may assign an Arka list price.
  if (typeof model === "string" && model.toLowerCase().includes("arka")) {
    const normalizedArka = String(lookupModel || "").toLowerCase();
    if (/(?:^|[^a-z0-9])arka(?:$|[^a-z0-9])/.test(normalizedArka) ||
        /(?:^|\/)arka(?:$|[-_: ])/.test(model.toLowerCase().trim())) {
      if (arkaContext) {
        arkaContext.fallback = true;
        arkaContext.normalized = normalizedArka;
      }
      if (curated?.exact) {
        const { "arka-1.3-max": arka13, "arka-1.2-max": arka12, ...exact } = curated.exact;
        curated = { ...curated, exact };
      }
    }
  }
  // Only raw official aliases receive the schedule. Other variants must keep
  // their existing exact/catalog/fuzzy lookup, including source-specific zeros.
  const rawHy4 = model.trim().toLowerCase();
  const officialHy4 = /(?:^|\/)hy4(?:-agent)?$/.test(rawHy4) &&
    !/(?:^|\/)(?:local|unpriced|custom|cline-free|cline-pass|free)\//.test(rawHy4) &&
    !rawHy4.includes("cline-free/") && !rawHy4.includes("cline-pass/") &&
    !rawHasDelivery;
  if (officialHy4 && curated.exact?.hy4) {
    // A provider's explicitly different catalog rate must not be discounted.
    const catalog = lookupExactCaseInsensitive(litellm, model.trim());
    if (catalog && rawHy4.includes("/")) return { hit: true, source: "litellm:exact", value: catalog };
    return { hit: true, source: "curated:hy4", value: curated.exact.hy4 };
  }
  if (rawHy4.includes("hy4") && curated.exact?.hy4) {
    // Hide the new scheduled keys from generic matching: normalizers can turn
    // hy4-thinking into hy4, and contained matching can capture hy4-latest.
    // The existing hy4 -> hy4-preview fuzzy rule retains the prior list rate.
    const { hy4, "hy4-agent": hy4Agent, ...exact } = curated.exact;
    curated = { ...curated, exact };
  }

  // Source normalizers (antigravity, cursor) strip unsupported effort suffixes
  // such as -minimal / -thinking, which would turn e.g.
  // gpt-6-luna-healthcare-minimal into the bare curated Healthcare key. Validate
  // the raw Healthcare suffix first; unknown suffixes stay unpriced.
  {
    const rawHealthcare = String(model)
      .toLowerCase()
      .trim()
      .match(/(?:^|[^a-z0-9])(?:gpt-6[.-]1-terra-healthcare|gpt-6-luna-healthcare)(.*)$/);
    if (rawHealthcare) {
      const suffix = rawHealthcare[1];
      if (!(suffix === "" || /^(?:(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?)|-fast)$/.test(suffix))) {
        return { hit: false, source: "miss", value: null };
      }
    }
  }
  // Cline free/pass gateway ids for the GPT-6.1 Terra / GPT-6 Luna Healthcare
  // configurations bill nothing. Source normalizers (antigravity, claude) drop
  // the "/", and claude drops the gateway prefix entirely, so check the raw id
  // before the curated exact lookup can price the bare Healthcare key.
  if (
    /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(String(model).toLowerCase()) &&
    /gpt-6(?:[.-]1-terra|-luna)-healthcare/.test(String(model).toLowerCase()) &&
    curated.exact?.["cline-gateway-models"]
  ) {
    return { hit: true, source: "curated:cline-gateway", value: curated.exact["cline-gateway-models"] };
  }
  const rawTrimmedStep5 = String(model).toLowerCase().trim();
  if (
    /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawTrimmedStep5) &&
    /(?:^|\/)step-5(?:-preview)?$/.test(rawTrimmedStep5) &&
    curated.exact?.["cline-gateway-models"]
  ) {
    return { hit: true, source: "curated:cline-gateway", value: curated.exact["cline-gateway-models"] };
  }
  if (
    (lower === "step-5" || lower === "step-5-preview") &&
    !/(?:^|\/)step-5(?:-preview)?$/.test(rawTrimmedStep5)
  ) {
    if (
      rawTrimmedStep5.includes("stepfun") &&
      !rawTrimmedStep5.endsWith("-free") &&
      !rawHasDelivery &&
      !/(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawTrimmedStep5) &&
      curated.exact?.["step-3.7-flash"]
    ) {
      return { hit: true, source: "curated:fuzzy", value: curated.exact["step-3.7-flash"] };
    }
    return { hit: false, source: "miss", value: null };
  }
  if (
    /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawTrimmedStep5) &&
    /(?:^|\/)mimo-v2\.6-(?:pro-ultraspeed|pro|flash)$/.test(rawTrimmedStep5) &&
    curated.exact?.["cline-gateway-models"]
  ) {
    return { hit: true, source: "curated:cline-gateway", value: curated.exact["cline-gateway-models"] };
  }
  const mimoV26ExactSet =
    lower === "mimo-v2.6-pro-ultraspeed" ||
    lower === "mimo-v2.6-pro" ||
    lower === "mimo-v2.6-flash" ||
    dotForm === "mimo-v2.6-pro-ultraspeed" ||
    dotForm === "mimo-v2.6-pro" ||
    dotForm === "mimo-v2.6-flash";
  if (
    mimoV26ExactSet &&
    !/(?:^|\/)mimo-v2\.6-(?:pro-ultraspeed|pro|flash)$/.test(rawTrimmedStep5)
  ) {
    return { hit: false, source: "miss", value: null };
  }
  // Claude Opus 5.5 fast mode ($8/$40, cache hit $0.40, 5-minute write $10)
  // and Claude Fable 5.1 ($10/$50, cache hit $0.25, 5-minute write $12.50),
  // official rates verified 2026-12-21. Keyed on the raw id and placed before
  // the curated exact lookup: the Antigravity normalizer strips `fast`, and the
  // Claude/Cursor normalizers drop parenthetical labels, so `claude-opus-5-5-fast`
  // would otherwise hit the standard `claude-opus-5-5` exact key. Before LiteLLM, without it opus-5-5-fast falls to the curated `claude-opus-5`
  // fuzzy needle ($5/$25), dotted fable-5.1 is ambiguous across LiteLLM provider
  // keys, and bedrock/anthropic.claude-fable-5-1 takes a regional LiteLLM rate.
  // Channel prefixes (anthropic/, bedrock/, vertex_ai/, azure_ai/, openrouter/,
  // cursor-, flattened hyphen prefixes) do not change the rate. Decorations are
  // limited to thinking / reasoning-effort levels, a trailing -fast on the fast
  // SKU, Bedrock -vN:0 revisions, and @ dates. Floating -latest / -preview ids,
  // other suffixes, fable-5-1-fast, cline free/pass gateways, Batch/Flex, and
  // Unsloth local routes stay unpriced instead of inheriting a neighbouring rate.
  {
    const rawClaudeId = String(model).toLowerCase().trim();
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
      return { hit: false, source: "miss", value: null };
    }
    const fableSku = opusFast
      ? null
      : foldedClaudeId.match(/(?:^|[^a-z0-9])(?:claude-)?fable-5[.-]1(.*)$/);
    if (opusFast || fableSku) {
      const fastSku = opusFast;
      const key = fastSku ? "claude-opus-5-5-fast" : "claude-fable-5-1";
      const decoration = "(?:thinking|minimal|low|medium|high|xhigh|max)";
      const allowed = new RegExp(
        `^(?:-(?:${decoration}|${fastSku ? "fast|" : ""}default|\\d{8}|v\\d+-\\d+))*$`,
      );
      const suffix = ((fastSku ? opusSku?.[1] : fableSku?.[1]) || "").replace(/-+$/, "");
      const claudeRouteCline =
        /(?:^|\/)cline-(?:free|pass)\//.test(rawClaudeId) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawClaudeId) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower);
      const freeClaudeRoute = claudeRouteCline ||
        rawClaudeId.endsWith("-free") ||
        rawClaudeId.endsWith(":free");
      const blockedClaudeRoute =
        lookupModel === "__tokentracker_unpriced_unsloth_model__" ||
        /^(?:local|unpriced)\//.test(rawClaudeId) ||
        claudeRouteCline ||
        rawHasDelivery ||
        /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(rawClaudeId) ||
        rawClaudeId.endsWith("-free") ||
        rawClaudeId.endsWith(":free");
      if (!blockedClaudeRoute && allowed.test(suffix) && curated.exact?.[key]) {
        return { hit: true, source: `curated:${key}`, value: curated.exact[key] };
      }
      // Free gateway / -free routes resolve to an explicit zero rate, matching
      // the existing cline-gateway and free-suffix rules (status "free"). They
      // cannot fall through: source normalizers drop the cline-free/ prefix, so
      // the bare curated exact key would otherwise price them.
      if (freeClaudeRoute) {
        const gateway = claudeRouteCline && curated.exact?.["cline-gateway-models"];
        return {
          hit: true,
          source: claudeRouteCline ? "curated:cline-gateway" : "curated:free-suffix",
          value: gateway || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        };
      }
      return { hit: false, source: "miss", value: null };
    }
    // Claude Opus 5.6 (standard $4/$20, fast mode $8/$40) and Claude Sonnet
    // 5.6 ($2/$10), official rates verified 2026-12-22. Without this, opus-5-6
    // ids fall to the curated `claude-opus-5` fuzzy needle ($5/$25). Same
    // decoration and route rules as the Opus 5.5 fast / Fable 5.1 block above.
    // Sonnet 5.6 has no published fast SKU, so a `fast` marker leaves it
    // unpriced. The minor must end or be followed by a non-digit so
    // claude-opus-5-60 keeps its existing fallback.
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
        const claudeRouteCline56 =
          /(?:^|\/)cline-(?:free|pass)\//.test(rawClaudeId) ||
          /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawClaudeId) ||
          /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower);
        const freeClaudeRoute56 =
          claudeRouteCline56 || rawClaudeId.endsWith("-free") || rawClaudeId.endsWith(":free");
        const blockedClaudeRoute56 =
          lookupModel === "__tokentracker_unpriced_unsloth_model__" ||
          /^(?:local|unpriced)\//.test(rawClaudeId) ||
          claudeRouteCline56 ||
          rawHasDelivery ||
          /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(rawClaudeId) ||
          rawClaudeId.endsWith("-free") ||
          rawClaudeId.endsWith(":free");
        if (!blockedClaudeRoute56 && allowed56.test(suffix56) && curated.exact?.[key56]) {
          return { hit: true, source: `curated:${key56}`, value: curated.exact[key56] };
        }
        if (freeClaudeRoute56) {
          const gateway56 = claudeRouteCline56 && curated.exact?.["cline-gateway-models"];
          return {
            hit: true,
            source: claudeRouteCline56 ? "curated:cline-gateway" : "curated:free-suffix",
            value: gateway56 || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          };
        }
        return { hit: false, source: "miss", value: null };
      }
    }
  }
  // Kimi K3.2 Flash (kimi-k3.2-flash / Kimi Code k3.2-flash: $0.30/$1.20,
  // cache hit $0.006, 5m cache write $0.30) and the OpenAI Cyber models
  // (gpt-6.2-cyber $40/$200, gpt-6-cyber $20/$100, gpt-5.6-cyber $12.50/$75),
  // official rates verified 2026-12-22. Keyed on the raw id and placed before
  // the curated exact lookup. Without it kimi-k3.2-flash falls to the curated
  // `kimi-k3` fuzzy needle ($3/$15), kimi/k3.2-flash to the `kimi` needle
  // (kimi-k2.5), and gpt-5.6-cyber to the generic gpt-5.6 rate (GPT-5.6 Sol).
  // Channel prefixes (moonshot/, kimi/, kimi-code/, openai/, flattened hyphen
  // prefixes) do not change the rate. Only reasoning-effort decorations keep
  // the rate; -fast / -priority, floating -latest / -preview ids, dated
  // snapshots and other suffixes stay unpriced. Cline free/pass gateways and
  // -free routes resolve to zero; Batch/Flex and local routes stay unpriced.
  {
    const rawNewId = String(model).toLowerCase().trim();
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
        : cyberSku[1].startsWith("gpt-6.2") || cyberSku[1].startsWith("gpt-6-2")
          ? "gpt-6.2-cyber"
          : cyberSku[1] === "gpt-6-cyber"
            ? "gpt-6-cyber"
            : "gpt-5.6-cyber";
      const suffix = ((kimiFlashSku ? kimiFlashSku[1] : cyberSku[2]) || "").replace(/-+$/, "");
      const allowed = /^(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/;
      const clineRoute =
        /(?:^|\/)cline-(?:free|pass)\//.test(rawNewId) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawNewId) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower);
      const freeRoute = clineRoute ||
        rawNewId.endsWith("-free") ||
        rawNewId.endsWith(":free") ||
        lower.trim().endsWith("-free") ||
        lower.trim().endsWith(":free");
      const blockedRoute =
        lookupModel === "__tokentracker_unpriced_unsloth_model__" ||
        /^(?:local|unpriced)\//.test(rawNewId) ||
        clineRoute ||
        rawHasDelivery ||
        /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(rawNewId) ||
        /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(lower) ||
        rawNewId.endsWith("-free") ||
        rawNewId.endsWith(":free");
      if (!blockedRoute && allowed.test(suffix) && curated.exact?.[key]) {
        return { hit: true, source: `curated:${key}`, value: curated.exact[key] };
      }
      if (freeRoute) {
        const gateway = clineRoute && curated.exact?.["cline-gateway-models"];
        return {
          hit: true,
          source: clineRoute ? "curated:cline-gateway" : "curated:free-suffix",
          value: gateway || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        };
      }
      return { hit: false, source: "miss", value: null };
    }
  }
  // xAI / Grok Build Grok 5 Beta (standard <256k: $1/$0.10/$3, long-context
  // 576k >=256k: $2/$0.20/$6; 50% off list during beta, verified 2027-01-01).
  // Keyed on the raw id before exact/LiteLLM lookups so provider prefixes,
  // display names ("Grok 5 Beta" / "Grok 5 Beta 576k"), and effort suffixes
  // resolve cleanly, stale LiteLLM entries cannot override them, and
  // unpublished SKUs (-fast, -preview, grok-5-betamax), -free, Batch/Flex,
  // Cline free/pass gateways, and local routes never inherit beta rates.
  {
    const rawGrok5Id = String(model).toLowerCase().trim();
    const foldedGrok5Id = rawGrok5Id.replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
    const grok5Sku = foldedGrok5Id.match(
      /(?:^|[^a-z0-9])grok-5-beta(-576k)?(.*)$/,
    );
    if (grok5Sku) {
      const key = grok5Sku[1] ? "grok-5-beta-576k" : "grok-5-beta";
      const suffix = (grok5Sku[2] || "").replace(/-+$/, "");
      const allowed = /^(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/;
      const isClineFree =
        /(?:^|\/)cline-(?:free|pass)\//.test(rawGrok5Id) ||
        /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(foldedGrok5Id);
      const isFree =
        isClineFree ||
        /(?:^|-)free(?:-|$)/.test(suffix) ||
        rawGrok5Id.endsWith("-free") ||
        rawGrok5Id.endsWith(":free");
      const blockedRoute =
        isFree ||
        /^(?:local|unpriced)\//.test(rawGrok5Id) ||
        /(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(rawGrok5Id);
      if (!blockedRoute && allowed.test(suffix) && curated.exact?.[key]) {
        const exactSource = rawGrok5Id === key ? "curated:exact" : `curated:${key}`;
        return { hit: true, source: exactSource, value: curated.exact[key] };
      }
      if (isFree) {
        const gateway = isClineFree && curated.exact?.["cline-gateway-models"];
        return {
          hit: true,
          source: isClineFree ? "curated:cline-gateway" : "curated:free-suffix",
          value: gateway || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        };
      }
      return { hit: false, source: "miss", value: null };
    }
  }
  // 1. CURATED exact (before family regex aliases so a distinct dated exact
  // entry cannot be overridden by the shared-SKU regex).
  if (curated.exact && curated.exact[lookupModel]) {
    return { hit: true, source: "curated:exact", value: curated.exact[lookupModel] };
  }
  const curatedDotExact = lookupExactCaseInsensitive(curated.exact, dotForm);
  if (curatedDotExact) {
    return { hit: true, source: "curated:exact-dot", value: curatedDotExact };
  }

  // Qwen Flash's provider-qualified and dated IDs share the reference SKU.
  // Keep the boundary strict: Flash-Next and Max have independent prices.
  if (/(?:^|\/)qwen3[.-]8-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()) && curated.exact?.["qwen3.8-flash"]) {
    return { hit: true, source: "curated:exact", value: curated.exact["qwen3.8-flash"] };
  }
  // Qwen Max (dated -0902 and ISO snapshot -YYYY-MM-DD) share Singapore International SKU.
  // Keep the boundary strict vs Flash / Flash-Next / -preview (issue #744).
  if (/(?:^|\/)qwen3[.-]8-max(?:-0902|-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()) && curated.exact?.["qwen3.8-max"]) {
    return { hit: true, source: "curated:exact", value: curated.exact["qwen3.8-max"] };
  }
  // Official API id qwen4-max, plus provider-qualified / dated snapshots of
  // that exact SKU. -plus, -flash and any other qwen4-* suffix must not
  // inherit the Max API rate. After official retirement at 10:00 on
  // 2026-11-25 (UTC+8), the exact id qwen4-max-preview remains callable and
  // is billed at the standard qwen4-max rate; dated preview snapshots are
  // not documented and stay unpriced.
  if (/(?:^|\/)qwen4-max(?:-\d{4}-\d{2}-\d{2})?$/.test(lower.trim()) && curated.exact?.["qwen4-max"]) {
    return { hit: true, source: "curated:exact", value: curated.exact["qwen4-max"] };
  }
  const rawLower = String(model).toLowerCase();
  // Unsloth marks local/custom routes as unpriced via a sentinel lookupModel.
  // Delivery-preserving remaps can replace that sentinel, so also honor the
  // raw namespace. A raw-id preview match must not undo Cline gateway zeros
  // or Batch/Flex delivery exclusions that run later in this function.
  const unpricedByNormalizer =
    lookupModel === "__tokentracker_unpriced_unsloth_model__" ||
    (sourceKey === "unsloth" && (rawLower.startsWith("local/") || rawLower.startsWith("unpriced/")));
  const clineGateway =
    sourceKey === "cline" &&
    (/(?:^|\/)cline-(?:free|pass)\//.test(rawLower) ||
      /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
      /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawLower));
  const deliverySku =
    rawHasDelivery ||
    /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(lower) ||
    /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(rawLower);
  if (
    curated.exact?.["qwen4-max-preview"] &&
    !unpricedByNormalizer &&
    !clineGateway &&
    !deliverySku &&
    (/(?:^|[\/._-])qwen4-max-preview$/.test(lower.trim()) ||
      /(?:^|[\/._-])qwen4-max-preview$/.test(rawLower.trim()))
  ) {
    return { hit: true, source: "curated:exact", value: curated.exact["qwen4-max-preview"] };
  }
  // The official retirement statement covers the callable id qwen4-max-preview
  // only. A later contained exact match would otherwise treat dated snapshots
  // such as qwen4-max-preview-2026-11-11 as provider/date suffixes of that key.
  // Cursor and Antigravity flatten provider slashes to hyphens, so also treat
  // hyphen/dot/underscore as a provider boundary and check the raw id before
  // normalization.
  if (
    /(?:^|[\/._-])qwen4-max-preview-/.test(lower) ||
    /(?:^|[\/._-])qwen4-max-preview-/.test(rawLower)
  ) {
    return { hit: false, source: "unverified-preview-snapshot", value: null };
  }

  // StepFun Step 5 / Step 5 Preview: match only exact or provider-prefixed IDs
  // (step-5, step-5-preview, stepfun/step-5, openrouter/stepfun/step-5-preview).
  // Keep boundaries strict so step-50, footstep-5, and step-5-pro do not match.
  const anyClineGateway =
    /(?:^|\/)cline-(?:free|pass)\//.test(rawLower) ||
    /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower) ||
    /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawLower);
  if (
    !unpricedByNormalizer &&
    !anyClineGateway &&
    !deliverySku &&
    !rawTrimmedStep5.endsWith("-free") &&
    !lower.trim().endsWith("-free")
  ) {
    if (/(?:^|\/)step-5-preview$/.test(rawTrimmedStep5) && curated.exact?.["step-5-preview"]) {
      return { hit: true, source: "curated:exact", value: curated.exact["step-5-preview"] };
    }
    if (/(?:^|\/)step-5$/.test(rawTrimmedStep5) && curated.exact?.["step-5"]) {
      return { hit: true, source: "curated:exact", value: curated.exact["step-5"] };
    }
  }
  if (/step-5/.test(rawTrimmedStep5)) {
    const blockedStep5 =
      unpricedByNormalizer ||
      anyClineGateway ||
      deliverySku ||
      rawTrimmedStep5.endsWith("-free") ||
      lower.trim().endsWith("-free");
    if (!blockedStep5 && rawTrimmedStep5.includes("stepfun") && curated.exact?.["step-3.7-flash"]) {
      return { hit: true, source: "curated:fuzzy", value: curated.exact["step-3.7-flash"] };
    }
    return { hit: false, source: "miss", value: null };
  }

  // Xiaomi MiMo V2.6 (pro, flash, pro-ultraspeed): match only exact or
  // provider-prefixed IDs (mimo-v2.6-pro, xiaomi/mimo-v2.6-pro,
  // openrouter/xiaomi/mimo-v2.6-flash, mimo-v2.6-pro-ultraspeed). Keep
  // boundaries strict so unknown mimo-v2.6-* variants, -free, and batch/flex
  // SKUs stay unpriced and mimo-v2.6-pro-ultraspeed never falls back to -pro.
  if (
    !unpricedByNormalizer &&
    !anyClineGateway &&
    !deliverySku &&
    !rawTrimmedStep5.endsWith("-free") &&
    !lower.trim().endsWith("-free") &&
    !rawTrimmedStep5.endsWith(":free") &&
    !lower.trim().endsWith(":free")
  ) {
    if (
      /(?:^|\/)mimo-v2\.6-pro-ultraspeed$/.test(rawTrimmedStep5) &&
      curated.exact?.["mimo-v2.6-pro-ultraspeed"]
    ) {
      return { hit: true, source: "curated:exact", value: curated.exact["mimo-v2.6-pro-ultraspeed"] };
    }
    if (
      /(?:^|\/)mimo-v2\.6-pro$/.test(rawTrimmedStep5) &&
      curated.exact?.["mimo-v2.6-pro"]
    ) {
      return { hit: true, source: "curated:exact", value: curated.exact["mimo-v2.6-pro"] };
    }
    if (
      /(?:^|\/)mimo-v2\.6-flash$/.test(rawTrimmedStep5) &&
      curated.exact?.["mimo-v2.6-flash"]
    ) {
      return { hit: true, source: "curated:exact", value: curated.exact["mimo-v2.6-flash"] };
    }
  }
  if (/mimo-v2\.6/.test(rawTrimmedStep5)) {
    return { hit: false, source: "miss", value: null };
  }

  // Official Healthcare configurations for GPT-6.1 Terra and GPT-6 Luna
  // (OpenAI changelog Dec 11, 2026) have confirmed rates including cache write.
  // Same strict alias set as GPT-6.2/6.3 Healthcare: provider prefixes plus
  // published reasoning-effort / -fast decorations. Unknown SKUs (-pro,
  // -preview, -latest, dated snapshots) must not inherit a rate. Runs before
  // LiteLLM exact so a provider-qualified LiteLLM entry cannot drop the curated
  // Fast multiplier. Curated exact hits above remain authoritative; Batch/Flex
  // delivery SKUs and Unsloth local routes are excluded here.
  const terraLunaHealthcare = (dotForm || lower)
    .trim()
    .match(/(?:^|[^a-z0-9])(gpt-6\.1-terra-healthcare|gpt-6-luna-healthcare)(.*)$/);
  const healthcareUnpricedRoute =
    lookupModel === "__tokentracker_unpriced_unsloth_model__" ||
    (sourceKey === "unsloth" && /^(?:local|unpriced)\//.test(String(model).toLowerCase()));
  if (
    terraLunaHealthcare &&
    !healthcareUnpricedRoute &&
    !rawHasDelivery &&
    !/(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(lower)
  ) {
    // Check the raw id too: source normalizers (antigravity, claude) drop the
    // "/" so cline-free/gpt-6-luna-healthcare would otherwise become chargeable.
    const rawLowerHealthcare = String(model).toLowerCase();
    if (
      lower.includes("cline-free/") || lower.includes("cline-pass/") ||
      /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(rawLowerHealthcare)
    ) {
      return { hit: true, source: "curated:cline-gateway", value: curated.exact["cline-gateway-models"] };
    }
    const suffix = terraLunaHealthcare[2];
    const known = suffix === "" || /^-?(?:low|medium|high|xhigh|max)(?:-fast)?$|^-fast$/.test(suffix);
    const value = known && curated.exact?.[terraLunaHealthcare[1]];
    return value ? { hit: true, source: "curated:healthcare", value }
      : { hit: false, source: "miss", value: null };
  }
  // 2. LiteLLM exact (preserve a fully-qualified exact rate before normalization).
  if (litellm && litellm[model]) return { hit: true, source: "litellm:exact", value: litellm[model] };
  if (litellm && litellm[lookupModel]) {
    return { hit: true, source: "litellm:exact", value: litellm[lookupModel] };
  }
  const bareModel = lower.split("/").at(-1);
  if (model.includes("/") && explicitModelProvider(model) === canonicalModelProvider(bareModel) && canonicalModelProvider(bareModel) && litellm?.[bareModel]) {
    return { hit: true, source: "litellm:canonical-provider", value: litellm[bareModel] };
  }
  const litellmIndex = litellm ? getLitellmIndex(litellm) : null;
  if (litellmIndex && dotForm) {
    const dotKey = litellm[dotForm] ? dotForm : litellmIndex.lowerKeyMap.get(dotForm);
    if (dotKey && litellm[dotKey]) {
      return { hit: true, source: "litellm:exact-dot", value: litellm[dotKey] };
    }
  }

  // Batch/Flex are separate delivery SKUs: absent an exact published/curated
  // entry, never price them through a standard-rate suffix/fuzzy alias.
  if (rawHasDelivery || /(?:^|[-/:_])(?:batch|flex)(?:$|[-/:_])/.test(lower)) {
    return { hit: false, source: "unverified-delivery-tier", value: null };
  }

  // Free gateway SKUs carry a `-free` suffix on the paid model id
  // (`deepseek-v4.1-flash-free`, `minimax-m2.5-free`, Muse `*-contributor-free`).
  // Runs AFTER curated/LiteLLM exact so an explicit paid exact entry still wins,
  // and BEFORE alias/fuzzy/base-name matchers so `foo-free` cannot inherit `foo`
  // list rates. OpenCode Zen established the convention; other sources reuse it
  // when they emit the same suffix (issue #744).
  if (lower.endsWith("-free")) {
    return {
      hit: true,
      source: sourceKey === "opencode" ? "curated:opencode-free-suffix" : "curated:free-suffix",
      value: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    };
  }

  // Floating Fable aliases (`claude-fable-latest` and every provider's
  // `…/claude-fable-latest`) retarget on each release. Checked 2026-11-10: the
  // Anthropic model overview and the Fable 5.2 pages do not document the alias,
  // so nothing pins it to 5.2. Stop here, after exact lookups, so the
  // fable-5.2 fuzzy needles and the broad fable matcher cannot price it, but
  // an explicit exact entry added later still wins. Re-check on the next
  // Fable release before pointing it anywhere.
  if (/(?:^|\/)claude-fable-latest(?:$|[^a-z0-9])/.test(lower)) {
    return { hit: false, source: "miss", value: null };
  }

  // Floating Mythos aliases (`claude-mythos-latest`) and the preview SKU
  // (`claude-mythos-preview`) are not pinned to a versioned list rate.
  // Checked 2026-11-18: official Mythos 5 / 5.1 / 5.2 overviews and the
  // Anthropic pricing page document the versioned ids, not a -latest
  // alias, and publish no pay-as-you-go price for the preview id. Stop
  // here so version-bounded mythos fuzzy needles cannot price them.
  if (/(?:^|\/)claude-mythos-(?:latest|preview)(?:$|[^a-z0-9])/.test(lower)) {
    return { hit: false, source: "miss", value: null };
  }

  // Kimi Code K2.8 Preview aliases must not inherit fuzzy `kimi` → kimi-k2.5 rates (#766).
  // Parser stores bare `k2.8`; raw `kimicoding` / `kimi-k2.8` / `kimicoding/k2.8` may still
  // appear in lookups. `kimi-for-coding` keeps its curated exact entry (resolved above).
  // Stay unpriced until an official per-token public rate exists.
  if (
    /(?:^|\/)(?:kimicoding(?:\/k2\.8)?|kimi-k2\.8|k2\.8)(?:-|\.|$)/.test(lower.trim()) ||
    lower.trim() === "kimicoding"
  ) {
    return { hit: false, source: "miss", value: null };
  }

  // Gemini 4's Cyber Permissive SKU and future variants must not inherit
  // the cheaper introductory Standard rate through contained-key matching.
  // Allow only published thinking-effort tiers plus verified Antigravity
  // backend serving-arm suffixes (-control, -tiered) on the Standard SKUs.
  // Also match after a flattened provider prefix (google/gemini-4-neon-lite -> google-gemini-4-neon-lite).
  const gemini4 = lower.trim().match(/(?:^|[^a-z0-9])gemini-4[.-](carbon|hydrogen|neon)(.*)$/);
  if (gemini4) {
    if (!/^(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(gemini4[2])) {
      return { hit: false, source: "miss", value: null };
    }
    const family = gemini4[1];
    const key = `gemini-4-${family}`;
    const hasPrefix = gemini4.index > 0 || !/^gemini-4[.-]/.test(lower.trim());
    // Bare Gemini 4 Standard ids (including effort tiers like -minimal and
    // Antigravity backend serving suffixes -control / -tiered) resolve directly
    // to their curated base rate across all sources. Provider-qualified Neon
    // ids also resolve here; sibling provider-qualified Carbon/Hydrogen stay on
    // their pre-existing miss path unless matched by exact keys above.
    if ((!hasPrefix || family === "neon") && curated.exact && curated.exact[key]) {
      // Cline free/pass gateways bill at zero; do not apply the Standard API
      // rate after a flattened or slash-qualified prefix.
      const raw = model.toLowerCase();
      if (/(?:^|\/)cline-(?:free|pass)\//.test(raw) || /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower)) {
        return {
          hit: true,
          source: "curated:cline-gateway",
          value: curated.exact["cline-gateway-models"] || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        };
      }
      return { hit: true, source: `curated:${key}`, value: curated.exact[key] };
    }
  }
  // Gemini Helium Standard paid-tier rate (succeeds gemini-4-hydrogen; flat
  // across the 1M context window). Allow only published thinking-effort tiers
  // plus verified Antigravity serving-arm suffixes (-control, -tiered).
  // Unpublished suffixes and non-Standard SKUs (-batch, -flex, -priority,
  // -lite, -cyber) must not inherit the Standard rate.
  const geminiHelium = lower.trim().match(/(?:^|[^a-z0-9])(?:gemini-helium|gemini-?4-?helium)(.*)$/);
  if (geminiHelium) {
    if (!/^(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/.test(geminiHelium[1])) {
      return { hit: false, source: "miss", value: null };
    }
    if (curated.exact && curated.exact["gemini-helium"]) {
      const raw = model.toLowerCase();
      if (/(?:^|\/)cline-(?:free|pass)\//.test(raw) || /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower)) {
        return {
          hit: true,
          source: "curated:cline-gateway",
          value: curated.exact["cline-gateway-models"] || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        };
      }
      return { hit: true, source: "curated:gemini-helium", value: curated.exact["gemini-helium"] };
    }
  }
  // Gemini 3.6/3.7/3.8 Flash Standard introductory rates cover only published
  // reasoning/effort decorations and verified Antigravity serving-arm suffixes
  // (-control, -tiered). Keep undocumented suffixes (-n) and alternate SKUs
  // (-cyber, -tts, -lite, -image, -live) from inheriting the base Flash rate
  // through live LiteLLM reverse-substring matching (#1063).
  const gemini3Flash = (dotForm || lower).trim().match(/(?:^|[^a-z0-9])(gemini-3\.[678]-flash)(.*)$/);
  if (gemini3Flash) {
    const raw = model.toLowerCase();
    if (/(?:^|\/)cline-(?:free|pass)\//.test(raw) || /(?:^|[^a-z0-9])cline-(?:free|pass)[-/]/.test(lower)) {
      return {
        hit: true,
        source: "curated:cline-gateway",
        value: curated.exact?.["cline-gateway-models"] || { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      };
    }
    if (!/^(?:-(?:control|tiered)(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))*|(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))+(?:-(?:control|tiered))?)?$/.test(gemini3Flash[2])) {
      return { hit: false, source: "miss", value: null };
    }
    if (curated.exact && curated.exact[gemini3Flash[1]]) {
      return { hit: true, source: `curated:${gemini3Flash[1]}`, value: curated.exact[gemini3Flash[1]] };
    }
  }
  // GPT-6.3 Astra and its official Healthcare configuration have confirmed rates.
  // Same strict alias set as GPT-6.2: provider prefixes plus published reasoning
  // effort / -fast decorations. Unknown SKUs (-pro, -effort, dated snapshots,
  // floating aliases) must not inherit the rate via LiteLLM strip/fuzzy matching.
  // Explicit curated/LiteLLM exact prices above remain authoritative.
  const gpt63 = (dotForm || lower).trim().match(/gpt-6\.3(?:-(.*))?$/);
  if (gpt63) {
    if (lower.includes("cline-free/") || lower.includes("cline-pass/")) {
      return { hit: true, source: "curated:cline-gateway", value: curated.exact["cline-gateway-models"] };
    }
    const known = /^(astra-law|astra-healthcare|astra)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.exec(gpt63[1] || "");
    const value = known && curated.exact?.[`gpt-6.3-${known[1]}`];
    return value ? { hit: true, source: "curated:gpt-6.3", value }
      : { hit: false, source: "miss", value: null };
  }
  // General Astra/Sol and the specialist Astra Law / Healthcare configs have confirmed rates. Do not let
  // unknown SKUs/snapshots inherit their rates via contained/fuzzy matching.
  // Explicit curated/LiteLLM exact prices above remain authoritative.
  const gpt62 = (dotForm || lower).trim().match(/gpt-6\.2(?:-(.*))?$/);
  if (gpt62) {
    if (lower.includes("cline-free/") || lower.includes("cline-pass/")) {
      return { hit: true, source: "curated:cline-gateway", value: curated.exact["cline-gateway-models"] };
    }
    const known = /^(astra-law|astra-healthcare|sol-healthcare|astra|sol)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.exec(gpt62[1] || "");
    const value = known && curated.exact?.[`gpt-6.2-${known[1]}`];
    return value ? { hit: true, source: "curated:gpt-6.2", value }
      : { hit: false, source: "miss", value: null };
  }
  const curatedDotContainedExact = lookupContainedExactCaseInsensitive(curated.exact, dotForm);
  if (curatedDotContainedExact) {
    return { hit: true, source: "curated:exact-dot", value: curatedDotContainedExact };
  }

  // 3. CURATED alias (literal mapping like "auto" -> "composer-1")
  if (curated.alias && curated.alias[lookupModel] && curated.exact[curated.alias[lookupModel]]) {
    return {
      hit: true,
      source: "curated:alias",
      value: curated.exact[curated.alias[lookupModel]],
    };
  }

  // 4. CURATED fuzzy substring. Also try a dot-restored variant of the input
  // (digits separated by `-` rejoined as `.`) so providers that dash-normalize
  // numeric segments — Droid emits `glm-5-1-0` for upstream `GLM-5.1` — still
  // resolve against dot-keyed curated entries like `glm-5.1`, `glm-4.6`, etc.
  // The regex only fires on digit-dash-digit, so `claude-3-7-sonnet`,
  // `gpt-5-codex`, `gemini-2-5-pro` are unaffected (no digit-pair to rejoin or
  // no matching curated key).
  const lowerHasHealthcare = /(?:^|[-/])healthcare(?:-|$)/.test(lower);
  const dotHasHealthcare = Boolean(dotForm && /(?:^|[-/])healthcare(?:-|$)/.test(dotForm));
  if (Array.isArray(curated.fuzzy)) {
    const compiledFuzzy = getCompiledFuzzyEntries(curated.fuzzy);
    let foldedLower = null;
    for (const { ref, needle, bounded, allowsHealthcare } of compiledFuzzy) {
      if (!curated.exact?.[ref]) continue;
      if (
        (bounded ? bounded.test(lower) : lower.includes(needle)) &&
        (!lowerHasHealthcare || allowsHealthcare)
      ) {
        return { hit: true, source: "curated:fuzzy", value: curated.exact[ref] };
      }
      if (
        dotForm &&
        (bounded ? bounded.test(dotForm) : dotForm.includes(needle)) &&
        (!dotHasHealthcare || allowsHealthcare)
      ) {
        return { hit: true, source: "curated:fuzzy", value: curated.exact[ref] };
      }
      // Display names ("Claude Fable 5.2", "Mythos 5.2 Fast") only reach this
      // scan when no source normalizer ran. Fold spaces for the pinned
      // version-bounded needles only — a general fold would price unrelated
      // display names.
      if (bounded) {
        if (foldedLower === null) foldedLower = lower.replace(/[^a-z0-9.]+/g, "-");
        if (bounded.test(foldedLower)) {
          return { hit: true, source: "curated:fuzzy", value: curated.exact[ref] };
        }
      }
    }
  }

  // 5. LiteLLM suffix-strip
  if (litellm) {
    const stripped = stripReasoningSuffix(lookupModel);
    if (stripped !== lookupModel && litellm[stripped]) {
      return { hit: true, source: "litellm:strip", value: litellm[stripped] };
    }
  }

  // Provider aliases are safe only when the actual provider disambiguates, or
  // all candidate rates agree. A CLI/router name is not a model vendor.
  const inputProvider = litellm
    ? (explicitModelProvider(model) || ({ grok: "xai", codex: "openai", claude: "anthropic" })[sourceKey])
    : null;
  if (litellmIndex) {
    const suffix = "/" + bareModel;
    const suffixEntries = litellmIndex.bareSuffixMap.get(suffix) || [];
    const candidates = (inputProvider
      ? suffixEntries.filter((entry) => entry.explicitProvider === inputProvider)
      : suffixEntries
    ).map((entry) => entry.key);
    if (candidates.length) {
      const fields = ["input", "output", "cache_read", "cache_write"];
      const signature = (key) => JSON.stringify(fields.map((field) => litellm[key][field] ?? null));
      if (new Set(candidates.map(signature)).size > 1) {
        return { hit: false, source: "ambiguous", value: null };
      }
      candidates.sort();
      return { hit: true, source: "litellm:prefix-strip", value: litellm[candidates[0]] };
    }
    // A known provider must not fall through to a different vendor/reseller.
    if (inputProvider && (suffixEntries.length > 0 || litellmIndex.lowerKeyMap.has(suffix))) {
      return { hit: false, source: "provider-mismatch", value: null };
    }
  }

  // 6. LiteLLM reverse substring (longest-key first)
  if (litellmIndex) {
    const inputHasHealthcare = lowerHasHealthcare || dotHasHealthcare;
    const best = [];
    let bestLength = -1;
    for (const { key, keyLower, keyProvider, hasHealthcare } of litellmIndex.sortedEntries) {
      if (bestLength >= 0 && key.length < bestLength) break;
      if (inputProvider && keyProvider && keyProvider !== inputProvider) continue;
      // Official Healthcare configurations are separate SKUs (cache write
      // unpublished; no Ultrafast). Do not let general LiteLLM keys inherit
      // into *-healthcare ids, matching the curated fuzzy exclusion above.
      if (inputHasHealthcare && !hasHealthcare) continue;
      // Only accept if model is a superset of key (model contains key), to
      // avoid e.g. "gpt-5" matching "gpt-5-pro" in the wrong direction.
      if (lower.includes(keyLower) || (dotForm && dotForm.includes(keyLower))) {
        bestLength = key.length;
        best.push(key);
      }
    }
    if (best.length) {
      const rates = (key) => JSON.stringify(["input", "output", "cache_read", "cache_write"].map((field) => litellm[key][field] ?? null));
      if (new Set(best.map(rates)).size > 1) return { hit: false, source: "ambiguous", value: null };
      return { hit: true, source: "litellm:fuzzy", value: litellm[best.sort()[0]] };
    }
  }

  return { hit: false, source: "miss", value: null };
}

function lookupPricing(model, options = {}) {
  const context = { fallback: false, normalized: "" };
  const result = lookupPricingInternal(model, options, context);
  if (!context.fallback) return result;

  const raw = model.toLowerCase().trim();
  const segments = raw.split("/").filter((part) => /[a-z0-9]/.test(part.replace(/\([^)]*\)/g, " ")));
  const finalSegment = (segments[segments.length - 1] || "").replace(/\([^)]*\)/g, " ").trim();
  const arkaToken = /(?:^|[^a-z0-9])arka(?:$|[^a-z0-9])/;
  const arkaRates = [
    options?.curated?.exact?.["arka-1.3-max"],
    options?.curated?.exact?.["arka-1.2-max"],
  ].filter(Boolean);
  const routedArka = segments.slice(0, -1).some((part) => /^arka(?:-1[.-](?:3-max|2(?:-max)?|1))?$/.test(part.trim())) &&
    /^(?:thinking|minimal|low|medium|high|xhigh|max|free|batch|flex)(?:$|[-_: ])/.test(finalSegment);

  // Only an Arka result or an Arka model identity is restricted here; other
  // models retain their prices even when a provider or label mentions Arka.
  if (!arkaRates.includes(result.value) && finalSegment &&
      !arkaToken.test(finalSegment) && !routedArka) {
    return result;
  }
  if (/(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/.test(raw)) {
    return { hit: true, source: "curated:free-suffix", value: { input: 0, output: 0, cache_read: 0, cache_write: 0 } };
  }
  return { hit: false, source: "miss", value: null };
}

// Convert one LiteLLM entry (per-token) to internal per-million USD shape.
// Missing fields stay missing — callers default with `(pricing.x || 0)`.
//
// Why the round: floating-point math means 1e-7 * 1e6 = 0.09999999999999999.
// Rounding to 10 significant decimals ($0.0000000001 / MTok) is well below
// any realistic price step but cleans up the printed/asserted numbers.
function roundToTenDecimals(n) {
  return Math.round(n * 1e10) / 1e10;
}

function convertLitellmEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const out = {};
  if (typeof entry.input_cost_per_token === "number") {
    out.input = roundToTenDecimals(entry.input_cost_per_token * 1_000_000);
  }
  if (typeof entry.output_cost_per_token === "number") {
    out.output = roundToTenDecimals(entry.output_cost_per_token * 1_000_000);
  }
  if (typeof entry.cache_read_input_token_cost === "number") {
    out.cache_read = roundToTenDecimals(entry.cache_read_input_token_cost * 1_000_000);
  }
  if (typeof entry.cache_creation_input_token_cost === "number") {
    out.cache_write = roundToTenDecimals(entry.cache_creation_input_token_cost * 1_000_000);
  }
  return Object.keys(out).length ? out : null;
}

// Build a per-million-USD map from a LiteLLM raw map (or seed snapshot which
// uses the same field names). Skips meta keys starting with "_".
function buildLitellmPerMillionMap(rawData) {
  if (!rawData || typeof rawData !== "object") return {};
  const out = {};
  for (const [name, entry] of Object.entries(rawData)) {
    if (name.startsWith("_")) continue;
    const converted = convertLitellmEntry(entry);
    if (converted) out[name] = converted;
  }
  return out;
}

module.exports = {
  lookupPricing,
  stripReasoningSuffix,
  normalizeAntigravityModel,
  normalizeIFlytekMaasModel,
  normalizeClaudeModel,
  normalizeCursorModel,
  normalizeZedModel,
  convertLitellmEntry,
  buildLitellmPerMillionMap,
};
