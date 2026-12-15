import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getConfiguredLocalHosts,
  getDashboardEntryPath,
  isLocalDashboardHost,
  isLoopbackHostname,
  isProductionHost,
  normalizeLocalHostname,
} from "./host-mode";
import * as hostModeMjs from "./host-mode.mjs";
import { isLocalDashboardHost as isCloudSyncLocalHost } from "./cloud-sync-prefs";
import { getBackendBaseUrl } from "./config";
import { isAccessTokenReady } from "./auth-token";
// @ts-expect-error untyped JS module
import { resolveAnalyticsShell } from "./analytics";
// @ts-expect-error untyped JS module
import { resolveSentryShell } from "./sentry";
// @ts-expect-error untyped JS module
import { openCloudExternal } from "./cloud-checkout";

afterEach(() => {
  vi.unstubAllGlobals();
  if (typeof window !== "undefined") {
    delete window.__TOKENTRACKER_RUNTIME_CONFIG__;
  }
});

describe("normalizeLocalHostname", () => {
  it("rejects every ASCII control before trimming in both web and runtime helpers", () => {
    for (const code of [...Array(32).keys(), 0x7f]) {
      const c = String.fromCharCode(code);
      for (const name of [c + "localhost", "local" + c + "host", "localhost" + c]) {
        expect(normalizeLocalHostname(name)).toBeNull();
        expect(hostModeMjs.normalizeLocalHostname(name)).toBeNull();
      }
    }
  });

  it("normalizes case, whitespace, bracketed IPv6 loopback, and a single trailing dot", () => {
    expect(normalizeLocalHostname("localhost")).toBe("localhost");
    expect(normalizeLocalHostname("  LOCALHOST.  ")).toBe("localhost");
    expect(normalizeLocalHostname("TokenTracker.LOCALHOST.")).toBe("tokentracker.localhost");
    expect(normalizeLocalHostname("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeLocalHostname("::1")).toBe("::1");
    expect(normalizeLocalHostname("[::1]")).toBe("::1");
  });

  it("rejects empty, multi-dot, port-bearing, delimiter-bearing, control-char, and oversized values", () => {
    for (const invalid of [
      "",
      "   ",
      ".localhost",
      "..localhost",
      "foo..localhost",
      "tokentracker.localhost..",
      "tokentracker.localhost:7680",
      "127.0.0.1:7680",
      "[::1]:7680",
      "fe80::1",
      "foo@bar.localhost",
      "foo/bar.localhost",
      "foo?bar.localhost",
      "foo#bar.localhost",
      "foo\\bar.localhost",
      "bad host.localhost",
      "tokentracker.localhost\n",
      "\ntokentracker.localhost",
      "tokentracker.localhost\r",
      "tokentracker.localhost\t",
      "localhost\n",
      "bad\u0000.localhost",
      "bad\u007f.localhost",
      `${"a".repeat(245)}.localhost`,
    ]) {
      expect(normalizeLocalHostname(invalid)).toBeNull();
      expect(hostModeMjs.normalizeLocalHostname(invalid)).toBeNull();
    }
    expect(normalizeLocalHostname(null as unknown as string)).toBeNull();
    expect(normalizeLocalHostname(123 as unknown as string)).toBeNull();
  });
});

describe("isLoopbackHostname", () => {
  it("accepts built-in loopback hosts and RFC 6761 *.localhost subdomains", () => {
    for (const valid of [
      "127.0.0.1",
      "::1",
      "[::1]",
      "localhost",
      "LOCALHOST.",
      "tokentracker.localhost",
      "TOKENTRACKER.LOCALHOST",
      "tokentracker.localhost.",
      "a.b.localhost",
      "123.localhost",
      "my-app-1.sub-2.localhost",
    ]) {
      expect(isLoopbackHostname(valid)).toBe(true);
    }
  });

  it("rejects non-loopback, malformed .localhost, and non-LDH hostnames", () => {
    for (const invalid of [
      "",
      ".localhost",
      "..localhost",
      "foo..localhost",
      "tokentracker.localhost..",
      "-bad.localhost",
      "bad-.localhost",
      `${"a".repeat(64)}.localhost`,
      "localhost.evil.com",
      "evil-localhost",
      "notlocalhost",
      "foo@bar.localhost",
      "tokentracker.localhost:7680",
      "127.0.0.2",
      "192.168.1.50",
      "mybox.ts.net",
      "tokentracker.local",
      "www.tokentracker.cc",
    ]) {
      expect(isLoopbackHostname(invalid)).toBe(false);
    }
  });
});

describe("getConfiguredLocalHosts", () => {
  it("normalizes, validates, filters unsafe entries, and deduplicates runtime localHosts", () => {
    window.__TOKENTRACKER_RUNTIME_CONFIG__ = {
      localHosts: [
        "TokenTracker.LOCAL.",
        "tokentracker.local",
        "tracker.home.arpa",
        "my-tracker",
        "127.0.0.1",
        "192.168.1.50",
        "100.64.0.1",
        "tokentracker.cc",
        "www.tokentracker.cc.",
        "*.localhost",
        "http://tokentracker.local",
        "tokentracker.local:7680",
        "bad..host",
        "-bad.local",
        "user@tokentracker.local",
        "",
        123 as unknown as string,
      ],
    };

    expect(getConfiguredLocalHosts()).toEqual([
      "tokentracker.local",
      "tracker.home.arpa",
      "my-tracker",
      "127.0.0.1",
    ]);
  });

  it("returns empty array when runtime config is missing or localHosts is not an array", () => {
    delete window.__TOKENTRACKER_RUNTIME_CONFIG__;
    expect(getConfiguredLocalHosts()).toEqual([]);

    window.__TOKENTRACKER_RUNTIME_CONFIG__ = {
      localHosts: "tokentracker.local" as unknown as string[],
    };
    expect(getConfiguredLocalHosts()).toEqual([]);
  });

  it("returns empty array when window is undefined", () => {
    vi.stubGlobal("window", undefined);
    expect(getConfiguredLocalHosts()).toEqual([]);
  });
});

describe("isLocalDashboardHost and consolidated callers", () => {
  it("returns false when window is undefined and no hostname argument is passed", () => {
    vi.stubGlobal("window", undefined);
    expect(isLocalDashboardHost()).toBe(false);
    expect(getDashboardEntryPath()).toBe("/dashboard");
  });

  it("accepts explicit hostname argument even when window is undefined", () => {
    vi.stubGlobal("window", undefined);
    expect(isLocalDashboardHost("tokentracker.localhost")).toBe(true);
    expect(isLocalDashboardHost("www.tokentracker.cc")).toBe(false);
  });

  it("does not require window.location.protocol to be defined", () => {
    vi.stubGlobal("window", {
      location: {
        hostname: "tokentracker.localhost",
        origin: "http://tokentracker.localhost",
      },
    });
    expect(isLocalDashboardHost()).toBe(true);
    expect(getDashboardEntryPath()).toBe("/");
    expect(isCloudSyncLocalHost()).toBe(true);
    expect(getBackendBaseUrl()).toBe("");
    expect(isAccessTokenReady(null)).toBe(true);
    expect(resolveAnalyticsShell()).toBe("cli-localhost");
    expect(resolveSentryShell()).toBe("cli-localhost");
  });

  it("recognizes configured runtime localHosts aliases and rejects unconfigured hosts", () => {
    vi.stubGlobal("window", {
      location: {
        hostname: "TOKENTRACKER.LOCAL",
        origin: "http://tokentracker.local",
      },
      __TOKENTRACKER_RUNTIME_CONFIG__: {
        localHosts: ["tokentracker.local"],
      },
    });
    expect(isLocalDashboardHost()).toBe(true);
    expect(isLocalDashboardHost("unconfigured.local")).toBe(false);
    expect(isProductionHost("www.tokentracker.cc")).toBe(true);
  });

  it("never lets runtime localHosts bypass production hosts", () => {
    vi.stubGlobal("window", {
      location: {
        hostname: "www.tokentracker.cc",
        origin: "https://www.tokentracker.cc",
      },
      __TOKENTRACKER_RUNTIME_CONFIG__: {
        localHosts: ["www.tokentracker.cc", "tokentracker.cc"],
      },
    });
    expect(isLocalDashboardHost()).toBe(false);
    expect(getDashboardEntryPath()).toBe("/dashboard");
  });

  it("allows http loopback URLs including *.localhost in openCloudExternal while rejecting evil hosts", async () => {
    const openSpy = vi.fn();
    vi.stubGlobal("window", {
      location: { hostname: "tokentracker.localhost" },
      open: openSpy,
    });
    await openCloudExternal("http://tokentracker.localhost:7680/checkout");
    expect(openSpy).toHaveBeenCalledWith(
      "http://tokentracker.localhost:7680/checkout",
      "_blank",
      "noopener,noreferrer",
    );
    await expect(openCloudExternal("http://localhost.evil.com/checkout")).rejects.toThrow(
      "invalid_provider_checkout_url",
    );
  });
});
