import React from "react";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { LeaderboardProfilePage } from "./LeaderboardProfilePage.jsx";
import { useLeaderboardProfileData } from "../components/leaderboard/LeaderboardProfileModal.jsx";

vi.mock("../components/leaderboard/LeaderboardProfileModal.jsx", () => ({
  useLeaderboardProfileData: vi.fn(() => ({ loading: true })),
  ProfileSkeleton: () => null,
}));
vi.mock("../hooks/useCurrency.js", () => ({ useCurrency: () => ({}) }));
vi.mock("../hooks/useTheme.js", () => ({ useTheme: () => ({}) }));
vi.mock("../contexts/LoginModalContext.jsx", () => ({ useLoginModal: () => ({}) }));
vi.mock("../contexts/InsforgeAuthContext.jsx", () => ({ useInsforgeAuth: () => ({ loading: true }) }));
vi.mock("../components/InsforgeUserHeaderControls.jsx", () => ({ InsforgeUserHeaderControls: () => null }));
vi.mock("../ui/foundation/ThemeToggle.jsx", () => ({ ThemeToggle: () => null }));
vi.mock("../ui/components/HeaderGithubStar.jsx", () => ({ HeaderGithubStar: () => null }));
vi.mock("../lib/native-bridge.js", () => ({ isNativeApp: () => true }));

it.each([
  ["?period=week", "week"],
  ["?period=month", "month"],
  ["?ref=share", "total"],
  ["?period=other", "total"],
])("preserves a shared profile period %s in the report and return link", (search, period) => {
  const { container } = render(
    <MemoryRouter initialEntries={["/u/example" + search]}>
      <LeaderboardProfilePage userId="example" />
    </MemoryRouter>,
  );
  expect(useLeaderboardProfileData).toHaveBeenLastCalledWith({ userId: "example", period, accessToken: null });
  expect(container.querySelector('a[href^="/leaderboard"]').getAttribute("href")).toBe(
    period === "total" ? "/leaderboard" : "/leaderboard?period=" + period,
  );
});
