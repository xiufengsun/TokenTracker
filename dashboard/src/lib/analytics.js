import { isLocalDashboardHost } from "./host-mode";
import { isNativeEmbed, isNativeWindowsApp } from "./native-bridge.js";
import { anonymousCapture, enableWrappedEvents } from "./wrapped-events";
import { isMockEnabled } from "./mock-mode";
import { isOfficialInsforgeInstance } from "./insforge-config";

/**
 * Anonymous product analytics (PostHog), covering all four dashboard
 * surfaces: the hosted site, localhost (npm CLI users), and the macOS /
 * Windows app WebViews. Every event carries a `shell` property so the
 * surfaces can be split apart in PostHog.
 *
 * Privacy contract (disclosed in the README privacy section):
 * - pageviews + explicitly captured events only — autocapture and session
 *   recording are off, browser Do-Not-Track is respected;
 * - on localhost / native-app surfaces the local server's
 *   /functions/tokentracker-telemetry-pref is consulted first, so
 *   TOKENTRACKER_NO_TELEMETRY=1 (or DO_NOT_TRACK=1 / config
 *   `"telemetry": false`) disables dashboard analytics together with the
 *   daily heartbeat. If the preference cannot be confirmed, analytics stays
 *   OFF (fail-closed).
 */

// Public project write key (phc_*) — ships in every browser bundle by design
// and cannot read any data. Hardcoded rather than injected via VITE_ env so
// release builds (Vercel, DMG / Windows embedded dashboard, npm package)
// can't silently lose analytics to a missing CI env var.
const POSTHOG_KEY =
  import.meta.env.VITE_POSTHOG_KEY || "phc_nXhUfFbyrW9gNvp8iBL83eWPUhAuAYJgcgqUJxwUbBgj";
const POSTHOG_HOST = "https://us.i.posthog.com";

export function resolveAnalyticsShell() {
  if (typeof window === "undefined") return "web";
  if (isNativeEmbed()) return "mac-app";
  if (isNativeWindowsApp()) return "win-app";
  if (isLocalDashboardHost()) return "cli-localhost";
  return "web";
}

async function startPosthog(shell) {
  // Dynamic import keeps posthog-js (~70-90 KB gzip) out of the eager entry
  // chunk — analytics only ever activates in production builds, so localhost
  // CLI users, native WebViews, and the share page should not pay for it.
  const { default: posthog } = await import("posthog-js");
  posthog.init(POSTHOG_KEY, {
    api_host: POSTHOG_HOST,
    capture_pageview: "history_change", // SPA route changes count as pageviews
    autocapture: false,
    disable_session_recording: true,
    respect_dnt: true,
    persistence: "localStorage",
    before_send(event) {
      // Do not retain a report handle, login return URL or fragment.
      for (const key of ["$current_url", "$referrer", "$initial_current_url", "$initial_referrer"]) {
        const value = event?.properties?.[key];
        if (typeof value === "string" && /\/wrapped|%2fwrapped/i.test(value)) {
          event.properties[key] = value.split(/[?#]/)[0];
        }
      }
      return event;
    },
  });
  posthog.register({ shell });
}

export function initAnalytics({ sharedWrapped = false } = {}) {
  if (typeof window === "undefined") return;
  // Vite dev server (5173 mock mode) and vitest must never emit events.
  if (import.meta.env.DEV || import.meta.env.MODE === "test") return;

  try {
    if (navigator.doNotTrack === "1" || navigator.globalPrivacyControl || isMockEnabled()
      || new URLSearchParams(window.location.search).get("screenshot") === "1") return;
    const shell = resolveAnalyticsShell();
    const start = () => {
      if (isOfficialInsforgeInstance()) {
        enableWrappedEvents(window.__TAURI_INTERNALS__ ? "linux-app" : shell,
          anonymousCapture(POSTHOG_HOST, POSTHOG_KEY));
      }
      if (!sharedWrapped) return startPosthog(shell);
    };
    if (shell === "web") {
      void Promise.resolve(start()).catch(() => {
        /* analytics must never break the app */
      });
      return;
    }
    // Local surfaces: honor the CLI-side telemetry opt-out, fail-closed.
    fetch("/functions/tokentracker-telemetry-pref")
      .then((res) => (res.ok ? res.json() : null))
      .then((pref) => {
        if (pref && pref.disabled === false) {
          return start();
        }
        return undefined;
      })
      .catch(() => {
        /* preference unknown → analytics stays off */
      });
  } catch {
    /* analytics must never break the app */
  }
}
