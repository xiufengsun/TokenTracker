import React from "react";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetNativeLimitsPrefsHydratedForTests } from "../hooks/use-limits-display-prefs.js";
import { ResetRadarPage } from "./ResetRadarPage.jsx";

vi.mock("../lib/copy", () => ({
  copy: (key) => key,
  getCopyLocale: () => "en",
}));

vi.mock("../hooks/useLocale.js", () => ({
  useLocale: () => ({ resolvedLocale: "en" }),
}));

vi.mock("../hooks/use-reset-radar-alert-prefs.js", () => ({
  useResetRadarAlertPrefs: () => ({
    enabled: false,
    setEnabled: vi.fn(),
    permissionBlocked: false,
  }),
}));

vi.mock("../lib/local-api-auth", () => ({
  getLocalApiAuthHeaders: vi.fn(async () => ({
    "x-tokentracker-local-auth": "local-token",
  })),
  clearLocalApiAuthToken: vi.fn(),
}));

vi.mock("../lib/reset-radar-alerts.js", () => ({
  RADAR_CACHE_STORAGE_KEY: "tt:reset-radar:v4",
  dispatchResetRadarUpdated: vi.fn(),
  resolveEventStage: (event) => event?.stage || "announced",
  sendWebResetRadarAlerts: vi.fn(),
}));

vi.mock("../ui/foundation/FadeIn.jsx", () => ({
  FadeIn: ({ children }) => <div>{children}</div>,
}));

vi.mock("../components/RadarScopeCanvas.jsx", () => ({
  RadarScopeCanvas: () => <div data-testid="radar-scope" />,
}));

vi.mock("../components/settings/Controls.jsx", () => ({
  SegmentedControl: () => <div data-testid="radar-filter" />,
}));

vi.mock("../ui/components/GlassControls.jsx", () => ({
  Control: (props) => <button type="button" {...props} />,
}));

vi.mock("../ui/dashboard/components/ProviderIcon.jsx", () => ({
  ProviderIcon: () => <span />,
}));

function installNativeBridge() {
  const messages = [];
  window.webkit = {
    messageHandlers: {
      nativeBridge: {
        postMessage(message) {
          messages.push(message);
        },
      },
    },
  };
  return messages;
}

function dispatchNativePreferences(visibility, updatedAt) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent("native:settings", {
        detail: {
          limitsPreferences: {
            providerVisibility: visibility,
            updatedAt,
          },
        },
      }),
    );
  });
}

const healthyRadar = {
  events: [],
  history: [],
  sources: [{ ok: true }],
  fetched_at: "2027-01-01T00:00:00Z",
};

describe("ResetRadarPage native visibility gating", () => {
  let fetchMock;

  beforeEach(() => {
    window.localStorage.clear();
    delete window.webkit;
    resetNativeLimitsPrefsHydratedForTests();
    vi.clearAllMocks();
    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => healthyRadar,
    }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetNativeLimitsPrefsHydratedForTests();
    delete window.webkit;
    window.localStorage.clear();
  });

  it("waits for the native limits snapshot before the first local radar request", async () => {
    const messages = installNativeBridge();
    render(<ResetRadarPage />);
    await act(async () => {});

    expect(fetchMock).not.toHaveBeenCalled();
    expect(messages.some((message) => message.type === "getSettings")).toBe(true);

    dispatchNativePreferences({ claude: false }, 100);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(url, "http://localhost");
    expect(parsed.pathname).toBe("/functions/tokentracker-reset-radar");
    expect(parsed.searchParams.get("hidden")).toBe("claude");
    expect(init.headers["x-tokentracker-local-auth"]).toBe("local-token");
  });

  it("reloads when the hidden provider list changes", async () => {
    installNativeBridge();
    render(<ResetRadarPage />);

    dispatchNativePreferences({ claude: false }, 100);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    dispatchNativePreferences({ antigravity: false }, 200);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const [firstUrl] = fetchMock.mock.calls[0];
    const [secondUrl, secondInit] = fetchMock.mock.calls[1];
    expect(new URL(firstUrl, "http://localhost").searchParams.get("hidden")).toBe("claude");
    expect(new URL(secondUrl, "http://localhost").searchParams.get("hidden")).toBe("antigravity");
    expect(secondInit.headers["x-tokentracker-local-auth"]).toBe("local-token");
  });

  it("loads immediately without a native bridge", async () => {
    render(<ResetRadarPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/functions/tokentracker-reset-radar");
    expect(init.headers["x-tokentracker-local-auth"]).toBeUndefined();
  });
});
