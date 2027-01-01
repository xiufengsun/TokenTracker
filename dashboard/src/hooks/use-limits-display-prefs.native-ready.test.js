import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  hiddenProviderIds,
  markNativeLimitsPrefsHydrated,
  resetNativeLimitsPrefsHydratedForTests,
  useLimitsDisplayPrefs,
} from "./use-limits-display-prefs.js";

function installNativeBridge() {
  window.webkit = {
    messageHandlers: {
      nativeBridge: {
        postMessage() {},
      },
    },
  };
}

describe("useLimitsDisplayPrefs native readiness", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete window.webkit;
    resetNativeLimitsPrefsHydratedForTests();
  });

  afterEach(() => {
    resetNativeLimitsPrefsHydratedForTests();
    delete window.webkit;
    window.localStorage.clear();
  });

  it("is ready immediately outside a native embed", () => {
    const { result } = renderHook(() => useLimitsDisplayPrefs());
    expect(result.current.nativeReady).toBe(true);
  });

  it("waits for the native snapshot instead of the hydration fallback marker", () => {
    installNativeBridge();
    const { result } = renderHook(() => useLimitsDisplayPrefs());
    expect(result.current.nativeReady).toBe(false);

    // The fallback timer marks the legacy hydration flag without receiving any
    // native preferences; that must not unlock the gated initial request.
    act(() => {
      markNativeLimitsPrefsHydrated();
    });
    expect(result.current.nativeReady).toBe(false);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("native:settings", {
          detail: {
            limitsPreferences: {
              providerVisibility: { claude: false },
              updatedAt: 100,
            },
          },
        }),
      );
    });

    expect(result.current.nativeReady).toBe(true);
    expect(hiddenProviderIds()).toEqual(["claude"]);
  });
});
