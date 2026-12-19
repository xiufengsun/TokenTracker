function isSafeWrappedValue(key, value) {
  if (key === "year") return /^(20\d\d|2100)$/.test(value);
  if (key === "from") return value === "dashboard" || value === "achievements";
  if (key === "scene") return value === "6";
  if (key === "lang") return /^[a-zA-Z]{2}(?:-[a-zA-Z0-9]{2,4})?$/.test(value);
  if (key === "scope") return value === "local" || value === "account";
  return false;
}

export function cleanWrappedReturnPath(search) {
  const input = new URLSearchParams(search);
  const clean = new URLSearchParams();
  const seen = new Set();
  for (const [key, value] of input.entries()) {
    if (seen.has(key) || !isSafeWrappedValue(key, value)) continue;
    clean.set(key, value);
    seen.add(key);
  }
  const qs = clean.toString();
  return qs ? `/wrapped?${qs}` : "/wrapped";
}

function isSafeWrappedNext(value) {
  if (!/^\/wrapped(?:\?|$)/.test(value) || value.includes("#")) return false;
  let parsed;
  try { parsed = new URL(value, "https://local.invalid"); } catch { return false; }
  if (parsed.pathname !== "/wrapped" || parsed.hash) return false;
  const seen = new Set();
  for (const [key, item] of parsed.searchParams.entries()) {
    if (seen.has(key) || !isSafeWrappedValue(key, item)) return false;
    seen.add(key);
  }
  return true;
}

// Shared by the login dialog and the OAuth callback. The external callback
// remains the app root. Only an internal destination is stored in this tab.
export function cloudLoginNextPath(value) {
  if (typeof value !== "string" || value.includes("\\") ||
    Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  if (/^\/(cloud|billing\/checkout)(\?|$)/.test(value)) return value;
  if (/^\/leaderboard(?:\?period=(?:week|month|total)(?:&agent=[a-z0-9][a-z0-9_-]{0,75})?)?$/.test(value)) return value;
  if (isSafeWrappedNext(value)) return value;
  return null;
}
