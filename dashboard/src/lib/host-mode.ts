const LDH_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_RE = /^\d+(?:\.\d+){3}$/;

export function isProductionHost(hostname: string): boolean {
  return hostname === "www.tokentracker.cc" || hostname === "tokentracker.cc";
}

/** Normalize a hostname token for loopback / local-alias comparisons, returning null when malformed. */
export function normalizeLocalHostname(hostname: string): string | null {
  if (typeof hostname !== "string") return null;
  // Reject ASCII controls before trim can hide a leading or trailing tab or newline.
  for (let i = 0; i < hostname.length; i++) {
    const code = hostname.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const raw = hostname.trim().toLowerCase();
  if (!raw || /[\s@/?#\\]/.test(raw)) return null;
  if (raw === "::1" || raw === "[::1]") return "::1";
  if (raw.includes(":")) return null;
  const h = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (!h || h.startsWith(".") || h.endsWith(".") || h.includes("..") || h.length > 253) {
    return null;
  }
  return h;
}

/** True for built-in loopback hostnames (127.0.0.1, ::1, [::1], localhost, and RFC 6761 *.localhost). */
export function isLoopbackHostname(hostname: string): boolean {
  const h = normalizeLocalHostname(hostname);
  if (!h) return false;
  if (h === "127.0.0.1" || h === "::1" || h === "localhost") return true;
  if (!h.endsWith(".localhost")) return false;
  const prefix = h.slice(0, -".localhost".length);
  return prefix.length > 0 && prefix.split(".").every((label) => LDH_LABEL_RE.test(label));
}

function normalizeLocalHostAlias(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const h = normalizeLocalHostname(value);
  if (!h) return null;
  if (IPV4_LITERAL_RE.test(h) && h !== "127.0.0.1") return null;
  if (isProductionHost(h)) return null;
  if (!h.split(".").every((label) => LDH_LABEL_RE.test(label))) return null;
  return h;
}

/** Validated explicit local hostname aliases injected via window.__TOKENTRACKER_RUNTIME_CONFIG__.localHosts. */
export function getConfiguredLocalHosts(): string[] {
  if (typeof window === "undefined") return [];
  const rawHosts = window.__TOKENTRACKER_RUNTIME_CONFIG__?.localHosts;
  if (!Array.isArray(rawHosts)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of rawHosts) {
    const normalized = normalizeLocalHostAlias(entry);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/** True when the dashboard is served from loopback or a configured local alias, i.e. the local CLI/app is backing it. */
export function isLocalDashboardHost(hostname?: string): boolean {
  if (typeof window === "undefined" && hostname === undefined) return false;
  const rawHost = hostname !== undefined ? hostname : window.location?.hostname ?? "";
  const normalized = normalizeLocalHostname(rawHost);
  if (!normalized) return false;
  if (isLoopbackHostname(normalized)) return true;
  return getConfiguredLocalHosts().includes(normalized);
}

/** Path to open the dashboard from marketing: loopback keeps `/` as dashboard; public deploy uses `/dashboard` while `/` stays landing. */
export function getDashboardEntryPath(): string {
  return isLocalDashboardHost() ? "/" : "/dashboard";
}
