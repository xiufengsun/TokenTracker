import { copy } from "./copy";

const SPECIAL_PROVIDER_NAMES = {
  acode: "AStudio",
  anythingllm: "AnythingLLM",
  claudescience: "Claude Science",
  pianthropic: "Pi · Anthropic",
  pigithubcopilot: "Pi · GitHub Copilot",
  picopilot: "Pi · Copilot",
  dots: "Dots",
  muse: "Muse Code",
  pidots: "Pi · Dots",
  lmstudio: "LM Studio",
  mlx: "MLX",
  opensquilla: "OpenSquilla",
  unsloth: "Unsloth Studio",
};

const SPECIAL_PROVIDER_COPY_KEYS = {
  // Local sessions, the account ledger, and Grok Bot are one usage provider.
  cursor: "provider.display.cursor",
  grok: "provider.display.grok",
  deepseek: "provider.display.deepseek_harness",
  dsh: "provider.display.deepseek_harness",
  omp: "provider.display.omp",
  pi: "provider.display.pi",
  freepi: "provider.display.free_pi",
  omo: "provider.display.omo",
  minimaxcode: "provider.display.minimax_code",
  commandcode: "provider.display.command_code",
  deepai: "provider.display.deepai",
  trae: "provider.display.trae",
  traecn: "provider.display.trae_work_cn",
  traeworkcn: "provider.display.trae_work_cn",
};

function normalizedProviderKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

// Router agents (pi, Prime Agent) encode the routed backend in the source key
// itself (`pi-xai`, `prime-agent-github-copilot`) because each backend prices
// differently and must stay its own bucket — see piSourceForProvider() in
// src/lib/rollout.js. SPECIAL_PROVIDER_NAMES above only covers the backends
// seen so far; the slug is open-ended, so anything else lands here.
const ROUTED_PROVIDER_WORDS = {
  ai: "AI",
  api: "API",
  cli: "CLI",
  github: "GitHub",
  openai: "OpenAI",
  opencode: "OpenCode",
  xai: "xAI",
};

function formatRoutedProvider(suffix) {
  return suffix
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((part) => ROUTED_PROVIDER_WORDS[part.toLowerCase()]
      ?? part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function formatProviderDisplayName(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  // A split profile ("claude@work", see src/lib/profile-source.js) reads as
  // "Claude · work": the provider name, then the profile as the user named it.
  const at = raw.indexOf("@");
  if (at > 0 && at < raw.length - 1) {
    return `${formatProviderDisplayName(raw.slice(0, at))} · ${raw.slice(at + 1)}`;
  }

  const normalized = normalizedProviderKey(raw);
  if (normalized === "primeagent") return "Prime Agent";
  if (normalized.startsWith("primeagent") && normalized.length > "primeagent".length) {
    const provider = formatRoutedProvider(raw.replace(/^prime[-_ ]?agent[-_ ]?/i, ""));
    return provider ? `Prime Agent · ${provider}` : "Prime Agent";
  }
  const specialCopyKey = SPECIAL_PROVIDER_COPY_KEYS[normalized];
  if (specialCopyKey) return copy(specialCopyKey);

  const specialName = SPECIAL_PROVIDER_NAMES[normalized];
  if (specialName) return specialName;

  if (/^pi[-_ ]/i.test(raw)) {
    const provider = formatRoutedProvider(raw.slice(3));
    if (provider) return `Pi · ${provider}`;
  }

  return raw.charAt(0).toUpperCase() + raw.slice(1);
}
