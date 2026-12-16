import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { copy } from "../lib/copy";
import { limitProfiles } from "../lib/limit-profiles";
import { LocalLimitProfiles } from "./LocalLimitProfiles.jsx";

vi.mock("../lib/limit-profiles", () => ({ limitProfiles: vi.fn() }));

it("separates account errors, supports individual and full refresh and skips a hidden provider", async () => {
  const profiles = [
    { id: "a", provider: "codex", name: "Personal" }, { id: "b", provider: "codex", name: "Work" },
    { id: "c", provider: "qoderCn", name: "Hidden profile" },
  ];
  vi.mocked(limitProfiles).mockImplementation(async input => {
    if (!input) return { profiles };
    if (input.id === "a") return { status: "signin" };
    return { status: "ok", plan_label: "plus", fetched_at: "2026-12-03T10:00:00.000Z",
      primary_window: { used_percent: 35, reset_at: 1900000000, limit_window_seconds: 18000 } };
  });
  const panel = tick => <LocalLimitProfiles visibility={{ qoderCn: false }} refreshTick={tick} mode="remaining" />;
  const { rerender } = render(panel(0));
  await screen.findByText(copy("limits.profiles.signin"));
  await screen.findByText("65%");
  expect(screen.queryByText("Hidden profile")).toBeNull();
  expect(limitProfiles).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getAllByRole("button", { name: copy("usage.button.refresh") })[1]);
  expect(limitProfiles).toHaveBeenLastCalledWith({ action: "refresh", id: "b", force: true });
  rerender(panel(1));
  await waitFor(() => expect(limitProfiles).toHaveBeenCalledTimes(6));
  expect(limitProfiles).toHaveBeenCalledWith({ action: "refresh", id: "a", force: true });
  expect(limitProfiles).not.toHaveBeenCalledWith(expect.objectContaining({ id: "c" }));
});

it("displays scoped Qoder history with both credit pools and TRAE grant expirations", async () => {
  const plan = { used_credits: 20, remaining_credits: 80, limit_credits: 100, used_percent: 20 };
  const addon = { used_credits: 1, remaining_credits: 9, limit_credits: 10, used_percent: 10 };
  const at = "2026-12-03T10:00:00.000Z";
  vi.mocked(limitProfiles).mockImplementation(async input => {
    if (!input) return { profiles: [{ id: "q", provider: "qoderCn", name: "Test" }], traeCnEnabled: true };
    if (input.id === "q") return { status: "ok", primary_window: plan, history: [{ fetched_at: at, plan, addon }] };
    return { status: "ok", primary_window: plan, grants: [{ title: "Bonus", expires_at: at, remaining_credits: 80 }] };
  });
  render(<LocalLimitProfiles mode="used" />);
  fireEvent.click(await screen.findByText(copy("limits.profiles.history")));
  expect(screen.getByText(/1 \/ 10 credits used/)).toBeVisible();
  fireEvent.click(await screen.findByText(copy("limits.profiles.grants")));
  expect(screen.getByText("Bonus")).toBeVisible();
});
