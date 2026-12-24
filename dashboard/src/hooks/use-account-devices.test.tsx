import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchAccountDevices } from "../lib/api";
import { useAccountDevices } from "./use-account-devices";
import { readLocalUsageDevices } from "../lib/local-usage-transfer";

vi.mock("../lib/api", () => ({ fetchAccountDevices: vi.fn() }));
vi.mock("../lib/host-mode", () => ({ isLocalDashboardHost: () => true }));
vi.mock("../lib/local-usage-transfer", () => ({ readLocalUsageDevices: vi.fn(), LOCAL_USAGE_CHANGED_EVENT: "local-usage-changed" }));
vi.mock("../lib/auth-token", () => ({
  resolveAuthAccessToken: async (t: any) => t || "test-token",
}));

describe("useAccountDevices", () => {
  beforeEach(() => {
    vi.mocked(fetchAccountDevices).mockReset();
    vi.mocked(readLocalUsageDevices).mockReset();
  });

  it("feeds imported local devices into the existing device controls without cloud authentication", async () => {
    vi.mocked(readLocalUsageDevices).mockResolvedValue({ revision: 3,
      devices: [{ id: "local:laptop", device_name: "Laptop", total_tokens: 100 }], account_sources: [] });
    const { result, rerender } = renderHook(({ from }) =>
      useAccountDevices({ localView: true, from, to: "2026-10-31" }), {
      initialProps: { from: "2026-10-01" },
    });
    expect(result.current.localReady).toBe(false);
    await waitFor(() => expect(result.current.devices[0]?.id).toBe("local:laptop"));
    expect(result.current.revision).toBe(3);
    expect(result.current.localReady).toBe(true);
    expect(fetchAccountDevices).not.toHaveBeenCalled();

    vi.mocked(readLocalUsageDevices).mockRejectedValueOnce(new Error("Device lookup failed"));
    rerender({ from: "2026-10-02" });
    expect(result.current.localReady).toBe(false);
    await waitFor(() => expect(result.current.error).toBe("Device lookup failed"));
    expect(result.current.devices).toEqual([]);
    expect(result.current.localReady).toBe(false);
  });

  it("returns devices in account view", async () => {
    vi.mocked(fetchAccountDevices).mockResolvedValue({
      from: "2026-06-01", to: "2026-06-30",
      devices: [{ id: "d1", device_name: "MacBook", platform: "darwin", total_tokens: 10 }],
    });
    const { result } = renderHook(() =>
      useAccountDevices({
        from: "2026-06-01", to: "2026-06-30", timeZone: "UTC",
        accountView: true, accountAccessToken: "jwt",
      }),
    );
    await waitFor(() => expect(result.current.devices).toHaveLength(1));
    expect(result.current.devices[0]).toMatchObject({ id: "d1", device_name: "MacBook" });
  });

  it("preserves last known devices and accountSources across transient refresh errors and recovers cleanly", async () => {
    const initialDevices = [
      { id: "d1", device_name: "MacBook", platform: "darwin", total_tokens: 100 },
      { id: "d2", device_name: "Desktop", platform: "win32", total_tokens: 250 },
    ];
    const initialSources = [{ source: "cursor", total_tokens: 50 }];
    const recoveredDevices = [
      { id: "d1", device_name: "MacBook", platform: "darwin", total_tokens: 140 },
      { id: "d2", device_name: "Desktop", platform: "win32", total_tokens: 300 },
    ];
    const recoveredSources = [{ source: "cursor", total_tokens: 75 }];

    vi.mocked(fetchAccountDevices)
      .mockResolvedValueOnce({
        from: "2026-06-01", to: "2026-06-30",
        devices: initialDevices,
        account_sources: initialSources,
      })
      .mockRejectedValueOnce(new Error("502 Bad Gateway"))
      .mockRejectedValueOnce(new Error("Network timeout"))
      .mockResolvedValueOnce({
        from: "2026-06-01", to: "2026-06-30",
        devices: recoveredDevices,
        account_sources: recoveredSources,
      });

    const { result, rerender } = renderHook(
      ({ accountRevision, accountView, accountAccessToken }) =>
        useAccountDevices({
          from: "2026-06-01",
          to: "2026-06-30",
          timeZone: "UTC",
          accountView,
          accountAccessToken,
          accountRevision,
        }),
      {
        initialProps: {
          accountRevision: 0,
          accountView: true,
          accountAccessToken: "jwt" as string | null,
        },
      },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.devices).toEqual(initialDevices);
    expect(result.current.accountSources).toEqual(initialSources);
    expect(result.current.error).toBeNull();

    // Direct refresh fails with a transient 5xx: preserve devices & accountSources.
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe("502 Bad Gateway");
    expect(result.current.devices).toEqual(initialDevices);
    expect(result.current.accountSources).toEqual(initialSources);

    // Same-scope accountRevision refresh fails transiently: still preserve devices & accountSources.
    rerender({ accountRevision: 1, accountView: true, accountAccessToken: "jwt" });
    await waitFor(() => expect(result.current.error).toBe("Network timeout"));
    expect(result.current.loading).toBe(false);
    expect(result.current.devices).toEqual(initialDevices);
    expect(result.current.accountSources).toEqual(initialSources);

    // Subsequent recovery updates devices & accountSources and clears the error.
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.devices).toEqual(recoveredDevices);
    expect(result.current.accountSources).toEqual(recoveredSources);

    // Disabling the hook still clears devices & accountSources.
    rerender({ accountRevision: 1, accountView: false, accountAccessToken: null });
    await waitFor(() => expect(result.current.devices).toEqual([]));
    expect(result.current.accountSources).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it("returns empty and does not fetch outside account view", async () => {
    const { result } = renderHook(() =>
      useAccountDevices({ from: "2026-06-01", to: "2026-06-30", accountView: false, accountAccessToken: null }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.devices).toEqual([]);
    expect(fetchAccountDevices).not.toHaveBeenCalled();
  });
});
