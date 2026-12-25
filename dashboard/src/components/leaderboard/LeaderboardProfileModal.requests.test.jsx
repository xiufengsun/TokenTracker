import React from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getLeaderboardProfile } from "../../lib/api";
import { resolveAuthAccessTokenWithRetry } from "../../lib/auth-token";
import { copy } from "../../lib/copy";
import { LeaderboardProfileModal, ProfileSkeleton, useLeaderboardProfileData } from "./LeaderboardProfileModal.jsx";

const auth = vi.hoisted(() => ({ user: { id: "viewer" } }));
vi.mock("../../contexts/InsforgeAuthContext.jsx", () => ({ useInsforgeAuth: () => auth }));
vi.mock("../../lib/api", () => ({ getLeaderboardProfile: vi.fn() }));
vi.mock("../../lib/auth-token", () => ({ resolveAuthAccessTokenWithRetry: vi.fn() }));
vi.mock("../../ui/dashboard/components/LikeButton.jsx", () => ({ LikeButton: () => null }));
vi.mock("../../ui/dashboard/components/TrendMonitorZoomModal", () => ({ TrendMonitorZoomModal: () => null }));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const initial = { enabled: true, userId: "viewer", period: "week", accessToken: null };
const own = { user: { user_id: "viewer" }, badges_include_unearned: true };
const publicProfile = { user: { user_id: "second" }, badges_include_unearned: false };

it("dismisses a hovered badge before the profile when focus is on the close button", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  vi.mocked(getLeaderboardProfile).mockResolvedValueOnce({
    ...publicProfile,
    badges: [{ id: "streak", tier: 3 }],
  });
  render(
    <MemoryRouter>
      <LeaderboardProfileModal isOpen userId="second" onClose={onClose} />
    </MemoryRouter>,
  );
  const close = await screen.findByRole("button", { name: copy("leaderboard.profile_modal.close") });
  close.focus();
  const name = copy("achievements.badge.streak.name");
  const tier = copy("achievements.tier.gold");
  await user.hover(screen.getByRole("button", { name: copy("achievements.badge.aria", { name, tier }) }));
  expect(await screen.findByRole("tooltip")).toBeVisible();
  expect(close).toHaveFocus();

  await user.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  expect(close).toHaveFocus();

  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
});

describe("profile request lifetime", () => {
  beforeEach(() => {
    auth.user = { id: "viewer" };
    vi.mocked(getLeaderboardProfile).mockReset();
    vi.mocked(resolveAuthAccessTokenWithRetry).mockReset();
  });

  it("never renders old private data during a new open, a period change or an account switch", async () => {
    const seen = [];
    const pending = deferred();
    vi.mocked(getLeaderboardProfile).mockResolvedValueOnce(own).mockReturnValue(pending.promise);
    const hook = renderHook(props => {
      const state = useLeaderboardProfileData(props);
      seen.push(state);
      return state;
    }, { initialProps: initial });
    await waitFor(() => expect(hook.result.current.data).toBe(own));
    const firstSignal = getLeaderboardProfile.mock.calls[0][0].signal;
    seen.length = 0;
    hook.rerender({ ...initial, enabled: false });
    expect(firstSignal.aborted).toBe(true);
    expect(hook.result.current).toEqual({ loading: false, error: null, data: null });
    hook.rerender(initial);
    hook.rerender({ ...initial, period: "month" });
    auth.user = { id: "new-viewer" };
    hook.rerender({ ...initial, period: "month" });
    hook.rerender({ ...initial, userId: "second" });
    expect(getLeaderboardProfile).toHaveBeenCalledTimes(5);
    expect(seen.every(state => state.data === null)).toBe(true);
    expect(hook.result.current.loading).toBe(true);
    await act(async () => pending.resolve(publicProfile));
    expect(hook.result.current.data).toBe(publicProfile);
  });

  it("discards late results even if the transport ignores abort", async () => {
    const slow = deferred();
    vi.mocked(getLeaderboardProfile).mockReturnValueOnce(slow.promise).mockResolvedValueOnce(publicProfile);
    const hook = renderHook(useLeaderboardProfileData, { initialProps: initial });
    hook.rerender({ ...initial, userId: "second" });
    await waitFor(() => expect(hook.result.current.data).toBe(publicProfile));
    expect(getLeaderboardProfile.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => slow.resolve(own));
    expect(hook.result.current.data).toBe(publicProfile);
    hook.unmount();
    expect(getLeaderboardProfile.mock.calls[1][0].signal.aborted).toBe(true);
  });

  it("does not send a request after closing during credential resolution", async () => {
    const waiting = deferred();
    vi.mocked(resolveAuthAccessTokenWithRetry).mockReturnValueOnce(waiting.promise);
    const hook = renderHook(useLeaderboardProfileData, { initialProps: { ...initial, accessToken: () => null } });
    hook.unmount();
    await act(async () => waiting.resolve("fixture"));
    expect(getLeaderboardProfile).not.toHaveBeenCalled();
  });

  it("renders a private or missing profile as empty", async () => {
    vi.mocked(getLeaderboardProfile).mockRejectedValueOnce({ status: 404 });
    const hook = renderHook(useLeaderboardProfileData, { initialProps: initial });
    await waitFor(() => expect(hook.result.current).toEqual({ loading: false, error: null, data: null }));
  });

  it("keeps the loading heatmap to seven static rows and one animation", () => {
    const { container } = render(<ProfileSkeleton />);
    const grid = container.querySelector(".grid-rows-7");
    expect(grid.children).toHaveLength(7);
    expect(grid).toHaveClass("tt-shimmer-bar");
    expect(grid.querySelectorAll(".tt-shimmer-bar")).toHaveLength(0);
  });
});
