/**
 * Best-effort client-side OS detection for tailoring the landing page download
 * CTA. Keep other platforms accessible even if detection is incorrect.
 *
 * SSR/build-safe: returns "other" when there is no navigator (e.g. during the
 * Vite build's module evaluation).
 */
export type DetectedOS = "mac" | "windows" | "iphone" | "other";

export function detectOS(): DetectedOS {
  if (typeof navigator === "undefined") return "other";

  // userAgentData.platform is the modern, spoof-resistant signal; fall back to
  // the legacy userAgent / platform strings which still cover every browser.
  const uaDataPlatform =
    (navigator as Navigator & { userAgentData?: { platform?: string } })
      .userAgentData?.platform ?? "";
  const haystack = `${uaDataPlatform} ${navigator.userAgent ?? ""} ${
    navigator.platform ?? ""
  }`.toLowerCase();

  // Mobile Safari's user agent also contains "like Mac OS X".
  if (haystack.includes("iphone")) return "iphone";
  if (haystack.includes("win")) return "windows";
  if (haystack.includes("mac") && !haystack.includes("ipad")) {
    return "mac";
  }
  return "other";
}
