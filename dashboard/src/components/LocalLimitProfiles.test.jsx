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

it("shows all four Antigravity windows beside a signed-out profile and skips hidden accounts", async () => {
  const profiles = [
    { id: "work", provider: "antigravity", name: "Work" },
    { id: "other", provider: "antigravity", name: "Other" },
  ];
  const quota = used_percent => ({ used_percent, reset_at: new Date(Date.now() + 9_000_000).toISOString() });
  vi.mocked(limitProfiles).mockClear().mockImplementation(async input => {
    if (!input) return { profiles };
    if (input.id === "other") return { status: "signin" };
    return { status: "ok", fetched_at: "2026-12-03T10:00:00.000Z",
      primary_window: quota(10), secondary_window: quota(20),
      tertiary_window: quota(30), quaternary_window: quota(40) };
  });
  const panel = visible => <LocalLimitProfiles mode="remaining" visibility={{ antigravity: visible }} />;
  const { rerender } = render(panel(false));
  await waitFor(() => expect(limitProfiles).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("Work")).toBeNull();
  rerender(panel(true));
  await screen.findByText(copy("limits.profiles.signin"));
  expect(screen.getByText(/Antigravity · Limits updated/)).toBeVisible();
  for (const [label, percent] of [["Cl 5h", "80%"], ["Cl 7d", "90%"], ["Gm 5h", "60%"], ["Gm 7d", "70%"]]) {
    const row = screen.getByText(label).parentElement;
    expect(row).toHaveTextContent(percent);
    expect(row).toHaveTextContent("2h");
  }
  const refresh = screen.getAllByRole("button", { name: copy("usage.button.refresh") })[0];
  fireEvent.click(refresh);
  expect(limitProfiles).toHaveBeenLastCalledWith({ action: "refresh", id: "work", force: true });
  await waitFor(() => expect(refresh).toBeEnabled());
});

it("adds, renames and removes an Antigravity home without asking to delete credit history", async () => {
  const profile = { id: "work", provider: "antigravity", name: "Office" };
  vi.mocked(limitProfiles).mockImplementation(async input => {
    if (!input || input.action === "remove") return { profiles: [] };
    if (input.action === "refresh") return { status: "rate_limited" };
    return { profiles: [{ ...profile, name: input.name }] };
  });
  render(<LocalLimitProfiles adding />);
  fireEvent.change(await screen.findByRole("combobox"), { target: { value: "antigravity" } });
  expect(screen.getByText(copy("limits.profiles.antigravity_consent"))).toBeVisible();
  const root = "~/agy-work";
  fireEvent.change(screen.getByLabelText(/· HOME/), { target: { value: root } });
  const save = name => {
    fireEvent.change(screen.getByLabelText(copy("limits.profiles.name")), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: copy("subscriptions.save") }));
  };
  save(profile.name);
  await screen.findByText(copy("limits.profiles.rate_limited"));
  expect(limitProfiles).toHaveBeenCalledWith({ action: "add", provider: profile.provider, name: profile.name, root });
  fireEvent.click(screen.getByRole("button", { name: copy("subscriptions.edit") }));
  save("Team");
  await screen.findByText("Team");
  expect(limitProfiles).toHaveBeenCalledWith({ action: "rename", ...profile, name: "Team" });
  const remove = { name: copy("skills.select.bulk_remove") };
  fireEvent.click(screen.getByRole("button", remove));
  expect(screen.getByText(copy("limits.profiles.remove"))).toBeVisible();
  fireEvent.click(screen.getAllByRole("button", remove)[1]);
  await waitFor(() => expect(screen.queryByText("Team")).toBeNull());
  expect(limitProfiles).toHaveBeenLastCalledWith({ action: "remove", id: profile.id });
});
