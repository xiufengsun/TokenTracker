import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeaderboardJoin } from "./LeaderboardJoin";
import { getPublicVisibility, setPublicVisibility } from "../../lib/api";
import { runCloudUsageSyncNow } from "../../lib/cloud-sync";
import { getCloudSyncEnabled, isLocalDashboardHost } from "../../lib/cloud-sync-prefs";

vi.mock("../../lib/api", () => ({ getPublicVisibility: vi.fn(), setPublicVisibility: vi.fn() }));
vi.mock("../../lib/cloud-sync", () => ({ runCloudUsageSyncNow: vi.fn() }));
vi.mock("../../lib/host-mode.mjs", () => ({ isLocalDashboardHost: vi.fn() }));
vi.mock("../../lib/local-api-auth", () => ({ getLocalApiAuthHeaders: async () => ({}) }));

function mount(props = {}) {
  return render(<MemoryRouter>
    <LeaderboardJoin userId="one" auth="session" onJoined={vi.fn()} {...props} />
  </MemoryRouter>);
}
async function click(name) {
  const user = userEvent.setup();
  await act(async () => { await user.click(screen.getByRole("button", { name })); });
}

describe("leaderboard participation", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.resetAllMocks();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
    isLocalDashboardHost.mockReturnValue(true);
    getPublicVisibility.mockResolvedValue({ enabled: false });
    setPublicVisibility.mockResolvedValue({ enabled: true, anonymous: false });
  });

  it("snoozes a declined invitation without hiding the manual opt-in", async () => {
    const first = mount();
    expect(await screen.findByRole("dialog")).toHaveTextContent("name, avatar");
    expect(screen.queryByRole("radio")).toBeNull();
    await click("Maybe later");
    first.unmount();
    mount();
    await waitFor(() => expect(getPublicVisibility).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getCloudSyncEnabled()).toBe(false);
    expect(setPublicVisibility).not.toHaveBeenCalled();
    expect(runCloudUsageSyncNow).not.toHaveBeenCalled();
    await click("Join leaderboard");
    await click("Start sync and join publicly");
    expect(setPublicVisibility).toHaveBeenCalledWith({ accessToken: "session", enabled: true, anonymous: false });
    expect(getCloudSyncEnabled()).toBe(true);
    expect(runCloudUsageSyncNow).toHaveBeenCalledOnce();
  });

  it("invites signed-out visitors without starting login or releasing usage", async () => {
    const onLogin = vi.fn();
    mount({ userId: null, auth: null, onLogin });
    expect(await screen.findByRole("dialog")).toHaveTextContent("Sign in to continue");
    expect(onLogin).not.toHaveBeenCalled();
    await click("Sign in to continue");
    expect(onLogin).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getPublicVisibility).not.toHaveBeenCalled();
    expect(setPublicVisibility).not.toHaveBeenCalled();
    expect(getCloudSyncEnabled()).toBe(false);
    expect(runCloudUsageSyncNow).not.toHaveBeenCalled();
  });

  it("isolates dismissals by backend and account and prompts again after seven days", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const first = mount({ backend: "first" });
      await screen.findByRole("dialog");
      await act(async () => { await userEvent.keyboard("{Escape}"); });
      first.unmount();
      const another = mount({ userId: "two", backend: "first" });
      await screen.findByRole("dialog");
      another.unmount();
      const otherBackend = mount({ backend: "second" });
      await screen.findByRole("dialog");
      otherBackend.unmount();
      clock.mockReturnValue(now + 6 * 86_400_000);
      const snoozed = mount({ backend: "first" });
      await screen.findByRole("button", { name: "Join leaderboard" });
      expect(screen.queryByRole("dialog")).toBeNull();
      snoozed.unmount();
      clock.mockReturnValue(now + 7 * 86_400_000);
      mount({ backend: "first" });
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
    } finally {
      clock.mockRestore();
    }
  });

  it("invites an unlisted user even when local sync is already enabled", async () => {
    localStorage.setItem("tokentracker_cloud_sync_enabled", "1");
    mount();
    await screen.findByRole("dialog");
    await click("Join publicly");
    expect(setPublicVisibility).toHaveBeenCalledWith({ accessToken: "session", enabled: true, anonymous: false });
    expect(runCloudUsageSyncNow).not.toHaveBeenCalled();
  });

  it("does not infer non-membership from an absent local preference or failed visibility read", async () => {
    getPublicVisibility.mockResolvedValueOnce({ enabled: true, anonymous: true });
    const member = mount();
    await screen.findByRole("button", { name: "Start syncing" });
    expect(screen.queryByRole("dialog")).toBeNull();
    member.unmount();
    getPublicVisibility.mockRejectedValueOnce(new Error("offline"));
    mount();
    await screen.findByRole("button", { name: "Join leaderboard" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setPublicVisibility).not.toHaveBeenCalled();
  });

  it("closes a failed invitation when the retry confirms existing membership", async () => {
    getPublicVisibility.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ enabled: true, anonymous: true });
    isLocalDashboardHost.mockReturnValue(false);
    mount();
    await screen.findByRole("button", { name: "Join leaderboard" });
    await click("Join leaderboard");
    await click("Try again");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(setPublicVisibility).not.toHaveBeenCalled();
    expect(runCloudUsageSyncNow).not.toHaveBeenCalled();
  });

  it("does not enable local sync if public enrollment fails", async () => {
    setPublicVisibility.mockRejectedValueOnce(new Error());
    mount();
    await screen.findByRole("dialog");
    await click("Start sync and join publicly");
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(getCloudSyncEnabled()).toBe(false);
    await click("Try again");
    expect(runCloudUsageSyncNow).toHaveBeenCalledOnce();
  });

  it("respects a saved opt-out and preserves existing visibility on a manual restart", async () => {
    localStorage.setItem("tokentracker_cloud_sync_enabled", "0");
    getPublicVisibility.mockResolvedValue({ enabled: true, anonymous: true });
    mount();
    await waitFor(() => expect(getPublicVisibility).toHaveBeenCalled());
    expect(screen.queryByRole("dialog")).toBeNull();
    await click("Start syncing");
    await click("Start syncing");
    expect(runCloudUsageSyncNow).toHaveBeenCalledOnce();
    expect(setPublicVisibility).not.toHaveBeenCalled();
  });

  it("retries an upload failure without publishing twice", async () => {
    runCloudUsageSyncNow.mockRejectedValueOnce(new Error());
    mount();
    await screen.findByRole("dialog");
    await click("Start sync and join publicly");
    expect(screen.getByRole("alert")).toHaveTextContent("Upload failed");
    await click("Try again");
    expect(runCloudUsageSyncNow).toHaveBeenCalledTimes(2);
    expect(setPublicVisibility).toHaveBeenCalledOnce();
  });

  it("only updates visibility on a hosted page and never calls local sync", async () => {
    isLocalDashboardHost.mockReturnValue(false);
    const { container } = mount();
    await screen.findByRole("dialog");
    await click("Join publicly");
    expect(setPublicVisibility).toHaveBeenCalledOnce();
    expect(getCloudSyncEnabled()).toBe(false);
    expect(runCloudUsageSyncNow).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the interactive preview separate from the real profile and device", async () => {
    mount({ mock: true });
    await screen.findByRole("dialog");
    await click("Start sync and join publicly");
    expect(getPublicVisibility).not.toHaveBeenCalled();
    expect(setPublicVisibility).not.toHaveBeenCalled();
    expect(runCloudUsageSyncNow).not.toHaveBeenCalled();
    expect(getCloudSyncEnabled()).toBe(false);
  });

  it("does not invite a returning preview member or read the real account", () => {
    const { container } = mount({ mock: true, previewJoined: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container).toBeEmptyDOMElement();
    expect(getPublicVisibility).not.toHaveBeenCalled();
  });
});
