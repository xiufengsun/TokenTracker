import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { copy } from "../../lib/copy";
import { BadgeMini } from "./BadgeMini";
import { BadgeStrip } from "./BadgeStrip";

const streak = { id: "streak", tier: 3 };
const locked = { id: "podium", tier: 0 };

describe("Leaderboard badge tooltips", () => {
  it("shows earned badge details on hover without intercepting row clicks", async () => {
    const user = userEvent.setup();
    const openProfile = vi.fn();
    render(
      <div onClick={openProfile}>
        <BadgeMini badges={[locked, streak]} />
      </div>,
    );
    const coin = screen.getByRole("img");
    expect(coin).not.toHaveAttribute("title");
    await user.hover(coin);
    const tip = within(await screen.findByRole("tooltip"));
    expect(tip.getByText(copy("achievements.badge.streak.name"))).toBeVisible();
    expect(tip.getByText(copy("achievements.tier.gold"))).toBeVisible();
    expect(tip.getByText(copy("achievements.badge.streak.desc"))).toBeVisible();
    await user.click(coin);
    expect(openProfile).toHaveBeenCalledTimes(1);
  });

  it("keeps a visible keyboard focus indicator above overlapping badges after Escape", async () => {
    const user = userEvent.setup();
    render(<BadgeMini badges={[streak, { id: "podium", tier: 1 }]} />);
    const [, coin] = screen.getAllByRole("img");
    await user.tab();
    await user.tab();
    expect(await screen.findByText(copy("achievements.badge.podium.desc"))).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(coin).toHaveFocus();
    // jsdom doesn't generate Tailwind CSS. These must beat the global
    // outline: none !important reset and the stack's inline z-index.
    expect(coin).toHaveClass("focus-visible:!outline", "focus-visible:!outline-2", "focus-visible:!z-30");
  });

  it("labels locked profile badges and keeps the existing detail action", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<BadgeStrip badges={[locked]} isOwn onSelect={onSelect} />);
    const coin = screen.getByRole("button");
    expect(coin).not.toHaveAttribute("title");
    await user.tab();
    const tip = within(await screen.findByRole("tooltip"));
    expect(tip.getByText(copy("achievements.modal.locked"))).toBeVisible();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith(locked);
  });
});
